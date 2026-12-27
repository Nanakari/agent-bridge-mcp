# Agent Bridge MCP 系统架构文档（Architecture）

- **对应基线**：`v1.13.0`（SQLite Schema v14，配置 Schema `1.13`）
- **配套文档**：[PRD.md](./PRD.md) · [THREAT_MODEL.md](./THREAT_MODEL.md) · [ROADMAP.md](./ROADMAP.md) · [REFERENCE.md](./REFERENCE.md)

---

## 1. 架构原则与总体拓扑

Agent Bridge MCP 采用 **分散决策、集中协调、单机共享事务状态** 的分层架构：

- **无常驻中心守护进程假设**：每个 MCP 客户端启动一个 stdio `server.mjs` 实例，多个客户端/子进程通过同一个本地 SQLite WAL 数据库协同，避免单点守护进程运维负担。
- **执行与通信解耦**：每个被委派任务运行在独立的 detached Worker（`lib/job_worker.mjs`）中，确保 MCP 连接抖动、客户端超时或重载不会误杀正在工作的子 Agent。
- **状态机驱动与事务防竞态**：关键状态转移均在 SQLite `BEGIN IMMEDIATE` 事务内配合乐观锁 `revision`、单调 Fencing `generation` 与部分唯一索引完成。

### 1.1 系统职责边界图

```mermaid
flowchart TD
    User["Human Operator / Orchestrator Agent"]
    Client["MCP Client / Host (Antigravity / Codex / DSH / Claude)"]

    subgraph Server["Agent Bridge MCP Server (server.mjs)"]
        Reg["Adapter Registry & Tool Catalog (core/registry.mjs)"]
        Pol["Config & Execution Policy (core/config.mjs, core/execution.mjs)"]
        App["MCP App UI Resource (ui://agent-bridge/monitor.html)"]
        Err["Structured Error Layer (lib/errors.mjs)"]
    end

    subgraph Coord["Coordination & Delivery Layer"]
        Jobs["Job Manager & Wait-then-Promote (lib/jobs.mjs)"]
        WT["Worktree Delivery Manager (lib/worktrees.mjs)"]
        Board["Shared Board (lib/board.mjs)"]
        Proc["PID Liveness & Tree Kill (lib/proc.mjs)"]
    end

    subgraph Store["Local Persistent State"]
        DB["SQLite WAL Schema v14 (lib/db.mjs)"]
        Art["Artifacts: payloads / results / events.jsonl / logs"]
    end

    subgraph Exec["Detached Execution Plane"]
        Worker["Detached Job Worker (lib/job_worker.mjs)"]
        Adapters["Adapters (codex / dsh / antigravity / claude-code / llm / plugins)"]
        GitWT["Managed Git Worktrees"]
    end

    User --> Client
    Client <-->|"JSON-RPC 2.0 over stdio"| Server
    Reg --> Jobs
    Pol --> Jobs
    Pol --> WT
    App -->|"app_* visibility=app"| Jobs
    Jobs --> DB
    Jobs --> Art
    Jobs --> Board
    Jobs --> WT
    Jobs --> Proc
    Jobs -->|"spawn detached"| Worker
    Worker --> DB
    Worker --> Art
    Worker --> Adapters
    Adapters --> GitWT
    WT --> DB
    WT --> GitWT
```

### 1.2 模块状态所有权与崩溃恢复责任

