# Agent Bridge MCP 技术参考手册（Reference, v1.13.0）

> 本文档严格对应 `v1.13.0`（SQLite Schema v14，配置 Schema `1.13`）代码契约，提供工具清单、推荐调用路径、Adapter 能力矩阵、默认配置、错误码与 CLI 速查。

---

## 1. MCP 工具面总览

全部内置 Adapter 启用时，Server 暴露 **27 个基础工具**（21 个核心协调工具 + 6 个内置 Adapter 工具）；当客户端在 `initialize` 握手阶段声明支持 MCP Apps 扩展（`capabilities.extensions["io.modelcontextprotocol/ui"]`）时，额外暴露 **17 个 UI 工具**（1 个模型可见 `bridge_monitor` + 16 个 `visibility: ["app"]` 内部工具，总计 44 个）与资源 `ui://agent-bridge/monitor.html`。

### 1.1 按意图推荐的调用路径

| 使用意图 | 推荐工具 | 说明 |
|---|---|---|
| 发现可用协作模型、第三方订阅与 `@preset` 别名 | `model_list` | 默认 `refresh=false` 零网络延迟；按当前调用者标注可用性与能力；`refresh=true` 走普通池异步刷新 |
| 探索可用执行器与策略上限 | `agent_list` / `bridge_status` | 只读，配置损坏时仍可用；仅返回脱敏 Origin，不暴露原始 URL/凭据 |
| 普通单任务委派（支持自动升后台） | `codex_run` / `codex_review` / `dsh_run` / `agy_run` / `claude_run` / `llm_run` | 默认前台等 `110s`，超期无缝转后台返回 `jobId`；支持 `request_key` 幂等 |
| 明确并行、长任务、绑定看板 | `job_submit({ target: "codex_run", params: { ... } })` | 立即返回 `jobId` 不阻塞；支持 `idempotency_key`、`board_item_id`、`on_success/on_failure` |
| 续聊超时或已完成的任务 | `job_resume({ job_id, prompt })` | 自动恢复原 Adapter、Worktree、`sandbox`、`model` 与谱系，超时自动阶梯加时 |
| 查看进度、过程流与最终输出 | `job_status` / `job_events` / `job_result` / `job_list(detail="minimal")` | `job_events` 支持 `after_seq` 与 `byte_offset` 增量游标 |
| 等待多个任务 | `job_wait({ group_id, mode: "any" })` 或 `job_wait({ job_ids })` | 仅返回状态摘要，通过 `job_result` 读正文 |
| 显式中止后台作业 | `job_cancel({ job_id })` 或 `job_cancel({ group_id })` | 实时核验 PID 身份后终止；未确认退出时返回 `cancel_failed` |
| 检查与交付隔离 Worktree 改动 | `worktree_list` → `worktree_inspect` → `worktree_apply(dry_run=true/false)` → `worktree_cleanup` | 覆盖冲突预检、未跟踪/二进制安全处理、防未交付代码误删 |
| 多 Agent 共享看板接力 | `board_post` / `board_list` / `board_read` / `board_update` / `board_archive` | 支持 `expected_revision` 乐观锁与 `claim=true` / `release_claim` 原子认领 |
| 人类可视化实时监看与受控交付（Antigravity） | `bridge_monitor` | 5-Tab Monitor v2（概览/协同板/成员/关系图/交付台 + 详情抽屉），内部使用 16 个 `app_*` 工具，零额外模型 Token 轮询 |

### 1.2 保留核心工具名（`CORE_RESERVED_TOOL_NAMES`，38 个）

