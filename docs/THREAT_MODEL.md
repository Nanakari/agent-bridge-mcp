# Agent Bridge MCP 威胁模型与数据生命周期（Threat Model & Data Lifecycle）

- **适用范围**：`agent-bridge-mcp` `v1.8.0` 及后续 `v1.x` 版本
- **核心前提**：面向**单机可信本地开发环境**（同一操作系统用户下的多智能体协作）

---

## 1. 显式威胁模型：防什么 vs 不防什么

明确安全边界的目的，是把工程精力集中在真实高频风险上（防误删未交付代码、防竞态脏写、防误杀无关进程），而不是在单机本地工具里做无止境的分布式/多租户防御。

### 1.1 威胁边界矩阵

| 威胁 / 风险场景 | 立场 | 防护与缓解机制 |
|---|---|---|
| **Agent 幻觉或误操作修改主仓库** | **重点防护** | 所有 CLI Adapter 默认 `sandbox="read-only"`；禁用 `danger-full-access`；写操作支持独立 Git Worktree 隔离；`worktree_apply` 默认 `dry_run=true` 并要求目标仓库干净 |
| **误删未交付代码** | **重点防护（`v1.9+` 已补齐暂存区分歧证明）** | `worktree_cleanup` 默认校验交付快照与分支 OID 并拒绝丢弃未交付变更除非显式 `force=true`；索引与工作区分歧（`WORKTREE_STAGED_DIVERGENCE`）在交付与默认清理中统一阻断 |
| **多进程并发脏写与旧 Worker 覆盖新会话** | **重点防护** | SQLite WAL `BEGIN IMMEDIATE` 事务 + 跨进程 Session Fencing（单调 `generation` + 不可逆 `leaseLost`）+ `idx_jobs_active_session` 部分唯一索引 + Worktree `operation_token` 交付/清理操作互斥锁 |
| **PID 复用导致误杀本机无关进程** | **重点防护（跨进程取消路径）** | 跨进程 `job_cancel` 经 `lib/proc.mjs` `safeKillVerifiedProcessTree` 实时核验进程启动时间/身份（历史 `\|unknown` 按 `UNKNOWN` 保守处理，未确认退出标记 `cancel_failed` 持续占配额）；Worker 内部超时/中止对自身子进程使用 `killProcessTreeRaw` |
| **路径穿越与符号链接 / Junction 逃逸** | **重点防护** | 统一 `authorizeManagedWorktree` 鉴权（含 Monitor Diff 路径）；`lstatSync` + `realpathSync.native` + `COPYFILE_EXCL` + `path.relative` 根目录收敛校验 |
| **重复请求或客户端断连重放导致重复执行** | **限定范围防护** | `request_key` / `idempotency_key` 对同一 `(caller, target, key)` 下活动态与 `succeeded` 作业去重，参数指纹冲突返回 `IDEMPOTENCY_CONFLICT` |
| **配置文件损坏导致静默提权** | **重点防护** | `loadBridgeConfig` 严格 Schema 校验；损坏时自动 Fail-Closed 锁死 `maxSandbox="read-only"`、`allowDangerous=false` 并拒绝执行型工具 |
| **敏感凭据意外写入日志、状态或错误返回** | **尽力缓解** | 默认 `logMode="metadata-only"` 字段白名单；`redactSecrets` / `redactDeep` 脱敏且超深返回 `[REDACTED_MAX_DEPTH]`；禁止把自定义 `base_url` 的凭据发往异源地址；`agent_list` / `bridge_status` / `model_list` 仅输出脱敏 Origin（禁止返回带 userinfo/query 的完整 URL 或原始 HTTP/CLI 报错正文）；`job_title` 统一脱敏并剥离控制符与 Bidi 字符 |
| **恶意外部插件劫持核心工具名** | **命名防护（非沙箱）** | `CORE_RESERVED_TOOL_NAMES` 锁定 38 个核心/UI 工具名、`FORBIDDEN_PLUGIN_TOOL_NAMES` 永久封禁 `app_worktree_approve` 并强制契约校验；**但插件进程与 Server 同权限，属于可信代码** |
| **Agent 遭遇间接提示注入（Prompt Injection）** | **纵深缓解（非免疫）** | 通过最小沙箱、只读默认、`allowedRoots`、预算护栏（v1.9）限制爆炸半径；无法保证大模型本身免疫提示注入 |
| **本机同权限用户或管理员主动篡改 SQLite / 绕过 MCP** | **明确不防** | 超出单机可信开发环境模型 |
| **操作系统级强安全隔离 / 恶意代码执行隔离** | **明确不防** | 不替代 Docker、VM、gVisor 等 OS 级容器沙箱 |
| **多租户鉴权、跨机网络通信加密** | **明确不防** | 仅支持本地 stdio MCP 通信与本机单用户存储 |

