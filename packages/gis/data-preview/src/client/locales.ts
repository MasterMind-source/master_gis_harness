/** Chinese copy for read-only GIS previews and refusal states. */
export const zh = {
  science: '探索性缩略图，不代表科学验证；栅格仅显示前三个字节波段，忽略地理配准与无数据掩码。', session: 'Session', call: 'Tool Call', hash: 'SHA-256', toolReady: '工具成果已生成', title: 'GIS 成果预览', open: '预览成果', loading: '正在只读加载…', failed: '无法预览', retry: '重试', close: '关闭预览',
  unknown: '未核实', source: '来源', format: '格式', layer: '图层 / CRS / 要素数', path: '输出路径', qc: '已记录 QC',
  success: '只读预览成功', alt: '真实文件几何或图片缩略图', pending: '工具执行中', toolError: '工具未产生可预览成果',
  NOT_FOUND: '文件不存在', PERMISSION: '文件无读取权限', FORMAT: '格式无效或不支持', OUTSIDE_WORKSPACE: '拒绝：路径超出 GIS 或 Session 工作区',
  SYMLINK: '拒绝：符号链接路径', TOO_LARGE: '拒绝：文件超过 16 MiB', PIXEL_LIMIT: '拒绝：图片超过 1600 万像素',
  FEATURE_LIMIT: '拒绝：超过 2000 个要素', VERTEX_LIMIT: '拒绝：超过 40000 个顶点', LAYER_LIMIT: '拒绝：超过 8 个图层',
  BAND_LIMIT: '拒绝：波段数超出 1–32', RASTER_TYPE: '拒绝：仅支持字节波段', MIXED_CRS: '拒绝：图层 CRS 不一致或未知', BUSY_DATASET: '拒绝：GeoPackage 存在事务附属文件', TIMEOUT: '渲染超时', CANCELLED: '预览已取消', PATH: '拒绝：路径无效', OUTPUT_LIMIT: '缩略图过大', RENDER_FAILED: '渲染程序不可用', GEOMETRY: '不支持或无效的几何', NOT_FILE: '路径不是文件', EMPTY_GEOMETRY: '没有可绘制几何', CHANGED: '文件读取期间发生变化，请重试', READ_FAILED: '读取失败', BUSY: '已有预览正在读取，请重试',
} satisfies Record<string, string>
/** Translation keys shared by both GIS locale dictionaries. */
export type GisKey = keyof typeof zh
/** English copy for the GIS interface. */
export const en: Record<GisKey, string> = {
  science: 'Exploratory thumbnail, not scientific validation. Rasters show up to three byte bands without georeferencing or nodata masks.',
  session: 'Session', call: 'Tool Call', hash: 'SHA-256', toolReady: 'Tool artifact produced', title: 'GIS result preview', open: 'Preview artifact', loading: 'Loading read-only preview…', failed: 'Preview unavailable', retry: 'Retry', close: 'Close preview',
  unknown: 'Unverified', source: 'Source', format: 'Format', layer: 'Layer / CRS / features', path: 'Output path', qc: 'Recorded QC',
  success: 'Read-only preview ready', alt: 'Geometry or image thumbnail from the actual file', pending: 'Tool running', toolError: 'No successful preview artifact',
  NOT_FOUND: 'File not found', PERMISSION: 'Read permission denied', FORMAT: 'Invalid or unsupported format', OUTSIDE_WORKSPACE: 'Rejected: outside GIS or Session workspace',
  SYMLINK: 'Rejected: symlink path', TOO_LARGE: 'Rejected: file exceeds 16 MiB', PIXEL_LIMIT: 'Rejected: image exceeds 16 million pixels',
  FEATURE_LIMIT: 'Rejected: over 2000 features', VERTEX_LIMIT: 'Rejected: over 40000 vertices', LAYER_LIMIT: 'Rejected: over 8 layers',
  BAND_LIMIT: 'Rejected: band count outside 1–32', RASTER_TYPE: 'Rejected: byte bands required', MIXED_CRS: 'Rejected: different or unknown layer CRS', BUSY_DATASET: 'Rejected: GeoPackage transaction sidecars present', TIMEOUT: 'Rendering timed out', CANCELLED: 'Preview cancelled', PATH: 'Rejected: invalid path', OUTPUT_LIMIT: 'Thumbnail too large', RENDER_FAILED: 'Renderer unavailable', GEOMETRY: 'Unsupported or invalid geometry', NOT_FILE: 'Path is not a file', EMPTY_GEOMETRY: 'No drawable geometry', CHANGED: 'File changed during read; retry', READ_FAILED: 'Read failed', BUSY: 'Another preview is loading; retry',
}
