---
name: handoff
description: >-
  Package current work context (goal, completed items, changed files, honest
  verification status, remaining work, and worktree/job references) into a
  structured `agent-bridge` Board handoff (`<!-- agent-bridge:handoff:v1 -->`)
  for another agent or human, optionally dispatching a linked follow-up job.
  Use when the user invokes `/handoff`.
---

# `/handoff` — 结构化跨 Agent 工作交接

将当前已完成的工作成果、代码变更、真实验证状态与剩余事项打包为统一结构化交接单，写入共享协同板（可选直接派发绑定该板卡的下游任务），减少不同 Agent 切换时的上下文重复与信息丢失。

## 执行步骤

1. **收集真实交接事实（严禁虚构或猜测）**：
   - 明确当前工作区 `cwd` 与目标接收者 `to`（`codex`、`dsh`、`antigravity`、`claude`、`all` 等，由用户指定或根据剩余任务类型推荐）。
   - 核对已有事实：
     - 共同目标 `goal`
     - 已完成项 `completed`
     - 实际变更文件列表 `changed_files`（来自本地工作区或受管 Worktree）
     - 关联的 `worktree_path` 与前置 `source_job_ids`（如有）
     - **诚实验证状态 `verification`**：仅当确实运行过测试并确认结果时才填 `"passed"` / `"failed"` 并附上执行命令；未运行或未经 Bridge 验证一律诚实填 `"unknown"`。
     - 明确的剩余事项 `remaining` 与建议下一执行者 `suggested_next_agent`。

2. **发布结构化协同板交接帖**：
   - 调用 `board_post`：
     - `kind: "handoff"`
     - `to: <target_agent>`
     - `workspace: <cwd>`
     - `title`: 简短可读标题（例如 `"交接：Monitor Phase 1 后端修复，待前端回归"`）
     - `content`: 同时包含人类可读 Markdown 摘要和**位于末尾的唯一**机器解析块（总长度须控制在 58,000 字符以内且低于 Board 64,000 上限；`verification.commands` 严禁包含明文令牌或密码）：

```markdown
### 目标
<goal>

### 已完成
- <item 1>

### 变更文件
- `<file 1>`

### 验证状态
- 状态：`unknown`（或 `passed` / `failed`，附实际命令与说明）

### 剩余事项
- <remaining 1>

### 建议交接
- 下一执行者：`<suggested_next_agent>`
- Worktree：`<worktree_path 或 无>`

<!-- agent-bridge:handoff:v1 -->
```json
{
  "schemaVersion": 1,
  "goal": "<goal>",
  "completed": ["<item 1>"],
  "changed_files": ["<file 1>"],
  "verification": {
    "status": "unknown",
    "commands": [],
    "note": ""
  },
  "remaining": ["<remaining 1>"],
  "suggested_next_agent": "<suggested_next_agent>",
  "worktree_path": null,
  "source_job_ids": []
}
```
```

3. **按需派发下游接力任务（可选）**：
   - 若用户明确要求立即让目标 Agent 接手执行（且目标非当前主控自身），调用 `job_submit`：
     - 绑定 `board_item_id: <刚创建的 board id>` 与清晰的 `job_title`
     - 若存在关联任务组，沿用同一 `group_id`
     - 只读接力：CLI Runner（`codex_run` / `dsh_run` / `agy_run` / `claude_run`）传 `sandbox: "read-only"`；`codex_review` 和 `llm_run` 不要传 `sandbox`（按其各自 schema）。代码修改接力用 `sandbox: "workspace-write"` + `worktree: true`（写任务不要设 `on_success: "mark_done"`）。
   - 若用户只要求“先交接留存，待我切换宿主后继续”，则发布完 Board 交接帖后直接返回 `board_item_id` 与简明交接摘要即可。
