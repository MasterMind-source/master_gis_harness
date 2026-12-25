---
description: "在 ASCII PLY 三角网与版本化三维模型包之间转换。"
kind: package-bundle
---

# @deepseek-ai/dsh-gis-3d-conversion

[English](README.md) | 中文

## 概述

在 ASCII PLY 三角网与版本化三维模型包之间转换。

## 目录

- [用法](#usage)
- [登记网格与坐标框架](#register-a-mesh-and-frame)
- [转换与读回模型包](#convert-and-read-the-package)
- [开发备注](#dev-note)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)

<a id="usage"></a>
## 用法

此可选 Host 插件使用发行物 `lib/backend-profile.json` 固定的 Assimp、CPython、GDAL 和 PROJ 构建。Fedora 43 x86-64 的 Assimp RPM 固定为 `6.0.4-1.fc43`，Host 核验可执行文件和库文件的哈希，通过原生本地子进程运行编解码器。输入以只读快照进入隔离环境，工作进程禁网。GIS 插件依赖为零。

<a id="register-a-mesh-and-frame"></a>
## 登记网格与坐标框架

登记工作区相对的 PLY 或 `model.json` 路径，并绑定资产 ID、对象 ID、框架 ID 与 SHA-256 修订。PLY 修订是文件哈希，模型修订是 `model.json` 的哈希。读取时核验包内成员与记录的身份。在可写 Session 工作区准备实际的 `runs` 目录，再以 `output_dir` 指定一个新目录名。

框架使用显式右手 XYZ，Y 或 Z 为上轴，单位为米或毫米。`LOCAL_UNREFERENCED` 的地理坐标与高程参考为空。`PROJECTED_ANCHORED` 要求已批准的二维米制 EPSG 投影、东坐标／北坐标／高度原点及有记录的局部高度参考。模型包保存完整水平 WKT 和作用于列向量的行主序矩阵。Z 向上时 XYZ 对应东、北、高度，Y 向上时 X、−Z、Y 对应东、北、高度。格式转换保留源坐标与框架。

<a id="convert-and-read-the-package"></a>
## 转换与读回模型包

`three_d.convert` 将一个 ASCII PLY 1.0 三角网对象转为 `three_d_model/1`，也可把已登记的模型包导出为 ASCII PLY。PLY 接受 XYZ（`float` 或 `double`）、按顺序排列的可选 `confidence` 与 `intensity` 浮点属性、三角面索引和安全的头部说明。资源引用、点云、非三角面和其他属性会拒绝。工具只启用 `reject_loss`。Host 校验完整网格及 Assimp 的读回结果，核对以米计的坐标误差上限。

完整交付包含 `model.json`、`geometry.bin`、`mapping.json`、`losses.json`、`qc.json` 和 `receipt.json`。小端 Float64 XYZ 在前，小端 Uint32 三元零基索引在后。模型记录对象与字节区间、几何及映射哈希和坐标框架。PLY 导出额外生成 `mesh.ply`，同时保留坐标和对象旁车。地理定位使用完整交付。Host 回读全部坐标与三角面，核对文件哈希后原子发布目录。模型包描述可通过 `@deepseek-ai/dsh-gis-3d-conversion/model-contract.json` 导入。

地表转换要求单波段投影 GeoTIFF，东向和北向坐标轴均以米计。高程采用登记的参考。网格保留掩膜缺口，回读核验 float32 三角形并报告以米计的最大坐标偏差。 收据注明米制单位来自数据波段还是地表登记。

工具返回 `evidence`，并将其 `gis.receipt.v2` 字段写入 `receipt.json`。工具消息保留会话和调用标识以及核验卡片所需的产物引用。每条核验事实均关联主产物的 SHA-256。工作进程通过资源 broker 申请一个 CPU 线程。

<a id="dev-note"></a>
## 开发备注

无。

<a id="model-experience"></a>
## 模型体验

### 静态三维模型转换

#### 模型看到的内容

工具 schema、输出包路径、对象与几何计数、修订、坐标误差和限制项。

#### Token 影响

工具结果大小有上限。坐标、逐顶点属性与索引保存在交付文件中。

#### KV Cache 影响

启用的工具 schema 加入模型请求，结果进入正常工具历史。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与后续工作

- 工具支持上述 PLY 范围的格式转换。OBJ、GLB、CityJSON、框架变换、CRS 与垂直基准变换、修复及显式接受损失均需独立验证。几何读回通过后，科学与实体有效性保持 `UNVERIFIED`。在锁定的运行环境中设置 `DSH_GIS_MODEL_BACKEND_READY=1` 可启用无密钥重放。 [SDK 重放](../../../snapshots/sdk/gis-3d-conversion/snapshot.yml)

在 `surfaces` 中登记地表 ID、GeoTIFF 相对路径、SHA-256 和米制高程参考即可启用 `three_d.convert_surface`。调用时将登记 ID 填入 `dataset_ref`，将文件的 SHA-256 填入 `revision`。该工具接受北向、单波段、投影单位为米的 DEM 或 DSM，包括点云生成的栅格。工具按几何预算和 4 MiB 限制抽稀网格，对跨越缺测采样的网格单元留空。独立的无纹理 GLB 使用局部 Z 轴向上的米制坐标，发布到 `assets/<output_dir>/`。收据将文件哈希和计数关联到源坐标参考系、高程参考和原点。预览器使用这些字段进行部署授权。