---

## 2. 三条必须牢记的安全架构声明

> [!IMPORTANT]
> 1. **Git Worktree 提供的是代码工作区隔离，不是操作系统安全沙箱。** 子 Agent 进程仍运行在当前宿主用户权限下，实际命令/文件拦截依赖各外部 CLI 自身的沙箱机制。
> 2. **外部 Adapter 插件属于可信代码。** 名称保留、契约校验与只读探测用于防误配置与冲突，无法阻止恶意 Node.js 模块在宿主进程内执行任意代码。
> 3. **Adapter 隔离等级存在真实差异。** 例如 `antigravity` 与 `claude-code` 当前在元数据中诚实披露 `isolationVerified: false`，依赖 CLI 规则/禁用工具实现软约束；高敏感操作应结合人工审阅或容器环境。

---

## 3. 策略生效规则与初始化默认原则

### 3.1 策略交集与覆盖范围（严格对应 `core/execution.mjs`）
当 `bridge.config.json` 与环境变量同时存在时，不同字段遵循各自明确的生效规则：
- **最严格交集字段**（环境变量只能收紧文件策略，不可放大）：
  - `maxSandbox`：取两者较低权限等级（`read-only < workspace-write < danger-full-access`）；**注意**：若文件与环境变量均未显式设置 `maxSandbox`，其有效默认上限会随 `allowDangerous` 提升至 `danger-full-access`。
  - `allowedRoots`：当两者均设置时取路径的严格交集；归属校验基于规范化 `path.relative`，防止前缀碰撞（如 `D:\repo` 误匹配 `D:\repo-evil`）。
  - `maxDepth` 与 `maxConcurrentJobs`：取两者最小值。
- **`allowDangerous` 实际真值表（`core/execution.mjs:112–148`）**：文件显式设 `false` 时始终禁止（即使环境变量为 `1`）；否则环境变量设 `0` 时禁止、设 `1` 时启用；若环境变量未设置且文件显式设 `true`，则启用（并非要求“文件与环境同时显式开启”）。
- **环境变量优先覆盖字段**：`AGENT_BRIDGE_LOG_MODE` 与 `AGENT_BRIDGE_SYNC_WAIT_SEC` 采用环境变量覆盖文件默认值的语义，不适用最严格交集。

### 3.2 `init` 自动批准边界 vs 运行时默认策略
必须准确区分两者的不同层级：
- **运行时默认策略**（`core/config.mjs`）：`policy.maxSandbox` 默认为 `"workspace-write"`、`allowDangerous` 默认为 `false`（允许在显式传入 `sandbox="workspace-write"` 时执行写任务；各 CLI 工具入参默认 `sandbox="read-only"`）。
- **客户端自动批准列表**（`bin/agent-bridge.mjs`）：源码定义 **11** 个只读白名单工具（`READ_ONLY_AUTO_APPROVE_TOOLS`：`bridge_status`、`agent_list`、`job_status`、`job_wait`、`job_events`、`job_result`、`job_list`、`worktree_list`、`worktree_inspect`、`board_list`、`board_read`）；注：当前 `init --write-clients` 写入 Codex TOML 的默认候选列表实际包含其中 **9 项**（暂未纳入 `worktree_list` 与 `worktree_inspect`）。即使显式传入 `--approve-exec`，**5 个**高副作用工具（`job_cancel`、`board_archive`、`worktree_integrate`、`worktree_apply`、`worktree_cleanup`）仍被明确排除在自动批准之外。

