"""Prepare full-resolution GeoTIFF jobs and independently check their published rasters."""
import hashlib
import json
from pathlib import Path
import shutil
import sys

import numpy as np
from osgeo import gdal, ogr

gdal.UseExceptions()
ogr.UseExceptions()
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
HJ = 'hj1b_ccd1_20091006_reflectance.tif'
QUICKBIRD = ('oct_07_2002.tif', 'aug_25_2007.tif')
MASK = 'taihu_water_mask.tif'


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def prepare(scenes, root):
    for name in (HJ, *QUICKBIRD):
        shutil.copyfile(scenes / name, root / name)
    with gdal.Open(str(root / HJ)) as source, ogr.Open(str(scenes / 'lake.gpkg'), 0) as lake:
        layer = lake.GetLayer(0)
        assert layer.GetSpatialRef().IsSame(source.GetSpatialRef())
        assert (source.RasterXSize, source.RasterYSize, source.RasterCount) == (2711, 2894, 4)
        with gdal.GetDriverByName('GTiff').Create(str(root / MASK), 2711, 2894, 1, gdal.GDT_Byte) as mask:
            mask.SetGeoTransform(source.GetGeoTransform())
            mask.SetProjection(source.GetProjection())
            mask.GetRasterBand(1).Fill(0)
            assert gdal.RasterizeLayer(mask, [1], layer, burn_values=[1], options=['ALL_TOUCHED=FALSE']) == 0

    common = dict(blockSize=256, outputType='Float64', outputNoData={'value': -9999},
                  maskMode='all_inputs_valid', explicitMask=None)
    bands = [dict(path=HJ, band=i, id=f'b{i}', missingValues=[-32768]) for i in range(1, 5)]
    qa = {**common, 'inputs': bands, 'output': 'qa', 'outputType': 'Byte', 'outputNoData': {'value': 255},
          'maskMode': 'per_input_validity',
          'explicitMask': dict(path=MASK, band=1, trueValues=[1], falseValues=[0], unknownValues=[255]),
          'expression': 'where(valid(b1) && valid(b2) && valid(b3) && valid(b4), '
                        'where(b4 >= 0, where(b3 > 0, where(b4 / b3 <= 3.0, 4, 3), 3), 2), 1)'}
    scale = json.loads((scenes / Path(HJ).with_suffix('.envi.json')).read_text())['reflectanceScaleFactor']
    assert scale == 10000
    ratio = dict(common, inputs=[*bands[2:], dict(path='qa/image.tif', band=1, id='state')], output='ratio',
                 expression=f'where(state == 4, (b4 / {scale}) / (b3 / {scale}), nodata())')
    return [qa, ratio, *[dict(common, inputs=[dict(path=name, band=4, id='nir'), dict(path=name, band=3, id='red')],
                             output=Path(name).stem, expression='(nir - red) / (nir + red)') for name in QUICKBIRD]]


def read_output(root, name, source, expected_mask):
    folder = root / name
    receipt = json.loads((folder / 'manifest.json').read_text())
    assert digest(folder / 'image.tif') == receipt['output']['sha256']
    assert all(digest(root / entry['path']) == entry['sha256'] for entry in receipt['inputs'])
    assert receipt['qc']['valid'] == int(expected_mask.sum())
    assert receipt['qc']['nodata'] == int((~expected_mask).sum())
    with gdal.Open(str(folder / 'image.tif')) as result:
        assert result.GetSpatialRef().IsSame(source.GetSpatialRef())
        assert result.GetGeoTransform() == source.GetGeoTransform()
        band = result.GetRasterBand(1)
        assert band.GetNoDataValue() == (255 if name == 'qa' else -9999)
        np.testing.assert_array_equal(band.GetMaskBand().ReadAsArray() != 0, expected_mask)
        values = band.ReadAsArray()
        assert np.all(values[~expected_mask] == band.GetNoDataValue())
        return values


def verify(scenes, root):
    with gdal.Open(str(root / MASK)) as domain, gdal.Open(str(scenes / HJ)) as source:
        water = domain.ReadAsArray() == 1
        raw = source.ReadAsArray().astype(np.int32)
        b3, b4 = raw[2:]
        missing = water & (raw == -32768).any(axis=0)
        negative = water & ~missing & (b4 < 0)
        eligible = water & ~(negative | missing)
        extreme = eligible & ((b3 <= 0) | (b4 > 3 * b3))
        final = eligible & ~extreme
        states = [missing, negative, extreme, final]
        counts = [int(state.sum()) for state in states]
        assert counts == [1, 7097, 1443, 2551764]
        assert int((water & (b4 == -32768)).sum()) == 1
        assert sum(counts) == water.sum() == 2560305
        np.testing.assert_array_equal(sum(states), water)
        qa = read_output(root, 'qa', source, water)
        for code, state in enumerate(states, 1):
            np.testing.assert_array_equal(qa == code, state)
        ratio = read_output(root, 'ratio', source, final)
        np.testing.assert_allclose(ratio[final], b4[final] / b3[final], rtol=1e-15, atol=0)
    report = dict(water=int(water.sum()), outside=int((~water).sum()), missing=counts[0], negative=counts[1],
                  extreme=counts[2], valid=counts[3], negativeOrMissing=sum(counts[:2]), qaMismatchPixels=0,
                  maskSha256=digest(root / MASK), lakeSha256=digest(scenes / 'lake.gpkg'))
    for name in QUICKBIRD:
        with gdal.Open(str(scenes / name)) as source:
            assert (source.RasterXSize, source.RasterYSize, source.RasterCount) == (1500, 1500, 4)
            red, nir = source.ReadAsArray()[2:].astype(np.float64)
            valid = (red + nir) != 0
            actual = read_output(root, Path(name).stem, source, valid)[valid]
            red, nir = red[valid], nir[valid]
            np.testing.assert_array_equal(actual, (nir - red) / (nir + red))
            scaled = (nir / 10000 - red / 10000) / (nir / 10000 + red / 10000)
            np.testing.assert_allclose(actual, scaled, rtol=0, atol=1e-15)
            report[name] = dict(valid=int(valid.sum()), zeroDenominator=int((~valid).sum()),
                                maxScaleError=float(np.max(np.abs(actual - scaled))), dnMismatchPixels=0)
    return report


if __name__ == '__main__':
    print(json.dumps({'prepare': prepare, 'verify': verify}[sys.argv[1]](*map(Path, sys.argv[2:]))))
