"""Sample points and compute band or exact polygon statistics on private local snapshots."""

from contextlib import ExitStack
import errno
import hashlib
import json
import locale
import math
import os
from pathlib import Path
import resource
import shutil
import sys
import tempfile

# Isolated Python excludes the script directory from its module search path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, identity, parent, point_rows, publish, relative, require, workspace
from runtime import deny_network


SAMPLE = 'raster.sample_points'
BAND = 'raster.band_statistics'
ZONAL = 'raster.zonal_statistics'
POLICIES = {'weighting': 'COVERAGE_FRACTION', 'boundaryRule': 'EXACT_COVERAGE',
            'nodataPolicy': 'EXCLUDE_DECLARED_NODATA_AND_MASK'}
STATISTICS = {'count', 'valid_area', 'sum', 'mean', 'min', 'max'}
COMMON = {'bands', 'output'}
ZONAL_KEYS = {'raster', 'zones', 'zoneLayer', 'zoneIdField', 'statistics', *POLICIES}
SCALAR_TYPES = {'Byte', 'Int8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Float32', 'Float64'}
WINDOW_CELLS = 16384
QUANTILE_BUFFER_CELLS = 131072


def unique(values, permitted, maximum):
    return (isinstance(values, list) and 0 < len(values) <= maximum
            and all(permitted(value) for value in values) and len(values) == len(set(values)))


def check_distribution(spec):
    def finite(v):
        return type(v) in (int, float) and math.isfinite(v)

    require(isinstance(spec, dict) and set(spec) == {'ddof', 'method', 'quantiles', 'breaks'}
            and type(spec['ddof']) is int and spec['ddof'] in (0, 1) and spec['method'] == 'linear',
            'INPUT', 'Use ddof 0 or 1 and linear interpolation with quantiles and breaks')
    require(unique(spec['quantiles'], lambda v: finite(v) and 0 <= v <= 1, 100)
            and unique(spec['breaks'], finite, 256) and spec['breaks'] == sorted(spec['breaks']),
            'INPUT', 'Use 1–100 distinct probabilities in [0,1] and 1–256 increasing finite class thresholds')


def check_table(args):
    def label(v):
        return isinstance(v, str) and v.strip() and v == v.strip() and v.isprintable() and len(v) <= 256

    columns = args['columns']
    required = {'id', 'longitude', 'latitude'}
    if 'measuredUnit' in args:
        required.add('measured')
        require(label(args['measuredUnit']), 'COLUMNS', 'Specify the measured value unit')
    require(isinstance(columns, dict) and set(columns) == required and all(map(label, columns.values()))
            and len(set(columns.values())) == len(columns), 'COLUMNS',
            'Map distinct ID, longitude and latitude headers. Pair the measured column with measuredUnit')
    require(label(args['datasetRole']) and args['encoding'] in ('UTF-8', 'GB18030')
            and args['axisOrder'] == 'lon_lat' and type(args['tableEpsg']) is int and 0 < args['tableEpsg'] <= 2147483647,
            'INPUT', 'Specify datasetRole, encoding, lon_lat axis order and a geographic tableEpsg')


def request_paths(tool, args):
    if tool == SAMPLE:
        required = {'raster', 'table', 'columns', 'encoding', 'datasetRole', 'axisOrder', 'tableEpsg'}
        optional = {'measuredUnit'}
    elif tool == BAND:
        required, optional = {'input'}, {'mask', 'distribution'}
    else:
        required, optional = ZONAL_KEYS, set()
    require(tool in (BAND, ZONAL, SAMPLE) and isinstance(args, dict)
            and set(args) - optional == COMMON | required, 'INPUT', 'Unexpected tool parameters')
    require(unique(args['bands'], lambda b: type(b) is int and 1 <= b <= 2147483647, 32),
            'BAND', 'Use 1–32 unique positive band numbers')
    raster = relative(args['input' if tool == BAND else 'raster'], ('.tif', '.tiff'))
    output = relative(args['output'], ('.json',), output=True)
    if tool == SAMPLE:
        check_table(args)
        return raster, relative(args['table'], ('.csv', '.txt')), output
    if tool == BAND:
        if 'distribution' in args:
            check_distribution(args['distribution'])
        return raster, relative(args['mask'], ('.tif', '.tiff')) if 'mask' in args else None, output
    for key, expected in POLICIES.items():
        require(args[key] == expected, 'INPUT', f'Unsupported {key}')
    for key in ('zoneLayer', 'zoneIdField'):
        require(isinstance(args[key], str) and 0 < len(args[key]) <= 256
                and all(ord(c) >= 32 for c in args[key]), 'INPUT', f'Use a literal {key} name')
    require(unique(args['statistics'], lambda s: isinstance(s, str) and s in STATISTICS, len(STATISTICS)),
            'STATISTIC_NOT_ALLOWED', 'Select unique supported statistics')
    return raster, relative(args['zones'], ('.gpkg',)), output


