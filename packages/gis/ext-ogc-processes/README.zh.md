---
description: "通过固定 OGC Processes 服务执行授权的 CRS84 栅格裁切。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-ext-ogc-processes

[English](README.md) | 中文

## 概述

通过固定 OGC Processes 服务执行授权的 CRS84 栅格裁切。

## 目录

- [用法](#usage)
- [配置与调用](#configure-and-call)
- [读回结果](#read-results)
- [交互说明](#interaction-details)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件注册 `gis_ext_ogc_processes.execute`，使用 OGC API - Processes Part 1 1.0.0。插件连接已预配的回环 HTTPS pygeoapi 0.24.0 服务，通过固定 `approved-raster-subset` 流程接收同步内联 GeoTIFF。GIS 插件依赖为零。

<a id="configure-and-call"></a>
## 配置与调用

Host 固定回环源地址、证书及 conformance、OpenAPI 和流程描述的 SHA-256。部署登记源版本和只读参考 GeoTIFF 的哈希。服务持有部署配置 `assetRef` 指定的获批资产副本。请求只发送资产标识、CRS84 bbox 与固定执行字段。

每次调用需有绑定当前 Session、精确 bbox 和输出目录的有效一次性 Host 审批。请求选择登记端点、`approved_raster_subset_v1`、Schema 版本、资产、`OGC:CRS84` 和 `sync`。bbox 须对齐源像元边界，输出为可写 Session 工作区 `runs` 下的新目录。源为 EPSG:4326 北向上单波段 Float32 GeoTIFF，像元有限且均有效。单次裁切最多 4,096 像元与 2 MiB。

每个部署只映射一项资产、源版本与 SHA-256。变更源时需重新审批。持久一次性键绑定端点、Session 和审批标识。标记与回执还记录 `grantHash`，覆盖该键、含版本的请求摘要、过期时间及工具模式摘要。拒绝重定向和异步交付。POST 响应丢失时先核对提交状态。

<a id="read-results"></a>
## 读回结果

适配器用禁网的 GDAL 3.11.5 按参考栅格校验网格、CRS、类型、单位、掩膜及逐格值，发布 `subset.tif` 和版本 1 收据。POST 前在可写 Session 工作区外的 Host 管理目录 `approvalRoot` 排他写入持久提交标记，消费一次性审批。提交后的同步响应中断记为未知状态，本部署暂停新调用直至核查。

回读及本地发布失败时保留已消费的审批标记。根据沙箱或容量错误核查本地环节，若提交结果未知，先核实再申请新审批。

<a id="interaction-details"></a>
## 交互说明

### 授权栅格裁切

#### 模型可见内容

网格、像元数量、字节数、质控状态和产物引用。

#### Token 影响

工具返回有界摘要，栅格和收据保存在文件中。

#### KV Cache 影响

已启用工具的 Schema 加入请求头，结果进入普通工具调用历史。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 会话上下文

#### 模型可见内容

获准后，当前步骤可见 `gis_ext_ogc_processes.execute` 的工具定义。

#### 令牌影响

工具定义和返回结果占用请求令牌。

#### KV 缓存影响

工具集合变化可能使前缀缓存失效。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 已验变体为回环 HTTPS 和同步执行。外部端点授权、凭据、异步任务、服务端 Dismiss 和 WPS 需另行验证。科学与业务适用性待验证。 [SDK 重放](../../../snapshots/sdk/gis-ext-ogc-processes/snapshot.yml)
