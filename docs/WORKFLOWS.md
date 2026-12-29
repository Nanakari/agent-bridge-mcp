# v1.19 工作流使用与恢复

## 升级
在所有客户端停止旧版 Bridge、后台 Worker 和旧 Monitor 后备份数据目录，再使用新版。默认位置为 Windows 的 `%LOCALAPPDATA%\AgentBridge`。首次以可写方式打开数据库时，会在迁移事务中添加两张表并将 SQLite 版本从 15 升至 16。旧版不能重新打开 v16 库。观察模式不会迁移。回退时用备份和旧版成套恢复。

## v1.19 成果验收、返工与安全交付

适用于 v1.19 新建的开发流程。可写连接在 v16 库中按需创建 workflow_acceptance、workflow_continuations 和 workflow_previews 表，分别保存验收记录、续接请求和短期交付预检。重连 MCP 并重新打开 Monitor 后，在交付台查看每个版本。独立 Web Monitor 只读，操作入口在 MCP App、workflow 工具和 CLI。沿用发起工作流时的调用者、配置、权限和数据目录。旧流程不补造验收证据。

### 选择项目检查

在仓库根目录执行 `agent-bridge workflow discover`，或指定 `--cwd D:/projects/demo`。此步骤仅查看文件名与 package.json，不运行项目命令。候选项包括 npm 的 test、typecheck、build、lint、test:e2e，Node 测试、pytest，以及根目录 Markdown 链接和 JSON/JSONL 基本检查。项目所有者在数据目录下的 workflow-checks.json 登记实际要运行的项目，示例如下。

```json
{
  "demo": {
    "repo": "D:/projects/demo",
    "checks": ["node-test", "json"],
    "trustedProcess": true
  }
}
```

仅对可信项目和候选代码开启 trustedProcess。进程类检查会以当前用户权限运行，包括候选版本中的测试与 npm 脚本。静态检查无需此开关。也可沿用下文的外部脚本配置。检查在临时副本内执行，不会自动安装依赖。测试命令退出成功但未识别到通过计数时判为未知。需要特定依赖、严格计数或自定义判据时使用外部脚本。

### 查看与返工

以下为独立的 PowerShell 示例，替换流程编号后按需执行。

```powershell
$id = "wf-..."
agent-bridge workflow acceptance $id
agent-bridge workflow hold $id
agent-bridge workflow release $id
agent-bridge workflow rework $id --note "修正登录提示，保留现有接口" --scope "ui/src,ui/tests" --request-key login-copy-2 --confirm
$next = "wf-..."  # 返工返回的新 runId
agent-bridge workflow wait $next --wait-sec 60
agent-bridge workflow compare $next
agent-bridge workflow acceptance $next
```

- ready 表示独立评审和登记检查已通过，可进行预检。manual 要求检查未确认项或解除暂存。blocked 阻止交付。status 是原始执行状态。查询 status、wait、list 时优先读 currentStatus，报告的 headline 和 nextAction 随交付进展更新。held 已暂存，revised 已有新版（用 report.nextRunId 查看），applied 已交付，rolled_back 已回滚。工作流详情以 acceptance 的 state 和 snapshotCurrent 为准。暂存仅冻结交付，不改变 Git 暂存区。
- 返工在同一隔离工作树续接原写会话，沿用原任务组和预算。旧版本归档并停止交付。新版本重新评审和检查。scope 限制相对上版允许变化的文件或目录，使用相对路径和正斜杠，不支持通配符。超范围会阻止交付。被拒绝的改动不会随下一轮返工变为合法基线。检查 acceptance 返回的 reason 和 corrections，先恢复越界文件到原先允许的内容。若无法恢复，请在干净基线上另起任务。
- 只要上版部分文件时，将 --scope 换为 `--files "ui/a.ts,ui/b.ts"`。MCP 使用 keep 数组。指定上版变更文件的严格子集。执行器恢复其他文件，Bridge 核对保留文件的内容和路径，再对新版完整验收。没有直接挑选未经复验补丁的入口。
- compare 展示两版相对原始基线的差异，每版最多 16000 字节，省略二进制正文并过滤常见凭据。差异仍可能含敏感内容。返工和交付时会把可逆补丁原文保存在本机 SQLite，单版上限 64 MiB。妥善保护数据目录及备份。

### 确认交付与回滚