def open_local(path, driver, flags):
    from osgeo import gdal

    try:
        ds = gdal.OpenEx(str(path), flags | gdal.OF_READONLY, allowed_drivers=[driver], sibling_files=[])
    except RuntimeError as error:
        raise Refusal('DRIVER', f'Cannot open a self-contained {driver} dataset') from error
    require(ds is not None and ds.GetDriver().ShortName == driver
            and (ds.GetFileList() or [str(path)]) == [str(path)],
            'DRIVER', f'Expected a self-contained {driver} dataset')
    return ds


def bands_of(ds, requested, limits):
    from osgeo import gdal

    width, height = ds.RasterXSize, ds.RasterYSize
    require(width > 0 and height > 0 and width * height * len(requested) <= limits['maxCells'],
            'RESOURCE_LIMIT', 'Raster dimensions and selected bands exceed maxCells')
    interleaved_bands = ds.RasterCount if ds.GetMetadataItem('INTERLEAVE', 'IMAGE_STRUCTURE') == 'PIXEL' else 1
    result = []
    for index in requested:
        require(index <= ds.RasterCount, 'BAND', 'Selected band does not exist')
        band = ds.GetRasterBand(index)
        require(gdal.GetDataTypeName(band.DataType) in SCALAR_TYPES, 'BAND', 'Use real scalar bands up to Float64, excluding 64-bit integers')
        block_width, block_height = band.GetBlockSize()
        require(block_width * block_height * 8 * interleaved_bands <= limits['memoryBytes'] // 8,
                'RESOURCE_LIMIT', 'GeoTIFF decode block exceeds the memory budget; retile the raster')
        result.append(band)
    return result


def values(band, x, y, width, height):
    from osgeo import gdal
    import numpy as np

    data = band.ReadAsArray(x, y, width, height)
    valid = np.isfinite(data)
    if not band.GetMaskFlags() & gdal.GMF_ALL_VALID:
        valid &= band.GetMaskBand().ReadAsArray(x, y, width, height) != 0
    nodata = band.GetNoDataValue()
    if nodata is not None and math.isfinite(nodata):
        # Comparing in Float64 avoids rounding a declaration to an integer band dtype.
        # GDAL stores Float32 NoData in the representable Float32 domain.
        valid &= data != nodata
    return data, valid


class Total:
    """Compensated accumulation across bounded windows."""

    def __init__(self):
        self.total = self.correction = 0.0

    def add(self, value):
        old = self.total
        self.total = old + value
        self.correction += ((old - self.total) + value if abs(old) >= abs(value)
                            else (value - self.total) + old)

    def result(self):
        result = self.total + self.correction
        require(math.isfinite(result), 'NUMERIC_RANGE', 'Statistic exceeds finite Float64 range')
        return result


class Moments:
    def __init__(self):
        self.count = 0
        self.minimum = self.maximum = None
        self.total = Total()

    def add(self, samples, weights=None):
        if samples.size == 0:
            return
        self.count += int(samples.size)
        lo, hi = float(samples.min()), float(samples.max())
        self.minimum = lo if self.minimum is None else min(lo, self.minimum)
        self.maximum = hi if self.maximum is None else max(hi, self.maximum)
        values = samples if weights is None else samples * weights
        self.total.add(math.fsum(values))

    def fields(self, divisor):
        total = self.total.result()
        mean = total / divisor if self.count else None
        require(mean is None or math.isfinite(mean), 'NUMERIC_RANGE', 'Mean exceeds finite Float64 range')
        return {'sum': total, 'mean': mean, 'min': self.minimum, 'max': self.maximum,
                'status': 'OK' if self.count else 'EMPTY'}


