---
name: recover
description: >-
  Restore the latest cross-session collaboration state for the current project
  in a single call via `bridge_status({ workspace, include_recovery: true })`,
  summarizing active jobs, resumable failures/timeouts, pending Worktree
  deliveries, blocked/review Board items, and recommended next actions. Use
  when the user invokes `/recover`.
---

# `/recover` — 跨会话项目协作现场恢复

在 IDE 重启、上下文耗尽、切换宿主（Antigravity ↔ Codex ↔ DSH）或隔天继续项目时，用**单次只读聚合查询**快速还原当前项目的未闭环协作现场。

若返回的 recovery.workflowNotices 有未读工作流，优先提示状态及 runId。恢复概览保持只读，不自动标记已读。

## 执行步骤

1. **单次聚合查询项目现场**：
   - 确定当前工作区路径 `cwd`（若用户指定了其他项目路径，则使用用户提供的路径；未指定且无明确工作区时可不传 `workspace` 查全局）。
   - 调用 `bridge_status({ workspace: "<cwd>", include_recovery: true })`。
   - 严禁盲目取消正在后台运行的任务，也严禁在未确认前自动执行 `worktree_apply` 或 `worktree_cleanup`。

2. **呈现清晰的现场恢复总览**：
   基于返回的 `recovery` 字段，按以下层次简明呈现（数量为 0 的项可省略或一行带过）：
   - **项目**：`recovery.projectLabel`（`recovery.workspace`）
   - **现场计数**：
     - `✓` 已完成任务数：`counts.completedJobs`
     - `●` 后台运行中：`counts.activeJobs`（列出 `jobId`、`agentDisplayName`、`title`、当前真实业务状态 `activity.label`）
     - `⚠` 可续聊异常/超时：`counts.resumableJobs`（列出 `jobId`、`title`、失败诊断 `diagnostic.headline`）
     - `○` 待审阅/待交付 Worktree：`counts.pendingDeliveries`（列出 `branch`、`status`、`path`，提醒未经 Bridge 自动验证）
     - `○` 受阻协同板事项 / 待处理评审：`counts.blockedItems` / `counts.pendingReviews`
     - `○` 近期交接（如含 `structuredHandoff`，直接提炼 `goal`、`remaining`、`suggested_next_agent`）

3. **给出优先恢复动作并按用户选择执行**：
   - 直接列出 `recovery.recommendedActions` 中的优先项，询问或按用户意图执行对应操作：
     - **继续运行中观察**：`job_wait` 或 `bridge_monitor` 打开实时面板
     - **恢复超时/失败任务**：`job_resume(job_id, prompt)`（先核对 `diagnostic` 原因）
     - **处理 `cancel_failed` 异常**：`job_cancel(job_id)` 重试确认进程退出
     - **审阅并交付改动**：`worktree_inspect(worktree_path)` → 预检 `worktree_apply(dry_run=true)`
     - **承接交接单**：`board_read(id)` 获取完整上下文后继续执行
   - 若当前项目无任何未闭环现场（全部计数为 0），明确告知“当前项目现场干净，无待恢复任务或未交付工作区”。
