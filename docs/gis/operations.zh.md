# GIS 业务包、安全执行与成果交付

[English](operations.md) | 中文

使用启动器从已验证的业务包组合本地 GIS 实例。工作台分别检查数据访问、工具执行和成果发布权限。

## 选择和验证业务包

20 个均衡离线 `.dspack` 归档覆盖全部 118 个本地插件，每个插件恰好由一个包拥有。基础包提供公共工作区、工作流和运行时服务。领域包与扩展包拥有各自的插件。场景包、全工作台包和制图兼容别名直接引用这些所有者。另有五个传统包，供相应发行配置使用。

专业制图选择 `gis-pack-cartography-pro`。如需 QGIS Studio、Processing 和显式启用的 Desktop MCP 连接器，再添加 `gis-pack-qgis`。GeoAI 开发需直接选择并单独授权 `gis-pack-geoai-dev`。全工作台组合排除此开发扩展。两个延后开放的云连接器没有离线执行路径。参见[业务包编译器](../../packages/gis/bundle-manifest/README.zh.md#business-profile-compiler)。

为启动器提供签名索引、对应归档和独立受信的 Ed25519 公钥。启动器组合实例前验证索引签名并核对 SHA-256 摘要。配置所需本地引擎或 OCI 镜像，再通过宿主诊断检查所选配置。包验证确认发行内容的完整性。运行中的 Session 仍会检查工具与文件授权。参见[启动器配置](../../packages/gis/launcher-core/README.zh.md#host-policy)。

## 执行并交付成果

每次沙箱计算启动一个临时工作进程，在受支持的 Linux 宿主上使用 `L1_BWRAP`，或使用预置本地镜像运行禁网的 `L1_OCI`。运行器验证冻结的输入副本，提供独立的暂存和输出空间，并在回读检查后以排他方式原子发布成果。GeoPackage 输入使用包含已提交 WAL 数据的 SQLite 快照。源文件和已有目的文件均保留。参见[沙箱运行器](../../packages/gis/sandbox-runner/README.zh.md#data-integrity)。

`gis.receipt.v2` 来源记录将输出及已验证事实关联到生成它们的调用。使用 `gis.delivery.export` 的 `bundle-typed-v2` 模式，凭已记录的生产调用 ID 打包同一来源 Session 内最多八件获准成果。导出器加入报告和 SHA-256 清单，发布前回读 ZIP。发布结果不明确时，先检查现场再重试。凭据和归档核对提供字节完整性及已声明质检项的证据。专业结论仍需结合源数据评估。参见[交付约定](../../packages/gis/delivery-export/README.zh.md)。

## 固定热插拔资产快照

可选的「资产」页签用于导入和激活纯数据包，包含 SVG 符号、合规规则、数据集配置和处理配方。导入仅接收已声明文件，拒绝可执行内容和主动内容。激活或回滚会发布不可变的 SHA-256 快照。资产包不包含可执行代码。

为调用或工作流固定 `assetSnapshotDigest`。TypeScript 校验器和 Python 工作进程解析同一快照，在使用前验证所选内容的字节。固定的快照缺失或损坏时停止操作。激活集变更适用于新请求，进行中的请求继续持有原快照。参见[资产注册表](../../packages/gis/asset-registry/README.zh.md#read-a-pinned-snapshot)。

## 在宿主审查下编写插件

`agent-plugin-creation` 先检查是否有已获准且可复用的工具。经单独授权后，宿主可以生成候选脚手架，在不加载候选代码的情况下试运行其声明的沙箱 I/O，并审查确切的文件树。签名需要通过审查并使用宿主保管的 Ed25519 密钥。每次使用前重新验证签名发行物和当前撤销检查点。撤销状态缺失或过期、签名无效，或插件摘要、密钥或发行 ID 已撤销时，一律拒绝使用。脚手架提供源文件指纹工作进程。试运行通过仅确认经审查的 I/O 行为。参见[插件编写服务](../../packages/gis/agent-plugin-creation/README.zh.md)。
