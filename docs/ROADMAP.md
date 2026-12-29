# Agent Bridge MCP 演进路线图（Roadmap: v1.8 → v1.9 → v1.13 → v1.14 → v1.15 → v2.0）

- **上一版本基线**：`v1.14.0`（commit `a7e8024`，SQLite Schema v15，配置 Schema `1.13`，28 套后端离线测试 + 24 项前端单测与 G36 字节一致性门禁，经 GPT-6.3-Astra 8 轮严审正式 **GO**；维持 27 非 UI / 44 UI 零工具数膨胀）。
- **本版重心（`v1.15` — 协作工作台与快捷委派）**：围绕“**一句话派单、直选模型与思考强度、开箱即用协作编排、随时看见工作状态、随时安全纠偏**”分阶段演进，坚持新增 **0 个模型可见 MCP 工具**、预设不夹带写/审批权、严守既有安全不变量。

---

## 1. v1.8.0 已达成基线（Implemented）

- 统一 detached Worker 执行与 Wait-then-Promote（默认 `110s` 无缝升后台，断连不杀进程）。
- 全链路会话捕获与 `job_resume` 自主续聊（含单条续聊谱系 `rootJobId / parentJobId / resumeOf / attempt`）。
- 单 Worktree 隔离与交付闭环（`worktree_list / inspect / apply / cleanup`，含二进制与暂存区哈希记录、尽力补偿恢复、防符号链接逃逸；注：apply 前同一文件同时存在暂存区与工作区分歧时的完整交付证明属已知 `Partial` 缺口，纳入 `v1.9` 优先补齐）。
- Shared Board 乐观锁、原子认领（`claim` / `release_claim`）与作业终态自动联动。
- 统一结构化业务错误契约（`lib/errors.mjs`）、15s Worker 心跳、`byte_offset` JSONL 游标、Antigravity 原生 `bridge_monitor` MCP App。
- SQLite Schema v9 与 I1–I12 不变量 + G01–G20 故障注入测试。

---

## 2. v1.9.0：`Reliable Parallel Collaboration`（全部 `Implemented`）

> 全部 **5 项 P0** 与 **4 项 P1** 已于 `v1.9.0` 完整实现并通过 Suite 16 / 17 / 18 离线测试门禁（共 18 套离线测试）。

### 2.1 P0 核心需求（已全部 `Implemented`）

#### P0-1：多任务汇聚等待原语 `job_wait`（`Implemented`）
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

#### P0-2：轻量级 `Job Group`（`group_id`）（`Implemented`）
- **解决痛点**：现有 `rootJobId` 只表达单条续聊链，无法把一次 Fan-out 并发出来的多个独立子 Job 归为同一任务组。
- **冻结语义（后端基础归 P0，Monitor UI 折叠归 P1-2）**：
  1. **组身份与作用域**：支持显式传入或由调用端显式申请生成 `group_id`（默认不按时间或仓库自动猜测归组），明确单机唯一性及是否允许跨调用者归入同一组。
  2. **续聊强制继承**：`job_resume` 自动继承原 `group_id`，默认禁止随意换组。
  3. **幂等指纹**：显式 `group_id` 纳入现有请求指纹；同 `idempotency_key` / `request_key` 指向不同组时返回 `IDEMPOTENCY_CONFLICT`；自动生成的组 ID 在幂等重放时必须复用。
  4. **按组查询与批量取消**：支持按精确 `group_id` 查询（不提前引入已 `Deferred` 的多维过滤器）、配合 `job_wait` 等待、汇总预算与批量取消（批量取消基于调用时成员快照，逐任务返回取消状态与部分失败详情，不阻止明确报告并发新提交）。
  5. **设计红线**：只做关联与汇聚，不做 DAG 调度；不与 `boardItemId`、`sessionId`、`rootJobId` 强行合并。

#### P0-3：防跑飞执行硬护栏（`Implemented`）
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

