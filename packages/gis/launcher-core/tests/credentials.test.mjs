/** Deterministic process-boundary tests. The native OS stores are replaced by pipe fixtures. */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { credentials, credentialStatus, initializeCredential, requireCredential, windowsTarget } from '../src/credentials.ts'

const key = String.raw`fixture-"quote"'single'\slash;$x`
const platforms = [
  { platform: 'linux', backend: 'secret-service', file: '/usr/bin/secret-tool', missing: 1 },
  { platform: 'darwin', backend: 'keychain', file: '/signed/runtime/python3', missing: 20 },
  { platform: 'win32', backend: 'credential-manager', file: 'C:\\SignedRuntime\\python.exe', missing: 20 },
]

function fixture(spec, ...steps) {
  const calls = []
  let pythonCalls = 0
  return {
    calls,
    get pythonCalls() { return pythonCalls },
    host: {
      platform: spec.platform,
      python() {
        pythonCalls++
        return spec.file
      },
      spawn(file, args, options) {
        const step = steps[calls.length]
        assert.ok(step, 'unexpected helper invocation')
        const call = { file, args, options, input: '', killed: null }
        calls.push(call)

        const child = new EventEmitter()
        child.stdin = options.stdio[0] === 'pipe' ? new PassThrough() : null
        child.stdout = options.stdio[1] === 'pipe' ? new PassThrough() : null
        child.stderr = options.stdio[2] === 'pipe' ? new PassThrough() : null
        child.kill = signal => {
          call.killed = signal
          return true
        }
        child.stdin?.on('data', chunk => { call.input += chunk.toString('utf8') })
        function finish() {
          if (step.spawnError) child.emit('error', step.spawnError)
          if (step.stdinError) child.stdin.emit('error', step.stdinError)
          child.stdout?.end(step.stdout)
          child.stderr?.end(step.stderr)
          child.emit('close', step.code === undefined ? 0 : step.code)
        }
        if (child.stdin) child.stdin.once('finish', finish)
        else queueMicrotask(finish)
        return child
      },
    },
  }
}

const configured = backend => ({ status: 'configured', backend, remediation: null })

for (const spec of platforms) {
  test(`${spec.backend} sets up over stdin, verifies exact readback, and shares its entry with runtime lookup`, async () => {
    const store = fixture(spec, {}, { stdout: key }, { stdout: key }, { stdout: key })
    assert.deepEqual(await initializeCredential(key, store.host), configured(spec.backend))
    assert.deepEqual(await credentialStatus(store.host), configured(spec.backend))
    assert.equal(await requireCredential(credentials(false, store.host), 'deepseek-chat'), key)
    assert.equal(store.calls.length, 4)
    const [write, read, statusRead, runtimeRead] = store.calls
    assert.deepEqual(statusRead.args, read.args)
    assert.deepEqual(runtimeRead.args, read.args)
    assert.equal(write.input, key)
    assert.equal(read.input, '')
    assert.deepEqual(write.options.stdio, ['pipe', 'ignore', 'ignore'])
    assert.deepEqual(read.options.stdio, ['ignore', 'pipe', 'pipe'])
    for (const call of store.calls) {
      assert.equal(call.file, spec.file)
      assert.equal(call.args.some(arg => arg.includes(key)), false)
      assert.equal(JSON.stringify(call.options).includes(key), false)
      assert.equal(call.options.shell, undefined)
      assert.equal(call.options.windowsHide, true)
    }
    if (spec.platform === 'linux') {
      const entry = ['service', 'gis-launcher-core', 'account', 'deepseek']
      assert.deepEqual(write.args, ['store', '--label=GIS Launcher (DeepSeek)', ...entry])
      assert.deepEqual(read.args, ['lookup', ...entry])
      assert.equal(store.pythonCalls, 0)
    } else {
      for (const call of [write, read]) assert.deepEqual(call.args.slice(0, 4), ['-I', '-B', '-S', '-c'])
      assert.equal(write.args[4], read.args[4])
      assert.equal(store.pythonCalls, 3)
      if (spec.platform === 'darwin') {
        assert.match(write.args[4], /\/System\/Library\/Frameworks\/Security\.framework\/Security/u)
        assert.match(write.args[4], /SecKeychainAddGenericPassword/u)
        assert.match(write.args[4], /SecKeychainItemModifyAttributesAndData/u)
        assert.deepEqual(write.args.slice(5), ['write', 'gis-launcher-core', 'deepseek'])
        assert.deepEqual(read.args.slice(5), ['read', 'gis-launcher-core', 'deepseek'])
      } else {
        assert.match(write.args[4], /CredWriteW/u)
        assert.match(read.args[4], /CredReadW/u)
        assert.match(read.args[4], /CredFree/u)
        assert.deepEqual(write.args.slice(5), ['write', windowsTarget])
        assert.deepEqual(read.args.slice(5), ['read', windowsTarget])
      }
    }
  })

  test(`${spec.backend} distinguishes a missing entry from an unavailable store`, async () => {
    const store = fixture(spec, { code: spec.missing }, { code: 1, stderr: key })
    const missing = await credentialStatus(store.host)
    assert.deepEqual(missing, {
      status: 'missing', backend: spec.backend, remediation: 'Enter the DeepSeek API key using the native launcher setup.',
    })
    const unavailable = await credentialStatus(store.host)
    assert.equal(unavailable.status, 'backend-unavailable')
    assert.equal(unavailable.backend, spec.backend)
    assert.ok(unavailable.remediation)
    assert.equal(JSON.stringify(unavailable).includes(key), false)
  })

  test(`${spec.backend} rejects a different key returned after a successful write`, async () => {
    const different = key.slice(1)
    const store = fixture(spec, {}, { stdout: different })
    const result = await initializeCredential(key, store.host)
    assert.equal(result.status, 'verification-failed')
    assert.equal(result.backend, spec.backend)
    assert.match(result.remediation, /credential store/u)
    assert.equal(JSON.stringify(result).includes(different), false)
    assert.equal(store.calls.length, 2)
  })
}

