# Agent Bridge MCP 演进路线图（Roadmap: v1.8 → v1.9 → v2.0）

- **当前基线**：`v1.8.0`（`35cf1f8`）已完成可靠执行运行时、单会话续聊、单 Worktree 交付闭环、看板并发协作与 15 套离线测试门禁。
- **下一阶段核心目标**：停止以“新增工具数量”衡量进步，聚焦**缩短「并行任务全部结束」到「成果安全交付」的距离**，让主控 Agent 在不背熟二十多个底层工具的前提下，可靠完成并行委派、等待、恢复、集成与交付。

---

## 1. v1.8.0 已达成基线（Implemented）

- 统一 detached Worker 执行与 Wait-then-Promote（默认 `110s` 无缝升后台，断连不杀进程）。
- 全链路会话捕获与 `job_resume` 自主续聊（含单条续聊谱系 `rootJobId / parentJobId / resumeOf / attempt`）。
- 单 Worktree 隔离与交付闭环（`worktree_list / inspect / apply / cleanup`，含二进制与暂存区哈希记录、尽力补偿恢复、防符号链接逃逸；注：apply 前同一文件同时存在暂存区与工作区分歧时的完整交付证明属已知 `Partial` 缺口，纳入 `v1.9` 优先补齐）。
- Shared Board 乐观锁、原子认领（`claim` / `release_claim`）与作业终态自动联动。
- 统一结构化业务错误契约（`lib/errors.mjs`）、15s Worker 心跳、`byte_offset` JSONL 游标、Antigravity 原生 `bridge_monitor` MCP App。
- SQLite Schema v9 与 I1–I12 不变量 + G01–G20 故障注入测试。

---

## 2. v1.9：`Reliable Parallel Collaboration`（已确认定稿范围）

> **最小高价值发布切分**：`v1.9.0` 优先交付下方 **5 项 P0**（打通“并行提交 → 归组等待 → 硬预算防跑飞 → 基线透明 → 多成果集成交付”核心闭环）；`v1.9.x` 交付 **4 项 P1** 体验与观测增强。

### 2.1 P0 核心需求（必须优先落地）

#### P0-1：多任务汇聚等待原语 `job_wait`（`Proposed`）
- **解决痛点**：目前 Fan-out 提交多个并行任务后，主控 Agent 只能反复轮询 `job_status` / `job_list`，白白消耗推理轮次和 Token。等待属于运行时职责，如何利用结果属于编排层职责。
- **确定最小接口**（`job_ids` 与 `group_id` **必须且只能二选一**）：
  ```json
  // 方式 A：按显式 Job ID 列表等待
  { "job_ids": ["job_a", "job_b", "job_c"], "mode": "all", "wait_sec": 90 }

  // 方式 B：按任务组等待（以调用开始时的成员快照为准）
  { "group_id": "grp-20261226-...", "mode": "any", "wait_sec": 90 }
  ```
- **返回结构（仅摘要，不拼接大正文）**：
  ```json
  {
    "ok": true,
    "conditionMet": false,
    "waitExpired": true,
    "finished": [
      { "jobId": "job_a", "status": "succeeded" },
      { "jobId": "job_b", "status": "failed" }
    ],
    "pending": [
      { "jobId": "job_c", "status": "running" }
    ],
    "missing": []
  }
  ```
- **写死语义**：
  1. **入参与集合校验**：`job_ids` 与 `group_id` 互斥二选一；空数组或空组明确报错（避免 `all` 对空集合误判成功）；重复 ID 去重并保持首次出现顺序。
  2. **缺失与格式区分**：非法格式作为参数报错；格式合法但不存在的 ID 明确返回在 `missing` 中，不得让 `all` 误判满足或无限等待。
  3. **按组快照与重复 `any` 等待**：按 `group_id` 等待以调用开始时的成员快照为准，后续新加入的 Job 不改变本次等待集合；若已有终态成员导致重复 `any` 立即返回，主控可改用上次返回的 `pending` 集合继续等待。
  4. **终态判定**：复用全部 5 种终态（`succeeded`、`failed`、`timed_out`、`interrupted`、`cancelled`）；`any` 任意一员进入终态即返回，`all` 全部进入终态即返回（不要求全部成功）；`cancel_failed` 视为活动态计入 `pending`。
  5. **无副作用退出**：等待超时（`waitExpired: true`）绝不取消任何后台 Job，返回最新快照；MCP 客户端取消请求仅释放等待资源。
  6. **总准入层槽位保护**：当前 `server.mjs` 在 `tools/call` 总入口即限制每进程 `MAX_CONCURRENT_SYNC_CALLS = 16`；必须在总准入层为控制类请求（`job_cancel` / `job_status` / `bridge_status` 等）预留独立容量并明确 `job_wait` 过载行为，不能只在工具函数内部限流。
- **克制不做**：DAG 调度器、条件表达式语言、自动重试编排、`first_success` 自动杀其他任务。

