# Agent Bridge MCP（本地优先插件化多智能体协作运行时 v1.19.0）

本地零运行时外部依赖 MCP Server（Node.js 24+ ESM + 原生内置 `node:sqlite` WAL），采用**去中心化决策、单机共享事务状态 + 插件化 Adapter 架构 + 统一后台 Worker 执行层 + Antigravity 原生 MCP App 监视面板**，统一协调异构 AI 编程智能体与模型端点。

> **定位说明**：本版本面向**可信本地开发环境**下的多智能体协作（分散决策、集中协调、单机 SQLite WAL 共享状态；Bridge 服务端零第三方 npm 运行时依赖）。

## 编排偏好、额度和只读 CLI（开发版）

用 `workflow decide` 查看本地判断。派单偏好支持 manual、auto、eager，分析深度可独立设置。用 `node bin/agent-bridge.mjs models --adapter codex --refresh-quota` 主动查询额度。新增 CLI 经显式准入才能参与只读调研。详见[配置、权限和验证](docs/ORCHESTRATION.md)及[协调规则](ORCHESTRATION.md)。

## v1.19 成果验收与安全交付

打开交付台查看文件、评审意见和项目检查结果。可以暂存、提出返工要求、对比版本或只保留指定文件并复验。通过验收后先预检，再明确确认交付。尚未提交且没有后续修改的补丁可以预检回滚。详见[配置与操作示例](docs/WORKFLOWS.md)。

## v1.18 自动协作与后台提醒

在项目目录用 `agent-bridge workflow decide "排查跨模块并发问题"` 查看建议，用 `workflow auto` 执行授权范围内的协作。支持只读失败重试、授权备用执行器、部分汇总、进度事件、追加约束和独立的 Windows 本机通知。详见[配置和限制](docs/WORKFLOWS.md)。

## v1.17 自然语言协作

直接说“并行分析这个项目的代码和测试风险，完成后汇总提醒我”。[workflow 技能](skills/workflow/SKILL.md) 将目标交给 Bridge，自动分配可用执行器并汇总。也可以运行 `node bin/agent-bridge.mjs workflow preview "全面审查代码和测试风险" --cwd D:/projects/demo` 查看分工，换成 run 启动。默认只读。Monitor、项目恢复和未读收件箱可查看结果提醒。详见[用法和限制](docs/WORKFLOWS.md)。

## v1.16 可恢复工作流

新增 `workflow` MCP 工具和 `node bin/agent-bridge.mjs workflow start <plan.json>`。支持只读依赖图、隔离开发、异构评审、登记检查与一次可选返工。Monitor 在分组概览中展示节点进度。升级会迁移到 SQLite v16，请先阅读[使用与升级指南](docs/WORKFLOWS.md)和[设计及验收标准](docs/PRD_v1.16.md)。

## 文档导航

| 文档 | 内容说明 |
|---|---|
| [docs/PRD.md](./docs/PRD.md) | 正式产品需求文档：产品定位与已确认决策、三类角色、黄金旅程 J1–J6、FR-01–FR-11（含 `Implemented / Partial / Proposed / Deferred / Non-goal` 状态标记）与非目标 |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 系统架构文档：职责边界图、领域实体模型、Job / Worktree / Artifact 三套状态机、I1–I12 不变量、失败恢复责任表与四维兼容性策略 |
| [docs/THREAT_MODEL.md](./docs/THREAT_MODEL.md) | 威胁模型与数据生命周期：显式“防什么 / 不防什么”边界、策略交集与 Fail-Closed、全量落盘载体与隐私留存说明 |
| [docs/ROADMAP.md](./docs/ROADMAP.md) | `v1.9`（`Reliable Parallel Collaboration`）P0/P1 演进规划（`job_wait`、预算硬护栏、多 Worktree 集成交付、基线提示、`Job Group`）与 `v2.0` 展望 |
| [docs/REFERENCE.md](./docs/REFERENCE.md) | 技术参考手册：工具面与推荐路径、Adapter 四层能力矩阵、默认配置与环境变量、业务错误码速查与 CLI 命令 |

