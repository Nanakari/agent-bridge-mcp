# Agent Bridge MCP（本地优先插件化多智能体协作运行时 v1.6.3）

本地零外部依赖 MCP Server（Node.js 24+ ESM + 原生内置 `node:sqlite` WAL），采用**去中心化决策、单机共享事务状态 + 插件化 Adapter 架构**，统一协调异构 AI 编程智能体与模型端点。

> **定位说明**：本版本面向**可信本地开发环境**下的多智能体协作（单机 SQLite WAL + 本地 CLI/API 适配）。

## 核心架构（v1.6.3）

- **分层配置与 Fail-Closed 安全策略（`core/config.mjs`、`core/execution.mjs`）**：
  - 严格 Schema 校验 `bridge.config.json`，配置文件损坏时自动 Fail-Closed 拒绝执行型工具（保留 `bridge_status` / `doctor` 诊断）；
  - 文件策略与环境变量取最严格交集，客户端配置不会静默放大沙箱权限；
  - 默认 `AGENT_BRIDGE_LOG_MODE=metadata-only` 采用**字段白名单**（不落盘原始 prompt、全文、错误正文或端点 URL），深层递归脱敏在超深时返回 `[REDACTED_MAX_DEPTH]`。
- **插件化 Adapter 注册中心与 Manifest 校验（`core/registry.mjs`、`adapters/index.mjs`）**：
  - `AdapterRegistry` 校验工具命名空间唯一性（拒绝 Adapter 内部重名、跨插件重名及占用核心保留工具名）；
  - 外部插件支持声明式 `PluginManifest`（`{ id, entry, enabled, integrity }`），在执行 `import()` 前先校验 `enabled` 与 SHA-256 完整性，加载错误会被记录并在 `adapters verify` / `doctor` 中显式报错。
- **内置 5 个标准 Adapter（共 18 个 MCP 工具）**：
  - `adapters/codex.mjs`（`codex_run`、`codex_review`）
  - `adapters/dsh.mjs`（`dsh_run`）
  - `adapters/antigravity.mjs`（`agy_run`，策略化能力集合 `capabilities`，默认禁用自由命令）
  - `adapters/claude-code.mjs`（`claude_run`，严格校验 `subtype === "success"` 与 `is_error === false`）
  - `adapters/openai-compatible.mjs`（`llm_run`，Provider 目的地与凭据强绑定、禁用重定向、`4 MiB` 有界响应体读取与 JSON 校验）
- **SQLite Schema v3 闭环状态机与 7 条核心不变量（`lib/db.mjs`、`lib/jobs.mjs`、`lib/job_worker.mjs`）**：
  - **I1**：强制合法状态转换图，终态永不回退；
  - **I2**：统一 `finalizeJobFailureTx` 与单事务 Board 通知，终态零 `pending` 通知；
  - **I3 / I4**：`cancel_failed` 持续占用并发配额与幂等唯一索引；迁移前预检历史冲突；
  - **I5**：持久化 `session_generations` 保证 Fencing `generation` 严格单调递增，返回前执行 `assertLeaseCurrent()`；
  - **I6**：结果文件绑定 `result_state='committed'` 与 SHA-256 摘要，未提交结果不对外返回；
  - **I7**：Worktree 清理要求同时正向证明 `HEAD === baseCommit`、`branch === wt.branch` 且 `changedFileCount === 0`。
- **MCP 2025-06-18 连接状态机与产品化 CLI（`server.mjs`、`bin/agent-bridge.mjs`）**：
  - 显式连接状态机（`NEW -> INITIALIZED -> READY -> DRAINING -> CLOSED`），拒绝未 `initialize` 的乱序通知、重复在途 `requestId` 与超长消息；
  - `doctor` 坚持只读检查不触碰数据库迁移；`init` 原子写入配置并保留用户已禁用的 Adapter 与自定义项。

## 常用命令

```powershell
# 一键探测本机工具并生成 bridge.config.json（支持 --dry-run / --write-clients / --no-network）
npm run init

# 只读环境体检（Node 24 / SQLite WAL / Git Worktree / 策略 / 全部 Adapter）
npm run doctor

# 查看与校验全部内置/外部插件
node bin/agent-bridge.mjs adapters list
node bin/agent-bridge.mjs adapters verify

# 离线确定性测试（覆盖 7 条核心不变量 + 全部边界用例，免模型账号、零网络）
npm test

# 真实三端端到端回归测试（需已登录 Codex / DSH / Antigravity）
npm run test:live
```
