# GIS 业务包验证

[English](README.md) | 中文

运行 `node scripts/gis-pack/tasks.mjs` 校验并列出[任务清单](tasks/)。每份 JSON 指定 v3 业务包（清单版本 5）、配置、模型技能、各步插件与工具和预期产物。注册表要求 `kind: "task-manifest"` 和 `installablePack: false`。清单不携带软件包，也可使用从 `gis-pack-workbench-all` 安装的匹配配置。

先构建 DSH，再打包发布文件。打包命令使用外部 M4 输出目录。

```sh
python3 -B scripts/gis-pack/business.py build "$M4"
python3 -B scripts/gis-pack/business.py round-trip "$M4"
python3 -B scripts/gis-pack/matrix.py deploy "$M4/fork-host" "$PWD"
python3 -B scripts/gis-pack/matrix.py fork "$M4" "$M4/fork-host" --browser-module "$PWD/apps/web/node_modules/playwright/index.mjs"
python3 -B scripts/gis-pack/reinstall.py stage "$M4/offline-bundle" "$M4/fork-host"
python3 -B scripts/gis-pack/reinstall.py run "$M4/offline-bundle" "$M4/offline-test"
python3 -B scripts/gis-pack/sbom.py "$M4" --installation "$M4/fork-host"
```

分支验证器为每个包新建主机部署和 DSH 主目录。每份配置在自己的主目录保存技能覆盖。浏览器冒烟测试使用已安装的数据预览客户端加载本地栅格。共存测试检查项目技能覆盖和移除后内置技能的恢复。

使用独立部署的原版主机运行 `matrix.py stock`。原子白名单仅收录在该主机上单独挂载的包，其他归档均记录排除原因。本地 v3/v5 结构验证单独报告外部 HDSL 和 PackForge 的互操作结果。

离线验证器核对统一哈希，在无特权且仅允许回环网络的 Bubblewrap 命名空间安装部署包和配置归档。验证使用指定 Linux 平台运行环境和空包缓存。运行环境归档包含生产 DSH 包及实际依赖。安装器直接使用通过校验的产物。
