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

需要 Node 22.18 以上（直接运行 TypeScript）。没有注册规则的项目，行为与没装插件时完全一样。

## 使用

| 使用者 | 接口 | 作用 |
|---|---|---|
| agent | `check_register(path)` | 注册 skill 的 `check/` 文件夹；返回已生效、等待确认、已拒绝或字段有误 |
| agent | `check_run(name, id)` | 发起独立审查；立即返回已开始、正在审查、仍然有效或已达上限 |
| 用户 | `/check` | 查看规则、最近结果与后台任务 |
| 用户 | `/check confirm <name>` | 确认改动后的规则 |
| 用户 | `/check remove <name>` | 移除规则 |
| 用户 | `/check stop <name> <id>` | 停止后台任务 |
| 用户 | `/check <name> <id> [参数]` | 运行 manual 规则 |

其他插件可以监听 `pi-check:ready`、`pi-check:settled`、`pi-check:attention`。

注册记录与快照放在 pi 的配置目录 `<agentDir>/pi-check/` 中，不放进项目；同一仓库的多个 worktree 共用注册，检查结果各自记录。

## 代码结构

| 路径 | 内容 |
|---|---|
| `extensions/index.ts` | 把 pi 的事件、工具和命令接到 `Engine` 上 |
| `extensions/confirm-view.ts` | TUI 中确认规则集的界面：规则列表加可滚动的说明 |
| `src/confirm.ts` | 确认界面的内容：每条规则的概括与全文；没有 TUI 时的纯文本 |
| `src/engine.ts` | 核心：按事件匹配规则、运行、记录结果、决定后果；通过 `Host` 接口与 pi 交互 |
| `src/config.ts` | 读取并校验 `check.toml` |
| `src/registry.ts` | 注册、确认、快照与项目副本 |
| `src/shell.ts` | 把命令拆成一条条，供 `command` 匹配 |
| `src/runner.ts` | 运行规则程序：不经过 shell、限时、`{files}` 分批 |
| `src/review.ts` | 独立审查的四步流程 |
| `src/tasks.ts` | 后台任务：同一条规则只运行一个，再次触发合并 |
| `src/store.ts` | 注册记录、检查结果与审查锁的存储 |
| `src/project.ts` | 项目根目录、真实路径与文件指纹 |
| `test/` | 单元测试与按验收标准组织的测试 |

## 开发

```bash
npm install
npm run verify   # 类型检查 + 测试
```

## 与设计的差异

- 设计面向 pi 1.8.0；实现与测试基于 pi 1.12.0，用到的接口两者相同。
- 子 agent 的识别：pi-subagents 在同一进程中启动子 agent，pi-check 把同一进程中后启动、而主会话仍然存活的实例当作子 agent。
- 命令匹配按设计先去掉引号，所以 `echo "git push --force"` 中的文字也会被匹配；这是有意的取舍，宁可多拦。

## License

MIT
