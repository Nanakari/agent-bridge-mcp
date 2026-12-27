---
name: bmodels
description: >-
  Browse and filter available collaboration models across DSH (including
  imported third-party subscriptions), Codex CLI, Antigravity, Claude Code, and
  OpenAI-compatible providers via `agent-bridge` (`model_list`). Use when the
  user invokes `/bmodels` or asks which collaboration models or `@preset`
  aliases are currently available.
---

# `/bmodels` — 查看可用协作模型与预设别名

通过 `agent-bridge` 的 `model_list` 工具展示当前可用的多 Agent 协作模型目录与 `@preset` 别名。

## 执行步骤
1. 解析用户输入中的可选筛选条件：
   - **刷新**：若用户明确要求刷新/重新探测（如 `refresh`、`刷新`、`探测`），传 `refresh: true`；否则默认 `refresh: false`（零网络延迟，读取本地配置与缓存）。
   - **Adapter 筛选**：仅接受注册的 Adapter ID 或 Agent 名：`dsh`、`codex`、`antigravity`、`claude-code`、`openai-compatible`（或 `llm`）。若用户提到 `ollama` / `vllm` / 某个中转站名，传 `adapter: "openai-compatible"` 并在结果中按 `provider` 过滤（不要把 `ollama` 直接作为 `adapter` 参数）。
   - **能力筛选**：`review`（评审/读仓库）、`edit`（改代码）、`worktree`、`resume`（可续聊）、`vision`（识图）、`reasoning`（思维链）。
   - **包含不可用项**：默认传 `include_unavailable: true` 以便透明告知为什么某些执行器不可选（例如当前主控禁止自调用、缺少 API Key、刷新 401/不可达或配置文件损坏）。
2. 调用 `call_mcp_tool(ServerName="agent-bridge", ToolName="model_list", Arguments={ ... })`。
3. 以紧凑清晰的中文表格呈现：
   - 先列出匹配筛选条件的 **`@preset` 别名**（如有），标明目标工具、模型、`reasoningControl` 支持情况与预设强度。
   - 再按状态分组列出 **可用模型**（标注收藏 `★`、默认、所属 Provider、可信度 `trustLevel`（`verified`/`catalog`/`configured`/`unverified`）、`reasoningControl` 是否支持单次强度调节及可选档位、主要能力、是否 `stale`、最近成功时间）与 **受限/不可用项及原因**。
   - 若返回 `truncated: true`，提示用户按 `adapter` 或 `capability` 缩小范围。
   - 最后附 1–2 条可直接复制使用的示例（如 `/ask @别名:deep ...`、`/boost ...` 或 CLI `agent-bridge presets set ...` / `agent-bridge ask ... --dry-run`）。
