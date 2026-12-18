# GIS 会话测试表

[English](README.md) | 中文

## 运行 W4 测试表

[核心工具](g1.json)和[工作区、项目与几何工具](v6.json)共用此 Runner。运行 resources 场景时将 `GIS_MAP_INPUTS` 指向含原版 `maki-8.2.0.tgz` 和 `2024_Gaz_state_national.zip` 的目录，由插件核验固定摘要。缺少输入时场景失败。真实调用时每个场景使用独立证据目录，隔离会话和清理操作。

[G2 场景](g2.json)设置 `isolated: true`，每个独立会话只接受一次 v2 工具调用。统计与时空场景使用 `L1_OCI`。三条路网场景一起使用 `L1_BWRAP`，将 `GIS_NETWORK_RUNTIME` 指向通过哈希校验的 NetworkX 3.6.1 wheel 解压目录。每次部署保留表内顺序。样本准备提供训练引用，拟合提供验证清单，建网提供路径与可达性输入。前置步骤失败时不传递引用。权重检查和时间查询返回内存结果，Runner 导出已持久化的结果并核对字节。

[G3 遥感场景](g3.json)使用 `L1_BWRAP`。将 `GIS_G3_INPUTS` 指向包含[固定样本目录](g3-inputs.json)的可信根目录。保留 `inputs/originals/` 下的原始数据及 `inputs/assets/` 下的窗口和声明。启动器逐行创建独立工作区，流式校验输入摘要，按会话核对磁盘收据并读回所有登记文件。整表真实运行时，各行证据保存在以场景 ID 命名的子目录。检测仅验证固定尺度模板匹配。

[G4 行业专题](g4.json)使用 `L1_BWRAP`，将 `GIS_G4_INPUTS` 指向[样本目录](g4-inputs.json)的可信父目录。每个工作区只复制固定输入，包括地质光谱的波长表。滑坡 CSV 和 MTBS 压缩包保留在 `inputs/originals/` 下。读回时核对磁盘收据、调用、输入摘要、完整摘要和全部产物，保留部分几何质检告警。

串行构建后，在获准进行真实路由测试时，使用 `L1_BWRAP` 和新的 `GIS_E2E_EVIDENCE` 目录运行 `node scripts/gis-e2e/lazy-activation.mjs deepseek-flash`。构建后的 GIS 配置逐个注册专题后端。基准将选择工具、延迟声明名称和登记说明发送给 Messages，只执行选择工具。权限周期为每次真实请求配对同一对话的全量声明基线。基线回复仅用于计量。联合核查 `trials.json`、`requests.json`、`attempts.json` 和 `ledger.json`。

每个 [G5 场景](g5.json)在独立会话中调用一个原生工具。使用 `L1_BWRAP`，将 `GIS_G5_INPUTS` 指向可信目录。在 `workspace/` 下按相对路径放置[固定输入](g5-inputs.json)，将 SFCGAL 库放入 `approved/`，GeoRinex 运行环境放入 `georinex/`，将 `gama-local` 和 `rnx2rtkp` 放在顶层。Runner 核对磁盘收据与调用身份，重新读取全部登记产物。带点的读回键指向嵌套 JSON 字段。

将 [G6 场景](g6.json)按顺序拆成每表一行，逐一运行。将 `GIS_G6_INPUTS` 指向含[固定样本](engines.mjs) `usgs-3dep.tif` 和 `areas.gpkg` 的目录。GRASS 与 GeoPackage 使用 `L1_BWRAP`，其余使用 `L1_OCI`，其中 SAGA 使用 `gis-oci-saga:v7`，Whitebox、OTB 与 PostGIS 使用 `gis-oci-cpu:v7`。在 Linux 上以 UID 1000 通过 `python3 -IB scripts/gis-e2e/g6-postgis.py <new-report.json> <command> ...` 运行 PostGIS 命令。脚本用 UID 26 启动数据库，通过匿名卷共享私有套接字，检查对端身份和越权写入拒绝，按距离核对点编号，最后清理容器和卷。

