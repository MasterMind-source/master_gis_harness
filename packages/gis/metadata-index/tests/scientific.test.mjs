import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { WorkspaceDirectoryReader } from '@deepseek-ai/dsh-gis-data-workspace'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import * as Plugin from '../src/index.ts'

const image = 'gis-oci-sci:v9'
const engine = process.env.GIS_SCI_ENGINE ?? '/usr/bin/docker'
const socket = process.env.GIS_SCI_SOCKET ?? '/var/run/docker.sock'
const codecDirectory = fileURLToPath(new URL('../../../../lib/codecs/scientific', import.meta.url))
const label = execFileSync('stat', ['-c', '%C', codecDirectory], { encoding: 'utf8' }).trim()
const selinuxLevel = /^.*:.*:container_file_t:(s[^\s]+)$/u.exec(label)?.[1]
const rasterRuntime = fileURLToPath(new URL('../../raster-runtime/runtime.py', import.meta.url))

async function setup(t, overrides = {}, authorize = async () => true) {
  const root = await mkdtemp(join(tmpdir(), 'scientific-index-'))
  if (selinuxLevel) execFileSync(engine, [`--host=unix://${socket}`, 'run', '--rm', '--pull=never', '--network=none', '--read-only',
    '-v', `${root}:/fixtures:rw,z`, image, 'python3', '-IB', '-c', 'pass'], { timeout: 10000, stdio: 'pipe' })
  const reader = new WorkspaceDirectoryReader()
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(Tools)
  await ctx.plugin(Native)
  await ctx.plugin(Plugin, {
    workspaceRoot: root, authorize, maxRecords: 16, maxIndexBytes: 2 ** 20, maxRecordBytes: 64 * 1024,
    maxSessions: 4, maxSessionOperations: 40, maxSessionHashBytes: 16, maxSourceBytes: 8, maxQueryHashBytes: 8, timeoutMs: 20000,
    scientific: { engine, socket, image, selinuxLevel, codecDirectory, rasterRuntime, readDirectory: request => reader.read(request),
      maxMembers: 512, maxDepth: 8, maxStoredBytes: 16 * 2 ** 20, maxReadBytes: 2 ** 20, maxReadCalls: 10000,
      maxCoordinateBytes: 512, maxDecompressedBytes: 2 ** 20, memoryBytes: 256 * 2 ** 20, ...overrides },
  })
  const index = ctx.gisMetadataIndex
  t.after(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  return { root, index, ctx, scope: { workspaceRoot: root, sessionId: 'local', signal: new AbortController().signal } }
}

function makeArrayFixtures(root) {
  execFileSync(engine, [`--host=unix://${socket}`, 'run', '--rm', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
    '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${root}:/fixtures:rw`, image, 'python3', '-IB', '-c', `
import h5py, numpy as np
from scipy.io import netcdf_file
from pathlib import Path
root = Path('/fixtures')
with h5py.File(root / 'large.h5', 'w') as f:
    f.attrs['crs'] = 'EPSG:4326'
    for name, values, units, role in [
        ('lon', [10., 12., 17.], 'degrees_east', 'X'),
        ('lat', [52., 50.], 'degrees_north', 'Y'),
        ('time', [2, 0, 5], 'days since 2000-01-01', 'T'),
    ]:
        coord = f.create_dataset(name, data=values)
        coord.attrs.update(units=units, axis=role)
        if name == 'time':
            coord.attrs['calendar'] = '360_day'
    var = f.create_dataset('temperature', shape=(3, 2, 3), dtype='f4')
    var.attrs['_ARRAY_DIMENSIONS'] = ['time', 'lat', 'lon']
    f.create_dataset('x', data=np.arange(1000, dtype='float64')).attrs['axis'] = 'X'
    f.create_dataset('oversized', shape=(1000,), dtype='f4').attrs['_ARRAY_DIMENSIONS'] = ['x']
with netcdf_file(root / 'classic.nc', 'w', version=2) as f:
    f.createDimension('time', None)
    f.createDimension('lon', 2)
    f.createDimension('lat', 2)
    f.crs = 'EPSG:4326'
    f.createVariable('temperature', 'f', ('time', 'lat', 'lon'))[:] = np.zeros((3, 2, 2))
    f.createVariable('time', 'd', ('time',))[:] = [5., 0., 3.]
    f.variables['time'].units = 'days since 2001-01-01'
    f.createVariable('lat', 'f', ('lat',))[:] = [-7, -5]
    f.createVariable('lon', 'f', ('lon',))[:] = [20, 25]
import netCDF4
with netCDF4.Dataset(root / 'cdf5.nc', 'w', format='NETCDF3_64BIT_DATA') as f:
    f.createDimension('time', 2)
    values = f.createVariable('time', 'i8', ('time',))
    values.units = 'hours since 2010-01-01'
    values[:] = [2, 18]
`], { timeout: 15000, stdio: 'pipe' })
}

async function zarr(root, chunk = Buffer.alloc(8), compressor = null, logicalSize = 2) {
  const path = join(root, 'science.zarr')
  await mkdir(join(path, 'lon'), { recursive: true })
  const json = (name, body) => writeFile(join(path, name), JSON.stringify(body))
  await json('.zgroup', { zarr_format: 2 })
  await json('.zattrs', { crs: 'EPSG:4326' })
  await json('lon/.zarray', { zarr_format: 2, shape: [logicalSize], chunks: [2], dtype: '<f4',
    fill_value: null, compressor, order: 'C', filters: null })
  await json('lon/.zattrs', { _ARRAY_DIMENSIONS: ['lon'], units: 'degrees_east' })
  await writeFile(join(path, 'lon/0'), chunk)
  return path
}

test('scientific headers support large stat sizes, CF time, irregular coordinate extents, and unknown oversized axes', async t => {
  const { root, index, scope, ctx } = await setup(t)
  makeArrayFixtures(root)
  await truncate(join(root, 'large.h5'), 2 ** 34)
  const acquired = await index.refreshScientific('large.h5', scope)
  assert.equal(acquired.discovery.kind, 'file')
  assert.equal(acquired.discovery.bytes, 2 ** 34)
  assert.equal(acquired.discovery.path, 'large.h5')
  assert.deepEqual(await index.discoverScientific('large.h5', scope), acquired.discovery)
  const query = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'scientific-query', name: Plugin.TOOL_ID,
    arguments: JSON.stringify({ crs: '4326', text: 'temperature' }) }], signal: scope.signal,
    agent: { session: { id: scope.sessionId, header: { cwd: root } } } })
  assert.equal(query.results[0].result.isError, false, JSON.stringify(query.results[0].result))
  const item = query.results[0].result.value.items[0]
  assert.equal(item.sourceHash, null)
  assert.equal(item.discoveryVersion, acquired.discovery.version)
  assert.deepEqual(item.extent, { scope: 'reported', value: [10, 50, 17, 52] })
  const variable = item.scientific.variables.find(v => v.name === 'temperature')
  assert.equal(variable.crs, 'EPSG:4326')
  assert.deepEqual(variable.dimensions.map(d => [d.name, d.size]), [['time', 3], ['lat', 2], ['lon', 3]])
  assert.deepEqual(variable.axes.T, { name: 'time', extent: [0, 5], units: 'days since 2000-01-01', calendar: '360_day' })
  assert.equal(item.scientific.variables.find(v => v.name === 'oversized').axes.X.extent, 'unknown')
  await index.refreshScientific('classic.nc', scope)
  const classic = (await index.query({ format: 'netcdf' }, scope)).items[0]
  assert.equal(classic.scientific.storage, 'cdf-2')
  assert.deepEqual(classic.extent.value, [20, -7, 25, -5])
  assert.deepEqual(classic.scientific.variables.find(v => v.name === 'temperature').axes.T.extent, [0, 5])
  await index.refreshScientific('cdf5.nc', scope)
  const wide = (await index.query({ text: 'cdf5' }, scope)).items[0]
  assert.equal(wide.scientific.storage, 'cdf-5')
  assert.deepEqual(wide.scientific.variables[0].axes.T.extent, [2, 18])
  await truncate(join(root, 'large.h5'), 2 ** 34 + 1)
  assert.equal((await index.query({ format: 'hdf5' }, scope)).returned, 0)
  assert.equal(await index.refreshScientific('large.h5', scope).then(v => v.discovery.bytes), 2 ** 34 + 1)
})

test('Zarr discovery walks multiple authenticated pages and returns a canonical member list', async t => {
  const { root, index, scope } = await setup(t)
  const path = await zarr(root)
  await mkdir(join(root, 'other.zarr'))
  await mkdir(join(root, 'other.zarr/c'))
  await writeFile(join(root, 'other.zarr/zarr.json'), JSON.stringify({ zarr_format: 3, node_type: 'array',
    shape: [2], data_type: 'float32', chunk_grid: { name: 'regular', configuration: { chunk_shape: [2] } },
    chunk_key_encoding: { name: 'default' }, codecs: [{ name: 'bytes' }], fill_value: 0,
    dimension_names: ['lon'], attributes: { axis: 'X' } }))
  await writeFile(join(root, 'other.zarr/c/0'), Buffer.alloc(8))
  for (let i = 0; i < 201; i++) await mkdir(join(path, `group-${i}`))
  const result = await index.refreshScientific('science.zarr', scope)
  assert.equal(result.discovery.kind, 'zarr')
  assert.deepEqual(result.discovery.members.map(m => m.path), ['.zattrs', '.zgroup', 'lon/.zarray', 'lon/.zattrs', 'lon/0'])
  await index.refreshScientific('other.zarr', scope)
  const other = (await index.query({ text: 'other.zarr' }, scope)).items[0]
  assert.equal(other.scientific.storage, 'zarr-v3')
  const view = (await index.query({ text: 'science.zarr' }, scope)).items[0]
  assert.equal(view.scientific.storage, 'zarr-v2')
  assert.deepEqual(view.scientific.variables[0].axes.X.extent, [0, 0])
  await writeFile(join(path, 'lon/0'), Buffer.alloc(8, 2))
  assert.equal((await index.query({ text: 'science.zarr' }, scope)).returned, 0)
})

test('Zarr rejects edited cursors, hard limits, unauthorized members and decompression overflow', async t => {
  const cases = [
    ['member count', { maxMembers: 3 }, 'LIMIT_EXCEEDED'],
    ['depth', { maxDepth: 1 }, 'LIMIT_EXCEEDED'],
    ['stored bytes', { maxStoredBytes: 8 }, 'LIMIT_EXCEEDED'],
    ['aggregate decompression', { maxDecompressedBytes: 16 }, 'LIMIT_EXCEEDED',
      root => zarr(root, Buffer.alloc(8), null, 100)],
    ['chunk decompression', {}, 'LIMIT_EXCEEDED', root => zarr(root, deflateSync(Buffer.alloc(1000)), { id: 'zlib' })],
    ['read bytes', { maxReadBytes: 12 }, 'LIMIT_EXCEEDED'],
    ['read calls', { maxReadCalls: 1 }, 'LIMIT_EXCEEDED'],
    ['link', {}, 'PATH', async root => {
      const path = await zarr(root)
      await symlink(join(path, 'lon/0'), join(path, 'link'))
    }],
    ['member authorization', {}, 'PERMISSION_DENIED', zarr, async (_scope, path) => path !== 'science.zarr/lon/0'],
    ['cursor tampering', { readDirectory: (() => {
      const reader = new WorkspaceDirectoryReader()
      return request => reader.read({ ...request, limit: 1, ...(request.cursor && { cursor: request.cursor + 'a' }) })
    })() }, 'INVALID_CURSOR'],
  ]
  for (const [name, limits, code, prepare = zarr, authorize] of cases) await t.test(name, async sub => {
    const { root, index, scope } = await setup(sub, limits, authorize)
    await prepare(root)
    await assert.rejects(index.refreshScientific('science.zarr', scope), { code })
    assert.equal((await index.query({}, scope)).returned, 0)
  })
})
