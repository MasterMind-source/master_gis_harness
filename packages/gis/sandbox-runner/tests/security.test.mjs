/** Process-level failure and cleanup checks with a real namespace and a controlled OCI CLI. */
import { test } from 'node:test'
import './isolated-broker.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { SandboxError, withSandbox } from '../src/index.ts'

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'gis-security-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'source'), 'original')
  return {
    root, worker: join(import.meta.dirname, 'worker.py'),
    inputs: [{ path: 'source', name: 'data', maxBytes: 1024 }],
    inputBytes: 1024, outputBytes: 1048576, stdoutBytes: 1024,
    destination: { path: 'published', files: ['first', 'second'], directory: true },
  }
}

function clean(root) {
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('.gis-task-')), [])
  assert(!existsSync(join(root, 'published')))
}

async function until(check) {
  const deadline = Date.now() + 7000
  while (!check()) {
    assert(Date.now() < deadline, 'barrier deadline')
    await pause(10)
  }
}

for (const action of ['kill', 'exit', 'missing', 'extra', 'link', 'flood']) {
  test('no partial publication after ' + action, async t => {
    const spec = setup(t)
    await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), job => job.run({ action })),
      { code: { kill: 'PROCESS_FAILED', exit: 'PROCESS_FAILED', missing: 'OUTPUT_QC_FAILED',
        extra: 'BUDGET_EXCEEDED', link: 'PATH_DENIED', flood: 'OUTPUT_LIMIT' }[action] })
    clean(spec.root)
  })
}

test('worker diagnostics survive cleanup and cannot impersonate a Host refusal', async t => {
  const spec = setup(t)
  const diagnostic = { code: 'CRS_MISMATCH', phase: 'input', reason: 'MISMATCH', fieldRole: 'crs' }
  for (const error of [diagnostic, { ...diagnostic, code: 'CLEANUP_FAILED' }, { ...diagnostic, message: '/secret' }]) {
    await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), job => job.run({ action: 'diagnostic', error })),
      failure => {
        assert.ok(failure instanceof SandboxError)
        assert.equal(failure.code, error === diagnostic ? diagnostic.code : 'PROCESS_FAILED')
        assert.deepEqual(failure.diagnostic, error === diagnostic ? diagnostic : undefined)
        assert.doesNotMatch(failure.message, /Traceback|secret/)
        return true
      })
    clean(spec.root)
  }
})

test('consumer rejects altered private bytes before starting the worker', async t => {
  const spec = setup(t)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    const file = join(job.input, 'data')
    chmodSync(file, 0o600)
    writeFileSync(file, 'altered')
    await job.run({})
  }), { code: 'INPUT_CHANGED' })
  clean(spec.root)
})

test('replacement during execution leaves the pinned copy unchanged and vetoes publication', async t => {
  const spec = setup(t)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    const pending = job.run({ action: 'wait' })
    await until(() => existsSync(join(job.output, 'first')))
    renameSync(join(spec.root, 'source'), join(spec.root, 'old'))
    writeFileSync(join(spec.root, 'source'), 'modified')
    assert.equal(readFileSync(join(job.input, 'data'), 'utf8'), 'original')
    writeFileSync(join(job.output, 'resume'), 'go')
    await pending
  }), { code: 'INPUT_CHANGED' })
  clean(spec.root)
})

test('an output contender wins without replacement even when its directory is empty', async t => {
  const spec = setup(t)
  const path = join(spec.root, 'published')
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    await job.run({})
    mkdirSync(path)
  }), { code: 'OUTPUT_EXISTS' })
  assert.deepEqual(readdirSync(path), [])
})

test('post-QC output mutation is refused', async t => {
  const spec = setup(t)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    await job.run({})
    writeFileSync(join(job.output, 'first'), 'altered')
  }), { code: 'OUTPUT_CHANGED' })
  clean(spec.root)
})

