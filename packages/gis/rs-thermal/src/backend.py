"""Decode Landsat surface temperature with aligned quality and uncertainty."""
from contextlib import ExitStack
from hashlib import sha256
import json
from datetime import date
import os
import re
import math
from pathlib import Path
import resource
import sys

sys.path.insert(0, str(Path(__file__).parent))
from profile_worker import ProfileRefusal, select_profile


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def backend():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, value in (
        (resource.RLIMIT_AS, as_limit),
        (resource.RLIMIT_CPU, LIMITS['cpuSeconds']),
        (resource.RLIMIT_FSIZE, LIMITS['maxRasterOutputBytes']),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (value, value))
    require('.'.join(map(str, sys.version_info[:2])) == PROFILE['python'], 'BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    from osgeo import gdal, osr
    import numpy as np
    gdal.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    require(gdal.VersionInfo('RELEASE_NAME') == PROFILE['gdal'] and proj == PROFILE['proj']
            and np.__version__ == PROFILE['numpy']
            and sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest() == PROFILE['projDatabaseSha256']
            and gdal.GetDriverByName('GTiff') is not None, 'BACKEND_UNAVAILABLE')
    return gdal, osr, np


def open_grid(gdal, osr, path, stack):
    with path.open('rb') as stream:
        require(stream.read(4) in (b'II*\x00', b'MM\x00*'), 'INVALID_RASTER')
    try:
        raster = stack.enter_context(gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY,
                                                  allowed_drivers=['GTiff']))
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    require(raster.GetFileList() == [str(path)] and not raster.GetSubDatasets(), 'INVALID_RASTER')
    width, height = raster.RasterXSize, raster.RasterYSize
    require(0 < width <= LIMITS['maxSourceDimension'] and 0 < height <= LIMITS['maxSourceDimension']
            and width * height <= LIMITS['maxSourcePixels'], 'BUDGET_EXCEEDED')
    transform = raster.GetGeoTransform(can_return_null=True)
    crs = raster.GetSpatialRef()
    require(transform is not None and all(map(math.isfinite, transform))
            and abs(transform[0]) <= 1e9 and abs(transform[3]) <= 1e9
            and transform[1] == 30 and transform[5] == -30 and transform[2] == transform[4] == 0
            and raster.GetMetadataItem('AREA_OR_POINT') == 'Point' and raster.GetGCPCount() == 0
            and not raster.GetMetadata('RPC') and not raster.GetMetadata('GEOLOCATION')
            and crs is not None and crs.IsProjected() and not crs.IsCompound()
            and crs.GetAxesCount() == 2 and crs.GetLinearUnits() == 1, 'UNSUPPORTED_GRID')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wkt = crs.ExportToWkt(['FORMAT=WKT2_2019'])
    require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
    return raster, crs, (width, height), transform, wkt


