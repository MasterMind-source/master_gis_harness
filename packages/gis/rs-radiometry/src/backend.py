"""Decode one declared Landsat reflectance window into Float32 GeoTIFF."""
from hashlib import sha256
import json
from datetime import date
import math
import os
import re
from pathlib import Path
import resource
import sys

sys.path.insert(0, str(Path(__file__).parent))
from profile_worker import ProfileRefusal, select_profile


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']
OUTPUT = Path('/output/reflectance.tif')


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
    require(sys.version_info[:2] == (3, 14), 'BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    from osgeo import gdal, osr
    import numpy as np
    gdal.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    version = gdal.VersionInfo('RELEASE_NAME')
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    db = Path('/usr/share/proj/proj.db')
    require(version == PROFILE['gdal'] and proj == PROFILE['proj'] and np.__version__ == PROFILE['numpy']
            and sha256(db.read_bytes()).hexdigest() == PROFILE['projDatabaseSha256'], 'BACKEND_UNAVAILABLE')
    require(gdal.GetDriverByName('GTiff') is not None,
            'BACKEND_UNAVAILABLE')
    return gdal, osr, np


RASTER = Path('/input/encoded.tif')
CENTER_KEYS = ('UL', 'UR', 'LL', 'LR')
PRODUCT = re.compile(r'LC08_(L2SP|L2SR|L1TP|L1GT|L1GS)_\d{6}_\d{8}_\d{8}_02_(T1|T2)\Z')
DECIMAL = re.compile(r'[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z')


def unique_fields(pairs):
    fields = {}
    for name, value in pairs:
        require(name not in fields, 'INVALID_METADATA')
        fields[name] = value
    return fields


def numeric(fields, key):
    value = fields[key]
    if isinstance(value, str):
        require(DECIMAL.fullmatch(value), 'INVALID_METADATA')
    else:
        require(type(value) in (int, float), 'INVALID_METADATA')
    number = float(value)
    require(math.isfinite(number), 'INVALID_METADATA')
    return number


def solar_factor(settings, sun_elevation):
    require(0 < sun_elevation <= 90, 'INVALID_CALIBRATION')
    distance = settings['earthSunDistanceAu']
    return math.pi * distance ** 2 / (settings['irradiance'] * math.sin(math.radians(sun_elevation)))


def read_metadata(request, settings):
    try:
        doc = json.loads(Path('/input/source.json').read_text(encoding='utf-8'), object_pairs_hook=unique_fields)
        require(isinstance(doc, dict) and set(doc) == {'LANDSAT_METADATA_FILE'}, 'INVALID_METADATA')
        source = doc['LANDSAT_METADATA_FILE']
        contents = source['PRODUCT_CONTENTS']
        image = source['IMAGE_ATTRIBUTES']
        radiance = settings['calibration'] == 'radiance'
        processing = source['LEVEL1_PROCESSING_RECORD' if radiance else 'LEVEL2_PROCESSING_RECORD']
        product = contents['LANDSAT_PRODUCT_ID']
        identity = PRODUCT.fullmatch(product)
        require(identity and identity[1] == contents['PROCESSING_LEVEL'] == processing['PROCESSING_LEVEL']
                and product == processing['LANDSAT_PRODUCT_ID'] and identity[2] == contents['COLLECTION_CATEGORY']
                and contents['COLLECTION_NUMBER'] == '02' and contents['OUTPUT_FORMAT'] == 'GEOTIFF'
                and image['SPACECRAFT_ID'] == 'LANDSAT_8' and image['SENSOR_ID'] == 'OLI_TIRS',
                'UNSUPPORTED_PRODUCT')
        acquisition_date = image['DATE_ACQUIRED']
        time = image['SCENE_CENTER_TIME']
        require(date.fromisoformat(acquisition_date).isoformat() == acquisition_date
                and acquisition_date.replace('-', '') == product.split('_')[3]
                and re.fullmatch(r'(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z',time),
                'INVALID_METADATA')
        acquired = acquisition_date+'T'+time
        require(identity[1].startswith('L1' if radiance else 'L2'), 'UNSUPPORTED_PRODUCT')
        band = request['band']
        suffix = 'B' if radiance else 'SR_B'
        require(band in settings['bands'] and contents[f'FILE_NAME_BAND_{band}'] == request['asset_name']
                and request['asset_name'] == f'{product}_{suffix}{band}.TIF'
                and contents[f'DATA_TYPE_BAND_{band}'] == 'UINT16', 'BAND_MISMATCH')
        if radiance:
            coefficients = source['LEVEL1_RADIOMETRIC_RESCALING']
            encoded = source['LEVEL1_MIN_MAX_PIXEL_VALUE']
            prefix = 'RADIANCE'
            reflectance_factor = solar_factor(settings, numeric(image, 'SUN_ELEVATION'))
        else:
            coefficients = encoded = source['LEVEL2_SURFACE_REFLECTANCE_PARAMETERS']
            prefix = 'REFLECTANCE'
            reflectance_factor = 1
        require(numeric(coefficients, f'{prefix}_MULT_BAND_{band}') == settings['gain']
                and numeric(coefficients, f'{prefix}_ADD_BAND_{band}') == settings['offset']
                and numeric(encoded, f'QUANTIZE_CAL_MIN_BAND_{band}') == 1
                and numeric(encoded, f'QUANTIZE_CAL_MAX_BAND_{band}') == 65535,
                'INVALID_CALIBRATION')
        fields = source['PROJECTION_ATTRIBUTES']
        require(fields['MAP_PROJECTION'] == 'UTM' and fields['DATUM'] == fields['ELLIPSOID'] == 'WGS84'
                and all(0 < numeric(fields,f'CORNER_{corner}_LAT_PRODUCT') <= 84 for corner in CENTER_KEYS),
                'UNSUPPORTED_GRID')
        zone = numeric(fields, 'UTM_ZONE')
        require(zone.is_integer() and 1 <= zone <= 60 and fields['ORIENTATION'] == 'NORTH_UP'
                and numeric(fields,'GRID_CELL_SIZE_REFLECTIVE') == 30, 'UNSUPPORTED_GRID')
        width = numeric(fields, 'REFLECTIVE_SAMPLES')
        height = numeric(fields, 'REFLECTIVE_LINES')
        require(width.is_integer() and height.is_integer() and 2 <= width <= LIMITS['maxSourceDimension']
                and 2 <= height <= LIMITS['maxSourceDimension'] and width * height <= LIMITS['maxSourcePixels'],
                'BUDGET_EXCEEDED')
        corners = [(numeric(fields,f'CORNER_{corner}_PROJECTION_X_PRODUCT'),
                    numeric(fields,f'CORNER_{corner}_PROJECTION_Y_PRODUCT')) for corner in CENTER_KEYS]
        x,y = corners[0]
        expected = [(x,y),(x+30*(width-1),y),(x,y-30*(height-1)),(x+30*(width-1),y-30*(height-1))]
        require(all(abs(a-b) <= 0.002 for first,second in zip(expected,corners,strict=True)
                    for a,b in zip(first,second,strict=True)), 'GRID_MISMATCH')
        return product, identity[1], 32600+int(zone), int(width), int(height), (x-15,30,0,y+15,0,-30), acquired, reflectance_factor
    except (ValueError,TypeError,KeyError,OverflowError,UnicodeError) as error:
        raise Refusal('INVALID_METADATA') from error


def source_band(gdal, osr, info, settings):
    product, level, epsg, width, height, expected_transform, _, _ = info
    with RASTER.open('rb') as image:
        require(image.read(4) in (b'II*\x00',b'MM\x00*'), 'INVALID_RASTER')
    try:
        src = gdal.OpenEx(str(RASTER), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
    except RuntimeError as error:
        raise Refusal('INVALID_RASTER') from error
    require(src.GetFileList() == [str(RASTER)] and src.RasterCount == 1 and not src.GetSubDatasets()
            and not src.GetMetadata('RPC') and not src.GetMetadata('GEOLOCATION') and src.GetGCPCount() == 0,
            'INVALID_RASTER')
    observed = src.GetGeoTransform(can_return_null=True)
    crs = src.GetSpatialRef()
    reference = osr.SpatialReference()
    reference.ImportFromEPSG(epsg)
    require(crs is not None and crs.IsProjected() and not crs.IsCompound() and crs.GetLinearUnits() == 1
            and crs.GetAxesCount() == 2 and observed is not None and all(math.isfinite(x) for x in observed),
            'GRID_MISMATCH')
    for srs in (crs,reference):
        srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require((src.RasterXSize,src.RasterYSize) == (width,height) and crs.IsSame(reference)
            and observed[1:3] == (30,0) and observed[4:] == (0,-30)
            and all(abs(a-b) <= 0.002 for a,b in zip(observed,expected_transform,strict=True)), 'GRID_MISMATCH')
    band = src.GetRasterBand(1)
    require(band.DataType == gdal.GDT_UInt16 and band.GetColorTable() is None, 'INVALID_RASTER')
    require(band.GetNoDataValue() in (None,0) and band.GetMaskFlags() in (gdal.GMF_NODATA,gdal.GMF_ALL_VALID),
            'UNSUPPORTED_VALIDITY')
    units = ('', 'W/(m2 sr um)') if settings['calibration'] == 'radiance' else ('', '1', 'unitless', 'reflectance')
    require((band.GetScale(),band.GetOffset()) in ((None,None),(settings['gain'],settings['offset']))
            and band.GetUnitType() in units, 'INVALID_CALIBRATION')
    pixel_type = src.GetMetadataItem('AREA_OR_POINT')
    require(pixel_type in ('Area','Point'), 'GRID_MISMATCH')
    return src, band, crs, observed, pixel_type


def write_product(gdal, np, crs, transform, pixel_type, values):
    height,width = values.shape
    driver = gdal.GetDriverByName('GTiff')
    options = ['TILED=YES', 'COMPRESS=DEFLATE', 'PREDICTOR=3', 'BIGTIFF=NO', 'NUM_THREADS=1']
    with driver.Create(str(OUTPUT),width,height,1,gdal.GDT_Float32,options=options) as out:
        out.SetGeoTransform(transform)
        out.SetSpatialRef(crs)
        out.SetMetadataItem('AREA_OR_POINT',pixel_type)
        band = out.GetRasterBand(1)
        band.SetNoDataValue(float('nan'))
        band.SetUnitType('1')
        band.WriteArray(values)
        del band
    with gdal.OpenEx(str(OUTPUT),gdal.OF_RASTER,allowed_drivers=['GTiff']) as check:
        band = check.GetRasterBand(1)
        ref = check.GetSpatialRef()
        ref.SetAxisMappingStrategy(crs.GetAxisMappingStrategy())
        require(check.GetFileList() == [str(OUTPUT)] and check.RasterCount == 1
                and (check.RasterXSize,check.RasterYSize) == (width,height)
                and tuple(check.GetGeoTransform()) == transform and ref.IsSame(crs)
                and check.GetMetadataItem('AREA_OR_POINT') == pixel_type
                and band.DataType == gdal.GDT_Float32 and math.isnan(band.GetNoDataValue())
                and band.GetUnitType() == '1' and band.GetScale() is None and band.GetOffset() is None,
                'OUTPUT_QC_FAILED')
        require(np.array_equal(band.ReadAsArray(),values,equal_nan=True),'OUTPUT_QC_FAILED')
        del band


def scale(gdal, osr, np, settings):
    request = json.loads(Path('/input/request.json').read_text())
    info = read_metadata(request, settings)
    product,level,epsg,scene_width,scene_height,_,acquired,factor = info
    x,y,width,height = (request['window'][key] for key in ('column','row','width','height'))
    require(all(type(value) is int for value in (x,y,width,height)) and x >= 0 and y >= 0
            and 0 < width <= LIMITS['maxDimension'] and 0 < height <= LIMITS['maxDimension']
            and width*height <= LIMITS['maxOutputPixels'], 'BUDGET_EXCEEDED')
    require(x+width <= scene_width and y+height <= scene_height, 'WINDOW_OUTSIDE')
    src,band,crs,source_transform,pixel_type = source_band(gdal,osr,info,settings)
    raw = band.ReadAsArray(x,y,width,height)
    fill = raw == 0
    valid = ~fill
    # Keep source values outside the nominal unit interval and report their counts.
    decoded = (raw.astype(np.float64)*settings['gain']+settings['offset'])*factor
    require(np.isfinite(decoded.astype(np.float32)).all(), 'INVALID_CALIBRATION')
    negative = int(np.count_nonzero(valid & (decoded < 0)))
    above = int(np.count_nonzero(valid & (decoded > 1)))
    values = decoded.astype(np.float32)
    values[fill] = np.nan
    count = int(np.count_nonzero(valid))
    west,north = gdal.ApplyGeoTransform(source_transform,x,y)
    transform = (west,30.0,0.0,north,0.0,-30.0)
    write_product(gdal,np,crs,transform,pixel_type,values)
    del band,src
    return dict(status='ok',product_id=product,level=level,epsg=epsg,band=request['band'],acquired_utc=acquired,source_dimensions=[scene_width,scene_height],
                source_geotransform=source_transform,dimensions=[width,height],geotransform=transform,pixel_registration=pixel_type,
                valid_pixels=count,fill_pixels=int(np.count_nonzero(fill)),negative_pixels=negative,above_one_pixels=above,
                minimum=float(values[valid].min()) if count else None,maximum=float(values[valid].max()) if count else None)


if __name__ == '__main__':
    try:
        modules = backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build=f"GDAL {PROFILE['gdal']} / PROJ {PROFILE['proj']} / NumPy {PROFILE['numpy']}")
        else:
            result = scale(*modules, select_profile())
    except (Refusal, ProfileRefusal) as error:
        result = dict(status='error', code=str(error))
    except ImportError:
        result = dict(status='error', code='BACKEND_UNAVAILABLE')
    except (RuntimeError, MemoryError, OSError, ValueError):
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False))