以下名称受 `core/registry.mjs` 保护，外部插件不可注册同名工具：
- 诊断与模型目录：`bridge_status`、`agent_list`、`model_list`
- 作业：`job_submit`、`job_resume`、`job_wait`、`job_status`、`job_events`、`job_result`、`job_cancel`、`job_list`
- 工作区：`worktree_list`、`worktree_inspect`、`worktree_integrate`、`worktree_apply`、`worktree_cleanup`
- 看板：`board_post`、`board_list`、`board_read`、`board_update`、`board_archive`
- UI 监视面板（Monitor v2）：`bridge_monitor`、`app_monitor_snapshot`、`app_group_list`、`app_job_detail`、`app_board_list`、`app_board_read`、`app_board_post`、`app_board_update`、`app_graph_timeline`、`app_worktree_list`、`app_worktree_inspect`、`app_worktree_apply`、`app_worktree_integrate`、`app_worktree_return`、`app_worktree_cleanup`、`app_job_cancel`、`app_job_resume`
- 永久禁止插件注册（`FORBIDDEN_PLUGIN_TOOL_NAMES`）：`app_worktree_approve`（合入审批令牌只能由本机人类 CLI `agent-bridge worktree approve` 签发，禁止内置或外部插件暴露同名工具）
- **工具名规范化规则（`v1.12.1`）**：所有插件工具名均须匹配 `^[a-z][a-z0-9_-]{0,63}$` 并按 `trim().toLowerCase()` 规范化查重；大小写/空白变体均被拒绝，注册后的工具定义与保留名视图均为不可变只读对象。

### 1.3 组、等待与预算

- `job_submit` 在顶层传 `group_id`、`job_title` 和 `budget`，六个内置执行工具直接传这三个参数（`job_title` 为 Bridge 展示元数据，经脱敏与控制符清理，不与 `codex_review.title` 冲突）。DSH 配置目录解析优先级为 `AGENT_BRIDGE_DSH_HOME > adapters.dsh.home > DSH_HOME > 默认目录`（若此前仅靠 `DSH_HOME` 切换而 `bridge.config.json` 已写入 `adapters.dsh.home`，请按需更新配置或改用 `AGENT_BRIDGE_DSH_HOME`）。组标识由调用端指定，匹配 `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`，同一 SQLite 库内区分大小写、跨调用者共享。新任务省略时为 `null`。`job_resume`、`app_job_resume` 和已知 Adapter 会话的 `session_id` 续聊继承组，换组报错。显式组名、预算与规范化原始请求参与请求指纹，客户端断连原样重试在默认模型变更后仍可稳定重放。
- `job_list(group_id)` 精确过滤。`job_cancel` 的 `job_id` 与 `group_id` 二选一，按组返回 `results`、`summary`、`partialFailure`、`failures`。已结束成员单列，`cancel_failed` 计入失败并继续占用配额。批量取消和等待都冻结调用开始时的组成员，后续新任务不受影响。
- `job_wait` 必选非空 `job_ids` 或非空组 `group_id` 之一。ID 去重保序，非法格式报错。`mode` 默认为 `all`，也可用 `any`。五种终态均计入 `finished`，其余计入 `pending`。不存在的合法 ID 列在 `missing`，导致条件不可能时立即返回 `conditionMet: false, waitExpired: false`。重复等待任一新终态可传上次 `pending` 中的 ID。
- `wait_sec` 为 1–150 的整数，默认 90。等待超时返回 `ok: true, conditionMet: false, waitExpired: true`。超时、取消请求及断连都不会终止 Job。每进程 16 个同步槽位中预留 4 个供控制与查询使用，普通调用单独计数，最多 12 个。`bridge_monitor`、`job_cancel`、`job_status`、`bridge_status` 等控制与查询请求不占普通配额，全部请求合计最多 16 个。任一适用上限触发时返回 JSON-RPC `-32000`。

| 文件 `policy` / 入参 `budget` 字段 | 环境变量 | 默认值 | 计量 |
|---|---|---:|---|
| `maxResumeAttempts` | `AGENT_BRIDGE_MAX_RESUME_ATTEMPTS` | 32 | 整棵谱系新增续聊数，同一 Adapter 会话的历史多根共享上限，可设为 0 |
| `maxGroupJobs` | `AGENT_BRIDGE_MAX_GROUP_JOBS` | 256 | 全部组成员，含失败、取消及续聊 |
| `maxCumulativeExecutionSec` | `AGENT_BRIDGE_MAX_CUMULATIVE_EXECUTION_SEC` | 86400 | 已结算执行秒数加在途预留 |
| `maxGroupWallClockSec` | `AGENT_BRIDGE_MAX_GROUP_WALL_CLOCK_SEC` | 86400 | 从首个 Worker 启动起算，含空闲间隔 |