| 模块 / 存储 | 状态所有权 | 允许写入者 | 崩溃后恢复责任 |
|---|---|---|---|
| `job_groups` 表 | 组标识、创建者、创建时间、首启动毫秒时间戳与持久化预算 | `lib/job_budget.mjs` 在提交及认领事务内维护，同库调用者共享 | 组内限额与首启动时间单调持久化，对账仅补结算作业时长 |
| `worktree_approvals` 表 | 本机人工 CLI 签发的一次性合入审批令牌哈希、源快照摘要、目标 HEAD、`target_ref` / `target_detached` 与消费状态 | `lib/worktrees.mjs`（CLI `agent-bridge worktree approve` 签发，`worktree_apply` 校验/消费） | 过期、缺少目标分支绑定或检测到源/目标漂移即标记 `consumed_at` 永久作废，不可复活 |
| `jobs` 表 | 作业全生命周期、谱系、心跳、Outbox 终态事件 | `server.mjs`（提交/取消/对账）、`job_worker.mjs`（运行/心跳/终态） | 下一次 `server.mjs` 启动或读取时经 `reconcileAllStaleActiveJobs` 核验 PID 身份并收敛；所有进入终态的路径均经 `transitionJobStatus` 同事务触发 `reconcileWorktreeAfterTerminalTx` |
| `session_locks` / `session_generations` | 外部会话跨进程排他租约与单调世代号 | `withCrossProcessSessionLock`（Worker 内） | 租约到期（35s）或持有者失活后由新世代抢占，旧持有者因 `leaseLost` 不可逆中止 |
| `worktrees` 表 | 受管工作区元信息、`current_job_id`、交付快照摘要与互斥操作令牌 | `core/execution.mjs`、`lib/worktrees.mjs`、`lib/jobs.mjs`、`lib/job_worker.mjs` | 过期或孤儿操作锁经活跃作业核验后原子清理并回收；终态收敛统一在 `transitionJobStatus` 事务内完成；异常目录标记 `cleanup_required` |
| `board_items` / `board_events` / `app_idempotency` 表 | 协作事项、乐观锁版本、原子认领者、持久化单调 `#seq` 协同事件流与按 `(caller, scope, request_key)` 隔离且带 24h TTL 的 App 发帖幂等记录 | `lib/board.mjs`、`lib/jobs.mjs`、`lib/job_worker.mjs`、`lib/monitor/commands.mjs` | 事务提交原子性保证，v12 及以前旧事项自动回填 `historical=1` 基线快照；归档递增 `revision`；`app_idempotency` 写入时自动批量 GC 过期行；终态联动以 `linked_job_id` 与 supersede 检查防旧写覆盖 |
| `lib/monitor/*` 查询投影与审阅层 | 轻量零 Git 概览投影（批量预算汇总）、分页组目录、协同板一致读快照、关系图回放合成、短期跨请求 `review_id` + `snapshotFingerprint` 审阅快照与受控写命令 | `server.mjs`（仅在客户端声明 MCP Apps UI 能力或 `AGENT_BRIDGE_ENABLE_UI=1` 时暴露 `app_*`） | 签发 Cleanup Review 的 Inspect 持有 Worktree 操作锁 + 仓库锁（活跃任务降级为只读 `observe_only`，不签发 Review）；任一前置快照异常或漂移即在锁内永久撤销 `review_id`，绝不替代 `require_human` CLI 人工审批 |
| `jobs/<id>.events.jsonl` & `result` 文件 | 流式事件日志（4 MiB 上限）与完整产出文本（SHA-256 校验） | Worker 追加事件与落盘结果；Outbox 补写终态事件 | 部分写入尾行自动换行修复；终态事件由 `terminal_event_claim_token` 幂等补写（注：认领后写文件前崩溃的 stale claim 回收为已知待补缺口） |

---

## 2. 领域实体关系模型

```mermaid
erDiagram
    JOB_GROUP |o--o{ JOB : "group_id"
    JOB ||--o{ JOB : "resume_of / parent_job_id / root_job_id"
    JOB }o--o| SESSION : "serializes via session_key"
    JOB }o--o| WORKTREE : "owns or inherits worktree_id"
    JOB ||--o| ARTIFACT : "commits result_file & events_file"
    BOARD_ITEM ||--o| JOB : "current linked_job_id"
    WORKTREE ||--o| DELIVERY_SNAPSHOT : "applied_* digest proof"
```

### 2.1 五个核心标识的清晰边界

