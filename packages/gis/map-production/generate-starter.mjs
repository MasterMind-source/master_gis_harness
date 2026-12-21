/** Generate the parcel-map sample using Node's SQLite and a single-strip GeoTIFF. */
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const epsg = 32654
const projection = 'PROJCS["WGS 84 / UTM zone 54N",GEOGCS["WGS 84",DATUM["WGS_1984",' +
  'SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],' +
  'PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]],' +
  'PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",141],' +
  'PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],' +
  'UNIT["metre",1],AUTHORITY["EPSG","32654"]]'
const geographic = projection.slice(projection.indexOf('GEOGCS'), projection.indexOf(',PROJECTION'))

function geometry(type, points) {
  // GeoPackageBinary header without an envelope, followed by little-endian WKB.
  const point = type === 'POINT'
  const header = point ? 13 : 21
  const bytes = Buffer.alloc(header + 16 * points.length)
  bytes.write('GP')
  bytes[3] = bytes[8] = 1
  bytes.writeInt32LE(epsg, 4)
  bytes.writeUInt32LE(point ? 1 : 3, 9)
  if (!point) {
    bytes.writeUInt32LE(1, 13)
    bytes.writeUInt32LE(points.length, 17)
  }
  points.forEach(([x, y], i) => {
    bytes.writeDoubleLE(x, header + 16 * i)
    bytes.writeDoubleLE(y, header + 16 * i + 8)
  })
  return bytes
}

function geopackage(file, layer, type, field, features) {
  const db = new DatabaseSync(file)
  try {
    db.prepare('PRAGMA page_size=4096').run()
    db.prepare('PRAGMA application_id=1196444487').run()
    db.prepare('PRAGMA user_version=10300').run()
    db.prepare('BEGIN').run()
    db.prepare(`
      CREATE TABLE gpkg_spatial_ref_sys (
        srs_name TEXT NOT NULL, srs_id INTEGER PRIMARY KEY, organization TEXT NOT NULL,
        organization_coordsys_id INTEGER NOT NULL, definition TEXT NOT NULL, description TEXT
      )
    `).run()
    db.prepare(`
      CREATE TABLE gpkg_contents (
        table_name TEXT PRIMARY KEY NOT NULL, data_type TEXT NOT NULL, identifier TEXT UNIQUE,
        description TEXT DEFAULT '',
        last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
        srs_id INTEGER REFERENCES gpkg_spatial_ref_sys(srs_id)
      )
    `).run()
    db.prepare(`
      CREATE TABLE gpkg_geometry_columns (
        table_name TEXT NOT NULL REFERENCES gpkg_contents(table_name), column_name TEXT NOT NULL,
        geometry_type_name TEXT NOT NULL, srs_id INTEGER NOT NULL REFERENCES gpkg_spatial_ref_sys(srs_id),
        z TINYINT NOT NULL, m TINYINT NOT NULL, PRIMARY KEY (table_name, column_name), UNIQUE (table_name)
      )
    `).run()
    db.prepare(`
      CREATE TABLE "${layer}" (fid INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, geom ${type}, "${field}" TEXT)
    `).run()
    const srs = db.prepare('INSERT INTO gpkg_spatial_ref_sys VALUES (?, ?, ?, ?, ?, NULL)')
    srs.run('Undefined Cartesian SRS', -1, 'NONE', -1, 'undefined')
    srs.run('Undefined geographic SRS', 0, 'NONE', 0, 'undefined')
    srs.run('WGS 84', 4326, 'EPSG', 4326, geographic)
    srs.run('WGS 84 / UTM zone 54N', epsg, 'EPSG', epsg, projection)
    const points = features.flatMap(([, coordinates]) => coordinates)
    const xs = points.map(([x]) => x)
    const ys = points.map(([, y]) => y)
    db.prepare("INSERT INTO gpkg_contents VALUES (?, 'features', ?, '', '2000-01-01T00:00:00.000Z', ?, ?, ?, ?, ?)")
      .run(layer, layer, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys), epsg)
    db.prepare("INSERT INTO gpkg_geometry_columns VALUES (?, 'geom', ?, ?, 0, 0)").run(layer, type, epsg)
    const insert = db.prepare(`INSERT INTO "${layer}" (geom, "${field}") VALUES (?, ?)`)
    for (const [label, coordinates] of features) insert.run(geometry(type, coordinates), label)
    db.prepare('COMMIT').run()
  } finally {
    db.close()
  }
}

