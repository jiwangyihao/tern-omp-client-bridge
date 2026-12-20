# Phase A real OpenSSH acceptance

This is an **opt-in Linux integration scenario**, not a mock SSH test and not part of automatic `bun test` discovery. Run it only against a readable, integrated Phase A checkout or private source copy. It never connects to an existing bridge or SSH service.

## Prerequisites

- Bun **1.4.3 or newer**, with this package's frozen `node_modules` already installed. No dependency installation, build, download, or model call occurs.
- `/usr/bin/ssh`, `/usr/bin/ssh-keygen`, and an OpenSSH server executable (default `/usr/sbin/sshd`). Override only the server executable with `SSH_PHASE_A_SSHD=/absolute/path/to/sshd` when needed.
- Linux loopback addresses `127.0.0.1` and `127.0.0.2`, filesystem Unix sockets, and permission to bind two dynamically allocated, unprivileged ports.
- A normal local account that the installed OpenSSH build permits to authenticate with a public key under `UsePAM no` (a usable login shell and an account that is not administratively locked). **Root and sudo are not required.** Run as that same ordinary account. If the host's OpenSSH installation has additional startup prerequisites, provision them outside this fixture; the fixture does not repair system configuration.
- The account must be able to traverse/read the source tree and installed dependencies and execute the selected Bun. A checkout or Bun under another account's private `/root` is not usable merely because the leaf files are readable.
- A safe temporary parent for OpenSSH `StrictModes`: the runner uses the inherited owner-private `XDG_RUNTIME_DIR`, or otherwise the account's home directory from the local account database. It creates a new `0700` child there. The entire parent chain must be owned by root/the current account and must not be group/world-writable. It deliberately does not use `TMPDIR` or sticky `/tmp` for SSH authorization files.

## Run

From the integrated source root, as the intended unprivileged user:

```sh
/absolute/path/to/bun tests/ssh-phase-a/run.ts
```

For a nonstandard OpenSSH installation:

```sh
SSH_PHASE_A_SSHD=/absolute/path/to/sshd /absolute/path/to/bun tests/ssh-phase-a/run.ts
```

To select another temporary parent, create an account-owned private directory under a safe ancestor chain and pass its absolute path explicitly:

```sh
mkdir -m 700 "$HOME/bridge-ssh-fixtures"
SSH_PHASE_A_TMPDIR="$HOME/bridge-ssh-fixtures" /absolute/path/to/bun tests/ssh-phase-a/run.ts
rmdir "$HOME/bridge-ssh-fixtures"
```

`SSH_PHASE_A_TMPDIR` must already exist, be owned by the invoking account, and have owner-only permissions (`0700`). The runner resolves the path, checks directory ownership and permissions through its ancestors, and checks write/traverse access before creating keys or starting services. A group/world-writable ancestor is rejected even if it has the sticky bit; putting a `0700` child under `/tmp` does not satisfy this preflight. An invalid explicit override or runtime directory fails closed rather than silently selecting another location. Only metadata is inspected; no existing SSH keys or configuration are read, and existing directory permissions are never repaired. The runner removes its own generated child, not the supplied parent.

The command exits nonzero on a prerequisite, assertion, or teardown failure. Success prints one JSON `PASS` receipt after cleanup, including `acceptedEffectOutcome: "OUTCOME_UNKNOWN"`, `actualAppendCount: 1`, and `replayCount: 0`. It does not print private keys, bearer tokens, native tool arguments, or SSH command strings. The runtime and client process are not restarted during the scenario.

## Moving to a private directory on another Linux account/host

The fixture uses paths derived from `import.meta.url` and `process.execPath`; there is no `/root` or developer-machine path in it. Preserve these paths relative to one readable source root:

- All five TypeScript files in `tests/ssh-phase-a/`: `run.ts`, `scenario.ts`, `fixture.ts`, `forced-relay.ts`, `evidence.ts` (and this README for instructions).
- `src/` in full, including the integrated Phase A `client-paths.ts`, `path-proof.ts`, and client/broker changes.
- The complete package inventory: `scripts/`, `tern/`, `docs/`, `plugin.toml`, `package.json`, `bun.lock`, `tsconfig.json`, `README.md`, `CONTEXT.md`, and `LICENSE`. The scenario uses the real package fingerprint API for the approved v1 resume plan; it does not build the package.
- The existing frozen `node_modules/` tree, including hidden dependency-store directories and relative symlinks, or a symlink to an already-installed dependency tree readable by that account.

Copy only those source/dependency paths into an account-owned private staging directory. Do **not** copy any real plugin data, identity, control metadata, SSH keys, or `~/.ssh`. No release service, Tern instance, production state root, or production SSH configuration is needed.

### Non-root staging checklist (no SSH execution)