各字段取整数，最大 31536000，除续聊次数外最小为 1。文件、环境变量、请求与已接受的组限制逐项取最小值。组内限制随成功准入持久化，后续请求不能放宽。未归组时仅谱系续聊限制生效。累计额度按单次最大有效执行窗口保守预留，可能暂时拒绝并发任务，提前结束后退回未用部分。组预算耗尽须人工核查，禁止自动重试。

### 1.4 Worktree 基线与连续交付

请求 `worktree: true` 时，`job_submit` 和直接调用返回 `baselinePrecheck`。以 Worker 实际创建的 `baseline` 为准，可从 `job_status`、直接调用结果、`worktree_list`、`worktree_inspect` 和 Monitor 快照的 `jobs[]` 读取。事件文件中 `kind = "worktree_baseline"` 的 `data` 为同一结构。

| 字段 | 含义 |
|---|---|
| `baseCommit` | 实际使用的 HEAD 提交 ID，预检无法解析时为 null |
| `gitStatusKnown`、`targetDirty` | 状态可读时脏态为布尔值。读取失败时分别为 `false` 和 `"unknown"` |
| `stagedCount`、`unstagedCount`、`untrackedCount` | 依次统计暂存、未暂存、未跟踪文件。同一文件可同时计入前两项 |
| `files`、`totalFiles`、`truncated` | 最多 50 条 `{ code, path }`、状态记录总数与截断标记。未知时清单为空，计数为 null |
| `warning` | 目标不干净或状态未知时提示本地修改不会带入，干净时为 null |

**路径 A，独立提交。** 对每个源依次调用 `worktree_inspect`、`worktree_apply({ job_id })`、`worktree_apply({ job_id, dry_run: false })`，验证后再处理下一份。检查 `divergedFiles` 和 `warning`，先处理暂存区分歧。返回的 `targetHeadBefore`、`targetHeadAfter`、`plannedCommits`、`mergedCommits` 分别说明目标前后状态、计划与实际合入的提交摘要。冲突时查看 `error.details` 中的 `targetHeadAfter`、`targetDirty`、`previousCommits`（源基线到当前目标的历史）和 `recovery`。提交摘要最多 50 条。

**路径 B，多份未提交成果。** `worktree_integrate` 要求 `workspace-write`，不自动批准。传入非空 `worktree_paths` 或 `job_ids` 数组，或单个 `group_id`，三者互斥。组内按创建顺序选取关联工作区，按规范化路径去重保序。每个源须经鉴权、空闲、属于同一目标仓库且没有索引分歧。集成区直接走最终交付，不嵌套集成。

1. 调用 `worktree_integrate({ group_id: "feature" })`。默认 `dry_run: true` 在临时工作区预演并尽力清除。检查 `plan`、`canApplyCleanly`。默认 `strategy: "auto"` 将干净的新提交按 `merge` 处理，其他成果按 `patch` 处理，可显式选择其一。计划中的类型为 `commit` 或 `patch+untracked`。
2. 传 `dry_run: false` 得到受管集成区 `path`。每份源对应一次集成提交。冲突时查看 `completed`、从 1 开始的 `failedIndex`、`failedSource`、`reason` 和 `integrationPath`。正式集成失败会保留部分结果，修正源后重新集成。
3. 在该路径运行联合测试。验证失败时保留源成果。验证成功且集成区仍干净、HEAD 未变化时，用 `worktree_apply({ worktree_path: path })` 预检，再传 `dry_run: false` 正式交付。检查 `sourceProofs` 中每一项的 `applied`，漂移或无法复核的源不会获签。只对已确认的版本执行默认 `worktree_cleanup`。

两条路径均要求主仓库干净。直接应用单份补丁会留下未提交修改，继续交付前须先提交或暂存到 stash。集成区的临时提交不算主仓库交付。Git 和文件系统失败只做尽力补偿。

---

## 2. 内置 Adapter 能力与真实性矩阵

能力判断采用四层解释框架：**`supported`**（Adapter 声明）、**`available`**（本机配置/可执行文件探活通过，**不等同于远端服务连通或凭据有效**，如 OpenAI-compatible 仅检查已配置 URL 而不发网络请求）、**`permitted`**（当前策略允许）、**`verified`**（隔离与行为经实测验证）。

