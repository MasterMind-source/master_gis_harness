# GIS 业务包验证

[English](README.md) | 中文

运行 `node scripts/gis-pack/tasks.mjs` 校验并列出[任务清单](tasks/)。每份 JSON 指定 v3 业务包（清单版本 5）、配置、模型技能、各步插件与工具和预期产物。注册表要求 `kind: "task-manifest"` 和 `installablePack: false`。清单不携带软件包，也可使用从 `gis-pack-workbench-all` 安装的匹配配置。

打包前先运行 `pnpm run build --serial`。对发布 `lib/*.js` 的 GIS 包，构建会替换 `lib/` 顶层的 JavaScript 文件并保留 `lib/types/`。业务包构建器跳过包内脚本，直接归档磁盘上的文件。用 `GIS_EXPERIMENTS_DIR` 指定外部构建区，在其 `m4` 子目录下创建空目录 `PACK_OUT`。

构建器将旧版 v3 归档写入 `packs/`，将 v3 的 `gis-composition` 归档写入 `balanced/`。新版包含受审组合与归属互斥的插件包，共享底层另带共用运行包。场景、旗舰和兼容别名归档携带包引用。QGIS 归档另含 QGIS Desktop 连接器及其工作区 MCP 依赖。GeoAI 开发归档的 `skills/` 包含已激活扩展声明的技能。运行 `python3 -B scripts/gis-pack/business.py verify-balanced "$PACK_OUT"` 检查身份、归属、载荷和完整 SHA-256 索引。

在可信离线主机上创建一次发行密钥。在仓库根目录执行 `node scripts/gis-pack/sign.mjs release-build "$GIS_LAUNCHER_TRUSTED_DIR" "$PRIVATE_KEY_FILE"`，两个参数均使用尚不存在的绝对路径。将私钥保存在启动器和所有载荷目录之外，后续发行复用这套启动器和密钥。请独立分发只读启动器，将输出的摘要作为 `GIS_LAUNCHER_BUILD_SHA256` 传给桌面端编译环境。

在目标平台和架构上构建，暂存和签名使用相同的 Node 版本与 ABI。Linux 上需备好 `musl-gcc` 和 Node 头文件，运行 `pnpm --dir native/system run build:native` 构建 `landlock-run` 和原生扩展。将 `BUILD_PYTHON` 设为输入目录之外可信 Python 可执行文件的规范绝对路径。为 `MATERIALIZED` 和 `STAGE` 分别指定工作树和业务包目录之外尚不存在的绝对路径。`STORE` 由安装账户专用。

```sh
python3 -B scripts/gis-pack/business.py build "$PACK_OUT"
node scripts/gis-pack/stage.mjs "$PWD" "$PACK_OUT/balanced" "$MATERIALIZED" --materialized
tool="$GIS_LAUNCHER_TRUSTED_DIR/scripts/gis-pack/sign.mjs"
node "$tool" stage "$MATERIALIZED/runtime" "$MATERIALIZED/balanced" "$STAGE" --materialized --build-python "$BUILD_PYTHON"
node "$tool" sign "$STAGE" "$PRIVATE_KEY_FILE" --build-python "$BUILD_PYTHON"
node "$tool" verify "$STAGE"
node "$tool" install "$STAGE" "$STORE"
```

`stage.mjs --materialized` 生成 `balanced/` 和不含链接的 `runtime/`，并在后者写入 `gis-runtime-closure.json`。工具保留原始包清单，记录包名和确切版本，为包括旧版子入口在内的所有载荷文件计算 SHA-256。工作树中的普通文件可以有多个硬链接。暂存时逐份复制文件内容，并拒绝文件符号链接。无版本子清单只能声明入口元数据，所有入口路径必须留在所属包内。即使清单未声明相关依赖，签名器也会在 Linux 和 macOS 上检查原生入口和目标平台二进制文件。若缺少原生二进制文件或摘要不符，请重新构建输入并在新目录中暂存。

可信启动器和独立运行时的文件清单均包含 Doctor 在 Linux Docker GPU 回退时使用的 Python 辅助文件。可信启动器核对运行时文件清单，并将自身的 `release-spki.txt` 写入工作区和每份已安装的沙箱运行器副本。签名时，工具复核公钥和文件清单，通过可信 Python 校验器逐字节比对归档与暂存的运行时文件，再对整个目录签名。对于 MCP 依赖，校验器从引用该依赖的包目录开始，逐级查找 `node_modules`，直到运行时根目录。安装主机使用独立取得的启动器执行 `verify` 和 `install`，将安装命令输出的绝对路径写入 [policy.directory](../../packages/gis/launcher-core/README.zh.md#host-policy)。

两条暂存命令默认排除 GeoAI 开发包。如需分发创作配置和预构建的离线试跑程序，请在两条命令末尾都加上 `--include-dev`。试跑程序缺失、为空或为符号链接时，暂存失败。启动开发包时另需 `--authorize-geoai-dev`。离线测试使用单独的 `test-build` 目录，依次执行 `stage`、`test-sign`、`test-verify`、`test-install`。直接从工作树暂存仅用于 dev-test。为 `test-sign` 添加 `--check-runtime --build-python "$BUILD_PYTHON"` 可执行相同的归档比对。测试密钥是公开的。

从工作树暂存 dev-test 发行包时，以 `workspace:` 声明的 `@deepseek-ai` 依赖优先使用根目录副本。这样 CLI 和 Host 插件共享同一份配置重载状态和文件系统类。其他依赖仍从引用它们的包目录开始解析。

以下命令检查业务包迁移和离线重装。

```sh
python3 -B scripts/gis-pack/business.py round-trip "$PACK_OUT"
python3 -B scripts/gis-pack/matrix.py deploy "$PACK_OUT/fork-host" "$PWD"
python3 -B scripts/gis-pack/matrix.py fork "$PACK_OUT" "$PACK_OUT/fork-host" --browser-module "$PWD/apps/web/node_modules/playwright/index.mjs"
python3 -B scripts/gis-pack/reinstall.py stage "$PACK_OUT/offline-bundle" "$PACK_OUT/fork-host"
python3 -B scripts/gis-pack/reinstall.py run "$PACK_OUT/offline-bundle" "$PACK_OUT/offline-test"
python3 -B scripts/gis-pack/sbom.py "$PACK_OUT" --installation "$PACK_OUT/fork-host"
```

分支验证器为每个包新建主机部署和 DSH 主目录。每份配置在自己的主目录保存技能覆盖。浏览器冒烟测试使用已安装的数据预览客户端加载本地栅格。共存测试检查项目技能覆盖和移除后内置技能的恢复。

使用独立部署的原版主机运行 `matrix.py stock`。原子白名单仅收录在该主机上单独挂载的包，其他归档均记录排除原因。本地 v3/v5 结构验证单独报告外部 HDSL 和 PackForge 的互操作结果。

离线验证器核对统一哈希，在无特权且仅允许回环网络的 Bubblewrap 命名空间安装部署包和配置归档。验证使用指定 Linux 平台运行环境和空包缓存。运行环境归档包含生产 DSH 包及实际依赖。安装器直接使用通过校验的产物。
