"""Prepare small public GIS scenario inputs and verify their local SHA-256 manifests."""

import argparse
import csv
from datetime import date, timedelta
from http.client import HTTPException
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree as ET

from readback import IO_BYTES, OUTPUT_BYTES, gdal_driver, inspect, pdal_env, sha_size

URBAN = (-74.012, 40.708, -74.001, 40.719)
TERRAIN = (-74.018, 41.303, -74.004, 41.315)
S4_BOUNDS = (-74.09, 41.275, -74.005, 41.34)
METRO = (-74.26, 40.49, -73.69, 40.92)
METRIC = 32618
DATUM = 'EGM2008'
GAMA_NS = 'http://www.gnu.org/software/gama/gama-local'
COPERNICUS_TILE = 'Copernicus_DSM_COG_10_N41_00_W075_00_DEM'
DEM_URL = f'https://copernicus-dem-30m.s3.amazonaws.com/{COPERNICUS_TILE}/{COPERNICUS_TILE}.tif'
GPCP_URL = 'https://psl.noaa.gov/thredds/ncss/grid/Datasets/gpcp/precip.mon.mean.nc'
GPCP_BOUNDS = (-80, 35, -65, 47)
GPCP_MONTHS = tuple(date(2024, month, 1) for month in range(1, 13))
SENTINEL_ITEMS = 'https://earth-search.aws.element84.com/v1/collections/sentinel-2-l2a/items'
SENTINEL_SCENES = {'before': 'S2A_18TWL_20240628_0_L2A', 'after': 'S2A_18TWL_20240827_0_L2A'}
SENTINEL_BANDS = {'red': 10, 'green': 10, 'nir': 10, 'scl': 20}
TNM_URL = 'https://tnmaccess.nationalmap.gov/api/v1/products'
GHCN_URL = 'https://www.ncei.noaa.gov/pub/data/ghcn/daily/ghcnd-stations.txt'
DOWNLOAD_BYTES = 512 << 20
OUTPUTS = {
    's1': ('buildings.gpkg', 'buildings-wgs84.gpkg', 'geometry-cases.gpkg'),
    's2': ('dem.tif',),
    's3': ('gpcp-2024.nc', 'buildings.parquet'),
    's4': (*(f'{epoch}-{band}.tif' for epoch in SENTINEL_SCENES for band in SENTINEL_BANDS), 'dem.tif'),
    's5': ('points.laz', 'leveling.xml'),
    's6': ('stations.csv', 'districts.gpkg'),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def query(url, **params):
    return url + '?' + urlencode(params)


def https(url):
    address = urlsplit(url)
    require(address.scheme == 'https' and address.hostname and not address.username and not address.password,
            'Public source must be an HTTPS URL without credentials')
    return url


class Sources:
    """Record the public endpoints used to build a single scenario."""

    def __init__(self):
        self.urls = set()

    def fetch(self, url, target, cap=DOWNLOAD_BYTES):
        self.urls.add(https(url))
        with urlopen(Request(url, headers={'User-Agent': 'GIS-E2E-public-data/1'}), timeout=45) as response:
            https(response.geturl())
            declared = response.headers.get('Content-Length')
            expected = int(declared) if declared is not None else None
            require(expected is None or 0 < expected <= cap, 'Public download exceeds byte budget or is empty')
            size = 0
            with target.open('xb') as stream:
                while chunk := response.read(IO_BYTES):
                    size += len(chunk)
                    require(size <= cap, 'Public download exceeds byte budget')
                    stream.write(chunk)
            require(size > 0 and expected in (None, size), 'Empty or incomplete public download')

    def catalog(self, url, scratch, name='catalog'):
        target = scratch / (name + '.json')
        self.fetch(url, target, cap=8 << 20)
        return json.loads(target.read_bytes())

    def cog_path(self, url):
        self.urls.add(https(url))
        return '/vsicurl/' + url


def srs(epsg):
    from osgeo import osr
    result = osr.SpatialReference()
    result.ImportFromEPSG(epsg)
    result.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return result


def transform(source, target):
    from osgeo import osr
    source = source.Clone()
    source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return osr.CoordinateTransformation(source, target)


def rectangle(bounds):
    from osgeo import ogr
    west, south, east, north = bounds
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ((west, south), (east, south), (east, north), (west, north), (west, south)):
        ring.AddPoint_2D(x, y)
    polygon = ogr.Geometry(ogr.wkbPolygon)
    polygon.AddGeometry(ring)
    return polygon


def polygon_parts(geom):
    if geom.GetGeometryName() == 'POLYGON':
        yield geom
    elif geom.GetGeometryName() in ('MULTIPOLYGON', 'GEOMETRYCOLLECTION'):
        for child in geom:
            yield from polygon_parts(child)


def clipped_polygons(sources, scratch, bounds, districts=False):
    from osgeo import ogr
    gdal = gdal_driver('GeoJSON')
    ogr.UseExceptions()
    limit = 20 if districts else 400
    dataset = 'gthc-hcne' if districts else '5zhs-2jue'
    name = 'boroname' if districts else 'bin'
    code = 'borocode' if districts else 'base_bbl'
    aoi = rectangle(bounds)
    raw = scratch / 'nyc.geojson'
    sources.fetch(query(f'https://data.cityofnewyork.us/resource/{dataset}.geojson',
                        **{'$select': f'the_geom,{name},{code}', '$order': ':id',
                           '$where': f"intersects(the_geom, '{aoi.ExportToWkt()}')", '$limit': limit}),
                  raw, cap=32 << 20)
    ds = gdal.OpenEx(str(raw), gdal.OF_VECTOR, allowed_drivers=['GeoJSON'])
    layer = ds.GetLayer(0)
    source = layer.GetSpatialRef()
    require(source and source.IsSameGeogCS(srs(4326)), 'NYC source CRS differs from WGS 84')
    to_wgs84 = transform(source, srs(4326))
    rows = []
    for feature in layer:
        geom = feature.GetGeometryRef()
        if geom is None or geom.IsEmpty():
            continue
        geom = geom.Clone()
        geom.FlattenTo2D()
        geom.Transform(to_wgs84)
        if not geom.IsValid():
            geom = geom.MakeValid()
        cut = geom.Intersection(aoi)
        multi = ogr.Geometry(ogr.wkbMultiPolygon)
        for part in polygon_parts(cut):
            if not part.IsEmpty() and part.GetArea() > 0:
                multi.AddGeometry(part)
        if not multi.IsEmpty():
            i = len(rows) + 1
            source_name, source_code = (feature.GetFieldAsString(key) for key in (name, code))
            rows.append((multi, source_code, source_name, f'{"行政区" if districts else "建筑"}{i:03}'))
    require(rows, 'NYC query returned no usable clipped polygons')
    return rows


def write_polygons(path, rows, epsg, driver='GPKG'):
    from osgeo import ogr
    gdal = gdal_driver(driver)
    ogr.UseExceptions()
    ds = gdal.GetDriverByName(driver).Create(str(path), 0, 0, 0, gdal.GDT_Unknown)
    target = srs(epsg)
    to_target = transform(srs(4326), target)
    options = ['COMPRESSION=SNAPPY', 'ROW_GROUP_SIZE=128'] if driver == 'Parquet' else []
    layer_name = path.stem.replace('-', '_') if driver == 'GPKG' else path.stem
    layer = ds.CreateLayer(layer_name, target, ogr.wkbMultiPolygon, options=options)
    for name in ('source_id', 'source_name', '名称'):
        layer.CreateField(ogr.FieldDefn(name, ogr.OFTString))
    for geom, code, name, label in rows:
        feature = ogr.Feature(layer.GetLayerDefn())
        for column, value in zip(('source_id', 'source_name', '名称'), (code, name, label), strict=True):
            feature.SetField(column, value)
        geom = geom.Clone()
        geom.Transform(to_target)
        feature.SetGeometry(geom)
        layer.CreateFeature(feature)
    ds.FlushCache()


def geometry_cases(rows):
    """Include controlled duplicate and self-intersecting variants of a clipped source feature."""
    from osgeo import ogr
    geom, code, name, _ = rows[0]
    west, east, south, north = geom.GetEnvelope()
    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ((west, south), (east, north), (east, south), (west, north), (west, south)):
        ring.AddPoint_2D(x, y)
    bow = ogr.Geometry(ogr.wkbPolygon)
    bow.AddGeometry(ring)
    multi = ogr.Geometry(ogr.wkbMultiPolygon)
    multi.AddGeometry(bow)
    return [(geom, code, name, '原始'), (geom, code, name, '重复'), (multi, code, name, '自相交')]


def metric_grid(bounds, resolution):
    west, south, east, north = bounds
    to_metric = transform(srs(4326), srs(METRIC))
    xy = [to_metric.TransformPoint(x, y)[:2] for x in (west, east) for y in (south, north)]
    xs, ys = zip(*xy)
    return (math.floor(min(xs) / resolution) * resolution, math.floor(min(ys) / resolution) * resolution,
            math.ceil(max(xs) / resolution) * resolution, math.ceil(max(ys) / resolution) * resolution)


def warp_cog(sources, url, target, resolution, datum=None, cog=False, *, bounds=TERRAIN, resample='bilinear'):
    gdal = gdal_driver('GTiff')
    if cog:
        gdal_driver('COG')
    src = gdal.OpenEx(sources.cog_path(url), gdal.OF_RASTER, allowed_drivers=['GTiff'])
    source_crs = src.GetSpatialRef()
    require(src.RasterCount == 1 and source_crs is not None, 'Source COG must have one band and a CRS')
    if source_crs.IsCompound():
        source_crs.StripVertical()
    options = dict(format='GTiff', dstSRS=f'EPSG:{METRIC}', outputBounds=metric_grid(bounds, resolution),
                   xRes=resolution, yRes=resolution, errorThreshold=0, resampleAlg=resample,
                   creationOptions=['TILED=YES', 'COMPRESS=DEFLATE'])
    raw = target.with_suffix('.work.tif') if cog else target
    if datum:
        options.update(outputType=gdal.GDT_Float32, dstNodata=-9999)
    warped = gdal.Warp(str(raw), src, srcSRS=source_crs.ExportToWkt(), **options)
    if datum:
        warped.SetMetadataItem('VERTICAL_DATUM', datum)
        warped.GetRasterBand(1).SetUnitType('m')
    warped.FlushCache()
    warped = None
    if cog:
        clipped = gdal.Translate(str(target), str(raw), format='COG', creationOptions=['COMPRESS=DEFLATE'])
        clipped = None
        raw.unlink()


def sentinel_assets(sources, scratch, epoch):
    scene = SENTINEL_SCENES[epoch]
    item = sources.catalog(f'{SENTINEL_ITEMS}/{scene}', scratch, epoch)
    west, south, east, north = item['bbox']
    require(item['id'] == scene and item['collection'] == 'sentinel-2-l2a'
            and west <= S4_BOUNDS[0] and south <= S4_BOUNDS[1]
            and east >= S4_BOUNDS[2] and north >= S4_BOUNDS[3], 'Sentinel item does not cover the fixed AOI')
    return {band: https(item['assets'][band]['href']) for band in SENTINEL_BANDS}


def clip_s4_dem(sources, target):
    gdal = gdal_driver('GTiff')
    src = gdal.OpenEx(sources.cog_path(DEM_URL), gdal.OF_RASTER, allowed_drivers=['GTiff'])
    west, south, east, north = S4_BOUNDS
    # Keep the native one-arcsecond grid for spatial partitioning before reprojection.
    clipped = gdal.Translate(str(target), src, options=['-epo'], projWin=(west, north, east, south),
                             creationOptions=['TILED=YES', 'COMPRESS=DEFLATE'])
    clipped.SetMetadataItem('VERTICAL_DATUM', DATUM)
    clipped.GetRasterBand(1).SetUnitType('m')
    clipped.FlushCache()


def tnm_points(sources, scratch, target):
    url = query(TNM_URL, datasets='Lidar Point Cloud (LPC)', bbox=','.join(map(str, TERRAIN)),
                max=100, outputFormat='JSON')
    catalog = sources.catalog(url, scratch)
    candidates = []
    for item in catalog['items']:
        href = item.get('downloadURL', '')
        bbox = item.get('boundingBox') or {}
        if href.startswith('https://') and urlsplit(href).path.lower().endswith(('.las', '.laz')):
            if item.get('sizeInBytes') and int(item['sizeInBytes']) > DOWNLOAD_BYTES:
                continue
            covers = (bbox.get('minX', math.inf) <= TERRAIN[0] and bbox.get('minY', math.inf) <= TERRAIN[1]
                      and bbox.get('maxX', -math.inf) >= TERRAIN[2] and bbox.get('maxY', -math.inf) >= TERRAIN[3])
            candidates.append((not covers, str(item.get('sourceId', '')), href))
    require(candidates, 'USGS 3DEP search returned no LAS or LAZ tile within the download budget')
    source_url = min(candidates)[2]
    raw = scratch / ('source' + Path(urlsplit(source_url).path).suffix.lower())
    sources.fetch(source_url, raw)
    clip_points(raw, target)


def clip_points(source, target):
    pdal = shutil.which('pdal')
    require(pdal, 'Missing dependency: PDAL CLI with LAS/LAZ support')
    west, south, east, north = metric_grid(TERRAIN, 10)
    pipeline = [
        {'type': 'readers.las', 'filename': str(source)},
        {'type': 'filters.reprojection', 'out_srs': f'EPSG:{METRIC}'},
        {'type': 'filters.crop', 'bounds': f'([{west},{east}],[{south},{north}])'},
        {'type': 'writers.las', 'filename': str(target), 'compression': True, 'minor_version': 4,
         'dataformat_id': 6, 'scale_x': 0.01, 'scale_y': 0.01, 'scale_z': 0.01},
    ]
    with pdal_env() as env:
        subprocess.run([pdal, 'pipeline', '--stdin', '--stream'], input=json.dumps(pipeline), text=True,
                       stdout=subprocess.DEVNULL, check=True, timeout=300, env=env)


def write_leveling(target):
    """Write a controlled redundant one-dimensional leveling network with a fixed benchmark."""
    root = ET.Element('gama-local', xmlns=GAMA_NS)
    network = ET.SubElement(root, 'network')
    ET.SubElement(network, 'description').text = 'Controlled leveling observations for the point-cloud scenario'
    ET.SubElement(network, 'parameters', {'sigma-apr': '1', 'sigma-act': 'apriori', 'conf-pr': '0.95', 'tol-abs': '10'})
    observations = ET.SubElement(network, 'points-observations')
    ET.SubElement(observations, 'point', id='A', z='100', fix='z')
    for ident in ('B', 'C'):
        ET.SubElement(observations, 'point', id=ident, adj='z')
    differences = ET.SubElement(observations, 'height-differences')
    for a, b, value in (('A', 'B', '1.203'), ('B', 'C', '-0.451'), ('A', 'C', '0.753')):
        ET.SubElement(differences, 'dh', {'from': a, 'to': b, 'val': value, 'stdev': '1'})
    ET.ElementTree(root).write(target, encoding='utf-8', xml_declaration=True)


def station_rows(source, districts):
    from osgeo import ogr
    west, south, east, north = METRO
    with source.open(encoding='utf-8') as stream:
        for line in stream:
            if len(line) < 71:
                continue
            ident, lat, lon, elevation, name = (line[:11], line[12:20], line[21:30], line[31:37], line[41:71])
            x, y = float(lon), float(lat)
            if not (west <= x <= east and south <= y <= north):
                continue
            point = ogr.Geometry(ogr.wkbPoint)
            point.AddPoint_2D(x, y)
            if any(district[0].Intersects(point) for district in districts):
                yield ident.strip(), f'{x:.4f}', f'{y:.4f}', '' if float(elevation) == -999.9 else elevation.strip(), name.strip()


def build(scenario, target, scratch):
    sources = Sources()
    if scenario == 's1':
        rows = clipped_polygons(sources, scratch, URBAN)
        write_polygons(target / 'buildings.gpkg', rows, METRIC)
        write_polygons(target / 'buildings-wgs84.gpkg', rows, 4326)
        write_polygons(target / 'geometry-cases.gpkg', geometry_cases(rows), METRIC)
    elif scenario == 's2':
        warp_cog(sources, DEM_URL, target / 'dem.tif', 30, datum=DATUM)
    elif scenario == 's3':
        west, south, east, north = GPCP_BOUNDS
        endpoint = query(GPCP_URL, var='precip', north=north, west=west, east=east, south=south,
                         time_start=f'{GPCP_MONTHS[0]}T00:00:00Z', time_end=f'{GPCP_MONTHS[-1]}T00:00:00Z', accept='netcdf4')
        sources.fetch(endpoint, target / 'gpcp-2024.nc', cap=1 << 20)
        write_polygons(target / 'buildings.parquet', clipped_polygons(sources, scratch, URBAN), 4326, 'Parquet')
    elif scenario == 's4':
        for epoch in SENTINEL_SCENES:
            for band, url in sentinel_assets(sources, scratch, epoch).items():
                warp_cog(sources, url, target / f'{epoch}-{band}.tif', SENTINEL_BANDS[band],
                         cog=True, bounds=S4_BOUNDS, resample='near')
        clip_s4_dem(sources, target / 'dem.tif')
    elif scenario == 's5':
        tnm_points(sources, scratch, target / 'points.laz')
        write_leveling(target / 'leveling.xml')
    elif scenario == 's6':
        districts = clipped_polygons(sources, scratch, METRO, districts=True)
        write_polygons(target / 'districts.gpkg', districts, 4326)
        stations = scratch / 'ghcnd-stations.txt'
        sources.fetch(GHCN_URL, stations, cap=32 << 20)
        with (target / 'stations.csv').open('w', encoding='utf-8', newline='') as stream:
            writer = csv.writer(stream, lineterminator='\n')
            writer.writerow(('station_id', 'longitude', 'latitude', 'elevation_m', 'name'))
            writer.writerows(sorted(station_rows(stations, districts)))
    return sorted(sources.urls)


def validate_raster(path, resolution, datum=None, cog=False, *, bounds=TERRAIN):
    """Check for the metric grid, valid cells, COG layout and elevation reference."""
    gdal = gdal_driver('GTiff')
    ds = gdal.OpenEx(str(path), gdal.OF_RASTER, allowed_drivers=['GTiff'])
    crs = ds.GetSpatialRef()
    require(crs and crs.IsProjected() and crs.IsSame(srs(METRIC), ['IGNORE_DATA_AXIS_TO_SRS_AXIS_MAPPING=YES'])
            and math.isclose(crs.GetLinearUnits(), 1), 'Expected metre-based EPSG:32618 projection')
    affine = ds.GetGeoTransform(can_return_null=True)
    require(affine and all(map(math.isfinite, affine)) and affine[1] > 0 and affine[5] < 0
            and affine[2] == affine[4] == 0, 'Expected north-up raster without rotation')
    require(math.isclose(affine[1], -affine[5]), 'Expected square pixels')
    require(math.isclose(affine[1], resolution), f'Expected {resolution} m resolution')
    west, south, east, north = metric_grid(bounds, resolution)
    require((affine[0], affine[3]) == (west, north)
            and (ds.RasterXSize, ds.RasterYSize) == ((east - west) / resolution, (north - south) / resolution),
            'Raster is outside the prescribed grid')
    require(ds.RasterCount == 1, 'Expected single-band raster')
    if datum:
        require(ds.GetMetadataItem('VERTICAL_DATUM') == datum and ds.GetRasterBand(1).GetUnitType() == 'm',
                f'Expected vertical datum {datum} and metre elevations')
    if cog:
        require(ds.GetMetadataItem('LAYOUT', 'IMAGE_STRUCTURE') == 'COG', 'Expected COG layout')
    require(inspect(path)['stats'][0]['valid'] > 0, 'Raster has no valid cells')


def validate_s4_dem(path):
    ds = gdal_driver('GTiff').OpenEx(str(path), allowed_drivers=['GTiff'])
    crs = ds.GetSpatialRef()
    west, dx, skew_x, north, skew_y, dy = ds.GetGeoTransform()
    step = 1 / 3600
    east, south = west + dx * ds.RasterXSize, north + dy * ds.RasterYSize
    require(crs and crs.IsSame(srs(4326), ['IGNORE_DATA_AXIS_TO_SRS_AXIS_MAPPING=YES'])
            and math.isclose(dx, step) and math.isclose(dy, -step) and skew_x == skew_y == 0
            and all(abs(a - b) <= step for a, b in zip((west, south, east, north), S4_BOUNDS, strict=True)),
            'Expected native one-arcsecond WGS 84 DEM clip')
    require(ds.RasterCount == 1 and ds.GetMetadataItem('VERTICAL_DATUM') == DATUM
            and ds.GetRasterBand(1).GetUnitType() == 'm' and inspect(path)['stats'][0]['valid'] > 0,
            'Expected valid EGM2008 DEM elevations in metres')


def verify_polygons(path, epsg, bounds, cases=False):
    from osgeo import ogr
    driver = 'Parquet' if path.suffix == '.parquet' else 'GPKG'
    ds = gdal_driver(driver).OpenEx(str(path), allowed_drivers=[driver])
    if driver == 'GPKG':
        require(ds.GetLayerCount() == 1, f'{path.name} requires exactly one vector layer')
    layer = ds.GetLayer(0)
    require(layer is not None and 0 < layer.GetFeatureCount() <= 400, f'{path.name} feature count is outside the clip limit')
    if driver == 'GPKG':
        name = layer.GetName()
        require(re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,62}', name) and not name.lower().startswith(('gpkg_', 'sqlite_')),
                f'{path.name} has an incompatible layer name. Prepare a fresh cache with ASCII letters, digits and underscores.')
    crs = layer.GetSpatialRef()
    require(crs and crs.IsSame(srs(epsg), ['IGNORE_DATA_AXIS_TO_SRS_AXIS_MAPPING=YES']), f'{path.name} CRS mismatch')
    aoi = rectangle(bounds).Buffer(1e-8)
    to_wgs84 = transform(crs, srs(4326))
    polygons = []
    labels = []
    for feature in layer:
        label = feature.GetField('名称')
        require(label and any('\u4e00' <= c <= '\u9fff' for c in label), f'{path.name} is missing a Chinese label')
        geom = feature.GetGeometryRef().Clone()
        geom.Transform(to_wgs84)
        require(ogr.GT_Flatten(geom.GetGeometryType()) == ogr.wkbMultiPolygon and not geom.IsEmpty(),
                f'{path.name} must contain nonempty multipolygons')
        west, east, south, north = geom.GetEnvelope()
        require(aoi.Contains(rectangle((west, south, east, north))), f'{path.name} feature is outside the AOI')
        polygons.append(geom)
        labels.append(label)
    valid = [geom.IsValid() for geom in polygons]
    if cases:
        require(labels == ['原始', '重复', '自相交'] and valid == [True, True, False]
                and polygons[0].Equals(polygons[1]), 'Controlled geometry cases changed')
    else:
        require(all(valid), f'{path.name} contains invalid geometry')
    return polygons


