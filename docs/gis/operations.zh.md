# GIS 业务包、安全执行与成果交付

[English](operations.md) | 中文

使用启动器从已验证的业务包组合本地 GIS 实例。工作台分别检查数据访问、工具执行和成果发布权限。

## 选择和验证业务包

20 个均衡离线 `.dspack` 归档覆盖全部 118 个本地插件，每个插件恰好由一个包拥有。基础包提供公共工作区、工作流和运行时服务。领域包与扩展包拥有各自的插件。场景包、全工作台包和制图兼容别名直接引用这些所有者。另有五个传统包，供相应发行配置使用。

专业制图选择 `gis-pack-cartography-pro`。如需 QGIS Studio、Processing 和显式启用的 Desktop MCP 连接器，再添加 `gis-pack-qgis`。两个延后开放的云连接器没有离线执行路径。参见[业务包编译器](../../packages/gis/bundle-manifest/README.zh.md#business-profile-compiler)。

为启动器提供签名索引、对应归档和独立受信的 Ed25519 公钥。启动器组合实例前验证索引签名并核对 SHA-256 摘要。配置所需本地引擎或 OCI 镜像，再通过宿主诊断检查所选配置。包验证确认发行内容的完整性。运行中的 Session 仍会检查工具与文件授权。参见[启动器配置](../../packages/gis/launcher-core/README.zh.md#host-policy)。

<a id="activate-domain-tools"></a>

## 激活领域工具

GIS 目录包含 30 个核心条目和 88 个按需库条目。默认 `gis-core` 配置启动时，88 个库插件均未挂载。[`lib/index.json`](../../lib/index.json) 是按需条目、归属业务包和随附库资产的唯一官方索引。

选择声明了所需领域能力的配置或业务包。智能体可将规范工具名传给 `gis_set_active_tools`，替换当前工具选集。工作台为该智能体挂载符合授权的插件，在下一次模型调用时开放所选工具。清空选集会立即阻止这些工具的新调用。工作台等待已获准执行的调用结束，再卸载相应插件。

如需 GeoAI 或编写扩展，直接选择 `gis-pack-geoai-dev` 并授予独立开发权限。全工作台组合排除开发服务。源码配置 `gis-dev-authoring` 需要 `GIS_AUTHORIZE_GEOAI_DEV=1`。每次执行 GeoAI Python 还需要单独审查。

## 执行并交付成果

每次沙箱计算启动一个临时工作进程，在受支持的 Linux 宿主上使用 `L1_BWRAP`，或使用预置本地镜像运行禁网的 `L1_OCI`。运行器验证冻结的输入副本，提供独立的暂存和输出空间，并在回读检查后以排他方式原子发布成果。GeoPackage 输入使用包含已提交 WAL 数据的 SQLite 快照。源文件和已有目的文件均保留。参见[沙箱运行器](../../packages/gis/sandbox-runner/README.zh.md#data-integrity)。

科学数据解码使用固定的本地 OCI 镜像，运行时禁网且禁止拉取镜像。解码 NetCDF、HDF5 或 Zarr 时，可按变量、时间和层级选取数据，并用质量标记屏蔽不合格的像元。同一工具也支持读取本地云优化 GeoTIFF（COG）和 GeoParquet。输出格式取决于输入及所选条件。参见[科学数据格式参考](../../packages/gis/io-convert/README.zh.md#use-this-package)。

支持流式处理的栅格运算按大小受限的窗口读写。运行器以流式方式传输暂存文件，并在发布前核对摘要。科学计算可申请 1、2 或 4 GiB 内存，以及独立的磁盘暂存空间。参见[栅格运行时](../../packages/gis/raster-runtime/README.zh.md#usage)。

要为内置科学解码启用 `scientific-memory-6gib` 选项，请在宿主环境中设置 `GIS_SCIENTIFIC_MEMORY_TIER_GIB=6`。此档位要求在 `L1_OCI` 下使用 `sci` 镜像，内存余量和暂存空间充足，且适用的工作流预算至少为 6144 MiB。资源管理器默认按操作系统用户使用独立账本。独占授权结算前，同一账本上的其他任务须等待。若因容量不足而被拒绝，请释放资源后再申请 6 GiB。参见[配置文件](../../packages/gis/bundle-manifest/profiles.json)和[沙箱运行器](../../packages/gis/sandbox-runner/README.zh.md#usage)。

`gis.receipt.v2` 来源记录将输出及已验证事实关联到生成它们的调用。使用 `gis.delivery.export` 的 `bundle-typed-v2` 模式，凭已记录的生产调用 ID 打包同一来源 Session 内最多八件获准成果。导出器加入报告和 SHA-256 清单，发布前回读 ZIP。发布结果不明确时，先检查现场再重试。凭据和归档核对提供字节完整性及已声明质检项的证据。专业结论仍需结合源数据评估。参见[交付约定](../../packages/gis/delivery-export/README.zh.md)。

工作流完成后，宿主集成可导出包含已验证成果和校验清单的工程 ZIP，也可导出研究用 RO-Crate 1.1 ZIP。研究归档打包轻量图表、表格与报告，并附上 JSON-LD 元数据和步骤凭据。大型影像和其他源数据集以已记录或已核验的标识引用。批量交付可附带逐项 JSON 和 CSV 摘要。研究元数据会遮盖凭据字段和本地绝对路径。参见[交付参考](../../packages/gis/delivery-export/README.zh.md#dev-note)。

<a id="pin-hot-plug-assets"></a>

## 固定热插拔资产快照

可选的「资产」页签用于导入和激活纯数据包，包含 SVG 符号、合规规则、数据集配置和处理配方。导入仅接收已声明文件，拒绝可执行内容和主动内容。激活或回滚会发布不可变的 SHA-256 快照。资产包不包含可执行代码。

为调用或工作流固定 `assetSnapshotDigest`。TypeScript 校验器和 Python 工作进程解析同一快照，在使用前验证所选内容的字节。固定的快照缺失或损坏时停止操作。激活集变更适用于新请求，进行中的请求继续持有原快照。参见[资产注册表](../../packages/gis/asset-registry/README.zh.md#read-a-pinned-snapshot)。

## 审批并激活扩展

具备开发授权的宿主先检查是否有可复用的工具，再为扩展生成脚手架。宿主也可导入算子包或编解码器包供审查。候选扩展的文件会经过检查，候选扩展使用样例输入在离线沙箱中试运行。试运行通过并获得明确的人工批准后，才可签名并激活快照。参见[扩展编写指南](../../packages/gis/agent-plugin-creation/README.zh.md)。

获批的算子和编解码器在下次解析时即可使用，无需重启工作台。可选择签名快照或回滚到先前版本，并为已审查的工作流固定快照标识。运行器复核签名和文件内容，仅以只读方式挂载通过验证的载荷。纯数据资产包由独立的注册表管理。参见[热插拔资产](#pin-hot-plug-assets)和 [QGIS Processing 扩展](qgis-studio.zh.md#run-qgis-processing-recipes)。
