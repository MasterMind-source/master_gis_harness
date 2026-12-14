import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { mutateProfile, profileState } from '../src/profile-mutation.ts'

test('profile mutation preserves native outcomes and independently verifies saved state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gis-profile-outcomes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bundle = '@fixture/bundle-one'
  const manifest = bundles => ({ name: 'fixture', private: true, dsh: { profile: { bundles } } })
  const patchPath = join(dir, 'cordis.patch.yml')
  const file = join(dir, 'package.json')
  const profileContext = { dir, home: dir, name: 'fixture', patchPath, overlays: [] }
  for (const application of ['applied', 'restart-required', 'overridden', 'failed', 'cancelled']) {
    await writeFile(file, JSON.stringify(manifest([])))
    const commits = !['failed', 'cancelled'].includes(application)
    const ctx = { profileContext, pluginManager: {
      async setBundleEnabled(target, enabled) {
        assert.equal(target, bundle)
        assert.equal(enabled, true)
        if (commits) await writeFile(file, JSON.stringify(manifest([bundle])))
        return { target, enabled, application, stage: 'enable', changed: commits }
      },
    } }
    const before = profileState(ctx)
    const receipt = await mutateProfile(ctx, bundle, true, before, new AbortController().signal)
    assert.equal(receipt.application, application)
    assert.equal(receipt.native.application, application)
    assert.equal(receipt.beforeDigest, before.digest)
    assert.equal(receipt.afterDigest, commits ? receipt.expectedDigest : before.digest)
  }
})