def validate_gpcp(path):
    gdal = gdal_driver('netCDF')
    ds = gdal.OpenEx(str(path), gdal.OF_MULTIDIM_RASTER, allowed_drivers=['netCDF'])
    root = ds.GetRootGroup()
    array = root.OpenMDArray('precip')
    require(array is not None and array.GetUnit() == 'mm/day', 'Expected GPCP precipitation in mm/day')
    time, *spatial = array.GetDimensions()
    require(time.GetName() == 'time' and time.GetSize() == len(GPCP_MONTHS)
            and [dim.GetName() for dim in spatial] == ['lat', 'lon'],
            'Expected twelve monthly GPCP time slices on a latitude/longitude grid')
    dates = time.GetIndexingVariable()
    require(dates is not None and dates.GetUnit().startswith('days since 1800-1-1 '), 'Unexpected GPCP time origin')
    require(tuple(date(1800, 1, 1) + timedelta(days=float(day)) for day in dates.ReadAsArray()) == GPCP_MONTHS,
            'Unexpected GPCP months')
    west, south, east, north = GPCP_BOUNDS
    # THREDDS may expand a box to the nearest 2.5 degree cell centers.
    half_cell = 1.25
    for dimension, low, high in zip(spatial, (south, west), (north, east)):
        name = dimension.GetName()
        require(2 <= dimension.GetSize() <= 8, f'Invalid GPCP {name} dimension')
        coordinate = dimension.GetIndexingVariable()
        require(coordinate is not None, f'Missing GPCP {name} coordinates')
        values = coordinate.ReadAsArray()
        if name == 'lon':
            values = (values + 180) % 360 - 180
        require(low - half_cell <= float(values.min()) <= float(values.max()) <= high + half_cell,
                f'GPCP {name} is outside the clip')
    require(array.ReadAsMaskedArray().count() > 0, 'GPCP clip has no valid values')