| 标识 | 当前状态 | 精确语义 | 允许在 Job 结束后继续存在？ |
|---|---|---|---|
| `jobId` | `Implemented` | 单次执行的唯一记录 | 是（直至历史清理） |
| `sessionId` / `sessionKey` | `Implemented` | 外部 Agent 会话标识（`adapter:sessionId`），用于续聊与并发互斥 | 是（跨多次 `job_resume` 复用） |
| `rootJobId` | `Implemented` | 单条续聊链的根作业 ID（`attempt = 1, 2, ...`） | 是 |
| `groupId` | `Implemented` | 同一批并行委派（Fan-out）的任务组标识，用于批量等待/取消/预算汇总 | 是 |
| `boardItemId` | `Implemented` | 人类与多 Agent 共同跟踪的业务协作事项 | 是（独立于单次执行） |

> **设计红线**：绝不将 `Board Item`、`Session`、`Job Group` 强行合并为单一实体——一个业务事项可能经历多组并行任务，一条续聊链只对应一个外部会话。

### 2.2 组准入与执行结算

Schema v10 在迁移事务中增加 `jobs.group_id`、`resume_limit`、`reserved_ms`、`deadline_ms`，建立组与会话历史索引，并从可用元数据补齐旧终态会话键。v9 任务保持未归组，原幂等指纹与结果文件不变。

1. `submitJob` 在同一个 `BEGIN IMMEDIATE` 中先查幂等，再按原 Job 或 Adapter 会话键确定父任务。同一 `session_key` 的多个历史根共享续聊次数和最严 `resume_limit`，以根集合统计所有分支的续聊行，历史初始根不计，也不改写旧 ID 或指纹。按组统计全部已创建行。外部异步插件必须声明 `capabilities.budgetEnforced: true` 才可归组或显式设置预算。预算检查、限额收紧、预留和插入一起提交或回滚。
2. 活动态按预留与已运行时长的较大值占用累计预算。认领事务首次写入 `first_started_ms`，把组墙钟终点与启动时间加预留时长取较早值写入 `deadline_ms`。Worker 使用独立定时器和 Adapter 截止时间，每 200 ms 检查组内后续收紧，断连不影响执行。`BUDGET_TIMEOUT` 随 Abort Signal 穿过会话锁，CLI 在工作区收尾前区分超时和手动取消，HTTP 映射为 `DEADLINE_EXCEEDED`。
3. 终态事务按启动至结束的毫秒数结算并释放预留。未启动任务结算为零，`cancel_failed` 保留占位。延迟发现进程已退出时，`interrupted` 以及从 `cancelling` / `cancel_failed` 收敛的 `cancelled` 均以 `min(finished_at, max(deadline_ms, last_heartbeat_at))` 封顶，实时取消按实际时间结算。若已确认 Worker 消失且过期子进程仍在运行，对账通过 `safeKillVerifiedProcessTree` 再次实时核验身份。成功终止后按实际时间结算为 `timed_out`，未确认则保持 `cancel_failed`。无常驻调度器，孤儿处置依赖下次对账。
4. `job_wait` 与组取消读取一次有序成员列表。等待以 200 ms 为间隔轮询未结束任务。心跳超过 45 秒、已过执行截止时间或 Worker PID 已消失时，按 Job 共享后台身份核验，前次核验结束 2 秒后才可再次触发。普通请求最多占 12 个槽位，`bridge_monitor` 等控制查询与普通请求合计最多 16 个。
5. Windows 的 `taskkill /T` 与启动器退出分别确认。判定前等待杀树结果。杀树失败后，Worker 可通过自有句柄停止直接子进程，仍持久化 `meta.treeUnconfirmed` 并保留占位。后续 PID 消失或复用不能证明后代退出。

---

## 3. 三套独立生命周期状态机

系统刻意避免用单一 `status` 表达全部状态，而是维护 **Job、Worktree、Artifact** 三套正交状态机。

### 3.1 Job 生命周期

