# GIS 会话测试表

[English](README.md) | 中文

## 运行领域测试表

[核心工具](g1.json)和[工作区、项目与几何工具](v6.json)共用此 Runner。运行 resources 场景时将 `GIS_MAP_INPUTS` 指向含原版 `maki-8.2.0.tgz` 和 `2024_Gaz_state_national.zip` 的目录，由插件核验固定摘要。缺少输入时场景失败。真实调用时每个场景使用独立证据目录，隔离会话和清理操作。

真实测试表和启动 GIS 宿主的 G8 场景需要设置 `GIS_RESOURCE_BROKER_DB`。将其指向证据目录和工作区之外、由当前用户拥有的私有目录中的 SQLite 绝对路径。同一批次的每次启动共用此路径。新批次使用空账本，并独占测试宿主，因为各账本只统计自身的资源预留。

[G2 场景](g2.json)设置 `isolated: true`，每个独立会话只接受一次 v2 工具调用。统计与时空场景使用 `L1_OCI`。三条路网场景一起使用 `L1_BWRAP`，将 `GIS_NETWORK_RUNTIME` 指向通过哈希校验的 NetworkX 3.6.1 wheel 解压目录。每次部署保留表内顺序。样本准备提供训练引用，拟合提供验证清单，建网提供路径与可达性输入。前置步骤失败时不传递引用。权重检查和时间查询返回内存结果，Runner 导出已持久化的结果并核对字节。

[G3 遥感场景](g3.json)使用 `L1_BWRAP`。将 `GIS_G3_INPUTS` 指向包含[固定样本目录](g3-inputs.json)的可信根目录。保留 `inputs/originals/` 下的原始数据及 `inputs/assets/` 下的窗口和声明。启动器逐行创建独立工作区，流式校验输入摘要，按会话核对磁盘收据并读回所有登记文件。整表真实运行时，各行证据保存在以场景 ID 命名的子目录。检测仅验证固定尺度模板匹配。

[G4 行业专题](g4.json)使用 `L1_BWRAP`，将 `GIS_G4_INPUTS` 指向[样本目录](g4-inputs.json)的可信父目录。每个工作区只复制固定输入，包括地质光谱的波长表。滑坡 CSV 和 MTBS 压缩包保留在 `inputs/originals/` 下。读回时核对磁盘收据、调用、输入摘要、完整摘要和全部产物，保留部分几何质检告警。

串行构建后，在获准进行真实路由测试时，使用 `L1_BWRAP` 和新的 `GIS_E2E_EVIDENCE` 目录运行 `node scripts/gis-e2e/lazy-activation.mjs deepseek-flash`。构建后的 GIS 配置逐个注册专题后端。基准将选择工具、延迟声明名称和登记说明发送给 Messages，只执行选择工具。权限周期为每次真实请求配对同一对话的全量声明基线。基线回复仅用于计量。联合核查 `trials.json`、`requests.json`、`attempts.json` 和 `ledger.json`。

每个 [G5 场景](g5.json)在独立会话中调用一个原生工具。使用 `L1_BWRAP`，将 `GIS_G5_INPUTS` 指向可信目录。在 `workspace/` 下按相对路径放置[固定输入](g5-inputs.json)，将 SFCGAL 库放入 `approved/`，GeoRinex 运行环境放入 `georinex/`，将 `gama-local` 和 `rnx2rtkp` 放在顶层。Runner 核对磁盘收据与调用身份，重新读取全部登记产物。带点的读回键指向嵌套 JSON 字段。

将 [G6 场景](g6.json)按顺序拆成每表一行，逐一运行。将 `GIS_G6_INPUTS` 指向含[固定样本](engines.mjs) `usgs-3dep.tif` 和 `areas.gpkg` 的目录。GRASS 与 GeoPackage 使用 `L1_BWRAP`，其余使用 `L1_OCI`，其中 SAGA 使用 `gis-oci-saga:v7`，Whitebox、OTB 与 PostGIS 使用 `gis-oci-cpu:v7`。在 Linux 上以 UID 1000 通过 `python3 -IB scripts/gis-e2e/g6-postgis.py <new-report.json> <command> ...` 运行 PostGIS 命令。脚本用 UID 26 启动数据库，通过匿名卷共享私有套接字，检查对端身份和越权写入拒绝，按距离核对点编号，最后清理容器和卷。