def validate_leveling(path):
    require(path.stat().st_size <= OUTPUT_BYTES, 'Leveling XML exceeds byte budget')
    root = ET.parse(path).getroot()
    ns = {'g': GAMA_NS}
    require(root.tag == f'{{{GAMA_NS}}}gama-local', 'Expected GNU Gama local XML')
    parameters = root.find('g:network/g:parameters', ns)
    require(parameters is not None and 0.01 <= float(parameters.get('tol-abs', 'nan')) <= 1_000_000,
            'Leveling network requires a valid absolute tolerance in millimetres')
    places = root.findall('g:network/g:points-observations/g:point', ns)
    differences = root.findall('g:network/g:points-observations/g:height-differences/g:dh', ns)
    fixed = {p.attrib['id'] for p in places if p.get('fix') == 'z' and math.isfinite(float(p.attrib['z']))}
    free = {p.attrib['id'] for p in places if p.get('adj') == 'z'}
    require(len(fixed) == 1 and free and len(fixed | free) == len(places) and len(differences) >= len(places),
            'Leveling network requires a fixed benchmark and redundant observations')
    edges = []
    for obs in differences:
        a, b = obs.attrib['from'], obs.attrib['to']
        sd = float(obs.attrib['stdev'])
        require(a != b and {a, b} <= fixed | free and math.isfinite(float(obs.attrib['val']))
                and math.isfinite(sd) and sd > 0, 'Invalid leveling observation')
        edges.append({a, b})
    connected = fixed.copy()
    for _ in places:
        for edge in edges:
            if edge & connected:
                connected.update(edge)
    require(connected == fixed | free, 'Disconnected leveling network')


