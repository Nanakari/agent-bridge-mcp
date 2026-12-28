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

## 5. Wait-then-Promote, Monitoring & Session Resume
- Direct adapter calls wait up to `wait_sec` (default `110s`) and seamlessly promote to background (`promoted: true`) without killing the worker.
- For multi-task or long runs, prefer `job_submit` + `job_wait(group_id=..., mode="all")`, then `job_result` / `job_status` / `job_events`.
- When `bridge_monitor` is available, call it once with the shared `group_id` after dispatch and before `job_wait` to show a single live list of the delegated tasks. Use `job_id` for one task. Keep the main conversation to a short progress update and final synthesis. In the task view, select a task to read its output and expand the elapsed time to see the published steps. Open the workbench for review or intervention.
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
