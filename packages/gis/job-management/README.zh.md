# GIS 作业管理

本包通过 `ctx.gis.job_view` 将原生 `ctx.jobs` 记录投影给宿主 UI；不注册模型工具，也不拥有执行、调度、存储或取消机制。

每次调用都需要 Agent 上下文，并验证传入 Session 是该 Agent 的精确存活 Session；原生 Registry 继续执行作业所有权校验。`list(session, filter, pageSize, cursor)` 支持 `all`、`running`、`terminal`。游标不透明且最多 2048 字符，绑定 Session、过滤器、页大小和当前 Registry 快照；任意 Registry 事件都会使其失效。

`cancel(session, jobId, reason)` 返回原生 `requested` 或 `already-finished`。取消请求后，作业保持 `stopping` 直到执行方报告终态。服务将首次观察到的停止事件时间写入 `cancel.requestedAt`。当原生 Registry 报告 `killed` 时，使用完成时间填写 `cancel.confirmedAt`。重启后，进程内 Registry 只列出当前可见的作业，取消未知 ID 会被拒绝。

原生 JobView 尚无预算或成果引用关联。可选 `jobViewMetadata` resolver 仅用于提供明确关联；预算必须标注 `enforced` 或 `advisory`。缺少明确关联时省略字段。没有原生 JobId 的前台 GIS Tool 调用不是后台作业，不能通过本服务取消。