若进程在写入期间退出，currentStatus 会显示 applying 或 rolling_back。确认操作已结束，等待失效锁释放后，使用原调用者和配置运行 `agent-bridge workflow recover <run_id>`。进程异常退出后工作树锁有 5 分钟保护期。恢复仅核对 Git 和归档并更新记录。目标完整匹配时记录实际状态，部分写入、额外修改或暂存区变化时保留现场，需人工核对。后续交付或回滚需重新预检。

```powershell
agent-bridge workflow deliver $next
# 核对目标、文件和预检结果，经明确确认后执行
agent-bridge workflow deliver $next --confirm --review-id "<交付预检返回的 reviewId>"

# 如需撤回本次未提交的补丁，另做一次预检
agent-bridge workflow rollback $next
agent-bridge workflow rollback $next --confirm --review-id "<回滚预检返回的 reviewId>"
```

workflow deliver 的预检结果在相同调用身份、策略及数据目录下可跨 CLI 和 MCP 进程使用。每个版本仅最新一次有效，5 分钟内限确认一次。确认失败、重新暂存或预检过期时，先排除原因再重新预检。预检凭据不能替代人工审批。Monitor 的独立交付按钮仍使用面板自身的预检。

交付只应用单份补丁，保留 Git 提交历史。候选、基线、目标分支、检查配置或权限变化时需重新核对。require_human 策略下，人工在可信终端按预检的 cliApproveCommand 签发一次性审批。可在交付台输入令牌或仅向交付进程提供 AGENT_BRIDGE_APPROVAL_TOKEN，切勿保存到配置、聊天或日志。回滚的确认在此策略下限本机顶层 CLI。回滚预检凭据有效期 10 分钟，只有最新一次预检有效。匹配的凭据在确认时即被消费。若目标发生变化导致确认失败，即使手工还原了现场也需再次预检。已提交、已暂存、切换分支、后续改动、归档校验失败或工作树已清理时会拒绝回滚，不会强制重置。

## v1.18 自动判断与后台执行

重连 MCP 后，主控助手可以在用户授权范围内使用 [workflow 技能](../skills/workflow/SKILL.md)。已有客户端若仍然只列出 start 和 preview，请重新连接服务并加载新版技能。

```powershell
$entry = "D:/Antigravity/task/agent-bridge-mcp/bin/agent-bridge.mjs"
$repo = "D:/projects/demo"
node $entry workflow decide "解释一下这个函数" --cwd $repo
$goal = "排查这个项目跨模块的并发问题，核对测试缺口"
node $entry workflow auto $goal --cwd $repo --dry-run
$key = [guid]::NewGuid().ToString()
$run = node $entry workflow auto $goal --cwd $repo --async --request-key $key | ConvertFrom-Json
node $entry workflow progress $run.runId
node $entry workflow update $run.runId --note "汇总中请单独列出尚未验证的假设"
node $entry workflow wait $run.runId --wait-sec 45
```

### 选择处理方式

- decide 用本机规则检查目标、复杂度、调用深度和任务组剩余容量上限，无模型费用。auto 可直接执行。MCP 使用 `preview_only: true` 或 CLI 加 `--dry-run` 先核对。local 表示由当前助手自行完成，CLI 只返回建议。显式 `--local` 或 `delegate:false` 不派单。模型调用数为计划估计，最大调用数含允许的重试和切换。
- 提到继续工作时只匹配同项目、相同调用者与策略的流程。明确请求继续且仅有一个可接续的只读流程时 auto 复用原编号。成功接续时用 request_key 绑定首次选中的编号。断线重发同一键、相同参数时返回原流程，其他任务不会被恢复。只有新的接续请求才换键。写入流程或多个候选需显式按 run_id 选择。普通自动分工不会将自然语言中的修改动词当成写入许可。
- 自动生成的只读计划在临时网络错误、限流、超时或确认中断后，默认在原执行器上重试 1 次。用 `--retries 0` 禁止同执行器重试，最多设为 2。首次等待 1.5 秒，限流等待 10 秒，下一次等待翻倍。认证、配额、权限、预算异常和写入流程不走自动重试。即使执行器返回文字和成功退出码，明确报告工具调用被拒的分析也不参与正常汇总。遇到 inspect_permissions 时检查报告中 permission_denied 对应的 Job 和未覆盖范围，保留其余结果，避免自行扩大权限。
- 仅在允许共享任务内容和额外调用时配置备用执行器。例如 `--fallback agy_run,dsh_run` 或 MCP 的 `fallback: ["agy_run","dsh_run"]`，每个节点最多切换一次。计划阶段核对可用性，使用列表中首个符合条件的不同执行器。未配置时不自动跨服务转发失败任务。切换后仍沿用原任务组的预算。
- 单项分析失败时保留其他结果。只要有成功的分析，汇总会明确列出缺失部分，流程最终标记 blocked 和 report.partial。全部分析失败则跳过汇总。汇总任务本身失败时可以从报告中取回各项摘录。手写 DAG 仍严格遵守原依赖关系。