## v1.15 新功能

- 使用 `agent-bridge ask` 或 Monitor 快捷派单，预览模型、思考强度、分组和权限。默认只读。
- 使用 `agent-bridge jobs --watch` 查看终端状态，或通过 `agent-bridge ui` 打开本机只读观察版。
- 在 MCP Monitor 中续聊、停止并纠偏、切换模型重试或跨智能体交接。详见 [发行说明](./CHANGELOG.md)。

## 核心架构（v1.15.0）

- **v1.13 统一模型发现、静态 `@preset` 别名与冻结模型身份（`core/models.mjs`、`core/schema.mjs`、`adapters/dsh.mjs`、`skills/`）**：
  - 新增 `model_list` 只读目录工具（默认 `refresh=false` 零网络延迟读取本地配置、缓存与 SQLite 最近成功历史；`refresh=true` 异步非阻塞探测已配置 OpenAI-compatible `/models` 与 `agy models`，不占控制面槽位、带 LRU 缓存、single-flight 并发合并与响应放大上限）；
  - DSH 升级为零依赖缩进栈解析器，完整发现导入的第三方订阅 Provider → Models（含上下文窗口、模态、思维链档位，脱敏剔除原始 URL/凭据），并在提交时冻结模型身份与双指纹幂等；支持静态白名单 `presets` / `favorites`（严格按目标 Schema 二次校验）、脱敏 `job_title`（不与 `codex_review.title` 冲突），以及 `/bmodels`、`/dsh`、`/xreview` 三个薄 Skill 快捷入口。

- **统一执行层与 Wait-then-Promote（`lib/jobs.mjs`、`lib/job_worker.mjs`、`server.mjs`）**：
  - 内置 Adapter 调用（无论直接调用 `codex_run`/`dsh_run`/`agy_run`/`claude_run`/`llm_run` 还是显式 `job_submit`）均在独立 detached Worker 中运行，同步与异步统一纳管（外部插件可按需声明 `supportsAsyncJob=false` 走同步直连路径）；
  - 直接调用默认前台最多等待 `110s`（可通过 `wait_sec` / `AGENT_BRIDGE_SYNC_WAIT_SEC` 调整）：在窗口内完成则返回脱敏与内联长度受控的整合结果（超长正文可通过 `job_result` 分页读取），超期**不杀进程**，直接返回 `{ promoted: true, jobId, sessionId, progress }` 无缝转入后台继续跑，彻底消除客户端超时强杀浪费；
  - 客户端断开或发送 `notifications/cancelled` 时仅解除前台等待，不会误杀仍在跑的后台 Worker（如需真正终止，调用 `job_cancel` 或在监视面板点击「取消任务」）。
- **实时过程可见与 Antigravity MCP App 监视面板（`core/events.mjs`、`ui/`、`server.mjs`）**：
  - 统一事件流协议：Codex（`codex exec --json`）、DSH（`--json`）、Antigravity（`stream-json`）、Claude Code（`stream-json`）实时将思考过程（`reasoning`）、命令执行（`command`）、工具调用（`tool_call`/`tool_result`）、文件变更（`file_change`）与 Token 用量（`usage`）脱敏追加写入 `jobs/<jobId>.events.jsonl`，并节流同步至 SQLite `jobs.progress_json`；
  - 新增 `job_events(job_id, after_seq, limit)` 增量拉取过程事件，并支持 MCP 标准 `notifications/progress`；
  - 面向支持 MCP Apps 扩展（`capabilities.extensions["io.modelcontextprotocol/ui"]`）的客户端（或显式设置 `AGENT_BRIDGE_ENABLE_UI=1` 覆盖协商时）暴露原生 MCP App 资源 `ui://agent-bridge/monitor.html` 与 `bridge_monitor`（`aux_pane` 侧边栏标签页 + `global` 入口），通过 `visibility: ["app"]` 内部工具零额外模型 Token 轮询展示**执行过程时间线、完整产出结果、Worktree Diff（点击文件直接在侧边栏打开）、一键取消与一键续聊**。默认情况下无 UI 能力的客户端（Antigravity CLI / Codex / DSH）自动隐藏 UI 工具与资源。