#### P0-4：多 Worktree 连续集成交付方案与暂存区保护补齐（`Implemented`，两者结合）
- **解决痛点**：两个并行 Worktree 产出未提交修改时，第一份 `patch` 会使目标仓库变脏从而阻断第二份；同时补齐 `v1.8.0` 中“apply 前同一文件同时存在暂存区与工作区分歧”的交付证明缺口。
- **铁律**：**绝不为了支持批量交付而放宽主仓库干净检查。**
- **两条确定路径（两者结合）**：
  1. **路径 A（优先推荐，Commit-first 顺序合入）**：每个写任务在各自受管 Worktree 内形成独立 Commit，主控依次 `Inspect → Preflight → Merge → Verify → Next` 顺序合入主仓库；第 N 份失败时清晰报告前 N−1 份已产生提交及恢复建议。
  2. **路径 B（多份未提交改动，独立 Integration Worktree）**：从主仓库派生临时集成工作区，依次将多份源 Worktree 改动应用到集成区（每份应用后在集成区内形成独立临时 Commit 或按明确一致性批量规则接纳下一份）并运行联合测试，全部验证通过后再一次性交付回主仓库。
- **必须冻结的事务与证明边界**：
  - **目标仓库级串行化**：针对同一目标仓库的交付须跨源 Worktree 串行锁定，并在实际写入前重新验证目标 HEAD、干净状态与源快照。
  - **交付与清理证明**：集成到临时集成区**不计为**已交付主仓库；联合验证失败时保留所有源 Worktree 成果；仅在最终成功交付回主仓库后才为各源 Worktree 写入可清理证明；单份及多份失败补偿均为尽力恢复，不无条件承诺跨 Git/FS 的整批原子回滚。
  - **补齐暂存区分歧证明（修复 `v1.8.0` `Partial` 缺口）**：在 `apply` / `cleanup` 前明确检测并拒绝存在未被交付的索引/工作区分歧，或提供独立的已交付内容证明。

#### P0-5：Worktree 代码基线与脏态警告（`Implemented`）
- **解决痛点**：Worktree 从 Git `HEAD` 派生，主仓库未提交的接口定义或草稿默认不会进入 Worktree，易导致子 Agent 基于旧代码开发产生返工。
- **确定契约与返回时机**：
  - 默认仍从干净 `HEAD` 创建 Worktree，绝不默认隐式拷贝主仓库未提交文件。
  - **双阶段时机**：`job_submit` 提交阶段可返回主仓库预检查信息；Worker 实际创建 Worktree 成功后，将真实 `baseCommit`、主仓库脏态（`targetDirty`）、暂存/未跟踪/未提交文件摘要与 `baselineWarning` 持久化并写入事件流，`job_status`、最终结果与 Monitor 均可读取。
  - 文件清单设置返回上限，同时返回总数与 `truncated` 标识；若 Git 状态读取失败必须表达为 `unknown`，不得当作干净。
  - 未来在 `v1.x` 后续版本通过**显式 opt-in 参数**按需支持带入未提交改动。

---

### 2.2 P1 体验与协作增强（已全部 `Implemented`）

| 编号 | 需求项 | 状态 | 核心价值与已落地边界 |
|---|---|---|---|
| **P1-1** | **紧凑结果摘要契约（`Result Summary Contract`）** | `Implemented` | `job_status` / `job_wait` / Monitor 返回 `summary`（`executionStatus`、`changedFiles`、`verification`、`delivery`、`warnings`、`nextAction`），验证诚实保持 `unknown`，不二次调 LLM |
| **P1-2** | **诚实用量观测 + Monitor 按组聚合** | `Implemented` | 修正采集层假零，`lib/job_observation.mjs` 按 `rootJobId` / `group_id` 聚合 `reported / estimated / unknown` 与已知小计/未知数；Monitor 侧边栏支持按 `group_id` 分组折叠与汇总展示 |
| **P1-3** | **策略分级合入审批配置** | `Implemented` | 新增 `policy.applyApproval`（`auto_after_verify \| require_human`）与 `AGENT_BRIDGE_APPLY_APPROVAL` 最严格交集；`require_human` 下仅放行 `dry_run=true`，正式 `apply` 须本机 CLI `agent-bridge worktree approve` 签发快照绑定一次性令牌（漂移即作废报 `APPROVAL_STALE`） |
| **P1-4** | **看板终态默认约定校准** | `Implemented` | `isWriteCapableJob` 按有效写入权限判定，`on_success="mark_done"` 对写入类任务默认拒绝，须显式传 `allow_write_mark_done=true`；只读任务自由可用 `mark_done` |