在 `L1_BWRAP` 下逐行运行 [G7 场景](g7.json)。将 `GIS_G7_INPUTS` 指向[固定样本](g7-inputs.json)中 assets 目录的上级，将 `GIS_G7_WHEELS` 指向匹配器与 COLMAP 的 wheel 目录，将 `GIS_ODM_RUNTIME` 指向含 `code` 和 `usr` 的已批准 ODM 根目录。检查按调用记录核对原生产物与输入摘要。对 COLMAP 还会从 SQLite 数据库核对逐图关键点数、通过验证的影像对数和内点数。

G8 将 `GIS_TEST_PACKS` 指向已签名测试包，每次运行将 `GIS_E2E_EVIDENCE` 指向新路径。用 `node --import tsx/esm scripts/gis-e2e/g8-host.mjs --authorize-memory` 验证切包，再分别运行同目录的 `g8-web.mjs --authorize-memory`、`g8-batch.mjs` 和 `g8-author.mjs` 验证 Chromium 点选、中断批次恢复和沙箱试运行。各项均调用真实模型。通过 Web 选择整合包时，再传入 `--pack <id>`。缺少内存授权时，运行器拒绝启动隔离代理。批处理父进程通过同一代理请求草稿和恢复后的总结，两次请求共用一个预算上限。工作进程以空环境启动，通过进程间通信接收草稿。晋升只在测试会话内生效。

G8 Web 和 [Persona 测试](persona-harness.mjs) 需要 Chromium 沙箱。真实运行 `e2e-pipeline` 时，调用者必须向测试脚本传入 `--authorize-memory`。任一真实运行失败后，脚本停止调度剩余角色和视口。启动器在报告代理故障前扣除账本中已知的占用金额。若摘要中的费用未经核实，请先检查 `ledger.json` 再重新运行。

Web 冒烟测试默认关闭模型工具调用，核验站点点选结果。要运行自然语言任务，设置 `GIS_E2E_PROMPT` 并运行 `node --import tsx/esm scripts/gis-e2e/g8-web.mjs --authorize-memory --enable-tools --stage-data <srcDir>`。在提示中用 `data/<filename>` 引用输入。模型必须调用工具，且后续请求中必须包含与该调用匹配的成功结果。产物文件需另行核验。未提供提示时，默认任务要求核实站点文件大小和 SHA-256 摘要。

Web 工具任务默认使用已签名的旗舰测试发行版。将 `TMPDIR` 设为独立于证据目录和工作区的现有临时目录，并留出足够空间存放签名测试发行版及其安装副本。要选择独立的 GeoAI 与插件创作开发发行版并仅为本次启动授权，同时传入 `--include-dev --authorize-geoai-dev`。模型需要调用工具时，再传入 `--enable-tools`。[隔离启动器](live-host.mjs) 为开发 Host、插件激活、编解码器和可选的 QGIS Processing 配置同一个受信扩展存储和公钥。

在 `session.json` 的逐轮 `native.toolCalls` 中查看真实工具名、动作、结构化参数和 JSON 回执。统计 QGIS 探测或核验 `gis.workflow.create` 与 `gis.workflow.validate` 时，先将调用与模型请求关联。证据包含工具输入和回执，应保存在私有目录。

执行地形可视性和区间分类时，传入 `--pack terrain-hydro --authorize-memory --enable-tools`。传入 `--pack-config '{"gis-raster-classification":{"maxIntervalCells":262144}}'`，使用运行器以工作区为范围的默认配置启用分类。签名包编译器会完整替换已提供配置的专题插件行。Web 运行器先补全分类配置，再交给编译器。

