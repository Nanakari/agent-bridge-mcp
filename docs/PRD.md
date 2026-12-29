# Agent Bridge MCP 产品需求文档（PRD）

- **文档版本**：v1.13.0 已落地基线 + v1.x 后续演进规划
- **对应代码基线**：`agent-bridge-mcp` `main` (`v1.13.0`, SQLite Schema v14, 配置 Schema `1.13`)
- **目标受众与定位**：个人主力高频多智能体协作工具 + 顺带开源分享（以真实多 Agent 并行工作流为核心，兼顾外部开发者易上手）
- **状态标记约定**：
  - `Implemented`：已在 `v1.13.0` 实现并纳入离线测试门禁
  - `Partial`：已有基础能力，但闭环、体验或契约尚有缺口（在 `v1.x` 后续补齐）
  - `Proposed`：已确认纳入 `v1.x` 后续演进规划，尚未实现
  - `Deferred`：暂缓观察项（`v1.9` 不做，按后续真实使用痛点再决定是否引入）
  - `Non-goal`：明确不在当前产品边界内，避免范围蔓延

---

## 1. 产品定义与职责边界

### 1.1 价值主张与核心场景

**Agent Bridge MCP** 是面向**可信本地开发环境**的多智能体执行与协作底座（分散决策、集中协调、单机共享状态）。它聚焦**多 Agent 协作与并行工作**这一最高频核心场景，通过标准 MCP 协议统一接入异构本地 AI 编程智能体（Antigravity、Codex CLI、DeepSeek Harness / DSH、Claude Code）与 OpenAI-Compatible 模型端点，让开发者与主控 Agent 能够：

- 可靠地并行委派与汇聚等待多路任务，不因同步超时或客户端断连丢失工作；
- 在隔离的 Git Worktree 中并行修改代码，并安全检查、预检、连续集成交付与清理成果；
- 恢复超时或中断的会话，在硬预算护栏内可控推进；
- 实时观测各子 Agent 的执行过程，在策略分级的审批边界内完成可验证交付。

> **北极星用户场景**：把一个开发任务交给多个 Agent 并行完成，在预算内等待结果，恢复失败任务，审查并集成修改，最终向用户交付可验证的成果。

**v1.16 范围更新** 见 [PRD_v1.16.md](PRD_v1.16.md)。上层新增可选的只读 DAG 和固定开发流程，普通 Job 保留以下分工，通用表达式语言和自主规划仍在范围外。

### 1.2 已拍板的关键产品决策（锁定基线）

| 决策维度 | 已确认结论 |
|---|---|
| **产品角色** | 可靠执行与交付底座（做好委派、汇聚等待、续聊、安全交付），复杂任务拆解与编排交给主控 Agent |
| **多 Worktree 交付** | **两者结合**：优先支持 Commit-first 顺序合入，同时为多份未提交改动提供独立 Integration Worktree 统一集成验证后再交付；绝不放宽主仓库干净检查 |
| **Worktree 代码基线** | 默认从干净 `HEAD` 派生并显式返回脏态警告（列出未提交改动）；未来提供显式 opt-in 参数按需带入未提交改动 |
| **并行 Fan-in 原语** | `job_wait(any/all)` + 轻量级 `group_id`（支持一次等待多任务、按组查看/取消/汇总），不做 DAG 编排 |
| **合入控制权** | **策略分级**：默认主控在**验证通过后允许合入**，高危动作（强制丢弃未交付变更、超预算继续等）须人工确认；支持通过配置切换为“所有合入须人工批准” |
| **Monitor UI 定位** | **监看 + 关键处置台（Monitor v2, `v1.12.0` 已落地）**：5-Tab 工作台（概览 / 协同板 / 成员 / 关系图回放 / 交付台 + 单任务抽屉），内置锁内 `review_id` 快照校验、本机 CLI `require_human` 审批衔接、事务化「附批注打回」与严格 `force=false` 安全清理 |
| **预算与防跑飞** | **执行硬护栏 + 诚实用量观测**：限制最大续聊次数、单组最大任务数、累计执行时间与组墙钟时间；聚合展示 Token/耗时并区分 `reported / estimated / unknown`，不做美元账单 |
| **看板终态默认约定** | **区分任务性质**：写入/编码类任务默认仅 `append_report`（经验证与交付后再标 `done`）；只读调研/评审类可按需显式指定 `mark_done` |
| **v1.9 Agent 体验聚焦** | 优先落地**紧凑结果摘要**；跨会话现场恢复聚合视图、`job_list` 多维过滤与可选工具 Profile 列为 `Deferred`，保持 `v1.9` 聚焦 |