---

## 3. v1.10–v1.13：Monitor v2 协作可视化与统一模型目录（全部 `Implemented`）

- **Phase 1 (`v1.10`，Suite 19)**：Preact + TypeScript + `esbuild` 单文件打包、`Transport` / `HostBridge` 抽象、`QueryScheduler`、`app_monitor_snapshot(mode="overview")` 零 Git 投影、`app_group_list`、`app_job_detail`、64 KiB 分块事件扫描、三态主题（跟随宿主 + 手动浅/深色）、原创 16×16 像素徽章，上线 **概览 / 成员 / 全局单任务抽屉**。
- **Phase 2 (`v1.11`，Suite 20，Schema v13)**：新增 `board_events`（持久化单调 `#seq` 与历史快照回填）与 `app_idempotency`，新增 `app_board_list / read / post / update` 与 `app_graph_timeline`，上线 **协同板**（搜索/筛选/Follow/乐观锁批注/发帖/验收）与 **关系图三模式（成员连线动态脉冲光点 / 任务分组 / 任务流程）+ 检查点本地回放播放器**。
- **Phase 3 (`v1.12`，Suite 21)**：新增跨请求 `review_id` 快照绑定（交付锁内复检防漂移）与 `app_worktree_list / inspect / apply / integrate / return / cleanup`，上线 **交付台**完整闭环（显式 Diff 审阅、`require_human` 临时 DOM 审批输入、事务化附批注打回、有序多 Worktree 集成预演与组装、严格 `force=false` 安全清理与废弃风险指引）。
- **v1.13 (`v1.13.0`，Suite 22–23，Schema v14)**：统一模型目录 `model_list`、DSH 缩进栈解析与模型身份冻结、静态 `@preset` 别名与二次校验、`/bmodels` `/dsh` `/xreview` 三个薄 Skill 及 Monitor 引用/预览/续聊加固。

---

## 4. v1.14：`协作体验与轻量化`（全部三阶段 `Implemented`，Suite 25–27 + 23 项 UI 单测）

> 三轮评审已收口，冻结为三阶段推进，**每阶段独立测试验收**。不引入常驻 Worker Pool、动态资源准入调度器、持久化等待队列、通用 DAG、自研 OS 沙箱、独立长期记忆库或大规模拆分 `server.mjs`。

### 4.1 Phase 1：性能与正确性修复（优先实施，独立验收）