```mermaid
stateDiagram-v2
    [*] --> queued : "job_submit / Wait-then-Promote"
    queued --> running : "Worker claimed & started"
    queued --> failed : "Spawn failure"
    queued --> interrupted : "Stale queued worker died (reconcile)"
    queued --> cancelling : "job_cancel before start"
    running --> succeeded : "Exit 0 & stream valid"
    running --> failed : "Non-zero / stream error / leaseLost"
    running --> timed_out : "Exceeds timeout_sec"
    running --> interrupted : "Worker died unexpectedly (reconcile)"
    running --> cancelling : "job_cancel issued"
    running --> cancel_failed : "Worker timeout/abort exit unconfirmed"
    cancelling --> cancelled : "Child exit confirmed"
    cancelling --> cancel_failed : "Termination unconfirmed (holds quota)"
    cancel_failed --> cancelling : "Subsequent job_cancel retry"
    cancel_failed --> cancelled : "Reconciled exit without unresolved tree"
    cancel_failed --> timed_out : "Expired orphan tree stopped"
    cancelling --> timed_out : "Expired orphan tree stopped"
    succeeded --> [*]
    failed --> [*]
    timed_out --> [*]
    interrupted --> [*]
    cancelled --> [*]
```

- **不可逆终态（I1）**：`succeeded`、`failed`、`timed_out`、`interrupted`、`cancelled` 一旦提交永不回退。
- **活动占位态**：`queued`、`running`、`cancelling`、`cancel_failed` 均计入并发配额、活跃会话唯一索引与 Worktree 活跃占用保护。

### 3.2 Worktree 生命周期（非线性：持久化态 vs 派生标志）

```mermaid
stateDiagram-v2
    [*] --> active : "createManagedWorktree"
    active --> cleaned : "Auto-clean (empty & non-resumable)"
    active --> preserved : "Has changes / resumable / unconfirmed exit (cleanupRequired=true)"
    preserved --> reviewing : "worktree_inspect (optional)"
    preserved --> applied : "worktree_apply (direct)"
    preserved --> active : "job_resume / cwd re-entry"
    reviewing --> applied : "worktree_apply (dry_run=false)"
    reviewing --> preserved : "Keep editing / reject"
    reviewing --> active : "job_resume with feedback"
    applied --> cleaned : "worktree_cleanup (verified proof)"
    applied --> active : "Further edits via resume"
    preserved --> cleaned : "worktree_cleanup (force=true or clean)"
    cleaned --> [*]
```

- **持久化状态与派生属性区分**：表中持久化状态为 `active / preserved / reviewing / applied / cleanup_required / cleaned`；退出未确认时持久化记录为 `preserved` 并在返回中附带派生标志 `cleanupRequired: true`；`reviewing` 不是 `worktree_apply` 的强制前置状态。

#### 基线采集与派生

提交带 `worktree: true` 的任务时，`submitJob` 先按调用者、工具和幂等键查询。指纹相符时返回历史记录及原预检结果，即使原目录已移动也不重新读取 Git。未命中时校验工作目录和仓库根目录，读取 `HEAD` 和 NUL 分隔的 Git 状态。预检查随 `params_summary_json` 保存，不参与幂等指纹。任务入库事务内再次检查幂等键，防止并发重复提交。Worker 创建时重新采集，以得到的不可变提交 ID 执行 `git worktree add`。主仓库的暂存、未暂存及未跟踪内容均留在原处。状态读取失败或超限时标为 `unknown`，无法解析 HEAD 时停止创建。

注册 Worktree 与写入任务元数据在同一 SQLite 事务内完成。注册成功后，Worker 通过已有事件记录器写入 `worktree_baseline` 并立即刷新进度。最终结果和 Monitor 的任务视图沿用创建时的记录，不根据当前目录状态反推历史基线。

#### 串行交付与清理证明

Schema v11 只给 v10 的 `worktrees` 增加 `kind`、`baseline_json` 和 `sources_json`，并新建 `repo_delivery_locks`。旧工作区默认为 `task`，两列 JSON 默认为 NULL。旧任务、原交付摘要和幂等指纹保持不变。

