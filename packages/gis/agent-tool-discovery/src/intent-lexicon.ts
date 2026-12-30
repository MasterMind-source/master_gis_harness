/** Bilingual task phrases mapped to existing GIS discovery names. */
const intake = ['dataset.schema_validate', 'dataset.attributes.clean', 'skill-geodata-intake'] as const
const intents: readonly (readonly [RegExp, readonly string[]])[] = [
  [/选址|缓冲区?|叠加分析|图层叠加|\b(?:urban siting|site[ -]selection|suitability analysis|buffers?|overlay)\b/u,
    ['vector.buffer', 'gis-vector-overlay']],
  [/可达性|路网|道路网络|最短路径|服务区|\b(?:accessibility|road network|shortest path|service area|isochrone)\b/u,
    ['network.access', 'network.build', 'network.route']],
  [/流域|水文|汇水|\b(?:watershed|hydrology|catchment|drainage basin)\b/u,
    ['hydro.watershed', 'hydro.terrainflow']],
  [/数字高程|高程模型|\b(?:dem|digital elevation model)\b/u, ['terrain.derive', 'hydro.terrainflow']],
  [/洪水|淹没|内涝|\b(?:flood(?:ing)?|inundation)\b/u, ['hydro.flood_scenario']],
  [/两期影像|两期卫星|遥感变化|变化检测|植被和水体变化|\b(?:change detection|two[ -]date|ndvi transition|vegetation change)\b/u,
    ['raster.quality_mask', 'raster.change_detect', 'raster.spectral_index']],
  [/遥感|植被指数|水体指数|\b(?:remote[ -]sensing|ndvi|ndwi|vegetation index|water index)\b/u,
    ['raster.spectral_index', 'raster.quality_mask']],
  [/云掩膜|云检测|去云|云质量|\bcloud[ -](?:mask(?:ing)?|qa|quality)\b/u, ['raster.quality_mask']],
  [/激光雷达|点云|数字(?:地表|地形)模型|\b(?:lidar|point[ -]?cloud|pdal|dsm|dtm)\b/u,
    ['pointcloud.io', 'pointcloud.filter', 'pointcloud.surface', 'gis_ext_pdal.run']],
  [/远程桌面|\b(?:xpra|remote desktop|qgis mode [ab])\b/u,
    ['gis-pack-qgis', 'gis.qgis.handover', 'gis_ext_qgis_processing.run']],
  [/制图|地图(?:排版|布局|导出)|出图|\b(?:cartography|qgis|map export|export (?:a |the )?map)\b|^map layout$/u,
    ['map.export_layout', 'map.produce_cartography', 'gis.qgis.handover']],
  [/清洗合并|关联键|字段名对不上|\b(?:csv|table join|join tables)\b/u, intake],
  [/数据(?:接入|清洗|体检)|脏数据|字段(?:校验|清洗)|\b(?:dirty data|data intake|schema validat(?:e|ion)|data clean(?:ing|up))\b/u,
    intake],
  [/坐标系|空间参考|重投影|\b(?:crs|coordinate reference system|reproject(?:ion)?)\b/u, ['vector.reproject']],
  [/拓扑|\btopology\b/u, ['vector.topology.validate']],
  [/地理人工智能|地理机器学习|(?:gpu|显卡)\s*训练|\b(?:geoai|geospatial (?:ai|machine learning)|gpu[ -]training)\b/u,
    ['geoai.plan_hardware', 'geoai.run_python', 'geoai.scaffold_tabular']],
]

const maxExpansion = 16

/**
 * Match task phrases once and return at most 16 distinct names for card filtering.
 * @param text - Bounded discovery text to match.
 * @returns Exact catalog, tool or skill names to include in the fuzzy search.
 */
export function expandIntentTerms(text: string): ReadonlySet<string> {
  const normalized = text.normalize('NFKC').toLowerCase()
  const terms = new Set<string>()
  for (const [phrase, names] of intents) {
    if (!phrase.test(normalized)) continue
    for (const name of names) {
      terms.add(name)
      if (terms.size === maxExpansion) return terms
    }
  }
  return terms
}