CELSIUS_OFFSET = 273.15
PRODUCT = re.compile(r'LC08_L2SP_\d{6}_(\d{8})_\d{8}_02_(T1|T2)\Z')
NUMBER = re.compile(r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z')
CORNERS = ('UL', 'UR', 'LL', 'LR')
LAYERS = {
    'temperature': ('FILE_NAME_BAND_ST_B10', 'DATA_TYPE_BAND_ST_B10', 'ST_B10', 'UINT16'),
    'uncertainty': ('FILE_NAME_QUALITY_L2_SURFACE_TEMPERATURE', 'DATA_TYPE_QUALITY_L2_SURFACE_TEMPERATURE', 'ST_QA', 'INT16'),
    'quality': ('FILE_NAME_QUALITY_L1_PIXEL', 'DATA_TYPE_QUALITY_L1_PIXEL', 'QA_PIXEL', 'UINT16'),
}


def unique_fields(pairs):
    fields = {}
    for key, value in pairs:
        require(key not in fields, 'INVALID_METADATA')
        fields[key] = value
    return fields


def numeric(group, key):
    value = group[key]
    require((isinstance(value, str) and NUMBER.fullmatch(value)) or type(value) in (int, float), 'INVALID_METADATA')
    number = float(value)
    require(math.isfinite(number), 'INVALID_METADATA')
    return number


def read_metadata(request, settings):
    try:
        doc = json.loads(Path('/input/metadata.json').read_text(encoding='utf-8'), object_pairs_hook=unique_fields)
        require(isinstance(doc, dict) and set(doc) == {'LANDSAT_METADATA_FILE'}, 'INVALID_METADATA')
        source = doc['LANDSAT_METADATA_FILE']
        contents, image = source['PRODUCT_CONTENTS'], source['IMAGE_ATTRIBUTES']
        processing = source['LEVEL2_PROCESSING_RECORD']
        product = contents['LANDSAT_PRODUCT_ID']
        identity = PRODUCT.fullmatch(product)
        require(identity and contents['PROCESSING_LEVEL'] == processing['PROCESSING_LEVEL'] == 'L2SP'
                and product == processing['LANDSAT_PRODUCT_ID'] and identity[2] == contents['COLLECTION_CATEGORY']
                and contents['COLLECTION_NUMBER'] == '02' and contents['OUTPUT_FORMAT'] == 'GEOTIFF'
                and image['SPACECRAFT_ID'] == 'LANDSAT_8' and image['SENSOR_ID'] == 'OLI_TIRS',
                'UNSUPPORTED_PRODUCT')
        day, utc = image['DATE_ACQUIRED'], image['SCENE_CENTER_TIME']
        require(date.fromisoformat(day).isoformat() == day and day.replace('-', '') == identity[1]
                and re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z', utc), 'INVALID_METADATA')
        algorithm = processing['ALGORITHM_SOURCE_SURFACE_TEMPERATURE']
        require(isinstance(algorithm, str) and re.fullmatch(r'st_\d+\.\d+\.\d+', algorithm), 'INVALID_METADATA')
        for role, (filename, dtype, suffix, encoded_type) in LAYERS.items():
            require(contents[filename] == request['files'][role] == f'{product}_{suffix}.TIF'
                    and contents[dtype] == encoded_type, 'BAND_MISMATCH')
        require(request['files']['metadata'] == f'{product}_MTL.json', 'BAND_MISMATCH')
        fields = source['LEVEL2_SURFACE_TEMPERATURE_PARAMETERS']
        if settings['quantity'] != 'surface-temperature':
            require(fields.get('PROFILE_INPUT_QUANTITY') == 'SPECTRAL_RADIANCE_W_M2_SR_UM'
                    and numeric(fields, 'K1_CONSTANT_BAND_10') == settings['k1']
                    and numeric(fields, 'K2_CONSTANT_BAND_10') == settings['k2'], 'INVALID_CALIBRATION')
        require(settings['quantity'] != 'surface-temperature' or 'PROFILE_INPUT_QUANTITY' not in fields, 'INVALID_CALIBRATION')
        require(numeric(fields, 'TEMPERATURE_MULT_BAND_ST_B10') == settings['temperatureScale']
                and numeric(fields, 'TEMPERATURE_ADD_BAND_ST_B10') == settings['kelvinOffset']
                and numeric(fields, 'QUANTIZE_CAL_MINIMUM_BAND_ST_B10') == 1
                and numeric(fields, 'QUANTIZE_CAL_MAXIMUM_BAND_ST_B10') == 65535, 'INVALID_CALIBRATION')
        grid = source['PROJECTION_ATTRIBUTES']
        zone = numeric(grid, 'UTM_ZONE')
        require(grid['MAP_PROJECTION'] == 'UTM' and grid['DATUM'] == grid['ELLIPSOID'] == 'WGS84'
                and zone.is_integer() and 1 <= zone <= 60 and grid['ORIENTATION'] == 'NORTH_UP'
                and all(0 < numeric(grid, f'CORNER_{corner}_LAT_PRODUCT') <= 84 for corner in CORNERS)
                and numeric(grid, 'GRID_CELL_SIZE_THERMAL') == numeric(grid, 'GRID_CELL_SIZE_REFLECTIVE') == 30,
                'UNSUPPORTED_GRID')
        width, height = numeric(grid, 'THERMAL_SAMPLES'), numeric(grid, 'THERMAL_LINES')
        require(width == numeric(grid, 'REFLECTIVE_SAMPLES') and height == numeric(grid, 'REFLECTIVE_LINES'),
                'GRID_MISMATCH')
        require(width.is_integer() and height.is_integer() and 2 <= width <= LIMITS['maxSourceDimension']
                and 2 <= height <= LIMITS['maxSourceDimension'] and width*height <= LIMITS['maxSourcePixels'],
                'BUDGET_EXCEEDED')
        corners = [(numeric(grid, f'CORNER_{c}_PROJECTION_X_PRODUCT'),
                    numeric(grid, f'CORNER_{c}_PROJECTION_Y_PRODUCT')) for c in CORNERS]
        x, y = corners[0]
        far_x, far_y = x + (width-1)*30, y - (height-1)*30
        expected = [(x,y), (far_x,y), (x,far_y), (far_x,far_y)]
        require(all(abs(a-b) <= .002 for actual, wanted in zip(corners, expected, strict=True)
                    for a,b in zip(actual, wanted, strict=True)), 'GRID_MISMATCH')
        return dict(product=product, acquired=day+'T'+utc, producerAlgorithm=algorithm, epsg=32600+int(zone),
                    size=(int(width),int(height)), transform=(x-15,30,0,y+15,0,-30))
    except (KeyError, ValueError, TypeError, UnicodeError) as exc:
        raise Refusal('INVALID_METADATA') from exc


def read_layers(gdal, osr, metadata, window, stack, settings):
    source_crs = osr.SpatialReference()
    source_crs.ImportFromEPSG(metadata['epsg'])
    source_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    codecs = {
        'temperature': (gdal.GDT_UInt16, 0, (None,1,settings['temperatureScale']), (None,0,settings['kelvinOffset'])),
        'uncertainty': (gdal.GDT_Int16, -9999, (None,1,settings['uncertaintyScale']), (None,0)),
        'quality': (gdal.GDT_UInt16, 1, (None,1), (None,0)),
    }
    arrays = {}
    for role, (dtype, nodata, scales, offsets) in codecs.items():
        raster, crs, size, transform, _ = open_grid(gdal, osr, Path('/input')/(role+'.tif'), stack)
        require(size == metadata['size'] and crs.IsSame(source_crs)
                and all(abs(a-b) <= .002 for a,b in zip(transform, metadata['transform'], strict=True)),
                'GRID_MISMATCH')
        if role == 'temperature':
            actual_transform = transform
        else:
            require(actual_transform == transform, 'GRID_MISMATCH')
        require(raster.RasterCount == 1, 'BAND_INVALID')
        band = raster.GetRasterBand(1)
        values = (None, nodata) if role == 'quality' else (nodata,)
        require(band.DataType == dtype and band.GetNoDataValue() in values
                and band.GetUnitType() in ('', '1', 'K') and (role != 'quality' or band.GetUnitType() != 'K')
                and band.GetScale() in scales and band.GetOffset() in offsets
                and band.GetMaskFlags() in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA), 'BAND_INVALID')
        try:
            arrays[role] = band.ReadAsArray(*window)
        except RuntimeError as exc:
            raise Refusal('INVALID_RASTER') from exc
    return arrays, source_crs, actual_transform


def planck_temperature(log1p, radiance, settings):
    return settings['k2'] / log1p(settings['k1'] / radiance)


def emissivity_denominator(brightness, settings):
    return 1 + settings['wavelengthUm'] * brightness / 14387.76877 * math.log(settings['emissivity'])


def decode(np, arrays, centi_kelvin, unit, settings):
    dn, uncertainty, quality = (arrays[key] for key in ('temperature', 'uncertainty', 'quality'))
    remaining = np.ones(dn.shape, bool)
    counts = {}
    for name, rejected in (
        ('pixelFill', (quality & 1) != 0),
        ('pixelFlagged', (quality & 62) != 0),
        ('pixelNotClear', (quality & 64) == 0),
        ('temperatureMissing', dn == 0),
        ('uncertaintyUnavailable', uncertainty < 0),
        ('uncertaintyAboveLimit', uncertainty.astype(np.float64) * settings['uncertaintyScale'] > centi_kelvin / 100 + 1e-12),
    ):
        counts[name] = int(np.count_nonzero(remaining & rejected))
        remaining &= ~rejected
    counts['valid'] = int(np.count_nonzero(remaining))
    require(counts['valid'] > 0, 'NO_VALID_PIXELS')
    temperatures, uncertainties = [np.full(dn.shape, np.nan, np.float32) for _ in range(2)]
    physical = dn[remaining].astype(np.float64) * settings['temperatureScale'] + settings['kelvinOffset']
    if settings['quantity'] != 'surface-temperature':
        require((physical > 0).all(), 'INVALID_CALIBRATION')
        physical = planck_temperature(np.log1p, physical, settings)
        if settings['quantity'] == 'emissivity-corrected':
            denominator = emissivity_denominator(physical, settings)
            require((denominator > 0).all(), 'INVALID_CALIBRATION')
            physical = physical / denominator
    if unit == 'C':
        physical -= CELSIUS_OFFSET
    temperatures[remaining] = physical
    uncertainties[remaining] = uncertainty[remaining].astype(np.float64) * settings['uncertaintyScale']
    return counts, temperatures, uncertainties


def write_raster(gdal, osr, np, filename, data, crs, transform, unit, description):
    path = Path('/output')/filename
    height, width = data.shape
    with gdal.GetDriverByName('GTiff').Create(str(path), width, height, 1, gdal.GDT_Float32,
                                             options=['COMPRESS=DEFLATE', 'PREDICTOR=3']) as output:
        output.SetSpatialRef(crs)
        output.SetGeoTransform(transform)
        output.SetMetadataItem('AREA_OR_POINT', 'Point')
        band = output.GetRasterBand(1)
        band.SetDescription(description)
        band.SetUnitType(unit)
        band.SetNoDataValue(float('nan'))
        band.WriteArray(data)
        del band
    with ExitStack() as stack:
        output, output_crs, size, actual_transform, _ = open_grid(gdal, osr, path, stack)
        require(size == (width,height) and output_crs.IsSame(crs) and actual_transform == transform
                and output.RasterCount == 1, 'OUTPUT_QC_FAILED')
        band = output.GetRasterBand(1)
        require(band.DataType == gdal.GDT_Float32 and band.GetDescription() == description
                and band.GetUnitType() == unit and math.isnan(band.GetNoDataValue())
                and np.array_equal(band.ReadAsArray(), data, equal_nan=True), 'OUTPUT_QC_FAILED')
    return [float(np.nanmin(data)), float(np.nanmax(data))]


def compute(gdal, osr, np, request, settings):
    metadata = read_metadata(request, settings)
    x,y,width,height = (request['window'][key] for key in ('column', 'row', 'width', 'height'))
    require(x+width <= metadata['size'][0] and y+height <= metadata['size'][1], 'WINDOW_OUTSIDE')
    with ExitStack() as stack:
        arrays, crs, source_transform = read_layers(gdal, osr, metadata, (x,y,width,height), stack, settings)
    unit = request['unit']
    transform = (source_transform[0]+30*x,30,0,source_transform[3]-30*y,0,-30)
    counts, temperature, uncertainty = decode(np, arrays, request['maxUncertaintyCentiK'], unit, settings)
    temperature_range = write_raster(gdal, osr, np, 'temperature.tif', temperature, crs, transform,
                                     'degC' if unit == 'C' else 'K',
                                     'Landsat surface temperature' if settings['quantity'] == 'surface-temperature'
                                     else settings['quantity'])
    uncertainty_range = write_raster(gdal, osr, np, 'uncertainty.tif', uncertainty, crs, transform,
                                     'K', 'Landsat surface temperature uncertainty')
    return dict(status='ok', product=metadata['product'], acquired=metadata['acquired'],
                producerAlgorithm=metadata['producerAlgorithm'], epsg=metadata['epsg'], sourceDimensions=metadata['size'],
                dimensions=[width,height], geotransform=transform, pixelRegistration='Point', counts=counts,
                temperatureRange=temperature_range, uncertaintyRange=uncertainty_range)


def main():
    probe = sys.argv[1:] == ['--probe']
    try:
        gdal, osr, np = backend()
        if probe:
            result = dict(status='ready', build=f"GDAL {PROFILE['gdal']} / PROJ {PROFILE['proj']} / NumPy {PROFILE['numpy']}")
        else:
            result = compute(gdal, osr, np, json.loads(Path('/input/request.json').read_text()), select_profile())
    except (Refusal, ProfileRefusal) as exc:
        result = dict(status='error', code=str(exc))
    except Exception:
        result = dict(status='error', code='BACKEND_UNAVAILABLE' if probe else 'BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()