1. 每个工作区以 `operation_token` 排斥并发使用、清理与续聊。目标仓库按真实路径规范化后的 `repo_root_key` 加锁，仓库锁保存 PID、`owner_identity` 和 `started_at`。进程已退出时可回收。锁满 5 分钟且 PID 仍存活时，通过 `lib/proc.mjs` 实时核验启动身份。仅身份不匹配或确认退出时回收，仍存活及身份未知时继续返回 `WORKTREE_OPERATION_BUSY`。进程查询在写事务外运行，`BEGIN IMMEDIATE` 内复核原令牌再换锁。两种锁均按令牌释放，最多尝试三次，耗尽后向标准错误记录 `WORKTREE_LOCK_RELEASE_FAILED`。
2. 写入前重新核验目标 HEAD、干净状态和源快照。源快照覆盖 HEAD、二进制补丁与索引组合摘要及未跟踪文件清单摘要。索引和工作区同时变更会阻断交付。对暂存删除路径及重命名前的路径另做 `lstat` 核查，防止遗漏被忽略的同名实体。此检查不遍历其他 ignored 文件。补丁模式只交付净内容，不能证明每个中间提交已合并。源有新提交或未提交的跟踪文件改动但净补丁为空时拒绝补丁交付。完全空的源跳过，不签发证明。
3. Commit-first 合入固定提交 ID，并核对预期合并树、提交祖先关系和目标干净状态。多源预演使用临时 detached Worktree，源锁不改变 `revision` 或 `updated_at`。退出时核对临时目录和 Git 注册记录，无法确认清理时返回 `WORKTREE_CLEANUP_FAILED`、`previewPath` 和恢复建议。预演仍会在共享 Git 对象库中生成可由 Git 回收的对象。
4. 正式集成区登记为 `kind = 'integration'`。补丁与未跟踪文件进入索引后，用 `git write-tree` 固定预期树，再提交并核对 `HEAD^{tree}`。每个成功步骤必须产生可验证的提交。全部通过才写入有序的 `sources_json`，记录源路径、策略、快照摘要、集成提交和树 OID。中途失败保留 `cleanup_required` 供诊断，缺少完整清单或树证明时禁止最终交付。联合验证由调用方执行。最终交付要求集成区干净、HEAD 与清单末次提交一致，目标漂移时重新预检。交付成功后逐个锁定并复核源，只为仍匹配的源签发证明，无法核验时在 `sourceProofs` 中说明原因。
5. 默认清理重新检查分歧与交付摘要，要求 HEAD 仍附着于登记分支，登记分支的实际 OID 必须等于 `applied_source_head`。未交付且完全空的工作区仅接受原始基线 OID。移除目录后通过 `git update-ref --no-deref -d <ref> <expectedOid>` 条件删除分支，期间发生移动则保留分支并标记 `cleanup_required`。显式强制清理仍会丢弃未交付内容。
6. 仓库锁仅协调共用此 SQLite 库的 Bridge 操作。外部 Git 或文件系统写入仍可能并发发生。失败时尽力中止合并、撤销本次补丁和移除本次新建文件，不承诺 Git、文件系统与 SQLite 之间的整批原子回滚。

### 3.3 Artifact 生命周期（持久化 `result_state` vs 读取派生结果）

```mermaid
stateDiagram-v2
    [*] --> none : "Job created"
    none --> committed : "Result written + SHA-256 digest saved"
    committed --> expiring : "agent-bridge gc begins expiring"
    expiring --> expired : "Files removed & expiry recorded"
    expired --> [*] : "Returns RESULT_EXPIRED"
```

- **持久化状态与读取派生结果区分**：SQLite 持久化状态为 `none / committed / expiring / expired`；调用 `job_result` 时按文件存在性与 SHA-256 摘要派生出可读取、历史未校验（`legacyUnverified`）、文件缺失或摘要不匹配等读取结果。

---

## 4. 核心运行时机制与 12 条不变量（I1–I12）

> 以下编号严格对齐 `v1.8.0` 源码与 [test_offline.mjs](../test_offline.mjs) 测试套件；路径与符号链接防逃逸安全门禁独立对应 Suite 15 `G02–G04`。