| Adapter ID | 工具 | 类型 | 后台 Worker | 流式过程 (`streaming`) | 会话续聊 (`sessionResume`) | 结构化输出 (`structuredOutput`) | 文件写入 & Worktree | 用量统计 (`usageReporting`) | 权限约束方式与隔离披露 |
|---|---|---|---|---|---|---|---|---|---|
| `codex` | `codex_run`, `codex_review`* | `native-cli-agent` | ✓ | ✓ | ✓（默认 `ephemeral=false`） | ✓ | ✓ | ✓ | Codex CLI 原生 `-s` / `-c sandbox_mode` |
| `dsh` | `dsh_run` | `desktop-harness` | ✓ | ✓ | ✓ | — | ✓ | ✓ | DSH CLI 权限模式 |
| `antigravity` | `agy_run` | `native-cli-agent` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | CLI 规则与预批准 `capabilities`（披露 `isolationVerified: false`） |
| `claude-code` | `claude_run` | `native-cli-agent` | ✓ | ✓ | ✓ | — | ✓ | ✓（含可选 `totalCostUsd`） | `--permission-mode` + `--disallowedTools`（披露 `isolationVerified: false`） |
| `openai-compatible` | `llm_run` | `model-provider` | ✓ | —（`false`） | —（`false`） | ✓（严格 `json_mode` 校验） | —（纯推理） | ✓ | 无文件/命令工具；默认仅允许配置内 `providers`（披露 `isolationVerified: false`） |

> \* **`codex_review` 工具例外**：虽然归属 `codex` Adapter，但该工具**强制只读、不可续聊且不支持 `worktree` 入参**，不可直接套用 `codex` 的写入/续聊能力。
> 外部自定义插件可在工具定义中声明 `supportsAsyncJob: false` 以走同步直接调用路径，其余默认统一经 detached Worker 执行。

外部异步插件必须显式声明 `capabilities.budgetEnforced: true`，才可接受 Bridge 的 `group_id`（含继承）或显式 `budget`。声明意味着插件遵守 `runtimeOpts.deadlineMs` 和 `runtimeOpts.signal`，并在收到 `BUDGET_TIMEOUT` 时按超时终止。Bridge 信任插件声明，无法隔离恶意插件。未声明时普通任务仍可执行。插件直接调用时，其输入 Schema 显式声明的同名业务参数原样透传，Bridge 控制参数应通过 `job_submit` 顶层传入。

组执行预算到期会触发 `timed_out`，可恢复的空 Worktree 保留，HTTP Adapter 返回 `DEADLINE_EXCEEDED`。若 Worker 已退出，下一次对账会对已过期的存活子进程进行身份复核和终止。Windows 杀树失败时，即使直接启动器退出，仍保持 `cancel_failed`。当 `meta.treeUnconfirmed` 为真时，仅凭启动器 PID 消失无法释放预算、会话或 Worktree 占位，需人工核查后代进程。

---

## 3. 配置与默认参数参考

配置文件默认路径：`<AGENT_BRIDGE_DATA_DIR>/bridge.config.json`（由 `core/config.mjs` 严格校验，损坏时自动 Fail-Closed）。

### 3.1 `bridge.config.json` 默认值与合法范围

| 字段 | 默认值 | 合法范围 / 说明 |
|---|---|---|
| `policy.applyApproval` | `"auto_after_verify"` | `"auto_after_verify" \| "require_human"`（与 `AGENT_BRIDGE_APPLY_APPROVAL` 取最严格交集；`require_human` 下正式 `worktree_apply` 须本机 CLI 一次性审批令牌） |
| `policy.maxSandbox` | `"workspace-write"` | `"read-only" \| "workspace-write" \| "danger-full-access"` |
| `policy.allowDangerous` | `false` | `boolean`（文件显式 `false` 始终禁止；文件 `true` 且环境未设，或文件未设且 `AGENT_BRIDGE_ALLOW_DANGEROUS=1` 时启用；详见 [THREAT_MODEL.md](./THREAT_MODEL.md)） |
| `policy.allowedRoots` | `[]` | 允许工作目录绝对路径数组（空数组表示不额外限制） |
| `policy.logMode` | `"metadata-only"` | `"metadata-only" \| "redacted-preview" \| "full-debug"` |
| `policy.maxDepth` | `2` | 整数 `1..5`（防递归调用深度上限） |
| `policy.maxConcurrentJobs` | `8` | 整数 `1..32`（并发活跃 Job 上限） |
| `policy.syncWaitSec` | `110` | 整数 `1..300`（Wait-then-Promote 前台等待窗口，单位秒） |
| `providers.ollama` | `http://localhost:11434/v1` | 默认模型 `qwen3:8b`，空 `apiKeyEnv` |

