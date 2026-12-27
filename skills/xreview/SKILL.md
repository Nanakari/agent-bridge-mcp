---
name: xreview
description: >-
  Run an independent multi-agent parallel code review (e.g., Codex + DSH) in a
  shared `group_id` via `agent-bridge`, wait for all reviewers with `job_wait`,
  handle partial timeouts/failures with structured diagnostics and coverage-gap
  reporting, and synthesize consensus, disagreements, and verified findings.
  Use when the user invokes `/xreview`.
---

# `/xreview` — 多 Agent 独立并行交叉评审

使用至少两个不同执行器对同一代码范围进行**第一轮独立只读评审**，避免互相诱导，再由主控核实汇总；当单方超时或模型网关异常时，保留另一方完整评审并给出可执行的异常恢复方案。

## 执行步骤

1. **固定审查范围、任务组与可用评审者**：
   - 明确当前工作区 `cwd` 和审查对象（默认当前未提交改动 / 最近提交，或用户指定的分支/文件/主题）。
   - 生成唯一任务组 ID：`group_id = "grp-xreview-<YYYYMMDD-HHmmss>"`。
   - 调用 `model_list(capability="review")` 确认对当前调用者可调用的评审执行器，避开自调用限制：
     - **Antigravity 主控**：默认 **Codex** + **DSH**。
     - **Codex 主控**：默认 **Antigravity (`agy_run`)** + **DSH**。
     - **DSH 主控**：默认 **Codex** + **Antigravity (`agy_run`)**。
     - 若可用独立执行器不足 2 个，明确向用户说明缺口（可改用同一执行器的两个不同模型，或单评审 + 主控复核）。

2. **并行派发独立只读任务（严禁写操作）**：
   - 使用 `job_submit` 并行提交，所有任务绑定同一 `group_id`、清晰 `job_title` 与稳定 `idempotency_key`（**幂等重试时务必复用原 `group_id` 与 `job_title`**）：
     - **`codex_review`**（针对 Git diff/base）：原生只读，**不要传 `sandbox`**；可传 `title`（传给 Codex 原生 `--title`）与顶层 `job_title`。
     - **`codex_run` / `dsh_run` / `agy_run` / `claude_run`**：显式传 `sandbox: "read-only"` 与相同的审查范围说明。

3. **汇聚等待、部分失败诊断与覆盖缺口兜底**：
   - 调用 `job_wait(group_id=..., mode="all", wait_sec=120)`；若 `waitExpired: true`，可先读取已完成方的结果并询问用户是否继续等待仍在运行的一方（切勿擅自取消仍在运行的评审任务）。
   - 对已成功方调用 `job_result({ job_id, offset: 0, limit: 24000 })` 读取报告；若 `hasMore: true`，继续以 `offset: nextOffset` 分页拉取完整评审正文。
   - **若任意一方失败、超时、中断或网关异常**：
     1. 调用 `job_status(job_id)` 检查结构化 `diagnostic`（明确区分本地 CLI 未启动、模型网关超时、限流/鉴权失败、执行超时）。
     2. **绝不丢弃另一方已完成的评审成果**——立即呈现已完成方的全部高价值发现，并单独列出 **覆盖缺口说明**（缺失评审者、诊断根因、会话是否保留）与 **下一步恢复选项**：
        - 若 `diagnostic.facts.sessionPreserved` 为真：建议 `job_resume(job_id, ...)` 续跑补齐。
        - 若属 `model_network_timeout` / `rate_limited` / `auth_error`：建议调用 `model_list(capability="review")` 更换备用模型补跑。
        - 或由主控自行补位复核高风险改动并明确标注。

4. **主控核实与结构化输出**：
   - 对关键高危问题做必要的本地源码核实，最终输出统一对比表：

| 问题与位置 | 评审者 A | 评审者 B | 主控核实与建议 |
| :--- | :--- | :--- | :--- |
| ... | 发现 / 未提及 / 缺失(见缺口) | 发现 / 存疑 / 缺失(见缺口) | 已确认 / 误报 / 待验证 |

   - 若两边存在重大分歧，询问用户是否发起第二轮定向复核（不自动多轮辩论烧 Token）。
   - 若评审发现需跨会话跟踪修复的阻塞项，可按需用 `board_post(kind="review", ...)` 附带 `<!-- agent-bridge:handoff:v1 -->` 结构化交接块留存。
