---
name: parallel
description: >-
  Decompose a request into 2+ independent subtasks, create a shared `group_id`
  with readable `job_title`s, dispatch them in parallel across eligible agents
  via `agent-bridge`, wait with `job_wait`, and synthesize results while
  preserving disagreements and handling partial failures. Use when the user
  invokes `/parallel`.
---

# `/parallel` — 一键多 Agent 并行分工与结果汇聚

将复杂任务拆分为 2 个及以上相互独立的子任务，在同一个 `group_id` 下并行派发给不同执行器，统一等待并汇总成果（保留分歧与异常处理）。

## 执行步骤

1. **确认范围、可用执行器与分组元数据**：
   - 明确当前工作区 `cwd` 和拆分的子任务清单（默认 2–4 个独立子任务，避免过度切碎）。
   - 生成唯一语义任务组 ID：`group_id = "grp-parallel-<YYYYMMDD-HHmmss>"`。
   - 调用 `model_list`（默认 `refresh: false`）确认对当前主控可用的执行器与模型（自动避开自调用限制）：
     - 调研/大上下文分析优先 **DSH**；代码实现/测试/评审优先 **Codex**；架构推理/跨文件编辑可按调用方搭配 **Antigravity (`agy_run`)** 或 **Claude (`claude_run`)**。
   - 若本次协作需要跨会话追踪或后续接力，可选先调用 `board_post({ title: "<协作总览标题>", content: "<目标与拆分说明>", kind: "task", to: "all", workspace: cwd })` 创建总览事项（`title` 与 `content` 为必填字段；不强制，避免无意义噪声）。

2. **并行提交子任务（严守安全边界）**：
   - 使用 `job_submit` 并行提交全部子任务，**所有子任务必须携带**：
     - 同一个 `group_id`
     - 清晰、简短、不含敏感信息的 `job_title`（例如 `"调研 Monitor 轮询性能"`、`"审查 SQLite 迁移兼容性"`）
     - 稳定的 `idempotency_key`（若后续幂等重试，**必须复用原 `group_id` 和 `job_title`**，防止 `IDEMPOTENCY_CONFLICT`）
   - **只读子任务**：CLI 执行器（`codex_run` / `dsh_run` / `agy_run` / `claude_run`）显式传 `sandbox: "read-only"`；`codex_review` 原生只读且 `llm_run` 为纯模型接口，两者均**不要传 `sandbox`**。
   - **代码写入子任务**：必须显式传 `sandbox: "workspace-write"` 且 `worktree: true`，严格避免多个 Agent 并发修改同一工作目录；并且不要对写任务设置 `on_success: "mark_done"`。

3. **单次汇聚等待（严禁轮询烧 Token）**：
   - 调用 `job_wait(group_id=..., mode="all", wait_sec=120)` 统一等待。
   - 若返回 `waitExpired: true`：从 `pending` 数组提取 `pending.map(j => j.jobId)`，向用户汇报已完成与仍在执行的任务清单，询问是否继续调用 `job_wait({ job_ids: pending.map(j => j.jobId), mode: "all", wait_sec: 120 })` 或先处理已完成的成果（绝不擅自取消仍在运行的后台任务）。

4. **读取成果、部分失败兜底与结构化汇总**：
   - 对成功的任务调用 `job_result({ job_id, offset: 0, limit: 24000 })` 读取输出；若返回 `hasMore: true`，按 `offset: nextOffset` 循环读取完整正文，避免遗漏尾部结论。对有 Worktree 的写任务提示可在 Monitor 交付台或通过 `worktree_inspect` 审阅（**明确说明“执行成功 ≠ 已经 Bridge 自动验证”**）。
   - 若部分子任务失败、超时或中断：
     - 调用 `job_status(job_id)` 读取 `diagnostic` 根因与事实清单（本地 CLI、模型服务、会话保留、代码变更）。
     - **保留并呈现全部已成功子任务的完整成果**，单独标注失败子任务的覆盖缺口与可用恢复动作（`job_resume` 续聊 / 换模型重试 / 查看诊断）。
   - 最终输出统一汇总结构：
     - **任务组概览**：`group_id`、各子任务执行器/状态/耗时。
     - **核心共识与合并结论**。
     - **分歧与风险点**（如有，不强行抹平）。
     - **下一步建议动作**（待审阅 Worktree、待恢复失败任务或后续交接）。