### 3.3 策略分级合入、Monitor 交付台与代码基线安全约定（`Implemented`, v1.9.0–v1.12.1）
- **合入控制权分级**：通过 `policy.applyApproval`（`"auto_after_verify"` 默认 / `"require_human"`）及环境变量 `AGENT_BRIDGE_APPLY_APPROVAL` 取最严格交集（非法值 Fail-Closed 拒绝执行）。默认允许主控 Agent 在**验证通过后执行 `worktree_apply`**；切换为 `"require_human"` 后，`dry_run=true` 仍放行预检，正式 `worktree_apply(dry_run=false)` 必须提交由本机人类 CLI（`agent-bridge worktree approve`，拒绝在 `AGENT_BRIDGE_CALL_DEPTH > 0` 的委派子进程中签发）生成的快照绑定一次性令牌（绑定源快照、目标 `HEAD` 及目标分支 `target_ref` / `target_detached`），绝不信任模型入参自签；任一源快照、目标 `HEAD` 或目标分支漂移立即作废令牌并返回 `APPROVAL_STALE`。
- **Monitor UI 交付台边界（`v1.12.1`）**：
  - `visibility: ["app"]` 仅作为宿主可见性约定而不视为人类身份证明；UI 与外部插件均**绝不可注册 `app_worktree_approve`**（含大小写/空白规范化拦截），UI 也不暴露 `app_worktree_cleanup(force=true)`；
  - 签发 `review_id` 的 Inspect / Preflight / Apply / Integrate / Cleanup 均在 Worktree 操作锁 + 目标仓库锁内基于同一份 `snap` 与 `targetState`（含 `targetRef`/`targetDetached`、`unsafeUntracked`、`divergedFiles`、`retainedPaths`）签发并输出统一 `snapshotFingerprint`（前端仅当展示 Diff 的 `snapshotFingerprint` 与当前预检完全一致时才允许确认应用）；活跃任务上的 Inspect 自动降级为只读 `observe_only` 模式且绝不签发 `cleanupReviewId`；前置快照不可验证或漂移时在锁内永久撤销 `review_id`（`REVIEW_STALE` / `REVIEW_INVALID`）；
  - 安全清理在 UI 层严格传递 `force=false`：干净已合并工作区走非强制 `git worktree remove`；已交付但含已交付工作区/未跟踪文件需底层 `--force` 移除时，会在移除前紧贴复核快照一致性（如遇外部非 Bridge 进程在毫秒窗口内新增未提交修改则中止并标记 `cleanup_required`；注意单机文件系统的非 Bridge 外部进程并发写入无法在无 OS 快照前提下绝对零窗口消除）；
  - 文件预览按钮逐文件执行 `realpath` 与常规文件校验（前端严格要求 `openable === true`）；`require_human` 下的 CLI 审批令牌仅在临时独立 DOM 输入框中短暂存在并在提交/切换/关闭时立即清空，且在服务端结构化错误、前端 `TransportError.code`/嵌套对象键值、宿主 `onerror` 通道与 Store 入口多层深度脱敏，严禁进入 Store、`localStorage`、URL、日志或可见错误消息。
- **基线干净隔离**：派生 Worktree 默认严格基于干净 `HEAD` 并返回主仓库脏态警告，不默认隐式拷贝主仓库未提交文件，防止将本地临时调试配置或敏感草稿误带入子 Agent 工作区。
- **模型发现与静态预设边界（`v1.13.0`）**：`model_list` 默认 `refresh=false` 仅读本地配置与缓存；损坏配置或禁用适配器下严禁触发外部 HTTP/CLI 探测；`refresh=true` 异步非阻塞执行、不占控制面保留槽位、拒绝 userinfo 与非本地明文 HTTP Bearer 认证、限制单 Provider 与总输出规模；`presets` 仅允许静态白名单字段并按目标工具 Schema 二次校验，严禁注入 `sandbox` / `base_url` / `allowedRoots` / `approval_token` 或嵌套 `@alias`。

---

## 4. 数据载体、隐私留存与 Local-First 边界

