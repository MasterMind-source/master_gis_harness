# 自定义 QGIS Processing 算法

[English](README.md) | 中文

用 `gis_ext_qgis_processing.run` 运行两个已签名扩展。两者均读取以米为单位的投影 GeoPackage 图层，发布新的 GeoPackage。

- [地块退界缓冲区](script/payload/zones.py)按每个地块的面积计算等面积圆半径，将半径的十分之一加到基础距离上作为缓冲距离，并保留地块属性。
- [修复后提取质心](model/payload/centroids.model3)依次执行 `native:fixgeometries` 和 `native:centroids`。质心可能落在多边形外。

## 运行示例

需要仓库的 Node 依赖、本机 Docker、离线镜像 `gis-oci-cpu:v7`、QGIS `3.44.12-Solothurn`、与镜像匹配的宿主可执行文件及 GDAL Python 绑定。在仓库根目录执行。

```sh
node --import tsx/esm --test --test-concurrency=1 packages/gis/ext-qgis-processing/tests/custom.test.mjs
```

[测试](../../../packages/gis/ext-qgis-processing/tests/custom.test.mjs)创建两个正方形地块、临时 Ed25519 密钥和私有快照库，使用测试审批数据分别签名、激活两个载荷，然后核对发布后的几何、坐标参考系和摘要。模型生成的两个点位于 (35, 35) 和 (90, 90)。测试结束后自动移除文件和密钥。

## 使用已批准的快照

1. 审核[脚本描述文件](script/descriptor.json)或[模型描述文件](model/descriptor.json)及同级的 `payload` 目录。保留原样的 `adapter.py`。它提供 v1 要求的 Python 入口，并拒绝通用算子调用。签名覆盖的 `contract.kind` 和 `contract.artifact` 指定 Processing 文件。
2. 在可信宿主上用 `inspectExtensionPayload` 检查载荷。将审核人的批准记录绑定到精确的 `payload_sha256`，调用 `ExtensionSnapshotStore.publishSnapshot` 并激活返回的快照。签名密钥应保存在快照库和工作区之外。
3. 给 [Processing 提供方](../../../packages/gis/ext-qgis-processing/README.zh.md)配置快照库和固定公钥。用当前启用的描述文件中的 `snapshot_id` 替换下方占位符。

```json
{
  "algorithmId": "qgis_script",
  "extension_id": "parcel-script",
  "snapshot_id": "<active script SHA-256>",
  "input": "input.gpkg",
  "layer": "polygons",
  "output": "zones.gpkg",
  "parameters": { "DISTANCE": 10 }
}
```

运行模型时，设置 `algorithmId: qgis_model` 和 `extension_id: parcel-model`，使用模型自己的快照 ID 和新的输出路径，省略 `parameters`。快照停用或被替换后，需要重新选择已启用的快照。
