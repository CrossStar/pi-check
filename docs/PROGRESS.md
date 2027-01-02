# pi-check 进展

## 目标

按 `docs/pi-check-design.pdf` 实现 pi 插件 pi-check。这是软件工程项目，按普通 TypeScript 包组织，不套用研究代码的规范。

## 关键决策

- 核心逻辑放在 `src/engine.ts`，通过 `Host` 接口与 pi 交互；`extensions/index.ts` 只做接线。这样不启动 pi 也能测试全部验收标准。
- 直接运行 TypeScript（Node 22.18+ 剥离类型），`tsconfig` 开 `erasableSyntaxOnly`，测试用 `node:test`，不引入构建步骤。
- 唯一的运行时依赖是 `smol-toml`（解析 check.toml）。
- 注册记录、快照、检查结果放在 `<agentDir>/pi-check/`；`PI_CHECK_HOME` 可覆盖，供测试使用。
- 审查者抽成 `Reviewer` 接口（`src/reviewer.ts`），Engine 经 `Host.reviewer` 拿到，不直接依赖 pi。
  - `SubagentReviewer`：经 `pi.events` 调用 pi-subagents 的 RPC（`subagents:rpc:ping/spawn/stop/consume`，收 `subagents:started/completed/failed`），类型 `pi-check-reviewer`（`agents/pi-check-reviewer.md`，`package.json` 的 `pi.subagents` 声明），spawn 时 `isolated: true`、`inheritContext: false`、`cwd` 为项目根。完成事件中同步 consume，pi-subagents 不再通知主 agent。
  - 可用条件：收到 `subagents:ready`、界面为 tui/rpc、规则的 tools 是默认的只读四个。否则或 ping/spawn 失败时回退到 `PiPrintReviewer`。
  - pi-subagents 找不到类型时会换成 `fallbackSubagent`（本机是有写入工具的 Implement），所以 spawn 后核对 `subagents:started` 中的类型，不一致立即 stop 并回退。
  - `PiPrintReviewer`：`pi -p --no-session --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --tools read,grep,find,ls`，任务从标准输入传入；`PI_CHECK_PI_COMMAND` 可覆盖。
- 审查第 4 步：机器用的元数据由程序加，不让审查者照抄。prompt 命令带 `PI_CHECK_REVIEW_REPLY=<回复文件>` 运行，0 → 标准输出即 output 全文（原子写入后不带变量再跑一次必须为 0，否则恢复旧文件、按规则程序出错报告）；3 → 缺内容，把说明交回审查者整理一次（新起一次审查者，带原任务与上次回复，不重新审查），再走第 3、4 步；仍不行、过期或出错时原始回复存到 `<store>/reviews/<worktree 哈希>/`。prompt 是任务文件时原样写入。
- 子 agent 识别：同一进程中主会话存活时启动的实例视为子 agent（pi-subagents 在同进程内创建会话）。
- `tool_result` 规则在 `turn_end` 合并运行，问题以 `custom_message` 加 `continue: true` 送给 agent。

## 验证

- `npm run verify`：类型检查 + 89 个测试（原 74 个 + 审查者与第 4 步新约定）；此前为 67 个测试，覆盖验收 1–15（验收 3 是 skill 的程序内检查，不在插件范围）。
- 真实 pi 1.12.0 端到端（`/tmp/pc-e2e`，`pi -p -e extensions/index.ts`）：
  - protect.deny 拦下写入；tool_result 规则不合格后 agent 自行修正
  - check_register 在无 UI 时返回「等待确认」
  - agent_settled 不合格时要求继续一次，agent 补上后停下
  - check_run 立即返回，审查者写入 review/audit.md，`pi -p` 等审查完成才退出，结果送达后 agent 继续处理；无残留进程
- 用真实的 research-experiment-code 规则注册：8 条规则生效，副本写入 checks/research/，lint-paths 拦下 `src/final_v2.py`（43 ms），decide.py 被识别为用户专用命令。