def validate_scenario(scenario, path):
    if scenario == 's1':
        verify_polygons(path / 'buildings.gpkg', METRIC, URBAN)
        verify_polygons(path / 'buildings-wgs84.gpkg', 4326, URBAN)
        verify_polygons(path / 'geometry-cases.gpkg', METRIC, URBAN, cases=True)
    elif scenario == 's2':
        validate_raster(path / 'dem.tif', 30, DATUM)
    elif scenario == 's3':
        validate_gpcp(path / 'gpcp-2024.nc')
        verify_polygons(path / 'buildings.parquet', 4326, URBAN)
    elif scenario == 's4':
        for epoch in SENTINEL_SCENES:
            for band, resolution in SENTINEL_BANDS.items():
                validate_raster(path / f'{epoch}-{band}.tif', resolution, cog=True, bounds=S4_BOUNDS)
        validate_s4_dem(path / 'dem.tif')
    elif scenario == 's5':
        from osgeo import osr
        cloud = inspect(path / 'points.laz')
        wkt = cloud['horizontalCrs']
        projection = osr.SpatialReference()
        require(wkt and projection.ImportFromWkt(wkt) == 0 and projection.GetAuthorityCode(None) == str(METRIC),
                'LAZ horizontal projection mismatch')
        west, south, east, north = metric_grid(TERRAIN, 10)
        bounds = cloud['bounds']
        require(cloud['points'] > 0 and bounds and west - 0.01 <= bounds['minx'] <= bounds['maxx'] <= east + 0.01
                and south - 0.01 <= bounds['miny'] <= bounds['maxy'] <= north + 0.01, 'LAZ is empty or outside its AOI')
        validate_leveling(path / 'leveling.xml')
    elif scenario == 's6':
        from osgeo import ogr
        districts = verify_polygons(path / 'districts.gpkg', 4326, METRO)
        with (path / 'stations.csv').open(encoding='utf-8', newline='') as stream:
            reader = csv.DictReader(stream)
            require(reader.fieldnames == ['station_id', 'longitude', 'latitude', 'elevation_m', 'name'],
                    'Unexpected station CSV header')
            stations = set()
            for row in reader:
                ident = row['station_id']
                require(ident and ident not in stations and row['name'], 'Invalid station identifier or name')
                stations.add(ident)
                point = ogr.Geometry(ogr.wkbPoint)
                point.AddPoint_2D(float(row['longitude']), float(row['latitude']))
                require(any(district.Intersects(point) for district in districts), 'Station lies outside its districts')
            require(stations, 'Station clip is empty')