| 编号 | 内容 | 关键约束与目标 |
|---|---|---|
| **P0-01** | **Windows PID 探测快慢路径分离** | 常规 `job_events` / 健康心跳读路径不触发 PowerShell 完整探测；保留 `isPidAlive()` 零开销快筛，但不允许快路径单独判定任务终态；心跳超时、超过 `deadline_ms`、`cancelling`/`cancel_failed`、取消、孤儿回收及危险资源释放继续走实时完整身份核验；多任务核验批量化。目标：空事件增量读取 ≤ 30ms，普通活跃状态查询 ≤ 100ms，常规监看 PowerShell 子进程接近 0 |
| **P0-02** | **活动任务与历史分页彻底分离** | 首页 `overview` 快照始终返回当前范围全部活跃任务（含 `queued` / `running` / `cancelling` / `cancel_failed`），历史终态任务独立分页；活跃任务及 `cancel_failed` 绝不被历史分页挤出首页、`members` 或 `attention` |
| **P0-03** | **全局统计与当前范围统计分离** | 明确拆分 `globalSummary`（全局并发槽位与全库统计）、`scopeSummary`（当前任务组/范围统计）、`activeJobs` 与分页历史 `jobs`；前端轮询频率与展示严格区分全局与当前范围 |
| **P0-04** | **修复 `corruptConfig` 字段错误** | 修正 `lib/monitor/queries.mjs` 读取 `cfg._meta.corruptConfig`（原误读 `cfg._meta.corrupt`），确保 Fail-Closed 配置异常在 Monitor 正确告警 |
| **P0-05** | **修复 `OverviewSnapshot.summary` 类型契约** | 对齐 `ui/src/contracts/monitor.ts` 与后端 `getJobsSummary()` 实际结构（`{ storage, maxConcurrent, total, counts }`），向后兼容保留 `summary` 并新增类型安全的 `globalSummary` / `scopeSummary` |
| **P0-06** | **关系图 Live 增量刷新与最新事件窗口** | 后端 `app_graph_timeline` 支持 Live 尾部最新事件窗口（`window="latest"`）与稳定增量检测；前端在关系图页激活时开启受控 Live 轮询、切走/隐藏即停、暂停回放保留当前位置并准确提示 `pendingNewCount` |
| **P0-07** | **性能回归与状态一致性测试** | 补齐后端离线测试与前端单测/构建一致性检查，覆盖快慢路径不触发多余外部探测、>pageLimit 活跃/cancel_failed 不漏报、`corruptConfig` 告警、全局/范围统计分离及关系图 Live 尾部窗口与增量刷新 |

### 4.2 Phase 2：Monitor 用户体验与跨会话恢复升级

| 编号 | 内容 | 关键约束与目标 |
|---|---|---|
| **P0-08** | **首页优先展示全部活动 Agent** | 首页聚焦活跃协作、需介入事项与最近完成，技术元数据收敛至详情抽屉 |
| **P0-09** | **Worker 记录真实业务动作及时间戳** | 在 `job_worker.mjs` 落盘 `progress_json` 扩展 `activityPhase`、`activityLabel`、`lastBusinessEventAt`、`activitySource`，严守 `overview` 零 JSONL 读取不变量 |
| **P0-10** | **区分心跳正常、等待输出、疑似失联** | 增加状态过期展示（心跳正常但业务事件停滞时显示“等待新输出 + 最近操作 + 心跳新鲜度”），严禁基于文本正则猜测试通过/失败 |
| **P0-11** | **轻量资源摘要与按需资源详情** | 首页仅放零开销指标（并发槽位、当前服务内存 `process.memoryUsage().rss`、Worker 心跳附带上报自身 RSS/CPU）；子 Harness 内存与磁盘占用仅按需批量采样或独立低频缓存，严禁进入 1.5s 首页热路径 |
| **P0-12** | **统一项目归属与工作区筛选** | SQLite Schema v15 为 `jobs` 增加规范化 `workspace_key`、`repo_root_key` 并尽力回填历史记录（无法确认保持未知），拉齐 Job / Board / Worktree 归属规则 |
| **P0-13** | **跨会话现场恢复聚合查询** | 新增共享内部模块 `lib/monitor/recovery.mjs`，统一聚合 `activeJobs`、`resumableJobs`、`pendingDeliveries`、`blockedItems`、`pendingReviews`、`recentHandoffs`、`recommendedActions`，供 Monitor、`/recover` 与主控共用 |
| **P0-14** | **错误诊断与可执行恢复动作** | 区分本地 CLI 启动失败、模型网关超时、认证/配置错误、预算超限等根因，明确反馈代码变更与会话保留状态及下一步可用动作 |
| **P0-15** | **修正未经验证的交付提示** | 修正 `auto_after_verify` 误导性文案，在顶栏与交付台醒目标注“尚未经 Bridge 验证” |

### 4.3 Phase 3：自然语言协作体验与 Skill 套件