- **全链路会话续聊与超时保护（`adapters/codex.mjs`、`lib/jobs.mjs`）**：
  - `codex_run` 升级支持 `codex exec resume <session_id>`，默认 `ephemeral=false`，沙箱通过 `-c sandbox_mode="..."` 严格注入（不传入 resume 不支持的 `-s`/`-C`），工作目录通过进程 `cwd` 锁定，并受跨进程 SQLite Fencing 租约保护；
  - 所有流式 Adapter 在收到首个会话事件时即刻将 `sessionId` 持久化至 SQLite——即便任务因 `timeout_sec` 过短而超时，仍保留可续接的 `sessionId` 与 `resumeHint`，可在模型中传 `session_id` 或在监视面板点击「续聊此会话」直接接着跑。
- **分层配置与 Fail-Closed 安全策略（`core/config.mjs`、`core/execution.mjs`）**：
  - 严格 Schema 校验 `bridge.config.json`，配置文件损坏时自动 Fail-Closed 拒绝执行型工具（保留 `bridge_status` / `doctor` 诊断）；
  - 文件策略与环境变量取最严格交集，客户端配置不会静默放大沙箱权限；
  - 默认 `AGENT_BRIDGE_LOG_MODE=metadata-only` 采用字段白名单，深层递归脱敏在超深时返回 `[REDACTED_MAX_DEPTH]`。
- **v1.8 核心闭环能力（`lib/worktrees.mjs`、`lib/errors.mjs`、`lib/jobs.mjs`、`lib/board.mjs`）**：
  - **面向 Agent 的自主续聊（`job_resume`）**：一键安全续聊已超时/已完成会话，自动恢复原 Adapter、受管 Worktree、`sandbox`、`model`、`gitCommonDir`、任务谱系（`rootJobId` / `parentJobId` / `attempt`）与关联 Board Item，超时任务自动阶梯升级执行预算；直接调用支持 `request_key` 幂等键防断线重放。
  - **Worktree 交付闭环（`worktree_list` / `worktree_inspect` / `worktree_apply` / `worktree_cleanup`）**：覆盖受管工作区完整状态机（`active → preserved → reviewing → applied → cleaned`），`inspect` 提供未跟踪新增文件安全预览与冲突预检查，`apply` 默认 `dry_run=true` 预检并要求目标仓库干净与 `workspace-write` 策略，`cleanup` 默认拒绝丢弃未交付变更。
  - **Shared Board 深度联动与统一错误恢复**：`job_submit` / `job_resume` 可绑定 `board_item_id` 与 `on_success`/`on_failure` 终态联动，`board_update(claim=true)` 支持多 Agent 原子认领任务；所有工具错误统一返回结构化 `{ ok: false, error: { code, message, retryable, retryAfterMs? }, nextAction }`；Worker 每 15s 写入 `last_heartbeat_at` 心跳，`job_events` 支持 `byte_offset` 增量字节游标读取。
- **v1.9 并行协作与安全交付闭环（`lib/job_budget.mjs`、`lib/job_observation.mjs`、`lib/worktrees.mjs`、`bin/agent-bridge.mjs`）**：
  - **多任务汇聚与轻量任务组（`job_wait` / `group_id`）**：支持按 `job_ids` 或 `group_id` 单次阻塞等待 `any`/`all` 终态（含 Server 16 槽中预留 4 个控制与查询专用槽位），支持按 `group_id` 精确过滤与批量取消；
  - **四项执行预算硬护栏**：支持 `maxResumeAttempts`、`maxGroupJobs`、`maxCumulativeExecutionSec`、`maxGroupWallClockSec` 事务内原子预留与独立 Worker 截止时间执行（主控断连仍生效），并按 `rootJobId` / `group_id` 聚合诚实用量（区分 `reported / estimated / unknown`，Monitor 侧边栏按 `group_id` 分组折叠展示）；
  - **多 Worktree 连续集成与策略分级审批（`worktree_integrate` / `applyApproval`）**：修复暂存区/工作区分歧保护，增加跨进程目标仓库交付锁与独立 Integration Worktree 集成交付（`git write-tree` vs `HEAD^{tree}` 验证 + 条件分支删除）；支持 `policy.applyApproval="require_human"` 模式，要求通过本机人类 CLI（`agent-bridge worktree approve`）签发绑定源快照与目标 HEAD 的一次性令牌；
  - **代码基线透明化、紧凑摘要与看板安全默认**：派生 Worktree 自动返回提交预检与 Worker 权威 `baseline` 脏态警告；`job_status` / `job_wait` 提供零额外 LLM 调用的紧凑 `summary`（验证状态诚实保持 `unknown`）；写入类任务绑定看板默认仅 `append_report`（显式 `mark_done` 需 `allow_write_mark_done=true`）。
