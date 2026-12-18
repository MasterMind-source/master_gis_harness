# 全局空间分块校验

[English](README.md) | 中文

使用 Python 3.11+、Rasterio、Fiona、pyproj 和 Shapely，运行 `python validate_contract.py plan.json > frozen.json`，再运行 `python validate_contract.py plan.json --verify frozen.json`。本地样例测试使用 `python test_validate_contract.py`。

指定投影坐标系 `crs`、正整数隔离带 `guard_pixels` 和不超过隔离带的非负整数 `halo_pixels`。`sources` 每项包含唯一 `id`、影像 `image` 和独立标注 `labels`，两份文件均须声明相对 `path` 和 `sha256`。在 `labels` 内声明标注原始 `crs`。所有影像须使用统一坐标系。校验器核对标注坐标系后按 XY 顺序转换多边形，每个质心都必须落在对应影像内。

在 `blocks` 中为每个全局 `block_id` 指定唯一 `partition`。`tiles` 按唯一 `tile_id` 递增排列，包含 `source_id`、`block_id`、`partition`、按列、行、宽、高排列的像素 `window`，以及按上、右、下、左排列的 `padding`。必须覆盖 train、val 和 test。旋转后窗口的相交面积必须为零，跨分区最小间距按较大像元尺寸计算。与窗口相交且无法完整落入去除边缘带后内部区域的对象进入隔离清单。冻结对象 ID 由源 ID 和从零开始的要素序号组成。
