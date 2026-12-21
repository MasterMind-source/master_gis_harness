# 自定义 QGIS Processing 算法

[English](README.md) | 中文

用 `gis_ext_qgis_processing.run` 运行两个已签名扩展。两者均读取以米为单位的投影 GeoPackage 图层，发布新的 GeoPackage。

- [地块退界缓冲区](../../../lib/qgis/parcel-script/payload/zones.py)按每个地块的面积计算等面积圆半径，将半径的十分之一加到基础距离上作为缓冲距离，并保留地块属性。
- [修复后提取质心](../../../lib/qgis/parcel-model/payload/centroids.model3)依次执行 `native:fixgeometries` 和 `native:centroids`。质心可能落在多边形外。

## 使用已批准的快照

1. 审核[脚本描述文件](../../../lib/qgis/parcel-script/descriptor.json)或[模型描述文件](../../../lib/qgis/parcel-model/descriptor.json)及同级的 `payload` 目录。保留原样的 `adapter.py`。它提供 v1 要求的 Python 入口，并拒绝通用算子调用。签名覆盖的 `contract.kind` 和 `contract.artifact` 指定 Processing 文件。
2. 在可信宿主上用 `inspectExtensionPayload` 检查载荷。将审核人的批准记录绑定到精确的 `payload_sha256`，调用 `ExtensionSnapshotStore.publishSnapshot` ，再用 `ExtensionSnapshotStore.activate` 选择返回的快照。签名密钥应保存在快照库和工作区之外。
3. 给 [Processing 提供方](../../../packages/gis/ext-qgis-processing/README.zh.md)配置宿主控制的快照库和固定公钥。用 `ExtensionSnapshotStore.resolveActive` 核对当前启用的快照。

使用[脚本请求](../../../lib/qgis/parcel-script/demo.json)或[模型请求](../../../lib/qgis/parcel-model/demo.json)。填入启用快照的 `snapshot_id`，将 `input` 和 `layer` 指向投影地块数据，再填写新的 `output` 路径。在本地离线镜像 `gis-oci-cpu:v7` 中运行。