for (const reason of ['cancel', 'timeout']) {
  test('mid-run ' + reason + ' joins cleanup', async t => {
    const spec = setup(t)
    const controller = new AbortController()
    let stoppedAt, pid, name
    const signal = reason === 'cancel' ? controller.signal : AbortSignal.timeout(1500)
    await assert.rejects(withSandbox(spec, signal, async job => {
      const pending = job.run({ action: 'hang' })
      await until(() => existsSync(join(job.output, 'first')))
      name = readdirSync(spec.root).find(entry => entry.startsWith('.gis-task-')).slice(1)
      if (process.env.GIS_SANDBOX_MODE === 'L1_OCI') {
        pid = Number(execFileSync('docker', ['inspect', '--format={{.State.Pid}}', name]))
      } else {
        const helper = /^\/proc\/(\d+)\/fd\//.exec(job.output)[1]
        pid = Number(readFileSync('/proc/' + helper + '/task/' + helper + '/children', 'utf8').trim())
      }
      assert(pid > 1 && existsSync('/proc/' + pid))
      stoppedAt = performance.now()
      if (reason === 'cancel') controller.abort()
      await pending
    }), { code: 'CANCELLED' })
    assert(!existsSync('/proc/' + pid))
    if (process.env.GIS_SANDBOX_MODE === 'L1_OCI') {
      assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', 'name=' + name], { encoding: 'utf8' }), '')
    }
    if (reason === 'cancel') console.log(JSON.stringify({ cancellationMs: Math.ceil(performance.now() - stoppedAt), pid }))
    clean(spec.root)
  })
}

test('SIGKILL of the Node owner closes the control pipe and reaps staging', async t => {
  const spec = setup(t)
  const source = `import { withSandbox } from '${new URL('../src/index.ts', import.meta.url)}'
    await withSandbox(${JSON.stringify(spec)}, AbortSignal.timeout(15000), job => job.run({ action: 'hang' }))`
  const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', source])
  const closed = once(child, 'close')
  t.after(async () => { child.kill('SIGKILL'); await closed })
  await until(() => readdirSync(spec.root).some(name => existsSync(join(spec.root, name, 'output/first'))))
  child.kill('SIGKILL')
  assert.equal((await closed)[1], 'SIGKILL')
  await until(() => !readdirSync(spec.root).some(name => name.startsWith('.gis-task-')))
  clean(spec.root)
})

for (const action of ['oom', 'kill', 'cancel']) {
  test('OCI CLI lifecycle removes the named container on ' + action, async t => {
    const spec = setup(t)
    const saved = ['GIS_SANDBOX_MODE', 'GIS_OCI_ENGINE', 'PATH'].map(key => [key, process.env[key]])
    t.after(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    process.env.GIS_SANDBOX_MODE = 'L1_OCI'
    process.env.GIS_OCI_ENGINE = 'docker'
    process.env.PATH = spec.root + ':' + process.env.PATH
    const marker = join(spec.root, 'container')
    writeFileSync(join(spec.root, 'docker'), `#!/usr/bin/python3
from pathlib import Path
import sys, os, signal, time
marker = Path(__file__).with_name('container')
if sys.argv[1:3] == ['context', 'inspect']:
    print('unix:///run/gis-test-engine.sock')
    sys.exit(0)
assert sys.argv.pop(1) == '--host=unix:///run/gis-test-engine.sock'
command = sys.argv[1]
if command == 'create':
    marker.write_text(sys.argv[sys.argv.index('--name') + 1])
else:
    assert marker.read_text() == sys.argv[-1]
    if command == 'start':
        marker.with_name('started').touch()
        if '${action}' == 'cancel': time.sleep(30)
        if '${action}' == 'kill': os.kill(os.getpid(), signal.SIGKILL)
    elif command == 'inspect':
        print('{"OOMKilled":true,"ExitCode":0,"Running":false}')
    elif command == 'rm':
        assert '-f' in sys.argv
        marker.unlink()
    else:
        sys.exit(1)
`, { mode: 0o700 })
    const controller = new AbortController()
    await assert.rejects(withSandbox(spec, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), async job => {
      const pending = job.run({})
      if (action === 'cancel') {
        await until(() => existsSync(join(spec.root, 'started')))
        controller.abort()
      }
      await pending
    }), { code: action === 'cancel' ? 'CANCELLED' : 'PROCESS_FAILED' })
    assert(existsSync(join(spec.root, 'started')))
    assert(!existsSync(marker))
    clean(spec.root)
  })
}

test('SIGKILL of the host helper triggers identity-checked recovery by the Node owner', async t => {
  const spec = setup(t)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    const pending = job.run({ action: 'hang' })
    await until(() => existsSync(join(job.output, 'first')))
    const pid = /^\/proc\/(\d+)\/fd\//.exec(job.output)
    assert(pid)
    process.kill(Number(pid[1]), 'SIGKILL')
    await pending
  }), { code: 'OUTCOME_UNKNOWN' })
  clean(spec.root)
})

test('renaming the destination parent cannot redirect the group commit', async t => {
  const spec = setup(t)
  const parent = join(spec.root, 'runs')
  const old = join(spec.root, 'old')
  mkdirSync(parent)
  spec.destination.path = 'runs/published'
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    await job.run({})
    renameSync(parent, old)
    mkdirSync(parent)
  }), { code: 'PATH_CHANGED' })
  assert.deepEqual(readdirSync(parent), [])
  assert.deepEqual(readdirSync(old), [])
})