## 失败过的方案

- 审查者照抄指纹：research 的审查回复常漏掉第一行 `<!-- fingerprint -->`，第 4 步判为格式不对，整份审查丢弃。改为由 prompt 命令生成最终文件（见上）。

- 确认规则集最初用 `ui.select` 显示全部规则全文（research 有 121 行）：超出屏幕，select 不能滚动。改为 `ui.custom` 的组件：每条规则一行概括，选中项的全文在下方分页显示，总高不超过终端。
- 说明翻到最后一页时，最后一行被滚动提示盖住；改为提示单独占一行。
- 已安装 pi-check 时再用 `-e` 加载本地副本，两份注册同名工具，pi 拒绝启动；本地试用加 `--no-extensions`。

- `bash -c "..."` 的外层命令原样保留时，脚本内容会被匹配两次；改为外层用 `…` 占位。
- 用户专用命令识别最初只按当前目录解析路径，`cd checks/x && python rules/decide.py` 漏过；改为跟踪同一段命令中的 `cd`。

## 待办

- [ ] 用真实 pi 端到端验证 pi-subagents 审查者（TUI 中看到子 agent、回复经 audit.py 写入）。这次由子 agent 实现，按其约束不能启动 pi，未做；只用 pi-subagents 的真实 RPC 处理代码与 pi 的事件总线做了协议兼容检查（/tmp/pc-rpc/compat.ts，通过）。
- [ ] 本地用 `-e` 加载 pi-check 时，pi-subagents 看不到 `pi-check-reviewer` 类型（只从已安装的包发现），会回退到 pi -p；安装后才走子 agent。

- [x] 确认对话框改为可滚动的列表界面（`extensions/confirm-view.ts`），已在真实 TUI 中验证：选择、翻页、y 确认、状态栏 `✓ check`。
- [ ] 交互式 TUI 中看 `/check` 列表的渲染。
- [x] 第一次提交（c19d215）。

## 下一步

在 TUI 中试用，按体验调整确认对话框（规则多时可能过长，可考虑改为 `ui.custom` 的可滚动视图）。

## check_request（对设计的扩展）

目标：agent 不能自己运行只由用户执行的规则（manual + script），但可以登记请求，由用户在 `/check requests` 中处理，结果回告 agent。research skill 已按接口写好调用方式。

关键决策：
- 校验依据与 userOnlyCommand 相同：manual 且 type = script。审查（type = agent）拒绝并提示用 check_run。
- 请求存 `<store>/requests/<hash(worktreeKey)>.json`；去重键是 name + id + args，重复时只更新理由。
- 运行走 `runManual`，与 `/check <name> <id> <args>` 同一条路径（包括远端）；`startBackgroundScript` 增加 `after` 回调，把结果回告 agent。
- 回告不占后台检查的唤醒次数：这是用户的操作，agent 空闲时总是唤醒。
- 界面：`extensions/confirm-view.ts` 抽出 `ListDetailComponent`（列表 + 可滚动详情），`ConfirmComponent` 与 `RequestsComponent` 共用；`e` 在组件内用 pi-tui 的 `Input` 编辑参数（`ui.input` 不能预填）。没有 TUI 时用 `ui.select`，改参数用 `ui.editor`（可预填），换行合并成空格。

验证：`test/request.test.ts` 11 个、`test/remote.test.ts` 中远端请求 1 个。没有在真实 TUI 中试过 `/check requests`（子 agent 不能启动 pi）。

待办：
- [ ] 真实 TUI 中试 `/check requests`：y、e（输入框光标与中文输入）、n、Esc。

## 远端项目（消费 pi-ssh 的中立协议）

目标：规则对 pi-ssh 远端编辑的文件同样生效，不再「远端编辑静默合格」。只消费 `pi.events` 上的 `remote:rpc:ping/state/exec` 与广播 `remote:state`，不导入 pi-ssh。