执行空间查询时，传入 `--pack vector-data --authorize-memory --enable-tools --spatial-db-catalog <template.json>`。准备一个私有的版本 1 [目录](../../packages/gis/spatial-db/README.zh.md)，每个已批准数据集的 `sessionIds` 均为空数组。使用相对于暂存工作区的路径，并填写 SHA-256 摘要、修订标识、图层主键和字段类型。运行器在提交首轮前写入一份仅授权当前真实 Session ID 的私有目录副本，并在 `session.json` 记录授权。模板保留原样。

验证开发扩展流程时，传入 `--session-2 --include-dev --authorize-geoai-dev --authorize-memory --enable-tools`，将 `GIS_E2E_WEB_TURNS` 设为 JSON 对象数组，每项含 `prompt` 字符串。给第二个会话的首个提示添加 `"session":2`。上一轮完成且待处理请求、工具调用和审批均为零后，运行器在同一个 Web Host 中新建会话。运行器记录不同的 Session ID 和重置为 1 的轮次，原样提交提示且注入的扩展清单提示为零。要回应特定扩展卡片，在对应轮次添加 `approval`，例如 `{"action":"author","extensionId":"local-example","decision":"allow"}`。撤销轮次使用 `action:"revoke"`。运行器核对本地化卡片、Host 审计和绑定调用，并在 `web-approvals.json` 中记录自动点击及 Host 决定。

证据目录须使用不含隐藏段的新路径。可选的 `--stage-data <srcDir>` 将公开数据缓存复制到工作区中新建的 `data/` 目录。源目录本身可以隐藏。凭据须放在缓存目录之外。暂存时拒绝路径穿越、链接、隐藏条目和已有目标目录。使用 QGIS Processing 时，将 `GIS_QGIS_PROCESSING_SHA256` 设为可信可执行文件的 64 位小写十六进制摘要。可选的 `GIS_SCIENTIFIC_MEMORY_TIER_GIB` 仅接受 `6`。

先运行 `node --import tsx/esm scripts/gis-e2e/g6-negative.mjs grass saga whitebox otb spatial`，再通过上述脚本仅传入 `postgis` 运行同一命令。负测在栅格命令运行或读事务打开时暂存文件并保持现场，检查共用沙箱的超时与取消路径、子进程退出、OCI 退出码 137 与容器销毁、发布事件和清理结果。每行 JSON 记录一次通过的中断检查。数据库探针使用测试查询，范围不含插件级超时错误码。

在已具备工作区依赖的仓库根目录使用 Node 24.9+，将 `GIS_SANDBOX_MODE` 设置为 `L1_BWRAP` 或 `L1_OCI`。原生夹具需要已批准的 `GIS_GAMA_BINARY` 和 `GIS_REGRESSION_RUNTIME`（锁定回归依赖的 site-packages 目录）。OCI 使用本地 CPU v7 镜像。

测试按需启用前先构建工作区。用原生 Node 运行该套件，让三维预览器从 `lib/` 读取打包后的脚本和许可证。其他套件通过 `tsx` 解析工作区源码导入。

```sh
node --test scripts/gis-e2e/lazy-activation.test.mjs
find scripts/gis-e2e -maxdepth 1 -name '*.test.mjs' ! -name 'lazy-activation.test.mjs' -exec node --import tsx/esm --test --test-concurrency=1 {} +
node --import tsx/esm scripts/gis-e2e/table-runner.mjs --mock scripts/gis-e2e/w4.json
```

获准在 Linux 真实运行后，先构建仓库，将 `GIS_TEST_PACKS` 指向已签名的均衡整合包目录，`GIS_E2E_EVIDENCE` 指向仓库外尚未创建的私有目录。将 `--mock` 换为 `--live`，在末尾追加 `<model> <max-response-tokens> --authorize-memory`。启动器独立进程验签旗舰包、认证本地工作台，并通过宿主专用代理发送每次 Messages 请求。运行真实测试表、G8 和延迟激活时，将 `GIS_LAUNCHER_ENV_FILE` 设为证据目录外普通文件的规范绝对路径。仅代理读取密钥。缺少凭据或凭据不可用时，运行停止并报告 `UNVERIFIED`。测试表宿主在同一工作区执行工具，直接调用预览服务。串行测试表的账本默认上限为 8,388,608 个测试单位，可用 `GIS_E2E_BUDGET_CAP` 调低。按货币计费时，同时设置该上限以及每个 Token 的 `GIS_E2E_INPUT_RATE` 和 `GIS_E2E_OUTPUT_RATE`，均以十亿分之一货币单位的整数表示。上限不得超过按较高单价预留四次完整上下文的费用。保留工作区、JSONL 会话、请求耗时、调用记录、扫描计数及 SQLite 数据库供独立核验。测试单位不能用于估算提供方费用。模拟运行使用合成响应并移除临时文件。两种模式均串行运行，失败时返回非零退出码。

