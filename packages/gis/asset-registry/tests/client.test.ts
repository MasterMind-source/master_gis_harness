import assert from 'node:assert/strict'
import { test } from 'node:test'
import { manifestFromLines, rollbackTarget, runAssetAction, type AssetRemote } from '../lib/types/client/actions.js'
import type {} from '../lib/typert.remote-client.js'

void test('manifest entries and rollback targets retain their exact identifiers', () => {
  assert.deepEqual(manifestFromLines({
    packId: 'regional', version: '2', sourceDirectory: 'staged', kind: 'symbol-pack',
  }, 'marks.svg\r\n  \r\nsets/hydro.svg\n'), {
    packId: 'regional', version: '2', sourceDirectory: 'staged', kind: 'symbol-pack',
    files: ['marks.svg', 'sets/hydro.svg'],
  })
  assert.equal(rollbackTarget('0'), 0)
  assert.equal(rollbackTarget('12'), 12)
  assert.equal(rollbackTarget('9'.repeat(64)), '9'.repeat(64))
  for (const invalid of ['', '1.2', '-1', '01', '9007199254740992', 'F'.repeat(64)]) {
    assert.equal(rollbackTarget(invalid), undefined)
  }
})

void test('mutations refresh after refusal and uncertain transport; verification keeps the pinned digest', async () => {
  const calls: unknown[] = []
  const assetSnapshotDigest = 'a'.repeat(64)
  const packDigest = 'b'.repeat(64)
  const summary = { generation: 4, assetSnapshotDigest }
  const inventory = { ...summary, packs: [], history: [] }
  const remote: AssetRemote = {
    inspectPack: async () => assert.fail('The asset lifecycle action requested pack inspection'),
    listInventory: async () => {
      calls.push('list')
      return { ok: true, value: { ok: true, value: inventory } }
    },
    uninstallPack: async (...args) => {
      calls.push(args)
      return { ok: true, value: { ok: false, code: 'ACTIVE_PACK', message: 'Deactivate the pack first.' } }
    },
    activatePack: async () => { throw new Error('Disconnected') },
    deactivatePack: async () => ({ ok: true, value: { ok: true, value: summary } }),
    installPack: async input => ({ ok: true, value: { ok: true, value: { ...input, packDigest, fileCount: 1 } } }),
    rollbackSnapshot: async (target) => {
      calls.push(target)
      return { ok: true, value: { ok: true, value: summary } }
    },
    verifySnapshot: async (digest) => {
      calls.push(digest)
      return { ok: true, value: { ok: true, value: { assetSnapshotDigest: digest, activePackCount: 0 } } }
    },
  }
  const uninstall = await runAssetAction(remote, { kind: 'uninstall', packId: 'regional', packDigest, force: false })
  assert.deepEqual(calls.splice(0), [['regional', packDigest, false], 'list'])
  assert.deepEqual(uninstall, { kind: 'change', result: { ok: false, code: 'ACTIVE_PACK', message: 'Deactivate the pack first.' },
    inventory: { ok: true, value: inventory } })

  const activate = await runAssetAction(remote, { kind: 'activate', packId: 'regional', packDigest })
  assert.deepEqual(activate, { kind: 'change', result: { ok: false, code: 'TRANSPORT' }, inventory: { ok: true, value: inventory } })
  assert.deepEqual(calls.splice(0), ['list'])

  const rollback = await runAssetAction(remote, { kind: 'rollback', target: 0 })
  assert.equal(rollback.kind, 'change')
  assert.deepEqual(calls.splice(0), [0, 'list'])

  const verified = await runAssetAction(remote, { kind: 'verify', digest: assetSnapshotDigest })
  assert.deepEqual(verified, { kind: 'verify', result: { ok: true, value: { assetSnapshotDigest, activePackCount: 0 } } })
  assert.deepEqual(calls, [assetSnapshotDigest])
})