1. Select an existing ordinary local account with a usable login shell and public-key authentication eligibility. Do not create/unlock host accounts, change their shell, or weaken host sshd policy for this scenario. Running under root is not evidence of non-root acceptance. An explicitly isolated NSS fixture can establish a real non-root UID run, but does not establish unmodified host-account admission and must be reported separately.
2. Prepare a new `0700`, account-owned staging directory and a separate `0700` temporary parent under that account's home or its private runtime directory. If an administrator prepares the copy, adjust ownership only on those newly created fixture paths, never on the source checkout, real home, or system directories.
3. Copy the explicit source inventory above and `tests/ssh-phase-a/`. Reuse the installed frozen dependency tree and Bun by readable paths when possible; otherwise copy only those existing dependencies/runtime into the private staging area. Preserve the complete dependency store and relative symlinks. Do not install packages or copy unrelated worktree data.
4. As the target account, confirm that Bun is executable and reports version 1.4.3 or newer, that source/dependency paths are readable, and that the temporary parent and its ancestors satisfy the permissions described above. These are file/runtime prerequisites, not SSH acceptance. A source copy behind `/root` permissions or an absolute dependency symlink back into `/root` is not usable by a different UID.
5. Use an explicit `SSH_PHASE_A_TMPDIR` for the account-owned temporary parent when launching through a user-switching tool; this avoids accidentally inheriting another account's `XDG_RUNTIME_DIR`. Do not source login profiles or inherit real SSH agents/Tern controls. Keep the ordinary-account run deferred until the integrated source and fixtures are ready for verification.


## What is exercised

1. A fresh private HOME, XDG/OMP roots, workspace, broker state, client identity, and original v1 resume approval are created under a fresh `0700` temporary directory. The broker proof key is provisioned explicitly before `startBroker`; candidate paths are enrolled with `approveClientPaths`.
2. Two actual `sshd -D -f <private-config>` listeners bind only `127.0.0.1` / `127.0.0.2` on distinct unprivileged ports. A generated temporary host key is shared by the listeners; a separate generated temporary user key authorizes only their forced commands. No system `authorized_keys`, host keys, PAM configuration, service configuration, or system listener is changed.
3. The original alias and every candidate use a private launcher that executes the real `/usr/bin/ssh -F <private-config>`. Authentication is noninteractive, host checking is strict, and global known-hosts files, agents, shared mux sockets, proxies, forwarding, user RC files, and trust updates are disabled. Before starting the service, the fixture approves a deliberately wrong candidate host key and opens the alternate through `loadClientPaths` → `connectionForPath` → `openClientTransport`. The original SSH config still trusts the correct key, so this must reject with the product error `HOST_UNPROVEN` and zero relay openings; ignoring the approved pin or losing SSH option precedence cannot pass. It then reapproves the correct key for the real service. A nonapproved remote command must also fail before the broker relay opens.
4. The forced command checks the exact approved absolute Bun + `src/cli.ts relay --state-dir ...` command, then starts that real CLI. Its observer forwards original pipe bytes unchanged and records only channel, proof/registration acknowledgment, and invocation-ID metadata. Proof readiness is correlated with the actual `path.ready` nonce response. It never supplies challenge/proof/registration responses, filters results, or executes native work itself.
5. A real `BrokerClient` binds one session to the real `startClientService`. Native Eval creates a random retained memory marker and reports its kernel PID on the original acknowledged socket. Before opening any manual probe, the fixture requires the service's actual scheduled shadow probe on the alternate listener, with the same client run ID and broker generation. It must complete and close without registration or execution, while the healthy primary remains open; the early initial schedule avoids a fixed 30-second wait. A separate manual real SSH probe then exercises rejected execution/registration. Healthy-primary ownership, broker generation, binding revision, marker, and native kernel remain unchanged.
6. A native Bash operation appends a unique line to a real file, then blocks at a private loopback result gate. Only after the append is read and the gate is reached does the fixture stop its primary listener and that listener's owned relay channel. It does not stop the broker, client, native runtime, or alternate listener.
7. The interrupted invocation must return `OUTCOME_UNKNOWN`. The same service reconnects through the approved alternate SSH listener. The fixture captures that socket's actual successful register ACK and requires `pathProof.capability === "path-proof/1"`, `purpose === "register"`, `pathId === "alternate"`, and the original broker generation/client run ID. The original Eval marker read and a new native file write must both execute on that exact acknowledged alternate channel, not merely on some online v3 peer. The client PID/control endpoint, device key, broker generation, and binding must be unchanged. Both the observed invocation ID and the real append are counted to reject replay, including replay with a fresh request ID; the receipt identifies original, scheduled-probe, and alternate channel IDs.

Old-protocol original-route-only compatibility and the broader proof/nonce/authorization negatives are covered by the product unit/integration tests; this scenario specifically adds real OpenSSH and native-runtime evidence. It does not claim Phase B handoff, a registered standby, cross-process kernel migration, or a failover latency SLA.

## Teardown and scope

The launcher passes an allowlisted environment to the isolated scenario; it does not inherit SSH agents, Tern controls, or real OMP settings. SSH shell startup also receives a private HOME. Cleanup closes the actual client/broker services, stops only retained handles for the two spawned listeners and their owned relay children, then removes the temporary directory. It never uses broad `pkill`, systemd, production process names, firewall changes, or an existing control endpoint. Ctrl-C/termination triggers cleanup, with a bounded fallback for the scenario's own process group.

This is deliberately a POSIX/Linux test. It is not evidence for native Windows OpenSSH, macOS, live devices, or an installed production route.
