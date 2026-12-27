---
name: teamwork
description: >-
  Run a structured delivery-oriented multi-agent collaboration workflow via
  `agent-bridge`: Orchestrator plans, an isolated-Worktree coder implements, a
  heterogeneous read-only reviewer inspects the real Worktree changes, at most
  1 bounded auto-rework round runs on confirmed P0/P1 findings, and delivery
  stops at the Delivery Console awaiting human verification and approval. Use
  when the user invokes `/teamwork` for end-to-end feature or bugfix delivery.
---

# `/teamwork` — 交付型多 Agent 闭环协作（规划 → 隔离实现 → 异构实审 → 交付台待审）

面向功能开发、缺陷修复与重构的规范化多 Agent 交付协作：严格区分 **实现（Implementation）**、**评审（Review）**、**验证（Verification）** 三态，默认停在交付台等待人工确认，绝不静默合入未验证代码。

## 1. 阶段 1：主控规划与分组
1. 明确需求边界、受影响文件、验收标准与可运行的验证命令（如 `npm test` / `tsc --noEmit`）。
2. 调用 `model_list({ include_unavailable: false })` 选择异构分工：
   - **编码 Agent（Coder）**：选择支持 `worktree: true` 与文件修改的可用执行器（如 `codex_run`，支持 `reasoning_effort: "high"`）。
   - **评审 Agent（Reviewer）**：选择与编码 Agent **异构**的只读执行器（如 `dsh_run` 或 `claude_run`，遵守 `reasoningControl` 诚实规则，不伪造不支持的思考强度）。
3. 创建统一语义 `group_id`（例如 `grp-teamwork-<topic>-<YYYYMMDD-HHmmss>`），并可选创建关联协同板 `board_post(kind="task")` 记录目标与验收标准。

## 2. 阶段 2：隔离 Worktree 编码实现
1. 通过 `job_submit` 派发编码任务：
   - **必须**使用 `sandbox: "workspace-write"` + `worktree: true` + 清晰 `job_title`（如 `Teamwork · 编码实现 <topic>`）+ 绑定 `group_id`。
   - 提示词明确写出改动范围、边界条件、需要自测的命令以及禁止越权修改的范围。
2. 调用 `job_wait({ group_id, mode: "all" })` 等待完成，并严格检查 `conditionMet`、`finished`、`pending`、`missing`：
   - 若 `waitExpired: true` 或 `pending` 仍有运行中任务，必须对剩余 `pending` 任务继续循环调用 `job_wait`（或明确向用户报告尚未终态，**严禁**跳过等待进入下一阶段）；
   - 确认进入终态后再检查 `job_status` / `worktree_inspect`：
   - 确认 `worktreePath` 存在、改动文件符合预期、无暂存区与工作区分歧；
   - 若编码失败/超时，检查 `diagnostic` 决定 `job_resume` 或向用户报告阻断原因。

## 3. 阶段 3：异构只读实审 Worktree 产物
1. **严禁**只把截断的 Diff 粘贴给评审 Agent。
2. 派发异构评审 Agent（同 `group_id`、`sandbox: "read-only"`、`cwd: <worktreePath>`，如 `Teamwork · 异构代码实审`），要求其直接检查受管 Worktree 内的真实文件与 `git diff`，按 `P0 / P1 / P2` 分级列出有文件/行号证据的问题，并区分：
   - 已核实的缺陷
   - 尚未运行或未验证的测试项
3. 若评审单方失败或超时，明确向用户报告**评审覆盖缺口**，不得把“评审未完成”当成“评审通过”。

## 4. 阶段 4：受限返工（最多 1 轮）
- **仅当**异构评审发现经主控复核确认的 **P0 / P1 实质缺陷** 时，通过 `job_resume` 在原 Worktree 内发起 **最多 1 轮** 定向返工，并在返工后复查关键改动。
- 若仍存在重大争议或架构分歧，**停止自动循环**，将分歧透明呈报给用户决策。

## 5. 阶段 5：三态诚实汇报并停在交付台（严禁自动合入）
1. **不要**在未经用户确认或未执行真实测试的情况下调用 `worktree_apply(dry_run=false)`。
2. 向用户呈现清晰的三态交付报告（附 `group_id`、`worktreePath` 与可点击文件链接）：
   - **实现状态（Implementation）**：编码 Job ID、改动文件列表、是否经历返工。
   - **评审状态（Review）**：异构评审 Job ID、已修复的 P0/P1、残留 P2 或分歧项、是否存在覆盖缺口。
   - **验证状态（Verification）**：诚实区分 **实际执行通过的命令** 与 **尚未经 Bridge 自动验证** 的部分，严禁把 Agent 自述等同于实测验证。
   - **交付操作指引**：提示用户打开 `bridge_monitor` **交付台** 审阅 Diff，决定合入、打回或清理 Worktree。