| 编号 | 不变量描述 | 核心实现落点与现状边界 |
|---|---|---|
| **I1** | 终态不可回退至活动态 | `lib/jobs.mjs` / `lib/job_worker.mjs` 事务内终态守卫 |
| **I2** | 终态任务无遗留 `pending` 看板通知 | `lib/jobs.mjs`、`lib/board.mjs` 事务内 `updateBoardItemForJobTx` |
| **I3** | `cancel_failed` 持续占活跃并发配额 | `lib/jobs.mjs` 活跃态集合含 `cancel_failed` |
| **I4** | `cancel_failed` 持续占幂等唯一索引保护 | `lib/db.mjs` 幂等部分唯一索引覆盖 `cancel_failed` |
| **I5** | Session Fencing `generation` 单调递增 | `session_generations` 表与 `withCrossProcessSessionLock` |
| **I6** | Result 落盘写入 SHA-256 摘要并校验 | `lib/job_worker.mjs`、`lib/jobs.mjs` `result_digest` |
| **I7** | Worktree 正向干净与交付证明 | `lib/worktrees.mjs` `computeWorktreeDeliverySnapshot`、`deliveryStrategy` 与默认清理共同拒绝索引分歧，Suite 17 覆盖最终交付前后的证明边界 |
| **I8** | 跨进程取消强制实时核验 PID 身份（含历史 `\|unknown` -> `UNKNOWN` 与未确认退出占位） | `lib/proc.mjs` `safeKillVerifiedProcessTree`（注：Worker 内部超时/中止对自身子进程使用 `killProcessTreeRaw`） |
| **I9** | SQLite 驱动安全 GC，永不触碰活动任务 | `lib/jobs.mjs` `gcOldJobArtifacts` |
| **I10** | 超时可恢复空 Worktree 保留与隔离续聊保护 | `core/execution.mjs`、`lib/jobs.mjs`、`lib/worktrees.mjs` |
| **I11** | 数据库部分唯一索引 `idx_jobs_active_session` + 不可逆 `leaseLost` Fencing + 运行中拒绝切换 Session ID | `lib/db.mjs`、`core/execution.mjs`、`lib/job_worker.mjs` |
| **I12** | 事务持久化终态事件 + `terminal_event_claim_token` 幂等补写 | `lib/jobs.mjs` `materializeTerminalEventIfNeeded`（注：认领后写文件前崩溃的 stale claim 回收为已知待补缺口） |

> **安全门禁补充（G02–G04）**：受管路径鉴权经 `authorizeManagedWorktree` 统一收口，未跟踪文件复制采用 `lstatSync` + `realpathSync.native` + `COPYFILE_EXCL` 防符号链接/Junction 逃逸；Worker 每 `15s` 刷新 `jobs.last_heartbeat_at`；事件流支持基于 `0x0A` 换行边界的 `byte_offset` 增量游标。

---

## 5. 关键失败场景与恢复责任表

| 失败场景 | 系统责任（Bridge 必须保证） | 主控 Agent / 人类责任 |
|---|---|---|
| MCP 客户端断连或发送 `notifications/cancelled` | 仅中止前台等待，后台 Worker 继续运行并正常落盘结果与终态事件 | 通过 `job_status` / `job_list` / Monitor 重新接管 |
| 作业达到 `timeout_sec` | 终止子进程、保留已捕获的 `sessionId` 与可恢复受管 Worktree、标记 `timed_out` | 决定调用 `job_resume` 续聊、改用其他执行器或放弃 |
| 取消时无法确认子进程退出 | 标记 `cancel_failed`，通过活跃任务表与部分唯一索引持续占配额、阻止同会话重入与 Worktree 清理；`job_cancel` 返回 `status: "cancel_failed"`（**不会**自动置 MCP `isError: true`） | 调用者须检查返回 `status`，重试 `job_cancel` 或在系统层面手工核查进程 |
| 同一 `sessionId` 并发调用 | 拒绝后到请求并返回 `SESSION_ALREADY_ACTIVE`（带 `activeJobId` 与 `nextAction`） | 等待活动任务完成后再续聊 |
| Worktree `apply` 冲突或中途复制失败 | 保持源 Worktree 完整、执行尽力补偿恢复（`merge --abort` / 反向补丁 / 清理已创建文件）、返回 `WORKTREE_APPLY_CONFLICT` | 调用 `worktree_inspect` 检查差异后手工解决或让 Agent 续聊调整 |
| 目标仓库存在未提交改动时调用 `apply` | 拒绝写入并返回 `WORKTREE_DIRTY_TARGET`，防止污染未提交工作 | 先提交或执行 `git stash -u`（仅 `git add` 仍不通过干净检查）。两条集成路径均要求目标干净 |
| 结果已被 GC 清理 | 明确返回 `RESULT_EXPIRED` 与过期时间，不返回虚假空结果 | 决定重新执行或查阅日志/Worktree 产物 |
| 配置文件语法或 Schema 损坏 | 启动与调用立即 Fail-Closed 拒绝执行型工具，返回 `CONFIG_CORRUPT` 并保持 `bridge_status` / `doctor` 可用 | 修复 `bridge.config.json` 后重试 |
| 预算耗尽 | 拒绝新的受限提交或续聊，返回预算超限错误码与汇总统计 | 人类调整预算上限或结束任务 |
| 审批或预检后代码发生漂移（`v1.9–v1.12`） | 在交付锁内立即永久作废原 `approval_token`（`APPROVAL_STALE`）与 `review_id`（`REVIEW_STALE` / `REVIEW_INVALID`）并拒绝应用，防止回滚文件复活旧快照 | 重新审阅最新 Diff、重新预检并在需要时签发新令牌 |