关键决策：
- 「位置」接口 `Site`（src/site.ts）：`hashGlobs`、`hashFiles`、`run`/`runMany`、`realPath`、`here`、`ruleDirs`、`copyState`、`writeCopy`。`LocalSite` 就是原来的代码；`RemoteSite`（src/remote.ts）走 exec。
- Engine 按作用域（项目 + 位置 + 规则集 + seen）运行：本机一个，远端按 worktreeKey `ssh://<host><根目录>` 各一个；repoKey 是 `ssh://<host><git 公共目录>`。规则的 key 在远端作用域中加 `@<host>`，通过记录、后台任务不与本机混用。
- 求项目：一次 exec 还原多个路径（`realpath -m` 加 `git rev-parse --show-toplevel/--git-common-dir`），按「主机 + 目录」缓存；`remote:state` 广播（cd、重连）时作废。不是 git 时，在 cwd 之内的文件属于 cwd 这个项目。
- 运行：同一位置的多条规则合成一个 bash 脚本，经 stdin 传给 `exec /bin/bash -s`（参数不受 128 KB 限制），每批后输出 `__PI_CHECK_EXIT_<nonce>__=<序号>:<码>`，nonce 每次随机，规则程序伪造不了。{here} 缺失时输出 MISSING 标记，上传后只重跑缺快照的规则。规则的 stdin 是 /dev/null（脚本自己经 stdin 送达）。
- 快照：不单独检查。直接运行，缺快照时上传（tar.gz + base64，解到临时目录再 `mv -T`）再跑；连上远端时后台预热一次。
- pi-ssh 的三处细节：未连接时 exec 回复 `not connected` → 规则没有执行并告诉 agent；cwd 进不去时 `exitCode 1` 且没有标记 → 「规则程序没能运行」并附 stderr；卸载时广播 `{connected:false}` → 按断开处理。
- 探测：pi-ssh 可能比 pi-check 晚注册，所以会话开始与每次用户输入（还没找到提供者时）各 ping 一次；tool_call 最多等探测 50 ms。另外 `remote:state` 广播本身就表示有提供者。
- 远端工具的 tool_call 用 toolCallId 记下「执行前已按远端检查」；结果带 sshHost 但执行前没按远端检查（当时不知道连上了）、且该文件有保护或 tool_call 规则时，告诉 agent 请用户核对。
- 远端也执行 timer（到点时没连上就跳过）与独立审查（审查者读本机只读镜像，见 README）。

时延（moon 登录节点，经系统 ssh 每次新建连接测，含握手；pi-ssh 复用连接，会更快）：
- 求项目根目录 1 次 exec，约 0.3 s；按目录缓存。
- tool_call：根目录已缓存时 1 次 exec（保护只在本机匹配，不往返；有 tool_call 规则时运行 1 次）；第一次到一个新目录 +1 次。只有 protect、没有 tool_call 规则时，缓存命中就是 0 次。
- 运行一次 lint（快照已在远端）约 0.3–0.4 s；首次上传快照约 1.1 s（运行→缺快照→上传→重跑）。

验证：
- `npm run verify`：原 89 个 + `test/remote.test.ts` 21 个，共 110 个通过。假的提供者在本机临时目录里真的跑 bash，并模拟 pi-ssh 的未连接与 cwd 进不去。
- 冒烟：`node test/e2e/remote-smoke.ts moon`，10 项全部通过（求根目录、首次上传、缓存后一次 exec、新会话不上传、缺依赖 127、伪造标记、超时、批量指纹、cwd 进不去），结束后删除 /tmp/pi-check-smoke-* 与 ~/.cache/pi-check（moon 上本来没有这个目录）。

