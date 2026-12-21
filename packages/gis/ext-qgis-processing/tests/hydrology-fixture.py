"""Build a synthetic depression and independently read its published drainage products."""

import json
from pathlib import Path
import sys

import numpy as np
from osgeo import gdal, ogr, osr


def elevation():
    dem = np.full((7, 7), 10.0)
    dem[2:5, 2:5] = 3
    dem[0, 3] = 8
    dem[1, 3] = 7
    dem[6, 6] = -9999
    return dem


def create(path):
    srs = osr.SpatialReference()
    srs.ImportFromEPSG(3857)
    with gdal.GetDriverByName('GTiff').Create(str(path), 7, 7, 1, gdal.GDT_Int16) as data:
        data.SetSpatialRef(srs)
        data.SetGeoTransform((0, 10, 0, 70, 0, -10))
        data.SetMetadataItem('VERTICAL_DATUM', 'EGM2008')
        band = data.GetRasterBand(1)
        band.SetNoDataValue(-9999)
        band.SetScale(0.5)
        band.SetOffset(2)
        band.SetUnitType('m')
        dem = elevation()
        band.WriteArray(np.where(dem == -9999, -9999, (dem - 2) * 2).astype(np.int16))


def inspect(directory):
    rasters = {}
    valid = elevation() != -9999
    for name in ('filled_dem.tif', 'flow_dir.tif', 'flow_acc.tif', 'basins.tif'):
        with gdal.Open(str(directory / name)) as data:
            assert data.RasterCount == 1 and data.GetSpatialRef().GetAuthorityCode(None) == '3857'
            assert data.GetGeoTransform() == (0, 10, 0, 70, 0, -10)
            assert np.array_equal(data.GetRasterBand(1).GetMaskBand().ReadAsArray() > 0, valid)
            if name == 'filled_dem.tif':
                assert data.GetMetadataItem('VERTICAL_DATUM') == 'EGM2008'
                assert data.GetRasterBand(1).GetScale() in (None, 1)
                assert data.GetRasterBand(1).GetUnitType() == 'm'
            else:
                assert data.GetMetadataItem('VERTICAL_DATUM') is None
            rasters[name] = data.ReadAsArray()
    filled = rasters['filled_dem.tif']
    direction = rasters['flow_dir.tif']
    accumulation = rasters['flow_acc.tif']
    basins = rasters['basins.tif']
    offsets = {1: (0, 1), 2: (1, 1), 4: (1, 0), 8: (1, -1), 16: (0, -1), 32: (-1, -1),
               64: (-1, 0), 128: (-1, 1)}
    assert filled[3, 3] == 8 and np.all(filled[valid] >= elevation()[valid])
    expected = np.zeros((7, 7), dtype=np.uint32)
    for start in zip(*np.where(valid)):
        cell, seen = start, set()
        while True:
            assert cell not in seen and valid[cell] and basins[cell] == basins[start]
            seen.add(cell)
            expected[cell] += 1
            if direction[cell] == 0:
                break
            dy, dx = offsets[direction[cell]]
            target = cell[0] + dy, cell[1] + dx
            assert all(0 <= part < 7 for part in target) and filled[target] <= filled[cell]
            cell = target
    assert np.array_equal(accumulation, expected)
    assert accumulation[direction == 0].sum() == valid.sum()
    summary = json.loads((directory / 'hydro_summary.json').read_text())
    assert summary['drainage_area_m2'] == valid.sum() * 100
    assert summary['stream_cell_count'] == (accumulation >= summary['stream_threshold_cells']).sum()
    assert summary['basin_count'] == np.unique(basins[valid]).size
    with gdal.OpenEx(str(directory / 'streams.gpkg'), gdal.OF_VECTOR) as data:
        layer = data.GetLayer(0)
        assert layer.GetGeomType() == ogr.wkbLineString
        assert layer.GetSpatialRef().GetAuthorityCode(None) == '3857'
        assert layer.GetFeatureCount() == summary['stream_count'] > 0
    if (directory / 'outlets.gpkg').exists():
        with gdal.OpenEx(str(directory / 'outlets.gpkg'), gdal.OF_VECTOR) as data:
            layer = data.GetLayer(0)
            assert layer.GetGeomType() == ogr.wkbPoint and layer.GetFeatureCount() == (direction == 0).sum()
    print(json.dumps(summary))


if __name__ == '__main__':
    gdal.UseExceptions()
    action, path = sys.argv[1:]
    {'create': create, 'inspect': inspect}[action](Path(path))
