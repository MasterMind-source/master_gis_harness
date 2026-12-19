"""Validate the source grid and independently read the received subset."""
import json
from pathlib import Path
import os
import sys

import numpy as np
from osgeo import gdal, osr

SOURCE = '/input/source.tif'
RESULT = '/input/subset.tif'


def require(condition):
    if not condition:
        raise ValueError('raster validation failed')


def open_tiff(path):
    image = gdal.OpenEx(path, gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    require(image is not None and image.RasterCount == 1 and image.GetFileList() == [path])
    return image


def reference(image):
    spatial = image.GetSpatialRef()
    expected = osr.SpatialReference()
    expected.ImportFromEPSG(4326)
    expected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(spatial is not None)
    spatial.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(spatial.IsSame(expected) and image.GetMetadataItem('AREA_OR_POINT') in (None,'Area'))


def verify_band(image):
    band = image.GetRasterBand(1)
    require(band.DataType == gdal.GDT_Float32 and band.GetNoDataValue() is None
            and band.GetMaskFlags() == gdal.GMF_ALL_VALID and band.GetUnitType() in ('','m')
            and band.GetScale() in (None,1) and band.GetOffset() in (None,0))
    return band


def validate(bbox, verify):
    with open_tiff(SOURCE) as source:
        reference(source)
        require(0 < source.RasterXSize <= 1024 and 0 < source.RasterYSize <= 1024
                and source.RasterXSize * source.RasterYSize <= 262144)
        src_band = verify_band(source)
        unit = src_band.GetUnitType()
        transform = source.GetGeoTransform(can_return_null=True)
        require(transform is not None and all(np.isfinite(transform)))
        x,dx,rx,y,ry,dy = transform
        require(rx == ry == 0 and 0 < dx <= 1 and -1 <= dy < 0)
        west,south,east,north = bbox
        positions = [(west-x)/dx,(north-y)/dy,(east-x)/dx,(south-y)/dy]
        left,top,right,bottom = map(round,positions)
        require(all(abs(round(pos)-pos) <= 1e-7 for pos in positions)
                and 0 <= left < right <= source.RasterXSize and 0 <= top < bottom <= source.RasterYSize)
        width,height = right-left,bottom-top
        require(width*height <= 4096)
        result_transform = [x+left*dx,dx,0,y+top*dy,0,dy]
        if verify:
            with open_tiff(RESULT) as subset:
                reference(subset)
                out_band = verify_band(subset)
                require(subset.RasterXSize == width and subset.RasterYSize == height
                        and out_band.GetUnitType() == src_band.GetUnitType())
                output_transform = subset.GetGeoTransform(can_return_null=True)
                require(output_transform is not None
                        and all(abs(a-b) <= 1e-11 for a,b in zip(output_transform,result_transform)))
                expected = src_band.ReadAsArray(left,top,width,height)
                observed = out_band.ReadAsArray()
                require(np.isfinite(expected).all() and np.array_equal(expected,observed))
    return {'status':'PASS','width':width,'height':height,'pixelCount':width*height,
            'transform':result_transform,'unit':'m' if unit == 'm' else 'UNKNOWN'}


def main():
    gdal.UseExceptions()
    osr.UseExceptions()
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
    verify = sys.argv[1:] == ['verify']
    try:
        require(gdal.VersionInfo('RELEASE_NAME') == '3.11.5')
        bbox = json.loads(Path('/input/bbox.json').read_bytes())
        output = validate(bbox, verify)
    except (ValueError, RuntimeError, OSError, TypeError, ZeroDivisionError):
        output = {'status':'QC_FAILED' if verify else 'GRID_UNSUPPORTED'}
    print(json.dumps(output,allow_nan=False))


if __name__ == '__main__':
    main()
