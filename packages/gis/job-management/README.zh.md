# GIS 作业管理

本包通过 `ctx.gis.job_view` 将原生 `ctx.jobs` 记录投影给宿主 UI；不注册模型工具，也不拥有执行、调度、存储或取消机制。

每次调用都需要 Agent 上下文，并验证传入 Session 是该 Agent 的精确存活 Session；原生 Registry 继续执行作业所有权校验。`list(session, filter, pageSize, cursor)` 支持 `all`、`running`、`terminal`。游标不透明且最多 2048 字符，绑定 Session、过滤器、页大小和当前 Registry 快照；任意 Registry 事件都会使其失效。

`cancel(session, jobId, reason)` 返回原生 `requested` 或 `already-finished`。取消请求后仍显示 `stopping`，直到 producer settlement。原生 Registry 是进程内实现，当前没有持久历史查询接口，因此重启后缺失的记录不会出现在列表中，未知 id 的取消会被拒绝。本最小切片不会伪造 `unknown` 或 `reconcile_required` 终态。

原生 JobView 尚无预算或成果引用关联。可选 `jobViewMetadata` resolver 仅用于提供明确关联；预算必须标注 `enforced` 或 `advisory`。缺少明确关联时省略字段。没有原生 JobId 的前台 GIS Tool 调用不是后台作业，不能通过本服务取消。
