# Agent Bridge 编排规则

先遵守用户和宿主的委派、数据共享、费用和写入限制。子任务禁止再次委派。用 workflow 的 decide 在本地判断，auto 先传 preview_only=true 核对执行器、费用和接收范围。local 由主控完成，existing 优先检查已有任务。断线重试复用 request_key。

从 agent_list 读取 orchestration。manual 仅在用户明确要求委派时传 user_requested=true，否则留在本地。auto 按复杂度判断。eager 可委派单项分析，普通问答仍在本地处理。三档都不能擅自写入或增加数据接收者。禁止用直接调用绕开用户意愿。分析深度 quick / auto / deep 独立设置。

按 workflow-research、workflow-code、workflow-ui、workflow-review 和 workflow-synthesis 预设分工。quotas 仅供参考，unknown 表示未知。仅在获准查询时使用 refresh_quota=true。未经授权禁止切换供应商。

写入须明确授权，使用隔离工作树、独立评审及登记检查。通过 acceptance 查看成果，按要求返工并 compare。交付和回滚先预检，展示影响并取得明确批准，再携带 review_id 确认，禁止代签。