| 编号 | 内容 | 关键约束与目标 |
|---|---|---|
| **P0-16** | **并行任务默认建组与可读标题** | 更新 `agent-bridge-collab` 与工具描述：单任务默认带可读 `job_title`，2+ 相关任务由主控按语义自动创建共享 `group_id`；重试复用原 `group_id`/`job_title` 避免幂等冲突 |
| **P0-17** | **主控侧结构化交接协议** | 通过现有 Board 落地统一结构化 Handoff 约定（目标、已完成、变更文件、验证状态、剩余事项、建议下一执行者），不耦合 Worker 权限改造 |
| **P0-18** | **`/parallel` Skill** | 一键多 Agent 并行分工、统一建组、汇聚等待与分歧保留 |
| **P0-19** | **`/handoff` Skill** | 将当前工作成果与未完事项结构化移交给另一 Agent |
| **P0-20** | **`/recover` Skill** | 基于共享 `recovery.mjs` 一键恢复当前项目跨会话协作现场 |
| **P0-21** | **强化 `/xreview` 异常处理与汇总** | 单方超时/失败时保留另一方完整评审、显式报告覆盖缺口与恢复建议 |

### 4.4 v1.14 关键验收场景

- 打开 Monitor 后 5 秒内看懂谁在工作、谁需要人工处理。
- 后台任务运行半小时无高频 PowerShell 探测与明显额外 CPU/续航损耗。
- 100 条历史任务中有 1 条仍在运行或 `cancel_failed`，始终在首页与成员页可见。
- 多项目并行时各项目任务与全局并发槽位清晰分离。
- 自然语言派发并行评审自动分组、命名、并行执行与汇总；模型服务超时时给出明确归因与恢复操作。
- IDE 重启后一次查询即可恢复项目协作现场；代码改动清楚区分执行成功、未经验证与已交付。
- 打开关系图持续观察能实时看到超过 400 条后的真实新增协作事件。

---

## 5. v1.15：`协作工作台与快捷委派`（经主控与 GPT-6.3-Astra 联合评审冻结）

> 目标：把 v1.14 已经成熟的底层能力转化为“**想调用谁一句话就能调用、想让它想多久直接能选、多模型协作无需手动建组、打开工作台就能看清状态、跑偏能够安全立刻纠偏**”的日常体验。
>
> **红线约束**：新增 **0 个模型可见 MCP 工具**；预设严禁夹带 `sandbox`/`base_url`/审批权；思考强度严分“目录声明”与“实际可控”（禁止静默忽略）；不默认持久化全量原始 Prompt；独立 Web Monitor 严守本机鉴权、Origin/CSRF 与服务端项目归属校验。

### 5.1 Step 1：极简调用 + 模型控制能力 + 受限预设管理 + `/boost`（`Implemented`，Suite 29）

| 编号 | 内容 | 关键约束 |
|---|---|---|
| **V15-01** | **模型控制能力元信息（`reasoningControl`）** | `core/models.mjs` 明确区分目录声明 `reasoningEfforts` 与 Bridge 实际单次控制能力 `reasoningControl`（`codex_run`/`codex_review`/`agy_run` 可控；`dsh_run`/`claude_run`/`llm_run` 如实标注 `supported: false`），并补充来源可信度标识 |
| **V15-02** | **统一调用解析层（`core/dispatch.mjs`）** | 统一解析 `@preset`、`@preset:deep`、`codex:high`、语义强度（`auto/fast/normal/deep/max`）与原生档位；禁止误切模型 ID 内冒号；不支持强度覆盖时明确告警/拒绝而非静默忽略；为 CLI / Monitor / Skill 提供共享派单预览（含写任务 `baselinePrecheck` 提醒） |
| **V15-03** | **受限预设与收藏编辑服务（`core/config.mjs`）** | 提供 `listPresets / upsertPreset / deletePreset / setFavorite`，跨进程锁 + 原始内容 SHA-256 并发冲突检测 + 损坏配置拒绝覆盖 + 仅改 `presets/favorites` 绝不写回合并默认值或 env 插件 |
| **V15-04** | **日常高频 CLI 与 Skill 体检（`bin/agent-bridge.mjs`）** | 新增 `agent-bridge models`、`agent-bridge presets list/set/delete/favorite`、`agent-bridge ask [--dry-run] [--write] [--intensity ...]`；`doctor` 增加内置 Skill 安装状态检查 |
| **V15-05** | **`/ask` 与 `/boost` Skill 套件** | `/ask` 统一自然语言与快捷语法委派；`/boost` 双异构模型并行独立分析 + 主控核实汇总（仅关键分歧或用户要求时追加最多 1 轮交叉质询） |