#### P0-2：轻量级 `Job Group`（`group_id`）（`Proposed`）
- **解决痛点**：现有 `rootJobId` 只表达单条续聊链，无法把一次 Fan-out 并发出来的多个独立子 Job 归为同一任务组。
- **冻结语义（后端基础归 P0，Monitor UI 折叠归 P1-2）**：
  1. **组身份与作用域**：支持显式传入或由调用端显式申请生成 `group_id`（默认不按时间或仓库自动猜测归组），明确单机唯一性及是否允许跨调用者归入同一组。
  2. **续聊强制继承**：`job_resume` 自动继承原 `group_id`，默认禁止随意换组。
  3. **幂等指纹**：显式 `group_id` 纳入现有请求指纹；同 `idempotency_key` / `request_key` 指向不同组时返回 `IDEMPOTENCY_CONFLICT`；自动生成的组 ID 在幂等重放时必须复用。
  4. **按组查询与批量取消**：支持按精确 `group_id` 查询（不提前引入已 `Deferred` 的多维过滤器）、配合 `job_wait` 等待、汇总预算与批量取消（批量取消基于调用时成员快照，逐任务返回取消状态与部分失败详情，不阻止明确报告并发新提交）。
  5. **设计红线**：只做关联与汇聚，不做 DAG 调度；不与 `boardItemId`、`sessionId`、`rootJobId` 强行合并。

#### P0-3：防跑飞执行硬护栏（`Proposed`）
- **解决痛点**：`job_resume` 具备超时阶梯放宽机制，并行任务叠加自动续聊容易演变为失控的长耗时与 Token 消耗。
- **四项硬护栏计量规则（默认值待本地真实数据校准，但计量与执行语义先行冻结）**：

| 护栏 | 冻结计量与执行规则 |
|---|---|
| `maxResumeAttempts` | 按 `rootJobId` 统计整条谱系实际新增续聊次数（初始任务不计、幂等重放不计；不能仅凭 `parent.attempt + 1` 计数以防从祖先节点分叉绕过） |
| `maxGroupJobs` | 统计同组实际创建的全部 Job（含续聊、失败与取消记录） |
| `maxCumulativeExecutionSec` | 累计组内已结束与仍在执行的并行任务耗时（严格区别于墙钟时间：4 路各跑 10 分钟 = 累计 40 分钟） |
| `maxGroupWallClockSec` | 明确自组内首任务启动起算（含中间空闲间隔）的墙钟上限，及到期后对在途任务的终止/拒绝续跑处置 |

- **原子准入、在途约束与防绕过**：
  - **幂等优先 + 原子预留**：幂等命中检查必须先于预算扣减；预算预留与任务创建位于同一 SQLite `BEGIN IMMEDIATE` 事务内。
  - **无常驻调度器下的在途约束**：由于单机架构无中心守护进程，必须在提交/启动时写入有效预算截止时间、由 Worker 在途执行限额并在 Worker 崩溃后经对账结算，保证即使主控已断连也能执行硬限制。
  - **防绕过一致生效**：直接传 `session_id` 续聊、从历史祖先 Job 重复 resume、Monitor 界面续聊均走同一套预算校验与计数。
  - **克制不做**：美元价格表与跨供应商账单核算。

#### P0-4：多 Worktree 连续集成交付方案与暂存区保护补齐（`Proposed`，两者结合）
- **解决痛点**：两个并行 Worktree 产出未提交修改时，第一份 `patch` 会使目标仓库变脏从而阻断第二份；同时补齐 `v1.8.0` 中“apply 前同一文件同时存在暂存区与工作区分歧”的交付证明缺口。
- **铁律**：**绝不为了支持批量交付而放宽主仓库干净检查。**
- **两条确定路径（两者结合）**：
  1. **路径 A（优先推荐，Commit-first 顺序合入）**：每个写任务在各自受管 Worktree 内形成独立 Commit，主控依次 `Inspect → Preflight → Merge → Verify → Next` 顺序合入主仓库；第 N 份失败时清晰报告前 N−1 份已产生提交及恢复建议。
  2. **路径 B（多份未提交改动，独立 Integration Worktree）**：从主仓库派生临时集成工作区，依次将多份源 Worktree 改动应用到集成区（每份应用后在集成区内形成独立临时 Commit 或按明确一致性批量规则接纳下一份）并运行联合测试，全部验证通过后再一次性交付回主仓库。
- **必须冻结的事务与证明边界**：
  - **目标仓库级串行化**：针对同一目标仓库的交付须跨源 Worktree 串行锁定，并在实际写入前重新验证目标 HEAD、干净状态与源快照。
  - **交付与清理证明**：集成到临时集成区**不计为**已交付主仓库；联合验证失败时保留所有源 Worktree 成果；仅在最终成功交付回主仓库后才为各源 Worktree 写入可清理证明；单份及多份失败补偿均为尽力恢复，不无条件承诺跨 Git/FS 的整批原子回滚。
  - **补齐暂存区分歧证明（修复 `v1.8.0` `Partial` 缺口）**：在 `apply` / `cleanup` 前明确检测并拒绝存在未被交付的索引/工作区分歧，或提供独立的已交付内容证明。