### 1.3 四方职责边界

| 参与方 | 核心职责 | 明确不承担 |
|---|---|---|
| **Agent Bridge Server** | 可靠执行、状态协调、并发互斥、产物存储、过程观测、隔离工作区交付与清理原语 | 不自主制定计划、不做通用 Workflow DSL 编排、不判断模型代码正确性 |
| **主控 Agent（Orchestrator）** | 拆解任务、按能力选择执行器、决定等待/重试/续聊、验证结果并推进交付 | 不应把推理 Token 浪费在确定性轮询或手工拼装底层 Git 恢复上 |
| **外部 Agent / 模型端点** | 实际推理、读写代码、运行命令与返回结果 | 其可用性、模型质量与独立 CLI 缓存由各自运行时负责 |
| **人类开发者（Operator）** | 设定本地策略与预算护栏、实时观测进度、介入异常任务、保留高风险操作最终授权权 | 不需要手工管理后台进程 PID、锁文件或临时分支清理 |

### 1.4 运行前提与准确口径

- **零第三方 npm 运行时依赖**：Bridge 服务端基于 Node.js 24+ ESM 与原生内置 `node:sqlite`（WAL）运行，不依赖 Redis、PostgreSQL 或外部消息队列。
- **外部运行前提**：Git、各本地 CLI 可执行程序、各工具自身登录凭据与远端模型服务仍属于外部运行条件。
- **Local-First 口径**：指协调状态、作业元数据、事件流与工作区管理全部本地优先；调用云端 CLI/API 时，模型推理本身仍发生在对应供应商侧。

---

## 2. 用户角色与核心诉求

| 角色 | 典型代表 | 核心诉求 | 核心体验痛点 |
|---|---|---|---|
| **Human Operator**（主要角色） | 本地使用 IDE / CLI 协作的开发者 | 过程可见、操作可控、异常可恢复、交付可审计 | 多 Agent 并发时看不到进度；超时重跑烧时间；担心误改主仓库或删掉未合入代码 |
| **Orchestrator Agent**（主要角色） | Antigravity、Claude Code、Codex 主会话 | 低成本发现可用能力、少轮次委派与汇聚、出错有确定性 `nextAction`、低噪声输出 | 工具与参数决策负担重；并行提交后只能机械轮询；多份 Worktree 难以连续合入 |
| **Adapter Developer**（次要角色） | 接入内部 CLI 或自定义模型端点的工程师 | 清晰的插件契约、能力声明、合规校验（`adapters verify`）与兼容性承诺 | 插件命名冲突、能力边界不清、升级破坏契约 |

---

## 3. 黄金用户旅程（Golden Paths, J1–J6）

未来任何新增工具或重大改动，都应明确指出其改善了以下哪条旅程、减少了什么操作成本或消除了哪类失败风险。

### J1：多 Agent 只读并行评审
- **前置条件**：目标仓库在 `allowedRoots` 允许范围内（或未限制），至少两个只读能力正常的执行器可用。
- **主流程**：主控通过 `agent_list` / 已知能力并行提交多路 `sandbox="read-only"` 评审任务 →（`v1.8` 轮询 `job_status` / `v1.9` 调用 `job_wait(mode="all")`）汇聚终态 → `job_result` 分页读取结论并综合汇报。
- **异常分支**：单路超时或失败不影响其他路；可通过 `job_resume` 续跑或降级忽略单路。
- **验收标准**：主仓库零文件修改；等待期内无需重复提交；任一路失败均返回结构化原因。
- **不保证**：不保证不同外部 CLI 推理速度一致或输出格式完全相同。