### 3.2 常用环境变量与运行时常量

| 环境变量 / 常量 | 默认值 | 说明 |
|---|---|---|
| `AGENT_BRIDGE_DATA_DIR` | 系统本地数据目录 | 覆盖 SQLite、payloads、jobs、logs、worktrees 存储根目录 |
| `AGENT_BRIDGE_APPLY_APPROVAL` | 未设置 | `auto_after_verify` / `require_human`，与文件 `policy.applyApproval` 取最严格交集；非法值 Fail-Closed |
| `AGENT_BRIDGE_MAX_SANDBOX` | 未设置 | 与文件 `policy.maxSandbox` 取最严格交集（两者均未设时随 `allowDangerous` 决定） |
| `AGENT_BRIDGE_ALLOW_DANGEROUS` | 未设置 | `1` 启用 / `0` 禁用（不可覆盖文件显式 `allowDangerous: false`） |
| `AGENT_BRIDGE_ALLOWED_ROOTS` | 空 | 平台路径分隔符列表；与文件 `allowedRoots` 同时存在时取严格交集 |
| `AGENT_BRIDGE_MAX_DEPTH` | `2` | 整数 `1..5`；与文件 `maxDepth` 取最小值 |
| `AGENT_BRIDGE_MAX_CONCURRENT_JOBS` | `8` | 整数 `1..32`；与文件 `maxConcurrentJobs` 取最小值 |
| `AGENT_BRIDGE_LOG_MODE` | `metadata-only` | 覆盖文件 `policy.logMode`（`metadata-only \| redacted-preview \| full-debug`） |
| `AGENT_BRIDGE_SYNC_WAIT_SEC` | `110` | 覆盖前台 Wait-then-Promote 等待窗口（工具入参 `wait_sec` 上限 `150s`） |
| `AGENT_BRIDGE_SYNC_MAX_TIMEOUT_SEC` | `150` | 同步超时上限配置（范围 `10..600`） |
| `AGENT_BRIDGE_DEFAULT_JOB_TIMEOUT_SEC` | `600` | 作业默认总超时（上限 `MAX_JOB_TIMEOUT_SEC = 1800s`） |
| `AGENT_BRIDGE_ENABLE_UI` | 自动协商 | 控制是否暴露 MCP Apps Monitor UI 工具与资源 |
| `AGENT_BRIDGE_ALLOW_CUSTOM_LLM_URL` | 未设置（`false`） | 置 `1` 才允许 `llm_run` 使用未预注册的自定义 `base_url` |
| `AGENT_BRIDGE_ALLOW_FREEFORM_COMMANDS` | 未设置（`false`） | 置 `1` 才允许 `agy_run` 使用已弃用的自由 `allow_commands` |
| `AGENT_BRIDGE_MAX_OUTPUT_CHARS` | `24000` | 单次内联返回最大字符数（范围 `40..200000`） |
| `AGENT_BRIDGE_EXTRA_ADAPTERS` | 空 | 按平台路径分隔符列出外部插件模块路径 |
| Session 租约 / 续租 / Worker 心跳 | `35s` / `10s` / `15s` | 分别为 `SESSION_LEASE_MS` 租约有效期、默认续租间隔、Worker SQLite 心跳周期 |
| 每 Server 进程同步 RPC 并发上限 | `16` | `MAX_CONCURRENT_SYNC_CALLS`（按单个 MCP Server 进程计数，超出返回 JSON-RPC `-32000`） |
| Result 文件与 Events 文件上限 | `8M` 字符 / `4 MiB` | Result 按 `8 × 1024 × 1024` 个 JS 字符单位截断（落盘前脱敏）；Events JSONL 上限 `4 MiB` |