- **SQLite Schema v14 闭环状态机与 12 条核心不变量（`lib/db.mjs`、`lib/jobs.mjs`、`lib/job_worker.mjs`、`lib/proc.mjs`）**：
  - **v1.10–v1.12.1 Monitor v2（5-Tab Swarm/协作流工作台，`lib/monitor/` + `ui/src/`）**：
    - 前端升级为 Preact + TypeScript + `esbuild` 单文件 HTML（`ui/dist/monitor.html`，根目录 Server 保持零第三方运行时依赖），抽离 `Transport` / `HostBridge` 通信层，默认跟随宿主主题并支持手动浅/深色与字号切换，为 Antigravity / Codex / DSH / LLM / Claude 提供原创 16×16 像素徽章；
    - 提供 **概览 / 协同板 / 成员 / 关系图 / 交付台** 五大主视图与全局单任务详情抽屉（64 KiB 分块事件扫描与统一结构校验、Overview 零 Git SQLite 投影 + 批量预算汇总〔注：`legacy` 模式按需 `include_diff=true` 仍可执行 Git〕、`board_events` 持久化 `#seq` 锚点与乐观锁交互、三模式关系图 + 0 RPC 检查点回放播放器、跨请求 `review_id` + `snapshotFingerprint` 统一快照绑定〔含目标分支 symbolic ref 与操作锁〕+ `require_human` 本机 CLI 审批流 + 事务化附批注打回 + 多 Worktree 有序集成预演与组装 + 严格 `force=false` 安全清理）；
  - **I1–I7**：终态不回退、终态零 `pending` 通知、`cancel_failed` 持续占配额与幂等索引、单调递增 Fencing `generation`、SHA-256 结果校验、Worktree 正向干净证明；
  - **I8–I12（v1.7.2–v1.7.3 强化）**：跨进程取消（`job_cancel`）强制实时核验 PID 身份（含历史 `|unknown` 防误判与未确认退出占位）、SQLite 驱动安全 GC、Worktree 超时可恢复保留与隔离续聊保护、数据库部分唯一索引 `idx_jobs_active_session` + 不可逆 `leaseLost` Fencing、以及事务持久化终态事件与 `terminal_event_claim_token` 幂等补写（详见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)）。

## 常用命令

```powershell
# 重新打包 Antigravity 监视面板单文件 HTML（仅修改 ui/ 时需要，运行时零依赖）
npm run build:ui

# 一键探测本机工具并生成 bridge.config.json（支持 --dry-run / --write-clients / --no-network）
npm run init

# 只读环境体检（Node 24 / SQLite WAL / Git Worktree / 策略 / 全部 Adapter / Monitor UI）
npm run doctor

# 查看与校验全部内置/外部插件
node bin/agent-bridge.mjs adapters list
node bin/agent-bridge.mjs adapters verify

# 安全清理旧终态任务产物（永久跳过活动任务，支持 --dry-run / --keep / --min-age-hours）
node bin/agent-bridge.mjs gc --dry-run

# 离线确定性测试（33 个后端测试套件 + 29 项前端类型检查/行为单测/G36 字节一致性门禁）
npm test
npm --prefix ui run test

# 真实三端端到端回归测试（需已登录 Codex / DSH / Antigravity）
npm run test:live
```