### 5.2 Step 2：Monitor 可控工作台 + 实时干预闭环 + `/teamwork`（`Implemented`，Suite 30）

| 编号 | 内容 | 关键约束 |
|---|---|---|
| **V15-06** | **Monitor 展示实际模型、思考强度与权限** | 首页与详情清晰区分请求模型 / 解析模型 / 观测模型、思考档位与读写沙箱 |
| **V15-07** | **统一「待我介入」行动清单与模型选择器** | 合并去重 Attention / Recovery / Delivery 行动项；内嵌模型浏览器 + 收藏/预设编辑 UI |
| **V15-08** | **Quick Dispatch 快捷派单台** | 复用 `core/dispatch.mjs` 提供单次委派输入、模型/预设/强度选择器与派单前基线预览，默认只读 |
| **V15-09** | **实时干预四动作闭环** | 清晰拆分 `继续会话 Resume` / `停止并纠偏 Redirect`（严格 `cancel` 确认终止后再 `resume`，无会话明确降级重派）/ `换模型重试 Retry` / `跨 Agent 交接 Handoff`（复用受管 Worktree 而非截断 Diff） |
| **V15-10** | **`/teamwork` 交付型协作 Skill** | 主控规划 → 隔离 Worktree 编码 → 异构只读实审 Worktree 产物 → 最多 1 次受限自动返工 → 严分实现/评审/验证三态 → 默认停在 Delivery 等人工确认 |

### 5.3 Step 3：跨宿主常驻观察（CLI + 独立 Web Monitor 观察版）（`Implemented`，Suite 31）

| 编号 | 内容 | 关键约束 |
|---|---|---|
| **V15-11** | **终端实时盯盘（`agent-bridge jobs --watch`）** | 零端口开销解决 Codex / DSH / 终端宿主随时看状态需求 |
| **V15-12** | **独立本地 Web Monitor 观察版（`agent-bridge ui`）** | 复用 `ui/dist/monitor.html` + `HttpSidecarTransport`，仅绑定 `127.0.0.1` 随机端口 + 一次性启动凭据 + 严格 Host/Origin/CSP/no-store + 服务端项目归属校验；先上线观察版，安全验收后再逐步开放受控写操作 |

### 5.4 Step 4（后续按真实使用验证再推进）
- DSH / Claude 单次思考强度实机适配与同会话强度覆盖验证；
- `/workflow` 固定阶段模板（`review / feature / research / bugfix`）；
- Worker 受限实例身份 + 资源级授权（作为真正自主 `/swarm` 的前提）；
- 完整 Verification Gate（项目级可信验证命令、快照绑定、漂移失效）。

---

## v1.16 可恢复工作流

已实现受限的 research 与 feature 工作流、后台调度、节点绑定、可信项目检查和一次可选返工。详见[操作说明](WORKFLOWS.md)。保留普通 Job 的原有执行路径。暂不开放任意表达式或自动合入。

## 6. v2.0 展望与明确克制清单

### v2.0 候选项（基于真实使用数据决定，不提前空想重构）
- 基于实测工具选错率与 Schema Token 开销，决定是否收敛部分重叠工具与参数命名（如统一 `request_key` / `idempotency_key`）。
- 标准化全工具 `Result Envelope` 与版本化 Adapter SDK。
- 更细粒度的按风险分级审批策略配置。

### 明确克制不做（保持产品锋利）
- 分布式多机调度与云端控制平面
- 多租户 RBAC、常驻 Worker Pool、动态资源准入与持久化等待队列
- 通用 DAG Workflow DSL 与自研 OS 沙箱
- 独立项目长期记忆库（与现有 Harness 记忆体系重叠）
- 跨厂商商业计费与实时美元结算平台
