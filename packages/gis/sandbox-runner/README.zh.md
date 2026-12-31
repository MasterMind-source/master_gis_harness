---
description: "在隔离环境中运行 GIS 计算，核验后独占发布整组产物。"
kind: package-library
---

# @deepseek-ai/dsh-gis-sandbox-runner

[English](README.md) | 中文

## 概述

GIS 适配器通过 `withSandbox` 在私有快照上执行计算。宿主在提交前检查源文件身份、产物摘要和适配器的读回结果。目标已存在时，原有内容保持不变。

## 目录

- [用法](#usage)
- [数据完整性](#data-integrity)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与待办工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

Linux 宿主通过 `superviseGpu` 调用[固定训练监护器](host/gpu.py)。监护器和 [GeoAI 训练器](../geoai-lab/README.zh.md#dev-note)同时固定本地镜像 ID 和训练器 SHA-256。检测评测器使用独立固定的 CPU 镜像，经标准输出返回 JSON。可用 `gpuDeviceUuid` 指定物理 GPU。省略时，资源管理器按驱动枚举顺序尝试各 UUID。NVML 解析设备节点，无网只读容器通过 `CUDA_VISIBLE_DEVICES` 接收同一 UUID，内存与内存加交换上限相等，进程上限为 64。已启动的 OCI 实例在探测、执行和清理时使用同一份记录中的 CLI 和连接，绑定丢失时拒绝操作。

静态检查和地理留出评分均使用本地固定镜像 `gis-oci-eval:v7`，禁用网络和 GPU。`verify.py --eval-only` 核对镜像标签与固定 ID，并在评估入口的 Python 运行环境（`/opt/python/bin/python3.12`）中检查禁用包。运行器只读挂载经摘要核验的私有输入副本。对于 YOLO11，先按冻结划分核对发布清单与唯一测试场景，再仅将计算图和场景目录分别挂载到 `/best.onnx` 和 `/test`，交由镜像内的检测评估器处理。其他任务另行挂载受审评估程序。CPU 评估器拒绝 pickle 和对象数组。运行器在启动容器前拒绝不安全的扩展名、符号链接和路径越界。产物格式及读回结果见 [GeoAI 包](../geoai-lab/README.zh.md#dev-note)。

普通 CPU 工作进程的 `CUDA_VISIBLE_DEVICES` 为空，且不挂载 GPU 设备。视觉训练监护器核验已安装的[工作进程](host/vision_driver.py)摘要、请求的 UUID 和训练验证清单后才挂载私有副本。`pytorch_pixel_regression` 的输入数据仅含训练清单、六个训练和验证数组及验证窗口坐标。监护器核验这些文件的摘要，并将冻结划分与 ONNX 模型的摘要一同写入回执绑定的发布清单。最后一次心跳将相对 NVML 基线的显存峰值增量记录为 `peakVramBytes`。发生隔离时，`SandboxError.quarantine` 给出设备和待检查原因。

`withSandbox(spec, signal, inspect)` 为可信 GIS 适配器管理一次事务。适配器授权规范化工作区，指定包内 Python 程序、相对输入路径、字节配额、合并取消与超时的信号及完整产物集。省略目标时只支持探测或内存结果。宿主须提供带 SQLite 的 Python 3.13 以上版本。在 Windows 上，必须将 `GIS_HOST_PYTHON` 设为可信解释器的绝对路径。资源管理器要求 NTFS 目录的 DACL 受保护，仅显式授权给所有者，并允许子项继承。它持有主库、WAL 和 SHM 的句柄直到数据库关闭，并在切换到 WAL 时通过句柄核验并持有回滚日志。在 Unix 上，该变量可覆盖系统解释器。

`GIS_SANDBOX_MODE` 在 Linux 默认使用 `L1_BWRAP`，其他系统默认使用 `L1_OCI`。容器引擎通过 `GIS_OCI_ENGINE=docker` 或 `podman` 指定。默认使用本地预置的 `gis-oci-cpu:v7` 镜像，SAGA 使用 `gis-oci-saga:v7`。核准的运行库目录须与工作区分开。Linux 按适配器指定的路径只读挂载，OCI 要求镜像内预置相应资源。宿主助手确认退出并移除无网容器后才返回工作结果。OCI 仅允许 `time-cube`、`stat-pattern` 和 `stat-regression` 选择各自的 `/opt/venvs/<包名>/bin/python3`。缺少相应环境时任务失败。

[QGIS 桌面管理进程](host/desktop_isolation.py)始终使用 `L1_BWRAP`。它先以只读方式检查工程副本，再用可写的私有副本启动桌面。检查进程和桌面进程均无法访问原始工作区或宿主网络。

将 `image` 设为 `sci` 可使用离线镜像 `gis-oci-sci:v9` 的解释器。该配置默认选用 OCI，拒绝显式指定的 BWRAP 模式。宿主在每次启动前按固定镜像 ID 校验本地标签，随后按 ID 创建容器，禁用拉取和网络。科学工作进程成功结束时返回宿主实际使用的镜像 ID。若返回 `IMAGE_UNAVAILABLE` 或 `IMAGE_MISMATCH`，请对照 `host/runner.py` 的 `SCI_ID` 检查本地构建。

在 Linux 上发现元数据时，`withSandbox` 接受带有本地镜像和截止信号的 `scientific-inspection` 请求。执行器预留内存和一个 CPU 线程，以只读方式挂载已授权的数据集和读取程序，禁用网络和镜像拉取，并在返回受限的标准输出前移除容器。调用方在建立索引前复查数据源并校验响应。

在 POSIX 宿主上，OCI 执行器使用 GIS 宿主用户的 UID 和主 GID，使工作进程能够访问私有任务目录。任一 ID 为 0 时，执行器在创建容器前返回 `OCI_NON_ROOT_REQUIRED`。

算子、编解码器和工作流规划器按配置的信任域验证清单签名，无需加载创作插件。`RevocationReader.open(path, key, minCheckpoint)` 根据宿主独立保存的 `.gis-revocation-pins` 核验签名日志、检查点和防回滚记录。可选的外部检查点固定同一日志中已验证的前缀。状态缺失或不一致时，三种模式均拒绝访问。`checkSnapshotAccess` 要求执行时匹配已启用的快照，恢复审批时匹配已批准的清单摘要。撤销会阻止这两种操作。历史审计仅报告撤销状态，不授予执行权限。

使用 `refresh()` 打开新的读取器，验证日志保留当前固定的前缀。如果调用方共享同一个读取器，使用 `refreshCheckpoint()` 在该实例上采用已核验的检查点。刷新失败时保留原有检查点。

向 `withSandbox`、`runStaged` 或 `withWorkspace` 传入 `extensionSnapshot`。提供以已批准的 `snapshot_id` 结尾的绝对路径 `snapshotDirectory`、同一小写 ID 和从独立可信配置取得的 Ed25519 SPKI 公钥 `publicKeyPem`。可选的 `manifest_sha256` 固定签名覆盖的原始字节。根据签名中的运行配置选用 `gis-oci-cpu` 或 `sci`。请将快照库和签名密钥置于任务输入和部署目录之外。扩展任务停用共享字节码缓存，拒绝自定义部署、GRASS 和 PostGIS。

扩展任务需要宿主 Python 提供 `cryptography`。宿主先把 `manifest.json`、`signature.json` 和 `payload/` 复制到任务的私有暂存区，再对清单原始字节验签，核对快照 ID、文件路径、大小和 SHA-256。核验仅从暂存副本读取数据。每个元数据文件上限为 16 MiB。仅将验证通过的负载副本只读挂载到 `/extension`，并将其追加到隔离解释器的导入路径末尾。验签组件缺失或校验失败时，任务在工作程序启动前终止。清理阶段移除副本。

工作程序忽略调用方的 Python 环境设置，禁止通过 pickle、shelve 和直接调用 marshal 加载数据。科学计算启动程序用模块名和限定名标识 Dask 表达式类，以生成确定的任务标识。Python 防护仅覆盖当前工作解释器。请保留进程隔离，并审查扩展及其子进程代码。

设置 `GIS_SANDBOX_PYCACHE` 可让 Linux 的 `L1_BWRAP` 工作者通过固定目录句柄的只读挂载共享受信任的 CPython 字节码。此选项需要支持 `--ro-bind-fd` 的 bubblewrap。用部署所用的 Python 运行 `host/prewarm.py`，为标准库、指定的 `--module` 系统包和 `--app` 模块生成缓存。缓存必须是工作区和数据源之外、当前宿主用户拥有的私有目录。Python 校验源文件哈希，并在内存中编译缺失或过期的模块。OCI 和使用独立 Python 运行时的 ODM 继续使用各自的字节码。

在 Linux 上，wheel 解压空间受包内配置的 `privateTmpBytes` 限制。ODM 只读挂载获准镜像的 `usr`、`code`、`etc/alternatives` 和 `etc/fonts` 目录，分别限制 `/tmp` 和 `/tmp/datasets`。限额无效或运行时目录为符号链接时拒绝启动。

适配器用 `runStaged` 处理私有数据目录，用 `publishArtifacts` 发布核验后的整组结果。只读复核后，`runStaged` 复用 1 MiB 缓冲区复制到 `output`，逐个核对 SHA-256。新文件独占创建。`reserved` 必须始终指向同一个只有一个硬链接的预留空文件。失败时移除本次新文件，并将部分写入的预留文件恢复为空。调用方获得标准输出并负责已核验的暂存文件。需要 JSON 任务文件的工作程序使用 `withWorkspace`，由适配器声明输入字段和目标。消费端在临时目录重建相对路径，只导出指定结果。发布前另起一次只读运行，核验暂存文件。

构建路网时，`runStaged` 将包内的 `graph-contract.json` 纳入工作进程文件哈希核验。启动探测和计算均需要该文件。

三维转换探测与计算需要包内经过哈希核验的 `model-contract.json`。宿主通过 `publishArtifacts` 整组发布时，场景资源等文件可位于一级子目录内。辅助进程固定各级目录，在独占发布前核对完整文件清单、字节和身份。工作进程输出仍限单层文件名。

通过 `job.input` 读取冻结输入，用 `job.prepare` 添加派生数据，再调用 `job.run(request)`。工作进程从标准输入接收 JSON，只读访问 `/app` 和 `/input`，拥有私有 `/tmp` 和初始为空的 `/output`。后续调用只读打开首轮结果以独立检查。核验响应后，用 `job.artifact` 添加宿主生成的报告。回调返回后执行最终检查和同卷独占重命名，抛出异常可阻止发布。工作流的 `onInputSnapshot` 在工作进程执行前接收原文件的 SHA-256 和字节数。输出验证完毕后、宿主发出提交请求前，同步回调 `beforePublish` 可拒绝发布。

硬件探测返回主机设备、经验证的沙箱就绪状态和隔离层级。bwrap 检查在生产命名空间限制下启动 CPU worker。OCI 检查使用本地镜像，在禁用拉取且无网络的容器中运行。两项 CPU 检查均要求 Python 3.13 或更高版本以及就绪标记。运行器的 `probeOci` 在辅助进程失败或返回无效报告时返回 `OCI_PROBE_FAILED` 错误。CUDA 检查以 GPU 或 MIG UUID 运行固定计算。开启 MIG 的父设备本身不能确认硬件隔离。整卡透传在获得独占租约前按共享处理。Linux GIS 沙箱目前没有 ROCm 或 MPS worker。设备清单仅收录可从驱动取得稳定 UUID 的设备。

将 `@deepseek-ai/dsh-gis-sandbox-runner/hardware-advisor` 挂载为 `gis-hardware-advisor`，即可使用 `ctx.gisHardwareAdvisor` 和 `gis_hardware_advise`。工具实时采样硬件，返回带已核验事实和工作负载放置建议的 `gis.receipt.v2`。上下文可复用 `guidanceTtlMs` 内的样本，默认 60 秒。建议包含线程预算和预计内存上限。任意 GPU 工作负载需要通过验证的 MIG 实例。放置建议本身不提供资源预留或执行授权。

`withSandbox`、`runStaged` 和 `withWorkspace` 接受 1、2 或 4 档的 `memoryTierGiB`。资源管理器将总预留量限制在可用内存和物理内存 75% 中的较小值。工作流和显式 `memoryBytes` 均可调低这三档的授权。OCI 将 `--memory` 和 `--memory-swap` 同时设为授权值。原生进程选档后额外获得 1 GiB 虚拟地址空间用于库映射。未选档时，原生地址空间上限等于字节授权，默认 2 GiB。用 `resolveSandboxBudget` 查看这些限制。

仅使用 `sci` 镜像并以 `L1_OCI` 运行的工作进程可显式传入 `memoryTierGiB: 6`。工作流上限须允许完整的 6144 MiB，显式传入的 `memoryBytes` 必须等于 6442450944。授权不足时，运行器拒绝启动。此档位计算出的原生地址空间预算为 7 GiB，默认磁盘暂存配额为 8 GiB。OCI 应用 6 GiB 物理内存授权。受理时账本须无未结算租约，并且宿主内存和运行器可见的 Linux cgroup 层级都须在授权之外保留 1024 MiB 余量。默认账本仅协调当前操作系统用户的任务。独占授权结算前，同一账本上的其他任务须等待。

磁盘暂存配额默认为内存授权的两倍，最高 8 GiB，可用 `stagingBytes` 指定。每次运行和只读复核都在 `/tmp` 挂载新的私有目录。Linux 上任务根目录位于 tmpfs 时改用磁盘上的 `/var/tmp`。宿主启动前检查可用空间，运行期间和退出时核算文件总大小。超限时以 `STAGING_LIMIT` 停止任务。遇到 `DISK_FULL` 时请释放空间或调低配额。最终文件仍受 `outputBytes` 限制。

每项任务都在 `~/.local/state/dsh-gis/resource-broker.sqlite` 中预留 CPU 和内存。训练器还按 UUID 独占一块 GPU。可用 `GIS_RESOURCE_BROKER_DB` 指定共享的私有路径，也可注入调用方管理的 `governance.broker`。适配器请求的 `cpuThreads`、`gdalCacheMiB` 和内存受工作流预算限制。工作进程取后端上限与 `GDAL_CACHEMAX` 授权值（MiB）中的较小值作为 GDAL 块缓存上限。BWRAP 限制各工作进程的地址空间，包括原生库映射。工作进程设置的 `RLIMIT_AS` 软、硬上限均不超过继承的硬上限。OCI 限制容器内存。调度器在独占重命名前记录文件摘要，成功后确认发布。

`ResourceBroker.estimate` 使用实时 CPU 和内存测量值。如需 GPU 放置建议，请通过采样函数提供完整硬件档案。`reserve` 在写锁内采样容量，扣除所有未结算租约后全额预留资源，容量不足时返回 `RESOURCE_BUSY` 及请求量与可用量。调用 `start`、`heartbeat` 和 `settle` 时使用预留返回的租约 ID 和代次。调用方管理的连接用 `close()` 关闭，已记录的租约继续生效。

GPU 预留在写锁内测量实时显存基线。`ResourceBroker` 构造函数的第三个参数接受可信的 `GpuDeviceTelemetryProbe`，默认按 UUID 调用 `nvidia-smi`。`reserve` 冲突时返回 `GPU_BUSY` 或 `GPU_QUARANTINED` 和阻塞租约。通过 `getBrokerSnapshot().gpuLeases` 和硬件建议查看占用、隔离和已验证就绪的 UUID。资源管理器已初始化且物理设备通过验证并可用时，隔离层级为 `exclusive_uuid`。

确认退出后，`settle` 要求租用的 UUID 上没有计算进程，显存占用最多超出基线 16 MiB。检查失败或无法探测时隔离该 UUID，并继续占用 CPU 和内存。心跳超时或所属进程消失均不会释放容量。请检查容器并清理残留进程。如仍有监护器标记，`python3 -IB host/gpu.py --operator-unlock <UUID>` 会复查容器和 NVML，核验通过后才移除标记。只有 `reconcile(leaseId, generation)` 重新探测并通过两项检查后，才会释放隔离的 GPU 租约。纯 CPU 租约解除隔离需要可信的核验回调。

Doctor 和硬件建议共用 `readResourceBrokerSummary`。它读取已核验的 SQLite 快照，无需创建或迁移账本。可用内存大于零时摘要报告 `ready`。可用内存为零时，`busy` 对应 Doctor 和启动器中的 `BROKER_EXHAUSTED`，`quarantine_blocked` 对应 `BROKER_QUARANTINED`。两种错误码均阻止启动。`uninitialized` 表示账本不存在，`read_error` 表示读取失败。硬件建议的 `profile.broker` 包含 `status`、`active`、`quarantined`、`availableRamMiB` 和 `lockedRamMiB`。

含 `code: RESOURCE_BUSY`、`phase: admission` 和 `retryable: false` 的结构化 `SandboxError` 表示操作尚未启动。`denial` 包含请求量和可用量。错误消息显示原因、以 MiB 计的可用及请求内存和隔离租约数。工作台在本轮阻止后续需要资源准入的调用。

`inspectResourceBroker` 为离线 `broker-cli.ts` 流程读取详细容量和未结算租约。请保留数据库、WAL 和 SHM。要释放隔离租约占用的容量，请按 [Linux 恢复手册](../../../docs/gis/operations.zh.md#recover-broker-leases)核验独立的退出与清理证据，以及适用的 OCI 和 cgroup 目标。隔离方式或恢复目标缺少记录时，通过 `--runtime-evidence` 提供启动凭据。

<a id="data-integrity"></a>
## 数据完整性

助手逐级固定目录句柄，拒绝链接及特殊文件，校验来源身份、修改时间以及 Windows 创建时间或 POSIX 状态变更时间，流式计算 SHA-256，并绑定 Shapefile 伴生文件。若 Shapefile 指定了预期摘要或字节数，因伴生文件未经审批，暂存以 `APPROVAL_DIGEST_MISMATCH` 拒绝整组文件。除非要求字节完全一致，GeoPackage 暂存使用 SQLite 在线备份。原件摘要为 `sourceSha256`，含已提交 WAL 数据的消费快照摘要为 `sha256`。源文件和暂存副本使用不同的 inode。仅在同一事务内按摘要复用至少 16 MiB 的非数据库私有副本，每份 GeoPackage 都单独备份。消费端在运行工作程序前复核清单及哈希。

归档或按签名引用文件时，`exactBytes` 会拒绝存在活动日志或 WAL 的数据库，并在 SQLite 校验后再次核对原件字节。已授权的数据目录可以通过 `sourceRoot` 与发布目录分开指定。

提交决策前取消、超时、工作失败、容器 OOM 或质检拒绝均清理暂存。开始独占重命名后等待结果。若返回 `CLEANUP_FAILED`、`PUBLICATION_UNKNOWN` 或 `OUTCOME_UNKNOWN`，重试前须检查目标、暂存所有权与容器状态。

非零退出时，向标准输出写入单个 UTF-8 JSON 对象，例如 `{"error":{"code":"INVALID_GEOMETRY","phase":"preflight","reason":"SELF_INTERSECTION","fieldRole":"geometry","featureOrdinal":0}}`。大小须同时满足 4096 字节和任务的标准输出上限。前三个字段必填。[`sandboxDiagnosticSchema`](src/index.ts) 列出允许的取值和整数上限。多余字段、重复键或非法值会使整条诊断失效，普通失败此时返回 `PROCESS_FAILED`。退出码 120 和 121 分别保留给磁盘和输入检查。

若进程以零退出码报告失败，将解码后的诊断对象传给 `SandboxError.fromDiagnostic`。宿主决定 `retryPolicy`，并在工具消息中展示通过校验的字段。会话错误元数据保留 `SandboxError` 名称和错误码。诊断不包含工作进程的自由文本或标准错误输出。只有宿主可以报告准入、清理或发布结果。

<a id="dev-note"></a>
## 开发备注

在仓库根目录运行 `node scripts/verify-gis-sandbox-adoption.ts`，检查生产入口、工作程序命令、依赖和工程引用。检查需要 Node 24、TypeScript 和 Python 3。

订阅 Node.js 诊断频道 `dsh.gis.coldstart` 可接收首个工作进程的阶段计时，包含资源租约准备、输入冻结、沙箱启动、Python 初始化、工作进程执行和产物复核结算。Python 初始化计至消费端交接，提供就绪标记的工作进程可将计时延伸至其初始化完成。运行 `node scripts/benchmark-gis-coldstart.mjs after 9` 可基于真实 `L1_BWRAP` 的栅格统计调用记录 P50/P95，每个样本使用独立 Node 进程和工作区。

测试时请将 `GIS_RESOURCE_BROKER_DB` 指向私有临时数据库。强制终止测试进程可能留下持久租约。

[试点测试](tests/pilots.test.mjs)在两种模式下使用相同的已批准 QGIS 和 PDAL 二进制文件。请确保这些文件的摘要和光谱运行时版本与部署镜像一致。

<a id="model-experience"></a>
## 模型体验

### 适配器执行

#### 模型可见内容

模型看到适配器提供的工具和回执。例如，`withSandbox` 发布 GeoPackage 后，坐标适配器返回 `vector.reproject` 已核验的输出信息。

#### 令牌影响

挂载硬件顾问会增加工具声明。调用后返回结构化硬件档案、放置建议和回执事实。

#### KV 缓存影响

工具返回值写入 Session 历史。上下文复用由上下文提供方管理。

## 已知限制与待办工作

<a id="known-limitations-and-deferred-work"></a>

- 磁盘用量按目录中的文件采样。两次检查之间的短暂写入及已删除但仍打开的文件可能漏计。需要严格的物理磁盘上限时，应配置文件系统配额。
- 使用可信宿主、本地容器引擎及支持可靠 inode 元数据和原子独占重命名的私有工作区。须防止同用户篡改助手或暂存目录。任一宿主进程存活时可以清理对端意外退出后的资源。整机掉电后须在重启任务前检查遗留目录与容器。Windows 与 macOS 须单独验证。