### J2：隔离并行开发与多成果集成交付
- **前置条件**：目标目录为干净的 Git 仓库；运行时策略允许 `workspace-write`。
- **主流程**：
  1. 主控确认当前代码基线（`v1.9` 自动提示主仓库是否存在未提交修改）并派生 2 个以上带 `worktree: true` 的写任务（`v1.9` 绑定同一 `group_id`）。
  2. 通过 `job_wait` 汇聚全部终态 → 逐一调用 `worktree_inspect` 检查变更、未跟踪文件与冲突预检。
  3. 对每份合格成果执行 `worktree_apply(dry_run=true)` 预检 → 正式应用 → 验证测试 → `worktree_cleanup` 清理。
  4. **多份连续交付（`v1.9` P0 补齐）**：避免第一份未提交补丁导致第二份因主仓库变脏被挡住，通过 Commit-first 或独立集成工作区有序集成后再交付。
- **异常分支**：发生冲突时保留源 Worktree 成果并返回 `WORKTREE_APPLY_CONFLICT`；未交付前调用默认 `worktree_cleanup` 必须拒绝并返回 `WORKTREE_HAS_UNAPPLIED_CHANGES`。
- **验收标准**：并行写入互不踩踏；不会静默丢弃未交付修改（注：`v1.8.0` 对“apply 前同一文件同时存在暂存区与工作区分歧”的完整独立证明属 `Partial` 缺口，纳入 `v1.9` 补齐）；交付失败时目标仓库执行尽力补偿恢复。

### J3：长任务断连、超时与自主续聊
- **前置条件**：目标 Adapter 支持会话恢复（`capabilities.sessionResume = true`）且未启用 `ephemeral: true`。
- **主流程**：主控直接调用 `*_run`（可选 `request_key`）→ 超过 `wait_sec` 无缝返回 `{ promoted: true, jobId, sessionId }` 后台继续跑 → 若客户端断连不杀 Worker → 若触发 `timeout_sec`，保留已捕获 `sessionId` 与受管 Worktree → 主控调用 `job_resume(job_id)` 自动恢复原 Adapter、Worktree、`sandbox`、`model` 并阶梯放宽超时预算继续完成。
- **异常分支**：未捕获 `sessionId`、`llm_run` 或 Worktree 已缺失时，返回 `SESSION_NOT_RESUMABLE` / `WORKTREE_MISSING`，绝不静默回退到主仓库；超最大续聊次数（`v1.9`）时硬拦截并提示人工决策。
- **验收标准**：续聊沿用同一受管 Worktree 与串行 Fencing 租约；同一 `request_key` 在活动/成功态下不重复拉起新作业。

### J4：共享看板原子认领与跨 Agent 接力
- **前置条件**：多 Agent 共享同一本机 Bridge SQLite 实例。
- **主流程**：发起方 `board_post` 创建事项 → 承接方 `board_update(claim=true, expected_revision=...)` 原子认领 → `job_submit(board_item_id=..., on_success="append_report", on_failure="append_report")` 绑定执行 → 作业到达终态后自动追加报告或流转状态。
- **异常分支**：并发认领返回 `BOARD_ALREADY_CLAIMED`；旧 Revision 写入返回 `REVISION_CONFLICT`；旧重试晚到终态不得覆盖新重试的状态。
- **验收标准**：同一事项不会被两个 Agent 同时成功认领；编码类任务的 `Execution` 成功默认不等同于业务 `Acceptance` 完成。

### J5：主控重启 / 换会话后的现场恢复（`Deferred` 聚合视图）
- **前置条件**：IDE 重启、MCP Server 重载或用户隔天开启新会话。
- **主流程**：主控通过现有只读组合查询（`bridge_status` + `job_list` + `worktree_list` + `board_list`；后续如痛点显著再引入聚合视图）识别仍在运行的任务、可恢复的失败/超时任务、未交付 Worktree 与待处理看板事项。
- **验收标准**：不依赖前序对话记忆即可完整接管现场。

### J6：人类中止跑飞任务与预算熔断（`v1.9` 增强）
- **前置条件**：子 Agent 陷入循环、耗时异常或反复续聊逼近预算上限。
- **主流程**：人类在 `bridge_monitor` 观察到异常或系统触发 `maxResumeAttempts` / 累计执行时间硬护栏 → 点击取消或调用 `job_cancel` → 运行时实时核验 PID 身份后终止进程树 → 若无法确认退出则保持 `cancel_failed` 并继续占配额，提示二次取消或人工处置。
- **验收标准**：不发生 PID 复用误杀；不提前释放未确认退出的并发配额与 Worktree 锁；可保留必要上下文供事后审计。

