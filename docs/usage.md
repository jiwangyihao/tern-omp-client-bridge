# Setup and usage

## Binding-authorized native tools

Update the broker, client service, OMP extension and both Tern plugin halves
together. Copying a package does not upgrade an already-running service or reload
an extension in an existing conversation. Use the host's supported extension/plugin
reload controls; do not reset Tern's daemon state or restart a conversation merely
to repair pane addressing. Existing device credentials are retained. Multi-client
membership uses protocol 3: upgrade the broker, participating clients and extensions
together. Do not retry a rejected named call without its `clientId` against an older
broker. A broker restart resets session membership; paired identities do not grant
access until a viewer binds them to the conversation again.

The interactive OMP extension publishes invisible destination metadata in its native
composer dock, without a visible **Client bridge** button or click action. Its locator
names one live authenticated draft channel; it is not a credential. Use Tern's
**Toggle Bridge** entry, which discovers this metadata rather than a pane title or
reconstructed numeric ID. Native rendering, ordinary text and large-paste
choices remain in OMP. Recognized image-path pastes automatically enter OMP's image
loader, including Tern's direct `pasteText` delivery. Binding, explicit text paste and verified attachments are delivered by
the paired broker channel and checked against the captured destination/session/draft.
Submission rotates the draft token; reconnect replaces the locator. A pending
operation never follows focus, adopts the new draft or replays after uncertainty.

Panel diagnostics use the `[omp-client-bridge:panel]` prefix in Tern's native log.
They record plugin load, entry dispatch, target eligibility, panel HTTP response,
target-change checks and native block creation. Random window and operation counters
correlate events without recording session/device/destination IDs, URLs, paths,
user text, tokens or exception messages. Logging is bounded to 40 events plus one
rate-limit marker per 10-second window; logger failure cannot block the action.
An absent entry event is evidence only after the updated plugin's `loaded` event
is observed and rate limiting is excluded. A successful HTTP response alone does
not prove native panel creation; inspect `panel.block.result` and `panel.opened`.

On OMP 18 the adapter subclasses `CustomEditor` and is installed only in an empty
composer without pending attachments. OMP 19.2.1 and 19.3.0 keep their own reactive composer:
focus it and paste a readable image path to insert a native image attachment.
Replacing selected text in Tern is a literal edit, not a paste event. If a directed
image paste falls back to text (for example, with a modal focused), the Bridge
reports the failed handoff; inspect the unsent draft before retrying. Existing
drafts are not hot-swapped. Open a new conversation after upgrading the extension.
No model request is needed. A client-only path is not a transfer: Tern's native upload
or the Bridge upload entry must stage those bytes first.

Client and broker releases must also agree on transport liveness probes. The
broker challenges the actual Client through the relay every 15 seconds and
releases an unresponsive connection after a 30-second response deadline; a
surviving relay's WebSocket pong does not renew Client ownership. The Client
disconnects after 60 seconds without a valid broker probe. These bounds assume
the process event loops are running; sleep or a stalled process can interrupt
the connection. Relay EOF/output drain is limited to five seconds.

Reconnect preserves the saved identity, but never replays a tool or
human transfer. An already-dispatched operation can have an unknown outcome;
inspect its original destination before retrying. A live duplicate identity is
still rejected. Upgrade Client and broker together: 0.3.1 peers do not implement
these probes and must not be mixed with the updated transport.

Cancelling while an attachment receipt is in flight does not discard that
receipt. The bridge still requests cancellation promptly, but if native OMP has
already accepted the attachment, confirmed handoff remains authoritative and
late cleanup errors do not relabel it as a failed or cancelled upload. Cancellation
does not undo an attachment already handed to OMP.

