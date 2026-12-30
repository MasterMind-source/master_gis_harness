---
description: "核验 GIS 签名整合包，启动独立 DSH 实例，在本机统计 DeepSeek Messages 用量。"
kind: package-reference
---

# @deepseek-ai/dsh-gis-launcher-core

[English](README.md) | 中文

## 概述

多个工作台可共用一份本地预算。各实例的 DSH 主目录和工作区相互独立，共享用户的 `GIS_RESOURCE_BROKER_DB` 路径。启动器在启动 GIS 配置前核验已签名的均衡整合包，上游密钥留在可信宿主。

## 目录

- [用法](#usage)
- [宿主策略](#host-policy)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

使用 Node 24.9+ 和 Python 3.13+。将 `GIS_LAUNCHER_TRUSTED_DIR` 指向独立安装的只读启动器，将 `root` 设为私有数据目录的绝对路径。实例 ID 使用小写 ASCII 字母、数字、下划线和短横线，以字母或数字开头，避开设备名。

验签、宿主 Python 检查、Windows 通用凭据读取和沙箱控制均使用 `trustedPython`。自选解释器和 Windows 需要同时提供 `GIS_LAUNCHER_PYTHON` 规范绝对路径及 `GIS_LAUNCHER_PYTHON_SHA256` 小写十六进制摘要。Unix 默认校验 `/usr/bin/python3` 解析后的系统解释器及其上级目录的所有权和权限。

```sh
node "$GIS_LAUNCHER_TRUSTED_DIR/packages/gis/launcher-core/src/cli.ts" "$root" create '{"id":"map","mode":"native","packs":["gis-pack-vector-data","gis-pack-cartography-pro"]}'
node "$GIS_LAUNCHER_TRUSTED_DIR/packages/gis/launcher-core/src/cli.ts" "$root" select '{"id":"map"}'
node "$GIS_LAUNCHER_TRUSTED_DIR/packages/gis/launcher-core/src/cli.ts" "$root" list
```

向 `gis-doctor` 传入 `{"mode":"oci"}` 或 `{"mode":"native"}`。原生模式通过内存栅格检查必需的 GDAL Python 绑定。Linux Xpra 组件和两项 `gdal_translate` 检查均为可选项。手动转换使用宿主 PATH。原生 worker 检查使用 `/usr/bin:/bin`，QGIS 的 `gdal:cliprasterbyextent` 需要从此处调用该命令。缺少可选项时报告 `degraded`，`ready` 由必需检查判定。失败检查提供对应平台的 `remediation`。响应的 `hardwareProfile` 包含主机资源、驱动检测和所选沙箱模式的实测就绪状态。Windows 和 macOS 使用 OCI。可选字段 `engine`（`docker` 或 `podman`）和 `packs` 指定要检查的部署。每项能力都列出受影响的包和工具。`update` 整体替换配置。`delete` 必须指定 ID，会删除已停止实例及其数据和日志。

启动检查与 `gis-doctor` 共用策略中的磁盘阈值 `minBytes`。通过运行中的启动器体检时，还会按每个运行实例的实际磁盘卷和沙箱重新检查，包括所选的 OCI 引擎。启动器原子替换各实例的私有 v2 就绪报告，记录检查时间、配置档就绪结果及所选能力包和部署方式对应的能力状态。快照过期后，发现工具会忽略其中的就绪结果，直至再次体检或启动实例。

在 Linux Docker 上，物理 GPU 探测失败后，Doctor 可复用已审查训练器的设备映射，由 NVML 验证设备身份后重试。GPU 就绪要求在固定摘要的本地 GPU 镜像内关闭网络并成功执行 CUDA 运算。

交互式 `gis-doctor` 可通过 `hints` 报告 `FAKE_IP_PROXY_DETECTED`、只读的容量与陈旧租约提示 `RESOURCE_BROKER_CAPACITY`，或 `RESOURCE_BROKER_INSPECTION_UNAVAILABLE`。桌面端将本地化提示追加到 `detail` 文本。提示不改变 `ready` 和 `degraded`。

在 Linux 上显式使用 `--authorize-memory` 时，两类报告都跳过桌面钥匙串检查。启动和转发仍要求相应模型具备有效的宿主凭据。

只有原生桌面端的私有 `serve` 管道接受 `init-credential` 和 `take-workbench-reload`。在 Windows 上，若宿主先于进程树终止操作退出，启动器无法确认清理结果。若实例的 OCI 体检探针清理结果无法确认，启动器会将原因写入实例日志，并将停止操作的清理核验判为失败。清理结果无法确认时，整合包切换须转入人工恢复。

通过私有标准输入输出管道运行 `serve`，每行发送一个 JSON 对象，如 `{"action":"start","id":"map"}`。响应包含 `result` 或 `error`。仅在内存保留返回的 Web 地址和令牌。用 `verify` 预览覆盖配置，`usage` 查看费用，`stop` 撤销单个会话。输入结束或 `shutdown` 会停止全部宿主。前台 CLI 的 `start` 独占根目录直到收到中断信号。只有管道能收到 Web 令牌。`usage` 与 `list.usage` 均返回账本中的共享汇总 `promptTokens`、`completionTokens` 和 `totalTokens`。待结算请求在提供方上报用量前不计入 Token 总数。配置发行目录后，`list` 从已验签版本加载可选包 `packOptions`。

<a id="host-policy"></a>
## 宿主策略

按[发行步骤](../../../scripts/gis-pack/README.zh.md)完成 `release-build`、`stage`、`sign`、`verify` 和 `install`。在 `root/policy.json` 中将 `directory`（即 `policy.directory`）设为 `install` 返回的绝对版本路径。启动器在列出、验证和启动实例前复核固定发行公钥、清单签名、运行文件和包摘要。开发包须单独安装，每次使用都要传入 `--authorize-geoai-dev` 或 IPC 字段 `authorizeGeoaiDev: true`，且不能与旗舰包组合。

如需配置实例所选的 GIS 插件，将可选的 `pack-config.json` 直接放入实例私有目录 `instances/<id>` 的规范路径下。文件仅限所有者访问，且不存放凭据。`verify` 和 `start` 会把文件交给已验签的整合包编译器。以带 `gis-` 前缀的插件 ID 为键提供完整部署配置，设置和数据路径须符合所选整合包的授权。Web 宿主默认使用实例私有的 `assets` 和 `asset-imports` 目录。

启动时，实例的私有 `workspace` 会保存为 `home/storages/workspace.json` 中的默认工作区。已有的工作区登记和会话归属会保留。

启动已验签且本次获授权的开发包时，宿主在支持 POSIX 所有权和权限的文件系统上创建或重新打开 `instances/<id>/dev-extensions`。权限为 `0700` 的密钥目录仅存放该实例权限为 `0600` 的 `ed25519-private.pem`。公钥 PEM、快照存储区及撤销日志和检查点的预留路径均位于密钥目录及所有会话工作区之外。`verify` 只读。若启动报 `UNSAFE_DEV_EXTENSION_STORAGE`，请先检查目录所有权、权限及公私钥是否配对，必要时从私有备份恢复可信文件后再重试。

代理默认拒绝图片。仅当 `visionModels` 明确列出模型且 `rates` 为其提供包含图像输入的费率时才允许发送图片。要启用地图评审，在 `policy.json` 的 `semanticQa` 中设置 `allowImageEgress: true`、获准的 `model`、正整数限额 `maxDimension`、`maxPixels`、`maxPngBytes`、`maxOutputTokens`、`maxCostNanoUsd` 和可选的 `timeoutMs`（1000–600000，默认 30000）。启动器将模型的全额预留费用及策略传给宿主。修改后重启启动器。

按模型配置 `rates`，正整数 `context` 表示提供商的输入输出令牌总上限，`input` 和 `output` 表示每个令牌的费用，单位为所选货币的十亿分之一。新工作台默认使用已配置费率的 `deepseek-flash`，若未配置该模型的费率，则使用 `rates` 中的首个模型。缓存令牌按输入费率估算。`budgetCap` 使用相同整数货币单位，省略时只记账、不限额。账本按较高费率预留整个上下文的费用，请保守设置上限。`concurrency` 默认为四，`minBytes` 默认为 1 GiB。

`list.usage.offlinePricing` 提供 `deepseek-flash` 和 `deepseek-v4-pro` 的版本化美元估算费率。桌面端预填这些估算值，并将核对后的数值保存到 `policy.json`。如需覆盖估算值或使用表外模型，请填写该模型的全部三个费率字段。每次请求都需要与模型 ID 完全匹配的已保存费率。更新离线表会保留原有费率与历史费用。

要启用宿主 `web_search`，请在 `policy.json` 或首次 `configure` 请求中保存操作员确认的 `policy.webSearch`。将 `model` 设为 `rates` 中的确切模型 ID，将 `maxUses` 设为单次请求的搜索次数上限，将 `unitPriceNanoUsd` 设为已确认的单次搜索价格。上限和价格均须为正整数，价格以十亿分之一美元为单位。离线费率表只提供令牌费率。编辑策略后重启启动器。

搜索请求可在 `concurrency` 和已配置的 `budgetCap` 限制内并发执行。转发前，账本为每个请求以单个事务预留最坏情况下的令牌费用，加上获准搜索次数乘以已确认单价所得的费用。代理严格校验 JSON 和服务器发送事件（SSE）中的 `server_tool_use.web_search_requests`，并在结算后才发出搜索响应。

HTTP 或 SSE 错误中的结构化拒答返回 `MODEL_REFUSED`，即使上游返回 HTTP 429 或 500 也不会自动重试。其他搜索用量未经核实的情况返回 HTTP 502 `SEARCH_USAGE_UNKNOWN`。不在活动请求集合中的待结算费用继续全额预留。无法归类的费用和旧版未知费用均以 HTTP 503 `SEARCH_USAGE_PENDING` 阻止新请求，重启后仍然有效。已核实费用上限的记录只阻止新搜索。独占命令及计费证据要求见[离线搜索对账](../../../docs/gis/operations.zh.md#reconcile-search-usage)。

在 `policy.json` 或首次 `configure` 中，`probeTimeoutMs` 限制在线探测及其单次授权的有效期，默认 30000 毫秒。`startupTimeoutMs` 限制等待 DSH 就绪的时间，默认 60000 毫秒。两者只接受 1000 至 600000 之间的整数，含端点。无效值会触发 `INVALID_TIMEOUT`。

libsecret 或 macOS 钥匙串使用服务 `gis-launcher-core` 和账号 `deepseek`。在 Windows 上，请交互式登录并将密钥保存为凭据管理器中的普通凭据 `gis-launcher-core/deepseek`。体检会确认启动器能读取有效凭据。使用旧版 DPAPI XML 文件的用户须在凭据管理器中重新输入密钥，启动器不会导入 XML。读取失败时代理拒绝转发。Linux 用 `--authorize-memory` 显式授权本进程仅在内存中读取宿主配置的本地凭据文件中的 `DEEPSEEK_API_KEY`，不向计算容器暴露。使用共享配置的 `API_KEY` 时，`API_MODEL` 须与请求模型一致，`API_BASE_URL` 规范化后须为 `https://api.deepseek.com/`。禁止将启动器根目录或其 `host` 目录挂载到计算容器。

Web 宿主以内联方式发送图片，图片编码累计上限为 20 MiB，代理请求上限为 32 MiB。代理在环回响应中返回已验证的 `x-request-id`。私有账本的 `requests` 表记录请求 ID、可用的业务会话 ID、内联图片数量及 Base64 编码总字节数。压缩和一次性请求省略会话 ID。关联请求头仅在宿主内部使用，账本不存储消息正文或凭据。

将宿主的 `GIS_RESOURCE_BROKER_DB` 设为共享的私有 SQLite 路径，启动的 GIS 实例即可共用租约。启动器会将此配置传给 Web 宿主及其 GIS 工作器。

<a id="dev-note"></a>
## 开发备注

运行[离线集成测试](tests/w2.integration.mjs)时，将 `GIS_TEST_PACKS` 指向新构建的 `balanced` 目录。测试在私有目录内生成测试启动器、签名并安装。

<a id="model-experience"></a>
## 模型体验

### 整合包选择

#### 模型可见内容

所选 GIS 覆盖配置决定工具和上下文。代理接收带单个请求 ID 和会话 Bearer 令牌的 DSH `/v1/messages` 请求。宿主可为单次请求签发以毫秒计时的一次性令牌。代理在准入时即消耗令牌，包括格式错误的请求。

#### 令牌影响

启动器不增加提示。账本统计提供商返回的输入、缓存读写和输出令牌。每次 SSE 更新只替换本次上报的令牌计数。搜索流的最后一次用量更新必须确认累计搜索次数。

#### KV 缓存影响

更换整合包组合可能改变请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与待办工作

- 在 Windows 上，可信 Python 辅助程序通过已打开的句柄核验所有者和私有 ACL，无法核验时返回 `WINDOWS_PRIVATE_PERMISSION_UNVERIFIED`。SQLite 要求使用 NTFS。父目录的 DACL 必须受保护，仅显式授权给所有者，并允许子项继承。辅助程序持有主库、WAL 和 SHM 的句柄直到数据库关闭。切换到 WAL 时，辅助程序持有已核验的回滚日志句柄，允许 SQLite 删除日志，切换后复查仍存在的日志。
- 仅开放经公网 IPv4 访问的固定 DeepSeek Messages 端点，暂不支持 Files API 或自动对账。手工结算前须用提供商记录核对待定请求。发生故障时一并保留数据库和 WAL。
- 清理失败时查看 `instances/<id>/logs` 中的实例日志，其中只含生命周期元数据。OCI 回收按实例工作区内的任务挂载识别归属。部署前须在目标系统验证原生密钥库、引擎和进程回收。