---

## 6. 稳定契约 vs 内部演进边界

为避免架构文档过度僵化，明确区分**对外稳定承诺**与**内部可自由演进实现**：

| 应当稳定承诺（外部契约） | 应当保留演进空间（内部实现） |
|---|---|
| Job 终态不可逆语义与活跃态占位规则 | SQLite 具体表结构与 Schema 版本号（当前 v14） |
| 同一会话并发互斥语义 | Fencing 租约轮询间隔与内部表设计 |
| 主控断连不杀后台 Worker | Detached Worker 启动方式与心跳周期（当前 15s） |
| `request_key` 幂等作用域（活动 + 成功） | 内部索引与指纹哈希算法 |
| Worktree 未交付变更保护与补偿可恢复性 | 补丁临时文件与快照计算细节 |
| `cancelled` 与 `cancel_failed` 的语义区分 | 跨平台 PID 身份探测具体算法 |
| 业务错误码、`retryable` 与 `nextAction` 契约 | 内部异常类层次 |
| 结果过期（`RESULT_EXPIRED`）与分页读取契约 | GC 批处理扫描算法 |
| Adapter 能力声明与 `supported/available/permitted/verified` 分级 | 各外部 CLI 命令行参数映射 |
| 审批绑定成果范围与权限边界（`Proposed`） | Monitor UI 视觉与按钮布局 |

---

## 7. 四维兼容性策略

不使用单一版本号笼统代表全部兼容性，拆分为四个独立维度：

1. **MCP 工具输入输出 Schema**：`v1.x` 保持现有工具名、必填参数、既有终态值与稳定业务错误码向后兼容；破坏性收敛留至 `v2.0` 并提供弃用周期。
2. **Adapter 插件契约**：新增能力字段默认向后兼容（缺失视作 `false`/未声明）；变更 `validateAdapterContract` 必填项属于主版本变更。
3. **SQLite 存储 Schema**：支持同主版本内单向自动前向迁移（`currentVersion < CURRENT_SCHEMA_VERSION`）；若遇到高于当前代码版本的数据库（`currentVersion > CURRENT_SCHEMA_VERSION`），会抛出 `SCHEMA_VERSION_UNSUPPORTED` 拒绝继续打开（注：当前版本判断位于部分 `CREATE TABLE IF NOT EXISTS` / `PRAGMA` 初始化语句之后，不承诺旧版二进制绝对零写入）。
4. **跨版本运行中 Worker 共存与产物格式**：升级 Server 后，历史已落盘的 `result` 与 `events.jsonl` 保持可读；升级前已拉起的旧版运行中 Worker 能够安全写回终态或经新版 `reconcile` 收敛作为**兼容目标**（重大升级前建议通过 `job_list(status="running")` 确认无活跃任务）。
