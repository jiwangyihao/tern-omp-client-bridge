-- SPDX-License-Identifier: MPL-2.0
-- Read-only, window-local discovery. A URL is only an opaque rendezvous nonce;
-- commands, credentials, OMP session identity and binding changes stay in the CLI.
local M = {}
local MAX_PANES, MAX_HOSTS, MAX_TARGETS = 4096, 128, 1024
local MAX_REQUEST, MAX_REPLY = 1024, 262144
local PREFIX = "omp-bridge-cli:"

function M.paneId(value)
	if type(value) ~= "number" or value < 0 or value > 9007199254740991 or value % 1 ~= 0 then return nil end
	return string.format("%.0f", value)
end

local function paneSelector(value)
	if value == "@focused" or value == "all" then return true end
	if type(value) ~= "string" or #value > 16 or not (value == "0" or value:match("^[1-9][0-9]*$")) then return false end
	return M.paneId(tonumber(value)) == value
end

-- Truncation cannot prove uniqueness. Bound traversal independently of the SDK
-- caps, including malformed child tables and cyclic synthetic inputs.
function M.roleNode(root, role)
	local found, invalid, count = nil, false, 0
	local function visit(node, depth)
		count += 1
		if count > 512 or depth > 16 or type(node) ~= "table" then invalid = true; return end
		if node.more ~= nil and node.more ~= 0 then invalid = true; return end
		if type(node.p) == "table" and node.p.role == role then
			if found then invalid = true; return end
			found = node
		end
		if node.c == nil then return end
		if type(node.c) ~= "table" then invalid = true; return end
		for _, child in node.c do
			visit(child, depth + 1)
			if invalid then return end
		end
	end
	visit(root, 0)
	return not invalid and found or nil
end

function M.locator(cx, pane)
	local tree = cx.session:surface(pane, { root = "dock", depth = 16, nodes = 512, max_chars = 65536 })
	if type(tree) ~= "table" or type(tree.surface) ~= "table" or tree.surface.role ~= "omp.session" then return nil, "no_omp_surface" end
	if tree.more ~= nil and tree.more ~= 0 then return nil, "no_locator" end
	local node = M.roleNode(tree.dock or tree.main, "omp.client-bridge.destination")
	local href = node and type(node.p.href) == "string" and node.p.href
	local id = href and href:match("^omp%-bridge%-target://([A-Za-z0-9_-]+)$")
	if not id or #id > 128 then return nil, "no_locator" end
	return id, "ready"
end

-- Used by both ordinary local gestures and CLI discovery; neither shell metadata
-- nor a pane id alone is an OMP identity.
function M.destination(cx, pane, host, info)
	if not host or host.kind ~= "remote" then return nil, nil, "not_remote" end
	if host.state ~= "connected" then return nil, nil, "host_disconnected" end
	info = info or cx.session:pane(pane)
	if not info or info.kind ~= "agent" then return nil, nil, "not_agent" end
	if info.exited ~= nil then return nil, nil, "agent_exited" end
	if not M.paneId(info.pane) or (type(pane) == "number" and info.pane ~= pane) then return nil, nil, "invalid_pane" end
	local id, reason = M.locator(cx, pane)
	if not id then
		return nil, reason == "no_locator" and "Load the Bridge extension in this OMP session and wait for its destination metadata" or nil, reason
	end
	return { destinationId = id, pane = info.pane, tab = info.tab, title = info.title, cwd = info.cwd, host = host.id }, nil, "ready"
end

local function boundedArray(value, maximum)
	if type(value) ~= "table" or #value > maximum then return false end
	local count = 0
	for key in value do
		count += 1
		if count > maximum or type(key) ~= "number" or key % 1 ~= 0 or key < 1 or key > #value then return false end
	end
	return count == #value
end

local function hostMap(cx)
	local hosts = cx.hosts:list()
	if not boundedArray(hosts, MAX_HOSTS) then error("context_limit") end
	local result, memberships = {}, 0
	for _, host in hosts do
		if type(host) ~= "table" or not boundedArray(host.panes, MAX_PANES) then error("invalid_hosts") end
		for _, pane in host.panes do
			memberships += 1
			if memberships > MAX_PANES or not M.paneId(pane) or result[pane] then error("invalid_hosts") end
			result[pane] = host
		end
	end
	return result
end

local function paneMap(cx)
	local panes = cx.session:panes()
	if not boundedArray(panes, MAX_PANES) then error("context_limit") end
	local result = {}
	for _, info in panes do
		if type(info) ~= "table" or not M.paneId(info.pane) or result[info.pane] then error("invalid_panes") end
		result[info.pane] = info
	end
	return result
end

