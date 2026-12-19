/** Exercise the actual registry and the adapter's Python profile reader. */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { AssetRegistry } from '../../asset-registry/src/registry.ts'

const run = promisify(execFile)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const path = (file, root) => fileURLToPath(new URL(file, root))
const parse = async (file) => JSON.parse(await readFile(file, 'utf8'))
const signal = new AbortController().signal

async function unseal(directory) {
  await chmod(directory, 0o700)
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (item.isDirectory()) await unseal(join(directory, item.name))
  }
}

export async function profileFixture(t, url, changed, exercise) {
  const folder = await mkdtemp(path('./.profile-test-', url))
  t.after(async () => {
    await unseal(folder)
    await rm(folder, { force: true, recursive: true })
  })
  const root = join(folder, 'registry')
  const registry = new AssetRegistry(root)
  const { builtinSettings, builtinAssetSnapshotDigest, selectProfile } = await import(new URL('../src/profiles.ts', url))
  const raw = await readFile(path('../src/dataset-profile.json', url))
  const builtin = JSON.parse(raw)
  const custom = { ...builtin, settings: { ...builtin.settings, ...changed } }
  const resolver = path('../../asset-registry/host/resolver.py', url)
  const verify = async (stage) => {
    const { stdout } = await run('python3', ['-IB', '-c',
      'import json, sys; from pathlib import Path; sys.path.insert(0, sys.argv[1]); '
        + '\nfrom profile_worker import ProfileRefusal, select_profile'
        + '\ntry: print(json.dumps(select_profile(Path(sys.argv[2]))))'
        + '\nexcept ProfileRefusal as error: print(error)', path('../src', url), stage])
    return stdout.startsWith('{') ? JSON.parse(stdout) : stdout.trim()
  }
  const stage = async (name, selected) => {
    const dest = join(folder, name)
    await mkdir(dest)
    await selected.stage(dest)
    return dest
  }
  const install = async (version, document, packId = 'sensor') => {
    const sourceDirectory = await mkdtemp(join(folder, 'source-'))
    await writeFile(join(sourceDirectory, 'custom.json'), JSON.stringify(document))
    const pack = await registry.installPack({
      packId, version, kind: 'dataset-profile', sourceDirectory, files: ['custom.json'],
    })
    const { assetSnapshotDigest } = await registry.activatePack(pack.packId, pack.packDigest)
    return { profileId: 'custom', profilePack: pack.packId, assetSnapshotDigest }
  }
  const select = async (input = {}) => selectProfile(input, root, signal)
  const baseline = await select()
  assert.deepEqual(baseline.settings, builtinSettings)
  assert.deepEqual(baseline.settings, builtin.settings)
  assert.equal(baseline.evidence, undefined)
  assert.equal(builtinAssetSnapshotDigest, sha(raw))
  const baseStage = await stage('builtin', baseline)
  assert.deepEqual(await verify(baseStage), builtin.settings)
  await assert.rejects(select({ assetSnapshotDigest: '0'.repeat(64) }), { code: 'ASSET_SNAPSHOT_DRIFT' })

  const executable = await mkdtemp(join(folder, 'executable-'))
  await writeFile(join(executable, 'custom.py'), 'print(1)')
  await assert.rejects(registry.installPack({
    packId: 'invalid', version: '1', kind: 'dataset-profile', sourceDirectory: executable, files: ['custom.py'],
  }), { code: 'UNSUPPORTED_FILE' })

  const pin = await install('1', custom)
  const hot = await select(pin)
  assert.deepEqual(hot.settings, custom.settings)
  assert.deepEqual(hot.evidence, { ...pin, profileSha256: sha(JSON.stringify(custom)) })
  assert.notDeepEqual(hot.settings, builtinSettings)
  await assert.rejects(select({ ...pin, profilePack: 'other' }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(select({ ...pin, profileId: '../custom' }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  await assert.rejects(select({ ...pin, assetSnapshotDigest: '0'.repeat(64) }), { code: 'ASSET_SNAPSHOT_DRIFT' })
  const customStage = await stage('custom', hot)
  assert.deepEqual(await verify(customStage), custom.settings)
  await exercise?.({ root, folder, pin, builtinSettings, customSettings: hot.settings })

  const ticketPath = join(customStage, 'profile-ticket.json')
  const ticket = await parse(ticketPath)
  await chmod(ticketPath, 0o600)
  await writeFile(ticketPath, JSON.stringify({ ...ticket, profileSha256: '0'.repeat(64) }))
  assert.equal(await verify(customStage), 'ASSET_SNAPSHOT_DRIFT')
  await writeFile(ticketPath, JSON.stringify({ ...ticket, assetSnapshotDigest: '0'.repeat(64) }))
  assert.equal(await verify(customStage), 'ASSET_SNAPSHOT_DRIFT')
  await writeFile(ticketPath, JSON.stringify(ticket))
  const profilePath = join('snapshots', pin.assetSnapshotDigest, 'assets', pin.profilePack, 'custom.json')
  const stagedProfile = join(customStage, 'profile-registry', profilePath)
  await chmod(stagedProfile, 0o600)
  await writeFile(stagedProfile, JSON.stringify(builtin))
  assert.equal(await verify(customStage), 'ASSET_SNAPSHOT_DRIFT')

  const parameter = Object.keys(custom.settings)[0]
  const undeclared = { ...custom, settings: { ...custom.settings, executable: 'console.log(1)' } }
  const program = { ...custom, settings: { ...custom.settings, [parameter]: 'console.log(1)' } }
  const reserved = { ...custom, settings: { ...custom.settings, ['__proto__']: { ignored: true } } }
  for (const [index, document] of [undeclared, program, reserved].entries()) {
    const invalidPin = await install(String(index + 2), document)
    await assert.rejects(select(invalidPin), { code: 'INVALID_PROFILE' })
    const digest = invalidPin.assetSnapshotDigest
    const badStage = join(folder, 'invalid-' + index)
    const rootPath = join('snapshots', digest)
    const assetPath = join(rootPath, 'assets', invalidPin.profilePack, 'custom.json')
    const registryStage = join(badStage, 'profile-registry')
    await mkdir(join(registryStage, rootPath, 'assets', invalidPin.profilePack), { recursive: true })
    await copyFile(join(root, rootPath, 'snapshot.json'), join(registryStage, rootPath, 'snapshot.json'))
    await copyFile(join(root, assetPath), join(registryStage, assetPath))
    await copyFile(resolver, join(badStage, 'resolver.py'))
    await writeFile(join(badStage, 'profile-ticket.json'), JSON.stringify({
      ...ticket, ...invalidPin, profileSha256: sha(JSON.stringify(document)),
    }))
    assert.equal(await verify(badStage), 'INVALID_PROFILE')
  }
  assert.deepEqual((await select(pin)).settings, custom.settings)
  await chmod(join(root, profilePath), 0o600)
  await writeFile(join(root, profilePath), JSON.stringify(builtin))
  await assert.rejects(select(pin), { code: 'ASSET_SNAPSHOT_DRIFT' })
}

export async function pythonDomainCheck(url, settings, source) {
  const bootstrap = [
    'import json, runpy, sys',
    'from pathlib import Path',
    'worker = Path(sys.argv[1])',
    'settings = json.loads(sys.argv[2])',
    'read_text = Path.read_text',
    'def deployment_file(path, *args, **kwargs):',
    '    if path == Path("/app/backend-profile.json"):',
    '        path = worker.with_name("backend-profile.json")',
    '    return read_text(path, *args, **kwargs)',
    'Path.read_text = deployment_file',
    'backend = runpy.run_path(str(worker))',
    'Path.read_text = read_text',
    source,
  ].join('\n')
  const { stdout } = await run('python3', ['-IB', '-c', bootstrap, path('../src/backend.py', url), JSON.stringify(settings)])
  return JSON.parse(stdout)
}
