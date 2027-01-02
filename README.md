# pi-check

[pi](https://pi.dev) 的插件。skill 写明哪些要求必须遵守、什么时候检查，pi-check 按时运行这些检查：不满足就拦下，或让 agent 继续修。

写在 skill 文本里的要求，在长对话和上下文压缩之后容易被 agent 忘掉。能由程序判断的要求，不应该靠 agent 记住。

设计见 [`docs/pi-check-design.pdf`](docs/pi-check-design.pdf)。编写带规则的 skill，用 `pi-check-skill-writer` skill。

## 安装

```bash
pi install git:github.com/CrossStar/pi-check
# 只试一次，不写入设置（已安装时加 --no-extensions，否则工具重名，pi 拒绝启动）
pi --no-extensions -e ./extensions/index.ts
```

需要 Node 22.18 以上（直接运行 TypeScript）。用户没有登记任何规则时，行为与没装插件时完全一样。

## 使用

| 使用者 | 接口 | 作用 |
|---|---|---|
| agent | `check_register(path)` | 注册 skill 的 `check/` 文件夹；返回已生效、等待确认、已拒绝或字段有误 |
| agent | `check_run(name, id)` | 发起独立审查；立即返回已开始、正在审查、仍然有效或已达上限 |
| agent | `check_request(name, id, args?, reason)` | 请求用户运行一条只能由用户运行的规则；立即返回已提交或已在等待 |
| 用户 | `/check` 或 `alt+↓` | TUI 中是面板：上方列出待决定的请求、规则集、后台任务与最近结果，下方是选中项的详情；底部显示这一项能做的事（Enter 处理请求、c 确认规则集的改动、s 停止任务），面板打开时随后台任务更新。其他界面输出纯文本 |
| 用户 | `/check requests` | 处理 agent 的请求：运行、改参数后运行、拒绝或以后再说 |
| 用户 | `/check confirm <name>` | 确认改动后的规则 |
| 用户 | `/check remove <name>` | 移除规则 |
| 用户 | `/check global add <check 文件夹>` | 登记用户级规则集：确认一次，对所有项目生效 |
| 用户 | `/check global remove <name>` | 移除用户级规则集 |
| 用户 | `/check stop <name> <id>` | 停止后台任务 |
| 用户 | `/check <name> <id> [参数]` | 运行 manual 规则 |

### 项目规则集与用户级规则集

- **项目规则集**：agent 按 skill 调用 `check_register` 注册到当前项目，用户在这个项目中确认。规则依赖项目的结构时用它；`copy_to_project = true` 的只能是项目规则集。只在 pi 已信任的项目中生效。
- **用户级规则集**：用户自己用 `/check global add` 登记，确认一次，对所有项目生效（本机与远端都一样），agent 不必注册；agent 仍调用 `check_register` 时直接返回「已生效（用户级）」。适合不依赖项目的个人约定，例如脚本的日志格式。在没有信任的项目中也生效：这是用户主动登记的，规则程序从快照运行，不运行项目里的代码。
- **不是项目的目录**：不是 git 仓库、根目录是 home 或 / 时（例如连上远端后停在 home），不能在那里注册项目规则；用户级规则只检查编辑过的文件，不列出全部文件，停下时不补查，也不跑定时规则。
- **注册前检查目录**：规则集写 `requires_git = true` 时，项目不是 git 仓库就拒绝注册；文件很多（2 万个以上）时，确认框与返回结果中提醒。
- 规则集不能自己声明为用户级，只能由用户登记，skill 无法借此扩大作用范围。同名时项目的优先。skill 有改动时，旧规则继续生效，用户确认一次后所有项目用新内容。登记为用户级时，各项目中同一来源的注册会被去掉。

其他插件可以监听 `pi-check:ready`、`pi-check:settled`、`pi-check:attention`。

### 请求用户运行（check_request）

`event = "manual"`、`type = "script"` 的规则只能由用户运行，agent 直接运行同一条命令会被拦下。需要用户作决定时（例如批准一项决定），agent 调用 `check_request(name, id, args?, reason)`：

- 规则不存在、不是 manual、或是独立审查时返回错误并说明原因。
- 同一 name、id、args 的请求还没处理时不重复登记，返回「已在等待」并更新理由；否则返回「已提交，等用户决定」。不阻塞，不弹出对话框。
- 请求保存在 `<agentDir>/pi-check/requests/<worktree>.json`（远端项目用远端的 worktreeKey），重启后仍在。
- 状态栏显示「待你决定 N」，新请求到来时通知一次（理由与完整命令）；`/check` 列表显示待处理的数量。

用户运行 `/check requests`：TUI 中是与确认规则集相同的界面，上方是请求，下方是理由、完整命令与规则说明；`y` 运行，`e` 改参数后运行（预填 agent 的建议），`n` 拒绝（可填理由），Esc 以后再说。RPC 等界面退回选择框与输入框；print、json 模式只列出请求。运行与用户直接输入 `/check <name> <id> <args>` 走同一条路径（远端项目在远端运行）。运行结果（合格、不合格或出错，以及输出）或拒绝理由作为消息送给 agent：agent 正在工作时在下一步之前送到，空闲时唤醒它。

### 独立审查与审查者

`type = "agent"` 的规则由审查者执行。装了 pi-subagents（并在 TUI 或 RPC 界面中）时，审查者是 pi-subagents 的子 agent，类型 `pi-check-reviewer`（`agents/pi-check-reviewer.md`，经 `package.json` 的 `pi.subagents` 提供），审查过程在界面中可见；否则另起 `pi -p`。`/check` 列表与审查通知中写明用的是哪一个、为什么没用 pi-subagents。

`prompt` 是命令时，审查结束后 pi-check 把回复写进临时文件，带 `PI_CHECK_REVIEW_REPLY=<文件>` 再运行这个命令：退出码 0 时它的标准输出就是 `output` 的完整内容（指纹等机器用的元数据由它加，不让审查者照抄）；3 表示回复缺少必需内容。

注册记录与快照放在 pi 的配置目录 `<agentDir>/pi-check/` 中，不放进项目；同一仓库的多个 worktree 共用注册，检查结果各自记录。

审查用的模型，按优先级：
1. 规则的 `model` 字段（`check.toml` 中 `type = "agent"` 的规则），例如 `model = "vm2api/claude-opus-5-5"`；
2. `pi-check-reviewer` 类型的默认模型：在 `~/.pi/agent/agents/pi-check-reviewer.md`（pi-subagents 的全局 agent 目录）放一份同名文件并写 `model:`，覆盖包中的定义（其余字段应保持与包中一致，尤其是只读的 `tools`）；
3. 主会话的模型。

审查完成的通知写明实际用的模型，例如「审查者：pi-subagents，模型 vm2api/claude-fable-5-2」。

### 远端项目（与 pi-ssh 的关系）

[pi-ssh](https://github.com/CrossStar/pi-ssh) 用同名工具覆盖 read、write、edit、bash 等，连上主机后工具在远端执行，结果带 `details.sshHost`。pi-check 不导入 pi-ssh 的代码，只消费 `pi.events` 上的中立协议；任何插件实现了这个协议都可以：

| 通道 | 参数 | 回复 data |
|---|---|---|
| `remote:rpc:ping` | 无 | `{ protocol: 1 }` |
| `remote:rpc:state` | 无 | `{ connected, host?, cwd? }` |
| `remote:rpc:exec` | `{ command, cwd?, stdin?, timeoutMs? }` | `{ exitCode, stdout, stderr, timedOut, truncated? }` |
| 广播 `remote:state` | — | 同 state |

会话开始（以及还没找到提供者时的每次用户输入）先 ping 再取 state，之后跟踪广播。没有回应就当作没有远端，一切与原来相同。

state 未连接时可以带 `selected: <主机>`：工具仍指向这台主机（连接中、重连中、离线），这时调用的工具会等它，不在本机执行。pi-check 遇到这种 tool_call 时最多等 20 秒，连上后按远端检查；等不到（或改连了别的主机）时按规则程序出错处理，问用户是否放行，无法询问时拦下。这样不会把远端编辑误当本机操作而漏掉保护。

连上远端时，远端项目的身份是「主机 + 远端项目根目录」（`git rev-parse --show-toplevel`，不是 git 时用 cwd），注册记录的键形如 `ssh://moon/mnt/home/.../proj/.git`。`check_register` 注册到当前远端 cwd 所在的远端项目；check/ 的路径仍是本机路径（skill 在本机）。

| 规则 | 远端 |
|---|---|
| protect.deny / ask、项目副本保护 | 执行前按远端路径匹配（相对路径按远端 cwd 解析，`..` 与软链接在远端还原） |
| tool_call（edit、command）、用户专用命令 | 执行前在远端运行；同一次调用的规则合并成一次 exec |
| tool_result | 带 `details.sshHost` 的编辑在 turn_end 按「主机 + 根目录」分组，一次 exec 运行 |
| agent_settled、停下时补查 | 远端有操作时，一次 exec 批量求指纹（`git ls-files` / `find` + `sha256sum`），只传改过的文件 |
| session_start、session_compact、`/check <name> <id>` | 在远端运行（session_start 在连上远端项目时运行一次） |
| timer | 到点时远端连着就在远端运行；没连上就跳过这一次（记在最近结果中），不排队 |
| type = agent（独立审查） | prompt 命令在远端运行，output 写回远端（原子写入）；审查者读远端项目的本机只读镜像：`git ls-files`（不是 git 时 `find`）列出的文件，跳过大于 1 MB 的文件，压缩后上限 64 MB，分块取回，审查结束后删除。结果说明中写明读的是镜像、跳过了几个文件 |

规则程序在远端运行：快照（tests/ 除外）按内容哈希缓存在远端 `~/.cache/pi-check/snapshots/<hash>/`，缺失时 tar.gz + base64 经 stdin 上传，解到临时目录再 `mv` 到位；`copy_to_project` 的规则集用远端项目里的 `checks/<name>/`。退出码只认带随机 nonce 的标记行，缺标记（cwd 进不去、连接断了）按「规则程序没能运行」处理；远端缺依赖（退出码 127）按「规则程序出错」处理。

远端编辑不会静默合格：远端没连上、exec 失败、求不出项目时，明确告诉 agent 这些规则没有执行以及原因；tool_call 此时按规则程序出错处理（问用户是否放行，无法询问时拦下）。远端没有注册任何规则集的项目，pi-check 什么都不做，也不发请求。

## 代码结构

| 路径 | 内容 |
|---|---|
| `extensions/index.ts` | 把 pi 的事件、工具和命令接到 `Engine` 上 |
| `extensions/confirm-view.ts` | TUI 中的三个界面（/check 面板、确认规则集、请求列表）：列表加可滚动的说明 |
| `extensions/panel-view.ts` | 面板的绘制工具：标题栏、分隔线、按键提示、列宽、高度 |
| `src/confirm.ts` | 确认界面的内容：每条规则的概括与全文；没有 TUI 时的纯文本 |
| `src/engine.ts` | 核心：按事件匹配规则、运行、记录结果、决定后果；通过 `Host` 接口与 pi 交互 |
| `src/config.ts` | 读取并校验 `check.toml` |
| `src/registry.ts` | 注册、确认、快照与项目副本 |
| `src/shell.ts` | 把命令拆成一条条，供 `command` 匹配 |
| `src/runner.ts` | 运行规则程序：不经过 shell、限时、`{files}` 分批 |
| `src/review.ts` | 独立审查的四步流程 |
| `src/reviewer.ts` | 审查者：`pi -p` 与 pi-subagents 两种实现 |
| `agents/pi-check-reviewer.md` | pi-subagents 中审查者的类型：只读工具、不加载扩展与 skill |
| `src/tasks.ts` | 后台任务：同一条规则只运行一个，再次触发合并 |
| `src/store.ts` | 注册记录、检查结果与审查锁的存储 |
| `src/project.ts` | 项目根目录、真实路径与文件指纹 |
| `src/site.ts` | 「位置」接口：求指纹、运行规则、项目副本、路径还原；本机实现 |
| `src/remote.ts` | 远端：中立协议的客户端、远端脚本的生成与解析、远端位置 |
| `src/rpc.ts` | `pi.events` 上的跨插件 RPC（pi-subagents 与远端协议共用） |
| `test/` | 单元测试与按验收标准组织的测试；`test/remote.test.ts` 用假的远端提供者在本机真实运行 |
| `test/e2e/remote-smoke.ts` | 经 `ssh <主机>` 冒烟测试远端脚本（自行建立并清理临时目录与快照） |

## 开发

```bash
npm install
npm run verify   # 类型检查 + 测试
```

## 与设计的差异

- 设计面向 pi 1.8.0；实现与测试基于 pi 1.12.0，用到的接口两者相同。
- 子 agent 的识别：pi-subagents 在同一进程中启动子 agent，pi-check 把同一进程中后启动、而主会话仍然存活的实例当作子 agent。
- 审查者：设计中是另起的 pi 进程。现在 pi-subagents 可用时改用它的子 agent（经 `pi.events` 的 `subagents:rpc:spawn`），不可用、print/json 模式、规则指定了非默认的 `tools`、或调用失败时回退到 `pi -p`。设计原则「不依赖其他插件」仍成立：pi-subagents 是可选的。
- 审查第 4 步：设计中是把回复原样写入 `output`，再运行 `prompt` 看是否有效，格式不对就恢复旧文件。实际中审查者常漏抄指纹，整份审查白做。现在改为由 `prompt` 命令在 `PI_CHECK_REVIEW_REPLY` 模式下生成最终文件（它加指纹）；它报告缺内容时把说明交回审查者整理一次格式（不重新审查）；仍不行、审查期间内容改过、或规则程序出错时，原始回复存到 `<agentDir>/pi-check/reviews/<worktree>/`，通知中有路径。`prompt` 是任务文件时仍原样写入。
- 远端项目（设计之外）：见上文「远端项目」。
- 多做一轮（设计中停下时的检查与后台唤醒各算一次）：用户每次输入后，pi-check 最多让 agent 多做一轮。停下时的检查、后台检查与 agent 发起的审查，结果先攒起来，等后台任务全部结束后合成一条消息一次交给 agent，并告诉它这是唯一的一轮、要一次处理全部问题。这一轮之后再有问题，只放进上下文并告诉用户。审查要一次列出全部问题，由 skill 的审查任务写明，pi-check 不规定审查的内容。
- agent 直接运行规则程序（设计只拦只由用户执行的规则）：自动规则的程序（`{here}/…`）与审查的任务程序也拦下，说明它何时自动运行；run 中的通用工具（如 `pytest`）不拦。
- `check_request` 与 `/check requests`（设计之外）：设计中只由用户执行的规则，agent 只能请用户自己输入命令；现在 agent 可以登记请求，用户在列表中处理，结果自动回告 agent。`requests` 成为保留字，不能用作规则集名字。
- 命令匹配按设计先去掉引号，所以 `echo "git push --force"` 中的文字也会被匹配；这是有意的取舍，宁可多拦。

## License

MIT
