---
name: boost
description: >-
  Run a bounded multi-model deep analysis via `agent-bridge`: dispatch 2
  heterogeneous models in parallel under one `group_id`, verify key claims
  against real workspace files, optionally run at most 1 cross-critique round on
  critical disagreement, and synthesize Consensus, Disagreements, Verified Facts,
  Open Assumptions, and Recommended Action. Use when the user invokes `/boost`
  for high-stakes architecture, debugging, or design decisions.
---

# `/boost` — 多模型并行深度分析与交叉核验

面向高价值架构决策、疑难排障、方案权衡与安全/性能评审的轻量化多模型协作编排：并行独立分析 + 主控事实核查 + 严格限轮的交叉复核。

## 1. 选型与分组准备
1. 调用 `model_list({ include_unavailable: false })`（默认 `refresh: false`）查看当前 `callable: true` 的异构模型与 `@preset`。
2. 选择 **2 个异构执行器/模型**（避免与当前主控自调用；优先组合如 `codex_run` + `dsh_run`，或用户明确指定的两个模型/预设）：
   - 对支持 `reasoningControl.supported: true` 的执行器（如 `codex_run`、`agy_run`），默认设置 `deep` 强度（`reasoning_effort: "high"` / `effort: "high"`，用户要求极限深度时可用 `max`）。
   - 对 `reasoningControl.supported: false` 的执行器（如 `dsh_run`、`claude_run`、`llm_run`），明确按默认强度运行，不伪造思考强度参数。
3. 生成统一的语义化 `group_id`（如 `grp-boost-<topic>-<YYYYMMDD-HHmmss>`）。

## 2. 并行独立分析（Read-Only）
1. 通过 `job_submit` **并行**派发 2 个独立分析任务到同一个 `group_id`：
   - CLI runner 统一使用 `sandbox: "read-only"`（`codex_review` 与 `llm_run` 不传 `sandbox`）。
   - 每个任务配备可读 `job_title`（例如 `Boost · Codex 架构与风险分析`、`Boost · DSH 独立视角分析`）。
   - 提示词要求每个模型独立给出：核心结论、引用的具体文件/行号证据、主要风险与边界条件、隐含假设。
   - **不要**把模型 A 的结论提前喂给模型 B，保持第一轮视角独立。
2. 若当前客户端提供 `bridge_monitor`，派单后调用一次 `bridge_monitor({ group_id })` 展示整组动态。调用 `job_wait({ group_id, mode: "all" })` 等待完成，并严格核查返回的 `conditionMet`、`finished`、`pending` 与 `missing`：
   - 若 `waitExpired: true` 或 `pending` 非空，**严禁**把超时等待当成任务已完成，必须用剩余 `pending` 的 `job_ids` 继续循环调用 `job_wait`（或明确向用户报告仍在运行的任务 ID 与进度，待其进入终态后再汇总）；
   - 确认进入终态后，再调用 `job_result` 读取各任务完整输出。
3. 若其中一个模型超时/失败：
   - 调用 `job_status` 读取结构化 `diagnostic`，**保留**成功模型的结果，严禁丢弃有效成果；
   - 在最终报告中显式标注覆盖缺口与可用恢复选项（如 `job_resume` 或换模型补跑）。

## 3. 主控事实核验（强制）
在综合结论之前，主控 Agent **必须亲自核查**两个模型引用的关键文件路径、函数签名、配置项或错误日志，区分：
- **已核实事实**：主控已直接读文件或跑只读检查确认；
- **未证实假设**：模型推断但尚未在代码/环境中验证的断言。

## 4. 可选交叉复核（严格 ≤ 1 轮）
仅当同时满足以下条件之一时，才允许追加 **最多 1 轮** 定向交叉复核（通过 `job_resume` 或同 `group_id` 轻量跟进）：
- 两个模型在核心架构/根因结论上存在**关键实质分歧**；或
- 用户明确要求进行一轮互相挑刺/交叉评审。

否则直接收敛，不做无意义的多轮辩论。

## 5. 输出格式（固定五段结构）
向用户输出简洁清晰的中文综合报告（附可点击 `file:///` 链接与 `group_id`）：
1. **共识结论（Consensus）**：双方一致且不违背事实的核心结论。
2. **关键分歧（Disagreements）**：各自立场与依据（严禁为了表面一致强行抹平分歧）。
3. **主控核实事实（Verified Facts）**：主控直接查证过的代码/日志/测试证据。
4. **未证实假设与覆盖缺口（Open Assumptions & Coverage Gaps）**：待验证前提，及任何失败/超时模型的覆盖说明。
5. **推荐下一步动作（Recommended Action）**：明确、可执行、低风险的落地步骤（若需改代码，说明建议由谁在独立 Worktree 实施）。
