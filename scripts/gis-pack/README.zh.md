# GIS 业务包验证

[English](README.md) | 中文

运行 `node scripts/gis-pack/tasks.mjs` 校验并列出[任务清单](tasks/)。每份 JSON 指定 v3 业务包（清单版本 5）、配置、模型技能、各步插件与工具和预期产物。注册表要求 `kind: "task-manifest"` 和 `installablePack: false`。清单不携带软件包，也可使用从 `gis-pack-workbench-all` 安装的匹配配置。

打包前先运行 `pnpm run build --serial`。对发布 `lib/*.js` 的 GIS 包，构建会替换 `lib/` 顶层的 JavaScript 文件并保留 `lib/types/`。业务包构建器跳过包内脚本，直接归档磁盘上的文件。用 `GIS_EXPERIMENTS_DIR` 指定外部构建区，在其 `m4` 子目录下创建空目录 `PACK_OUT`。

构建器将旧版 v3 归档写入 `packs/`，将 v3 的 `gis-composition` 归档写入 `balanced/`。新版包含受审组合与归属互斥的插件包，共享底层另带共用运行包。场景、旗舰和兼容别名归档携带包引用。QGIS 归档另含 QGIS Desktop 连接器及其工作区 MCP 依赖。GeoAI 开发归档的 `skills/` 包含已激活扩展声明的技能。运行 `python3 -B scripts/gis-pack/business.py verify-balanced "$PACK_OUT"` 检查身份、归属、载荷和完整 SHA-256 索引。

在可信构建机的仓库根目录执行以下命令。`GIS_LAUNCHER_TRUSTED_DIR` 和 `STAGE` 使用尚不存在的独立绝对路径。`PRIVATE_KEY_FILE` 指向发行目录和运行时以外的新离线密钥文件。`STORE` 是操作员专用的安装目录。`release-build` 生成一次发行密钥并输出启动器摘要，后续发行复用该启动器和密钥。请独立分发只读启动器，将摘要作为 `GIS_LAUNCHER_BUILD_SHA256` 传给桌面端编译环境。

```sh
python3 -B scripts/gis-pack/business.py build "$PACK_OUT"
node scripts/gis-pack/sign.mjs release-build "$GIS_LAUNCHER_TRUSTED_DIR" "$PRIVATE_KEY_FILE"
tool="$GIS_LAUNCHER_TRUSTED_DIR/scripts/gis-pack/sign.mjs"
node "$tool" stage "$PWD" "$PACK_OUT/balanced" "$STAGE"
node "$tool" sign "$STAGE" "$PRIVATE_KEY_FILE"
node "$tool" verify "$STAGE"
node "$tool" install "$STAGE" "$STORE"
```

`stage` 默认排除 GeoAI 开发包及创作插件。需要时在命令末尾加 `--include-dev`，开发发行包含创作配置和由 `pnpm run build` 生成的离线试跑程序。暂存时只读取预构建的试跑程序，不执行待打包目录中的工具。程序缺失、为空或为符号链接时，暂存失败。对声明了库文件的 GIS 包，暂存工具沿入口模块的静态导入收集同级模块，排除旧分块。启动时须单独授权。安装主机使用独立取得的启动器执行 `verify` 和 `install`，将安装命令输出的绝对路径写入 [policy.directory](../../packages/gis/launcher-core/README.zh.md#host-policy)。离线测试使用单独的 `test-build` 目录，依次执行 `stage`、`test-sign`、`test-verify`、`test-install`。公开测试密钥仅供测试。

在 `sign` 或 `test-sign` 末尾加 `--check-runtime`，可逐包比对归档中的运行时文件与 `runtime/packages` 下的暂存副本。对于已实体化的 MCP 依赖，校验器从引用该依赖的包目录开始，逐级查找 `node_modules`，直到运行时根目录。签名工具使用自身的 Python 校验器，将暂存代码作为字节读取。发现差异时会报告包名和文件，并停止签名。安装器验证发行签名后再检查包组合和归属。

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
