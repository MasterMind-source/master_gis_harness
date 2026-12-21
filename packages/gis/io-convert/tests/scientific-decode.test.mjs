/** Offline native artifacts through the production format registry and staging runner. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FormatDecoder } from '../src/format-decode.ts'
import { formatDecodeTool } from '../src/format-decode-tool.ts'

test('native scientific decode publishes verified files through pinned sci v9 OCI', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'gis-sci-decode-'))
  const settings = {
    GIS_RESOURCE_BROKER_DB: join(cwd, 'broker.sqlite'),
    GIS_SANDBOX_MODE: 'L1_OCI',
    GIS_EXTENSION_STORE_ROOT: undefined,
    GIS_EXTENSION_PUBLIC_KEY_PATH: undefined,
  }
  const saved = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]))
  function environment(values) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  environment(settings)
  const decoder = new FormatDecoder({ workspaceRoot: cwd, maxFileBytes: 16 * 2 ** 20, maxOutputBytes: 16 * 2 ** 20, timeoutMs: 40_000 })
  t.after(async () => {
    await decoder.dispose()
    environment(saved)
    await rm(cwd, { recursive: true, force: true })
  })
  const engine = process.env.GIS_OCI_ENGINE ?? 'docker'
  const fixture = await readFile(join(import.meta.dirname, 'scientific_fixtures.py'))
  for (const kind of ['netcdf', 'other']) {
    execFileSync(engine, ['run', '-i', '--pull', 'never', '--rm', '--network', 'none', '--entrypoint', 'python',
      '--user', process.getuid() + ':' + process.getgid(), '-v', cwd + ':/fixtures:Z',
      'gis-oci-sci:v9', '-B', '-', '/fixtures', kind], { input: fixture, stdio: 'pipe' })
  }
  execFileSync(engine, ['run', '--pull', 'never', '--rm', '--network', 'none', '--security-opt', 'label=disable',
    '--entrypoint', 'python', '--user', process.getuid() + ':' + process.getgid(), '-v', cwd + ':/fixtures',
    '-v', join(import.meta.dirname, '..') + ':/package:ro',
    '-v', join(import.meta.dirname, '../../../../lib/codecs/scientific') + ':/codec:ro', '-e', 'PYTHONPATH=/codec',
    'gis-oci-sci:v9', '-B', '/package/tests/cog_geoparquet_fixtures.py', '/fixtures'], { stdio: 'pipe' })
  const agent = { session: { header: { cwd } } }
  const signal = new AbortController().signal
  const decode = args => formatDecodeTool(decoder).execute(args, { agent, signal })
  const ambiguity = await decode({ input_path: 'weather.nc4', output_path: 'absent.tif' }).catch(error => error)
  assert.equal(ambiguity.code, 'AMBIGUOUS_FORMAT_REQUEST')
  assert.deepEqual(ambiguity.fields, ['variable'])
  assert.deepEqual(ambiguity.details.variables.map(item => item.name), ['weather/temperature', 'weather/wind'])
  assert.match(ambiguity.message, /weather\/temperature/)
  await assert.rejects(readFile(join(cwd, 'absent.tif')), { code: 'ENOENT' })

  const projected = await decode({ input_path: 'projected.nc', output_path: 'projected.tif' })
  assert.equal(projected.value.crs, 'EPSG:32650')
  assert.deepEqual(projected.value.geotransform, [499500, 1000, 0, 4101500, 0, -1000])
  const masked = await decode({ input_path: 'qa.cog.tif', bands: [1], qa_mask: { variable: '2', nodata: 255 },
    output_path: 'masked.tif' })
  for (const result of [projected, masked]) {
    assert.equal(result.sandbox.image, 'gis-oci-sci:v9')
    assert.equal(result.sandbox.network, 'none')
    assert.equal(result.sandbox.readback_verified, true)
  }
  execFileSync('/usr/bin/python3', ['-B', '-c', `
from osgeo import gdal
gdal.UseExceptions()
with gdal.Open('projected.tif') as ds:
    assert ds.GetGeoTransform() == (499500, 1000, 0, 4101500, 0, -1000)
with gdal.Open('masked.tif') as ds:
    assert ds.ReadAsArray(0, 0, 3, 1).tolist() == [[31, 32, 0]]
`], { cwd })

  for (const [args, tag, shape, file] of [
    [{ input_path: 'weather.nc4', output_dir: 'nc-out', variable: 'weather/temperature',
      time_slice: { start: 0, end: 1 }, level: 850 }, 'netcdf', [2, 2, 4], 'nc-out/decoded'],
    [{ input_path: 'weather.h5', output_path: 'h5.tif', level: { index: 1 } }, 'hdf5', [1, 2, 4], 'h5.tif'],
    [{ input_path: 'weather.zarr', output_path: 'zarr.tif' }, 'zarr', [1, 2, 4], 'zarr.tif'],
    [{ input_path: 'points.hdf5', output_path: 'points.parquet' }, 'hdf5', [3], 'points.parquet'],
    [{ input_path: 'table.nc', output_path: 'table.parquet' }, 'netcdf', [3], 'table.parquet'],
  ]) {
    const result = await decode(args)
    assert.equal(result.format, tag)
    assert.deepEqual(result.value.shape, shape)
    assert.equal(result.sandbox.image, 'gis-oci-sci:v9')
    assert.equal(result.sandbox.network, 'none')
    assert.equal(result.sandbox.readback_verified, true)
    const bytes = await readFile(join(cwd, file))
    assert.deepEqual(result.files, [{ path: file, size_bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') }])
    assert.match(bytes.subarray(0, 4).toString('latin1'), /^(?:II\x2a\x00|MM\x00\x2a|PAR1)$/u)
    if (args.output_dir) assert.deepEqual(JSON.parse(await readFile(join(cwd, 'nc-out/result.json'), 'utf8')), result.value)
  }
  await assert.rejects(decode({ input_path: 'scene.cog.tif' }), { code: 'AMBIGUOUS_FORMAT_REQUEST', fields: ['bands'] })
  await assert.rejects(decode({ input_path: 'scene.cog.tif', bands: [1] }), { code: 'AMBIGUOUS_FORMAT_REQUEST', fields: ['overview'] })
  await assert.rejects(decode({ input_path: 'places.parquet', output_path: 'ambiguous.parquet' }),
    { code: 'AMBIGUOUS_FORMAT_REQUEST', fields: ['variable'] })
  await assert.rejects(readFile(join(cwd, 'ambiguous.parquet')), { code: 'ENOENT' })
  for (const [args, kind, file, shape] of [
    [{ input_path: 'scene.cog.tif', bands: [2, 1], overview: 0, output_dir: 'cog' }, 'geotiff', 'cog/decoded.tif', [2, 192, 256]],
    [{ input_path: 'places.parquet', variable: 'geom', columns: ['label'], output_dir: 'gp' }, 'geoparquet', 'gp/decoded.parquet', [3]],
    [{ input_path: 'places.parquet', variable: 'alternate', output_format: 'geopackage', output_path: 'places.gpkg' },
      'geopackage', 'places.gpkg', [3]],
    [{ input_path: 'places.parquet', variable: 'alternate', output_format: 'geojson', output_path: 'places.geojson' },
      'geojson', 'places.geojson', [3]],
  ]) {
    const result = await decode(args)
    assert.equal(result.value.artifact_kind, kind)
    assert.deepEqual(result.value.shape, shape)
    assert.equal(result.sandbox.network, 'none')
    assert.equal(result.sandbox.readback_verified, true)
    const bytes = await readFile(join(cwd, file))
    assert.deepEqual(result.files, [{ path: file, size_bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex') }])
    if (args.output_dir) assert.deepEqual(JSON.parse(await readFile(join(cwd, args.output_dir, 'result.json'), 'utf8')), result.value)
  }

  const original = await readFile(join(cwd, 'h5.tif'))
  await assert.rejects(decode({ input_path: 'weather.h5', output_path: 'h5.tif', level: 1000 }),
    { code: 'OUTPUT_EXISTS' })
  assert.deepEqual(await readFile(join(cwd, 'h5.tif')), original)
  await assert.rejects(decode({ input_path: 'weather.zarr', output_dir: 'over', max_chunks: 1 }),
    { code: 'SCIENTIFIC_LIMIT_EXCEEDED' })
  await assert.rejects(decode({ input_path: 'ratio.zarr', output_dir: 'over' }), { code: 'SCIENTIFIC_LIMIT_EXCEEDED' })
  await assert.rejects(readFile(join(cwd, 'over/result.json')), { code: 'ENOENT' })
  await symlink('../weather.h5', join(cwd, 'weather.zarr', 'outside'))
  await assert.rejects(decode({ input_path: 'weather.zarr' }), { code: 'PATH_DENIED' })
})
