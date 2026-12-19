import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AssetRegistry } from '@deepseek-ai/dsh-gis-asset-registry'

const signal = new AbortController().signal
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const encode = value => JSON.stringify(value) + '\n'
const pack = 'application-profile'
const id = 'regional-profile'
const profileName = id + '.json'
const python = `
import json, sys
from pathlib import Path
from runpy import run_path
worker = run_path(sys.argv[1])
try:
    out = worker["select_profile"](sys.stdin, Path(sys.argv[2]), Path(sys.argv[3]))
except worker["ProfileRefusal"] as error:
    out = {"error": str(error)}
print(json.dumps(out, allow_nan=False))
`

async function area(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'gis-profile-test-'))
  t.after(async () => {
    async function unseal(path) {
      await chmod(path, 0o700)
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await unseal(join(path, entry.name))
      }
    }
    await unseal(directory)
    await rm(directory, { recursive: true, force: true })
  })
  return directory
}

async function replace(path, value) {
  await chmod(path, 0o600)
  await writeFile(path, value)
}

/**
 * Exercise each app's production host selection and Python worker reader.
 * @param {string} url - URL of the application's test module.
 * @param {(profile: object) => object} customize - One supported dataset change.
 * @param {(profile: object) => object} invalid - One unsafe value in a declared field.
 */
