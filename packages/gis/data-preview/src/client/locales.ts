/** Chinese copy for read-only GIS previews and refusal states. */
export const zh = {
  datasetView: '图层与属性', datasetCap: '数据集超出当前预览大小上限（GeoJSON 32 MiB，其余启用格式 256 MiB）',
  geometry: '几何类型', band: '波段', rows: '属性记录', previous: '上一页', next: '下一页', loadWindow: '读取当前范围',
  fullExtent: '恢复全图', currentLayer: '当前图层', crs: '坐标系', featureTotal: '图层要素总数',
  mapSample: '地图采样', sampledFeatures: '个样本要素', sampleLimited: '已达到采样限制', sampleBounds: '采样范围',
  recordsShown: '显示记录', fullLayerOrder: '整层属性按源顺序列出，不随地图范围筛选。', pageLimit: '最多浏览记录数', emptyView: '当前范围没有可绘制的样本。',
  fieldsShown: '显示字段', layersShown: '已列图层', unknownCount: '未知', page: '页码',
  VIEW_REQUEST: '请求的图层、范围、页码或波段无效',
  rasterSample: '所选波段的概览使用最近邻采样。灰度范围只反映预览内的有效值。',
  science: '探索性缩略图，不代表科学验证；栅格以对首波段作最近邻采样，并按缩略图内有限有效值范围映射灰度，掩码外透明；不代表真彩色、分类认证或地理配准。', session: 'Session', call: 'Tool Call', hash: 'SHA-256', toolReady: '工具成果已生成', title: 'GIS 成果预览', open: '预览成果', loading: '正在只读加载…', failed: '无法预览', retry: '重试', close: '关闭预览', map: 'GeoPackage 交互地图', zoomIn: '放大', zoomOut: '缩小', comparePath: '对比 GeoPackage 相对路径', compare: '加载对比', CRS_MISMATCH: '拒绝对比：两个文件的 CRS 不完全一致', feature: '要素',
  raster: '栅格显示 / 掩码 / NoData / 采样范围 / 科学状态', unknown: '未核实', source: '来源', format: '格式', layer: '图层 / CRS / 要素数', path: '输出路径', qc: '已记录 QC',
  success: '只读预览成功', alt: '真实文件几何或图片缩略图', pending: '工具执行中', toolError: '工具未产生可预览成果',
  NOT_FOUND: '文件不存在', PERMISSION: '文件无读取权限', FORMAT: '格式无效或不支持', OUTSIDE_WORKSPACE: '拒绝：路径超出 GIS 或 Session 工作区',
  SYMLINK: '拒绝：符号链接路径', TOO_LARGE: '拒绝：文件超过 16 MiB', PIXEL_LIMIT: '拒绝：图片超过 1600 万像素',
  FEATURE_LIMIT: '拒绝：超过 2000 个要素', VERTEX_LIMIT: '拒绝：超过 40000 个顶点', LAYER_LIMIT: '拒绝：超过 8 个图层',
  BAND_LIMIT: '拒绝：波段数超出 1–32', NO_VALID_DATA: '拒绝：缩略图中没有有限有效值', RASTER_TYPE: '拒绝：不支持复数波段', MIXED_CRS: '拒绝：图层 CRS 不一致或未知', BUSY_DATASET: '拒绝：GeoPackage 存在事务附属文件', TIMEOUT: '渲染超时', CANCELLED: '预览已取消', PATH: '拒绝：路径无效', OUTPUT_LIMIT: '缩略图过大', RENDER_FAILED: '渲染程序不可用', GEOMETRY: '不支持或无效的几何', NOT_FILE: '路径不是文件', EMPTY_GEOMETRY: '没有可绘制几何', CHANGED: '文件读取期间发生变化，请重试', READ_FAILED: '读取失败', BUSY: '已有预览正在读取，请重试',
} satisfies Record<string, string>
/** Translation keys shared by both GIS locale dictionaries. */
export type GisKey = keyof typeof zh
/** English copy for the GIS interface. */
export const en: Record<GisKey, string> = {
  datasetView: 'Layers and attributes', datasetCap: 'Dataset exceeds the preview size limit (32 MiB for GeoJSON, 256 MiB for other enabled formats)',
  geometry: 'Geometry type', band: 'Band', rows: 'Attribute records', previous: 'Previous', next: 'Next', loadWindow: 'Load visible extent',
  fullExtent: 'Full extent', currentLayer: 'Current layer', crs: 'Coordinate reference system', featureTotal: 'Total layer features',
  mapSample: 'Map sample', sampledFeatures: 'sampled features', sampleLimited: 'Sample limit reached', sampleBounds: 'Sample extent',
  recordsShown: 'Records', fullLayerOrder: 'Attributes follow source order across the entire layer, regardless of the map extent.', pageLimit: 'Browsable records', emptyView: 'No drawable samples in this extent.',
  fieldsShown: 'Fields shown', layersShown: 'Layers shown', unknownCount: 'Unknown', page: 'Page',
  VIEW_REQUEST: 'Invalid layer, extent, page, or band',
  rasterSample: 'The selected band uses nearest-neighbor sampling. The grayscale range is evaluated on valid preview pixels.',
  science: 'Exploratory thumbnail, not scientific validation. Rasters use nearest first-band nearest-neighbor samples stretched to their finite valid-value range as grayscale with transparent invalid pixels, not true color, certified classification or georeferencing.', map: 'Interactive GeoPackage map', zoomIn: 'Zoom in', zoomOut: 'Zoom out', comparePath: 'Compare GeoPackage relative path', compare: 'Load comparison', CRS_MISMATCH: 'Comparison refused: the two files have different CRS definitions', feature: 'Feature',
  session: 'Session', call: 'Tool Call', hash: 'SHA-256', toolReady: 'Tool artifact produced', title: 'GIS result preview', open: 'Preview artifact', loading: 'Loading read-only preview…', failed: 'Preview unavailable', retry: 'Retry', close: 'Close preview',
  raster: 'Raster display / mask / NoData / sampled range / science status', unknown: 'Unverified', source: 'Source', format: 'Format', layer: 'Layer / CRS / features', path: 'Output path', qc: 'Recorded QC',
  success: 'Read-only preview ready', alt: 'Geometry or image thumbnail from the actual file', pending: 'Tool running', toolError: 'No successful preview artifact',
  NOT_FOUND: 'File not found', PERMISSION: 'Read permission denied', FORMAT: 'Invalid or unsupported format', OUTSIDE_WORKSPACE: 'Rejected: outside GIS or Session workspace',
  SYMLINK: 'Rejected: symlink path', TOO_LARGE: 'Rejected: file exceeds 16 MiB', PIXEL_LIMIT: 'Rejected: image exceeds 16 million pixels',
  FEATURE_LIMIT: 'Rejected: over 2000 features', VERTEX_LIMIT: 'Rejected: over 40000 vertices', LAYER_LIMIT: 'Rejected: over 8 layers',
  BAND_LIMIT: 'Rejected: band count outside 1–32', NO_VALID_DATA: 'Rejected: no finite valid thumbnail values', RASTER_TYPE: 'Rejected: complex band unsupported', MIXED_CRS: 'Rejected: different or unknown layer CRS', BUSY_DATASET: 'Rejected: GeoPackage transaction sidecars present', TIMEOUT: 'Rendering timed out', CANCELLED: 'Preview cancelled', PATH: 'Rejected: invalid path', OUTPUT_LIMIT: 'Thumbnail too large', RENDER_FAILED: 'Renderer unavailable', GEOMETRY: 'Unsupported or invalid geometry', NOT_FILE: 'Path is not a file', EMPTY_GEOMETRY: 'No drawable geometry', CHANGED: 'File changed during read; retry', READ_FAILED: 'Read failed', BUSY: 'Another preview is loading; retry',
}