def sample_points(ds, bands, table, args, limits):
    from osgeo import gdal, osr

    geo = ds.GetGeoTransform(can_return_null=True)
    require(geo and all(map(math.isfinite, geo)), 'GRID_MISMATCH', 'GeoTIFF needs a finite affine grid')
    try:
        inverse = gdal.InvGeoTransform(geo)
    except RuntimeError as error:
        raise Refusal('GRID_MISMATCH', 'Use an invertible affine grid') from error
    require(inverse and all(map(math.isfinite, inverse)), 'GRID_MISMATCH', 'Use an invertible affine grid')
    target = ds.GetSpatialRef()
    require(target and (target.IsProjected() or target.IsGeographic()) and target.GetAxesCount() == 2,
            'CRS_MISMATCH', 'Use a GeoTIFF with a 2D projected or geographic CRS')
    source = osr.SpatialReference()
    try:
        source.ImportFromEPSG(args['tableEpsg'])
        require(source.IsGeographic() and source.GetAxesCount() == 2
                and math.isclose(source.GetAngularUnits(), math.pi / 180),
                'CRS_MISMATCH', 'Use a geographic EPSG code with longitude and latitude in degrees')
        for srs in (source, target):
            srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        transform = osr.CoordinateTransformation(source, target)
    except RuntimeError as error:
        raise Refusal('CRS_MISMATCH', 'Check the table EPSG code and available offline CRS transformation') from error

    summary = {'rows': 0, 'duplicateRows': 0, 'parseFailures': 0, 'outOfBounds': 0,
               'bands': [{'band': b.GetBand(), 'ok': 0, 'noData': 0} for b in bands]}
    records, seen = [], {}
    size = 0
    for line, fields, complete in point_rows(table, args['encoding'], args['columns']):
        summary['rows'] += 1
        require(summary['rows'] * len(bands) <= limits['maxComparisons'],
                'RESOURCE_LIMIT', 'Point-band comparisons exceed maxComparisons')
        identifier = fields['id']
        key = (args['datasetRole'], identifier)
        record = {'dataset_role': key[0], 'original_id': identifier, 'source_row': line,
                  'duplicate_id': False, 'measured_value': None, 'measured_unit': args.get('measuredUnit'),
                  'longitude': None, 'latitude': None, 'x': None, 'y': None, 'row': None, 'col': None, 'bands': []}
        if identifier:
            first = seen.setdefault(key, record)
            if first is not record:
                summary['duplicateRows'] += 1 if first['duplicate_id'] else 2
                first['duplicate_id'] = record['duplicate_id'] = True
        status = 'OK'
        for name in ('longitude', 'latitude', 'measured'):
            if name in fields:
                try:
                    value = float(fields[name])
                except ValueError:
                    value = math.nan
                if math.isfinite(value):
                    record['measured_value' if name == 'measured' else name] = value
                else:
                    status = 'PARSE_FAILURE'
        lon, lat = record['longitude'], record['latitude']
        if not complete or not identifier:
            status = 'PARSE_FAILURE'
        if lon is None or lat is None or abs(lon) > 180 or abs(lat) > 90:
            status = 'PARSE_FAILURE'
        else:
            try:
                x, y, _ = transform.TransformPoint(lon, lat)
                col, row = gdal.ApplyGeoTransform(inverse, x, y)
                if not all(map(math.isfinite, (x, y, col, row))):
                    raise ValueError
                col, row = math.floor(col), math.floor(row)
                record.update(x=x, y=y, col=col, row=row)
                if status == 'OK' and not (0 <= col < ds.RasterXSize and 0 <= row < ds.RasterYSize):
                    status = 'OUT_OF_BOUNDS'
                    summary['outOfBounds'] += 1
            except (RuntimeError, ValueError):
                status = 'PARSE_FAILURE'
        if status == 'PARSE_FAILURE':
            summary['parseFailures'] += 1
        for band, counts in zip(bands, summary['bands']):
            item = {'band': counts['band'], 'status': status, 'value': None}
            if status == 'OK':
                data, valid = values(band, col, row, 1, 1)
                if valid[0, 0]:
                    item['value'] = data.item()
                    counts['ok'] += 1
                else:
                    item['status'] = 'NODATA'
                    counts['noData'] += 1
            record['bands'].append(item)
        size += len(encode(record)) + 1
        require(size <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'Split the point table to fit maxOutputBytes')
        records.append(record)
    require(records, 'INPUT', 'Supply at least one point row after the header')
    return summary, {'raster_crs_wkt': target.ExportToWkt(), 'transform': geo, 'records': records}