在 `L1_BWRAP` 下逐行运行 [G7 场景](g7.json)。将 `GIS_G7_INPUTS` 指向[固定样本](g7-inputs.json)中 assets 目录的上级，将 `GIS_G7_WHEELS` 指向匹配器与 COLMAP 的 wheel 目录，将 `GIS_ODM_RUNTIME` 指向含 `code` 和 `usr` 的已批准 ODM 根目录。检查按调用记录核对原生产物与输入摘要。对 COLMAP 还会从 SQLite 数据库核对逐图关键点数、通过验证的影像对数和内点数。

G8 将 `GIS_TEST_PACKS` 指向已签名测试包，每次运行将 `GIS_E2E_EVIDENCE` 指向新路径。用 `node --import tsx/esm scripts/gis-e2e/g8-host.mjs` 验证切包，再分别运行同目录的 `g8-web.mjs`、`g8-batch.mjs` 和 `g8-author.mjs` 验证 Chromium 点选、中断批次恢复和沙箱试运行。各项均调用真实模型。晋升只在测试会话内生效。

先运行 `node --import tsx/esm scripts/gis-e2e/g6-negative.mjs grass saga whitebox otb spatial`，再通过上述脚本仅传入 `postgis` 运行同一命令。负测在栅格命令运行或读事务打开时暂存文件并保持现场，检查共用沙箱的超时与取消路径、子进程退出、OCI 退出码 137 与容器销毁、发布事件和清理结果。每行 JSON 记录一次通过的中断检查。数据库探针使用测试查询，范围不含插件级超时错误码。

在已具备工作区依赖的仓库根目录使用 Node 24.9+，将 `GIS_SANDBOX_MODE` 设置为 `L1_BWRAP` 或 `L1_OCI`。原生夹具需要已批准的 `GIS_GAMA_BINARY` 和 `GIS_REGRESSION_RUNTIME`（锁定回归依赖的 site-packages 目录）。OCI 使用本地 CPU v7 镜像。

```sh
node --import tsx/esm --test --test-concurrency=1 scripts/gis-e2e/*.test.mjs
node --import tsx/esm scripts/gis-e2e/table-runner.mjs --mock scripts/gis-e2e/w4.json
```

获准在 Linux 真实运行后，先构建仓库，将 `GIS_TEST_PACKS` 指向可信 W2 均衡测试包目录，`GIS_E2E_EVIDENCE` 指向仓库外尚未创建的私有目录。将 `--mock` 换为 `--live`，在末尾追加模型名和提供方要求的单次响应 Token 长度。启动器独立进程验签旗舰包、认证本地工作台，并通过宿主专用代理发送每次 Messages 请求。仅该进程读取 Linux 内存凭据。测试表宿主在同一工作区执行工具，直接调用预览服务。账本不设费用上限。保留工作区、JSONL 会话、请求耗时、调用记录、扫描计数及 SQLite 数据库供独立核验。测试费率仅用于记账。模拟运行使用合成响应并移除临时文件。两种模式均串行运行，失败时返回非零退出码。

## 添加领域工作流

参照 [w4.json](w4.json) 和[可执行结构定义](verify.mjs)。每条多工具工作流需要唯一 ID、提示和三至五个不同的工具名，逐项指定精确参数、预期事实和独立读回字段。`$call0` 表示首次实际调用 ID，其他变量由可信部署提供。模型接收任务、参数与工具说明。最终 JSON 数组必须按工具顺序逐项复述全部 v2 事实，不得舍入或追加断言。仅通过历史 v1 QC 检查无法通过最终验收。`$ref` 指代前序工具生成的工作区引用。用 `preview: true` 要求宿主预览哈希匹配。多个工具共用一次请求时，用量按请求 ID 只汇总一次。

其他部署调用 `runTable(rows, adapter, deploy, signal)`。部署函数接收私有目录和清理回调注册函数，返回包含原生宿主、可写工作区和变量的 `{ctx, root, variables}`。会话及日志保存在该私有目录内。适配器返回含唯一 ID 和实际用量的 Messages 响应。新增文件格式的读回逻辑放在 [readback.py](readback.py)。缺少生产者授权、产物或检查即判该项失败。W4 夹具仅覆盖本地目录的一部分。
