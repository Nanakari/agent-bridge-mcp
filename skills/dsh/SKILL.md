---
name: dsh
description: >-
  Quickly delegate a task to local DeepSeek Harness (DSH) and its imported
  third-party subscription models via `agent-bridge` (`dsh_run`). Use when the
  user invokes `/dsh` to run analysis, research, review, or isolated edits with
  DSH or a configured `@preset` alias.
---

# `/dsh` — 快速委派任务给 DeepSeek Harness (DSH)

将用户指令通过 `agent-bridge` 的 `dsh_run` 安全委派给本地 DSH（支持 DSH 中导入的任意第三方订阅模型与 `@preset` 别名）。

## 默认行为与安全红线
- **工作区**：明确传入当前活动工作区绝对路径 `cwd`（绝不依赖 MCP Server 进程默认目录）。
- **权限默认只读**：默认使用 `sandbox: "read-only"`。**严禁仅因为用户文案里出现 `fix`、`修复`、`改一下` 就自动提权到 `workspace-write`。**
- **显式修改任务**：仅当用户明确要求 DSH 直接改代码时，才使用 `sandbox: "workspace-write"` 且**必须同时传 `worktree: true`**，并在回复中明确告知隔离分支与目录。
- **任务标题**：始终传简短清晰且不含敏感信息的 `job_title`（≤ 60 字），便于在 Monitor 中一眼辨识。

## 模型与 Provider 解析步骤
1. **使用 `@preset` 别名**（如 `/dsh @fast ...`）：直接传 `model: "@fast"`，无需重复传 `provider`（由 Bridge 校验并静态展开）。
2. **显式指定 Provider + 模型**：分别传入 `provider`（如 `aliyun-bailian`、`cumt`）与 `model`（如 `qwen4-max`、`glm-5.4`），切勿把 Provider 名塞进 `model` 字段。
3. **只给了模型名未给 Provider**：可直接传 `model`；若在 DSH 目录中唯一匹配，Bridge 会自动反查对应 Provider。若同名模型存在于多个 Provider 且默认 Provider 不在匹配集合内，Bridge 会返回 `AMBIGUOUS_MODEL`——此时先调 `model_list(adapter="dsh")` 核实并让用户或上下文明确 `provider`。
4. **未指定模型**：不传 `model`/`provider`，由 Bridge 在提交瞬间冻结 DSH 当前桌面默认配置（杜绝中途漂移）。

## 输出格式
- 启动前或返回结果中，简明注明：`模型（Provider / Model）`、`项目目录`、`权限模式`、`Job ID`。
- 若任务升入后台（`promoted: true`），给出 `jobId` 并提示可通过 `bridge_monitor` 查看进度或继续等待。
