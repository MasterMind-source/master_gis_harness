# GIS 数据交接契约

[English](README.md) | 中文

第 1 版交接验证使用契约标识，并要求显式填写单位、参考和质量字段。使用本地 PROJ 坐标数据库运行 `node --test scripts/gis-data-contracts/contracts.test.mjs`。验证器在本地解析以米为单位的投影坐标参考系，并拒绝地理坐标系和无法解析的定义。

| 契约 | 参与交接的插件 | 所需证据 |
| --- | --- | --- |
| D06 点云 | pointcloud-io, pointcloud-processing, pointcloud-surface, ext-pdal | 水平投影坐标系、垂直基准、米单位、XYZ 范围、LAS 分类代码、正点数 |
| D04 网络 | network-build, network-route, network-access | 有向多重图、预先打断的拓扑、零建图吸附容差、以米或秒计的成本、可达端点 |
| D02 摄影测量 | photo-camera, photo-solver, photo-reconstruction, photo-ortho, photo-quality, ext-colmap, ext-opendronemap | 像素内参、按模型定义的畸变参数、显式相机坐标框架、地理配准成果的声明比例与控制、未验证的精度 |
| D01 GNSS 定位 | ext-rtklib | GPST 或附闰秒元数据的 UTC、米制位置、参考框架实现、星历摘要、浮点解或固定解的基准站标识 |
| D01 GNSS 观测 | gnss-processing | GPS RINEX 2.11 观测回执、输入及检查产物摘要、覆盖范围、历元数量 |
| D03 平差 | survey-adjustment, survey-engineering | 垂直基准、正逆方差权重或正定协方差、冗余自由度、满秩、卡方值和闭合差 |
| D07 统计 | stat-interpolation, stat-pattern, stat-regression | 米制投影坐标、对齐的观测和权重、对称或行标准化、设计矩阵满秩、不确定性和非因果声明 |

调用方用交接记录确认不同插件的数据集和回执可以配合使用。原生网络图和三维产物格式由各自的生产插件维护。契约测试验证规范化记录。本目录下的原生测试也在共享的 Cordis Session 和 ToolRuntime 中验证工具回执及发布产物。

## 原生验证

构建宿主产物，将 `GIS_HANDOFF_EVIDENCE_DIR` 设为检出目录外的可写位置。使用对应检出目录的工作区解析器，以 `node --test` 运行所需的 `*-runtime.mjs` 文件。测试入口列有所需的夹具和运行时环境变量。每次运行都会在新的子目录中写入工作区及产物。

网络测试将生产插件生成的图包按原字节复制到消费插件批准的 `assets/` 路径。点云测试为缺少坐标系元数据的 LAS 提供显式测量参考，并为 PDAL 统计适配器使用的副本添加投影 GeoTIFF 键。测量测试将工程格网距离作为水准路线段长，并按控制点标识关联水平与垂直成果。GNSS 测试验证观测检查回执及前缀覆盖范围。摄影测量和回归测试分别使用各自支持的输入。外部适配器测试使用未配置后端的本地部署，并检查初始化失败时工具注册保持为空。