场景 3 使用 `GIS_E2E_V14=1` 和独立核验的 `GIS_LAUNCHER_NODE_SHA256`，在签名测试发行版中启用发现与摘要绑定。自选 Python 时同时设置 `GIS_LAUNCHER_PYTHON` 和 `GIS_LAUNCHER_PYTHON_SHA256`。代理按模型 ID 使用版本化离线美元费率，拒绝显式输入输出费率。`GIS_E2E_BUDGET_CAP` 以十亿分之一美元为单位，默认允许四次完整上下文预留。`launcher-verification.json` 记录已核验的摘要、计价版本和费率。

工作区依赖使用软链接时，将真实矩阵的 `--release-install` 指向整合包生成器的输出目录，其中须有 `balanced/` 和 `runtime/gis-runtime-closure.json`。隔离启动器校验物化运行时，并将其安装为签名的 `dev-test` 发行版。

旅程 C 通过计费图像通道内联发送基线 PNG。用 `image-replies.json` 中的请求 ID 关联 `ledger.json`。账本按 base64 编码后的字节计量，PNG 摘要按解码后的字节计算。对比通过需要有效评语、已应用的单页修订和两次核验过的渲染。测试程序在发布包之外留存 `before.png`、`after.png`、相应的 QPT 和 `revision.json`。在 `journey-result.json` 中查看像素差异和最终选用的制图包。

旅程 D 固定经过验证的资产快照，并将四项摘要的审批绑定到签名部署。重投影检查点完成后，运行器在缓冲节点调度前注入已退出的进程作为 SQLite 租约持有者。在 `journey-result.json` 中查看接管后的租约、原检查点凭据、各节点唯一一次完成的执行记录，以及关联产物摘要的独立 OGR 读回结果。

旅程 E 使用带预构建试跑器的物化开发版，将本地创作密钥存放在证据目录之外的私有暂存区。在 `session-2-operator.json` 中检查会话 2 对会话 1 发布快照的发现和执行。隔离的 stdio MCP 测试服务暂扣请求时，运行器在内容中心点击重新连接。放行请求前检查旧连接代次处于 `draining`，随后核验新代次。查看者拒绝检查覆盖本地宿主网关。

重试未完成的旅程时，指定单个旅程、`--retry` 和同一 `--out`。运行器核验结算状态和可用预算后，将已扫描的证据保存在 `batch/attempts/`，并复用原矩阵账本。

使用 `--verify --out <dir>` 核对已完成旅程、归档尝试和账本，并检查扫描结果，无需启动旅程。

五个旅程全部通过后执行 `--summarize --out <dir>`。`summary/matrix-summary.json` 记录实际整合包覆盖和批次费用。通过 `--env-file <path>` 提供旅程使用的凭据文件，可扫描整个输出目录中的凭据和私钥。隔离扫描进程将结果写入 `summary/scan.json`。省略 `--env-file` 时，私钥扫描结果写入 `summary/private-key-scan.json`。

## 准备公开场景输入

使用安装了 GDAL、NumPy 及所选场景驱动的 Python 3。S3 需要 NetCDF 和 Parquet 驱动，S4 需要 COG 驱动，S5 需要在 `PATH` 中提供支持 LAS/LAZ 的 `pdal`。

```sh
python3 -B scripts/gis-e2e/prepare-public-data.py --cache-dir "$GIS_PUBLIC_CACHE" --scenario s2
python3 -B scripts/gis-e2e/prepare-public-data.py --cache-dir "$GIS_PUBLIC_CACHE" --scenario s2 --validate-only
```