class QuantileSpill:
    """Select exact Float64 ranks from a named scratch file using byte-prefix histograms."""

    def __init__(self, file, max_bytes, buffer_cells=QUANTILE_BUFFER_CELLS):
        self.file = file
        self.max_bytes = max_bytes
        self.buffer_cells = buffer_cells
        self.count = 0

    def add(self, samples):
        import numpy as np

        require((self.count + samples.size) * 8 <= self.max_bytes,
                'RESOURCE_LIMIT', 'Exact quantiles exceed sandbox scratch space')
        for start in range(0, samples.size, self.buffer_cells):
            keys = samples[start:start + self.buffer_cells].astype(np.float64, copy=True).view(np.uint64)
            # Complement negative values and flip the sign bit of nonnegative values.
            # Unsigned key order then matches numeric order.
            keys ^= np.where(keys >> 63, np.uint64(0xffffffffffffffff), np.uint64(1 << 63))
            keys.tofile(self.file)
        self.count += samples.size

    def chunks(self):
        import numpy as np

        self.file.seek(0)
        for offset in range(0, self.count, self.buffer_cells):
            size = min(self.buffer_cells, self.count - offset)
            keys = np.fromfile(self.file, dtype=np.uint64, count=size)
            require(keys.size == size, 'STATISTICS_FAILED', 'Exact quantile scratch file is incomplete')
            yield keys

    @staticmethod
    def decode(keys):
        import numpy as np

        return (keys ^ np.where(keys >> 63, np.uint64(1 << 63), np.uint64(0xffffffffffffffff))).view(np.float64)

    def quantiles(self, probabilities):
        import numpy as np

        if not self.count:
            return [None] * len(probabilities)
        positions = np.asarray(probabilities) * (self.count - 1)
        lower, upper = np.floor(positions).astype(np.int64), np.ceil(positions).astype(np.int64)
        ranks, indices = np.unique(np.concatenate((lower, upper)), return_inverse=True)
        prefixes = np.zeros(ranks.size, dtype=np.uint64)
        for shift in range(56, -1, -8):
            active, groups = np.unique(prefixes, return_inverse=True)
            histograms = np.zeros((active.size, 256), dtype=np.int64)
            for keys in self.chunks():
                digits = ((keys >> shift) & 255).astype(np.intp)
                if shift == 56:
                    histograms[0] += np.bincount(digits, minlength=256)
                    continue
                parents = keys >> (shift + 8)
                matching = np.searchsorted(active, parents).clip(max=active.size - 1)
                selected = active[matching] == parents
                bins = 256 * matching[selected] + digits[selected]
                histograms += np.bincount(bins, minlength=histograms.size).reshape(histograms.shape)
            cumulative = histograms.cumsum(axis=1)
            for i, group in enumerate(groups):
                counts = cumulative[group]
                digit = int(np.searchsorted(counts, ranks[i], side='right'))
                ranks[i] -= counts[digit - 1] if digit else 0
                prefixes[i] = (int(prefixes[i]) << 8) | digit
        lo, hi = np.split(self.decode(prefixes)[indices], 2)
        fraction = positions - lower
        delta = hi - lo
        # Match NumPy's linear interpolation from the nearer endpoint.
        return np.where(fraction < 0.5, lo + delta * fraction, hi - delta * (1 - fraction)).tolist()


def distribution_fields(spill, spec, area, histogram, mean):
    import numpy as np

    n = spill.count
    ddof = spec['ddof']
    squares = Total()
    with np.errstate(over='raise', invalid='raise'):
        if n > ddof:
            for keys in spill.chunks():
                centered = spill.decode(keys) - mean
                squares.add(float(np.dot(centered, centered)))
        quantiles = spill.quantiles([0.5, *spec['quantiles']])
        require(math.isfinite(area * n), 'NUMERIC_RANGE', 'Valid area exceeds finite Float64 range')
        return {'ddof': ddof, 'method': spec['method'], 'breaks': spec['breaks'],
                'stddev': math.sqrt(squares.result() / (n - ddof)) if n > ddof else None,
                'median': quantiles[0], 'probabilities': spec['quantiles'], 'quantiles': quantiles[1:],
                'histogram': histogram.tolist(), 'classAreas': (histogram * area).tolist(),
                'pixelArea': area, 'validArea': area * n}


