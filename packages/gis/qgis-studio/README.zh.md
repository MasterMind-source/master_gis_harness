---
description: "离屏渲染可信 QGIS 工程、拾取要素并交换制图文档。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-qgis-studio

[English](README.md) | 中文

## 概述

QGIS Studio 将会话已保存的工程渲染为 PNG，并按显示像素拾取要素。布局桥接服务与制图插件交换 QML、SLD 和 QPT 文档。默认地图渲染使用工程坐标中的有效保存范围，或使用图层全图范围。预览编辑保留在内存中。桌面编辑使用私有工程副本，宿主可提交或丢弃副本。

## 目录

- [配置](#configuration)
- [切换工程与恢复编辑](#switch-projects-and-recover-edits)
- [渲染与选择](#rendering-and-selection)
- [制图](#cartography)
- [桌面交接](#desktop-handover)
- [桌面串流](#desktop-streaming)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="configuration"></a>
## 配置

插件包默认禁用。主入口挂载 `gis-qgis-studio`，`./layout-bridge` 挂载 `gis-qgis-layout-bridge`。两个入口均依赖原生工具注册表。桥接服务还依赖 Studio。

要允许工具打开工程，请在 Studio 配置中将 `trustedRoots` 设为已审阅工作区的规范绝对路径列表。默认列表为空。会话目录必须位于其中一个根目录内或与其相同。如果目录超出这些根目录或经符号链接访问，`status` 和 `list_projects` 会报告 `UNTRUSTED_WORKSPACE`。默认 `python` 为 `/usr/bin/python3`，`timeoutMs` 为 15000。仅授权可信工作区，工具可打开其中的工程并提交桌面编辑。

宿主调用 `ctx.gisQgisStudio.open(sessionId, binding)`，传入获准的绝对路径 `workspaceRoot`、以 `.qgz` 或 `.qgs` 结尾的相对路径 `projectPath`、PyQGIS 解释器绝对路径 `python`、正整数请求时限 `timeoutMs` 和非负初始版本 `initialRevision`。可选的 `assets` 将已批准的 ID 映射到含 `format` 和 XML 正文 `document` 的可信文档。仅打开已审阅的工程、数据源和文档。进程的私有配置隔离设置和缓存，不提供运行不可信工程的操作系统沙箱。

<a id="switch-projects-and-recover-edits"></a>
## 切换工程与恢复编辑

直接分析数据文件时无需检查 QGIS 工程或桌面环境。使用 `gis.qgis.handover` 的 `list_projects` 列出获准工作区内的工程路径，并用 `open` 打开。工程已打开时，向 `switch` 传入目标 `projectPath` 和当前 `projectId`、`leaseGeneration`。Studio 完成已接收的请求并等待 Qt 退出，再以更高的租约代次打开目标工程。查看器请求传入当前租约可以让旧工程的请求收到 `STALE_LEASE`。

每次成功的持久编辑都会替换 `.gis-studio-drafts/` 下的工程草稿。切换和关闭会保留草稿。崩溃后 Studio 重新打开已保存的工程，`open`、`switch` 和 `status` 返回 `draftRecovery`。向 `recover_draft` 传入当前租约，即可在内存中恢复草稿并渲染预览。可在 `draft` 中传入提示里的 `projectDigest`、`revision` 和 `lease` 检查目标。对应旧文件内容的草稿仅可丢弃。

向 `save` 传入当前租约可替换已保存文件并清除草稿。Studio 会在替换前核对已保存文件的摘要。调用 `discard_draft` 时传入当前租约和 `projectRevision`，并在 `draft` 中传入草稿的 `projectDigest`、`revision` 和 `lease`。Studio 会等待已接收的编辑完成再核对两个版本。若返回 `STALE` 或 `STALE_LEASE`，内存编辑和草稿均保留。宿主可调用 `listProjects`、`switchProject`、`projectState`、`recoverDraft`、`discardDraft` 和 `save` 使用相同功能。宿主的恢复结果包括 PNG。

输入或表达式无效、缺少必需的工程参数时，工具返回 `INVALID_ARGS`。现有工程租约失效时，工具保留 `STALE_LEASE`，请核对活动工程及其代次。运行故障也保留原错误，请根据提示检查运行环境。

<a id="rendering-and-selection"></a>
## 渲染与选择

通过 `gis.qgis.handover` 的 `open` 动作传入会话相对路径 `projectPath`。将返回的 `projectRevision` 和 `view` 传给 `render`。将返回的版本与 `requestSeq` 和 `pixel` 一起传给 `pick`。结果 `selection` 为要素标识或 null。在[数据预览](../data-preview/README.zh.md)中打开同一个 `.qgz` 即可查看当前帧并添加选择。使用 `close` 停止工作进程并释放锁。

在返回的工作进程对象上调用 `render({ width, height, extent })`。宽高各支持 1–4096 像素。范围按西、南、东、北顺序使用工程坐标。显示 PNG 时保留返回的实际范围、`projectRevision` 和 `requestSeq`。新渲染或编辑会使旧帧失效。收到 `STALE` 时丢弃该结果并使用最新帧。

将该帧及以左上角为原点的像素 `{ x, y, layerId? }` 传给 `pick`。Studio 在首个匹配的可见矢量图层中返回四像素内最近的要素，未命中则返回 null。通过[数据预览](../data-preview/README.zh.md)的 `qgisClickBack` 传递结果。宿主在添加附件及发送时检查版本、图层 ID、数据摘要和要素 ID。

调用 `worker.interact(revision, command)`，或向 `gis.qgis.handover` 传入 `action: "interact"`、`projectRevision` 和 `command`。结果包含下次调用使用的版本。成功修改会递增版本并使旧画布帧失效。输入被拒时保留原有编辑和帧。

`query_attributes` 返回列名和类型，行中的标量值按列顺序排列。查询基于矢量图层当前子集，并应用可选的 `filterExpression` 和 `selectedOnly` 后计数，再按 `orderBy` 排序，以要素 ID 打破并列。用 `offset` 和 `limit` 分页。`totalCount` 为图层子集数量，`filteredCount` 为查询筛选后的数量。超过 JavaScript 安全整数范围的 ID 使用十进制字符串。

`select_features` 在表格和画布之间共享每个矢量图层的选择。传入 `fids`、工程坐标下的 `bbox`，或带工程单位容差的 `point`。点选最近的要素，框选所有相交要素。支持 `replace`、`add`、`toggle` 和 `clear`。结果包含所选 ID、可获取的工程坐标范围和数量。用返回的版本渲染即可看到高亮。单独选择要素不会将工程标记为有未保存编辑。

<a id="cartography"></a>
## 制图

使用 `ctx.gisQgisLayoutBridge.current(sessionId, workspaceRoot)` 访问同一工程。`inspect()` 返回按顺序排列的图层元数据、以毫米为单位的页面尺寸和地图框。`exportDocument` 读取图层的 QML、SLD 或布局的 QPT。`importDocument` 接收可信文档和目标图层 ID 或新布局名称，并核对先前读取的版本。

`sync` 可更改图层显隐或顺序、应用获准的样式、添加模板，或更新指定地图框的图层及其自身坐标系下的范围。每次成功编辑都会递增版本。请求被拒或进程退出后应重新读取工程。

将 `registryRoot` 设为资产注册表的规范绝对路径后，编辑操作会实时解析 QML 和 QPT。用 `assetId` 或 `asset_id` 指定文件名主干（例如 `streets`）或带包名的 ID（例如 `survey:styles/streets`）。未固定的引用使用当前启用的快照，`version` 使用包含该资产版本的最近一次已提交快照，`snapshotDigest` 或 `snapshot_id` 固定到指定的已提交快照。检查结果中的 `style_asset` 和 `template_asset` 返回快照与文件摘要。用 `replace: true` 更新同名布局。用 `renderLayout(layoutId, revision)` 或桥接工具的 `render` 编辑渲染布局首页。注册表模板支持静态地图、文本、图例、比例尺和形状。

`set_layer_style` 可编辑不透明度、应用命名色带或十六进制颜色数组，并更改分类。支持 `single`、`categorized` 和 `graduated`。矢量分类使用字段，栅格分类使用波段。栅格的单一模式采用单波段连续着色。分级支持等距、分位数、自然断点和美观断点。已有的资产引用记录所应用的源文档。

`set_layer_filter` 应用矢量子集筛选并返回要素数量。表达式支持字段名、字面量、比较和布尔运算。传入 `null` 可清除筛选。筛选成功后，超出新子集的要素会从选择中移除。收到 `INVALID_EXPRESSION` 时原筛选仍然有效。

`inspect_layout` 返回布局元素 ID、毫米单位的几何参数和各类元素的专有属性。向 `update_layout_item` 传入元素 ID 和 `changes` 对象。标签采用纯文本，字号以磅为单位。地图框可指定其自身坐标系下的范围，或比例尺分母。比例尺元素的标题会设置其单位标签。用返回的版本渲染布局可查看编辑结果。

<a id="desktop-handover"></a>
## 桌面交接

请使用支持 POSIX `flock` 的可写本地文件系统。宿主从打开到关闭工程始终持有 `<project>.qgz.studio.lock` 的文件描述符，包括重启 Qt 和替换已保存文件期间。第二个写入者会收到 `LOCK_CONFLICT`。关闭后请保留锁文件和 `<project>.qgz.studio.state`。Studio 通过原子替换状态文件记录租约代次及发布前后的摘要。若记录无法解析，Studio 会发出警告并保留草稿供核对。宿主崩溃时，内核也会在最后一个描述符关闭后释放锁。

在 Studio 上调用 `beginModeAHandover(sessionId)`。Studio 会等待已排队的请求完成，若预览有未保存编辑则返回 `DIRTY_PROJECT`。干净的预览经 `handing_over` 进入 `mode_a`。仅宿主收到 `privateCopyPath`。交接和桌面编辑期间暂停所有预览调用，包括通过已有工作进程引用发起的编辑。

将桌面访问权限绑定到返回的 `LeaseKey` 中的 `sessionId`、`projectId` 和 `leaseGeneration`。每次连接均与 `lease(sessionId)` 核对这三项，并要求状态为 `mode_a`。用 `onLeaseChange(listener)` 订阅变化，离开 `mode_a` 或关闭时撤销访问权限，卸载时取消订阅。提交前先保存桌面编辑。Studio 会在读取或删除副本前停止托管的编辑器。外部编辑器须自行停止。

`commitModeAHandover(key)` 在原工程目录将候选文件刷盘，检查 ZIP 和工程 XML，再通过 PyQGIS 试读。它将已保存文件的当前 SHA-256 与 `baseSha256` 比较，通过重命名替换工程并同步父目录。`abortModeAHandover(key)` 丢弃副本并核对原文件摘要。两者成功后均重载模式 B，递增 `projectRevision`。提交还返回 `newSha256`。

副本无效或出现 `CAS_CONFLICT` 时，Studio 不会改写已保存文件。可中止交接以丢弃副本。若原文件已变，中止后预览仍不可用。收到 `WRITE_UNKNOWN` 时应停止编辑，核实已保存文件。写入中断后重新打开工程，文件摘要必须与记录的原文件或候选文件一致。Studio 不会重放写入操作。

<a id="desktop-streaming"></a>
## 桌面串流

交接前调用 `await studio.modeA.probe()`。模式 A 需要支持 HTML5 的 Xpra、Xvfb 和 QGIS。探测从 PATH 的绝对路径条目查找可执行文件，也可在 `helpers` 中按 `xpra`、`Xvfb` 或 `qgis` 指定绝对路径。探测最多等待一秒获取 Xpra 版本。`display: 'xvfb'` 表示已找到私有显示所需的 Xvfb。成功时返回 `xpraVersion`。不可用时返回 `backend: 'xpra'`、`fallbackMode: 'mode-b'` 以及 `reason.code` 和操作提示。此时启动会抛出 `MODE_A_UNAVAILABLE`，其 cause 包含探测结果。

将 `beginModeAHandover` 返回的租约传给 `await studio.modeA.start(lease)`。Studio 将按相对路径引用的本地图层复制到私有工作区，在独立 Xvfb 显示器上用全新配置启动 QGIS，并在 `timeoutMs` 内等待 Xpra 的私有 Unix 套接字就绪。宿主在该套接字上完成 WebSocket 升级，桌面进程无需监听 TCP。若启动失败并收到 `MODE_A_FAILED`，请中止交接，检查 Xpra 安装和图层路径后重试。

模式 A 需要 Linux 和 [bubblewrap 隔离](../sandbox-runner/README.zh.md)。若启动时收到 `ISOLATION_UNAVAILABLE`，请中止交接并检查 bubblewrap 和用户命名空间是否可用。Studio 不会直接在宿主上启动桌面。

工具动作 `mode_a_probe` 可在交接前检查辅助程序。执行 `begin` 后，已认证的所有者页面通过 `gisDataPreview.qgisDesktop` 依次调用 `mode_a_start` 和 `mode_a_ticket`，两次均传入会话 ID、动作、工程 ID 和租约代次。服务通过工具注册表执行动作，只有所有者页面收到包含一次性协议值的 `ticket`。签发票据需要正在运行的 Xpra 桌面。

在 Web 配置中，Studio 向 Web 服务器注册 `/api/gis/qgis-studio/desktop`。宿主在获准访问工程所属会话的操作中调用 `studio.modeA.gateway.mint(lease, invocation.peer)`。每张票据替换上张未使用的票据，有效期为 `ticketTtlMs` 毫秒（默认 15000，最大 60000）。升级请求的来源必须与监听地址同源，且通过认证的所有者 Peer、会话 ID、工程 ID 和当前租约代次均须匹配。离开桌面模式、代次变化或关闭工程会撤销票据并断开串流。

所有者页面使用 `ticket.url` 和 `ticket.protocols` 建立同源 WebSocket 连接。不要将一次性协议信息写入日志或帧内容。宿主读取 Xpra 更新，通过单向的 `QGF1` 帧发送完整的 PNG 图片。查看器校验每一帧后再显示。通过此连接发送输入会导致连接关闭。桌面操作须通过 `gisComputerUse` 单独审批。

即使工程锁丢失，紧急停止或操作结果未知时，Studio 也会撤销控制租约、清除待审批请求，并禁止发布该代桌面的修改。Studio 调用 `await studio.modeA.stop(sessionId)` 断开查看器连接、停止进程组，并在进程退出后删除运行目录。若无法确认停止结果，请在恢复前检查隔离进程。

<a id="dev-note"></a>
## 开发备注

一个常驻离屏子进程在 Qt 主线程上执行同步绘制和要素查询。每个进程独享主目录、XDG 目录、临时目录和 QGIS 配置。进程成功提供服务后若崩溃，旧帧立即失效，并自动尝试从已保存文件重载一次。重载失败时检查 `recoveryError` 并重新读取工程。

<a id="model-experience"></a>
## 模型体验

### 工程工具

#### 模型可见内容

`gis.qgis.inspect` 和 `gis.qgis.sync` 返回会话中已打开工程的工程、图层及布局元数据。`gis.qgis.handover` 返回预览帧元数据、拾取标识和辅助程序状态。涉及现有 `.qgs` 或 `.qgz` 工程的任务使用这些工具。独立数据文件使用文件工具或格式专用工具检查。交接操作包括 `status`、`begin`、`commit` 和 `abort`。提交和中止需要开始交接时返回的工程 ID 与租约代次。私有路径、渲染图片和 XML 留在宿主。用户明确添加的选择通过数据预览进入对话。

#### 令牌影响

启用的工具定义、返回的元数据和已发送的选择消耗令牌。平移和缩放不消耗令牌。

#### KV 缓存影响

更改已启用的工具可能改变请求前缀。预览帧不进入提示词。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 模式 B 读取本地 OGR 与 GDAL 图层。SHA-256 摘要涵盖数据文件和图层描述。共享文件内其他内容的变化也可能使选择失效。请使用没有待提交事务的独立数据文件。
- 模式 B 使用 Linux 文件描述符路径查找工程和存储草稿。每份草稿最多包含 8 MiB 的压缩工程数据，要素选择为临时状态。普通 `.qgs` 工程使用模式 B，支持保存内容独立的工程文件。
- 每页最多返回 200 行属性，每个图层最多选择 1,000 个要素。分类最多支持 64 类。栅格分类读取不超过 262,144 个像元的波段精确值。连续着色和栅格分级在每个轴向最多采样 256 个像元。
- 这是建议锁，所有写入者都须遵守。最终摘要和文件身份检查无法阻止忽略锁的进程在重命名的瞬间写入。
- Studio 接受含一个根目录 QGS 文件、解压总量不超过 512 MiB 的归档。仅提交工程归档。串流要求 OGR 或 GDAL 文件通过相对路径指向获准工作区内部。请使用单文件数据源，或配有标准小写扩展名附属文件的 Shapefile。私有工作区的数据编辑会被丢弃。