test('a rejected receipt vetoes otherwise complete output', async t => {
  const spec = setup(t)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    await job.run({})
    throw new Error('QC rejected')
  }), /QC rejected/)
  clean(spec.root)
})

test('read-only recheck rejects modified output before QC runs', async t => {
  const spec = setup(t)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    await job.run({})
    writeFileSync(join(job.output, 'first'), 'modified')
    await job.run({})
  }), { code: 'INPUT_CHANGED' })
  clean(spec.root)
})

test('generated inputs cannot exceed the combined snapshot budget', async t => {
  const spec = setup(t)
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(5000), async job => {
    await job.prepare('addition', Buffer.alloc(spec.inputBytes))
  }), { code: 'BUDGET_EXCEEDED' })
  clean(spec.root)
})

test('active GeoPackage WAL writer exposes only committed rows to the worker', async t => {
  const spec = setup(t)
  execFileSync('/usr/bin/python3', ['-I', '-B', join(import.meta.dirname, 'fixtures.py')], { cwd: spec.root })
  const file = join(spec.root, 'polygon.gpkg')
  const writer = new DatabaseSync(file)
  t.after(() => writer.close())
  writer.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE samples(value INTEGER);
    INSERT INTO samples VALUES (42);
    BEGIN IMMEDIATE;
    INSERT INTO samples VALUES (99);
  `)
  assert(existsSync(file + '-wal') && writer.isTransaction)
  spec.inputBytes = 2 ** 20
  spec.inputs = [{ path: 'polygon.gpkg', name: 'data', maxBytes: spec.inputBytes }]
  const result = await withSandbox(spec, AbortSignal.timeout(10000), job => job.run({}))
  assert(writer.isTransaction)
  const published = join(spec.root, 'published/first')
  assert.equal(createHash('sha256').update(readFileSync(published)).digest('hex'), result.outputs.first.sha256)
  const copy = new DatabaseSync(published, { readOnly: true })
  try {
    assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(copy.prepare('SELECT label FROM features').get().label, 'sample')
    assert.deepEqual(copy.prepare('SELECT value FROM samples').all().map(row => row.value), [42])
  } finally {
    copy.close()
  }
  writer.exec('ROLLBACK')
  assert.equal(writer.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(readdirSync(spec.root).filter(name => name.startsWith('.gis-task-')), [])
})

test('exclusive SQLite writer vetoes publication before compute', async t => {
  const spec = setup(t)
  const writer = new DatabaseSync(join(spec.root, 'busy.gpkg'))
  t.after(() => writer.close())
  writer.exec('CREATE TABLE samples(value INTEGER); BEGIN EXCLUSIVE; INSERT INTO samples VALUES (99)')
  spec.inputBytes = 2 ** 20
  spec.inputs = [{ path: 'busy.gpkg', name: 'data', maxBytes: spec.inputBytes }]
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(10000), job => job.run({})), { code: 'INPUT_BUSY' })
  writer.exec('ROLLBACK')
  assert.equal(writer.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  clean(spec.root)
})

test('forced termination after the first staged write leaves no worker, container or publication', async t => {
  const spec = setup(t)
  const docker = process.env.GIS_SANDBOX_MODE === 'L1_OCI'
  let pid, name
  await assert.rejects(withSandbox(spec, AbortSignal.timeout(15000), async job => {
    const pending = job.run({ action: 'hang' })
    await until(() => existsSync(join(job.output, 'first')))
    name = readdirSync(spec.root).find(entry => entry.startsWith('.gis-task-')).slice(1)
    if (docker) {
      pid = Number(execFileSync('docker', ['inspect', '--format={{.State.Pid}}', name]))
      assert(pid > 1)
      execFileSync('docker', ['kill', '--signal=KILL', name])
    } else {
      const helper = /^\/proc\/(\d+)\/fd\//.exec(job.output)[1]
      const children = readFileSync('/proc/' + helper + '/task/' + helper + '/children', 'utf8').trim()
      assert.match(children, /^\d+$/)
      pid = Number(children)
      assert.equal(readFileSync('/proc/' + pid + '/comm', 'utf8').trim(), 'bwrap')
      process.kill(pid, 'SIGKILL')
    }
    await pending
  }), { code: 'PROCESS_FAILED' })
  assert(!existsSync('/proc/' + pid))
  if (docker) assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', 'name=' + name], { encoding: 'utf8' }), '')
  clean(spec.root)
})
