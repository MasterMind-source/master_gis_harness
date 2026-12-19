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

在本包目录使用 Node 24.9+，将 `root` 设为本机专用目录的绝对路径。Windows 可使用 `D:\GIS\Launcher` 等私有 NTFS 目录。实例 ID 由小写 ASCII 字母、数字、下划线和短横线组成，以字母或数字开头，避开设备名。 工作区构建完成后，将命令中的 `node src/cli.ts` 换成 `node lib/cli.js`，并保留同目录的 `lib/bridge.js`。

```sh
node src/cli.ts "$root" create '{"id":"map","mode":"native","packs":["gis-pack-vector-data","gis-pack-cartography-pro"]}'
node src/cli.ts "$root" select '{"id":"map"}'
node src/cli.ts "$root" list
```

向 `gis-doctor` 传入 `{"mode":"oci"}` 或 `{"mode":"native"}`。原生模式通过内存栅格检查 GDAL Python 绑定。响应的 `hardwareProfile` 包含主机资源、驱动检测和所选沙箱模式的实测就绪状态。启动前置条件由 `checks` 和 `ready` 表示。Windows 和 macOS 使用 OCI。将 `engine` 设为 `docker` 或 `podman`。`update` 整体替换配置。`delete` 必须指定 ID，会删除已停止实例及其数据和日志。

通过私有标准输入输出管道运行 `serve`，每行发送一个 JSON 对象，如 `{"action":"start","id":"map"}`。响应包含 `result` 或 `error`。仅在内存保留返回的 Web 地址和令牌。用 `verify` 预览覆盖配置，`usage` 查看费用，`stop` 撤销单个会话。输入结束或 `shutdown` 会停止全部宿主。前台 CLI 的 `start` 独占根目录直到收到中断信号。只有管道能收到 Web 令牌。`usage` 与 `list.usage` 均返回账本中的共享汇总 `promptTokens`、`completionTokens` 和 `totalTokens`。待结算请求在提供方上报用量前不计入 Token 总数。 首次调用 `list` 还会从配置仓库的编译器加载可选包 `packOptions`。省略 `checkout` 时，使用启动器所在的仓库。已有实例可以保留兼容选项 `gis-pack-cartography`，验证时会解析为 `gis-pack-cartography-pro`。

<a id="host-policy"></a>
## 宿主策略

启动前在根目录放置 `policy.json`。指定三个绝对路径，`checkout` 指向配备打包工具和 Python 3.13+ 的可信已构建 GIS 仓库，`directory` 指向均衡包目录，`publicKey` 指向独立固定的 Ed25519 PEM 公钥。[校验器](../../../scripts/gis-pack/business.py)核对 v3/v5 清单、内层包和载荷摘要。[编译器](../bundle-manifest/compile.mjs)从可信仓库加载已安装模块。每次选择开发包须传入 `--authorize-geoai-dev` 或 IPC 字段 `authorizeGeoaiDev: true`。旗舰包排除开发包。

按模型配置 `rates`，正整数 `context` 表示提供商的输入输出令牌总上限，`input` 和 `output` 表示每个令牌的费用，单位为所选货币的十亿分之一。缓存令牌按输入费率估算。`budgetCap` 使用相同整数货币单位，省略时只记账、不限额。账本按较高费率预留整个上下文的费用，请保守设置上限。`concurrency` 默认为四，`minBytes` 默认为 1 GiB。

libsecret 或 macOS 钥匙串使用服务 `gis-launcher-core` 和账号 `deepseek`。Windows 从 `%LOCALAPPDATA%\gis-launcher-core\deepseek.xml` 读取当前用户 DPAPI 保护的 PowerShell PSCredential。文件不存在时，启动器通过 Python 读取 Windows 凭据管理器的普通凭据 `gis-launcher-core/deepseek`。请使用交互式登录。读取失败时代理拒绝转发。Linux 用 `--authorize-memory` 显式授权本进程仅在内存中读取宿主配置的本地凭据文件中的 `DEEPSEEK_API_KEY`，不向计算容器暴露。使用共享配置的 `API_KEY` 时，`API_MODEL` 须与请求模型一致，`API_BASE_URL` 规范化后须为 `https://api.deepseek.com/`。禁止将启动器根目录或其 `host` 目录挂载到计算容器。

将宿主的 `GIS_RESOURCE_BROKER_DB` 设为共享的私有 SQLite 路径，启动的 GIS 实例即可共用租约。启动器会将此配置传给 Web 宿主及其 GIS 工作器。

<a id="dev-note"></a>
## 开发备注

在本包目录运行 `node --test --test-concurrency=1 tests/*.test.mjs`。运行[离线集成测试](tests/w2.integration.mjs)时，将 `GIS_TEST_CHECKOUT` 指向已构建的仓库，将 `GIS_TEST_PACKS` 指向签名的均衡包测试目录。在 Windows 交互式桌面运行 `node --test tests/windows-credential.mjs`，核验临时普通凭据的读取和删除。

<a id="model-experience"></a>
## 模型体验

### 整合包选择

#### 模型可见内容

所选 GIS 覆盖配置决定工具和上下文。代理接收带单个请求 ID 和会话 Bearer 令牌的 DSH `/v1/messages` 请求。宿主可为单次请求签发以毫秒计时的一次性令牌。代理在准入时即消耗令牌，包括格式错误的请求。

#### 令牌影响

启动器不增加提示。账本统计提供商返回的输入、缓存读写和输出令牌。

#### KV 缓存影响

更换整合包组合可能改变请求前缀。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与待办工作

- 仅开放经公网 IPv4 访问的固定 DeepSeek Messages 端点，暂不支持 Files API 或自动对账。手工结算前须用提供商记录核对待定请求。发生故障时一并保留数据库和 WAL。
- 清理失败时查看 `instances/<id>/logs` 中的实例日志，其中只含生命周期元数据。OCI 回收按实例工作区内的任务挂载识别归属。部署前须在目标系统验证原生密钥库、引擎和进程回收。