### 查看进度与追加要求

- wait 支持客户端的 MCP progressToken。前台 CLI 将进度打印到标准错误，`--json` 静默等待。progress 返回已结束步骤数、活动步骤、事件和 cursor。下一次传 `--after` 或 MCP 的 after 只取新增事件。Monitor 默认任务动态展示进度、重试状态和汇总入口。
- update 只接受当前调用者对运行中或暂停的只读流程追加约束，最多 5 条，每条最多 1200 个字符。只对尚未派单的步骤（包括等待重试的步骤）生效。已运行或已完成的任务不会重新执行。结果中 pending 列出受影响的步骤。

### 关闭 Monitor 之后

每个新流程由独立后台进程看护。调度器意外退出后，在旧租约失效后最多重新启动两次，由持有租约的调度器接管已绑定的任务。无须打开 Monitor。整台机器重启或看护进程也被停止时，用 scheduler recover 或自行监管 scheduler watch 恢复。不会安装开机服务。

Windows 交互式桌面通过系统自带的 Windows PowerShell 和 NotifyIcon 提交本地提醒。默认 all 提醒成功、受阻、待人工交付。attention 限于受阻和待交付。off 关闭主动提醒，收件箱记录仍保留。可通过 `--notify`、MCP 的 notify 或环境变量 AGENT_BRIDGE_NOTIFY 设置，环境限制优先。系统提醒只包含状态、任务数和流程短编号。notification.state 为 submitted 表示已提交系统，实际显示由桌面会话和通知设置决定。已读项不再补发。其他平台可使用浏览器提醒或收件箱。未打开页面时无法向聊天窗口主动插入消息。

v1.18 在 SQLite v16 中增补 workflow_events 和 workflow_push 两张表，原有任务记录保留。进度和通知只针对新版处理的事件。

## 用一句话启动协作

重新连接新版 MCP 并加载 [workflow 技能](../skills/workflow/SKILL.md) 后，可以直接说“并行分析当前项目的代码和测试风险，汇总结论并在完成后提醒我”。不需要准备计划文件。指定只看分工时仅预览。旧的手写计划仍然可用。

```powershell
$entry = "D:/Antigravity/task/agent-bridge-mcp/bin/agent-bridge.mjs"
$repo = "D:/projects/demo"
$goal = "并行分析登录代码和测试风险，按影响给出修复建议"
node $entry workflow preview $goal --cwd $repo
$key = [guid]::NewGuid().ToString()
$run = node $entry workflow run $goal --cwd $repo --request-key $key --async | ConvertFrom-Json
node $entry workflow wait $run.runId --wait-sec 45
node $entry workflow inbox --cwd $repo
node $entry workflow status $run.runId
# 展示报告后再标为已读
node $entry workflow ack $run.runId
```

省略 `--async` 时，run 会等待流程完成或需要人工处理。加 `--dry-run` 仅预览。MCP 调用示例为

```json
{
  "action": "preview",
  "cwd": "D:/projects/demo",
  "goal": "检查登录模块，重点关注过期会话与测试覆盖",
  "briefs": [
    {"role":"code","task":"追踪会话过期后重试的入口，列出相关文件和调用关系"},
    {"role":"review","task":"独立核对过期边界与并发请求的测试缺口"}
  ]
}
```

把 action 改为 start 并带上新的 `request_key` 即可异步启动。重发同一次请求保持键和参数完全一致。相同调用身份下，复用键且更改输入会报冲突。预览不启动模型，不预留执行器，实际分工以 start 为准。

### 分工与权限

