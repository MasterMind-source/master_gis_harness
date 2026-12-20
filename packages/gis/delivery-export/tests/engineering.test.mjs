/** Engineering delivery through the Host receipt and ZIP worker APIs. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { verifyStepReceipt } from '@deepseek-ai/dsh-schedule'
import { SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { runEngineeringDelivery } from '../src/engineering.ts'
import { exportEngineeringDelivery } from '../src/index.ts'

const sha = data => createHash('sha256').update(data).digest('hex')
const graph = sha('approved DAG')
const zipWorker = fileURLToPath(new URL('../src/zip-worker.py', import.meta.url))

function pngChunk(name, data = Buffer.alloc(0)) {
  const bytes = Buffer.concat([Buffer.from(name), data])
  const size = Buffer.alloc(4)
  const checksum = Buffer.alloc(4)
  size.writeUInt32BE(data.length)
  checksum.writeUInt32BE(crc32(bytes))
  return Buffer.concat([size, bytes, checksum])
}

const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
  pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))), pngChunk('IEND'),
])
const svg = Buffer.from([
  '<?xml version="1.0" encoding="utf-8" standalone="no"?>',
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">',
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M 0,0 L 10,10"/></svg>',
].join('\n'))

function pdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>',
  ]
  let contents = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = contents.length
    contents += (index + 1) + ' 0 obj\n' + object + '\nendobj\n'
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  return Buffer.from(contents + 'xref\n0 4\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + contents.length + '\n%%EOF\n')
}

function seal({ receiptDigest: _previous, ...step }) {
  const canonical = JSON.stringify(step, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)
  return { ...step, receiptDigest: sha(canonical) }
}

function run(groups) {
  const receipts = []
  for (const [toolName, files] of groups) {
    const previous = receipts.at(-1)
    const executionSeq = receipts.length + 1
    receipts.push(seal({
      runId: 'run', stepId: 'step-' + executionSeq, itemKey: '', revision: 1, executionSeq, attempt: 1,
      toolName, stepStatus: 'completed', inputDigest: sha('inputs'), paramsDigest: sha('params'), dagDigest: graph,
      upstreamReceiptDigests: previous ? [previous.receiptDigest] : [],
      outputArtifacts: files.map(([path, bytes]) => ({
        path, sha256: sha(bytes), sizeBytes: null, publicationState: 'published',
      })),
      metadata: {
        nodeFingerprint: sha(toolName), leaseGeneration: 1, callId: 'call-' + executionSeq, producerReceiptDigests: [],
        outputsDigest: null, verifiedFactsDigest: null, assetSnapshotDigests: [],
        extensionSnapshot: null, imageDigest: null, randomSeed: null,
      },
    }))
  }
  return { runId: 'run', workflowId: 'engineering', revision: 1, state: 'completed', dagDigest: graph, receipts }
}

async function workspace(t, groups) {
  const root = await mkdtemp(join(tmpdir(), 'gis-engineering-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const destination = join(root, 'delivery.zip')
  const session = { id: 'owner', header: { cwd: root } }
  let bundle = run(groups)
  let loads = 0
  let reads = 0
  const context = {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root, sessionId: session.id }) },
    workspaceFiles: {
      async stat(scope, path) {
        assert.deepEqual(scope, { workspaceRoot: root, sessionId: session.id })
        const info = await stat(path, { bigint: true })
        reads++
        return { absolutePath: path, bytes: Number(info.size), version: String(info.mtimeNs) }
      },
    },
  }
  const settings = { python: '/usr/bin/python3', workspaceRoot: root, maxSourceBytes: 512 * 2 ** 20, timeoutMs: 30000 }
  const request = {
    session, runId: 'run', verifyStep: verifyStepReceipt, output: 'delivery.zip', signal: new AbortController().signal,
    host: {
      exportRunReceipts(sessionId, runId) {
        assert.equal(sessionId, session.id)
        assert.equal(runId, request.runId)
        loads++
        return bundle
      },
    },
  }
  return {
    root, destination, settings, request, context, get reads() { return reads }, get loads() { return loads },
    get bundle() { return bundle }, set bundle(next) { bundle = next },
    export: () => runEngineeringDelivery(context, settings, request, workerTransaction),
  }
}

// Keep broker capacity and OS sandbox availability out of the ZIP unit tests.
async function workerTransaction(spec, signal, inspect) {
  const stage = await mkdtemp(join(tmpdir(), 'gis-engineering-worker-'))
  try {
    const input = join(stage, 'input')
    const archive = join(stage, 'archive.zip')
    await mkdir(input)
    const inputs = {}
    for (const member of spec.inputs) {
      const target = join(input, member.name)
      await copyFile(join(spec.root, member.path), target)
      inputs[member.name] = { bytes: (await stat(target)).size }
    }
    const value = await inspect({
      input, inputs, signal,
      async run(request) {
        const worker = spawnSync('python3', ['-I', '-B', '-c', [
          'import json, runpy, sys',
          'from pathlib import Path',
          'worker = runpy.run_path(sys.argv[1])',
          'job = json.load(sys.stdin)',
          'source, archive = map(Path, sys.argv[2:])',
          'result = (worker["readback"](job, lambda: None, archive) if job.get("verify")',
          '          else worker["build"](job, lambda: None, source, archive))',
          'print(json.dumps(result))',
        ].join('\n'), spec.worker, input, archive], { input: JSON.stringify(request), encoding: 'utf8' })
        if (worker.status !== 0) throw new SandboxError('PROCESS_FAILED', undefined, new Error(worker.stderr))
        const bytes = await readFile(archive)
        return { stdout: worker.stdout, outputs: { 'archive.zip': { sha256: sha(bytes), bytes: bytes.length } } }
      },
      async sourceHashes() {
        return Object.fromEntries(await Promise.all(spec.inputs.map(async member =>
          [member.name, sha(await readFile(join(spec.root, member.path)))])))
      },
    })
    signal.throwIfAborted()
    await link(archive, join(spec.root, spec.destination.path))
    return value
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

async function rejected(env, code) {
  await assert.rejects(env.export(), { code })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
}

function unzip(path) {
  const data = execFileSync('python3', ['-I', '-B', '-c', [
    'import base64, json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    '    print(json.dumps({name: base64.b64encode(archive.read(name)).decode() for name in archive.namelist()}))',
  ].join('\n'), path], { encoding: 'utf8' })
  return new Map(Object.entries(JSON.parse(data)).map(([name, bytes]) => [name, Buffer.from(bytes, 'base64')]))
}

test('packages results, atlas images, publication charts and QA with independently readable fingerprints', async t => {
  const groups = [
    ['raster.zonal_statistics', [['zonal.CSV', Buffer.from('area,total\n' + 'foo,123\n'.repeat(9000))]]],
    ['vector.buffer', [['buffer.geojson', Buffer.from('{"type":"FeatureCollection","features":[]}')]]],
    ['map.atlas.export', [['sheet.PNG', png], ['atlas.pdf', pdf()]]],
    ['map.statistics.chart', [['chart.svg', svg], ['chart.pdf', pdf()], ['chart.png', png]]],
    ['map.compliance_check', [['qa.md', Buffer.from('# QA\nChecked layout.\n')],
      ['qa.json', Buffer.from('{"layout":"checked"}')]]],
  ]
  const env = await workspace(t, groups)
  for (const [, files] of groups) for (const [path, bytes] of files) await writeFile(join(env.root, path), bytes)
  const published = await env.export()
  const unpacked = unzip(env.destination)
  assert.deepEqual([...unpacked.keys()], [
    'results/artifact-001.csv', 'results/artifact-002.geojson', 'maps/artifact-003.png', 'maps/artifact-004.pdf',
    'charts/artifact-005.svg', 'charts/artifact-006.pdf', 'charts/artifact-007.png', 'reports/artifact-008.md',
    'reports/artifact-009.json', 'reports/receipt-verification.json', 'manifest.json',
  ])
  assert.equal(env.loads, 3)
  assert.equal(published.output.sha256, sha(await readFile(env.destination)))
  assert.equal(published.manifestSha256, sha(unpacked.get('manifest.json')))
  const manifest = JSON.parse(unpacked.get('manifest.json'))
  assert.equal(manifest.version, 'engineering-v1')
  assert.equal(manifest.verification.runId, 'run')
  assert.equal(manifest.verification.dagDigest, graph)
  assert.equal(manifest.verification.orderedReceiptDigestsSha256, sha(env.bundle.receipts.map(step => step.receiptDigest).join('')))
  assert.deepEqual(manifest.verification, JSON.parse(unpacked.get('reports/receipt-verification.json')))
  assert.deepEqual(published.members, manifest.entries)
  for (const [index, entry] of manifest.entries.entries()) {
    const contents = unpacked.get(entry.packagePath)
    assert.equal(entry.sha256, sha(contents))
    assert.equal(entry.sizeBytes, contents.length)
    if (index === manifest.entries.length - 1) continue
    assert.equal(entry.category, entry.packagePath.split('/')[0])
    const source = env.bundle.receipts.find(step => step.stepId === entry.source.stepId)
    assert.equal(entry.source.receiptDigest, source.receiptDigest)
    const artifact = source.outputArtifacts.find(file => file.path === entry.source.recordedPath)
    assert.equal(entry.sha256, artifact.sha256)
  }
  await assert.rejects(env.export(), { code: 'GIS_DELIVERY_OUTPUT_EXISTS' })
})

test('refuses invalid extensions and absolute or traversing paths before staging files', async t => {
  for (const [path, code] of [
    ['chart.svg.exe', 'DAG_FORMAT'], ['../chart.svg', 'PATH'], ['sub/../chart.svg', 'PATH'],
    ['/chart.pdf', 'PATH'], ['C:/chart.pdf', 'PATH'], ['sub\\chart.png', 'PATH'],
  ]) {
    const env = await workspace(t, [['map.statistics.chart', [[path, svg]]]])
    await rejected(env, 'GIS_DELIVERY_' + code)
    assert.equal(env.reads, 0)
  }
})

test('the worker independently rejects unsafe member names and staged symlinks', t => {
  const result = spawnSync('python3', ['-I', '-B', '-c', [
    'import runpy, sys, tempfile',
    'from pathlib import Path',
    'worker = runpy.run_path(sys.argv[1])',
    'for name in ("../artifact-001.png", "/maps/artifact-001.png", "maps/artifact-001.exe", "charts/artifact-001.csv"):',
    '    try:',
    '        worker["validate"](dict(version="engineering-v1", entries=[dict(packagePath=name)]))',
    '    except ValueError as err:',
    '        assert "member set" in str(err), err',
    '    else:',
    '        raise AssertionError(name)',
    'with tempfile.TemporaryDirectory() as temp:',
    '    member = Path(temp, "member-0")',
    '    target = Path(temp, "target")',
    '    target.write_bytes(b"sample")',
    '    member.symlink_to(target)',
    '    try:',
    '        worker["regular"](member)',
    '    except ValueError as err:',
    '        assert "regular file required" in str(err), err',
    '    else:',
    '        raise AssertionError("symlink accepted")',
  ].join('\n'), zipWorker], { encoding: 'utf8', signal: t.signal })
  assert.equal(result.status, 0, result.stderr)
})

test('refuses linked files, empty bytes, and per-run entry or byte limits', async t => {
  const files = [['chart.svg', svg]]
  const env = await workspace(t, [['map.statistics.chart', files]])
  await writeFile(join(env.root, 'real.svg'), svg)
  await symlink('real.svg', join(env.root, 'chart.svg'))
  await rejected(env, 'GIS_DELIVERY_PATH')
  await rm(join(env.root, 'chart.svg'))
  await symlink(tmpdir(), join(env.root, 'linked-dir'))
  env.bundle = run([['map.statistics.chart', [['linked-dir/chart.svg', svg]]]])
  await rejected(env, 'GIS_DELIVERY_PATH')
  env.bundle = run([['map.statistics.chart', files]])
  await writeFile(join(env.root, 'chart.svg'), '')
  await rejected(env, 'GIS_DELIVERY_FILE_LIMIT')
  await writeFile(join(env.root, 'chart.svg'), svg)
  env.settings.maxSourceBytes = svg.length - 1
  await rejected(env, 'GIS_DELIVERY_OPERATION_LIMIT')
  env.bundle = run([['map.statistics.chart', Array.from({ length: 129 }, (_, index) => ['chart-' + index + '.svg', svg])]])
  await rejected(env, 'GIS_DELIVERY_DAG_FILE_COUNT')
})

test('refuses non-completed runs, forged receipts, changed files and malformed publication formats', async t => {
  const env = await workspace(t, [['map.statistics.chart', [['chart.svg', svg]]]])
  const original = env.bundle
  env.bundle = { ...original, state: 'running' }
  await assert.rejects(exportEngineeringDelivery(env.context, env.settings, env.request), { code: 'DAG_RUN_INCOMPLETE' })
  await assert.rejects(lstat(env.destination), { code: 'ENOENT' })
  const [step] = original.receipts
  env.bundle = { ...original, receipts: [{ ...step, inputDigest: sha('replacement') }] }
  await rejected(env, 'DAG_RECEIPT_INVALID')
  assert.equal(env.reads, 0)
  env.bundle = original
  await writeFile(join(env.root, 'chart.svg'), Buffer.alloc(svg.length, 32))
  await rejected(env, 'GIS_DELIVERY_DAG_ARTIFACT_MISMATCH')
  for (const [path, bytes] of [
    ['chart.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path></svg>')],
    ['chart.pdf', Buffer.from('%PDF-1.4\n%%EOF')],
    ['chart.png', png.subarray(0, png.length - 12)],
    ['stats.json', Buffer.from('{"broken":' + ' '.repeat(65536) + '}')],
  ]) {
    env.bundle = run([['map.statistics.chart', [[path, bytes]]]])
    await writeFile(join(env.root, path), bytes)
    await rejected(env, 'GIS_DELIVERY_ZIP_INVALID')
  }
})

test('refuses a changed completed run after ZIP readback and before publication', async t => {
  const env = await workspace(t, [['map.statistics.chart', [['chart.svg', svg]]]])
  await writeFile(join(env.root, 'chart.svg'), svg)
  const original = env.request.host.exportRunReceipts
  env.request.host.exportRunReceipts = (...args) => {
    if (env.loads === 2) env.bundle = { ...env.bundle, revision: 2 }
    return original(...args)
  }
  await rejected(env, 'GIS_DELIVERY_DAG_RUN_CHANGED')
  assert.equal(env.loads, 3)
  assert.equal(env.reads, 2)
})
