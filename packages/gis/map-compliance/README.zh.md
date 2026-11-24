# GIS 地图规范预检查

首期 `map.compliance_check` 对地图 PNG、元数据和版本化规则集执行技术质量检查，并为法律或法域规则显式返回 `UNKNOWN`，要求人工复核。它不会出具法定审图批准。

当前支持的技术规则包括 PNG 尺寸和元数据字段存在性。规则集必须声明 `schemaVersion`、`ruleSetId` 和规则来源信息。输出报告记录输入哈希、规则集版本、每条检查的 `PASS`、`FAIL` 或 `UNKNOWN` 结果，以及是否需要人工复核。