### 4.1 Local-First 的准确含义
- **本地存储**：所有任务状态、看板、事件流、日志、工作区与交付元数据均保存在本机数据目录（Windows 默认 `%LOCALAPPDATA%\AgentBridge`，支持 `AGENT_BRIDGE_DATA_DIR` 覆盖）。
- **远端流量**：调用 Codex、Antigravity、Claude Code、DSH 云端模型或远端 OpenAI-Compatible API 时，Prompt、相关代码片段与工具上下文会按各客户端配置发往对应模型供应商；若需完全离线，请仅配置本地 Ollama 等本地端点。

### 4.2 全量落盘数据载体清单

> [!WARNING]
> 默认 `AGENT_BRIDGE_LOG_MODE=metadata-only` **仅作用于调用日志文件（`logs/`）**，并不意味着 Bridge 不落盘任务 Prompt、模型输出或过程事件。

| 数据载体 | 落盘位置 | 可能包含的敏感内容 | 脱敏与容量策略 | 清理方式 |
|---|---|---|---|---|
| **SQLite 数据库** | `<DATA_DIR>/bridge.sqlite` (+ WAL/SHM) | 路径、会话 ID、任务摘要、`meta_json`（可能含结构化输出与错误尾部）、看板正文/结果预览、`app_idempotency` 发帖回执（按 `caller` 隔离） | 错误文本经 `redactSecrets`；`app_idempotency` 设 24h TTL 并在写入时有界批量 GC | 看板支持 `board_archive`；`app_idempotency` 过期自动清理；任务历史行保留用于审计（**GC 删除文件后数据库内摘要/预览不会自动清空**） |
| **Job Payload** | `<DATA_DIR>/payloads/<jobId>.payload.json` | 完整 Prompt、执行参数 | 无（需还原执行与续聊上下文） | Worker 读取后立即尽力删除；另有取消及启动时过期清理 |
| **Job Result** | `<DATA_DIR>/jobs/<jobId>.result.txt` | 完整模型输出、代码片段、分析文本 | 落盘前执行 `redactSecrets`，并按 `8 × 1024 × 1024` 个 JS 字符单位截断 | `agent-bridge gc`（仅清理终态任务的规范化 Result 文件，标记 `expired`） |
| **Events JSONL** | `<DATA_DIR>/jobs/<jobId>.events.jsonl` | 命令文本、工具调用参数、文件变更、过程摘要 | 写入前经过脱敏与字段截断；单文件上限 `4 MiB`（超限标记溢出并丢弃后续事件） | `agent-bridge gc`（仅清理终态任务的规范化 Events 文件） |
| **Call & Audit Logs** | `<DATA_DIR>/logs/call-*.json` 与 `audit.jsonl` | 默认仅元数据；`redacted-preview` / `full-debug` 含预览或正文 | `metadata-only` 白名单；`redactDeep` 超深返回 `[REDACTED_MAX_DEPTH]` | `call-*.json` 默认保留最新 200 个；`audit.jsonl` 为持续追加日志 |
| **Managed Worktrees** | `<DATA_DIR>/worktrees/...` | 目标仓库完整副本与修改文件 | 与目标仓库一致 | 空改动自动清理，或 `worktree_cleanup` |
| **外部 CLI 自身状态** | `~/.codex`、`~/.claude`、Antigravity / DSH 本地目录 | 各 CLI 自己的会话历史、转录与缓存 | 由外部 CLI 自行控制 | 由各外部 CLI 自行清理（不在 `agent-bridge gc` 范围内） |

### 4.3 GC 与未来隐私增强（v1.x `Proposed`）
- **当前 `agent-bridge gc`（`Implemented`）**：严格以 SQLite 为唯一事实源，永久跳过 `queued` / `running` / `cancelling` / `cancel_failed` 作业，清理终态任务的规范化 Result 与 Events 文件并保留 SQLite 审计行，支持 `--dry-run`、`--keep <N>`、`--min-age-hours <H>`。
- **后续规划（`Proposed`）**：
  - 事件流对详细思考文本（`reasoning`）默认采取最小化留存策略，优先保留工具/命令/文件变更事实；
  - 提供单任务级彻底擦除指令（同时清理 Payload、Result、Events 与可选日志引用），并向用户明确提示无法代清理外部 CLI 自身缓存。