---

## 4. 领域功能需求（FR-01 – FR-11）

> 下面严格按领域而非按 MCP 工具罗列，并标明当前实现状态。各需求与实际工具的映射详见 [REFERENCE.md](./REFERENCE.md)。

### FR-01：能力发现与环境诊断
- **状态**：`Implemented`（四层能力框架与 `verified` 实测矩阵为 `Partial`）
- **适用角色**：Orchestrator Agent、Human Operator、Adapter Developer
- **行为契约**：
  - 提供运行时健康与配置状态查询（`bridge_status`）、全量 Adapter 能力与本地探活列表（`agent_list`）、以及只读环境体检 CLI（`agent-bridge doctor`，永不修改或迁移 SQLite）。
  - 采用四层能力解释框架区分语义：`supported`（Adapter 声明）、`available`（本机配置/可执行文件探活通过，**不等同于远端服务连通或凭据有效**，例如 OpenAI-compatible 仅检查配置 URL 而不发起网络请求）、`permitted`（当前策略放行）、`verified`（隔离/能力已实测验证，如当前 `antigravity` 与 `claude-code` 诚实声明 `isolationVerified: false`）。
- **失败与恢复**：配置损坏时执行类工具 Fail-Closed 拒绝，但诊断类接口保持可用并明确报告 `CONFIG_CORRUPT`。
- **验收标准**：主控在首次委派前可在 1 次调用内得知可用执行器、支持的能力与策略上限。

### FR-02：任务委派与统一执行
- **状态**：`Implemented`
- **适用角色**：Orchestrator Agent
- **行为契约**：
  - 内置 Adapter 调用（`*_run` / `codex_review`）与显式异步提交（`job_submit`）统一经 detached Worker 执行；外部插件若显式声明 `supportsAsyncJob=false`，允许走同步直接调用路径。
  - **Wait-then-Promote**：直接调用默认前台等待 `syncWaitSec`（默认 `110s`），窗口内完成直接返回结果，超期不杀进程而是返回 `{ promoted: true, jobId, sessionId, progress }` 无缝转后台。
  - **限定作用域幂等**：`request_key` / `idempotency_key` 仅对同一 `(caller, target, key)` 下处于**活动态或 `succeeded`** 的任务去重；参数指纹不一致返回 `IDEMPOTENCY_CONFLICT`；`failed` / `timed_out` / `cancelled` 允许重新提交。
  - **准入与反递归**：拦截 Agent 自调用、限制嵌套调用深度（`maxDepth`，默认 `2`）、限制活跃并发数（`maxConcurrentJobs`，默认 `8`；达到上限直接返回 `CONCURRENCY_LIMIT`，不提供无限排队队列）。
- **验收标准**：客户端断连或发送 `notifications/cancelled` 仅解除前台等待，绝不误杀后台 Worker。

### FR-03：等待汇聚、取消与会话恢复
- **状态**：`Implemented`（取消、恢复与 `job_wait` 全部落地于 `v1.9.0`）
- **适用角色**：Orchestrator Agent、Human Operator
- **行为契约**：
  - **显式取消（`job_cancel`）**：跨进程取消路径实时核验进程 PID 身份匹配后发送终止信号；退出未确认时标记 `cancel_failed`，通过活跃任务表与部分唯一索引持续占用并发配额、阻止同会话重入并阻止受管 Worktree 清理。注意：`job_cancel` 返回结构中的 `status: "cancel_failed"` **不会**自动触发 MCP `isError: true`，调用者必须检查返回体中的 `status`（`TERMINATION_UNCONFIRMED` 见于错误规则与 Worker 失败记录）。
  - **会话恢复（`job_resume`）**：基于原 Job 持久化信息恢复 Adapter、受管 Worktree、`sandbox`、`model`、`gitCommonDir` 与关联 Board 项（可选 `unlink_board`），超时任务自动阶梯放宽超时预算；不可恢复场景（`llm_run`、`ephemeral`、无 `sessionId`、Worktree 已缺失）明确报错。
  - **多任务汇聚等待（`job_wait`, `Proposed`）**：支持按 `job_ids` 或 `group_id`（**二选一互斥**）等待 `mode: "any" | "all"`；空数组或空组明确报错；重复 ID 去重保序；区分非法格式（参数报错）与合法不存在（报告在 `missing` 中，不得让 `all` 误满足或死等）；按组等待以调用开始时的成员快照为准；复用全部 5 种终态（含 `interrupted`），`cancel_failed` 视为未结束；超时或请求取消不杀任何 Job；默认只返回摘要，且必须在 `tools/call` 总准入层为控制请求预留槽位。