- 客户端技能可根据语义生成 1 至 5 个只读子任务（code、review、research 或 ui）。只给 goal 时，本地按中英文关键词和模板拆分，不额外调用规划模型。`--mode auto` 默认派 1 或 2 个分析任务，quick 固定 1 个，deep 为 3 个。显式 briefs 会取代自动拆分，不能和 quick 同时使用。多个任务完成后才启动汇总。
- 根据角色偏好、本机 CLI 探测、启用状态、调用者和本次计划中的分配次数选择执行器。可配置 `workflow-code`、`workflow-review`、`workflow-research`、`workflow-ui` 和 `workflow-synthesis` 预设。执行器相同时，预览会提示。可用性探测不验证网络、账号或配额。自动只读任务遵循上文的有限重试、授权切换和部分汇总策略。
- 默认只读。开发需要明确 `--write` 或 `write: true`，并要求干净 Git 仓库、独立工作树、不同执行器及已登记检查。唯一匹配的 profile 会自动选中，有多个时用 `--profile`。可选 `--auto-rework` 只允许一次返工。不得在 goal 或 briefs 中传入密钥。

### 获取报告和提醒

- MCP 的 wait 接受 run_id 与 0 至 110 秒的 wait_sec。waitExpired 表示本次等待到期，流程继续运行。attention 表示暂停或调度器租约异常。wait 与 status 返回 report，包括分工、关联 Job、结论摘录、评审与检查、返工次数和下一步。每份上游输入最多 3000 字符，结果摘录最多 2400 字符，完整内容用 job_result 查看。
- 完成、取消、受阻或待交付时，在本机数据库记录一条未读提醒。Monitor 打开时显示提示和最近 6 条提醒，可进入任务组查看汇总。在支持通知的浏览器中可从概览开启工作流桌面提醒。授权后，后台页面每 30 秒尝试刷新当前范围，浏览器休眠或节流可能延迟通知。关闭页面后浏览器不再推送，Windows 原生提醒独立运行。未读项可通过 workflow inbox（最近 20 条）或 bridge_status 的 recovery.workflowNotices 找回。传 cwd 或 workspace 限制项目，省略会查询所有项目。ack 在本机各客户端间共享，不删除报告。
- v1.17 使用 SQLite v16 的附加表 workflow_receipts。首次可写连接自动创建。仅为新版调度器完成的流程生成报告，旧流程仍能查询节点。报告和摘录与工作流一同保留，清理 Job 文件不会清理已保存摘录。

## 只读调研

将下面的示例保存为仓库外的 research.json。将 cwd 换成可访问的绝对路径，确保发起者没有调用自身。

```json
{
  "kind": "research",
  "cwd": "D:/projects/demo",
  "timeout_sec": 300,
  "nodes": [
    {"id": "code", "target": "dsh_run", "task": "列出主要入口和数据流"},
    {"id": "docs", "target": "agy_run", "task": "检查 README 描述的主要接口"},
    {"id": "summary", "target": "dsh_run", "task": "比较两份结果并列出差异", "depends_on": ["code", "docs"]}
  ]
}
```

在 Agent Bridge 根目录使用 Node.js 24 或更新版本执行以下命令。

```powershell
$entry = 'bin/agent-bridge.mjs'
$run = node $entry workflow start ./research.json | ConvertFrom-Json
node $entry workflow status $run.runId
node $entry workflow list
```

MCP 客户端调用 `workflow`，传入 `{"action":"start","plan":...}`。plan 直接使用上述 JSON 对象。其他操作传 `{"action":"status","run_id":"wf-..."}`，列表只需 `{"action":"list"}`。Monitor 选择同名分组查看节点，点击任务查看事件和结果。通过 `job_result` 读取对应 jobId 的完整输出。

- 每个计划允许 1 至 16 个节点，每个节点最多依赖 8 个前置节点。允许 codex_run、dsh_run、agy_run、claude_run，实际可用性遵守现有配置、递归深度和禁止自调用规则。所有只读分支由依赖决定派单时机，执行器共享现有并发上限。
- 每份上游输出最多转交 3000 个字符，截断会标明。避免在任务、结论或评审中包含敏感信息。计划与节点证据持久化到本机 SQLite，完整任务结果仍遵循 Job 的保留规则。若结果被清理，后续依赖会阻断。
- 每次 start 创建新流程。断连后先 list，找回已有编号并查询或恢复。单个节点一旦绑定 Job 就不会重新提交。调用模型可能产生费用。

## 隔离开发与一次返工

开发计划使用干净 Git 仓库的根目录，编码与评审必须使用不同的执行器。下例适合由 Codex 发起，两个执行器均需在本机可用。评审执行器必须能在只读模式下读取实际文件并输出 JSON。遇到权限拒绝时保留原有权限设置，检查失败原因后再安排评审。

