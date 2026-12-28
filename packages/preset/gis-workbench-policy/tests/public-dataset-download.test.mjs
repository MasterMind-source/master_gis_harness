/** Offline tests for validated public dataset publication in real workspace directories. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import fs, { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { downloadPublicDataset } from '../src/public-dataset-download.ts'

const linux = { skip: process.platform !== 'linux' }
const sourceUrl = 'https://data.example.org/source'
const finalUrl = 'https://data.example.org/final'
const csv = Buffer.from('city,value\r\n杭州,4\r\n')
const defaultCap = 8 * 1024 * 1024

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gis-public-dataset-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace')
  const outside = join(root, 'outside')
  await mkdir(workspaceRoot)
  await mkdir(outside)
  return { workspaceRoot, outside, options: { workspaceRoot, relativePath: 'data.csv', url: sourceUrl, timeoutMs: 500 } }
}

function response(contentType = 'text/csv', body = csv) {
  return { finalUrl, status: 200, contentType, contentLength: null, body, resolvedIp: '93.184.216.34' }
}

const fetchCsv = async () => response()

function mockLink(t, callback) {
  const link = fs.link
  const mock = t.mock.method(fs, 'link', (source, destination) => callback(link, source, destination))
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
}

for (const [relativePath, rawType, contentType, body] of [
  ['imports/tables/observations.CSV', ' TEXT/CSV ; charset=utf-8', 'text/csv', csv],
  ['imports/vector/points.geojson', 'application/vnd.geo+json; charset=UTF-8', 'application/vnd.geo+json',
    Buffer.from('{"type":"FeatureCollection","features":[]}\n')],
  ['imports/tables/values.tsv', 'text/tab-separated-values', 'text/tab-separated-values', Buffer.from('id\tvalue\n1\t2\n')],
  ['imports/records.json', 'application/json', 'application/json', Buffer.from('[{"id":1}]')],
  ['imports/notes.txt', 'text/plain', 'text/plain', Buffer.from('地理数据\n')],
]) {
  test(`publishes exact bytes and a metadata sidecar for ${relativePath}`, linux, async t => {
    const { options, workspaceRoot } = await fixture(t)
    const before = Date.now()
    const metadata = await downloadPublicDataset({ ...options, relativePath }, async request => {
      assert.deepEqual(request, { url: sourceUrl, maxBytes: defaultCap, timeoutMs: 500, signal: undefined })
      return response(rawType, body)
    })
    const target = join(workspaceRoot, relativePath)
    const sidecar = `${target}.provenance.json`
    assert.deepEqual(await readFile(target), body)
    assert.deepEqual(JSON.parse(await readFile(sidecar, 'utf8')), metadata)
    assert.deepEqual(metadata, {
      schema: 'gis-harness/public-dataset-provenance@1.0', sourceUrl, finalUrl, relativePath, contentType,
      sha256: createHash('sha256').update(body).digest('hex'), bytes: body.byteLength, fetchedAt: metadata.fetchedAt,
    })
    const fetchedAt = new Date(metadata.fetchedAt)
    assert.equal(fetchedAt.toISOString(), metadata.fetchedAt)
    assert.ok(fetchedAt.getTime() >= before && fetchedAt.getTime() <= Date.now())
    assert.deepEqual((await readdir(join(target, '..'))).sort(), [basename(target), basename(sidecar)].sort())
  })
}

test('rejects unsafe and unsupported paths before fetching', linux, async t => {
  const { options, workspaceRoot, outside } = await fixture(t)
  for (const relativePath of [
    'x.html', 'x.svg', 'x.py', 'x.sh', 'x.exe', '../escape.csv', 'dir/../escape.csv', join(outside, 'escape.csv'),
    'C:\\escape.csv', '\\escape.csv', 'dir//x.csv', './x.csv', 'x.csv/', '', 'a\0.csv', 'a\u007f.csv', 'a\n.csv',
  ]) {
    const fetcher = t.mock.fn(fetchCsv)
    await assert.rejects(downloadPublicDataset({ ...options, relativePath }, fetcher), { code: 'PATH_DENIED' })
    assert.equal(fetcher.mock.callCount(), 0)
  }
  assert.deepEqual(await readdir(workspaceRoot), [])
  assert.deepEqual(await readdir(outside), [])
})

test('rejects missing, unsafe and mismatched media types', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  for (const contentType of [null, 'text/html', 'image/svg+xml', 'application/javascript', 'application/octet-stream', 'application/json']) {
    await assert.rejects(downloadPublicDataset({ ...options, relativePath: 'nested/data.csv' }, async () => response(contentType)),
      { code: 'CONTENT_TYPE' })
  }
  assert.deepEqual(await readdir(workspaceRoot), [])
})

test('rejects malformed JSON, GeoJSON, UTF-8 and NUL bytes', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  for (const [filename, contentType, value] of [
    ['data.json', 'application/json', '{bad}'],
    ['data.geojson', 'application/geo+json', '[]'],
    ['data.geojson', 'application/geo+json', '{"type":"Topology"}'],
    ['data.csv', 'text/csv', 'id\0,value'],
    ['data.tsv', 'text/tab-separated-values', [0xc3, 0x28]],
    ['data.txt', 'text/plain', [0xff]],
    ['data.json', 'application/json', [0x22, 0xff, 0x22]],
  ]) {
    await assert.rejects(downloadPublicDataset({ ...options, relativePath: `nested/${filename}` },
      async () => response(contentType, Buffer.from(value))), { code: 'CONTENT_FORMAT' })
  }
  assert.deepEqual(await readdir(workspaceRoot), [])
})

test('enforces the hard cap and accepts exactly the requested byte limit', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  options.relativePath = 'nested/data.csv'
  const invalidLimit = t.mock.fn(fetchCsv)
  await assert.rejects(downloadPublicDataset({ ...options, maxBytes: defaultCap + 1 }, invalidLimit), { code: 'INVALID_LIMIT' })
  assert.equal(invalidLimit.mock.callCount(), 0)
  await assert.rejects(downloadPublicDataset(options, async () => response('text/csv', Buffer.alloc(defaultCap + 1))), { code: 'BYTE_LIMIT' })
  await assert.rejects(downloadPublicDataset({ ...options, maxBytes: csv.byteLength - 1 }, async request => {
    assert.equal(request.maxBytes, csv.byteLength - 1)
    return response()
  }), { code: 'BYTE_LIMIT' })
  assert.deepEqual(await readdir(workspaceRoot), [])
  const result = await downloadPublicDataset({ ...options, maxBytes: csv.byteLength }, fetchCsv)
  assert.equal(result.bytes, csv.byteLength)
})

test('rejects missing workspace roots and symlinks in the root path', linux, async t => {
  const { options, outside, workspaceRoot } = await fixture(t)
  const alias = join(outside, 'alias')
  await symlink(workspaceRoot, alias, 'dir')
  await mkdir(join(workspaceRoot, 'nested'))
  const fetcher = t.mock.fn(fetchCsv)
  for (const root of [join(outside, 'missing'), alias, join(alias, 'nested')]) {
    await assert.rejects(downloadPublicDataset({ ...options, workspaceRoot: root }, fetcher), { code: 'PATH_DENIED' })
  }
  assert.equal(fetcher.mock.callCount(), 0)
  assert.deepEqual(await readdir(join(workspaceRoot, 'nested')), [])
})

test('leaves parent, target and dangling sidecar symlinks untouched', linux, async t => {
  const { options, workspaceRoot, outside } = await fixture(t)
  const external = join(outside, 'original.csv')
  const absent = join(outside, 'absent.json')
  await writeFile(external, 'owner bytes')
  await symlink(outside, join(workspaceRoot, 'linked'), 'dir')
  await symlink(external, join(workspaceRoot, 'linked.csv'))
  await symlink(absent, join(workspaceRoot, 'data.csv.provenance.json'))
  for (const relativePath of ['linked/nested/data.csv', 'linked.csv', 'data.csv']) {
    await assert.rejects(downloadPublicDataset({ ...options, relativePath }, fetchCsv), { code: 'PATH_DENIED' })
  }
  assert.equal(await readlink(join(workspaceRoot, 'linked')), outside)
  assert.equal(await readlink(join(workspaceRoot, 'linked.csv')), external)
  assert.equal(await readlink(join(workspaceRoot, 'data.csv.provenance.json')), absent)
  assert.equal(await readFile(external, 'utf8'), 'owner bytes')
  assert.deepEqual(await readdir(outside), ['original.csv'])
  assert.deepEqual((await readdir(workspaceRoot)).sort(), ['data.csv.provenance.json', 'linked', 'linked.csv'])
})

for (const filename of ['data.csv', 'data.csv.provenance.json']) {
  test(`preserves an existing ${filename}`, linux, async t => {
    const { options, workspaceRoot } = await fixture(t)
    const occupied = join(workspaceRoot, filename)
    await writeFile(occupied, 'existing content')
    await assert.rejects(downloadPublicDataset(options, fetchCsv), { code: 'DESTINATION_EXISTS' })
    assert.equal(await readFile(occupied, 'utf8'), 'existing content')
    assert.deepEqual(await readdir(workspaceRoot), [filename])
  })
}

test('preserves a target created after preflight and retracts the published sidecar', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  mockLink(t, async (link, source, destination) => {
    if (basename(destination) === 'data.csv') await writeFile(destination, 'concurrent content', { flag: 'wx' })
    return link(source, destination)
  })
  await assert.rejects(downloadPublicDataset(options, fetchCsv), { code: 'DESTINATION_EXISTS' })
  assert.equal(await readFile(join(workspaceRoot, 'data.csv'), 'utf8'), 'concurrent content')
  assert.deepEqual(await readdir(workspaceRoot), ['data.csv'])
})

test('cleans up staged and published files while preserving existing and new parents', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  const existing = join(workspaceRoot, 'one')
  await mkdir(existing)
  await writeFile(join(existing, 'keep.txt'), 'existing content')
  const failure = Object.assign(new Error('injected I/O failure'), { code: 'EIO' })
  mockLink(t, async (link, source, destination) => {
    if (basename(destination) !== 'data.csv') return link(source, destination)
    assert.equal(JSON.parse(await readFile(`${destination}.provenance.json`, 'utf8')).bytes, csv.byteLength)
    throw failure
  })
  await assert.rejects(downloadPublicDataset({ ...options, relativePath: 'one/two/data.csv' }, fetchCsv), failure)
  assert.deepEqual((await readdir(existing)).sort(), ['keep.txt', 'two'])
  assert.equal(await readFile(join(existing, 'keep.txt'), 'utf8'), 'existing content')
  assert.deepEqual(await readdir(join(existing, 'two')), [])
})

test('rollback preserves a replacement made as mkdir completes', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  const parent = join(workspaceRoot, 'inputs')
  const moved = join(workspaceRoot, 'moved')
  const failure = Object.assign(new Error('injected I/O failure'), { code: 'EIO' })
  const createDirectory = fs.mkdir
  const mock = t.mock.method(fs, 'mkdir', async (path, mkdirOptions) => {
    await createDirectory(path, mkdirOptions)
    assert.equal(basename(path), 'inputs')
    await rename(parent, moved)
    await createDirectory(parent)
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  mockLink(t, async (link, source, destination) => {
    if (basename(destination) === 'data.csv') throw failure
    return link(source, destination)
  })
  await assert.rejects(downloadPublicDataset({ ...options, relativePath: 'inputs/data.csv' }, fetchCsv), failure)
  assert.deepEqual(await readdir(parent), [])
  assert.deepEqual(await readdir(moved), [])
})

test('rollback preserves an empty replacement for a newly created directory', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  const original = join(workspaceRoot, 'inputs')
  const moved = join(workspaceRoot, 'moved')
  const failure = Object.assign(new Error('injected I/O failure'), { code: 'EIO' })
  mockLink(t, async (link, source, destination) => {
    if (basename(destination) !== 'data.csv') return link(source, destination)
    await rename(original, moved)
    await mkdir(original)
    throw failure
  })
  await assert.rejects(downloadPublicDataset({ ...options, relativePath: 'inputs/data.csv' }, fetchCsv), failure)
  assert.deepEqual(await readdir(original), [])
  assert.deepEqual(await readdir(moved), [])
})

test('cleans up a partial sidecar write and preserves its parent directory', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  const failure = Object.assign(new Error('injected disk-full error'), { code: 'ENOSPC' })
  const open = fs.open
  const mock = t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args)
    if (args[1] & constants.O_CREAT) {
      t.mock.method(file, 'writeFile', async data => {
        assert.ok(data.includes('"schema": "gis-harness/public-dataset-provenance@1.0"'))
        await file.write('{')
        throw failure
      })
    }
    return file
  })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  await assert.rejects(downloadPublicDataset({ ...options, relativePath: 'nested/data.csv' }, fetchCsv), failure)
  assert.deepEqual(await readdir(join(workspaceRoot, 'nested')), [])
})

test('rolls back without following a directory replaced by a symlink during publication', linux, async t => {
  const { options, workspaceRoot, outside } = await fixture(t)
  const original = join(workspaceRoot, 'nested')
  const detached = join(workspaceRoot, 'detached')
  await mkdir(original)
  mockLink(t, async (link, source, destination) => {
    await link(source, destination)
    await rename(original, detached)
    await symlink(outside, original, 'dir')
  })
  await assert.rejects(downloadPublicDataset({ ...options, relativePath: 'nested/data.csv' }, fetchCsv), { code: 'PATH_DENIED' })
  assert.deepEqual(await readdir(outside), [])
  assert.deepEqual(await readdir(detached), [])
  assert.equal(await readlink(original), outside)
})

test('leaves no files or directories after a fetch failure', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  const failure = new Error('injected transport failure')
  await assert.rejects(downloadPublicDataset({ ...options, relativePath: 'nested/data.csv' }, async () => {
    assert.deepEqual(await readdir(workspaceRoot), [])
    throw failure
  }), failure)
  assert.deepEqual(await readdir(workspaceRoot), [])
})

test('honors cancellation before and during fetch', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  options.relativePath = 'nested/data.csv'
  const early = t.mock.fn(fetchCsv)
  await assert.rejects(downloadPublicDataset({ ...options, signal: AbortSignal.abort() }, early), { name: 'AbortError' })
  assert.equal(early.mock.callCount(), 0)

  const controller = new AbortController()
  const started = Promise.withResolvers()
  const pending = downloadPublicDataset({ ...options, signal: controller.signal }, ({ signal }) => {
    started.resolve()
    assert.equal(signal, controller.signal)
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  await started.promise
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(await readdir(workspaceRoot), [])
})

test('checks for cancellation after fetch and rolls back cancellation during publication', linux, async t => {
  const { options, workspaceRoot } = await fixture(t)
  options.relativePath = 'nested/data.csv'
  const duringFetch = new AbortController()
  await assert.rejects(downloadPublicDataset({ ...options, signal: duringFetch.signal }, async () => {
    duringFetch.abort()
    return response()
  }), { name: 'AbortError' })
  assert.deepEqual(await readdir(workspaceRoot), [])

  const duringPublish = new AbortController()
  mockLink(t, async (link, source, destination) => {
    await link(source, destination)
    if (basename(destination) === 'data.csv') duringPublish.abort()
  })
  await assert.rejects(downloadPublicDataset({ ...options, signal: duringPublish.signal }, fetchCsv), { name: 'AbortError' })
  assert.deepEqual(await readdir(join(workspaceRoot, 'nested')), [])
})
