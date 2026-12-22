# Tern / OMP Client Bridge

**正式版 `v0.6.12`** · [下载与版本说明 / Downloads](https://github.com/jiwangyihao/tern-omp-client-bridge/releases/tag/v0.6.12) · [独立客户端 / Standalone client](#standalone-client) · [插件安装指南](docs/installation.md)

让远端 OMP 会话使用你手动绑定的客户端设备上的文件与原生工具，同时保留 Tern 的原生 OMP 界面。客户端主动通过 SSH 连接远端主机，只负责工具执行，不运行额外的推理 Agent。

**已实现功能不等于所有平台均已通过验收**，部署前请阅读下方的验证范围与[兼容性说明](docs/compatibility.md)。

**从 0.5.x 升级：** 多 Client 绑定使用协议 3。请在维护窗口将共享 Broker、OMP 扩展、Tern 插件及参与的 Client 升级到同一版本；只更新本机不能启用此功能。见[升级说明](docs/installation.md#升级与回退)。

## Standalone client

**v0.6.12**：新增 broker 在途统计，兼容已有 SSH 定时任务。插件包提供受管 macOS 宿主源码，不含已签名的 `Bridge.app`。须在本机用匹配的签名身份编译签名，并显式授权桌面访问。详见[安装指南](docs/installation.md)。

**v0.6.11**：客户端执行命令时，省略 `cwd` 会使用独立临时目录，执行结束后清理。要保留文件，请指定客户端上的绝对目录。空值、纯空白和相对路径会被拒绝。`HOME` 和 `USERPROFILE` 保持不变。

**v0.6.10**：受管和独立客户端均支持[显式审批的 SSH 重连选路](docs/usage.md#approved-ssh-paths-phase-a)，默认关闭。独立客户端先停止空闲的 CONNECT，用原账号、原状态目录和原 `--host`、`--known-hosts`、`--port` 参数运行 `bridge-client paths-approve --relay-root /absolute/broker/state --file review.json`（追加上述原参数）。根目录和两把公钥须独立核实；JSON 格式同受管审批。然后用原 CONNECT 命令启动。仍只用专用密钥和强制 relay；不会创建受管服务。`paths-pause`、`paths-resume`、`paths-revoke` 均使用原 `--state-dir`，可在运行时操作。暂停不撤销，断线不重放。

**Windows `v0.6.9`**：修复普通用户使用系统 OpenSSH 时 `PUBLIC` 在空目录创建身份失败的问题。校验新版程序后，使用普通账号和原状态目录重试。不要删除已有身份或放宽权限。

**Windows `v0.6.9`** fixes first-time `PUBLIC` with built-in OpenSSH under a standard account. Verify the new executable and retry with the same account and state directory. Do not delete existing keys or relax permissions.

**独立纯客户端**：从上方发行页下载本机对应的一个文件和 `SHA256SUMS`，放进同一空目录。须有 OpenSSH（`ssh` 和 `ssh-keygen`）；无需安装 Bun、Tern 或 OMP。客户端不含 Bridge 服务端、主机配置、密钥或预授权。首次运行会将内置运行时资源解包到用户私有缓存。下方插件安装流程是另一种选择。

**Client only**: download one matching asset and `SHA256SUMS` from the same trusted release into an empty directory. Install OpenSSH (`ssh` and `ssh-keygen`); no separate Bun, Tern or OMP install is needed. The executable extracts its bundled SDK to a private user cache. It contains no Bridge server, destination, keys or prior authorization. The plugin archives are a separate installation option.

| 系统 / System | 文件 / Asset |
| --- | --- |
| Windows x64 | `bridge-client-windows-x64.exe` |
| macOS Apple Silicon | `bridge-client-darwin-arm64` |
| macOS Intel | `bridge-client-darwin-x64` |
| Linux x64 (glibc) | `bridge-client-linux-x64` |

### 校验并运行 / Verify and run

不要跳过校验。缺少记录、重复或哈希不符时停止。将示例主机换成管理员提供的真实 SSH 用户和主机；`known_hosts` 须另行通过可信渠道核实。非默认端口加 `--port N`，对应记录为 `[HOST]:N`。

Stop if the checksum is missing, duplicated or wrong. Replace the example destination with the administrator-provided SSH user and literal host. Independently verify the host key in `known_hosts`; do not accept an unverified scan. For a nonstandard port add `--port N` and pin `[HOST]:N`.

Windows PowerShell:

```powershell
$ErrorActionPreference = 'Stop'
$file = 'bridge-client-windows-x64.exe'
$rows = @(Get-Content .\SHA256SUMS | Where-Object { $_ -match ('^[a-f0-9]{64}  ' + [regex]::Escape($file) + '$') })
if ($rows.Count -ne 1 -or (Get-FileHash $file -Algorithm SHA256).Hash -ne $rows[0].Substring(0,64)) { throw 'SHA-256 verification failed' }
.\bridge-client-windows-x64.exe --version
.\bridge-client-windows-x64.exe PUBLIC
```

macOS / Linux (选择上表中的文件名 / set `file` to the matching name above):

```sh
file=bridge-client-linux-x64
expected=$(awk -v f="$file" '$2 == f {print $1}' SHA256SUMS)
actual=$(shasum -a 256 "$file" | awk '{print $1}')
[ -n "$actual" ] && [ "$actual" = "$expected" ] || { echo 'SHA-256 verification failed' >&2; exit 1; }
chmod u+x "$file"
"./$file" --version
"./$file" PUBLIC
```

### 授权与停止 / Authorization and stopping

1. `PUBLIC` 离线生成或核对本机身份，只输出一行 `ssh-ed25519` 公钥。**只把这一行交给可信管理员**，不要发送 `~/.tern-bridge-client`、私钥或身份文件。管理员在已经运行协议 3 broker 的主机上把该公钥限制到 `restrict,command="/absolute/path/to/tern-omp-bridge relay"`，按实际安装路径和 broker 状态目录调整。不要授予普通 shell 登录。客户端本身只请求 `false`，没有强制 relay 时不会获得会话。
2. 管理员确认授权后才执行下方 `CONNECT`。连接不会自动绑定 OMP 会话；**broker 管理员可直接执行命令和传输文件，不依赖会话绑定**。仅连接完全信任的主机，使用普通本地账号。原生工具要求审批时在本机终端核对并选择；按 Enter 拒绝。没有交互终端或超时不会自动允许。
3. 前台按 **Ctrl-C** 停止并断开重连；没有安装开机服务。停止不撤销密钥，也不回滚已执行的操作。永久撤销请让管理员删除相应的受限公钥并解除绑定。再次连接使用同一用户和状态目录；如需独立身份，两次命令均指定同一个全新私有目录 `--state-dir DIR`。

1. `PUBLIC` creates or verifies the local identity offline. Share **only the single `ssh-ed25519` public line** with a trusted administrator, never the private keys or `~/.tern-bridge-client`. On an existing protocol-3 broker host, the administrator must restrict this key to `restrict,command="/absolute/path/to/tern-omp-bridge relay"`, adjusting the path and broker state directory. Do not grant a shell. The client requests `false`; only a forced relay should answer.
2. Run `CONNECT` below only after authorization. There is no automatic OMP binding. **The broker administrator can execute commands and transfer files directly, without a session binding.** Trust the host accordingly; run as an ordinary user. Review native approval prompts locally. Enter denies; absence of a terminal or a timeout does not approve.
3. Press **Ctrl-C** to stop the foreground client and its reconnects. No startup service is installed. Stopping does not revoke the key or undo work. For revocation have the administrator remove that key and unbind the device. Reuse the same account and state directory. For a separate identity, pass the same new private `--state-dir DIR` to both commands.

```powershell
.\bridge-client-windows-x64.exe CONNECT --host user@host.example --known-hosts .\known_hosts
```

```sh
"./$file" CONNECT --host user@host.example --known-hosts ./known_hosts
```

旧计划任务 / Legacy scheduled task: `connect --state-dir DIR` 仅使用原 `standalone-profile.json`、根目录 `identity.json`、原 SSH 私钥和已验证的 `knownHosts`。不要在该目录运行 `PUBLIC` 或混入 `device/`、`paths/`。先停止旧进程并保留旧程序；回滚时停止新进程，用旧程序和原参数重启。此入口不改写旧配置。

For an existing legacy task only, retain the old binary and arguments. Stop one version before starting the other. The saved `preferredIp` changes only the destination, not host-key trust; only a pre-connect network failure permits retrying the original host. No profile conversion is required for rollback.

**发行构建 / Release build** (Linux, Bun 1.4.3, Python 3.11+, tar): `bun install --frozen-lockfile --ignore-scripts` → `bun run build:release`. `release/` 包含四个客户端、两个插件归档和统一清单。The [tag workflow](.github/workflows/release.yml) checks all four clients natively before publishing those seven assets. Use a fresh output directory; old releases are not overwritten.

## 在哪台机器安装

| 机器 | 预先准备 | Bridge 安装内容 |
| --- | --- | --- |
| 本机客户端 | 已登录的 Tern 原生 GUI、本机 Tern CLI、原生 SSH | 先安装本仓库的 Tern 插件；初始化后运行客户端后台服务。 |
| 远端 Agent 主机 | 支持 POSIX 的 Linux/macOS 主机，已安装兼容的原生 OMP 与 Tern | 初始化安装 broker、OMP 扩展与 Tern 主机插件，并启动 broker 后台服务。 |

本机须能通过已信任、支持非交互认证的 SSH 别名连接远端主机，无需开放入站 SSH 服务。初始化不会安装 Tern 或 OMP，也不会代替你确认 SSH 主机密钥。

**Set up Bridge** 为两端准备专用 Bun（`>=1.4.3`）和固定版本的工具执行 SDK（`18.10.4`），无需全局 Bun。远端扩展使用 OMP 宿主自己的 SDK，已验证 `18.10.4`、`19.2.1` 和 `19.3.0`。发布包保留源码与资源，依赖按目标平台安装。

## 三步开始

1. **在本机安装原生插件**。从[版本下载页](https://github.com/jiwangyihao/tern-omp-client-bridge/releases/tag/v0.6.12)选择 `.tar.gz` 或 `.zip` 附件，按 `SHA256SUMS` 校验并解压，再用本机 Tern 的原生 `tern plugin install` 安装包目录。完整命令见[安装指南](docs/installation.md)。从未初始化的安装不会自动选择主机、创建身份或下载依赖。
2. **首次选择 OMP → Start / repair Bridge**。在原生侧栏核对远端主机并完成 SSH 检查，明确授权首次完整安装。已经初始化的安装会自动维护同一本机客户端；可验证的旧安装自动迁移，不再要求为缺少恢复记录重新执行完整 Setup。恢复不会重装远端组件、生成新身份或改变会话绑定。
3. **新建远端 OMP 会话并显式绑定设备**。新会话加载扩展后，通过 Bridge 菜单的 **Agent device…** 或 **OMP: Select agent device** 手动选择供 Agent 使用的客户端。**Awaiting OMP session** 仅表示安装和客户端注册完成，仍需真实会话握手与就绪检查。初始化不会重启现有会话，也不会自动绑定设备。

## 已实现的操作

- **客户端自动恢复与更新**。Tern 加载及窗口运行期间自动恢复已授权客户端，并跟随已安装插件准备新的私有运行包。存在执行上下文或传输时延后切换；新版启动失败时安全恢复原包并退避重试。保留身份与绑定，不重启共享 broker 或 OMP 会话。
- **通用 SSH 识别与修正**。用本机 OpenSSH 解析相关配置别名，最多顺序预检 6 个候选；支持 Windows 系统/Git OpenSSH 路径差异，macOS/Linux 使用相同候选规则。手动修改后只检查指定目标，保留输入和失败原因；成功仍需明确审核安装。
- **会话绑定**。同一会话可同时绑定多台已配对的 Client，加入 B 不会移除 A。所有查看者共享同一份名单；移除设备只阻止新的调用，不会把已开始的工作搬到另一台。Tern 0.9.27 起可在 **OMP Bridge** 悬停卡片管理设备；也可以使用 Bridge 菜单或可选的旧悬浮面板。
- **文件与代码执行**。绑定一台时，沿用 `target: "client"` 或 `client:///绝对路径`。绑定两台及以上时，每次客户端调用另传一个已绑定设备的 `clientId`，即使只有一台在线也不能省略。对 A、B 的两次调用可以并行，单次调用不会广播。Agent 主机仍是普通工具调用的默认目标，各 Client 的原生审批和系统权限保持不变。
- **严格工具 schema 网关（v0.6.7）**。网关要求每个字段都有值时，Agent 主机调用可传 `"target": null` 和 `"clientId": ""`。七个工具都会在委托原生工具前移除路由字段。客户端文件仍按路径定位，多台设备同时绑定时须指定一个已绑定的 ID。[路由示例](docs/usage.md#existing-tools-not-a-second-tool-family)
- **命令行绑定（v0.6.4）**。在发起操作的已配对客户端设备上运行 `tern-omp-bridge binding sessions` 查找 OMP 会话，用 `list`、`status`、`bind`、`unbind`、`switch` 或 `clear` 查看和更改与 UI 共享的绑定。仅安装服务端插件不会让共享 SSH 账号成为操作者。[命令、选择器与示例](docs/usage.md#bind-from-the-tern-command-line)。
- **Linux 服务端直接绑定（v0.6.5）**。管理员可通过 broker 的本机私有 Unix socket 按 OMP 会话或服务端 pane 管理绑定，无需 `client.json`。操作记为服务端管理员，而不是某个客户端。升级旧 broker 会清空内存绑定；请先记录活动绑定，在获批的维护窗口切换并按原设备 ID 恢复。[服务端命令示例](docs/usage.md#bind-directly-on-the-linux-agent-host)。
- **Linux 服务端直接客户端控制（v0.6.6）**。broker 所属账号可通过同一 `0600` 私有 `admin.sock` 直接对在线已配对 Client 执行 `tern-omp-bridge client list|exec|push|pull`，无需 OMP 会话、会话绑定或 Tern 窗口；支持端到端 SHA-256 校验的大文件分块收发，与已在线的协议 3（`v0.6.5` 及以上）Client 完全兼容，无需升级客户端。[直接控制命令示例](docs/usage.md#control-online-clients-directly-on-the-linux-agent-host)。
- **人工传输**。本地用户触发 **Paste to remote** 后读取一次剪贴板文本或图片；**Upload file** 打开本机文件选择器，也提供本地文件拖放路径。传输源始终是发起操作的这台设备，与 Agent 绑定目标无关。这些显式手势无需第二次 Bridge 确认，原生工具与系统权限仍然有效。
- **草稿与附件**。上传的图片交给 OMP 原生附件处理；普通文件进入远端私有临时收件目录，并附归档提醒。草稿不会自动发送，引用文件不会自动删除。处理普通文件前，请先将其复制或归档到项目存储。

原生文本与图片粘贴保持不变。Bridge 不拦截、分类或重放 `Cmd/Ctrl+V`，也不添加 Agent 剪贴板工具或监听器。操作细节与高级维护命令见[使用指南](docs/usage.md)。

## 信任边界

**绑定设备允许该会话按设备自身的 Agent 策略和操作系统权限调用原生工具，不提供沙箱隔离。** 绑定前请阅读[安全与信任边界](docs/security.md)。

- 仅连接可信主机和设备。共享远端账号或 root 权限不构成按人的访问隔离，broker 与客户端控制端点不得公开暴露。
- 原生授权、应用登录、浏览器配置和桌面控制的本地确认仍然有效。设备注册成功不代表已经授权 Agent 使用它。
- 断连不会自动改选其他设备，也不会重放已派发的有副作用操作。结果不明确时，应先检查原目标状态。

## 原生 UI 与交互优化 (beta.3 新增)

当前发布包已包含以下原生 UI 增强功能（需要 Tern 0.9.9 或更高版本）：

- **原生独立悬浮与焦点**：Bridge 面板现在使用 `cx.layout:float(exactPanelPane, savedOwnerPane, 'tr', {size={32,24},focus=false})` 实现完全原生的画中画（PiP）悬浮，不再依赖旧有 CLI 悬浮列表索引（ordinal），并在渲染就绪后原生获得焦点。悬浮增长及后续调整交由 Tern 维护。
- **尺寸单位与限制**：初始尺寸声明（`{32,24}`）作为终端单元格（cell）的参考提示，其实际大小与边界约束由原生框架强制执行。
- **原生安装控件与极简样式**：Setup 和 Bridge 状态界面均转为使用原生表单控件（输入框、选择框、按钮、状态指示器）。Bridge 界面已完全移除 CSS，Setup 界面仅保留用于根节点边距及处理未截断地址溢出换行的极简样式。安装确认与主机选择保持本机操作体验，仅在显式点击确认后进入完整安装流程。
- **设备传输与展示体验**：提供带边界的设备列表滚动视图、可折叠区域以及传输进度展示，并全部保留原生按钮与状态提示。
- **废弃 Socket 参数**：不再通过 CLI 传递、使用或验证 `--tern-pane-socket`。现有自定义 `controlFile` 与身份配置（如 `ternExecutable` 用于 Setup/插件重载）不受影响。升级 Setup 合并时，会安全丢弃旧配置中的 `ternPaneSocket` 字段。

### 当前源码的后续修正（未另发版本）

- 启动入口为 **OMP → Start / repair Bridge**；服务不可达时直接进入恢复流程，不再反复打开错误面板。
- 设备选择改为 Bridge 内嵌 **Agent device** 字段；只有显式点击 **Use device** 才应用更改，不再打开全局选择器。
- 按已认可的连接卡片稿实现身份标记、会话信息、独立操作按钮、完整设备选择框与紧凑传输行；专属样式跟随 Tern 主题。扣除原生 pane 已提供的网格内边距，避免重复留白；初始尺寸提示为 `{31,13}`，仍尊重用户后续调整。
- 已在实际连接的 macOS Tern 窗口检查面板及下拉菜单，并恢复原工作区；未改变设备绑定。详见[验证记录](docs/verification.md)。以上源码已更新到本机及目标远端插件，不改变已发布 beta.3 附件。
- 补齐悬停、按下、选择框展开和 Apply 出现的短过渡；支持系统减少动态效果及 Tern 的静态 surface。PiP 外框与聚焦放大动画仍由 Tern 管理。

## 验证范围
验证记录与实现范围分开维护，不作跨平台通用保证。

- **已有验证记录**。本地原生 Windows 已通过完整测试、类型检查、打包和 CLI 检查，并实测 Tern 设置侧栏中的自动 SSH 识别和手动修正。macOS 普通 daemon 转发、Luau 边界及原生 Linux 解析另有通过记录；这些结果不等同于全部桌面交互验收。当前 CI 见[原生平台工作流](https://github.com/jiwangyihao/tern-omp-client-bridge/actions/workflows/native-runtime.yml)，[beta.1 历史 CI](https://github.com/jiwangyihao/tern-omp-client-bridge/actions/runs/40898284516)保留不变。
- **Windows 修复版**。`v0.5.0-beta.2` 包含 ACL、PowerShell 5.1 原子替换、Tern 命名管道路由、上传发布防覆盖及跨系统换行修复；ConPTY 回归使用原生 Enter 字节，产品仍保留原始输入。通用 SSH 设置支持关联别名、多候选预检与手动修正。原生验证范围见[验证记录](docs/verification.md)，不以 WSL 结果代替 Windows 验收。
- **仍待实际验收**。本机设置、连接和单次会话握手证据不代表全部 GUI 场景通过。连接卡片已在实际 macOS Tern 窗口检查，动效及减少动态效果另经隔离原生渲染器验证；完整 Windows GUI、三台物理客户端共同使用、跨设备桌面控制、完整粘贴与拖放，以及真实 Android 设备操作仍需分别验收。

具体环境、历史结果与未完成项见[兼容性与验证边界](docs/compatibility.md)和[验证记录](docs/verification.md)。Linux 主机或安装检查通过，不代表全部客户端交互能力可用。

## 文档与项目

- [安装指南](docs/installation.md)
- [使用与维护](docs/usage.md)
- [安全与信任边界](docs/security.md)
- [兼容性与验证边界](docs/compatibility.md)
- [验证记录与待验收项](docs/verification.md)
- [领域术语](CONTEXT.md)与[架构决策](docs/adr/)
- [接口调研与限制](docs/research/interface-verification.md)
- [Agent 工作约定](https://github.com/jiwangyihao/tern-omp-client-bridge/blob/v0.6.12/AGENTS.md)

[源代码](https://github.com/jiwangyihao/tern-omp-client-bridge) · [问题反馈与实现跟踪](https://github.com/jiwangyihao/tern-omp-client-bridge/issues) · [产品规格 Issue #1](https://github.com/jiwangyihao/tern-omp-client-bridge/issues/1)

## 许可证

[Mozilla Public License 2.0](LICENSE)，SPDX 标识符为 `MPL-2.0`。