function geoTiff() {
  const width = 48
  const height = 36
  // TIFF SHORT and LONG entries are inline. GeoTIFF arrays and pixel data follow the image directory.
  const short = 3, long = 4, double = 12
  const tags = [
    [256, long, 1, width], [257, long, 1, height], [258, short, 1, 8], [259, short, 1, 1],
    [262, short, 1, 1], [273, long, 1, 0], [277, short, 1, 1], [278, long, 1, height],
    [279, long, 1, width * height], [33550, double, 3, 0], [33922, double, 6, 0], [34735, short, 16, 0],
  ]
  const scale = 8 + 2 + 12 * tags.length + 4
  const tiePoint = scale + 24
  const keys = tiePoint + 48
  const pixels = keys + 32
  const offsets = new Map([[273, pixels], [33550, scale], [33922, tiePoint], [34735, keys]])
  const bytes = Buffer.alloc(pixels + width * height)
  bytes.write('II')
  bytes.writeUInt16LE(42, 2)
  bytes.writeUInt32LE(8, 4)
  bytes.writeUInt16LE(tags.length, 8)
  tags.forEach(([tag, type, count, value], i) => {
    const offset = 10 + 12 * i
    bytes.writeUInt16LE(tag, offset)
    bytes.writeUInt16LE(type, offset + 2)
    bytes.writeUInt32LE(count, offset + 4)
    bytes.writeUInt32LE(offsets.get(tag) ?? value, offset + 8)
  })
  const transform = [5, 5, 0, 0, 0, 0, 499900, 3950100, 0]
  transform.forEach((value, i) => bytes.writeDoubleLE(value, scale + 8 * i))
  const geoKeys = [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, epsg]
  geoKeys.forEach((value, i) => bytes.writeUInt16LE(value, keys + 2 * i))
  for (let i = 0; i < width * height; i++) bytes[pixels + i] = 10 + i % width + Math.floor(i / width)
  return bytes
}

/**
 * Create a fresh sample with a fixed CRS, feature order and GeoPackage timestamp.
 * @param {string} directory - New directory reserved for build output.
 */
export function generateStarterDataset(directory) {
  mkdirSync(directory)
  const entrances = join(directory, 'entrances.gpkg')
  const flood = join(directory, 'flood.gpkg')
  const dem = join(directory, 'dem.tif')
  const style = join(directory, 'dem-style.json')
  geopackage(entrances, 'entrances', 'POINT', '入口名称', [
    ['西入口', [[499975, 3950000]]], ['东入口', [[500045, 3950000]]], ['北入口', [[500090, 3950085]]],
  ])
  geopackage(flood, 'flood', 'POLYGON', '风险等级', [
    ['高风险', [[499960, 3949970], [500070, 3949970], [500070, 3950030], [499960, 3950030], [499960, 3949970]]],
  ])
  writeFileSync(dem, geoTiff())
  writeFileSync(style, JSON.stringify({
    schemaVersion: 1, breaks: [35, 65], labels: ['低地', '缓坡', '高地'],
    colors: ['#a8d5c2', '#e5cf9c', '#ad7850'], noData: { label: '无数据', color: '#f4f4f4' },
  }, null, 2) + '\n')
  if ([entrances, flood, dem, style].reduce((sum, file) => sum + statSync(file).size, 0) >= 1.5 * 2 ** 20) {
    throw new Error('Parcel map starter dataset exceeds its size limit')
  }
}
