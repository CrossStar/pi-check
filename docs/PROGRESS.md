# pi-check 进展

## 目标

按 `docs/pi-check-design.pdf` 实现 pi 插件 pi-check。这是软件工程项目，按普通 TypeScript 包组织，不套用研究代码的规范。

## 关键决策

- 核心逻辑放在 `src/engine.ts`，通过 `Host` 接口与 pi 交互；`extensions/index.ts` 只做接线。这样不启动 pi 也能测试全部验收标准。
- 直接运行 TypeScript（Node 22.18+ 剥离类型），`tsconfig` 开 `erasableSyntaxOnly`，测试用 `node:test`，不引入构建步骤。
- 唯一的运行时依赖是 `smol-toml`（解析 check.toml）。
- 注册记录、快照、检查结果放在 `<agentDir>/pi-check/`；`PI_CHECK_HOME` 可覆盖，供测试使用。
- 审查者：`pi -p --no-session --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --tools read,grep,find,ls`，任务从标准输入传入；用当前进程的 pi 入口启动，保证版本一致。`PI_CHECK_PI_COMMAND` 可覆盖。
- 子 agent 识别：同一进程中主会话存活时启动的实例视为子 agent（pi-subagents 在同进程内创建会话）。
- `tool_result` 规则在 `turn_end` 合并运行，问题以 `custom_message` 加 `continue: true` 送给 agent。

## 验证

- `npm run verify`：类型检查 + 67 个测试，覆盖验收 1–15（验收 3 是 skill 的程序内检查，不在插件范围）。
- 真实 pi 1.12.0 端到端（`/tmp/pc-e2e`，`pi -p -e extensions/index.ts`）：
  - protect.deny 拦下写入；tool_result 规则不合格后 agent 自行修正
  - check_register 在无 UI 时返回「等待确认」
  - agent_settled 不合格时要求继续一次，agent 补上后停下
  - check_run 立即返回，审查者写入 review/audit.md，`pi -p` 等审查完成才退出，结果送达后 agent 继续处理；无残留进程
- 用真实的 research-experiment-code 规则注册：8 条规则生效，副本写入 checks/research/，lint-paths 拦下 `src/final_v2.py`（43 ms），decide.py 被识别为用户专用命令。

## 失败过的方案

- 确认规则集最初用 `ui.select` 显示全部规则全文（research 有 121 行）：超出屏幕，select 不能滚动。改为 `ui.custom` 的组件：每条规则一行概括，选中项的全文在下方分页显示，总高不超过终端。
- 说明翻到最后一页时，最后一行被滚动提示盖住；改为提示单独占一行。
- 已安装 pi-check 时再用 `-e` 加载本地副本，两份注册同名工具，pi 拒绝启动；本地试用加 `--no-extensions`。

- `bash -c "..."` 的外层命令原样保留时，脚本内容会被匹配两次；改为外层用 `…` 占位。
- 用户专用命令识别最初只按当前目录解析路径，`cd checks/x && python rules/decide.py` 漏过；改为跟踪同一段命令中的 `cd`。

## 待办

- [x] 确认对话框改为可滚动的列表界面（`extensions/confirm-view.ts`），已在真实 TUI 中验证：选择、翻页、y 确认、状态栏 `✓ check`。
- [ ] 交互式 TUI 中看 `/check` 列表的渲染。
- [x] 第一次提交（c19d215）。

## 下一步

在 TUI 中试用，按体验调整确认对话框（规则多时可能过长，可考虑改为 `ui.custom` 的可滚动视图）。