#### P0-5：Worktree 代码基线与脏态警告（`Proposed`）
- **解决痛点**：Worktree 从 Git `HEAD` 派生，主仓库未提交的接口定义或草稿默认不会进入 Worktree，易导致子 Agent 基于旧代码开发产生返工。
- **确定契约与返回时机**：
  - 默认仍从干净 `HEAD` 创建 Worktree，绝不默认隐式拷贝主仓库未提交文件。
  - **双阶段时机**：`job_submit` 提交阶段可返回主仓库预检查信息；Worker 实际创建 Worktree 成功后，将真实 `baseCommit`、主仓库脏态（`targetDirty`）、暂存/未跟踪/未提交文件摘要与 `baselineWarning` 持久化并写入事件流，`job_status`、最终结果与 Monitor 均可读取。
  - 文件清单设置返回上限，同时返回总数与 `truncated` 标识；若 Git 状态读取失败必须表达为 `unknown`，不得当作干净。
  - 未来在 `v1.x` 后续版本通过**显式 opt-in 参数**按需支持带入未提交改动。

---

### 2.2 P1 体验与协作增强（v1.9.x，已确认范围）

| 编号 | 需求项 | 核心价值 | 冻结边界与约束 |
|---|---|---|---|
| **P1-1** | **紧凑结果摘要契约（`Result Summary Contract`）** | 让主控不拉取数万字符原文也能先做决策（返回 `executionStatus`、变更文件数、客观观察事实、验证状态、交付状态与 `nextAction`） | 验证与交付状态允许 `unknown`；Agent 自述测试通过不得自动升级为 Bridge 已验证；保留现有 `job_result` 分页接口；**不默认二次调 LLM 生成摘要** |
| **P1-2** | **诚实用量观测 + Monitor 按组聚合** | 按 `rootJobId` 与 `group_id` 汇总耗时、失败/恢复次数与 Token，并在 `bridge_monitor` 提供按 `group_id` 分组折叠与汇总展示 | 显式标注来源 `reported / estimated / unknown`；部分缺失时区分已知小计与未知任务数；避免事件流与最终 usage 重复累计；修正 `openai-compatible.mjs` 把缺失字段强转为 `0` 的采集问题 |
| **P1-3** | **策略分级合入审批配置** | 默认保持主控在**验证通过后允许合入**、高危动作须人工确认；支持通过策略配置切为“所有正式 `worktree_apply` 均须人工批准”模式 | `dry_run=true` 不触发正式合入审批；明确可信人工授权来源（绝不信模型传 `approved: true`）、作用域、一次性消费与写入前重验（若授权跨请求完成，须同步绑定快照与目标 HEAD） |
| **P1-4** | **看板终态默认约定校准（`Partial`）** | 基于 `v1.8.0` 已有的 `append_report` 默认值，按实际有效写入权限校准写入类与只读类的默认行为、显式 `mark_done` 覆盖规则与回归测试 | 写入类判定覆盖 `workspace-write`、`danger-full-access`、DSH `permission_mode` 与继承 Worktree 的续聊任务；分离 `Execution / Verification / Delivery / Acceptance` 四层语义 |

---

## 3. v1.x 后续演进：人机处置闭环与可选增强

### 已确认后续演进项（排在 v1.9 核心闭环之后）
- **Monitor UI 关键处置台与完整跨请求审批流**：在 `bridge_monitor` 中新增「**应用变更（附策略与风险摘要）**」「**附批注打回（基于原会话 Resume）**」「**废弃成果（明示将丢失内容）**」，并落盘完整的跨请求审批快照绑定契约 `(源 Worktree 快照摘要 + 目标仓库 HEAD + 交付策略 + 审批动作)`，任一条件漂移则原审批自动失效。
- **显式 opt-in 未提交基线带入**：允许主控显式传参将指定的未提交改动快照带入新 Worktree。
- **生态与隐私增强**：插件兼容性验证工具、单任务彻底擦除、思考过程最小化留存配置。

### Backlog / 暂缓观察项（`Deferred` — v1.9 明确不做，按真实使用痛点再定）
- **跨会话现场恢复聚合视图**（当前通过现有只读组合查询即可覆盖）。
- **`job_list` 多维过滤**（按仓库 / 调用者 / 时间范围）。
- **可选工具 Profile**（`minimal` / `developer` / `orchestrator` / `full`；保持克制，反对过早重构成 `bridge(action, payload)` 万能工具）。

---

## 4. v2.0 展望与明确克制清单

### v2.0 候选项（基于真实使用数据决定，不提前空想重构）
- 基于实测工具选错率与 Schema Token 开销，决定是否收敛部分重叠工具与参数命名（如统一 `request_key` / `idempotency_key`）。
- 标准化全工具 `Result Envelope` 与版本化 Adapter SDK。
- 更细粒度的按风险分级审批策略配置。

### 明确克制不做（保持产品锋利）
- 分布式多机调度与云端控制平面
- 多租户 RBAC 与自建容器沙箱
- 通用 DAG Workflow DSL 与自建 Agent Planning System
- 跨厂商商业计费与实时美元结算平台
