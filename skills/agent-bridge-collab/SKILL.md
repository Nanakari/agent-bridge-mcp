---
name: agent-bridge-collab
disable-slash-command: true
description: >-
  Coordinate multi-agent workflows across Antigravity, Codex CLI, DeepSeek
  Harness (DSH), and Claude/OpenAI-compatible runners through the local
  `agent-bridge` MCP server (v1.15). Use when delegating research, code
  implementation, parallel collaboration, multi-model deep analysis, code
  review, structured handoffs, cross-session recovery, async long jobs, live
  monitoring, or model discovery.
---

# Multi-Agent Collaboration Playbook (`agent-bridge` v1.15)

You are connected to **Antigravity**, **Codex CLI**, **DeepSeek Harness (DSH)**, and optional **Claude Code / OpenAI-compatible** endpoints symmetrically via the local `agent-bridge` MCP server. (Self-calls such as Antigravity calling `agy_run` are blocked by the Bridge; Codex and DSH can call `agy_run` directly.)

<!-- orchestration:start -->
## 通用编排规则

先遵守用户和宿主的委派、数据共享、费用和写入限制。子任务禁止再次委派。用 workflow 的 decide 在本地判断，auto 先传 preview_only=true 核对执行器、费用和接收范围。local 由主控完成，existing 优先检查已有任务。断线重试复用 request_key。

从 agent_list 读取 orchestration。manual 仅在用户明确要求委派时传 user_requested=true，否则留在本地。auto 按复杂度判断。eager 可委派单项分析，普通问答仍在本地处理。三档都不能擅自写入或增加数据接收者。禁止用直接调用绕开用户意愿。分析深度 quick / auto / deep 独立设置。

按 workflow-research、workflow-code、workflow-ui、workflow-review 和 workflow-synthesis 预设分工。quotas 仅供参考，unknown 表示未知。仅在获准查询时使用 refresh_quota=true。未经授权禁止切换供应商。

写入须明确授权，使用隔离工作树、独立评审及登记检查。通过 acceptance 查看成果，按要求返工并 compare。交付和回滚先预检，展示影响并取得明确批准，再携带 review_id 确认，禁止代签。
<!-- orchestration:end -->

## 自动编排优先级

遵守用户与宿主的授权范围。普通问题直接回答。复杂排错、跨模块审查、并行研究和开发任务优先参照 workflow 技能，即使用户未明确说“多智能体”。工具提供 decide 时先在本地判断。仅对已授权的协作使用 auto，先传 preview_only=true 检查分工和成本。禁止自行授予写入、扩大费用或增加数据接收者。用 wait 和 progress 主动汇报关键进展，update 只补充未启动的只读步骤。先查项目 inbox 和已有流程，断线后复用同一 request_key，避免重复派单。旧版缺少 auto 时沿用原来的 preview 和 start。

对新版开发流程，使用 workflow 的 acceptance 核对文件、评审和检查。按用户要求用 rework 续接和 compare 对比，等待新版本独立验证。按 currentStatus 确认是否已有新版、已交付或已回滚。auto 续接请求断线重试时保留原 request_key，避免误启动其他任务。交付或回滚均需先预检，向用户展示影响，取得明确授权后才能确认。严禁代签人工审批。详见 workflow 技能。

## Recoverable workflows (v1.16)

Use `workflow(action="start", plan=...)` for a persistent read-only research DAG or a feature in a clean Git repository with an operator-registered check profile. See `docs/WORKFLOWS.md`. Select different coder and reviewer adapters. Respect caller restrictions and keep `autoRework` off unless a bounded retry is requested. Use `workflow(action="status", run_id=...)` and `job_result` to inspect results. Recover existing runs after a disconnect. A new start creates another run. Require a fresh current snapshot and manual delivery review.

## 1. Natural-Language Default Task Organization (v1.14 P0)
Even when the user speaks in plain natural language (without typing `/parallel` or `/handoff`), follow these defaults automatically:

| Scenario | Default Orchestrator Behavior |
|---|---|
| Single delegated task | Always pass a concise, non-sensitive `job_title` (never colliding with `codex_review.title`). |
| 2+ related tasks in one request | Generate **one** semantic `group_id` (e.g. `grp-<topic>-<YYYYMMDD-HHmmss>`) and bind all sibling jobs to it. Never ask the server to guess grouping from timestamps or paths. |
| Multiple independent read-only tasks | Dispatch in parallel via `job_submit` (`sandbox: "read-only"` for CLI runners `codex_run`/`dsh_run`/`agy_run`/`claude_run`; omit `sandbox` for `codex_review` and `llm_run`) and wait via `job_wait(group_id=..., mode="all")`, checking `conditionMet` / `finished` / `pending` / `missing` (loop on remaining `pending` IDs when `waitExpired: true`; never treat wait timeout as completion). |
| Multiple code-writing tasks | Always isolate parallel writes with `sandbox: "workspace-write"` + `worktree: true`. Never mark write jobs `on_success: "mark_done"` before verification and delivery. |
| Idempotent retries | **Reuse the exact same `group_id` and `job_title`** when retrying with the same `idempotency_key` (both participate in `request_fingerprint`; changing them triggers `IDEMPOTENCY_CONFLICT`). |
| Cross-agent baton pass | Post a structured handoff via `board_post(kind="handoff", ...)` using the v1.14 JSON marker below. |
| Failure / timeout / gateway error | Inspect `job_status(job_id)`'s structured `diagnostic` block first; preserve valid sibling outputs and present concrete recovery actions (`job_resume` if `sessionPreserved`, model switch via `model_list`, or `worktree_inspect`). |