export function profileTests(url, customize, invalid) {
  const src = new URL('../src/', url)
  const builtinFile = fileURLToPath(new URL('backend-profile.json', src))
  const worker = fileURLToPath(new URL('profile_worker.py', src))
  const backend = fileURLToPath(new URL('backend.py', src))
  const read = async () => {
    const bytes = await readFile(builtinFile)
    return { bytes, original: JSON.parse(bytes), ...await import(new URL('profiles.ts', src).href) }
  }
  const pythonRead = (stage, ticket) => JSON.parse(execFileSync('python3', ['-IBc', python, worker, stage, builtinFile],
    { encoding: 'utf8', input: encode(ticket) }))

  async function registryFixture(t) {
    const directory = await area(t)
    const root = join(directory, 'registry')
    const importRoot = join(directory, 'import')
    await mkdir(importRoot)
    const registry = new AssetRegistry(root)
    const empty = await registry.getActiveSnapshot()
    async function activate(profile, filename = profileName) {
      const sourceDirectory = await mkdtemp(join(importRoot, 'pack-'))
      await writeFile(join(sourceDirectory, filename), encode(profile))
      const kind = 'dataset-profile'
      const version = String((await registry.listPacks()).length + 1)
      const installed = await registry.installPack({ packId: pack, version, sourceDirectory, files: [filename], kind })
      const activated = await registry.activatePack(installed.packId, installed.packDigest)
      return { profileId: id, profilePack: pack, assetSnapshotDigest: activated.assetSnapshotDigest }
    }
    return { directory, root, registry, empty, activate }
  }

  void test('default profile preserves bundled values and uses the same deterministic pin on both sides', async (t) => {
    const { bytes, original, selectProfile } = await read()
    const stage = await area(t)
    const profile = await selectProfile({}, undefined, signal)
    await profile.stage(stage, signal)
    const { ticket } = profile
    assert.equal(ticket.profileSha256, sha(bytes))
    assert.equal(ticket.profileId, 'builtin')
    assert.equal(profile.evidence, undefined)
    assert.deepEqual(profile.profile, original)
    assert.deepEqual(pythonRead(stage, ticket), original)
    const explicit = await selectProfile({ assetSnapshotDigest: ticket.assetSnapshotDigest }, undefined, signal)
    assert.equal(explicit.evidence?.assetSnapshotDigest, ticket.assetSnapshotDigest)
    assert.equal(explicit.evidence?.profileSha256, sha(bytes))
  })

  void test('an installed pack remains pinned across activation changes and detects host and worker drift', async (t) => {
    const { original, selectProfile } = await read()
    const { directory, root, registry, empty, activate } = await registryFixture(t)
    const custom = customize(original)
    assert.notDeepEqual(custom, original)
    const choice = await activate(custom)
    await registry.rollback(empty.assetSnapshotDigest)
    const selected = await selectProfile(choice, root, signal)
    assert.deepEqual(selected.profile, custom)
    assert.deepEqual(selected.evidence, { ...choice, profileSha256: sha(encode(custom)) })
    const stage = join(directory, 'stage')
    await mkdir(stage)
    await selected.stage(stage, signal)
    assert.deepEqual(pythonRead(stage, selected.ticket), custom)
    const mismatch = { ...choice, assetSnapshotDigest: empty.assetSnapshotDigest }
    await assert.rejects(selectProfile(mismatch, root, signal), { code: 'ASSET_SNAPSHOT_DRIFT' })
    await assert.rejects(selectProfile({ ...choice, profilePack: 'other-pack' }, root, signal), { code: 'ASSET_SNAPSHOT_DRIFT' })
    const file = join('snapshots', choice.assetSnapshotDigest, 'assets', pack, profileName)
    await replace(join(root, file), encode(original))
    await assert.rejects(selectProfile(choice, root, signal), { code: 'ASSET_SNAPSHOT_DRIFT' })
    const stagedProfile = join(stage, 'profile-registry', file)
    await replace(stagedProfile, encode(original))
    assert.deepEqual(pythonRead(stage, selected.ticket), { error: 'ASSET_SNAPSHOT_DRIFT' })
    await replace(stagedProfile, encode(custom))
    const mismatchedTicket = { ...selected.ticket, assetSnapshotDigest: mismatch.assetSnapshotDigest }
    assert.deepEqual(pythonRead(stage, mismatchedTicket), { error: 'ASSET_SNAPSHOT_DRIFT' })
    const resolver = join(stage, 'asset_snapshot_resolver.py')
    await replace(resolver, 'raise SystemExit("Loader bytes must be verified before import")')
    assert.deepEqual(pythonRead(stage, selected.ticket), { error: 'ASSET_SNAPSHOT_DRIFT' })
  })

  void test('the production worker refuses a missing profile pin before backend probing', () => {
    const stdout = execFileSync('python3', ['-IB', backend, '--probe'], { encoding: 'utf8', input: '{}' })
    assert.deepEqual(JSON.parse(stdout), { status: 'error', code: 'ASSET_SNAPSHOT_DRIFT' })
  })

  void test('pack installation and both consumers refuse executable or undeclared profile data', async (t) => {
    const { original, selectProfile } = await read()
    const { directory, root, activate } = await registryFixture(t)
    await assert.rejects(activate(original, 'application.py'), { code: 'UNSUPPORTED_FILE' })
    const custom = customize(original)
    const allowed = await activate(custom)
    const selected = await selectProfile(allowed, root, signal)
    const stage = join(directory, 'stage')
    await mkdir(stage)
    await selected.stage(stage, signal)
    const { ticket } = selected
    for (const rejected of [{ ...custom, script: 'import os' }, invalid(custom)]) {
      const choice = await activate(rejected)
      await assert.rejects(selectProfile(choice, root, signal), { code: 'INVALID_PROFILE' })
      const snapshot = choice.assetSnapshotDigest
      const base = join(stage, 'profile-registry', 'snapshots', snapshot)
      const files = join(base, 'assets', pack)
      await mkdir(files, { recursive: true })
      await writeFile(join(base, 'snapshot.json'), await readFile(join(root, 'snapshots', snapshot, 'snapshot.json')))
      await writeFile(join(files, profileName), encode(rejected))
      const rejectedTicket = { ...ticket, ...choice, profileSha256: sha(encode(rejected)) }
      assert.deepEqual(pythonRead(stage, rejectedTicket), { error: 'INVALID_PROFILE' })
    }
    await assert.rejects(selectProfile({ ...allowed, profileId: '../regional-profile' }, root, signal), { code: 'ASSET_SNAPSHOT_DRIFT' })
    assert.deepEqual(pythonRead(stage, { ...ticket, profilePack: '../application-profile' }), { error: 'ASSET_SNAPSHOT_DRIFT' })
  })
}
