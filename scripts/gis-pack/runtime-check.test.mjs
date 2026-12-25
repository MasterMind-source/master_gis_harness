/** Exercise the optional check from the independently built signing tool. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fixture, run, signer } from '../../packages/gis/launcher-core/tests/release-fixture.mjs'

const pack = 'gis-pack-vector-data'
const pkg = '@deepseek-ai/dsh-gis-vector-fixture'
const manifest = 'gis-release-manifest.v2.json'

test('opt-in signing compares runtime bytes without executing staged JS or Python', t => {
  const { root, source, marker } = fixture(t)
  const trusted = join(root, 'trusted')
  run(signer, 'test-build', trusted)
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  const runtime = join(source, 'runtime')
  for (const [i, path] of ['core/agent-loop', 'gis/launcher-core', 'gis/bundle-manifest', 'bundle/gis-core'].entries()) {
    writeFileSync(join(runtime, 'packages', path, 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/fixture-' + i, version: '1.0.0' }))
  }
  const target = join(runtime, 'packages/gis/vector-fixture')
  mkdirSync(join(target, 'lib'), { recursive: true })
  const module = join(target, 'lib/index.js')
  const js = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed JS')\n`
  const python = `from pathlib import Path\nPath(${JSON.stringify(marker)}).write_text('executed Python')\n`
  writeFileSync(join(runtime, 'packages/gis/bundle-manifest/compile.mjs'), js)
  for (const file of ['business.py', 'probe.py']) writeFileSync(join(runtime, 'scripts/gis-pack', file), python)
  writeFileSync(join(target, 'lib/worker.py'), python)
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0', main: './lib/index.js' }))
  writeFileSync(module, js)
  execFileSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-B', '-S', '-c', `
import hashlib, io, json, sys, tarfile
from pathlib import Path
stage, package = map(Path, sys.argv[1:3])
pack_id, name = sys.argv[3:5]

def encode(data):
    return (json.dumps(data, separators=(',', ':'), sort_keys=True) + '\\n').encode()

def digest(data):
    return hashlib.sha256(data).hexdigest()

def add(archive, path, data):
    entry = tarfile.TarInfo(path)
    entry.size = len(data)
    archive.addfile(entry, io.BytesIO(data))

buffer = io.BytesIO()
with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
    for path in ('package.json', 'lib/index.js', 'lib/worker.py'):
        add(archive, 'package/' + path, (package / path).read_bytes())
payload = buffer.getvalue()
path = 'packages/dsh-gis-vector-fixture-1.0.0.tgz'
pack = dict(formatVersion=3, manifestVersion=5, type='gis-composition', id=pack_id, version='1.0.0',
            composition={}, packages=[dict(name=name, version='1.0.0', tarball=path, sha256=digest(payload))],
            profiles=[], skills=[], payload={path: digest(payload)})
archive_path = stage / 'balanced' / (pack_id + '.dspack')
with tarfile.open(archive_path, mode='w:') as archive:
    add(archive, 'manifest.json', encode(pack))
    add(archive, path, payload)
(stage / 'balanced/sha256.json').write_bytes(encode({pack_id: digest(archive_path.read_bytes())}))
`, source, target, pack, pkg])

  writeFileSync(module, 'export {}\n')
  assert.throws(() => run(tool, 'test-sign', source, '--check-runtime'), error => {
    assert.match(error.stderr, /Installed package mismatch for @deepseek-ai\/dsh-gis-vector-fixture package\/lib\/index\.js/u)
    return true
  })
  assert.equal(existsSync(join(source, manifest)), false)
  assert.equal(existsSync(join(source, manifest + '.sig')), false)
  assert.equal(existsSync(marker), false)

  writeFileSync(module, js)
  run(tool, 'test-sign', source, '--check-runtime')
  assert.equal(existsSync(join(source, manifest + '.sig')), true)
  assert.equal(existsSync(marker), false)
  assert.match(run(tool, 'test-verify', source), /^[a-f0-9]{64}$/u)
})