## 2. Model Discovery, Honest `reasoningControl` & `@preset` Aliases
- Call `model_list` (default `refresh: false`, zero network latency) to inspect DSH third-party subscription models, Codex, Ollama/OpenAI-compatible providers, configured `@preset` aliases, favorites, `trustLevel` (`verified`/`catalog`/`configured`/`unverified`), and `reasoningControl` (`supported`, `parameter`, `values`). Pass `refresh: true` only when explicitly probing HTTP `/models` or CLI catalogs.
- **Honest reasoning intensity rule (v1.15)**: Only `codex_run` / `codex_review` (`reasoning_effort`: `low|medium|high|xhigh`) and `agy_run` (`effort`: `none|low|medium|high|xhigh|max`) support single-call intensity override. `dsh_run`, `claude_run`, and `llm_run` report `reasoningControl.supported: false` — never silently drop a user's explicit intensity request on those runners; inform them and offer runner default or switching runners.
- Semantic intensity mapping: `auto` (default) / `fast` (`low`) / `normal` (`medium`) / `deep` (`high`) / `max` (`codex: xhigh`, `agy: max`).
- Pass `model: "@preset-name"` to the matching target tool when presets are configured in `bridge.config.json`. Presets never grant write permissions. Users can manage presets safely via `agent-bridge presets list|set|delete|favorite` and preview/run one-liners via `agent-bridge ask <spec> "<prompt>" --dry-run`.
- For `dsh_run`, provider + model are frozen at submit/start time (ambiguous model names require explicit `provider`).

## 3. Cross-Session Project Recovery (Single Call)
- When resuming work after an IDE restart, context reset, or switching between hosts (e.g. Antigravity ↔ Codex), call:
  `bridge_status({ workspace: "<current-cwd>", include_recovery: true })`
- Inspect `recovery` (`activeJobs`, `resumableJobs`, `pendingDeliveries`, `blockedItems`, `pendingReviews`, `recentHandoffs`, `recommendedActions`) before starting duplicate work.

## 4. Structured Handoff Protocol (v1.14)
When handing off work between agents via `board_post(kind="handoff", to=..., workspace=...)`, include readable Markdown plus the explicit machine-readable block so Monitor and `bridge_status(include_recovery=true)` parse it cleanly without guessing from prose:

```markdown
<!-- agent-bridge:handoff:v1 -->
```json
{
  "schemaVersion": 1,
  "goal": "Short description of the shared goal",
  "completed": ["Completed item 1"],
  "changed_files": ["path/to/file.mjs"],
  "verification": {
    "status": "unknown",
    "commands": [],
    "note": "Not yet verified by Bridge"
  },
  "remaining": ["Next step for receiver"],
  "suggested_next_agent": "codex",
  "worktree_path": null,
  "source_job_ids": []
}
```
```

- **Honest verification rule**: Never claim `verification.status: "passed"` unless tests were actually executed and verified; distinguish "agent execution succeeded" from "Bridge verified".

## 5. Wait-then-Promote, Task Deep Links, Monitoring & Session Resume
- Direct adapter calls wait up to `wait_sec` (default `110s`) and seamlessly promote to background (`promoted: true`) without killing the worker.
- For multi-task or long runs, prefer `job_submit` + `job_wait(group_id=..., mode="all")`, then `job_result` / `job_status` / `job_events`.
- **Cross-harness Task Deep Links (default `ui.taskDisplay: "link"`)**: Task tools return a token-free local `monitorUrl` (e.g. `http://127.0.0.1:47832/#job=<jobId>`, and `monitorGroupUrl` when grouped). Present **one concise line per delegated agent** in the main conversation (e.g. `- [Task Title · Model](monitorUrl) — jobId`), so users can open multiple tasks in independent browser tabs to watch live progress, thinking summary, tool steps, and final replies. First-time local browser authorization uses `agent-bridge ui --auth`; for remote workspaces where `127.0.0.1` is unreachable, always retain `jobId` and `job_result(job_id)` / `job_events(job_id)` as fallback.
- **On-demand MCP App (`bridge_monitor`)**: When `bridge_monitor` is available (e.g. in Antigravity), call it explicitly with `group_id` or `job_id` whenever the user wants the interactive side-pane workbench for cancellation, resume, intervention, or Worktree delivery approval.
- Use `job_resume(job_id, prompt)` to continue timed-out or interrupted sessions while preserving frozen model identity, worktree, group, and lineage.

## 6. Available Slash-Command Skills
- `/ask`: Quickly invoke any runner, model, or `@preset[:intensity]` with honest reasoning control and safe defaults.
- `/boost`: Bounded 2-model heterogeneous deep analysis + Orchestrator fact verification + optional 1-round cross-critique.
- `/teamwork`: Delivery-oriented collaboration (Plan → isolated Worktree Coder → heterogeneous read-only Reviewer → max 1 rework → stop at Delivery Console awaiting human approval).
- `/bmodels`: Browse available models, `@preset` aliases, `trustLevel`, and `reasoningControl` across all adapters.
- `/dsh`: Quickly delegate a single task to DSH or a configured `@preset`.
- `/xreview`: Independent parallel multi-agent code review with coverage-gap resilience.
- `/parallel`: Decompose and fan out a multi-agent parallel job group, then synthesize results.
- `/handoff`: Create a structured Board handoff (and optional follow-up job) for another agent.
- `/recover`: Restore cross-session collaboration state for the current project in one call.
