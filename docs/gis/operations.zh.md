---
description: "配置 GIS Launcher，制作并核验第一张地块地图，并在现有能力无法满足工作流需求时申请签名扩展。"
---

# GIS 快速入门、开箱配置与创造模式

[English](operations.md) | 中文

<a id="what-problems-it-solves"></a>

## 解决什么问题

准备好发行版、运行环境和模型凭据后，可把从打开 GIS Launcher 到启动工作台作为五分钟入门目标。先在隔离工作区用合成数据制作第一张地块地图。启动器在宿主机保存模型凭据，使用同一策略统计所有实例的模型用量。按需启用 `lib/` 工具，确认存在能力缺口后再申请创造模式。

**目录**

- [解决什么问题](#what-problems-it-solves)
- [准备数据并启用能力](#choose-and-verify-packs)
- [直接这样跟 AI 说](#ask-the-ai-directly)
- [操作工作台并核对审批](#use-the-workbench-and-review-approvals)
- [核验成果与科学边界](#execute-and-deliver)
- [常见错误与快速恢复](#recover-from-common-errors)

<a id="choose-and-verify-packs"></a>

## 准备数据并启用能力

使用独立受信的启动器安装签名发行版，保留 `install` 返回的版本目录绝对路径。启动器用固定的 Ed25519 发布者公钥验签，并核对声明的 SHA-256 摘要。将 `GIS_LAUNCHER_TRUSTED_DIR` 指向配套的只读启动器目录，准备 Node.js 24.9+ 和带 SQLite 的 Python 3.13+。Linux 可用 Native，或使用本地 Linux 容器引擎和所需镜像运行 OCI。Windows 和 macOS 请选择 OCI。请在目标 Mac 上核验桌面端是否可用。[发行版安装](../../scripts/gis-pack/README.zh.md) · [桌面端配置](../../apps/gis-launcher-desktop/README.zh.md#host-setup)

### 完成四步向导

桌面启动器使用中文界面。首次启动时按以下步骤操作。

1. **首次设置 · 策略与预算**。填写已安装的发行版路径、DeepSeek 模型 ID、上下文上限和整数输入、输出费率。费率单位为每 Token 十亿分之一货币单位。预算上限使用相同货币单位，留空则不设上限。选择 **继续到模型凭据**。
2. **首次设置 · 模型凭据**。在系统凭据库中将密钥存为服务 `gis-launcher-core`、账户 `deepseek`，Windows 则可使用通用凭据条目 `gis-launcher-core/deepseek`。**保存策略并离线检查** 通过 `configure` 保存初始策略，再用离线 `probe` 检查凭据和费率。可选的 **探测连接（计费）** 会通过共享预算发出一次计费请求。离线检查通过后选择 **继续到工作区**。[宿主策略](../../packages/gis/launcher-core/README.zh.md#host-policy)
3. **首次设置 · 工作区**。输入尚未使用的实例 ID，如 `first-map`。选择运行模式，使用 OCI 时还要选择容器引擎。启动器使用私有数据根目录下的 `instances/<ID>/workspace`。选择 **继续到场景预设**。
4. **首次设置 · 场景预设**。首次制图选择 **地块制图**，再选择 **创建工作区**。若发行版没有预设，选择 **打开实例编辑器**，再选中已安装的 `gis-pack-vector-data` 和 `gis-pack-cartography-pro` 包。选择 **创建实例** 建立工作区。

修改宿主机的 `policy.json` 后，退出并重新打开整个启动器以应用新策略。单独停止并重启工作台时，共享代理和用量账本仍沿用原预算。

### 检查宿主环境

在 **环境体检** 中选择 **重新检查**，运行启动器的 `gis-doctor` 操作。启动前处理必需项故障。必需项涵盖宿主运行环境、系统密钥环、可用磁盘空间和所选运行模式。Native 检查 Bubblewrap 和 GDAL Python 栅格绑定。OCI 要求所选 Docker 或 Podman 引擎可用，并使用 Linux 后端。必需项通过而有可选项失败时，界面显示 **环境就绪 · 可选功能受限**。选择对应平台命令旁的 **复制**。使用源码仓库时，可从仓库根目录运行 `node scripts/gis-doctor/cli.mjs --profile all --human` 检查源码配置的依赖。[配置诊断命令行工具](../../scripts/gis-doctor/README.zh.md#run-diagnostics)

| 检查项 | 启动器显示的平台修复命令 |
| --- | --- |
| Native 必需的 GDAL Python 绑定 | Fedora 或 Debian/Ubuntu · `sudo dnf install python3-gdal` 或 `sudo apt install python3-gdal` |
| Windows 或 macOS 下使用 Podman 时必需的 OCI 引擎 | 引擎已安装且虚拟机已配置时，执行 `podman machine start` |
| Linux 下用于 QGIS 交互的可选 Xpra 和 HTML5 客户端 | Fedora · `sudo dnf install xpra` 和 `sudo dnf install xpra-html5`。Debian/Ubuntu · `sudo apt install xpra` 和 `sudo apt install xpra-html5` |
| 宿主机手工转换栅格时可用的 `gdal_translate` | Fedora · `sudo dnf install gdal`。Debian/Ubuntu · `sudo apt install gdal-bin`。macOS · `brew install gdal`。使用 Conda 的 Windows · `conda install -c conda-forge gdal` |

<a id="activate-domain-tools"></a>

### 选择场景并按需启用领域工具

签名发行版最多提供六种场景预设。每个预设组合适合特定任务的整合包，并显示所需的部分 `lib/` 领域能力。

| 启动器预设 | 适用任务 | 包 ID |
| --- | --- | --- |
| 可达性分析 | 路网可达性与服务范围 | `gis-pack-scenario-accessibility` |
| 航测重建 | 航摄影像重建与点云处理 | `gis-pack-scenario-aerial-reconstruction` |
| 变化检测 | 比较不同时期的影像 | `gis-pack-scenario-change-detection` |
| 地块制图 | 叠加地块数据并制图 | `gis-pack-scenario-parcel-map` |
| 测量建模 | 处理测量成果并建立三维模型 | `gis-pack-scenario-survey-model` |
| 流域制图 | 划分流域并制作专题地图 | `gis-pack-scenario-watershed-map` |

默认的 `gis-core` 配置启动时不挂载按需库。可在 [`lib/index.json`](../../lib/index.json) 中查询能力归属。当前配置或所选整合包允许使用某个领域后，智能体可将规范工具名传给 `gis_set_active_tools`，替换下一次模型调用的工具选集。

<a id="approve-and-activate-extensions"></a>

创造模式需要打包时使用 `--include-dev` 的发行版。每次验签或启动包含 `gis-pack-geoai-dev` 的实例时，都需要单独完成 dev-auth 授权。开发包与全工作台包分开选择。源码部署的 `gis-dev-authoring` 配置要求设置 `GIS_AUTHORIZE_GEOAI_DEV=1`。[扩展编写](../../packages/gis/agent-plugin-creation/README.zh.md)

### 复制地块制图入门数据

创建工作区后，在宿主机从签名发行版复制确定性生成的合成样例。样例包含 `entrances.gpkg`、`flood.gpkg`、`dem.tif` 和 `dem-style.json`。空间数据使用以米为单位的 `EPSG:32654`。向导负责建立工作区，样例由宿主复制函数准备。

将两个参数换成宿主机上的绝对路径。第一个使用 `install` 返回的版本目录，第二个使用应用已经授权写入的真实、非隐藏工作区。函数以排他方式创建 `parcel-map-starter`，目标已有文件、目录或符号链接时会拒绝复制。[样例数据与制图输入](../../packages/gis/map-production/README.zh.md)

```sh
node --input-type=module -e "
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [release, workspace, directory] = process.argv.slice(1)
const helper = join(release, 'runtime/packages/gis/map-production/lib/copy-starter.js')
const { copyStarterDataset } = await import(pathToFileURL(helper).href)
console.log(copyStarterDataset(workspace, directory))
" "<installed-release>" "<workspace>"
```

在启动器中选择 **保存并验签**，再选择 **启动工作台**。为会话使用该实例的工作区。首张地图需要可用的 PyQGIS/GDAL 后端，以及覆盖中文标题和图例的字体。[制图运行要求](../../packages/gis/map-production/README.zh.md)

<a id="ask-the-ai-directly"></a>

## 直接这样跟 AI 说

将提示词粘贴到工作台。样例、模型和工具就绪后，可把制图作为三分钟练习。实际用时取决于模型响应和本地处理速度。

**制作第一张地图**

> 请用当前工作区中 parcel-map-starter 的数据。给 entrances 图层做 50 米缓冲，不溶解，保存为 buffers.gpkg。与 flood.gpkg 的 flood 图层求交，保存为 flood-exposure.gpkg。用 dem-style.json 设置 dem.tif 样式，叠加求交结果，绘制固定版式的 flood-exposure.png，标题为「地块入口洪水风险图」。用求交和 PNG 的生产调用 ID，以 bundle-mixed-v1 模式导出 parcel-delivery.zip。报告成果路径、坐标系和求交要素数量。目标已存在时使用新的输出名称。

**检查环境与能力**

> 请检查本会话已获准使用的 GIS 能力，报告宿主环境的就绪状态和检查时间。找出地块制图缺少的前置条件。就绪状态未知或已过期时，告诉我应在启动器里检查什么。只进行只读检查。

**发现按需领域**

> 请找出已安装的制图和地形派生 lib/ 能力，说明哪些工具当前可用、哪些需要启用后在下一步生效，以及需要什么整合包或授权。更改工具选集前先问我。

**规划缺口并申请创造模式**

> 请评估 wet-grid-persistence 能力，用于统计一年内至少九个月达到月降水阈值的网格。先查已获准的工具或已审批扩展，再查符合启用条件的 lib/ 工具。只有确认缺少该能力时，才为工作流草稿准备创造模式申请，列出输入、阈值、单位和样例检查。暂停并等待开发授权与人工审查。若可信宿主支持草稿回填，请由宿主仅绑定已获批的签名快照，返回运行供重新审批。若状态未知或受策略禁止，报告状态并停止。

<a id="use-the-workbench-and-review-approvals"></a>

## 操作工作台并核对审批

**阅读成果卡片。** 在简体中文界面，**矢量处理与空间关联**、**地图制作** 和 **GIS 成果交付** 等卡片会显示状态、已有的核验事实和成果路径。展开 **原始参数与输出** 可查看默认折叠的参数和 JSON 结果。

**阅读能力引导。** 只读的 **GIS 能力引导** 卡显示当前已获准的工具、候选能力和缺口评估。候选条目提示你核对启用条件。更换整合包请到启动器主窗口操作。会话工具选集只适用于已获准的工具。

![GIS 能力引导卡显示当前可用、可启用与缺失的能力](../assets/manual/manual-capability-guidance.png)

**将选中要素带入对话。** 在矢量预览中点选要素，再用 **添加选择到对话** 将其引用加入消息草稿。核对草稿后发送。动图使用另一份矢量数据演示这项操作。

![在矢量预览中点选要素并加入对话草稿](../assets/manual/manual-demo-vector-selection.webp)

**核对工作流审批。** 在工作流页签中查看 **待批准的运行摘要**，核对工作流图（`graphDigest`）、参数（`paramsDigest`）、资产快照（`assetSnapshotDigest`）和资源预算（`budgetDigest`）四项摘要。用 **复制** 获取完整值。核对显示的修订号 `revision` 和租约代次 `leaseGeneration`，再选择 **批准**。宿主按当前运行核对这六项值。如果有变化，先查看刷新后的运行再审批。[工作流审批](workflows.zh.md)

**在启动器中更换整合包。** 从 **本地实例** 选择实例。若实例正在运行，选择 **停止工作台**。在 **均衡整合包** 中修改选择，再选择 **保存并验签** 和 **启动工作台**。开发包在验签和启动时分别弹出授权确认，每次授权仅对该操作有效。

<a id="execute-and-deliver"></a>

## 核验成果与科学边界

分享前，检查同一次会话里的文件和凭据。

| 成果 | 核验内容 |
| --- | --- |
| GeoPackage 和 PNG | 样例的 `flood-exposure.gpkg` 求交结果包含两个要素，坐标系为 `EPSG:32654`。打开 `flood-exposure.png`，检查 1260 × 840 像素的图像、标题、图例和 DEM 上勾边的求交区域。 |
| 混合交付 ZIP | `gis.delivery.export` 使用 `bundle-mixed-v1` 模式时，`callId` 是求交生产调用 ID，`mapCallId` 是 PNG 生产调用 ID。检查 `parcel-delivery.zip` 中的 `data/source.gpkg`、`map/map.png`、`report.json` 和 `MANIFEST_SHA256.json`。对照清单和凭据核对归档内文件的摘要及生产调用 ID。 |

在已授权工作区内使用数据文件和工作目录。工作区内的会话路径应避免以点开头的目录段，元数据索引会拒绝隐藏的会话子目录。样例可检验缓冲、叠加、制图和交付流程。评估真实洪水暴露前，应使用已核验的数据、坐标系、单位和适当的质量检查。[交付格式与凭据](../../packages/gis/delivery-export/README.zh.md)

能力发现以只读方式读取私有体检快照。默认一分钟后就绪状态即过期。宿主可配置有效期（TTL），上限为 15 分钟。过期后，就绪状态在刷新前为未知。在启动器里选择 **重新检查** 后再查询。[体检快照设置](../../packages/preset/gis-context-bridge/README.zh.md)

创造模式下，可信宿主离线试跑候选算子或编解码器代码。试跑通过并获明确人工批准后，宿主使用 Ed25519 签署经过审查的载荷。执行时核对签名、载荷和当前启用状态。签名撤销日志及独立保护的检查点会阻止使用已撤销的快照或恢复陈旧日志。主动回滚时，从历史中选择符合条件且通过验证的快照。[签名、撤销与回滚](../../packages/gis/agent-plugin-creation/README.zh.md)

可信的宿主集成可将确切的签名快照回填到原会话中仍有效的草稿。草稿与交接请求存于内存。回填成功后，现有 SQLite v4 工作流存储会记录一条待重新批准的运行。核对工作流中的快照标识，再批准新运行。[工作流存储与操作](../../packages/schedule/schedule/README.zh.md)

<a id="pin-hot-plug-assets"></a>

资产快照可固定样式、规则等数据以便复现。请将资产快照与可执行扩展分别固定。[资产注册表](../../packages/gis/asset-registry/README.zh.md#read-a-pinned-snapshot)

<a id="recover-from-common-errors"></a>

## 常见错误与快速恢复

| 现象 | 恢复方式 |
| --- | --- |
| 出现 `FULL_LAUNCHER_RESTART_REQUIRED`，或预算仍显示原上限 | 完成进行中的任务，退出并重新打开整个启动器。恢复工作前在 **代理用量** 中核对上限。 |
| 缺少 `xpra`、`xpra-html5` 或 `gdal_translate` | 必需运行环境和制图后端就绪时，可继续地块制图练习。如需 QGIS 交互或宿主机栅格转换，安装相应的可选依赖，再选择 **重新检查**。 |
| 隐藏工作区路径被拒绝 | 使用实例工作区本身或授权工作区中的可见子目录，如 `projects/first-map`。在该处重新打开会话，再对获准文件重试。 |
| 没有开发包，或授权被拒绝 | 使用打包时指定 `--include-dev` 的可信发行版。选择 **GeoAI 开发 · 需授权**，避免同时选择全工作台包，然后分别确认验签和启动。 |
| 复制起步数据返回 `EEXIST` | 保留现有目标。若这就是所需样例，可直接复用。也可在复制命令末尾追加新的 ASCII 子目录名作为第三个参数，如 `parcel-map-retry`。同步改写提示词中的路径。 |
| 出现 `CREDENTIAL_UNAVAILABLE` 或 `CONFIGURE_TARIFF` | 解锁当前用户的凭据库，核对条目名称和模型 ID。检查策略是否为该模型配置了有效费率。修改已有策略后，完整重启启动器。在向导中时重新做离线检查。 |
| 出现 `PROBE_FAILED` 或 `BUDGET` | 重试计费探测前，检查网络、模型可用性，并在 **代理用量** 核对待结算费用和剩余预算。策略按模型上下文上限和较高的 Token 费率预留费用。 |