def band_rows(ds, bands, spec, mask, scratch, spill_bytes):
    import numpy as np

    width, height = ds.RasterXSize, ds.RasterYSize
    stride = min(width, WINDOW_CELLS)
    rows = WINDOW_CELLS // stride
    if spec or mask is not None:
        geo, srs, area = grid(ds)
    mask_band = None
    if mask is not None:
        mask_geo, mask_srs, _ = grid(mask)
        require(mask.RasterCount == 1 and mask.RasterXSize == width and mask.RasterYSize == height
                and mask_geo == geo and srs.IsSame(mask_srs), 'GRID_MISMATCH', 'Use a single-band mask on the same grid and CRS')
        mask_band = mask.GetRasterBand(1)
    for band in bands:
        acc = Moments()
        with ExitStack() as stack:
            if spec:
                budget = min(spill_bytes, shutil.disk_usage(scratch).free)
                file = stack.enter_context(tempfile.NamedTemporaryFile(prefix='quantile-', dir=scratch))
                spill = QuantileSpill(file, budget)
                breaks = np.asarray(spec['breaks'])
                histogram = np.zeros(len(breaks) + 1, dtype='int64')
            for y in range(0, height, rows):
                for x in range(0, width, stride):
                    window_size = min(stride, width - x), min(rows, height - y)
                    data, valid = values(band, x, y, *window_size)
                    if mask_band is not None:
                        cells, included = values(mask_band, x, y, *window_size)
                        valid &= included & (cells != 0)
                    selected = data[valid]
                    if spec:
                        spill.add(selected)
                        bins = np.searchsorted(breaks, selected, side='right')
                        histogram += np.bincount(bins, minlength=histogram.size)
                    acc.add(selected)
            result = {'band': band.GetBand(), 'totalCount': width * height, 'validCount': acc.count,
                      'invalidCount': width * height - acc.count, **acc.fields(acc.count)}
            if spec:
                result['distribution'] = distribution_fields(spill, spec, area, histogram, result['mean'])
        yield result


def grid(ds):
    geo = ds.GetGeoTransform(can_return_null=True)
    xsr = ds.GetSpatialRef()
    require(geo is not None and all(math.isfinite(v) for v in geo)
            and geo[1] > 0 and geo[5] < 0 and geo[2] == 0 and geo[4] == 0,
            'GRID_MISMATCH', 'Use a north-up GeoTIFF with a finite affine grid')
    require(xsr is not None and xsr.IsProjected() and not xsr.IsCompound() and xsr.GetAxesCount() == 2
            and xsr.GetLinearUnits() == 1.0, 'CRS_MISMATCH', 'Use a projected 2D metre CRS')
    east, south = geo[0] + geo[1] * ds.RasterXSize, geo[3] + geo[5] * ds.RasterYSize
    area = geo[1] * -geo[5]
    require(all(math.isfinite(v) for v in (east, south, area)) and area > 0
            and geo[1] > max(math.ulp(geo[0]), math.ulp(east))
            and -geo[5] > max(math.ulp(geo[3]), math.ulp(south)),
            'GRID_MISMATCH', 'Pixel edges are not representable in this affine grid')
    return geo, xsr, area


def polygon(x0, x1, y0, y1):
    from osgeo import ogr

    ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)):
        ring.AddPoint_2D(x, y)
    geom = ogr.Geometry(ogr.wkbPolygon)
    geom.AddGeometry(ring)
    return geom


def window(ds, geo, envelope):
    def index(coordinate, origin, scale, length, upper):
        position = (coordinate - origin) / scale
        if position <= 0:
            return 0
        if position >= length:
            return length
        return math.ceil(position) if upper else math.floor(position)

    lo, hi, bottom, top = envelope
    return (index(lo, geo[0], geo[1], ds.RasterXSize, False),
            index(hi, geo[0], geo[1], ds.RasterXSize, True),
            index(top, geo[3], geo[5], ds.RasterYSize, False),
            index(bottom, geo[3], geo[5], ds.RasterYSize, True))