失败过的方案：
- 先 exec 检查快照是否存在再运行：tool_call 多一次往返。改为运行脚本自己检查 {here}，缺失时输出标记。
- 标记行不带 nonce：规则程序输出一行 `__PI_CHECK_EXIT__=0:0` 就能伪造结果。
- 冒烟第二轮「首次上传」失败：第一轮留下了快照。冒烟脚本改为自己建目录、结束时删快照。

待办：
- [ ] 真实 pi + pi-ssh 端到端（主会话做；子 agent 不能启动 pi）。
- [ ] 远端 timer 与独立审查（需要审查者能读远端文件）。
- [ ] 远端快照缓存没有清理：每次确认新版规则留下一份（很小）。

## 审查改用 pi-subagents 的端到端验证（5bb4bc6）

- 作为 pi 包安装后在真实 TUI 中运行 check_run：审查者为 pi-subagents 子 agent，回复不含指纹，prompt 命令（PI_CHECK_REVIEW_REPLY）加上指纹写入 review/audit.md，通知写明「审查者：pi-subagents」，agent 被唤醒并读取意见。没有触发整理重试，reviews/ 中没有保存原始回复。
- 用 `-e` 本地加载时 pi-subagents 看不到审查者类型，回退到 pi -p；测试子 agent 路径要先 push 并 `pi update`。

## 远端项目与 check_request 的端到端验证（c7f1571）

在真实 pi 中加载 pi-ssh（8505563，本地）与 pi-check，连 moon：
- check_register 注册 script-logging 到远端项目（ssh://moon…），确认界面正常。
- 远端写缺 START、pipefail 的 train.sh：`script-logging/lint@moon` 报出 3 条问题，送达 agent。
- 远端 protect.deny：写 experiments/main/result.json 被拦下，提示「（远端 moon）受规则集 guard 保护」。
- 本机 check_request：agent 请求 approve 后继续；状态栏「待你决定 1」；/check requests 中 e 改参数（中文输入正常）后运行，结果回告并唤醒 agent。
- 已知小问题：只有 protect、没有规则的规则集，确认后显示「0 条规则」，agent 误以为没有作用。

## 去掉远端限制

- 独立审查支持远端：`review.ts` 抽出 `ReviewIO`（prompt 在哪运行、output 在哪读写、审查者在哪读文件）。本机实现即原来的行为；`RemoteReviewIO` 在远端运行 prompt（回复经 stdin 写进远端临时文件）、原子写回 output，审查者读远端项目的本机镜像（跳过 >1 MB 文件，压缩后上限 64 MB，按 700 KB 分块取回，避开提供者 1 MB 的输出上限）。prompt 在 {here} 中，运行前先确认快照在远端。
- timer 支持远端：每个远端作用域建立时各自布置定时器，到点时没连上就跳过。
- 竞态：pi-ssh 的 state 在未连接时带 `selected`（工具仍指向的主机）。pi-check 的 tool_call 遇到 selected 时等它连上（最多 20 秒）再按远端检查，不再把这类调用当作本机操作。pi-ssh 同时调整 `disconnect()` 的顺序，避免广播出「idle 但仍 selected」的中间状态。
- 只有保护、没有规则的规则集，确认结果写明保护内容，不再显示「0 条规则」。
- 删掉 `remoteUnsupported` 与「远端不执行」的通知与标注。
- 端到端（真实 pi + pi-ssh + pi-subagents，moon）：远端项目 check_run audit → 审查者 pi-subagents 读本机镜像（1 个文件，跳过 3 MB 的 weights.bin）→ moon 上的 review/audit.md 首行是程序生成的指纹。镜像目录审查后已删除。

## /check 面板

