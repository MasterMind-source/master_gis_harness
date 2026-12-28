---
kind: upgrade-guide
description: GIS 配置在智能体选择库工具时按需加载插件。
---

# 按需激活 GIS 库工具

[English](guide.md) | 中文

## 变更

GIS 配置过去会在启动时挂载部分领域工具。默认 `gis-core` 配置现在启动时挂载零个库条目，库中共有 88 个条目。领域配置和业务包可以声明这些工具供按需使用。选集归属发起选择的智能体，从其下一次模型调用起生效。

精确查询过去可能依据 CPU 就绪状态将图表或科学扩展报告为可用。OCI 模式下，如果科学镜像就绪状态未经核验，图表和显式 `sci` 扩展查询现在会返回 `unknown`。OCI 沙箱降级或受阻时，这些查询返回 `unavailable`。原生模式下，显式 `sci` 扩展也会返回 `unavailable`。

## 迁移

1. 在 [`lib/index.json`](../../../../lib/index.json) 中查找所需插件及其归属业务包。选择声明了该工具的配置或业务包，并保留所需的本地引擎和输入配置。
2. 从本地 `cordis.patch.yml` 覆盖配置中移除这些库插件的静态条目。通过 `gis_set_active_tools` 选择规范工具名，确认下一步开放了对应工具。
3. 如需 GeoAI 或编写扩展，使用显式授权的开发配置或业务包。参见 [GIS 操作指南](../../../gis/operations.zh.md#activate-domain-tools)。
4. 在 `gis_discover_capabilities` 的调用方，将 `unavailable` 视为运行环境阻断，并读取 `runtime.reasonCode` 获取原因。确认 OCI 探测仅证实 CPU 镜像就绪时，精确查询图表和 `sci` 扩展会返回 `unknown`，原因为 `scientific-image-unverified`。