def check_geometry(geom):
    from osgeo import ogr

    require(geom is not None and geom.GetGeometryType() in (ogr.wkbPolygon, ogr.wkbMultiPolygon)
            and not geom.IsEmpty(), 'ZONE_GEOMETRY', 'Each zone must be a nonempty 2D polygon or multipolygon')
    parts = [geom] if geom.GetGeometryType() == ogr.wkbPolygon else [geom.GetGeometryRef(i) for i in range(geom.GetGeometryCount())]
    for part in parts:
        for i in range(part.GetGeometryCount()):
            ring = part.GetGeometryRef(i)
            for x, y in ring.GetPoints():
                require(math.isfinite(x) and math.isfinite(y), 'ZONE_GEOMETRY', 'Zone coordinates must be finite')
    require(geom.IsValid(), 'ZONE_GEOMETRY', 'Repair invalid zone geometry before analysis')


def zone_rows(ds, bands, zones, args, limits, geo, xsr, area):
    from osgeo import ogr, osr
    import numpy as np

    layer = zones.GetLayerByName(args['zoneLayer'])
    require(layer is not None and layer.GetName() == args['zoneLayer'], 'ZONE_LAYER', 'Named zone layer does not exist')
    zsr = layer.GetSpatialRef()
    require(zsr is not None, 'CRS_MISMATCH', 'Zones must declare the raster CRS')
    xsr.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    zsr = zsr.Clone()
    zsr.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(xsr.IsSame(zsr), 'CRS_MISMATCH', 'Reproject the zones explicitly to the raster CRS')
    definition = layer.GetLayerDefn()
    field = definition.GetFieldIndex(args['zoneIdField'])
    require(field >= 0 and definition.GetFieldDefn(field).GetName() == args['zoneIdField']
            and definition.GetFieldDefn(field).GetType() in (ogr.OFTString, ogr.OFTInteger, ogr.OFTInteger64),
            'ZONE_ID', 'Use a named text or integer zone ID field')
    comparisons = 0
    seen = set()
    for feature in layer:
        require(len(seen) < limits['maxZones'], 'RESOURCE_LIMIT', 'Feature count exceeds maxZones')
        zone_id = feature.GetFieldAsString(field) if feature.IsFieldSetAndNotNull(field) else ''
        require(zone_id.strip() and len(zone_id.encode('utf-8')) <= 512 and zone_id not in seen,
                'ZONE_ID', 'Zone IDs must be unique, nonblank and at most 512 UTF-8 bytes')
        seen.add(zone_id)
        geom = feature.GetGeometryRef()
        check_geometry(geom)
        x0, x1, y0, y1 = window(ds, geo, geom.GetEnvelope())
        comparisons += (x1 - x0) * (y1 - y0) * len(bands)
        require(comparisons <= limits['maxComparisons'], 'RESOURCE_LIMIT', 'Candidate pixel-band comparisons exceed maxComparisons')
        moments = [Moments() for _ in bands]
        weights = [Total() for _ in bands]
        if x1 > x0 and y1 > y0:
            for y in range(y0, y1):
                top, bottom = geo[3] + y * geo[5], geo[3] + (y + 1) * geo[5]
                for x in range(x0, x1, WINDOW_CELLS):
                    width = min(WINDOW_CELLS, x1 - x)
                    coverage = np.zeros(width, dtype='float64')
                    for offset in range(width):
                        col = x + offset
                        left, right = geo[0] + col * geo[1], geo[0] + (col + 1) * geo[1]
                        pixel = polygon(left, right, bottom, top)
                        part = geom.Intersection(pixel)
                        require(part is not None, 'ZONE_GEOMETRY', 'GEOS could not intersect a pixel and zone')
                        # Intersections can include line/point contacts, which contribute zero area.
                        fraction = part.GetArea() / pixel.GetArea() if part.GetDimension() == 2 else 0.0
                        require(math.isfinite(fraction) and 0 <= fraction <= 1, 'NUMERIC_RANGE', 'Coverage is outside [0, 1]')
                        coverage[offset] = fraction
                    for i, band in enumerate(bands):
                        data, valid = values(band, x, y, width, 1)
                        include = valid[0] & (coverage > 0)
                        w = coverage[include]
                        weights[i].add(math.fsum(w))
                        moments[i].add(data[0, include], w)
        for band, acc, weight in zip(bands, moments, weights):
            weight = weight.result()
            valid_area = weight * area
            require(math.isfinite(valid_area), 'NUMERIC_RANGE', 'Valid area exceeds finite Float64 range')
            yield {'zoneId': zone_id, 'band': band.GetBand(), 'count': acc.count, 'weightedCount': weight,
                   'validArea': valid_area, **acc.fields(weight)}


