"""D03 A/B: independent fixtures, measured public oracle and deterministic source races."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import struct
import subprocess
import sys

import pytest
from osgeo import gdal, osr

gdal.UseExceptions()
spec = importlib.util.spec_from_file_location('inspector_backend', Path(__file__).parents[1] / 'src/backend.py')
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
runtime_spec = importlib.util.spec_from_file_location('raster_runtime', Path(__file__).parents[2] / 'raster-runtime' / 'runtime.py')
runtime = importlib.util.module_from_spec(runtime_spec)
sys.modules[runtime_spec.name] = runtime
runtime_spec.loader.exec_module(runtime)
b.Refusal = runtime.Refusal
b.inspect = runtime.inspect
b.describe = runtime.describe
b.finite_or_null = runtime.finite_or_null
b.nodata = runtime.nodata


@pytest.fixture
def job(tmp_path):
    return {'request': {'input': 'input.tif'}, 'root': str(tmp_path), 'trustedRoots': [str(tmp_path)], 'tempRoot': str(tmp_path), 'limits': {'maxFileBytes': 16777216, 'maxCells': 1000000, 'memoryBytes': 1073741824}}


def tif(root, dtype=gdal.GDT_UInt16, nodata=None, rotated=False, crs=True, bands=2):
    path = root / 'input.tif'
    ds = gdal.GetDriverByName('GTiff').Create(str(path), 4, 3, bands, dtype)
    ds.SetGeoTransform((10, 2, 0.5 if rotated else 0, 30, -0.25 if rotated else 0, -3))
    if crs:
        ref = osr.SpatialReference(); ref.ImportFromEPSG(4326); ds.SetProjection(ref.ExportToWkt())
    for i in range(1, bands + 1):
        ds.GetRasterBand(i).Fill(i - 1)
        if nodata is not None:
            ds.GetRasterBand(i).SetNoDataValue(nodata)
    ds.Close()
    return path


def envi(root, interleave='bsq', dtype=12, byte_order=0, offset=0):
    # Pack independently of GDAL's ENVI writer to verify physical layouts.
    root.joinpath('input.dat').write_bytes(b'X' * offset + struct.pack(('>' if byte_order else '<') + ('H' if dtype == 12 else 'f') * 24, *range(24)))
    root.joinpath('input.hdr').write_text(f'ENVI\nsamples = 4\nlines = 3\nbands = 2\nheader offset = {offset}\nfile type = ENVI Standard\ndata type = {dtype}\ninterleave = {interleave}\nbyte order = {byte_order}\nwavelength = {{450, 650}}\nwavelength units = nm\n')


def refusal(job, code):
    with pytest.raises(b.Refusal) as error:
        b.inspect(job)
    assert error.value.code == code
    assert not list(Path(job['root']).glob('snapshot-*'))


@pytest.mark.parametrize('dtype', [gdal.GDT_UInt16, gdal.GDT_Float32])
@pytest.mark.parametrize('no_data', [None, 0, -9999])
def test_tiff_descriptor(job, dtype, no_data):
    root = Path(job['root']); path = tif(root, dtype, no_data, rotated=True, crs=False)
    before = path.read_bytes()
    result = b.inspect(job)
    assert (result['width'], result['height'], result['bandCount']) == (4, 3, 2)
    assert result['bounds'] == [10, 20, 19.5, 30]
    assert result['resolution'] == [pytest.approx((4 + .0625) ** .5), pytest.approx((9 + .25) ** .5)]
    assert result['bands'][0]['noData'] == no_data
    assert result['crsWkt'] is None and result['missing'] == ['crsWkt']
    assert result['layout'] is None
    assert result['files'][0]['sha256'] == hashlib.sha256(before).hexdigest()
    assert path.read_bytes() == before
    assert sorted(p.name for p in root.iterdir()) == ['input.tif']
    assert result['science']['registration'] == 'UNVERIFIED'
    assert result['science']['radiometry'] == 'UNKNOWN'


@pytest.mark.parametrize('value,expected', [(float('nan'), 'NaN'), (float('inf'), 'Infinity'), (-float('inf'), '-Infinity')])
def test_nonfinite_nodata(job, value, expected):
    tif(Path(job['root']), gdal.GDT_Float32, value)
    assert b.inspect(job)['bands'][0]['noData'] == expected


@pytest.mark.parametrize('interleave', ['bsq', 'bil', 'bip'])
@pytest.mark.parametrize('dtype', [4, 12])
@pytest.mark.parametrize('order', [0, 1])
def test_envi_layout(job, interleave, dtype, order):
    root = Path(job['root']); envi(root, interleave, dtype, order, 8)
    job['request']['input'] = 'input.dat'
    result = b.inspect(job)
    assert result['layout'] == {'interleave': interleave, 'byteOrder': order, 'headerOffset': 8, 'expectedBytes': 8 + 24 * (4 if dtype == 4 else 2)}
    assert [x['wavelength'] for x in result['bands']] == ['450', '650']
    assert result['bands'][0]['wavelengthUnit'] == 'nm'
    assert result['bands'][0]['noData'] is None
    assert len(result['files']) == 2


@pytest.mark.parametrize('path', ['', '/tmp/x.tif', 'https://a.tif', '/vsicurl/a.tif', '../a.tif', './a.tif', 'a//x.tif', 'a/../x.tif', 'a\\x.tif', 'a|x.tif', 'x\0.tif', 'x.vrt'])
def test_path_rejection(job, path):
    job['request']['input'] = path
    refusal(job, 'PATH')


def test_symlinks_and_roots(job):
    root = Path(job['root']); tif(root)
    root.joinpath('link.tif').symlink_to(root / 'input.tif')
    job['request']['input'] = 'link.tif'; refusal(job, 'SYMLINK')
    root.joinpath('sub').symlink_to(root, target_is_directory=True)
    job['request']['input'] = 'sub/input.tif'; refusal(job, 'SYMLINK')
    job['request']['input'] = 'input.tif'; job['trustedRoots'] = [str(root / 'elsewhere')]
    refusal(job, 'OUTSIDE_WORKSPACE')


def test_absent_empty_directory_fifo_permission(job, monkeypatch):
    root = Path(job['root'])
    refusal(job, 'NOT_FOUND')
    root.joinpath('input.tif').write_bytes(b''); refusal(job, 'INPUT_SIZE')
    root.joinpath('input.tif').unlink(); root.joinpath('input.tif').mkdir(); refusal(job, 'NOT_FILE')
    root.joinpath('input.tif').rmdir(); os.mkfifo(root / 'input.tif'); refusal(job, 'NOT_FILE')
    root.joinpath('input.tif').unlink(); tif(root)
    root.joinpath('input.tif').chmod(0)
    with pytest.raises(PermissionError): b.inspect(job)
    root.joinpath('input.tif').chmod(0o600)


@pytest.mark.parametrize('old,new,code', [('bands = 2','bands = 33','INVALID_HEADER'), ('samples = 4','samples = 0','INVALID_HEADER'), ('data type = 12','data type = 99','UNSUPPORTED_LAYOUT'), ('byte order = 0','byte order = 2','UNSUPPORTED_LAYOUT'), ('interleave = bsq','interleave = xyz','UNSUPPORTED_LAYOUT'), ('header offset = 0','header offset = -1','INVALID_HEADER'), ('samples = 4','samples = 5','SIZE_MISMATCH'), ('bands = 2','bands = 2\nbands = 2','INVALID_HEADER'), ('wavelength = {450, 650}','wavelength = {450}','INVALID_HEADER')])
def test_bad_header(job, old, new, code):
    root = Path(job['root']); envi(root); job['request']['input'] = 'input.dat'
    p = root / 'input.hdr'; p.write_text(p.read_text().replace(old, new)); refusal(job, code)


def test_header_limits_truncation_and_budget(job):
    root = Path(job['root']); envi(root); job['request']['input'] = 'input.dat'
    hdr = root / 'input.hdr'; saved = hdr.read_bytes(); hdr.unlink(); refusal(job, 'MISSING_HEADER')
    hdr.write_bytes(b'X' * 65537); refusal(job, 'HEADER_LIMIT')
    hdr.write_bytes(saved); root.joinpath('input.dat').write_bytes(b'x'); refusal(job, 'SIZE_MISMATCH')
    envi(root); job['limits']['maxCells'] = 1; refusal(job, 'INPUT_SIZE')
    job['limits']['maxCells'] = 1000000; job['limits']['maxFileBytes'] = 1; refusal(job, 'INPUT_SIZE')


def test_tiff_invalid_shape_budget_and_sidecars(job):
    root = Path(job['root']); root.joinpath('input.tif').write_bytes(b'not a tiff'); refusal(job, 'INVALID_RASTER')
    tif(root, bands=33); refusal(job, 'INVALID_RASTER')
    path = tif(root); job['limits']['maxCells'] = 1; refusal(job, 'INPUT_SIZE'); job['limits']['maxCells'] = 1000000
    root.joinpath('input.tif.aux.xml').write_text('<PAMDataset><SRS>invalid</SRS></PAMDataset>')
    before = path.read_bytes(); assert b.inspect(job)['crsWkt']; assert path.read_bytes() == before


def test_source_replacement_and_mutation(job, monkeypatch):
    root = Path(job['root']); tif(root)
    original = runtime.describe
    def replace(*args):
        result = original(*args)
        root.joinpath('input.tif').rename(root / 'old.tif'); tif(root)
        return result
    monkeypatch.setattr(runtime, 'describe', replace); refusal(job, 'CHANGED')
    def mutate(*args):
        result = original(*args)
        with root.joinpath('input.tif').open('r+b') as stream:
            stream.seek(-1, 2); stream.write(b'Z')
        return result
    monkeypatch.setattr(runtime, 'describe', mutate); refusal(job, 'CHANGED')


def test_invalid_georeference_and_probe(job, monkeypatch):
    root = Path(job['root']); tif(root)
    original = gdal.Band.ReadRaster
    monkeypatch.setattr(gdal.Band, 'ReadRaster', lambda *a, **kw: None)
    refusal(job, 'RASTER_READ_FAILED')
    monkeypatch.setattr(gdal.Band, 'ReadRaster', original)
    monkeypatch.setattr(gdal.Dataset, 'GetGeoTransform', lambda *a, **kw: (0, 1, 1, 0, 1, 1))
    refusal(job, 'INVALID_GEOREFERENCE')


def test_signed_zero_is_canonical_json(job, monkeypatch):
    tif(Path(job['root']), gdal.GDT_Float32, -0.0)
    monkeypatch.setattr(gdal.Dataset, 'GetGeoTransform', lambda *a, **kw: (-0.0, 2.0, -0.0, -0.0, -0.0, -3.0))
    result = b.inspect(job)
    assert result['transform'] == [0.0, 2.0, 0.0, 0.0, 0.0, -3.0]
    assert '-0.0' not in json.dumps(result, allow_nan=False)
    assert b.finite_or_null(-0.0) == 0.0
    assert json.dumps(b.nodata(-0.0)) == '0.0'


def test_public_oracle_and_cli(job):
    root = Path(job['root']); public = Path(__file__).parent / 'data/public/byte.tif'
    source = public.read_bytes(); root.joinpath('input.tif').write_bytes(source)
    assert hashlib.sha256(source).hexdigest() == '59ed6e9dd19291bbdc230092ab7f6bc46fb0537ee4c9eec15dd58021cd9c12be'
    records = json.loads(public.with_name('sources.json').read_text())['records']
    for record in records:
        content = public.with_name(record['file']).read_bytes()
        assert hashlib.sha256(content).hexdigest() == record['sha256']
        assert len(content) == record['sizeBytes']
        assert '/OSGeo/gdal/v3.11.5/' in record['url']
    assert records[1]['sha256'] == '1dae3468e81d00da56e2936f74d33b8b3ad09d726437f19ce209a5dabea41f77'
    oracle = gdal.Info(str(public), format='json', stats=False)
    ds = gdal.Open(str(public)); pixel = ds.ReadRaster(0, 0, 1, 1); assert pixel == bytes([107]); ds.Close()
    result = b.inspect(job)
    assert [result['width'], result['height']] == oracle['size'] == [20, 20]
    assert result['transform'] == oracle['geoTransform']
    assert result['bands'][0]['dataType'] == oracle['bands'][0]['type'] == 'Byte'
    jobfile = root / 'job.json'; jobfile.write_text(json.dumps(job))
    env = dict(os.environ, OPENBLAS_NUM_THREADS='1', OMP_NUM_THREADS='1')
    run = subprocess.run([sys.executable, '-I', '-B', str(Path(runtime.__file__)), '--backend', str(Path(b.__file__)), '--job', str(jobfile)], capture_output=True, text=True, env=env, timeout=30)
    assert run.returncode == 0, run.stderr
    assert json.loads(run.stdout) == result
    assert not list(root.glob('snapshot-*'))


@pytest.mark.parametrize('kind', ['tif', 'envi'])
def test_cell_limit_reports_dimensions_and_band_inclusive_count(job, kind):
    root = Path(job['root'])
    if kind == 'envi':
        envi(root)
        job['request']['input'] = 'input.dat'
    else:
        tif(root)
    job['limits']['maxCells'] = 23
    with pytest.raises(runtime.Refusal) as error:
        runtime.inspect(job)
    assert error.value.metrics == dict(width=4, height=3, cellCount=24, maxCells=23)


def test_network_denial_subprocess():
    runtime_path = Path(runtime.__file__)
    code = "import runpy,socket; r=runpy.run_path(" + repr(str(runtime_path)) + "); r['deny_network'](); socket.socket()"
    run = subprocess.run([sys.executable, '-I', '-B', '-c', code], capture_output=True, text=True, timeout=10)
    assert run.returncode != 0
    assert 'Operation not permitted' in run.stderr