- `/check` 原来在 TUI 中输出一段纯文本记录，不好读。改为 `OverviewComponent`（复用 ListDetailComponent）：项目包括待决定的请求、每个规则集（本机与远端）、运行中的任务、最近结果；每项带可用操作（`ConfirmSection.actions`），底部只显示选中项能做的事。操作执行后回到面板。
- 面板打开时订阅 engine 的变化（任务开始或结束、有新结果），重新生成内容，保持选中同一项。
- 快捷键 `alt+down`：pi 在主界面没有占用（只在模型排序界面中用）。
- 真实 TUI 验证：请求 → Enter → y 运行 → 回到面板；skill 改动 → c → 确认界面 → 回到面板显示已生效。

## 唤醒上限让 agent 停住

- 现象：审查完成后 agent 不再工作。原因：`deliverToAgent` 用户每次输入后最多唤醒 1 次，审查完成的通知与后台检查共用这一次。agent 处理完审查意见停下时，后台 check 发现新问题，这时次数已用完，只告诉了用户，agent 停住。
- 修法：审查完成（agent 自己请求的结果）总是唤醒，已由 MAX_AGENT_REVIEWS 限住；后台检查最多 3 次，并且同一规则的结果与上次唤醒时相同（agent 改不好）不再唤醒。这样防的是「改不好还一直唤醒」，而不是按次数一刀切。

## agent 手动运行规则程序

- 自动规则与审查任务的程序（run/prompt 中 `{here}/…`）被 agent 用 bash 直接运行时拦下，说明何时自动运行。只看程序位置（第一个词，或前面只有解释器、uv run 等启动前缀），`cat`、`grep` 读文件不拦；run 中的通用工具（pytest、ruff）不拦。

## 每次用户输入最多多做一轮

- 用户要求：唤醒最多 1 轮，agent 一次把相关问题全部说出来、处理掉。
- 做法：停下时的检查（前台）、后台检查、agent 发起的审查，结果都进 `batch`；后台任务全部结束（`Tasks` 的 onChange，晚一拍等合并的重跑启动）且 agent 空闲时 `flush`：合成一条消息，第一次唤醒，之后只告诉用户。停下时后台任务还在运行就先停下，不急着要求继续。
- 审查者的指令加「一次列出全部问题」。
- 真实 pi：两条后台规则（1 秒、3 秒）→ 一条消息含 A、B → agent 一次改完两处 → 再次停下的结果只告诉用户。

## 用户级规则集

- 起因：script-logging 每个项目都要确认一次。先做的「同一内容在别处确认过就不再问」（cc5e995，已撤回）只压下了症状：它改变了项目规则的确认语义，且新项目仍要 agent 记得注册，忘了就静默不检查。
- 根因：只有「项目规则集」一种作用范围，个人约定（不依赖项目）只能逐个项目注册。
- 做法：注册表中 `@user` 键下的规则集对所有项目生效；只能由用户 `/check global add` 登记（规则集不能自己声明），确认一次；改动照常确认一次。copy_to_project 的不能作为用户级。没有信任的项目中也生效（用户决定）。
- 原则调整（用户同意）：「项目没注册规则时与没装插件相同」改为「用户没有登记任何规则时与没装插件相同」。


## 远端 home 与注册检查（7b70ab2、5378c53）

- 起因：用户级 script-logging 对远端也生效；连上 moon 停在 home 时，home 被当成项目，每次停下列出 home 的全部文件，60 秒超时报「退出码 null」。远端命令还会把整台主机的项目都标为待检查。
- 做法：不是 git、根目录是 home 或 / 的目录标为 loose——编辑过的文件照常检查，从不列出全部文件（不记基线、停下不补查、不跑定时规则、不能注册项目规则）。远端命令只标所在目录的项目。远端报错用 execFailure 分清超时、被终止、失败。
- 注册前检查：`requires_git`（research 已声明）；文件数达到 2 万时在确认框与结果中提醒。
- 会话开始时 pruneRegistry 清掉已删除项目、空记录、改成 git 后的旧键。
- 相关：research 规则一律 `uv run --no-sync`（不带时 uv 会联网同步环境，moon 上 403 报错，还会改正在跑的实验的环境），skill 测试禁止再出现。