def inventory(path, scenario):
    files = {}
    for name in OUTPUTS[scenario]:
        artifact = path / name
        require(not artifact.is_symlink() and artifact.is_file(), f'Missing or linked artifact {name}')
        with artifact.open('rb') as stream:
            digest, size = sha_size(stream, DOWNLOAD_BYTES)
        require(size > 0, f'Empty artifact {name}')
        files[name] = {'sha256': digest, 'sizeBytes': size}
    return files


def verify_cache(path, scenario):
    """Validate the expected cache entries and their GIS properties without network access."""
    manifest = path / 'manifest.json'
    require(not path.is_symlink() and not manifest.is_symlink() and manifest.is_file(),
            f'Missing regular scenario manifest at {manifest}')
    require({item.name for item in path.iterdir()} == {*OUTPUTS[scenario], 'manifest.json'},
            'Scenario directory must contain exactly its declared artifacts and manifest')
    with manifest.open('rb') as stream:
        data = stream.read(OUTPUT_BYTES + 1)
    require(len(data) <= OUTPUT_BYTES, 'Scenario manifest exceeds byte budget')
    info = json.loads(data)
    require(info['version'] == 1 and info['scenario'] == scenario, 'Unexpected scenario manifest')
    require(isinstance(info['sources'], list) and info['sources'], 'Missing public sources in manifest')
    for url in info['sources']:
        https(url)
    require(info['files'] == inventory(path, scenario), 'Scenario manifest SHA-256 or byte count mismatch')
    validate_scenario(scenario, path)


