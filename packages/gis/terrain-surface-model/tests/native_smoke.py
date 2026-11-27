"""Direct native worker smoke and negative tests for terrain.surface_model."""
import json, os, subprocess, sys, tempfile
from pathlib import Path
import numpy as np
from osgeo import gdal, osr

ROOT = Path(__file__).resolve().parents[3]
BACKEND = Path(__file__).resolve().parents[1] / 'src' / 'backend.py'
GDAL_VERSION = gdal.VersionInfo('RELEASE_NAME')
LIMITS = {'maxFileBytes': 50_000_000, 'maxCells': 100_000, 'maxOutputBytes': 50_000_000, 'memoryBytes': 8_589_934_592, 'timeoutMs': 120_000}

def raster(path, values, origin=(500000, 4100000), pixel=10, epsg=32650):
    drv = gdal.GetDriverByName('GTiff'); ds = drv.Create(str(path), values.shape[1], values.shape[0], 1, gdal.GDT_Float32, ['TILED=YES', 'COMPRESS=DEFLATE'])
    ds.SetGeoTransform((origin[0], pixel, 0, origin[1], 0, -pixel)); srs = osr.SpatialReference(); srs.ImportFromEPSG(epsg); ds.SetSpatialRef(srs)
    band = ds.GetRasterBand(1); band.SetUnitType('m'); band.SetNoDataValue(-9999); band.WriteArray(values.astype('float32')); band.FlushCache(); ds.FlushCache(); ds = None

def geojson(path, coords):
    path.write_text(json.dumps({'type':'FeatureCollection','features':[{'type':'Feature','properties':{},'geometry':{'type':'LineString','coordinates':coords}}]}))

def job(root, args):
    private = Path(tempfile.mkdtemp(prefix='surface-model-test-'))
    payload = {'tool':'terrain.surface_model', 'args':args, 'root':str(root), 'trustedRoots':[str(root)], 'gdalVersion':GDAL_VERSION, 'limits':LIMITS, 'context':{'sessionId':'smoke-session','callId':'smoke-call'}}
    p = private / 'job.json'; p.write_text(json.dumps(payload))
    env = {'HOME':str(private), 'TMPDIR':str(private), 'XDG_RUNTIME_DIR':str(private), 'XDG_CACHE_HOME':str(private), 'LC_ALL':'C', 'LANG':'C'}
    proc = subprocess.run([sys.executable, '-I', '-B', str(BACKEND), '--job', str(p)], cwd=private, env=env, text=True, capture_output=True, timeout=60)
    try: value = json.loads(proc.stdout)
    except Exception: raise AssertionError(f'worker stdout={proc.stdout!r} stderr={proc.stderr!r} rc={proc.returncode}')
    return proc.returncode, value

def test_native_smoke():
    _main()

def _main():
    with tempfile.TemporaryDirectory(prefix='surface-model-workspace-') as tmp:
        root = Path(tmp); (root/'inputs').mkdir(); (root/'out').mkdir()
        base = np.arange(16, dtype='float64').reshape(4,4) + 100; higher = base + 2
        raster(root/'inputs/a.tif', base); raster(root/'inputs/b.tif', higher)
        code, result = job(root, {'operation':'compare_surfaces','surface_a':'inputs/a.tif','surface_b':'inputs/b.tif','output':'out/difference.tif','nodata_policy':'common_valid_only'})
        assert code == 0 and result['success'] and result['result']['validCells'] == 16
        ds = gdal.Open(str(root/'out/difference.tif')); assert ds.GetRasterBand(1).ReadAsArray()[0,0] == 2; ds = None
        (root/'inputs/line.geojson').write_text(json.dumps({'type':'FeatureCollection','features':[{'type':'Feature','properties':{},'geometry':{'type':'LineString','coordinates':[[500005,4099995],[500025,4099975]]}}]}))
        code, result = job(root, {'operation':'profile','dem':'inputs/a.tif','profile_line':'inputs/line.geojson','interval_m':10,'output':'out/profile.json'})
        assert code == 0 and result['success'] and result['result']['validSamples'] >= 2
        code, result = job(root, {'operation':'volume_to_plane','dem':'inputs/a.tif','baseline_z_m':100,'area_unit':'square_metre','output':'out/volume.json'})
        assert code == 0 and result['success'] and result['result']['fillVolumeM3'] > 0 and result['result']['cutVolumeM3'] == 0
        code, result = job(root, {'operation':'compare_surfaces','surface_a':'inputs/a.tif','surface_b':'inputs/b.tif','output':'out/difference.tif','nodata_policy':'common_valid_only'})
        assert result['code'] == 'OUTPUT_EXISTS'
        code, result = job(root, {'operation':'compare_surfaces','surface_a':'../a.tif','surface_b':'inputs/b.tif','output':'out/bad.tif'})
        assert result['code'] == 'PATH'
        code, result = job(root, {'operation':'interpolate','observations':'inputs/missing.geojson','elevation_field':'z','algorithm':'gdal_linear','resolution_m':10,'bounds_m':[0,0,40,40],'output':'out/interp.tif'})
        assert result['code'] in ('NOT_FOUND','BACKEND_UNAVAILABLE')
    print('terrain surface model native smoke: PASS')

if __name__ == '__main__': _main()