将 `GIS_PUBLIC_CACHE` 设为本地目录，选择 `s1` 至 `s6` 或 `all`。准备脚本通过免登录的公开 HTTPS 数据源取数。每个完成的场景有独立目录及 `manifest.json`，记录来源 URL、字节数和 SHA-256 摘要。复用已有场景与离线校验均核对同一份清单及 GIS 属性。每个 GeoPackage 只能包含一个图层，名称须匹配 `[A-Za-z][A-Za-z0-9_]{0,62}`。保留前缀 `gpkg_` 和 `sqlite_` 不区分大小写。若图层名含连字符，请重新准备一份缓存。场景出错时报告 `UNVERIFIED`。选择 `all` 时，脚本会继续检查其余场景，最后返回退出码 1。运行 GIS 工作流时暂存所选场景目录。

| 场景 | 公开来源与准备后的输入 |
| --- | --- |
| S1 | 将纽约市开放数据的建筑轮廓裁剪至曼哈顿，附中文标签，生成 WGS 84 与 UTM GeoPackage 以及受控的重复和自相交用例。 |
| S2 | 将 Copernicus GLO-30 裁剪至熊山附近的北向上 30 米方形 UTM 网格，GeoTIFF 标明以米为单位的 EGM2008 高程。 |
| S3 | NOAA PSL 2024 年 GPCP 月度降水 NetCDF，以及从纽约市开放数据裁剪并转换的建筑轮廓 GeoParquet。若已有 S3 缓存包含日度 OISST，请使用新的 S3 缓存目录。 |
| S4 | 两期 Earth Search Sentinel-2 L2A 影像，在 UTM 网格上提供 10 米绿光、红光、近红外 COG 和 20 米场景分类 COG。Copernicus GLO-30 裁剪件保留原生 1 角秒 WGS 84 网格和 EGM2008 高程，供重投影前进行空间划分。 |
| S5 | 将 USGS 3DEP 点裁剪至地形样区并输出 LAZ，同时提供受控的 GNU Gama 一维水准网，观测绝对容差为 10 毫米。 |
| S6 | 将 NOAA GHCN 站点 CSV 筛选至裁剪后的纽约市行政区面内。 |

## 添加领域工作流

读回响应上限为 1 MiB。栅格以 512 × 512 窗口扫描，报告有效像元数及无数据值。矢量最多采样 128 个要素，每条 WKT 最多 2,048 字符，采样行占用最多一半响应预算。读回确认遍历了全部要素时才报告总面积。Shapefile 回执须覆盖暂存的附属文件。GeoParquet 和 NetCDF 报告元数据。LAS/LAZ 报告文件头范围和最多 128 个点的分类样本。ZIP 流式校验存储或 DEFLATE 条目，解压数据上限为 8 GiB。

参照 [w4.json](w4.json) 和[可执行结构定义](verify.mjs)。每条多工具工作流需要唯一 ID、提示和三至五个不同的工具名，逐项指定精确参数、预期事实和独立读回字段。`$call0` 表示首次实际调用 ID，其他变量由可信部署提供。模型接收任务、参数与工具说明。最终 JSON 数组必须按工具顺序逐项复述全部 v2 事实，不得舍入或追加断言。仅通过历史 v1 QC 检查无法通过最终验收。`$ref` 指代前序工具生成的工作区引用。用 `preview: true` 要求宿主预览哈希匹配。多个工具共用一次请求时，用量按请求 ID 只汇总一次。

其他部署调用 `runTable(rows, adapter, deploy, signal)`。部署函数接收私有目录和清理回调注册函数，返回包含原生宿主、可写工作区和变量的 `{ctx, root, variables}`。会话及日志保存在该私有目录内。适配器返回含唯一 ID 和实际用量的 Messages 响应。新增文件格式的读回逻辑放在 [readback.py](readback.py)。`.geo.pdf` 读回检查渲染像元和地理参考仿射变换。矢量样本中存在无效几何时返回 `READBACK_INVALID_GEOMETRY`。缺少生产者授权、产物或检查即判该项失败。各测试表夹具覆盖其声明的本地目录子集。