- **验收标准**：4 路并行任务在窗口内完成时，主控仅需 1 次等待调用即可拿到汇总终态；等待集合边界清晰且不会饿死 `job_cancel` / `job_status`。

### FR-04：会话互斥与任务关联模型
- **状态**：`Implemented`（单会话互斥、续聊链与轻量级 `Job Group (group_id)` 全部落地于 `v1.9.0`）
- **适用角色**：Orchestrator Agent、Human Operator
- **行为契约**：
  - 同一外部会话（`adapter:sessionId`）通过 SQLite 活跃任务部分唯一索引 `idx_jobs_active_session` + 跨进程 Fencing 租约（单调 `generation` + 不可逆 `leaseLost`）严格串行化，拒绝并发写入与执行中切换 Session ID。
  - 明确区分 5 个独立标识：`jobId`（单次执行）、`sessionId`（外部会话）、`rootJobId`（单条续聊链根）、`groupId`（`Implemented`，同一批 Fan-out 任务组）、`boardItemId`（业务协作事项）。
  - **`group_id` 冻结规则（`Implemented`, v1.9 P0）**：明确组身份生成方式与作用域（不按时间或仓库自动猜测归组）；`job_resume` 强制继承原 `group_id` 且默认不可换组；显式传入的 `group_id` 纳入幂等请求指纹（同 key 指向不同组返回 `IDEMPOTENCY_CONFLICT`）；按组批量取消基于调用时成员快照并逐项返回结果与部分失败状态。
- **验收标准**：并发操作同一 `sessionId` 必有一方收到 `SESSION_ALREADY_ACTIVE`；续聊链与并行任务组语义不混淆。

### FR-05：隔离工作区与代码基线管理
- **状态**：隔离创建、状态管理与基线脏态告警 `Implemented`（`v1.9.0`）；显式 opt-in 带入未提交改动为 `Proposed`（v1.x 后续）
- **适用角色**：Orchestrator Agent、Human Operator
- **行为契约**：
  - 在 `sandbox="workspace-write"` 下支持 `worktree: true` 派生受管 Git Worktree；所有路径操作经 `authorizeManagedWorktree` 统一鉴权，交付/清理等操作经 `operation_token` 互斥锁定。
  - 非线性状态机：支持 `active → preserved → reviewing → applied → cleaned`，以及空改动保留/自动清理、续聊重新激活（`preserved/applied → active → preserved`）与交付后再次修改检测（退出未确认时持久化为 `preserved` 并附带派生标志 `cleanupRequired: true`）。
  - **代码基线透明化（`Implemented`, v1.9 P0）**：默认始终从干净 `HEAD` 创建 Worktree；提交阶段可返回预检查信息，Worker 创建 Worktree 成功后持久化实际 `baseCommit` 及主仓库脏态快照并发送事件（`job_status`、最终结果与 Monitor 均可读取）；文件清单设上限并返回总数与截断标识；Git 状态读取失败记为 `unknown`（绝不当作干净）；未来通过显式 opt-in 参数按需带入未提交改动（`Proposed`）。
- **验收标准**：受管 Worktree 不会因直接传 `cwd` 绕过操作互斥锁；主仓库存在未提交改动时主控可立即收到明确文件清单警告。

