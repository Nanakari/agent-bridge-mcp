---
name: ask
description: >-
  Invoke any configured collaboration agent or model via `agent-bridge` using
  simple shortcuts (`@preset`, `@preset:deep`, `codex:high`, `agy:max`, `dsh`,
  `claude`, `llm`) with honest reasoning intensity control, default read-only
  safety, and optional isolated Worktree edits. Use when the user invokes `/ask`
  or wants to quickly call a specific model/runner with a chosen thinking level.
---

# `/ask` — 统一快速调用任意协作模型与思考强度

通过 `agent-bridge` 以最简方式调用任意外部 Agent/模型，自动处理 `@preset` 别名、语义化思考强度映射、只读/隔离写入安全边界与诚实能力校验。

## 1. 解析用户输入
从用户请求中提取以下要素（支持自然语言或快捷语法）：
- **选择器（spec）**：
  - `@preset` 或 `@preset:intensity`（例如 `@codex-deep`、`@codex-fast:max`）
  - Runner 别名或 `runner:intensity`（`codex` / `codex_review` / `agy` / `dsh` / `claude` / `llm` / `ollama`，例如 `codex:deep`、`agy:max`）
  - 原始模型 ID（例如 `qwen3:8b`、`openai/gpt-5:free` — **严禁**把模型 ID 内部的冒号拆分当成思考强度）
- **思考强度（intensity）**：
  - 语义档位：`auto`（默认，不覆盖）、`fast`、`normal`、`deep`、`max`
  - 原生值：`codex_run`/`codex_review` 支持 `low|medium|high|xhigh`；`agy_run` 支持 `none|low|medium|high|xhigh|max`
  - 映射规则：
    - `fast` → Codex `low` / Antigravity `low`
    - `normal` → Codex `medium` / Antigravity `medium`
    - `deep` → Codex `high` / Antigravity `high`
    - `max` → Codex `xhigh` / Antigravity `max`
- **访问模式（access）**：
  - 默认 `read-only`（CLI runner 传 `sandbox: "read-only"`；`codex_review` 与 `llm_run` 不传 `sandbox`）。
  - 仅当用户明确要求改代码（如 `--write`、`改代码`、`isolated-write`）时，才启用 `sandbox: "workspace-write"` + `worktree: true`。`@preset` **绝不**隐式授予写入权限。

## 2. 诚实的思考强度与模型核验
1. 若用户引用了 `@preset`、不确定的模型名、或显式指定了非 `auto` 思考强度，先调用 `model_list({ include_unavailable: true })`（默认 `refresh: false`，零网络开销）核对：
   - 目标模型/预设是否 `callable: true`（排除自调用、缺失凭证、配置损坏）。
   - 目标工具的 `reasoningControl.supported`：
     - `codex_run` / `codex_review`：`supported: true`（`reasoning_effort`）
     - `agy_run`：`supported: true`（`effort`）
     - `dsh_run` / `claude_run` / `llm_run`：`supported: false`
2. **严禁静默忽略思考强度**：若用户对 `reasoningControl.supported: false` 的执行器显式指定了非 `auto` 强度（例如 `dsh:deep`），**不要**假装它生效。应明确告知该执行器不支持单次思考强度覆盖，并询问用户是：
   - 按执行器默认设置继续，还是
   - 改用支持单次强度控制的执行器（如 `codex_run` / `agy_run`）。
3. 若启用写入模式（`isolated-write`），先告知用户执行预览（目标执行器、模型、思考强度、隔离 Worktree 路径模式，以及若当前工作区存在未提交修改则提示新 Worktree 基于 `HEAD` 创建、不包含未提交改动）。

## 3. 执行与汇报
1. 为任务生成简洁可读的 `job_title`（避免敏感信息；若为 `codex_review` 则不与 `title` 冲突）。
2. 调用对应工具（短任务可直接调用 Wait-then-Promote 工具；预计耗时较长或用户要求异步则用 `job_submit` + `job_wait`）。
3. 汇报结果时简洁给出：
   - 实际执行的 `target`、真实模型、`reasoning_effort`/`effort`（或注明使用默认强度）、`jobId`
   - 核心结论或变更摘要
   - 若失败/超时：读取 `job_status` 的 `diagnostic` 区块，保留已有成果并给出可执行恢复选项（`job_resume`、换模型重试、或 `worktree_inspect`）。

> 命令行同款能力：`agent-bridge ask <spec> "<prompt>" [--intensity deep] [--write] [--dry-run]`；预设管理：`agent-bridge presets list|set|delete|favorite`。
