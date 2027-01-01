# Changelog

## [Unreleased]

- check/ 文件夹的路径可以用 ~ 开头：/check 的参数和 check_register 的参数都不经过 shell，由插件展开。
- 用户级规则集：`/check global add <check 文件夹>` 由用户登记、确认一次，对所有项目生效（含远端与没有信任的项目），agent 不必注册；`/check global remove <name>` 移除。`global` 成为保留字。
- 插件不再规定审查的内容：去掉审查者指令中的「一次列出全部问题」（由 skill 的任务写明），指令与提示改为中性措辞；新增测试，插件代码中不得出现具体 skill 的名字、文件与写法。
- 定时的 agent 规则（timer + changed）：审查写入或仍然有效时记下基线，所查文件不变就不再启动；仍然有效时不通知用户。
- 用户每次输入后最多让 agent 多做一轮：停下时的检查、后台检查与审查的结果等后台任务全部结束后合成一条消息，一次交给 agent；之后的问题只告诉用户。审查者被要求一次列出全部问题。
- 审查完成的通知写明审查者实际用的模型；README 说明审查模型的优先级（规则的 model、本机覆盖的 pi-check-reviewer 默认模型、主会话模型）。
- 后台检查不合格时，用户每次输入后最多唤醒 agent 3 次（原来 1 次），结果与上次唤醒时相同就不再唤醒；agent 自己发起的审查完成时总是唤醒它。修复审查通知占用唤醒次数后，agent 停在那里不再工作的问题。
- agent 直接运行自动规则或审查任务的程序时拦下，说明这条规则何时自动运行；run 中的通用工具不拦。
- `/check` 在 TUI 中改为可交互的面板（列表加详情，与确认规则集相同的布局），快捷键 `alt+↓`；可在面板中处理请求、确认改动、停止任务，打开时随后台任务更新。
- `check_request(name, id, args?, reason)` 工具：agent 请求用户运行一条只能由用户运行的规则（manual + script），立即返回，请求持久保存、同样的请求不重复登记。用户用 `/check requests` 运行、改参数后运行或拒绝（TUI 中与确认规则集相同的列表界面），结果或拒绝理由作为消息送给 agent。状态栏显示「待你决定 N」。`requests` 成为保留字。

- 远端项目：消费 `pi.events` 上的中立协议（`remote:rpc:ping/state/exec` 与广播 `remote:state`，pi-ssh 提供），规则对远端编辑的文件同样生效。项目身份改为「主机 + 远端项目根目录」；保护、tool_call、tool_result、agent_settled、停下时补查、session_start/compact 与 manual 在远端运行；timer 与独立审查也在远端执行（审查者读远端项目的本机只读镜像）；工具指向正在重连的主机时，tool_call 等它连上再按远端检查。只有保护的规则集确认后写明保护内容。远端不可用时明确告诉 agent 规则没有执行，不再静默合格。没有提供者时行为不变。
- 引入「位置」接口（`src/site.ts`），Engine 按作用域（项目 + 位置 + 规则集）运行；跨插件 RPC 抽到 `src/rpc.ts`。

- 独立审查的审查者抽成 `Reviewer` 接口（`src/reviewer.ts`）。装了 pi-subagents 时用它的子 agent `pi-check-reviewer` 审查，过程在界面中可见；不可用时回退到 `pi -p`。`/check` 与审查通知写明用的是哪一个。
- 审查第 4 步改为由 `prompt` 命令生成最终文件：带 `PI_CHECK_REVIEW_REPLY=<回复文件>` 运行，退出码 0 时输出 `output` 的完整内容，3 表示缺内容。机器用的元数据（指纹）由程序加，不再要求审查者照抄。不兼容旧约定。
- 回复缺内容时交回审查者整理一次格式；仍不合格、审查期间内容改过或规则程序出错时，原始回复保存在 `<agentDir>/pi-check/reviews/`，不再丢失。

- 确认规则集改为可滚动的列表界面：每条规则一行概括，选中后在下方查看全文；高度不超过终端。

- 按 `docs/pi-check-design.pdf` 实现插件：注册与快照、七种事件、script 与 agent 两种规则、保护、后台任务、独立审查、`/check` 命令与通知。

## [0.0.0]

- Skeleton.
