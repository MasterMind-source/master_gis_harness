import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import WorkspaceFiles from '@deepseek-ai/dsh-api-workspace-files'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import AgentPresets from '../../../preset/agent-preset-registry/src/index.ts'
import profiles from '../../bundle-manifest/profiles.json' with { type: 'json' }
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

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'scientific-index-'))
  if (selinuxLevel) execFileSync(engine, [`--host=unix://${socket}`, 'run', '--rm', '--pull=never', '--network=none', '--read-only',
    '-v', `${root}:/fixtures:rw,z`, image, 'python3', '-IB', '-c', 'pass'], { timeout: 10000, stdio: 'pipe' })
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function setup(t, overrides = {}, authorize = async () => true) {
  const root = await workspace(t)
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
  t.after(() => ctx.fiber.dispose())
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

test('GeoParquet uses bounded footer facts for both suffixes and rejects unsafe or non-GeoParquet sources', async t => {
  const { root, index, scope } = await setup(t)
  execFileSync(engine, [`--host=unix://${socket}`, 'run', '--rm', '--pull=never', '--network=none', '--read-only',
    '--cap-drop=ALL', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${root}:/fixtures:rw`, image, 'python3', '-IB', '-c', `
import json, struct
import pyarrow as pa
import pyarrow.parquet as pq
data = pa.table({'building': [1, 2], 'geometry': [struct.pack('<BIdd', 1, 1, x, y) for x, y in [(10, 50), (17, 52)]]})
geo = {'version': '1.1.0', 'primary_column': 'geometry', 'columns': {'geometry': {
    'encoding': 'WKB', 'geometry_types': ['Point'], 'bbox': [10, 50, 17, 52]}}}
for name in ('buildings.geoparquet', 'buildings.parquet'):
    pq.write_table(data.replace_schema_metadata({'geo': json.dumps(geo)}), '/fixtures/' + name)
pq.write_table(data, '/fixtures/plain.parquet')
`], { timeout: 15000, stdio: 'pipe' })
  for (const name of ['buildings.geoparquet', 'buildings.parquet']) {
    const { discovery } = await index.refreshScientific(name, scope)
    assert.equal(discovery.format, 'geoparquet')
    assert.equal(discovery.kind, 'file')
  }
  const { items } = await index.query({ format: 'geoparquet', crs: 'CRS84' }, scope)
  assert.equal(items.length, 2)
  for (const item of items) {
    assert.equal(item.sourceHash, null)
    assert.deepEqual(item.extent, { scope: 'reported', value: [10, 50, 17, 52] })
    assert.deepEqual(item.layers, [{
      name: 'geometry', crs: 'OGC:CRS84', featureCount: { value: 2, scope: 'exact' },
      fields: [{ name: 'building', type: 'int64', nullable: true }], geometryType: 'Point',
    }])
  }
  assert.equal((await index.query({ format: 'geoparquet' }, { ...scope, sessionId: 'another' })).items.length, 0)
  await assert.rejects(index.refreshScientific('plain.parquet', scope), { code: 'PRODUCER_UNAVAILABLE' })
  await assert.rejects(index.refreshScientific('.hidden.parquet', scope), { code: 'PATH' })
  await link(join(root, 'buildings.geoparquet'), join(root, 'alias.parquet'))
  await assert.rejects(index.refreshScientific('alias.parquet', scope), { code: 'PATH' })
  await truncate(join(root, 'buildings.parquet'), 17 * 2 ** 20)
  await assert.rejects(index.refreshScientific('buildings.parquet', scope), { code: 'LIMIT_EXCEEDED' })
  assert.deepEqual((await index.query({ format: 'geoparquet' }, scope)).items, [])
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

test('one isolated preset binds scientific acquisition and queries to each live Agent', async t => {
  const root = await workspace(t)
  makeArrayFixtures(root)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.baseUrl = import.meta.url
  for (const plugin of [Loader, Llm, SessionStore, Projections, SystemPrompt, Tools, Native, AgentRegistry]) {
    await ctx.plugin(plugin)
  }
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: 'science' })
  await ctx.plugin(LocalFileSystem, { cwd: root })
  const files = new WorkspaceFiles(ctx, WorkspaceFiles.Config({}))
  const stats = t.mock.method(files, 'stat')
  const { config, isolate, inject } = profiles.rows['gis-metadata-index']
  ctx.loader.builtins.index = Plugin
  await ctx.plugin({ inject: ['agentPresets'], async *apply(child) {
    yield await child.agentPresets.register({ id: 'science', plugins: [{
      name: 'cordis:index', isolate, inject: inject.filter(key => key !== 'gisDataPreview'),
      config: {
        ...config, workspaceRoot: root, preview: undefined,
        authorize: { __jsExpr: config.authorize.expression },
        bundledScientific: { ...config.bundledScientific, engine, socket, selinuxLevel },
      },
    }] })
  } })
  const add = async (id, cwd = root) => {
    const handle = await ctx.agents.create({ sessionId: SessionId(id), meta: { cwd },
      setup: async scope => { await ctx.agentPresets.mount(scope) } })
    const index = ctx.agentPresets.serviceFor(handle.agent, 'gisMetadataIndex')
    assert.ok(index)
    return { handle, index, scope: { sessionId: id, workspaceRoot: cwd, signal: AbortSignal.timeout(30000) } }
  }
  const a = await add('science-a')
  const b = await add('science-b')
  assert.equal(ctx.get('gisMetadataIndex'), undefined)
  assert.equal(ctx.agentPresets.serviceFor({ ctx: a.handle.agent.ctx }, 'gisMetadataIndex'), undefined)
  const file = 'classic.nc'
  const acquired = await a.index.refreshScientific(file, a.scope)
  assert.equal(acquired.discovery.path, file)
  const store = await zarr(root)
  const zarrPath = 'science.zarr'
  const dataset = await a.index.refreshScientific(zarrPath, a.scope)
  assert.equal(dataset.discovery.kind, 'zarr')
  assert.equal((await a.index.query({ text: zarrPath }, a.scope)).items[0].scientific.storage, 'zarr-v2')
  const paths = stats.mock.calls.map(call => call.arguments[1])
  assert.ok(paths.includes(file))
  assert.ok(paths.includes('science.zarr/lon/0'))
  assert.ok(!paths.includes(zarrPath) && !paths.includes('science.zarr/lon'))
  const denied = { code: 'PERMISSION_DENIED' }
  await assert.rejects(a.index.refreshScientific('.hidden/' + file, a.scope), { code: 'PATH' })
  await assert.rejects(a.index.discoverScientific('.hidden/' + zarrPath, a.scope), { code: 'PATH' })
  await assert.rejects(b.index.refreshScientific(zarrPath, a.scope), denied)
  await assert.rejects(b.index.refreshScientific(file, a.scope), denied)
  await assert.rejects(a.index.discoverScientific(file, b.scope), denied)
  await assert.rejects(b.index.query({}, a.scope), denied)
  await assert.rejects(a.index.query({}, { ...a.scope, workspaceRoot: join(root, 'other') }), denied)
  await ctx.agents.withInitiator(b.handle.agent, async () => {
    assert.equal(ctx.agentPresets.serviceFor(a.handle.agent, 'gisMetadataIndex'), undefined)
    await assert.rejects(a.index.refreshScientific(file, a.scope), denied)
    await assert.rejects(a.index.discoverScientific(zarrPath, a.scope), denied)
  })
  assert.equal((await b.index.query({}, b.scope)).total, 0)
  const hidden = join(root, '.hidden')
  await zarr(hidden)
  const restricted = await add('science-hidden', hidden)
  await assert.rejects(restricted.index.discoverScientific(zarrPath, restricted.scope), denied)
  await restricted.handle.dispose()
  const outside = await workspace(t)
  await zarr(outside)
  await symlink(outside, join(root, 'escape'))
  await assert.rejects(a.index.discoverScientific('escape/' + zarrPath, a.scope), denied)
  await symlink(join(outside, zarrPath), join(root, 'escape.zarr'))
  await assert.rejects(a.index.discoverScientific('escape.zarr', a.scope), denied)
  await writeFile(join(store, '.hidden'), 'private')
  await assert.rejects(a.index.discoverScientific(zarrPath, a.scope), { code: 'PATH' })
  const [item] = (await a.index.query({}, a.scope)).items
  assert.equal(item.recordId, acquired.recordId)
  assert.equal(item.scientific.storage, 'cdf-2')
  assert.equal(item.projections[0].producer.sessionId, a.scope.sessionId)
  await a.handle.dispose()
  await assert.rejects(a.index.query({}, a.scope), denied)
  await b.handle.dispose()
})