---

## 4. 统一业务错误契约（`lib/errors.mjs`）

### 4.1 返回通道与结构说明
- **业务工具错误**（工具抛出 `BridgeError` 或返回 `ok: false`）：统一通过 MCP `isError: true` + `structuredContent` 返回：
  ```json
  {
    "ok": false,
    "jobId": "job-... (可选)",
    "error": {
      "code": "CONCURRENCY_LIMIT",
      "message": "已脱敏可读错误信息",
      "retryable": true,
      "retryAfterMs": 5000,
      "details": {}
    },
    "nextAction": {
      "tool": "job_list",
      "arguments": { "status": "running", "detail": "minimal" }
    }
  }
  ```
- **协议级错误**（无效 JSON-RPC、未初始化 `-32002`、方法不存在 `-32601`、过载 `-32000` 等）：走标准 JSON-RPC `error` 通道返回，不包含 `structuredContent`。
- `nextAction` 为可选建议字段，仅在有明确恢复路径时提供。

### 4.2 已知稳定业务错误码速查

| 错误码 | `retryable` | 默认 `retryAfterMs` | 典型触发场景与建议下一步 |
|---|---|---|---|
| `APPROVAL_REQUIRED` | `false` | — | `require_human` 策略下正式 `worktree_apply` 缺少令牌 → 请人类运行 `details.command` 中的 `agent-bridge worktree approve` |
| `APPROVAL_STALE` | `false` | — | 审批签发后源 Worktree 或目标仓库 `HEAD` / 目标分支（`targetRef` / `targetDetached`）已变化，或旧记录缺少分支绑定（原令牌已作废）→ 重新审阅并签发新令牌 |
| `APPROVAL_INVALID` | `false` | — | 审批令牌无效、过期、已消费或与当前工作区/策略不匹配 → 重新签发 |
| `REVIEW_INVALID` | `false` | — | Monitor 交付台跨请求 `review_id` 缺失、过期、已消费、前置异常撤销或不匹配操作/策略 → 重新执行预检或审阅 |
| `REVIEW_STALE` | `false` | — | 预检后源 Worktree（含 `unsafeUntracked` / `divergedFiles` / `retainedPaths`）或目标仓库（含 `targetHead` / `targetRef` / `targetDirty`）发生漂移（原 `review_id` 已在锁内永久作废）→ 重新审阅并预检 |
| `BOARD_SUPERSEDED` | `false` | — | 协同板事项已绑定更新的任务，拒绝旧任务回写或覆盖 → 刷新交付台并针对最新任务操作 |
| `UNSUPPORTED_OPERATION` | `false` | — | 外部异步插件未声明 `capabilities.budgetEnforced: true`，请使用支持预算的执行器 |
| `RESUME_LIMIT_EXCEEDED` | `false` | — | 谱系续聊次数已满，人工复核 |
| `GROUP_JOB_LIMIT_EXCEEDED` | `false` | — | 组任务数已满，人工复核 |
| `BUDGET_EXCEEDED` | `false` | — | 组累计执行额度不足或墙钟到期，查看 `error.details` 中的指标、用量与上限 |
| `CONCURRENCY_LIMIT` | `true` | `5000` | 活跃作业达上限 → `job_list(status="running", detail="minimal")` |
| `SESSION_ALREADY_ACTIVE` | `true` | `5000` | 同会话已有活跃任务 → `job_status` 等待完成 |
| `SESSION_LEASE_LOST` | `true` | `3000` | 跨进程会话租约失效 → `job_status` 核查状态 |
| `SESSION_CLAIM_FAILED` | `true` | `2000` | 会话认领冲突 → 稍后重试或查 `job_status` |
| `SESSION_NOT_RESUMABLE` | `false` | — | 无 `sessionId` / `ephemeral` / 不支持续聊 → 改读 `job_result` 或新起任务 |
| `TERMINATION_UNCONFIRMED` | `true` | `3000` | 见于错误规则与 Worker 失败记录；注：`job_cancel` 在无法确认退出时直接返回 `{ status: "cancel_failed", ... }`（**不**自动置 `isError: true`），调用者须检查 `status` 并按需重试 `job_cancel` |
| `IDEMPOTENCY_CONFLICT` | `false` | — | 同 `request_key` / `idempotency_key` 参数指纹不一致 → 查 `job_status` 或换 key |
| `RESULT_EXPIRED` | `false` | — | 产物已被 GC 清理 → 查 `job_status` 或重新执行 |
| `WORKTREE_MISSING` | `false` | — | 受管 Worktree 或目标仓库目录不存在 → `worktree_list` |
| `WORKTREE_ACTIVE_JOBS` | `true` | `5000` | Worktree 正被活跃作业占用 → `job_status` 等待 |
| `WORKTREE_OPERATION_BUSY` | `true` | `3000` | 另一操作持有源工作区或目标仓库锁 → 稍后查 `worktree_list` |
| `WORKTREE_STAGED_DIVERGENCE` | `false` | — | 同一路径有暂存区与工作区分歧 → 先核对并协调两份内容，再重新预检 |
| `WORKTREE_HAS_UNAPPLIED_CHANGES` | `false` | — | 默认清理拦截未交付改动 → `worktree_inspect` 或显式 `force=true` |
| `WORKTREE_HAS_UNCOMMITTED_CHANGES` | `false` | — | `merge` 策略检测到未提交改动 → `worktree_inspect` |
| `WORKTREE_DIRTY_TARGET` | `false` | — | 目标仓库有未提交改动，拒绝 `apply` → 先提交或 `git stash -u`（仅 `git add` 仍无法通过干净检查） |
| `WORKTREE_APPLY_CONFLICT` | `false` | — | 补丁、合并冲突或快照漂移（尽力补偿）→ `worktree_inspect` |
| `WORKTREE_UNSAFE_PATH` | `false` | — | 路径越界、符号链接或 Junction 逃逸被拦截 → `worktree_inspect` |
| `BOARD_ALREADY_CLAIMED` | `false` | — | 看板事项已被他人原子认领 → `board_read` |
| `REVISION_CONFLICT` | `true` | `500` | 看板 `expected_revision` 过期 → `board_read` 刷新后重试 |
| `CONFIG_CORRUPT` | `false` | — | 配置文件损坏触发 Fail-Closed → `bridge_status` / `agent-bridge doctor` |
| `ADAPTER_UNAVAILABLE` | `false` | — | 目标 Adapter 未注册或不可用 → `agent_list` |
| `RATE_LIMITED` | `true` | `10000` | 上游限流 → 退避重试 |