### FR-06：成果验证、策略分级审批与安全交付闭环
- **状态**：单/多 Worktree 连续集成交付、暂存区分歧保护、策略分级审批（含本机 CLI 快照绑定一次性令牌）及 Monitor v2 交付台跨请求 `review_id` 闭环均已 `Implemented`（`v1.9.0–v1.12.0`）
- **适用角色**：Orchestrator Agent、Human Operator
- **行为契约**：
  - **语义分离**：区分 `Execution`（执行退出）、`Verification`（测试/检查验证）、`Delivery`（合入目标仓库）、`Acceptance`（业务验收），不将进程退出码为 0 等同于任务验收通过。
  - **单份安全交付**：`worktree_inspect` 提供变更清单、未跟踪文本有限预览、二进制元数据识别与冲突预检；`worktree_apply` 默认 `dry_run=true`，要求目标仓库干净与 `workspace-write` 策略，支持 `patch` 与不可变 OID `merge`，失败执行尽力补偿（`merge --abort` / 反向补丁 / 清理新复制文件，不承诺跨 Git/FS/SQLite 强原子事务）；`worktree_cleanup` 默认拒绝清理含未交付变更的工作区。
  - **多份连续交付（`Implemented`, v1.9 P0，两者结合）**：在不放宽主仓库干净检查前提下，**优先支持 Commit-first 顺序合入**，同时为多份未提交改动提供**独立 Integration Worktree** 统一集成验证后再一次性交付主仓库；同一目标仓库的交付必须串行化并在实际写入前重新校验目标 HEAD、干净状态与源快照；集成到临时集成区不计为已交付主仓库，联合验证失败时保留源成果；不无条件承诺整批原子回滚。
  - **策略分级控制权（`Implemented`, v1.9–v1.12.1）**：默认允许主控 Agent 在**验证通过后允许合入**，而强删未交付变更、超预算继续执行等高危动作默认须人工显式确认；支持通过策略配置切换为“所有正式 `worktree_apply`（不含 `dry_run=true`）须人工批准”模式。可信人工授权仅来源于本机人类 CLI（`agent-bridge worktree approve`，绝不凭模型传 `approved: true` 认定）并在执行前重验源快照、目标 `HEAD` 与目标分支；Monitor v2 交付台通过跨请求 `review_id` 与统一 `snapshotFingerprint` 形成完整人工审阅闭环。
- **验收标准**：默认清理绝不静默丢失可识别未交付改动；多 Worktree 并行编码后有清晰无阻塞的集成闭环。

### FR-07：共享看板并发协作
- **状态**：`Implemented`（并发乐观锁、原子认领与按有效写入权限区分任务性质的 `append_report` / `allow_write_mark_done` 约定均已落地于 `v1.9.0`）
- **适用角色**：Orchestrator Agent、Human Operator
- **行为契约**：
  - 支持 `board_post` / `board_read` / `board_list` / `board_update` / `board_archive`。
  - 支持乐观锁（`expected_revision`，冲突返回 `REVISION_CONFLICT`）与原子认领/释放（`claim=true` / `release_claim`，已被占用返回 `BOARD_ALREADY_CLAIMED`）。
  - 支持作业绑定 `board_item_id` 及 `on_success` / `on_failure` 终态联动，防旧重试覆盖新状态，并保留历史报告。
  - **按任务性质区分默认约定**：提交与续聊默认 `append_report`；`v1.9` 依据**实际有效写入权限**（覆盖 `workspace-write`、`danger-full-access`、DSH `permission_mode` 与继承 Worktree 的续聊）明确区分写入类与只读类默认行为与显式 `mark_done` 覆盖规则。
- **验收标准**：多 Agent 并发认领与更新不产生丢写或旧状态覆盖；编码类子任务不会仅因进程退出 0 而误将业务看板标为已完成。

### FR-08：实时过程观测、紧凑摘要与关键处置台
- **状态**：事件流、紧凑结果摘要、诚实用量观测、Monitor v2 五大主视图（概览 / 协同板 / 成员 / 关系图回放 / 交付台与事务化打回/安全清理）均已 `Implemented`（`v1.9.0–v1.12.0`）；多维过滤与现场恢复聚合视图为 `Deferred`
- **适用角色**：Human Operator、Orchestrator Agent
- **行为契约**：
  - 流式 CLI Adapter 将思考、命令、工具调用、文件变更、用量脱敏写入 JSONL 事件流（`openai-compatible` 为 `streaming=false`，不承诺过程流）。
  - `job_events` 支持 `after_seq` 与 `byte_offset` 字节游标增量读取；兼容 MCP `notifications/progress`。
  - **紧凑结果摘要（`Implemented`, v1.9 P1）**：在状态/等待返回中提供低 Token 摘要（`executionStatus`、变更文件数、客观观察事实、验证状态、交付状态与 `nextAction`），验证与交付状态允许为 `unknown`，Agent 自述测试通过不得自动升级为 Bridge 已验证；保留现有 `job_result` 分页接口；**不默认二次调用 LLM 生成摘要**。
  - **Monitor 监看 + 关键处置台（`Implemented`, v1.9–v1.12.1）**：面向支持 MCP Apps 扩展（`io.modelcontextprotocol/ui`）的客户端暴露 `bridge_monitor`（零额外模型 Token 轮询展示时间线、完整产出、Worktree Diff、一键取消与续聊），无 UI 客户端自动隐藏；已补齐按 `group_id` 分组折叠、耗时/Token 汇总及绑定 `snapshotFingerprint` 与 `review_id` 校验的「应用变更 / 附批注打回 / 安全清理」交付处置台。
