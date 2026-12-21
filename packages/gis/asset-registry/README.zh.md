---
description: "安装和验证纯数据 GIS 资产包，按快照摘要读取数据集配置和处理配方。"
kind: package-reference
---

# GIS 资产注册表

[English](README.md) | 中文

## 概述

安装纯数据 GIS 资产包，选择需要激活的版本，并回滚到先前的活动资产集合。激活进行期间，TypeScript 调用方和 Python worker（工作进程）可通过同一个快照摘要锁定相同的清单与文件内容。

## 目录

- [Cordis 配置](#cordis-configuration)
- [导入与激活](#import-and-activation)
- [读取固定快照](#read-a-pinned-snapshot)
- [资产标签](#assets-tab)
- [模型体验](#model-experience)
- [已知限制与延期事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="cordis-configuration"></a>
## Cordis 配置

将 `@deepseek-ai/dsh-gis-asset-registry` 与 `tools` 服务一同挂载。配置要求为私有注册表指定绝对路径 `root`，并为操作员暂存导入文件指定独立的绝对路径 `importRoot`。每次工具导入都须指定 `importRoot` 的子目录和完整文件列表。导入期间应由操作员控制暂存区。

当 `GIS_ASSET_ROOT` 和 `GIS_ASSET_IMPORT_ROOT` 指向上述目录时，GIS 工作台挂载 Host（宿主端）注册表及其 Client（客户端）。启动器会将这两个变量传给工作台进程。编译后的包覆盖配置也可在 `gis-asset-registry` 项下提供同样的设置。未配置注册表的部署可保持两个变量均未设置，以省略该标签和工具。

可选的 `builtins` 配置包含以资产 ID 为键的 `profiles` 和 `recipes` 映射。每个条目声明已交付文件的绝对路径 `path` 和小写 SHA-256 摘要 `sha256`。两个读取方应使用相同的 ID 和摘要。路径指向各读取方可见的文件系统。

<a id="import-and-activation"></a>
## 导入与激活

在 POSIX 文件系统上使用私有目录构造 `AssetRegistry`。注册表操作使用 `GIS_HOST_PYTHON` 选择的 GIS 宿主端 Python 可执行文件，默认是 `/usr/bin/python3`。文件系统必须支持建议性 `flock`、同一文件系统内的重命名和目录 `fsync`。

向 `installPack` 提供包 ID、版本、类型、源目录和完整的相对文件路径列表。支持 `symbol-pack`、`rule-pack`、`dataset-profile`、`recipe` 和 `template`。ID 和版本使用小写，文件路径使用正斜杠。每个包最多包含 512 个文件，单个文件最多 8 MiB，合计最多 64 MiB。活动集合最多支持 128 个资产包。重新安装相同内容会校验已存储的包。更改已安装版本的内容需要使用新版本。

使用 `readLibraryTemplate(id)` 从 [GIS 库索引](../../../lib/index.json) 读取官方 QML 样式、QPT 布局、SVG 符号或 JSON 规则模板。读取时校验文件大小和 SHA-256，并返回文件内容、文件名、版本和包类型。要在注册表快照中固定模板，将文件内容暂存到专用导入目录，用返回的元数据安装并激活资产包。读取官方库不会改变活动快照。

注册表接收 JSON、YAML、基于 XML 的格式、纯文本、Markdown、CSV、PNG 和 WebP。YAML 指令、显式标签、锚点和别名会被拒绝。Expat 检查 UTF-8 编码的 XML 1.0，并拒绝文档类型声明、处理指令和活动内容。XML 链接仅限本地片段。SVG 可使用展示属性或带本地片段 URL 的内联声明。校验失败时抛出 `AssetRegistryError`，并提供诊断码和适用的文件路径。

`activatePack` 接受已安装的版本或完整包摘要。`rollback` 默认选择上一次激活，也可指定更早的代次或快照摘要。每次回滚都会发布新代次。`uninstallPack` 接受与激活相同的选择条件，省略时选择该包的所有版本。卸载活动包需要 `forceDeactivate: true`。注册表先发布停用结果，再删除已安装文件。历史快照独立保留文件，因此回滚可以将已卸载的包重新加入活动集合。`listPacks` 通过独立的 `installed` 和 `active` 标记表示这一情况。工作流激活和回滚在写锁内核对审批时的 `assetSnapshotDigest`。遇到 `ASSET_SNAPSHOT_DRIFT` 时，需检查当前快照并重新审批。工作流回滚必须在 `targetGeneration` 和 `targetDigest` 中指定一项。

<a id="read-a-pinned-snapshot"></a>
## 读取固定快照

使用 `getActiveSnapshot` 为每个请求固定一个 `assetSnapshotDigest`。将该摘要传递给 TypeScript 的 `AssetSnapshotResolver.open(root, digest, builtins)` 及 `host/resolver.py` 中的 Python `AssetSnapshotResolver(root, digest, builtins)`。两者均读取 `snapshots/<assetSnapshotDigest>/snapshot.json`，并在解析前校验所选文件的大小和 SHA-256。缺失快照、清单无效或哈希校验失败都会终止解析。仅在已验证快照缺少所请求的 ID 时才读取内置定义。使用 `verifySnapshot` 校验所有文件，包括检测多余或缺失的文件。

`dataset-profile` 或 `recipe` 包须声明一个或多个根级 `<id>.json` 文件。支持文件可放在子目录中。同类活动包必须提供互不重复的资产 ID。快照清单优先于相同 ID 的内置定义。

`resolveDatasetProfile` 和 `resolve_dataset_profile` 加载现有的 `backend-profile.json`，保留原始字段。共享 schema（模式）要求有 `variant`、`python` 和使用正安全整数的 `limits`，并保留引擎特有的 JSON 字段。结果包含 `assetSnapshotDigest`、`profileId`、`source`、`sha256` 和 `profile`。

`resolveRecipe` 和 `resolve_recipe` 返回 `assetSnapshotDigest`、`recipeId`、`source`、`sha256` 和 `recipe`。配方声明 `schemaVersion` 为 1、`engine` ID、`algorithm` ID（例如 `native:centroids`）和 `parameters` 映射。数值和整型参数要求包含端点的 `min` 和 `max`。字符串要求以 Unicode 码点计量的 `minLength` 和 `maxLength`。布尔参数接受 JSON 布尔值。每个参数可声明 `required` 和有效的 `default`。使用 `validateRecipeParameters` 或 `validate_recipe_parameters` 应用默认值并拒绝未知参数、缺失的必填参数和越界值。引擎适配器负责执行并决定是否允许相应算法。

参与摘要计算的元数据使用 UTF-8 紧凑 JSON，保留一个结尾换行并按模式规定顺序排列键。快照摘要依次覆盖 `schemaVersion, activePacks`，资产包按 ID 排序。包摘要依次覆盖 `schemaVersion, packId, version, kind, files`，文件按相对路径排序。快照中的包条目包含 `schemaVersion, packDigest, packId, version, kind, files`。文件条目包含 `path, sha256, size`。版本 1 使用 ASCII 标识符和路径，字节数以十进制整数编码。摘要独立于激活代次。

注册表先同步不可变文件及历史，再原子替换 `active.json`。出现 `PUBLICATION_UNKNOWN` 后，应先重新读取活动状态再重试。卸载返回 `CLEANUP_FAILED` 表示注册表已移除该版本，但私有回收区仍需清理。停用后中断的卸载可重试。

<a id="assets-tab"></a>
## 资产标签

从右侧栏指南打开**资产**。填写资产包清单，每行填写一个相对文件路径。宿主端执行与安装工具相同的路径、模式和内容校验，并返回拒绝码及适用的文件路径。

标签按类型显示已安装和活动版本，并显示活动快照摘要、代次以及最近 50 个历史代次。可以选择列表中的代次，也可以输入更早的代次或完整摘要来回滚。停用针对当前显示的版本。卸载需确认，若目标版本仍处于活动状态还需明确同意将其停用。完整性校验会读取所选快照中的每个文件。

生成的 `gisAssetRegistry` Remote（远程调用）命名空间通过 Gateway 对宿主端共享注册表进行访问控制。清单和校验响应仅包含元数据。标签在每次尝试写入后都会刷新清单，读取失败时禁止继续写入。

<a id="model-experience"></a>
## 模型体验

### 资产操作

#### 模型可见内容

插件注册 `gis.asset.list`、`gis.asset.install`、`gis.asset.activate`、`gis.asset.rollback` 和 `gis.asset.uninstall`。列表操作报告相应代次、快照摘要、资产包状态及已验证的配置和配方摘要。设置 `verify: true` 可校验完整快照。交互式激活的 `selector` 可填写版本号或包摘要。工作流激活要求填写已安装包的准确 `packDigest`，并在持有写锁时核对已审批的活动快照。回滚通过 `target` 接受历史代次或快照摘要。卸载所选活动版本时需要 `forceDeactivate: true`。工具成功结果在结构化值和呈现文本中提供 `gis.receipt.v2` 事实。

#### 令牌影响

每次请求都会包含已获准使用的工具定义。清单结果的长度取决于资产包、数据集配置和配方的数量。

#### KV Cache 影响

更改可用工具会改变请求前缀。切换快照只会改变后续工具的返回内容，工具定义保持不变。

## 已知限制与延期事项

<a id="known-limitations-and-deferred-work"></a>

- 由于工作进程可能持有固定摘要，快照会无限期保留。存储用量随不同活动集合的数量增长。
- 消费方负责校验扩展字段的领域约束，并将接收的文件作为数据解释。依赖 DTD、嵌入样式表或外部资源的 XML 资产须在导入前转换。

<a id="dev-note"></a>
### 开发备注

TypeScript 和 Python 读取方须按 Unicode 码点计算配方字符串长度。