---

## 5. 本地 CLI 与验证命令速查

```powershell
# 自动探测本机 CLI/Ollama 并生成/更新 bridge.config.json（默认仅对只读工具写入自动批准）
npm run init
node bin/agent-bridge.mjs init --dry-run --write-clients [--approve-exec] [--no-network] [--reprobe]

# 只读环境健康体检（绝不写入或迁移 SQLite）
npm run doctor

# 查看所有 Adapter 能力与探活状态 / 校验插件契约合规性
node bin/agent-bridge.mjs adapters list [--json]
node bin/agent-bridge.mjs adapters verify [--json]

# 查看 SQLite 实时汇总（board / jobs / worktrees / adapters）
node bin/agent-bridge.mjs status [--json]

# 人类操作员签发一次性合入审批令牌（绑定源 Worktree 快照与目标 HEAD，禁止委派子进程执行）
node bin/agent-bridge.mjs worktree approve (--worktree <path> | --job <jobId>) [--strategy auto|merge|patch] [--ttl-sec <N>] [--json]

# 安全清理旧终态任务产物（永久跳过活动任务）
node bin/agent-bridge.mjs gc --dry-run [--keep <N>] [--min-age-hours <H>]

# 重新打包 Monitor UI 单文件 HTML（仅修改 ui/ 时执行）
npm run build:ui

# 离线确定性回归与门禁测试（23 套后端测试 + 21+ 项 UI 类型检查/行为单测/G36 字节一致性门禁）
npm test
npm --prefix ui run test

# 真实多端集成测试（需本机已登录 Codex / DSH / Antigravity）
npm run test:live
```