- **验收标准**：主控在无需读取完整长输出的前提下即可判断并行子任务的变更规模与下一步动作；人类在面板中能按任务组一眼看清进度与总耗时/Token。

### FR-09：预算护栏与诚实用量观测
- **状态**：单任务超时/并发/深度、四项执行预算硬护栏与诚实用量观测 `Implemented`（`v1.9.0`）；美元账单计费为 `Non-goal`
- **适用角色**：Human Operator、Orchestrator Agent
- **行为契约**：
  - **四项执行硬护栏（`Implemented`, v1.9 P0）**：
    1. `maxResumeAttempts`：按 `rootJobId` 统计实际新增续聊次数（初始任务与幂等重放不计）；
    2. `maxGroupJobs`：统计同组实际创建的全部 Job（含续聊、失败与取消记录）；
    3. `maxCumulativeExecutionSec`：累计已结束与在途并行任务的执行耗时；
    4. `maxGroupWallClockSec`：自任务组首任务启动起的墙钟时间上限及到期处置规则。
  - **准入、在途与防绕过**：幂等命中先于预算扣减；预算预留与任务创建在同一事务内原子完成；在无常驻中心调度器的单机架构下，通过截止时间/在途执行约束与 Worker 崩溃对账确保即使主控断连也能执行上限；覆盖直接 `session_id`、从历史祖先 Job 续聊与 Monitor 续聊等路径（不能仅靠 `parent.attempt + 1`）。
  - **诚实用量观测（`Implemented`, v1.9 P1）**：按续聊链与 `group_id` 聚合耗时、失败/恢复次数与 Token 用量，显式标明数据来源为 `reported` / `estimated` / `unknown`，部分缺失时区分已知小计与未知任务数，避免事件流与最终 usage 重复累计（并从采集层修正将缺失字段强转为 0 的行为）。
- **验收标准**：失控的自动 `job_resume` 循环或并行膨胀在达到硬护栏时必然受控终止。

### FR-10：插件扩展与工具面治理
- **状态**：插件注册与契约校验 `Implemented`；可选工具 Profile 为 `Deferred`
- **适用角色**：Adapter Developer、Orchestrator Agent
- **行为契约**：
  - 插件须通过 `validateAdapterContract`（规范 ID、`kind`、`probe`、`capabilities`、`tools[]`），禁止覆盖 `CORE_RESERVED_TOOL_NAMES`（37 个保留核心/UI 工具名）与 `FORBIDDEN_PLUGIN_TOOL_NAMES`（如 `app_worktree_approve`），支持 `agent-bridge adapters list/verify`。
  - 可选工具 Profile（`minimal` / `developer` / `orchestrator` / `full`）列为 `Deferred`，待观察 `v1.9` 实际选工具错误率与上下文开销后再决定是否引入。
- **验收标准**：非法插件被拒绝加载并记录诊断错误，不影响核心工具与正常 Adapter 启动。

### FR-11：产物与数据生命周期管理
- **状态**：SQLite 驱动安全 GC 与摘要校验 `Implemented`；精细隐私留存与单任务彻底擦除为 `Proposed`（v1.x）
- **适用角色**：Human Operator
- **行为契约**：
  - 区分四类独立状态：任务成功、结果已写入校验（SHA-256）、结果可分页读取、结果已过期（`RESULT_EXPIRED`）。
  - `agent-bridge gc`（支持 `--dry-run` / `--keep` / `--min-age-hours`）严格由 SQLite 驱动，永久跳过活动与未确认终止任务。
  - 明确落盘载体（SQLite、Payload、Result、Events JSONL、Logs、Worktree、外部 CLI 缓存）的脱敏与清理边界（详见 [THREAT_MODEL.md](./THREAT_MODEL.md)）。