def prepare(cache, scenario):
    target = cache / scenario
    if target.exists() or target.is_symlink():
        verify_cache(target, scenario)
        return
    cache.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix='gis-public-', dir=cache) as temporary:
        scratch = Path(temporary)
        staged = scratch / scenario
        staged.mkdir()
        urls = build(scenario, staged, scratch)
        manifest = dict(version=1, scenario=scenario, sources=urls, files=inventory(staged, scenario))
        (staged / 'manifest.json').write_text(json.dumps(manifest, indent=2, sort_keys=True) + '\n', encoding='utf-8')
        verify_cache(staged, scenario)
        staged.rename(target)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cache-dir', type=Path, required=True, help='Local directory for scenario subdirectories')
    parser.add_argument('--scenario', choices=(*OUTPUTS, 'all'), required=True)
    parser.add_argument('--validate-only', action='store_true', help='Check existing files with no network access')
    args = parser.parse_args(argv)
    scenarios = OUTPUTS if args.scenario == 'all' else (args.scenario,)
    status = 0
    for scenario in scenarios:
        try:
            if args.validate_only:
                verify_cache(args.cache_dir / scenario, scenario)
            else:
                gdal = gdal_driver('GTiff')
                for key, value in {'GDAL_HTTP_CONNECTTIMEOUT': '15', 'GDAL_HTTP_TIMEOUT': '45',
                                   'GDAL_HTTP_MAX_RETRY': '0', 'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR'}.items():
                    gdal.SetConfigOption(key, value)
                prepare(args.cache_dir, scenario)
            print(f'VERIFIED {scenario}: {args.cache_dir / scenario}')
        except (HTTPException, TimeoutError) as error:
            print(f'UNVERIFIED {scenario}: {type(error).__name__}. Check the public source and retry.', file=sys.stderr)
            status = 1
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, ImportError, ET.ParseError,
                subprocess.SubprocessError) as error:
            print(f'UNVERIFIED {scenario}: {str(error)[:1024]}', file=sys.stderr)
            status = 1
    return status


if __name__ == '__main__':
    sys.exit(main())