test('a missing system executable fails closed even with ambient credentials', async t => {
  const ambient = { DEEPSEEK_API_KEY: key, GIS_LAUNCHER_ENV_FILE: 'fixture-env-file' }
  for (const [name, value] of Object.entries(ambient)) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    })
  }

  const failure = { code: -2, spawnError: Object.assign(new Error(key), { code: 'ENOENT' }) }
  const store = fixture(platforms[0], failure, failure, failure)
  assert.equal((await initializeCredential(key, store.host)).status, 'backend-unavailable')
  assert.equal((await credentialStatus(store.host)).status, 'backend-unavailable')
  await assert.rejects(credentials(false, store.host)('deepseek-chat'), error => {
    assert.equal(error.code, 'CREDENTIAL_UNAVAILABLE')
    assert.equal(error.status, 503)
    assert.equal(error.cause, undefined)
    assert.equal(String(error.stack).includes(key), false)
    assert.equal(JSON.stringify(error).includes(key), false)
    return true
  })
  assert.equal(store.calls.length, 3)
  for (const call of store.calls) {
    assert.equal(call.file, '/usr/bin/secret-tool')
    assert.equal(call.options.env.DEEPSEEK_API_KEY, undefined)
    assert.equal(call.options.env.GIS_LAUNCHER_ENV_FILE, undefined)
  }
})

for (const spec of platforms.slice(1)) {
  test(`${spec.backend} refuses setup or lookup when trusted Python is unavailable`, async () => {
    const store = fixture(spec)
    store.host.python = () => { throw new Error(key) }
    for (const result of [await initializeCredential(key, store.host), await credentialStatus(store.host)]) {
      assert.equal(result.status, 'backend-unavailable')
      assert.match(result.remediation, /trusted launcher Python/u)
      assert.equal(JSON.stringify(result).includes(key), false)
    }
    assert.equal(store.calls.length, 0)
  })
}

test('write failures do not perform readback, including a failed stdin pipe', async () => {
  const store = fixture(platforms[0], { code: 1, stdout: key, stderr: key }, { stdinError: new Error(key) })
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await initializeCredential(key, store.host)
    assert.equal(result.status, 'backend-unavailable')
    assert.equal(JSON.stringify(result).includes(key), false)
  }
  assert.deepEqual(store.calls.map(call => call.args[0]), ['store', 'store'])
})

test('readback with missing, malformed, oversized, or failed output never confirms setup', async () => {
  const badResults = [
    { code: 1 },
    { stdout: key + '\n' },
    { stdout: Buffer.from([0xff]) },
    { stdout: 'a'.repeat(4097) },
    { code: 1, stdout: key, stderr: key },
    { code: null, stdout: key },
  ]
  for (const read of badResults) {
    const store = fixture(platforms[0], {}, read)
    assert.equal((await initializeCredential(key, store.host)).status, 'verification-failed')
    assert.equal(store.calls.length, 2)
    if (read.stdout?.length > 4096) assert.equal(store.calls[1].killed, 'SIGKILL')
  }
})

test('status rejects unusable stored values without returning their content', async () => {
  const store = fixture(platforms[0], {}, { stdout: key + ' ' })
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await credentialStatus(store.host)
    assert.equal(result.status, 'verification-failed')
    assert.equal(JSON.stringify(result).includes(key), false)
  }
})

test('invalid input and unsupported platforms never launch a helper', async () => {
  const linux = fixture(platforms[0])
  const windows = fixture(platforms[2])
  for (const input of ['', key + '\n', 'with space', String.fromCharCode(0), 'a'.repeat(4097)]) {
    assert.equal((await initializeCredential(input, linux.host)).status, 'invalid-input')
  }
  assert.equal((await initializeCredential('a'.repeat(1281), windows.host)).status, 'invalid-input')
  const other = fixture({ platform: 'freebsd' })
  const result = await initializeCredential(key, other.host)
  assert.equal(result.status, 'backend-unavailable')
  assert.equal(result.backend, null)
  assert.deepEqual(await credentialStatus(other.host), result)
  assert.equal(linux.calls.length + windows.calls.length + other.calls.length, 0)
})