- **验收标准**：GC 从不误删活动任务产物；读取已过期产物必返回 `RESULT_EXPIRED` 而非静默空内容。

---

## 5. 非功能需求（三分类）

### 5.1 必须满足的正确性不变量（硬契约，不做概率妥协）
1. 已确认终态的 Job 永不回退至活动态。
2. 未确认进程退出的任务（`cancel_failed`）不得提前释放并发配额、活跃会话唯一索引占位或受管 Worktree 活跃占用保护。
3. 默认 `worktree_cleanup` 不得静默丢弃可识别的未交付改动（注：`v1.8.0` 对“apply 前同一文件同时存在暂存区与工作区分歧”的独立交付证明尚属 `Partial` 缺口，列为高优修复项）。
4. 受管工作区恢复失败时不得静默回退到主仓库执行写入。
5. 配置文件损坏时必须 Fail-Closed 拒绝执行类工具，绝不静默放宽沙箱权限。
6. 受交集规则约束的安全策略字段（`maxSandbox`、`allowedRoots`、`maxDepth`、`maxConcurrentJobs` 及显式关闭的 `allowDangerous=false`）在文件与环境变量并存时取最严格约束，环境变量不可绕过文件显式收紧。

### 5.2 性能与容量基线目标（候选基准，待实测校准）
> 测试基线口径：本机 SSD、SQLite 历史作业 ≤ 5,000 条、并发活跃作业 4–8 路、热启动状态。

| 指标 | 目标 | 说明 |
|---|---|---|
| 本地状态查询（`job_status` / `worktree_list`） | P95 ≤ 200ms | 纯本地 SQLite + 轻量状态核验 |
| 异步提交确认（`job_submit`） | P95 ≤ 1s | 含事务写入、Payload 落盘与 Worker 拉起 |
| 运行事件到 Monitor 可见延迟 | P95 ≤ 2s | 受节流同步与前端轮询周期约束 |
| 等待超时额外偏差 | P95 ≤ 1s | `wait_sec` / `job_wait` 定时唤醒精度 |
| 单机建议并发容量 | 4–16 路并发 Job | 默认 `maxConcurrentJobs=8`，上限 `32` |
| 单机同步 RPC 并发保护 | 上限 16（`MAX_CONCURRENT_SYNC_CALLS`） | `v1.9` 引入 `job_wait` 需独立配额/防饿死 |

### 5.3 产品体验指标（用于指导 v1.9 / v2.0 演进）
- 首次选对工具比例与参数 Schema 校验失败率；
- 完成 J1–J4 黄金旅程所需 MCP 调用次数及主控纯轮询消耗的 Token；
- 超时任务具备可恢复 `sessionId` 的比例及恢复成功率；
- 并行写入任务执行成功后，最终无需手工敲 Git 补救即可顺利交付的比例；
- 长期滞留未清理 Worktree 数量。

---

## 6. 明确非目标（Non-Goals）

以下能力明确不在当前产品边界内：

1. **多机分布式集群调度 / 云端控制平面**：聚焦单机本地开发协作，不引入跨机网络共识与外部数据库。
2. **不受信任多租户隔离与操作系统级容器沙箱**：不防本机同权限用户或恶意第三方插件，Git Worktree 不替代容器/VM。
3. **通用 Workflow DSL / DAG 编排引擎 / 自主任务规划器**：规划与复杂条件编排属于上层主控 Agent 或宿主工作流层。
4. **跨供应商统一商业计费与实时账单结算**：外部订阅制 CLI 与异构 API 口径不统一，仅提供尽力用量观测与执行硬护栏。
5. **完整 Git 托管或代码评审平台**：仅提供本地隔离开发到目标仓库交付的最小闭环。
6. **对模型输出正确性或外部 CLI 服务可用性背书**：Bridge 负责执行与事实记录，不替代自动化测试与人类验收。