When the opt-in [legacy floating panel](#legacy-floating-panel) is enabled, the
running Bridge panel floats over the selected OMP at its top-right corner,
initially focused for interaction. One-time glance/focus initialization uses the
native `layout.float` API, constraining its initial cells by the native frame,
and preserves later user sizing.
Its public snapshots travel through the authenticated broker, and the host block
closes itself. The installer records `serverControlFile` alongside `controlFile` in
the plugin configuration; by default it is the sibling `server.json` on that host.
Never substitute a client-machine endpoint or put either bearer into a widget/link.
Opening and heartbeat publication are separate operations: a late heartbeat cannot
recreate a closed panel. Closing or relocating the display does not cancel uploads.

This uses the exact-pane layout API directly in the plugin; it does not invoke
a CLI daemon command or reconstruct numeric pane IDs. It does not fix Tern
globally or change the separate cold-host setup/bootstrap transport below.
If that older initialization surface is affected, use the documented manual
installation commands rather than deleting daemon state or rewriting pane IDs.

### Agent-host tools do not require a Client

Ordinary server paths and `eval`/`bash` with the default target or `target="agent"`
execute through OMP's native agent-host implementation. They do not require a
connected Client, a selected Client, or a live broker. Native approval and Bash
denial rules remain owned by that OMP runner's Settings instance.

Only Client routes (`target="client"`, `client://` paths and client-owned handles)
require the Bridge's current conversation policy and routing state. Missing state
fails closed for those routes; it never redirects them to the server. Native
`session_branch`, as well as `session_start` and `session_switch`, refreshes the
Bridge conversation identity. A missing Client policy must not disable server tools.


## Initialize from Tern

Use a plugin package/revision containing the root `plugin.toml` (0.3.0 or newer).
Install it through Tern's native plugin installer, then choose **OMP → Set up
Bridge** in the command palette. Installing or loading the plugin does not
download runtimes, contact an SSH host, or start background services.

1. Install only the client-side plugin, then open **Set up Bridge**. If the current
   host already provides the native setup block, its sidebar opens directly.
2. On a cold remote host, review one **interface-only** preparation confirmation.
   The client sends the small UI package through Tern's existing connected-host
   command transport in an owned temporary preparation pane. This stage requires
   no new SSH connection, Bun, SDK dependencies, broker/client, or OMP restart.
   The separate `omp-bridge-setup` package cannot replace a full Bridge installation.
   Choosing the local sidebar instead retains the intended remote installation target.
3. 侧栏区分 Tern 主机和本机 SSH 连接配置。打开已选主机时先用本机 OpenSSH
   解析配置，不进行 SSH 登录；字面 `Host` 别名与有效 hostname、显式账号及端口
   相符时成为候选。已保存映射优先，关联配置别名其次，原生地址最后。
   **Change** 选择另一主机后会开始有界预检；显示名称不会直接当成 SSH 地址。
4. 未编辑的 **Check SSH** 按顺序尝试最多 6 个关联候选，首个通过后进入审核，
   保留各次失败原因。**Find SSH alternatives** 显式重新发现候选。
   在 **SSH destination** 中使用原生下拉选择或直接编辑，检查只使用输入的目标；
   失败保留该值，不悄悄换回 IP 或其他别名。相同目标的心跳和无关状态更新
   不再覆盖正在编辑的文本、光标、选区或撤销历史。
5. 核对实际 SSH 目标与安装范围，再通过原生按钮点击 **Install** 才授权下载运行时、依赖、
   安装集成或启动服务。改变地址后必须重新检查，未知锁恢复仍须单独确认。
   安装过程包含原生进度条与折叠日志。失败直接显示可编辑输入和具体错误；**Details** 展开额外说明。
6. Progress, failure and readiness stay in the sidebar. Hiding it does not cancel
   an approved background installation; reopening retains its state. Missing
   completion callbacks are marked unverified/interrupted, never inferred successful.
   To finish the view handshake, open Bridge from an OMP conversation on the
   installed remote host with its Bridge extension loaded. An existing compatible
   conversation is sufficient; a local OMP conversation is not that remote target.
   Waiting for local endpoint metadata, host-plugin reload or service upgrades is
   shown separately and does not turn verified installation into a reinstall request.

**跨平台配置解析**：`ssh -G -v` 提供真正的有效配置和已读取文件路径；插件只枚举
安全的字面别名，`Include`、`Match`、`IdentityFile`、`ProxyJump` 等语义交给
OpenSSH。Windows 同时支持系统 OpenSSH 与 Git/MSYS 工具链：POSIX 风格配置
路径由实际 SSH 程序同目录的 `cygpath.exe` 转成 Windows 路径，不猜安装盘符。
macOS/Linux 保留原生 POSIX 路径。解析可能执行用户自己配置的 `Match exec`，
因此不能称为完全没有本机副作用；插件不修改 SSH 配置、信任文件或复制密钥。

发现最多读取 16 个配置文件、累计 256 KiB、枚举 64 个字面别名；发现限时 30 秒，
整轮自动检查限时 90 秒。无法安全枚举的模式、读取/转换失败、超限或不透明
Tern 地址无法唯一关联时会提示，并保留手动入口。匹配配置或登录成功不是两条
通道同机的密码学证明，安装前仍须审核目标。

The target is captured at selection: switching tabs or the current host does not
retarget installation. Replacing/disconnecting the selected native host before
confirmation requires a new selection. Remembered mappings are scoped to exact
connection addresses in native plugin storage; another host's previous SSH target
is never substituted. Existing OMP sessions and bindings are unchanged.

Opening Bridge from another session closes its previous owned display and creates
the display in the caller's current tab, without revealing the old session. Closing
and reopening preserves installation receipts and approved targets; moving the
display never retargets an in-flight transfer or installer. PiP initialization
changes only the newly owned panel; heartbeat publication never reapplies geometry.

Registration alone does not authorize agent operations: manually bind a device
to the intended OMP session. Binding enables native tools under the client's own
Agent policy and OS permissions, without additional plugin capability toggles.
Installation does not modify global runtimes, shell profiles, Tern keybindings,
SSH credentials, or unrelated configuration.
Client registration is authenticated before the plugin's connection is saved.

Managed services survive initializer and SSH command exit. Healthy existing
services are reused without claiming ownership of manually started processes.
An older running package remains identified as such; a staged update is not proof
that a running service has upgraded. Follow any reported reload/upgrade requirement.
An isolated Tern configuration is not automatically reloaded into the default daemon.
**Reload host plugin** and **Service update required** remain explicit attention
states even when an OMP view exists; merely connecting does not complete those gates.

Interrupted setup locks with demonstrably dead owners can be recovered. Unknown
ownership requires the explicit recovery choice in the setup confirmation; first
ensure no other initialization is running. Live owners are never removed.

Private setup progress and logs live beneath this plugin's Tern data directory;
runtime and immutable package releases stay there rather than in the watched
plugin source directory. Do not delete those releases while services or loaders
still reference them. The commands below are advanced/manual alternatives, not
additional steps required after successful plugin-led initialization.

## Prerequisites and roles

The **agent host** runs OMP, the bridge broker, and an SSH server. Each **client
device** runs Tern and its own outbound bridge client in the interactive user's
session. Tern's existing remote connection is not the bridge's executor channel;
the companion client starts its own SSH process.

Runtime requirements on both machines:

- Bun **1.4.3 or newer** and a complete package with pinned dependencies. Plugin-led
  initialization provisions these privately; manual deployment must provide them.
  The native SDK dependencies are pinned to **18.10.4**. Node alone is not the service runtime.
- Filesystem permission to create private bridge state. On Windows, the private
  ACL implementation requires `powershell.exe`.

Additionally:

- The agent host needs a [compatible OMP version](compatibility.md#version-and-packaging-contract)
  with native same-name tool delegation, session-scoped Settings and the appropriate
  interactive editor or composer. Load through OMP's native extension loader, not an ad hoc
  imported extension object. `install-omp` verifies its candidate using the installed
  OMP executable before replacing the owned entry. Same-volume loader imports use
  canonical relative paths so the host can rewrite SDK imports into its own registry;
  cross-volume Windows entries use the host's exported module loader. A successful
  private Bun import alone is not proof of native extension compatibility.
- The client needs Tern's native plugin APIs used by `tern/window.luau` and OpenSSH
  `ssh` on `PATH`. Establish and verify the SSH host key yourself first. Configure
  noninteractive authentication: the bridge uses `BatchMode=yes`, disables agent
  forwarding, and does not prompt for passwords or host-key acceptance.
- Python Eval needs a locally installed interpreter supported by the SDK; automatic
  provisioning is disabled. Browser/desktop/ADB have additional prerequisites in
  [Compatibility](compatibility.md). No model credentials are needed by the
  execution-only companion.

Tern's native GUI must be normally signed in. A separate test configuration does
not inherit another profile's login or first-run setup; complete those steps in
that profile without copying credentials. Desktop input and GUI acceptance also
require an unlocked interactive session. The bridge does not bypass account,
extension-trust, screen-lock, or OS-permission gates.

If Tern lists the focused remote pane as an agent but cannot return its native
surface for that same opaque pane ID, Bridge refuses to send input and reports a
native pane-addressing failure. Switching to another conversation or reinstalling
the OMP extension is not a verified fix for that separate Tern API failure. Do not
decode or rewrite pane IDs in the plugin, or select a different pane by its title.

Use a trusted SSH configuration alias, such as `bridge-agent`, for the intended
agent host/account. This alias is an example, not a bundled SSH configuration.
Ensure a normal SSH connection works before starting the bridge.

## Advanced: install from source on both machines

Run these commands in your chosen installation parent directory on each machine,
then keep the checkout in place:

```sh
git clone https://github.com/jiwangyihao/tern-omp-client-bridge.git
cd tern-omp-client-bridge
bun install --frozen-lockfile --ignore-scripts
bun src/cli.ts --help
```

These commands also work in a native Windows PowerShell terminal with Git and Bun
on `PATH`. Do not substitute a WSL checkout for the Windows client. All commands
below using `bun src/cli.ts` run from this checkout, unless an absolute path is
shown. A published global package is not assumed.

### 1. Agent host: install OMP integration and start the broker

```sh
bun src/cli.ts install-omp
bun src/cli.ts install-tern
bun src/cli.ts server
```

`install-omp` writes only
`extensions/tern-omp-client-bridge/index.ts` beneath the native SDK's agent
directory (`getAgentDir()`). Its output reports the actual loader and entrypoint.
It does not edit global settings. To select a different native agent directory,
pass `--target` with that directory; make sure OMP actually uses the same directory.
The loader imports this checkout by file URL, including on Windows. Moving or
removing the checkout breaks it; rerun the installer after relocating.

The remote Tern daemon also needs this package's `host.luau` block definition.
Run `install-tern` on that host using the configuration directory its Tern daemon
actually uses (`--target` for an isolated configuration), then reload its plugins.
This does not move clipboard access or the client UI bearer to the remote host.

Keep `server` running in its terminal. It prints a `broker-ready` record with a
loopback URL and writes private endpoint metadata. An omitted port selects an
ephemeral port; `--port` accepts integers from 1 through 65535. No public listener
or inbound laptop connectivity is needed. Restart OMP yourself after installing
its extension, and open it through Tern's normal remote workflow.

### 2. Client device: install the Tern plugin

```sh
bun src/cli.ts install-tern
```

This installs the root `plugin.toml` and complete package payload, including the
entries beneath `tern/`, into the native Tern plugin directory. It merges
`controlFile`, `serverControlFile` and the machine-local absolute `ternExecutable`
into this plugin's configuration, preserving unrelated settings. This finite
maintenance command does not start services or reload applications; use
**Set up Bridge** for consented initialization.

Both installation and consented setup resolve the native CLI on the machine
running them: an explicit `--tern-executable` override, a usable saved path,
`PATH`, then bounded platform installation locations. Explicit invalid paths fail
instead of silently selecting another executable. Stable symlink entrypoints are
retained so an application update can replace their targets. For a custom location:

```sh
bun src/cli.ts install-tern --tern-executable "/opt/Tern/bin/tern"
```

On native Windows, pass the actual `.exe`, not a `.cmd`/`.bat` wrapper:

```powershell
bun src/cli.ts install-tern --tern-executable "C:\Program Files\Tern\tern.exe"
```

`setup --tern-executable` refers only to the client device and is never forwarded
over SSH; the agent host resolves its own executable. Spaces and legal filename
characters remain in one argv element, without a shell or global PATH changes.
Windows drive-qualified and UNC executable paths are supported. Do not copy this
machine-local setting between operating systems. If the CLI moves, rerun setup or
the installer with its new path, then reload the plugin. The CLI remains necessary
for setup and plugin reload, but is no longer used for PiP.

The native UI changes described here are included in **0.5.0-beta.3**. PiP uses
Tern 0.9.9 window layout APIs and requires neither daemon socket metadata nor a
CLI control process. Successful installation/setup removes obsolete `ternPaneSocket`;
the historical `--tern-pane-socket` flag is rejected. Reinstallation preserves a
saved absolute `controlFile` when no override is supplied, as well as the existing
identity and unrelated configuration. Isolated installations still require using
the intended Tern profile for plugin loading; an install target does not switch
a running application's profile. Historical `v0.5.0-beta.2` CLI-based PiP facts
remain historical.


Default Tern locations:

| Platform | Plugin configuration root | Plugin data root |
| --- | --- | --- |
| macOS | `~/Library/Application Support/Tern` | Same root |
| Windows | `%APPDATA%\Tern` | `%LOCALAPPDATA%\Tern` |
| Other platforms | `$XDG_CONFIG_HOME/tern`, otherwise `~/.config/tern` | `$XDG_STATE_HOME/tern`, otherwise `~/.local/state/tern` |

The installed plugin is `plugins/omp-client-bridge`; its configuration is
`plugin-data/omp-client-bridge/config.json`. `install-tern --target PATH` places
**both** roots beneath `PATH`; `TERN_CONFIG_DIR` has the same root-selection effect
when `--target` is omitted. This does not tell a running Tern to use that directory:
its own configuration must match. Conflicting unrelated files, links, or manifests
are rejected rather than overwritten.

### 3. Client device: start the outbound executor

The default relay command is `tern-omp-bridge relay`. It works only if that package
binary and the required Bun runtime are available in the remote noninteractive
SSH environment. For a source checkout, explicitly supply the remote command.

For example, **if** the agent-host checkout is `/srv/tern-omp-client-bridge` and
`bun` is on the remote noninteractive `PATH`, run on the client:

```sh
bun src/cli.ts client --host bridge-agent --name Workstation --remote-command 'bun /srv/tern-omp-client-bridge/src/cli.ts relay'
```

Replace the alias and remote installation path with your configured values.
Use an absolute Bun executable path in `--remote-command` if SSH does not inherit
its installation directory in `PATH`. The string is interpreted by the **remote
SSH account's shell**; quote paths with spaces for that shell, not the client's
shell. It must execute only the relay protocol on stdout: shell startup banners
or extra output corrupt that stream. You do not manually run `relay` in a terminal.

A native Windows client can start the same outbound connection in PowerShell:

```powershell
bun src/cli.ts client --host bridge-agent --name WindowsWorkstation --cwd 'C:\Projects\Example' --remote-command 'bun /srv/tern-omp-client-bridge/src/cli.ts relay'
```

The client working directory must already exist. If `--cwd` is omitted, native
execution starts in the client user's home directory, not the agent-host project.
Choose a non-sensitive `--name`; otherwise first-time identity creation uses the
machine hostname as its display name.

`client-ready` means the local UI endpoint is ready, **not** that SSH registration
has succeeded. Check Tern's connection/device status before invoking client tools.
Each client needs its own identity/state directory; do not copy `identity.json`
between machines.

### Bind once; use native safety rules

Manually selecting a paired device authorizes this session's Agent to use its
native file, Bash and Eval tools. Browser/computer helpers follow the client-local
native settings and OS permissions. Installed ADB runs through native execution;
its availability is reported separately from USB/debugging authorization.

There is no plugin capability list or `--allow` option. Stay unbound for human
transfers without agent access. Unbinding prevents new client invocations;
already-dispatched work retains its captured device and native cancellation.

The executor loads the client's own native Agent configuration, not the server's
policy, and preserves native approvals and denials. Binding is not OS isolation:
native code execution can access resources available to that OS account.
See [Security](security.md).

## State directory selection

`TERN_OMP_BRIDGE_HOME` overrides the bridge state root. Otherwise:

| Platform | Default state root |
| --- | --- |
| macOS | `~/Library/Application Support/tern-omp-client-bridge` |
| Windows | `%LOCALAPPDATA%\tern-omp-client-bridge`, falling back to the user home as parent |
| Other platforms | `$XDG_STATE_HOME/tern-omp-client-bridge`, otherwise `~/.local/state/tern-omp-client-bridge` |

`server`, `relay`, and `client` accept `--state-dir PATH`. A custom **agent-host**
root must match in three places: `server --state-dir`, the remote `relay
--state-dir`, and `TERN_OMP_BRIDGE_HOME` in the process launching OMP. The extension
has no CLI `--state-dir` flag of its own. Setting the environment only on your
client does not configure the remote host.

For a custom **client** root, match `client --state-dir PATH` with
`install-tern --control-file PATH/client.json`, or set `TERN_OMP_BRIDGE_HOME` for
both commands. On Windows, a concrete form is:

```powershell
bun src/cli.ts install-tern --control-file 'C:\BridgeState\client.json'
bun src/cli.ts client --host bridge-agent --state-dir 'C:\BridgeState' --remote-command 'bun /srv/tern-omp-client-bridge/src/cli.ts relay'
```

The control file is **`client.json`**, never `identity.json`. Do not paste either
file into an issue or chat. Run one client service per chosen client state root.

## Choose the shared execution target

Open the device selector in the intended remote OMP conversation. Add each
online, paired device that this conversation may use. Adding B keeps A bound;
removing A keeps B bound. An offline member can be removed but cannot be added
back until it reconnects. Opening the list does not grant access. Changes apply
only after a fresh check of the conversation, draft, binding revision and
device choices. All viewers manage the same membership. New sessions start
empty; **This device** identifies the viewer, not an implicit execution target.

**Routing rule:** with one bound client, `clientId` is optional. With two or
more, supply one bound device's exact ID on each client call, even if only one
is currently online. The Bridge status and model-visible binding snapshot list
IDs alongside names. Names are for display; choosing a name, or choosing the
first online device, is not a fallback. Separate calls may run concurrently
on A and B; a single call never runs on both.

The selected device is captured before dispatch: updates, cancellation,
background results, snapshots and process handles keep their original owner.
Do not pass a handle obtained on A with B's `clientId`. Membership changes
do not copy kernels, cookies, shell state or handles across devices.

### Bind from the Tern command line

For **viewer** binding, run `tern-omp-bridge binding` on the paired client device where the Tern window runs, using the matching CLI and window plugin (v0.6.4 or later). If the package binary is not on `PATH`, use Bun ≥1.4.3 and `bun /absolute/path/to/the/package/src/cli.ts binding …` from a dependency-complete copy. Viewer binding needs no broker upgrade, restart, new pairing, model invocation or UI click. A shared SSH shell on the agent host is not a substitute for the initiating viewer.

```sh
tern-omp-bridge binding sessions                 # OMP conversation IDs and pane IDs in this window
tern-omp-bridge binding list --pane "$pane"      # exact client IDs, online status and membership
tern-omp-bridge binding status                  # currently focused remote OMP draft
tern-omp-bridge binding bind "$A" --session "$omp_session"
tern-omp-bridge binding bind "$B" --session "$omp_session"     # keeps A
tern-omp-bridge binding unbind "$A" --pane "$pane"             # keeps B
tern-omp-bridge binding switch "$C" --pane "$pane"             # replaces the entire set with C in one revision check
tern-omp-bridge binding clear --session "$omp_session"          # explicitly removes every member
tern-omp-bridge binding status --pane "$pane" --session "$omp_session" --json
```

`$A`, `$B`, `$C` are **IDs from `binding list`**, not display names. `bind` and `unbind` are set operations, not toggles; repeating an already satisfied choice need not advance the revision. You may remove an offline member; you cannot newly add an offline or unknown device. `switch` is not a default-client selector and is not an unbind followed by a bind. Already running work keeps its original device.

- Without a selector, the command uses the selected window's focused OMP pane. If focus is on a shell, specify an exact pane from `binding sessions`; no “last OMP” fallback. Pane IDs are window-scoped. `--session` means the **OMP conversation ID**, not a Tern workspace, title or tab. It must resolve in that window through this client's broker. If multiple panes match, supply both selectors. Neither form changes focus.
- From a local Tern pane, the native CLI routes to its window. From another terminal, explicitly select an existing trusted window control endpoint: start the intended Tern window with `tern --control /absolute/private/tern.sock`, then add `--control /absolute/private/tern.sock` to the Bridge command. A loopback TCP port is also accepted. Never forward a window control endpoint to someone else or rely on a guessed `/tmp/tern.sock`.
- The CLI reads the local plugin's saved `ternExecutable` and `controlFile`. `--plugin-data ABS_PATH` selects a different local plugin-data directory, **not** a broker state directory; `--tern-executable ABS_PATH` selects a different native CLI. `--json` emits an array for `sessions` or one report for other verbs: `pane`, `sessionId`, the originating `device`, `binding` (including revision and last change/actor), and `devices`. Errors exit nonzero.
- Commands operate on the draft resolved for this invocation, not whichever tab is active later. A concurrent change can reject a stale revision. A lost mutation receipt is **unconfirmed**, even when a later snapshot happens to contain the requested members. Inspect `binding status --session …`; the CLI does not submit it again. All viewers' normal menu and hover card follow the same broker updates.

**Why a Bridge command?** In Tern 0.9.42, `tern plugin` manages packages and `tern ctl plugins run` runs an action with no business arguments or result (`tern docs reference/cli`, `tern docs guides/commands`). The Bridge command uses real `tern ctl` for window-scoped discovery, then the paired client's existing authenticated UI protocol for the operation and its receipt. It does not install a `tern` shim, simulate clicks or grant Carly a binding tool.

### Bind directly on the Linux agent host

With the upgraded broker running, log into the **broker's OS account** and use
its dependency-complete CLI. On a broker-only host the following commands use
the private administrative Unix socket. They need **no `client.json`, no local
paired client, and no Tern window or `--control`**. Use `bun src/cli.ts` from
the verified v0.6.7 package if `tern-omp-bridge` is not on `PATH`.

```sh
tern-omp-bridge binding sessions --json                  # live OMP conversation IDs and server pane IDs
tern-omp-bridge binding list --json                      # online paired devices, even with no sessions
tern-omp-bridge binding status --session "$sid"          # all members, including retained offline ones
tern-omp-bridge binding bind "$A" --session "$sid"       # add, preserving other members
tern-omp-bridge binding bind "$B" --pane "$pane"         # native server pane from sessions
tern-omp-bridge binding unbind "$A" --pane "$pane" --session "$sid"
tern-omp-bridge binding switch "$C" --session "$sid"     # replace the entire set atomically
tern-omp-bridge binding clear --session "$sid"            # remove all members
tern-omp-bridge binding status --server --state-dir /absolute/broker-state --session "$sid"
```

- `--state-dir` selects the broker's state directory and implies server mode;
  omission uses `TERN_OMP_BRIDGE_HOME` or the normal Linux state root. Use
  `--server` / `--viewer` explicitly on a dual-role machine. Viewer-specific
  flags select the existing viewer path; failed requests never retry with a
  different authority. An old broker must be upgraded at an approved cutover.
- Server `sessions` and `list` are global; do not pass selectors to them.
  `status` and mutations take an exact OMP session ID and/or a **server-native**
  decimal pane ID, not a pane title or the viewer's window-packed ID. From a
  valid Tern pane the native `TERN_PANE` can select the target. From a plain
  SSH shell supply a selector; there is no first-session fallback. If multiple
  live conversations report the same pane, add `--session`. Unknown, closed,
  merely observed, or mismatched targets are refused. An empty `panes` array
  means the host registered a conversation but did not supply a native pane.
- The broker chooses the actor. An admin change reports `kind: server-admin`,
  `id: server-admin:local`; client changes retain their signed device ID and
  name. Both publish to the same UI/OMP watches and use the same revision and
  offline-member rules. A stale revision or changed registration must be read
  again; a lost response means **unknown**, not “safe to repeat”.
- The local socket is for this OS account, not a remote HTTP endpoint. Do not
  forward or loosen it. [Deployment and restart impact](installation.md#升级与回退)
  includes the required maintenance window and explicit reauthorization.

### Control online clients directly on the Linux agent host

On the Linux agent host, the broker's OS account can also invoke online paired
clients directly over the same private `0600` administrative Unix socket
(`admin.sock`), **without an OMP session, session binding, or Tern window**.
Connected protocol-3 clients (`v0.6.5` and newer) need no client-side upgrade;
their native client-local safety policies and OS permissions still apply.

```sh
# 1. List online registered clients (exact client IDs, names, platform/arch)
tern-omp-bridge client list
tern-omp-bridge client list --state-dir /absolute/broker-state --json

# 2. Run a command directly on an online client (by exact ID or unique online name)
tern-omp-bridge client exec client_abc123 -- uname -a
tern-omp-bridge client exec Workstation --cwd /tmp --timeout 10000 -- sh -c 'echo out; echo err >&2; exit 7'
tern-omp-bridge client exec Workstation --command 'pwd && ls -la' --json
tern-omp-bridge client exec WindowsBox --cwd 'C:\Users\Alice\Projects' --command 'pwd'

# 3. Push a local file (text or binary, e.g. PDF/script) with end-to-end SHA-256 verification
tern-omp-bridge client push Workstation ./report.pdf /tmp/report.pdf
tern-omp-bridge client push WindowsBox ./report.pdf 'C:\Users\Alice\Downloads\report.pdf' --json

# 4. Pull a remote file from an online client with end-to-end SHA-256 verification
tern-omp-bridge client pull Workstation /tmp/output.bin ./output.bin
tern-omp-bridge client pull WindowsBox 'C:\Users\Alice\Downloads\output.bin' ./output.bin --json
```

- **Target matching:** `<CLIENT_ID_OR_NAME>` matches an exact online client ID
  first, otherwise a unique online display name. If multiple online clients
  share the same name, the command fails closed and lists their exact IDs so
  you can specify one unambiguously. Offline or unknown targets are rejected.
- **`client exec`:** Uses the client's native `bash` executor (embedded POSIX
  brush on Linux, macOS, and Windows), captures `stdout` and `stderr`
  separately, streams them to the CLI's `stdout`/`stderr`, and exits with the
  remote command's real exit code (`124` on timeout). Pass `-- <COMMAND...>`
  for literal argv tokens or `--command "<cmd>"` for a shell command string.
  `--timeout` is in milliseconds (`0` disables the command deadline). `--cwd`
  and remote paths are forwarded verbatim to the target client without
  Linux-host path rewriting.
- **`client push` / `client pull`:** Stream arbitrary binary files in chunks
  through a temporary file, verify SHA-256 digests on both ends before atomic
  commit, and dispose their ephemeral client execution context on exit.
- **State directory:** Omit `--state-dir` to use `TERN_OMP_BRIDGE_HOME` or the
  default Linux bridge state directory. The existing `tern-omp-bridge client
  --host SSH_ALIAS ...` daemon command remains unchanged.

## Existing tools, not a second tool family

Execution tools use `target` to select `"agent"` (default) or `"client"`.
File tools select the machine from the path or handle. For either kind of tool,
an omitted routing field, `""`, and `null` all mean unspecified. Gateways that
require every field can send `{"target":null,"clientId":""}` on agent-host calls.
With a single bound device, a client operation can omit the ID:

```json
{"target":"client","language":"js","code":"console.log(process.platform, process.cwd())"}
```

```json
{"target":"client","command":"pwd"}
```

With two bound devices, select by ID. For example, given the bound IDs
`studio-mac` and `build-linux`, these are separate model tool arguments:

```json
{"target":"client","clientId":"build-linux","command":"pwd"}
```

```json
{"clientId":"studio-mac","path":"client:///Users/example/project/README.md"}
```

Use the actual IDs shown for the conversation and keep each tool's native
required arguments. A nonempty `clientId` requires a client operation.
Bridge strips both routing fields before execution. Client Eval has separate persistent JS/Python contexts;
`reset` applies to the selected language/device/context. Subagents use the parent
conversation's binding but separate execution contexts. Client Eval does not
provide model completion, judgment, image questions, or reasoning-agent spawning.
Nested native helpers stay in the client context; unsupported helpers fail.

In Tern, the overrides explicitly delegate `describeCall` and `describeResult`
to the active OMP host's public native renderer registry. Host module identity
is verified before any overrides are registered; a mismatched package-local
renderer is rejected rather than silently imposing another OMP version's style.
Execution routing, approval and result payloads are unchanged. ANSI terminals
retain the previous Bridge presentation. This does not restore pre-execution
Edit streaming previews: no `openArgStream` or resource-bearing preview hook is
installed. Semantic Edit mode is supplied only to describe callbacks, without
changing the tool's execution or preview-wait lifecycle.


**Ordinary Bash uses native embedded brush/POSIX syntax on Windows too.** It is
neither WSL nor an implicit `cmd.exe`/PowerShell session. Run an explicitly chosen
native executable if its syntax is required. Named PTY services use the native
service shell reported by the runtime; unnamed `pty:true` is rejected because the
companion has no OMP TUI overlay. Automatic Bash backgrounding is disabled to
retain ordinary shell state; explicit `async` remains available. Use returned
`proc://` handles for owned service input/output/termination and preserve their
complete provenance. See the native tool documentation for command options.

Windows ConPTY 的交互行输入使用 `\r` 表示 Enter。例如向所属服务写入
`{ path: "proc://my-service", content: "hello\r" }`。单独的 `\n` 可能只回显而
不会提交输入行；Bridge 不会自动转换任意 PTY 输入字节。命令的引用规则须
遵循运行时报告的服务 shell（Git Bash、cmd 或 PowerShell），与普通 Bash
工具始终使用 embedded brush/POSIX 的规则分开。

### Client filesystem paths

Use absolute real paths with an empty URI authority:

- macOS: `client:///Users/example/project/file.ts`
- Windows: `client:///C:/Projects/Example/file.ts`
- Windows UNC: `client:////server/share/file.txt` (a filesystem share, not a bridge
  device selector).

Use forward slashes in these URIs. Percent-encode filename characters such as
spaces (`%20`), `#` (`%23`), and `?` (`%3F`) when needed; native query/selector syntax
remains separate. `client://device/path`, relative paths, backslashes, and malformed
client addresses are rejected, not treated as agent-host paths. There are no
project/download aliases or URI-selected client IDs.

Existing `read`, `write`, `edit`, `grep`, and `glob` route explicit client paths.
Ordinary paths and other native schemes retain their normal routing. Do not mix
agent-host and client paths in one filesystem operation. Copy returned snapshot
headers **verbatim**, including device/context provenance, query, and hash, when
editing. A snapshot from one device cannot authorize an edit to another device's
same-named file; reread after switching or after a version conflict. Returned
bridge-owned artifact/process handles likewise keep their original owner.
Images read as tool results and browser/computer screenshots remain supported
through the native runtime, subject to backend availability.

## Human files and the unsent draft

On this device, focus the intended remote OMP composer. Human transfers originate
on this viewer, independently of the agent binding, including while unbound.
Native text and image paste remain unchanged: no Paste override, asynchronous
text classification, native-command replay, or additional native-paste gate.
Path-shaped plain text does not instruct the bridge to upload a file.

Tern 0.9.18 and later offer the **OMP Bridge** widget to the widget bar: add it
with palette **Edit widgets…**. The bar shows a short label: the bound device's
name, `Unbound`, `Connected`, or a setup/connection state such as `Set up` or
`Waiting`; while uploading it shows the percentage, filling the ring when you
pick the ring style. On Tern 0.9.27 and later, hover to open the connection card:

- Check the **remote host**, workspace and conversation at the top. **From this device**
  is the source of **Paste** and **Upload…**; it does not change when the agent binding does.
- Open **Agent devices** to manage the bound set. Opening does not bind a
  device. Add an online non-member or remove a member (including an offline
  one); other members are untouched. If choices change, reopen the list.
  Use the native picker for longer lists.
- **Transfers** shows active files, progress, **Cancel** and **History**. Approval
  buttons fit their captions and wrap if necessary. **Review** opens the full
  choices if there are more than two or a caption cannot fit Tern's 64-character
  button limit. **Setup** and **Menu** are in the footer. The card shows up to ten device choices
  when expanded, five active transfers and three approvals at once.

Hovering highlights an available button or device row. Pressing a button darkens
its fill and moves it down slightly; with Reduce Motion on, the color feedback
remains without movement.

The action symbols are part of the button labels; they need no image URLs or
icon font. Tern 0.9.18–0.9.26 uses the read-only title and the Bridge menu.

Clicking the widget, its status segment, or **Toggle Bridge** in the native
command palette opens the Bridge menu for the focused remote OMP: **Paste to
remote**, **Upload file…**, **Agent device…**, **Human transfers…**, pending
approvals, **Start / repair Bridge**, and the legacy panel setting. Actions keep
the OMP target that was focused when the menu opened. **Paste to remote** directly
captures clipboard text or an image; **Upload file** directly opens the system
file chooser. Both also have standalone palette commands; neither opens an
intermediate source menu.

**Assign your own shortcut:** the registered action is
`plugin.omp-client-bridge.paste-remote` (palette: **OMP → Paste to remote**).
Merge a chord of your choice into Tern's `settings.json` `keybinds`, for example:

```json
{
  "keybinds": {
    "cmd+alt+v": "plugin.omp-client-bridge.paste-remote"
  }
}
```

The chord is an example, not an installed default; choose an unused chord and
preserve your existing bindings. User bindings override other layers. This
invokes the same explicit one-time paste gesture; ordinary Cmd/Ctrl+V is not
replaced. Focus the intended remote OMP pane first. The separate upload action
is `plugin.omp-client-bridge.upload-file` (palette: **OMP → Upload file**).

Click **Paste to remote** to authorize one clipboard capture. No second Bridge
confirmation is shown. An image becomes a native attachment; otherwise plain
text is pasted into the original draft without submitting it. System permissions
and independently requested native-tool approvals still apply.
Path-shaped clipboard text stays text: it never triggers a file upload. An empty
clipboard reports an error. Terminal control/framing bytes are rejected rather
than executed or silently removed. Native Cmd/Ctrl+V is not overridden.

Choose **Upload file** to open the system file chooser on this device, or drag
a local regular file into the remote composer. macOS uses `NSOpenPanel`, Windows
uses `OpenFileDialog`, and graphical Linux requires `zenity` or `kdialog`.
Select one file and confirm Upload; cancelling uploads nothing. The chooser has
a two-minute deadline and closes if its request or client connection is cancelled.
Images enter OMP's native image-paste handling after upload. Ordinary files enter
a private temporary receiving directory at `STATE_DIR/imports/TRANSFER_ID/` and
their quoted remote paths are appended to the unsent draft. Mixed selections
keep those two paths separate and preserve existing text and attachments. The
bridge neither submits a prompt nor simulates Enter.

Every published receiving directory contains a `README`. Ordinary-file handoff
also adds a draft reminder and a visible notice: **copy/archive the files into
appropriate durable project storage, tell the user where, and work on those
copies—not inside the receiving directory**. The bridge does not choose that
destination or perform the archive automatically. This is guidance, not a
filesystem sandbox. Completed referenced uploads do not expire automatically.
Image-only handoff adds neither file-path prose nor an agent-facing archival
reminder: the agent receives the native image, not a working-directory path.

The right-aligned status control distinguishes unbound, one bound device and
multiple bound devices. Device names in compact status are shortened; the full
binding state is available to the conversation.
Without a resolved target it distinguishes `No session` from `Resolving`;
client disconnects show `Waiting for connection`, and errors show `Needs attention`.
Connection refers to the client/broker link, not proof that a remote OMP pane is usable.
The transfer segment shows `Preparing`, byte-weighted `Uploading 42%`, or
`Handing to OMP`, with the active transfer count when more than one exists.
Unknown upload sizes omit the percentage. Loss of live status shows
`Status unavailable`, not an invented progress value or a promise to resume.
An observed completed handoff shows `Handed to OMP` for five seconds; this does
not mean the prompt was submitted or an image preview finished decoding.
Historical completions do not reappear on reload. Failures and approvals retain
their labeled counts. Progress is aggregated while polling, outside the chrome
formatter's 4 ms budget.
The main control opens the Bridge menu (or toggles the legacy floating panel when
enabled); counts open their respective detail views. Unbound does not prevent
human paste/upload. Uploads continue independently of any menu or panel.
Once the **OMP Bridge** widget is placed in the widget bar, these segments leave
Tern's **Plugin segments** widget so the summary is not shown twice. If neither is
shown, use **Toggle Bridge** rather than changing the widget bar automatically.

### Legacy floating panel

The earlier floating Bridge panel is off by default. Re-enable it with **Legacy
floating panel** in the Bridge menu's **Settings** group, or toggle it with
**OMP → Toggle legacy Bridge panel**. The setting lives in the plugin's data
storage, so every window follows it; disabling it closes an open panel. While it
is enabled, **Toggle Bridge** and the status control open the panel described
below instead of the menu.

The legacy panel is a real plugin Block, not Canvas or an editor replacement. It is
created in a background temporary tab without showing that tab or taking focus,
then floated by exact pane ID over the saved originating OMP owner, still without
taking focus. Tern removes the empty temporary tab; the original tiled tree is
never split, resized or rebuilt, and there is no intermediate visible-tab switch.
The current source supplies `{size={31,13}, focus=false}` to the native API (the published beta.3 used `{32,24}`).
These are terminal-cell hints constrained by the owner frame, not fixed pixel
dimensions. Once the floated surface and owner association are verified,
`cx.layout:focus` focuses the exact panel pane. Tern controls focus growth and
later user sizing; there is no polling resize or permanent geometry lock.

No external command, float-list ordinal or saved socket participates in this
initialization. Context checks still guard session, host, tab, originating OMP
destination and panel ownership. Exact pane IDs remove the former CLI ordinal
dispatch race; they do not make every shared-layout operation atomic.

User focus/tab changes, session/host changes, or target loss stop remaining
initialization. Cancellation before floating closes only the owned temporary
panel; cancellation after floating leaves the existing PiP in place. Late timer
callbacks cannot revive cancelled initialization. Native API failures are
reported; unknown outcomes are not automatically retried. Creation and floating
remain shared session-layout operations. The initiating viewer requests initial
placement and focus once, without
continually restoring either. Another viewer cannot use the panel to read its
own clipboard under the originating window's identity. Opening/focusing never
retargets transfers away from the originating OMP Block.

The panel keeps native buttons, select behavior and bounded scroll areas, with
the approved connection-card skin in `tern/panel.css`. Its 16px intended body
inset accounts for the native pane's existing grid padding through `--tv-px`,
`--tv-py` and `--sf-zoom`, rather than adding both insets. Setup-only styles remain
in `tern/setup-ui/panel.css`; shell metrics, the OMP composer and other plugins
are unchanged. Host name, directory basename and title are bounded display-only
launch labels; they never replace the routing locators or authorize actions.

The native PiP frame owns the title and close action; the body does not repeat
them. A compact workspace identity and source-device line precede the shared
paste/upload action row. The inline agent field is separate from human transfer
actions. Only an explicit membership action applies a choice. Empty transfers
occupy one quiet row beside History; approvals appear only when pending.
Without a live snapshot, the panel shows a concise connection empty state.
These inline selection and compact presentation changes are post-beta.3 source
changes, installed locally for actual-window verification, not new release assets.
See [Tern design reference](research/tern-design-reference.md) for the rationale.

`tern/panel-motion.css` adds 120–160ms control feedback: hover rings, a 1px/0.98
press transform, native-menu entrance and a short Apply entrance. It does not
animate the entire card on each snapshot heartbeat or change the PiP frame.
System `prefers-reduced-motion: reduce` and Tern's `.sf-still` surface disable
these transforms, animations and transitions while retaining visible state cues.

Opening paste/upload choosers refreshes expired destination identity before
showing the chooser, instead of consuming the click and requiring another click.
A known conversation or draft replacement aborts preparation. This performs no
clipboard read, file capture, upload or binding change; those still require the
subsequent human choice and existing validation. Already-dropped files retain
the stricter immediate-pinning contract.

Snapshot copying observes cancellation of its capture request. An abandoned
request removes its private snapshot, including a completed snapshot not yet
claimed for upload. Claiming a capture transfers cancellation ownership to the
upload; a later cancellation of the capture request cannot remove an upload's
files. Original files and other captures remain untouched.

Already-captured drops targeting one view share an in-flight destination
handshake, while each retains its own original conversation/draft checks. One
such validation does not supersede another file's validation.
Receipt freshness is required when admitting an upload. After admission, a new
handshake for the same conversation/draft does not cancel it, including while
upload initialization is pending. The original connection and destination remain
pinned; replacement conversations/drafts still reject and clean up the upload.

Published basenames include their unique index prefix within a 255-byte UTF-8
limit. Truncation preserves complete characters; transfer metadata retains the
original filename.

**Images are handed to the native editor, not pasted as path-only substitutes.**
The supported native image-path formats are PNG, JPEG, GIF and WebP. Other image
formats return an explicit error before bridge draft mutation; export them to a
supported format first. The clipboard reader supplies PNG snapshots. The native
paste interface returns after handoff, while decoding/preview may finish later:
the bridge's `attached` state means handed to OMP, not a separate synchronous
preview acknowledgement. Native image reads and tool screenshots are unaffected.

Use **OMP: Human transfer progress / cancel** to inspect phases, byte counts, and
errors or cancel an unfinished transfer. At most 256 regular files are accepted
per capture; directories and special files are rejected. Completion of an upload
alone is not proof that the editor accepted it. Inspect the draft if the final
receipt is lost; do not blindly repeat a possibly completed transfer. Attached
references cannot be cancelled as partial uploads.

Native input need not pass through bridge validation. The explicit image command
and file-drop path are supplemental entry points. Actual clipboard/GUI gestures,
IME/streaming behavior and Windows/macOS drop targeting require platform evidence.
Tern's drop request lacks an explicit hovered-pane field: the implementation uses
the focused remote pane. Focus the intended composer first and do not assume
cross-pane drops are proven safe. See [Compatibility](compatibility.md).

## Approvals and backend use

On the executing device, keep Tern connected and use **OMP: Pending client
approvals** when the status indicates a pending interaction. Review its actual
operation and choose a displayed option or Reject. No recent local UI, timeout,
cancel, disconnect, or missing approval support means denial. Remote `approved`
flags cannot grant local control. OMP's provider-facing safety handling remains
on the agent host; the device approval is an additional native boundary.

Browser and computer helpers are the existing Eval preludes. Browser execution
uses the client-owned native backend, not the agent host's browser or Tern's
embedded session. Desktop control needs the interactive desktop, native helper,
OS permissions, and human confirmation. ADB runs through existing execution with
an explicit serial, for example `adb -s SERIAL shell ...`; replace `SERIAL` with a
device that is actually attached and authorized. The bridge does not authorize
Android devices or expose an unprotected ADB server.

On macOS, both JavaScript and Python computer calls require the signed
`~/Applications/Bridge.app`. Allow only the Bridge session you requested.
Grant OS permissions to Bridge, never to Bun or a temporary helper. A missing,
older or unverifiable host stops the call; there is no desktop fallback.
Close the computer session to disconnect. Existing OS privacy entries are not removed.

In a writable managed macOS `computer.run` script, pass the decimal window ID
and numeric owner PID from `desktop.windows()` to `await desktop.activate(id, pid)`.
This targets an existing window without launching an application. A successful
raise does not guarantee focus. Check `result.focused`, then recheck both ID and
PID with `await desktop.focusedWindow()` before sending input. Stop on mismatch.

The local confirmation offers **Cancel**, **Allow once**, and **Always allow this
bound host**. Always allow remembers desktop access for the verified local client
installation and signed Bridge host. Host signature or client installation changes
require confirmation again. The private grant is stored at
`~/Library/Application Support/tern-omp-bridge/desktop-grants.json` (0600, directory
0700), not in the Data Protection Keychain. To require confirmation for new
sessions again, choose **Revoke desktop access** in Bridge’s menu or run
`tern-omp-bridge desktop-revoke` locally. Revocation does not terminate already
open sessions; close those separately. **Test only** never remembers permission.
Remembered access skips the confirmation, so revoke it before a new Test only check.

For an isolated keyboard check, select **Test only** in that same local confirmation.
Run `tests/integration/mac-input.acceptance.js` as a computer script in the fresh
session. The bundled window need not be frontmost. Do not move its caret during
the check or retry partial input. `keyboardDelivered` requires received key pairs
and matching text. `inputPermission` (posting), `inputMonitoringPermission`
(listening) and `axPermission` are separate preflights. `appleEventStatus` is
zero only for a matching reply from the bundled app; a nonzero status, including
consent required, is not a pass. The check does not request macOS permissions.

Maintainers with the pinned Apple Development identity can run `bun run build:macos`
from a clean checkout after a frozen install. This builds a native-architecture
`dist-macos/Bridge.app` without installing it. After closing active sessions,
`bun macos/build.ts --upgrade` checks both signatures and atomically exchanges
the installed and staged bundles. A different certificate, bundle identifier or
designated requirement is not an upgrade. Recheck permissions after installation.

### ADB workflow

Run ADB through client-targeted Bash/Eval, not on the agent host. Start with
`adb version` and `adb devices -l`; an empty list is a missing device prerequisite,
and `unauthorized` requires confirmation on the Android device itself.

- Select one authorized serial explicitly: `adb -s SERIAL shell getprop ro.product.model`.
- Read only the authorized log scope, for example `adb -s SERIAL logcat -d -t 100`.
  Device logs can contain private application data; do not publish them unredacted.
- Use `adb -s SERIAL push CLIENT_FILE DEVICE_FILE` and
  `adb -s SERIAL pull DEVICE_FILE CLIENT_FILE` for file transfer. Client paths belong
  to the selected client, not the agent host. Use unique owned fixture paths; do
  not overwrite or delete unrelated device files.
- For screenshots, use client Eval to capture binary stdout from
  `adb -s SERIAL exec-out screencap -p` into a uniquely named client file, check the
  process exit status, then read that file through its `client://` path. Do not
  decode PNG stdout as terminal text. Capture only an explicitly authorized screen.

Executable discovery is not device acceptance. Logs, screenshots, and transfers
must be verified against an actual authorized Android device.


## Approved SSH paths (Phase A)

Optional and disabled by default. One client keeps one registered execution connection. An address change does not change the paired device, the session binding, or the relay command. There is no warm registered standby and no replay of a dropped call. Both ends must support `path-proof/1` to use another endpoint.

1. On the broker host, in its **approved maintenance window**, run `tern-omp-bridge broker-path-key --state-dir ABS_PATH`. It provisions a separate private Ed25519 key if absent and emits only its public PEM. A broker started with this key advertises the capability; provisioning does not restart an existing broker. Transfer the **public** PEM by a trusted channel. Obtain the approved SSH host's Ed25519 **public** key independently as well. Do not learn either key from a candidate probe.
2. On each participating client, use its original `client-resume.json` grant and owner-private plugin data directory. The original SSH profile, authenticated account, credential selection, original device ID and literal managed relay root remain authoritative. Unknown or unsupported profiles are refused, not repaired. Per-route known-host pins are separate from the owner's global trust store. Windows ACL checks are for opted-in paths; do not grant broader access to make a candidate work.
3. Build the eleven-address template **offline**, review its JSON, then explicitly approve it. `--ports` takes a local JSON object with integer port values for `original`, `new`, and `tailnet`; optional `overrides` are keyed by candidate IP. For example: `{"original":2222,"new":2223,"tailnet":2224,"overrides":{"173.231.15.27":2443}}`. Replace these illustrative ports with the effective ports of this client's approved SSH profiles (`ssh -G ALIAS` on an already trusted profile). The template lists O1–O5 `173.231.15.26`–`.30`, N1–N5 `187.52.42.34`–`.38`, and T1 `100.67.121.77`. It enrolls nothing, sends no probes and needs no device key. Other installations can approve a different list. Addresses within one prefix are not independent failure domains.

```sh
tern-omp-bridge paths-template --ports "$PORTS_JSON" --broker-public-key "$BROKER_PUB" --ssh-host-key "$HOST_PUB" > "$REVIEW_FILE"
tern-omp-bridge paths-approve --plugin-data "$PLUGIN_DATA" --file "$REVIEW_FILE"
```

`paths-pause --plugin-data PATH` stops automatic candidate selection and probing; it is **not revocation**. It keeps a healthy active candidate, even if the original is unavailable. `paths-resume --plugin-data PATH` resumes scheduling. `paths-revoke --plugin-data PATH` withdraws the candidate grant: new inbound and outbound business requests fail closed on that path; the original authorized SSH route is the fallback. No command copies identities, changes bindings or relaxes host keys. The normal managed client takes this directory from its resume grant; a foreground `client --host ALIAS --remote-command COMMAND --state-dir STATE --plugin-data PATH` must match the same grant. The authenticated local client endpoint `GET /v1/paths` reports the active path, capability mode, optional scores and error category; a null score is not a zero RTT.

On a healthy authenticated primary, only short proof-only surveys run. Each turn measures at most one other path, with one initial nonce RTT and up to seven further independent nonce echoes (15 s total transport budget). Surveys rotate at about 30 s with jitter. In the last ten minutes a path needs eight successful L3 samples before it can be ranked: p90 RTT + twice successive-sample jitter + 1000 ms times the failed-sample fraction. Ineligible or unknown paths are not assigned a score; on a break they may be **verified** in approved rescue order. A better score never tears down a healthy primary. Trust violations quarantine an address until renewed approval; a verified broker generation change discards old scores and execution contexts, not the host-key quarantine. A genuine legacy original broker can still accept v3 registration on the already approved original SSH path. Missing or malformed proof on a candidate never registers it. An advertised, invalid proof on the original is not a reason to try unsigned registration.

Changing paths within the same generation and client process preserves idle native kernels and their original device ownership. `OUTCOME_UNKNOWN` means an already-sent operation may have taken effect. Do not issue it again automatically; cancellation is not rollback. Phase A does not promise to continue an in-flight tool, restore a kernel across broker/client restart, or recover a lost upload/clipboard result. Neither broker TCP nor the private administrator socket is exposed or forwarded by this feature.

Offline selection and enrollment checks: `bun test tests/unit/client-paths.test.ts tests/unit/path-survey.test.ts tests/unit/path-enrollment-cli.test.ts tests/unit/client-path-approval.test.ts`. The real, isolated Linux OpenSSH acceptance and its portable file list are in [tests/ssh-phase-a/README.md](../tests/ssh-phase-a/README.md). No production devices are prerequisites.

## Shutdown, reconnect, and recovery

Stop foreground `server`/`client` with Ctrl+C. Services also close on stdin EOF or
SIGTERM; redirecting stdin from an already closed stream is not a daemonization
method. There is no installed service manager. Wait for shutdown before starting
another broker in the same state root.

自 beta.5 起，Tern 加载及窗口运行期间通过统一的本机维护入口自动恢复客户端，
并跟随已安装插件准备、校验和切换私有运行包。完整且一致的旧安装记录可自动
迁移；不会为缺少新恢复文件重复重装远端，也不会猜测主机、生成替代身份或改绑。
从未初始化、身份缺失或记录冲突的安装仍须明确审核，历史 `ready` 不代表在线。

已经健康但正在重新连接 SSH 的客户端继续自行重连，不重复拉起。客户端退出
或暂时维护失败会退避重试。更新等待在途调用、未释放快照及持久执行上下文结束；
通过认证的空闲停机接口切换，不按旧 PID 强杀。新版启动失败时安全恢复已验证
旧包，并保留冷却期，避免反复中断可用客户端。共享 broker 和 OMP 会话不重启。

删除 `client-resume.json` 撤销未来自动启动，并保留 `client-resume-initialized.json`，
防止撤销被误识别为尚未迁移的旧安装。已有授权在自动更新中保持不变；启动器
和分离子进程再次校验授权摘要、配置、身份及执行包。删除授权不停止当前服务，
如需停用，还应按原有所有权安全关闭它。手工服务不会被自动维护强制接管。
这些机制属于 Tern 插件及既有客户端，不安装全系统启动服务或改变登录配置。

Beta.7 distinguishes an active-work delay from a legacy client that has no safe
shutdown interface. `Legacy client migration required` does not retry indefinitely;
`Client owner update required` leaves externally managed clients with their owner.
Plugin version and running-client version are separate readiness facts.

Beta.9 keeps window state polling independent of HTTP callbacks. Fetch callbacks
only deposit receipts; a pre-armed driver consumes them outside the fetch hook.
State requests remain single-flight, expire after ten seconds, and retry after
three seconds on failure. Late or superseded receipts cannot replace newer state.
Panel publication and chrome refresh recover their expired ownership without
replaying clipboard, file, paste, binding, or other user operations. Verified
transfer failures remain visible; recovered connectivity does not erase them.

Beta.10 hides native worker consoles on Windows so closing an incidental terminal
window cannot terminate the worker. A failed worker is not silently replaced:
subsequent calls fail with `runtime_context_lost` before dispatch, while the
original interrupted calls retain their original failure and uncertain outcome.
Client `online` and maintenance `ready` do not prove that every execution context
is healthy. Recover through the owning session's context lifecycle after checking
earlier operations and background work; a replacement context has no retained
kernels or handles from the failed worker. Do not restart a shared client merely
to repair one context. Normal session shutdown closes all contexts owned by that
session, not only its main context; account for its subagents before exiting.

Binding snapshots are committed by the host at `before_agent_start`, not appended
to each request's temporary context. Unchanged snapshots retain their historical
position; genuine changes append a new owned snapshot without rewriting old
messages. Deduplication consults the selected committed branch and respects reset
and compaction boundaries. Live broker state still controls tool routing.
After compaction or a mid-loop binding change, the model snapshot is refreshed
at the next prepared user turn; immediate restoration in an automatic tool-only
continuation is not guaranteed by the current public host API. Provider prefix,
signed-thinking and input-transformation checks remain unchanged.

Window polling owns one cancellable timer and repairs its scheduling on native
timer budget pause/resume events. Valid endpoint probes are independent of
optional maintenance authorization; verified health clears stale setup-required
presentation but never grants startup permission. Native callback delivery is
still required: a suspended or idle native window may need rendering to resume
delivery. The plugin does not bypass native budgets or replay user operations.

Client image reads preview the bytes the read returned. OMP collapses
`client://` reads into its read group and shows a grouped read's image by
`details.mediaPath`, which a media-capable Tern host opens on the agent host,
where a client file is absent or is a different file. Client results therefore
reach OMP without `mediaPath`: the broker adapter drops it (0.5.0-beta.12 and
later), and the OMP extension drops it too (0.5.1 and later), so an older broker
can no longer show `Not found <path>`. The preview is the image the model
received, which the native read may have downscaled, not the original file.
Client media for which a read returns no image block has no inline media viewer.
Agent-host reads keep the native viewer. The extension change applies once a
session loads the updated extension. Earlier persisted client reads that kept
`mediaPath` still show `Not found` in history; reading the file again shows it.

For a legacy managed client, run the installed private package's CLI with its
approved Bun runtime: `migrate-legacy-client --plugin-data PATH`. This is a read-only
preview of the exact process and candidate package. Only after reviewing its warning,
repeat with `--confirmation SHA256 --acknowledge-context-loss yes`. The old client
cannot prove that no execution contexts or transfers remain: this explicit migration
may interrupt them. Admission rechecks authorization, authenticated endpoint and OS
process ownership; it sends only graceful SIGTERM, never a force kill. Unsupported
process inspection fails closed. Broker and OMP sessions are not restarted.

SSH aliases for the same authenticated broker may reuse the existing client without
rewriting its approved connection. Alias equality is proved against broker identity,
not hostname spelling or IP equality. A different or unprovable broker is rejected;
one existing client is not silently retargeted or multiplexed across brokers.



A dropped transport reconnects and authenticates again, but operations, uploads,
and uncertain attachment sends are not replayed. Inspect the original device or
remote draft before explicitly retrying a side effect. Cancellation is not a
rollback: commands or clicks may already have had effects. Offline background
notifications are not durably queued.

An ordinary reconnect to the same broker can retain live client contexts. A
broker restart has a new instance identity: old execution contexts and draft
receipts are invalidated, and in-memory bindings must be selected again. Restarting
the client is not a restoration of its old Eval kernels. Closing an OMP session
requests disposal of that session's owned client contexts.

| Symptom | Action |
| --- | --- |
| `UNSUPPORTED_RUNTIME` | Use Bun >=1.4.3 for bridge services; do not replace the OMP installation as a workaround. |
| `BROKER_LOCKED` | Inspect `server.lock` and its process. Remove only a confirmed stale lock after its owner has exited; never remove it to start a second live broker. |
| Local UI unavailable | Check the running client and the plugin's `controlFile`; restart/reload Tern only after configuration is correct. |
| Client ready but offline | Check SSH alias/authentication, trusted host key, remote Bun/package paths, broker availability, and matching remote state directory. |
| Handshake timeout | Confirm the focused program is remote OMP, its native extension loaded, and OMP sees the broker's state directory. |
| `host_sdk_mismatch` / session policy unavailable | Load through the native OMP extension lifecycle with compatible SDK resolution; do not bypass safety by replacing scoped settings. |
| Image attachment unsupported | Expected scope restriction; ordinary-file references and tool image results are the supported paths. |
| Outcome unknown | Inspect effects on the original device/draft; there is no automatic replay or failover. |
| Cleanup failure | Preserve retained state for diagnosis and inspect owned processes before deleting anything. |

### Retention and removal

- `identity.json` persists the device key and label across starts. Protect it;
  approved recovery refuses a missing identity rather than generating a new one.
  Explicit first-time provisioning can create a new identity; deleting the file
  does not revoke an already running process.
- `server.json`/`client.json` hold private endpoint credentials. Normal shutdown
  removes owned metadata; the broker also releases its own `server.lock`.
- `captures/` contains private client-side snapshots. Normal release/close removes
  this service's captures. `imports/ID.partial` contains unfinished agent-host
  uploads; normal cancellation/disconnect/close removes owned unfinished uploads.
- Published `imports/ID/` files survive disconnect and shutdown, including
  completed uploads whose editor handoff later failed. There is no automatic
  reference-aware garbage collector. Deleting them can break drafts or saved
  conversations; retain or remove only after checking references and retention
  requirements.
- `runtime/` contains owned native worker state, artifacts, caches, and services.
  Successful context cleanup removes non-retained state and owned handles.
  Explicitly persistent/detached native services are preserved, as is state
  needed after cleanup errors. Binding switches are not cleanup events.
- A hard crash can leave captures, partial uploads, runtime directories, or locks.
  There is no blanket startup deletion of old state. Inspect ownership and live
  processes before removing stale data; do not delete the entire root to fix a
  lock or connection issue.

To uninstall, first stop the companion and broker, close owned nonpersistent
work, and unload the integrations. Remove only the generated OMP loader/plugin
files identified by installer output and this plugin's configuration after
checking for local changes. Decide separately whether completed imported assets,
identity, and persistent services should remain. The package does not provide an
`uninstall` command or automatically remove unrelated application settings.
