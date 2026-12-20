/** Shared publication documents, scheduler sealing and real ZIP worker transaction fixture. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, link, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'

const sha = data => createHash('sha256').update(data).digest('hex')

function pngChunk(name, data = Buffer.alloc(0)) {
  const bytes = Buffer.concat([Buffer.from(name), data])
  const size = Buffer.alloc(4)
  const checksum = Buffer.alloc(4)
  size.writeUInt32BE(data.length)
  checksum.writeUInt32BE(crc32(bytes))
  return Buffer.concat([size, bytes, checksum])
}

export const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
  pngChunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))), pngChunk('IEND'),
])
export const svg = Buffer.from([
  '<?xml version="1.0" encoding="utf-8" standalone="no"?>',
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">',
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><path d="M 0,0 L 10,10"/></svg>',
].join('\n'))

export function pdf() {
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

export function seal({ receiptDigest: _previous, ...step }) {
  const canonical = JSON.stringify(step, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)
  return { ...step, receiptDigest: sha(canonical) }
}

// Keep broker capacity and OS sandbox availability out of the ZIP unit tests.
export async function workerTransaction(spec, signal, inspect) {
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
    spec.beforePublish?.()
    await link(archive, join(spec.root, spec.destination.path))
    return value
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export function unzip(path) {
  const data = execFileSync('python3', ['-I', '-B', '-c', [
    'import base64, json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    '    print(json.dumps({name: base64.b64encode(archive.read(name)).decode() for name in archive.namelist()}))',
  ].join('\n'), path], { encoding: 'utf8' })
  return new Map(Object.entries(JSON.parse(data)).map(([name, bytes]) => [name, Buffer.from(bytes, 'base64')]))
}
