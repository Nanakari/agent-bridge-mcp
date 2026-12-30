# 配置编排和额度查询

将所需字段合并到现有的 `bridge.config.json`，保留原来的安全策略与模型设置。用 `agent-bridge doctor` 核对配置文件路径。已有流程按原策略恢复，改变编排策略会改变上下文摘要，建议等已有流程结束再调整。

```json
{
  "orchestration": {
    "dispatchMode": "auto",
    "defaultDepth": "auto",
    "workflowTargets": []
  },
  "presets": {
    "workflow-research": { "target": "dsh_run" },
    "workflow-ui": { "target": "agy_run" }
  }
}
```

| 偏好 | 行为 |
| --- | --- |
| manual | 未提供明确委派标记时，decide 和 auto 留在本地，start 拒绝启动。preview 可以查看计划。 |
| auto（默认） | 依据目标复杂度和可拆分程度判断。 |
| eager | 对检查、评审、调研等单项分析也建议委派。普通问答、显式本地要求、调用深度和预算限制仍有效。 |

只有用户明确要求委派时，才在 MCP 传 `user_requested: true`，CLI 使用 `--user-requested`。这是调用方声明，不能作为人工审批凭证。派单偏好约束 Workflow 新建流程和 auto 接续。既有任务的控制、直接工具调用和 job_submit 仍按各自权限执行，宿主也须遵循用户的委派限制。

`defaultDepth` 支持 quick、auto 和 deep。请求中的 mode 优先，显式 briefs 决定分工。角色偏好沿用 workflow-code、workflow-ui、workflow-research、workflow-review 和 workflow-synthesis。允许写入仍需显式 write、独立工作树、评审与登记检查。交付和回滚继续使用预检与确认。

```powershell
node bin/agent-bridge.mjs workflow decide "检查日志" --cwd D:/projects/demo
node bin/agent-bridge.mjs workflow preview "并行审查项目" --mode quick --cwd D:/projects/demo
node bin/agent-bridge.mjs models --adapter codex --refresh-quota --json
```

## 查看额度

MCP 的 agent_list、model_list 和 bridge_status 返回按适配器 ID 索引的 `quotas` 和当前 `orchestration`。默认只读缓存。需要联网时显式传 `refresh_quota: true`。模型目录的 refresh 与额度查询相互独立。在 MCP Monitor 模型目录点击“查询 Codex 额度”。独立只读 Web Monitor 仅展示缓存。

目前仅通过本机 Codex CLI 的 [account/rateLimits/read](https://developers.openai.com/codex/app-server/) 查询 Codex 账户窗口。无需向 Bridge 提供密钥。窗口长度为分钟，resetsAt 是 Unix 秒，checkedAt 是 Unix 毫秒。成功快照有效期最多五分钟，窗口重置后立即失效。失败信息缓存一分钟。切换同一 CODEX_HOME 的账号后应主动刷新。查询只保存窗口数字、时间与标准状态，不保存账号详情或原始应答。

- ok 表示已报告的窗口还有余量，exhausted 表示至少一个窗口已耗尽。
- unknown 表示不支持、未查询、已失效、禁用或查询失败。查看 reason 获取原因。
- 额度不改变可用性、派单、重试或预算，不自动切换服务商。

## 接入受信任的无头 CLI

在仓库外保存 `reader.headless.json`。下例假定本机已有只读包装程序，可从标准输入接收完整提示词，输出 OpenCode 风格的 JSONL。路径是示例，不能直接把具备写权限的程序标成只读。

```json
{
  "executable": "D:/tools/readonly-reader.exe",
  "args": ["run", "--format", "json"],
  "parser": "opencode",
  "isolation": "external-read-only"
}
```

Bridge 不提供操作系统沙箱。应在隔离环境中先验证包装程序拒绝文件修改、越界读写和未经许可的命令。配置中的 isolation 是操作者声明，探活结果始终披露 isolationVerified=false。只使用绝对路径和固定参数，不经 Shell，不在参数中保存密钥。通用适配器只传递基本路径、临时目录、语言和调用深度等环境变量。包装程序仍可能访问当前用户的文件和登录状态。SHA-256 固定的是 JSON 文件，程序本身及其更新仍需单独审核。

用 `Get-FileHash -Algorithm SHA256 D:/tools/reader.headless.json` 计算摘要，替换示例值。合并配置并重启相关 MCP 进程。

```json
{
  "pluginAdapters": [
    { "id": "reader", "entry": "D:/tools/reader.headless.json", "integrity": "sha256:替换为64位十六进制摘要" }
  ],
  "orchestration": { "workflowTargets": ["reader_run"] },
  "presets": { "workflow-research": { "target": "reader_run" } }
}
```

- 先仅注册插件，检查 agent_list 和直接调用结果。确认后才把工具名加入 workflowTargets。入选后可以接收只读任务及汇总输入，预览可核对接收者。
- text 读取标准输出。jsonl 逐行读取 `{"text":"片段"}`。opencode 读取 `{"type":"text","part":{"text":"片段"}}`，并识别常见步骤事件。格式错误、错误事件、非零退出码、超时、空结果或输出超限均失败。当前为单次任务，不支持续聊、动态选模或写入。
- 既有 JS 插件需声明 capabilities.workflowReadOnly 与 capabilities.budgetEnforced 为 true，接受 prompt、cwd、timeout_sec 和包含 read-only 的 sandbox 枚举。Bridge 信任本地插件代码。开发流程的写入、审查和返工仍限原生执行器。
- 配置变更后先用 workflow preview 和单独的测试仓库验证。未指定 workflowTargets 时不扩大默认派单范围。

## 维护规则

编辑仓库根目录的 [ORCHESTRATION.md](../ORCHESTRATION.md) 后运行 `npm run sync:rules`。该命令同步 MCP 握手说明及 workflow、agent-bridge-collab 两个仓库内的 Skill。用 `node bin/sync-orchestration.mjs --check` 检查漂移，npm test 也会执行检查。已安装到宿主的副本需按原安装方式同步。配置文件和本机身份信息不会写进规则。