```json
{
  "kind": "feature",
  "cwd": "D:/projects/demo",
  "task": "将 answer.mjs 中的 double 修正为返回 n * 2，并保留导出签名",
  "coder": "agy_run",
  "reviewer": "dsh_run",
  "profile": "double",
  "autoRework": true
}
```

### 注册可信检查

项目所有者在 Agent Bridge 数据目录顶层维护 `workflow-checks.json` 和独立的 .mjs 检查文件。两者都必须位于待改项目之外。检查脚本必须是绝对路径，不能由计划直接指定。下例路径仅作示例。

```json
{
  "double": {
    "repo": "D:/projects/demo",
    "script": "C:/Users/example/AppData/Local/AgentBridge/check-double.mjs"
  }
}
```

下面是适用于示例文件的最小静态检查。检查脚本最后一行输出 BRIDGE_CHECK_PASS 且退出码为 0 表示通过，BRIDGE_CHECK_FAIL 与退出码 1 表示已确认的检查失败。其他组合、超时和输出溢出均视为未知。

```js
import fs from "node:fs";
const source = fs.readFileSync("answer.mjs", "utf8").replaceAll(/\s/g, "");
const ok = source === "exportfunctiondouble(n){returnn*2;}";
console.log(ok ? "BRIDGE_CHECK_PASS" : "BRIDGE_CHECK_FAIL");
process.exitCode = ok ? 0 : 1;
```

默认通过 Node 权限参数限制检查脚本的文件读取范围和子进程。项目所有者可在本机配置项中显式设置 `trustedProcess: true`，让可信脚本运行固定的项目测试程序。这会移除 Node 权限限制并允许脚本以当前用户权限执行命令，只适合完全可信的仓库与验证代码。检查脚本应主动判定测试数量、基线问题和环境故障，不能将无测试或环境异常当成成功或可返工缺陷。

检查在临时副本内执行，不包含 Git 元数据、忽略文件或预装依赖。拒绝符号链接等非常规文件及总量超过 256 MiB 的候选版本。运行时间受单次超时、300 秒上限和任务组剩余墙钟时间限制。项目检查在执行器 Job 之外运行，耗时单独计入节点证据。临时副本与 Git Worktree 均不提供系统级进程隔离。

### 判定和交付

1. 写入者在独立工作树修改代码。Bridge 根据基线生成变更清单，包含未跟踪文件。只读评审者按清单检查实际版本并输出严格 JSON，不需要运行 Git 命令。评审报告的 reviewedPaths 必须覆盖清单，unverified 用于记录清单内的覆盖缺口，scopeNotes 用于范围外备注。评审不完整、文件位置无效或版本变化会阻断。
2. 仅显式开启 autoRework、评审有 P0/P1 且登记检查同时失败时，才续接原写会话返工一次。两个信号只能作联合判定，不能保证测试失败与评审问题同源。返工后重新评审和验证。
3. 通过后状态为 `awaiting_delivery`。Monitor 展示历史节点结果。交付前重新执行 workflow status，要求 `snapshotCurrent: true`，并在交付台复查最新差异。工作流不会自动合入、代签审批或清理工作树。独立手动交付仍遵循原有交付策略。
4. `blocked` 保留失败证据和工作树。先检查 reason、节点和关联 Job，再决定人工处理方式。不会无限重试或回退到主仓库写入。

## 暂停、取消与恢复

```powershell
node $entry workflow pause $run.runId
node $entry workflow resume $run.runId
node $entry workflow cancel $run.runId
node $entry workflow recover $run.runId
node $entry scheduler recover
node $entry scheduler watch
```

以上为独立操作示例。暂停会停止后续派单，允许在途工作结束。resume 只对 paused 生效。cancel 会禁止新派单并尝试取消在途任务，无法确认进程退出时需人工检查。

每个进行中的流程由独立的后台调度进程推进，主控退出后仍可继续。每 2 秒续租，30 秒后允许接管。恢复要求发起者、调用深度和策略摘要匹配，换用不同身份不会自动获得原权限。recover 可接管已失去租约的活跃流程，或核对已中断的交付与回滚记录。验证期间中断时会阻断并要求检查，避免重复执行外部命令。

`scheduler recover` 扫描当前调用上下文可接管的流程一次。`scheduler watch` 在前台每 10 秒执行同样的恢复扫描，可配合用户自己的进程监管器。默认不安装系统服务。若电脑重启且没有监管进程，需要重新运行恢复命令。