def encode(value):
    return json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(',', ':')).encode('ascii')


def virtual_bytes():
    """Return the current virtual address footprint after native imports."""
    try:
        with open('/proc/self/status', encoding='ascii') as stream:
            for line in stream:
                if line.startswith('VmSize:'):
                    return int(line.split()[1]) * 1024
    except (OSError, ValueError):
        pass
    return 0


def execute(job):
    from osgeo import gdal, osr

    tool, args, limits = job['tool'], job['args'], job['limits']
    raster_path, extra_path, output = request_paths(tool, args)
    scratch = job.get('diskScratchRoot') or os.environ.get('TMPDIR') or Path.cwd()
    with tempfile.TemporaryDirectory(prefix='statistics-', dir=scratch) as directory_name, ExitStack() as stack:
        temp = Path(directory_name)
        root = workspace(job['root'], job['trustedRoots'], stack)
        directory, leaf = parent(root, output, stack)
        require(not exists(directory, leaf), 'OUTPUT_EXISTS', 'Choose a new output file name')
        raster = Snapshot(root, raster_path, temp / 'raster.tif', limits['maxFileBytes'])
        ds = stack.enter_context(open_local(raster.destination, 'GTiff', gdal.OF_RASTER))
        bands = bands_of(ds, args['bands'], limits)
        backend = {'name': 'GDAL/OGR GEOS' if tool == ZONAL else 'GDAL', 'gdalVersion': gdal.VersionInfo('RELEASE_NAME'),
                   'geosVersion': None, 'projVersion': '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))}
        report = {'success': True, 'tool': tool, **job['context'], 'plugin': 'gis-raster-statistics',
                  'pluginVersion': '1.0.0', 'scienceStatus': 'EXPLORATORY_ONLY', 'backend': backend,
                  'source': raster.receipt}
        extra = None
        if extra_path:
            extra = Snapshot(root, extra_path, temp / ('input' + Path(extra_path).suffix), limits['maxFileBytes'])
        details = {}
        if tool == SAMPLE:
            summary, details = sample_points(ds, bands, extra, args, limits)
            report.update(schema='raster-samples/1', table=extra.receipt, summary=summary)
        elif tool == BAND:
            mask = None
            if extra:
                mask = stack.enter_context(open_local(extra.destination, 'GTiff', gdal.OF_RASTER))
                bands_of(mask, [1], limits)
                report['mask'] = extra.receipt
            snapshots = raster.receipt['sizeBytes'] + (extra.receipt['sizeBytes'] if extra else 0)
            spill_bytes = max(0, limits['stagingBytes'] - snapshots)
            report.update(zones=None, results=list(band_rows(ds, bands, args.get('distribution'), mask, temp, spill_bytes)))
        else:
            from osgeo import ogr

            require(ogr.GetGEOSVersionMajor() > 0, 'BACKEND_UNAVAILABLE', 'GDAL must have GEOS support')
            backend['geosVersion'] = '.'.join(map(str, (ogr.GetGEOSVersionMajor(), ogr.GetGEOSVersionMinor(), ogr.GetGEOSVersionMicro())))
            geo, xsr, area = grid(ds)
            dataset = stack.enter_context(open_local(extra.destination, 'GPKG', gdal.OF_VECTOR))
            results, size = [], 0
            for row in zone_rows(ds, bands, dataset, args, limits, geo, xsr, area):
                size += len(encode(row)) + 1
                require(size <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'Result exceeds maxOutputBytes')
                results.append(row)
            band_order = {band: i for i, band in enumerate(args['bands'])}
            results.sort(key=lambda row: (row['zoneId'], band_order[row['band']]))
            report.update(zones=extra.receipt, results=results)
        artifact = encode({**report, 'parameters': args, **details}) + b'\n'
        sha = hashlib.sha256(artifact).hexdigest()
        receipt = encode({**report, 'output': {'path': output, 'sha256': sha, 'sizeBytes': len(artifact)}})
        require(max(len(artifact), len(receipt) + 1) <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'Receipt or artifact exceeds maxOutputBytes')
        raster.verify(root)
        if extra:
            extra.verify(root)

        def verify_destination(expected=None):
            with ExitStack() as check:
                actual_root = workspace(job['root'], job['trustedRoots'], check)
                actual, name = parent(actual_root, output, check)
                require(os.path.samestat(os.fstat(directory), os.fstat(actual)), 'OUTPUT_CHANGED', 'Output directory moved during analysis')
                if expected is not None:
                    require(identity(os.stat(name, dir_fd=actual, follow_symlinks=False)) == expected,
                            'OUTPUT_CHANGED', 'Published path no longer refers to the verified artifact')

        verify_destination()
        published = publish(directory, leaf, artifact, sha)
        verify_destination(published)
        return receipt


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file')
        with open(sys.argv[2], 'rb') as stream:
            raw = stream.read(65537)
            require(len(raw) <= 65536, 'INPUT', 'Statistics request exceeds the job byte limit')
            job = json.loads(raw)
        limits = job['limits']
        locale.setlocale(locale.LC_ALL, 'C')
        limits.setdefault('stagingBytes', min(limits['memoryBytes'] * 2, 8 << 30))
        file_limit = max(limits['maxFileBytes'], limits['maxOutputBytes'], limits['stagingBytes'])
        _, file_hard = resource.getrlimit(resource.RLIMIT_FSIZE)
        if file_hard != resource.RLIM_INFINITY:
            file_limit = min(file_limit, file_hard)
        resource.setrlimit(resource.RLIMIT_FSIZE, (file_limit,) * 2)
        limits['stagingBytes'] = min(limits['stagingBytes'], file_limit)
        try:
            deny_network()
            from osgeo import gdal, osr
            import numpy
            if job['tool'] == ZONAL:
                from osgeo import ogr
                ogr.UseExceptions()
        except (ImportError, OSError, RuntimeError) as error:
            raise Refusal('BACKEND_UNAVAILABLE', 'Configure system Python with GDAL, NumPy and libseccomp') from error
        gdal.UseExceptions()
        osr.UseExceptions()
        for key, value in {'GDAL_DRIVER_PATH': 'disable', 'GDAL_PYTHON_DRIVER_PATH': 'disable',
                           'GDAL_PAM_ENABLED': 'NO', 'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR',
                           'GEOREF_SOURCES': 'INTERNAL', 'GTIFF_SRS_SOURCE': 'GEOKEYS',
                           'PROJ_NETWORK': 'OFF', 'OGR_SQLITE_LOAD_EXTENSIONS': '',
                           'OGR_SQLITE_USE_OGR_VFS': 'NO', 'GDAL_NUM_THREADS': '1'}.items():
            gdal.SetConfigOption(key, value)
        gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
        # The inherited ceiling includes the GDAL and NumPy mappings.
        ceiling = virtual_bytes() + limits['memoryBytes']
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        if as_hard != resource.RLIM_INFINITY:
            ceiling = min(ceiling, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (ceiling, ceiling))
        if 'gis_phase_timing' in sys._xoptions:
            from time import monotonic_ns
            print(f'dsh-gis-phase ready {monotonic_ns()}', file=sys.stderr, flush=True)
        result = execute(job)
    except Refusal as error:
        result = encode({'success': False, 'code': error.code, 'message': str(error)})
    except (OverflowError, FloatingPointError):
        result = encode({'success': False, 'code': 'NUMERIC_RANGE', 'message': 'Statistic exceeds finite Float64 range'})
    except MemoryError:
        result = encode({'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Worker memory limit exceeded'})
    except FileNotFoundError:
        result = encode({'success': False, 'code': 'NOT_FOUND', 'message': 'An input or output parent does not exist'})
    except PermissionError:
        result = encode({'success': False, 'code': 'PERMISSION', 'message': 'Access or atomic publication was denied'})
    except OSError as error:
        if error.errno in (errno.ENOSPC, errno.EDQUOT, errno.EFBIG):
            result = encode({'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Statistics exceeded available scratch or file space'})
        else:
            result = encode({'success': False, 'code': 'STATISTICS_FAILED', 'message': 'File operation failed; inspect destination before retrying'})
    except (RuntimeError, ValueError):
        result = encode({'success': False, 'code': 'STATISTICS_FAILED', 'message': 'GDAL or file operation failed; inspect destination before retrying'})
    sys.stdout.buffer.write(result + b'\n')


if __name__ == '__main__':
    main()