function M.new(api, panelTarget)
	local active, activeCount, rateStart, rateCount = {}, 0, 0, 0
	local discovery = {}
	local step
	local function release(job)
		if active[job.nonce] == job then active[job.nonce], activeCount = nil, activeCount - 1 end
	end
	local function failure(job, message)
		job.report, job.phase = { schema = 1, error = message }, "encode"
	end
	local function schedule(job)
		api.sleep(0):next(function(_, err, cx)
			if active[job.nonce] ~= job then return end
			if err or not cx then release(job); return end
			local ok = pcall(step, job, cx)
			if not ok then
				if not job.raw or job.phase == "encode" or job.phase == "verify" or job.phase == "write" or job.phase == "done" then release(job); return end
				failure(job, "Window context is unavailable or exceeds the discovery limits")
			end
			if active[job.nonce] == job then schedule(job) end
		end)
	end
	step = function(job, cx)
		if api.now() > job.deadline and job.phase ~= "encode" and job.phase ~= "verify" and job.phase ~= "write" and job.phase ~= "done" then
			if not job.raw then release(job); return end
			failure(job, "Window context discovery timed out")
		end
		if job.phase == "read" then
			if api.fs.exists(job.response) or api.fs.exists(job.done) then release(job); return end
			-- A bounded read rejects special files and final-component symlinks. The
			-- CLI owns the preexisting private directory; this code never creates it.
			local ok, raw = pcall(api.fs.read, job.request, MAX_REQUEST)
			if not ok or type(raw) ~= "string" or #raw > MAX_REQUEST then release(job); return end
			job.raw = raw
			local decoded, request = pcall(api.json.decode, raw)
			local valid = decoded and type(request) == "table" and request.schema == 1 and paneSelector(request.pane)
			if valid then for key in request do if key ~= "schema" and key ~= "pane" then valid = false end end end
			if not valid then failure(job, "Invalid window context request"); return end
			job.selector, job.phase = request.pane, "hosts"
		elseif job.phase == "hosts" then
			job.hosts, job.phase = hostMap(cx), "panes"
		elseif job.phase == "panes" then
			local panes = paneMap(cx)
			local selected = job.selector == "@focused" and job.focused or tonumber(job.selector)
			if job.selector == "@focused" and selected and panelTarget then
				job.owner = panelTarget(cx, selected)
				if job.owner then selected = job.owner.pane end
			end
			job.ids, job.targets, job.records, job.index = {}, api.json.decode("[]"), {}, 1
			for pane, info in panes do
				local host = job.hosts[pane]
				if (job.selector == "all" or pane == selected) and info.kind == "agent" and info.exited == nil
					and host and host.kind == "remote" and host.state == "connected" then table.insert(job.ids, pane) end
			end
			table.sort(job.ids)
			job.phase = "inspect"
		elseif job.phase == "inspect" then
			local pane = job.ids[job.index]
			if not pane then job.phase = "recheck-hosts"; return end
			-- One bounded native surface read per fresh callback; no focusing, graph
			-- publication, HTTP, process, clipboard, or broker work on this path.
			local target = M.destination(cx, pane, job.hosts[pane])
			if target and (not job.owner or (target.destinationId == job.owner.destinationId and target.host == job.owner.host)) then
				if #job.targets >= MAX_TARGETS then failure(job, "Too many eligible panes for one discovery reply"); return end
				table.insert(job.targets, { pane = M.paneId(pane), destinationId = target.destinationId })
				job.records[pane] = target
			end
			job.index += 1
		elseif job.phase == "recheck-hosts" then
			job.hosts, job.phase = hostMap(cx), "recheck-panes"
		elseif job.phase == "recheck-panes" then
			local panes = paneMap(cx)
			for pane, target in job.records do
				local host, info = job.hosts[pane], panes[pane]
				if not host or host.id ~= target.host or host.kind ~= "remote" or host.state ~= "connected"
					or not info or info.kind ~= "agent" or info.exited ~= nil then
					failure(job, "Window context changed during discovery"); return
				end
			end
			job.report, job.phase = { schema = 1, targets = job.targets }, "encode"
		elseif job.phase == "encode" then
			job.bytes = api.json.encode(job.report)
			if #job.bytes > MAX_REPLY then job.bytes = api.json.encode({ schema = 1, error = "Window context reply exceeds the size limit" }) end
			job.phase = "verify"
		elseif job.phase == "verify" then
			if api.fs.exists(job.response) or api.fs.exists(job.done) or api.fs.read(job.request, MAX_REQUEST) ~= job.raw then release(job); return end
			job.phase = "write"
		elseif job.phase == "write" then
			if api.fs.exists(job.response) or api.fs.exists(job.done) or not api.fs.exists(job.request) then release(job); return end
			api.fs.write(job.response, job.bytes)
			job.phase = "done"
		elseif job.phase == "done" then
			if api.fs.exists(job.request) and api.fs.exists(job.response) and not api.fs.exists(job.done) then api.fs.write(job.done, "1\n") end
			release(job)
		end
	end
	function discovery.route(req, cx)
		if type(req) ~= "table" or type(req.url) ~= "string" or req.url:sub(1, #PREFIX) ~= PREFIX then return nil end
		-- Claim even malformed action-like URLs without interpreting or forwarding
		-- them. Only the exact nonce grammar can perform any filesystem work.
		local nonce = #req.url == #"omp-bridge-cli://context/" + 32 and req.url:match("^omp%-bridge%-cli://context/([a-f0-9]+)$")
		if not nonce or #nonce ~= 32 or not cx then return { handled = true } end
		local now = api.now()
		-- A native budget interruption can discard a callback. Expire its bounded
		-- slot on the next request rather than wedging discovery until reload.
		for _, stale in active do if now > stale.deadline + 1000 then release(stale) end end
		if now - rateStart >= 1000 then rateStart, rateCount = now, 0 end
		if active[nonce] or activeCount >= 4 or rateCount >= 16 then return { handled = true } end
		rateCount += 1
		local directory = api.plugin.data .. "/binding-cli/" .. nonce
		local job = { nonce = nonce, phase = "read", focused = cx.session:focused(), deadline = now + 10000,
			request = directory .. "/request.json", response = directory .. "/response.json", done = directory .. "/done" }
		active[nonce], activeCount = job, activeCount + 1
		schedule(job)
		return { handled = true }
	end
	return discovery
end

return M
