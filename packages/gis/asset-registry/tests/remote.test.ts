import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { validateTypertManifest } from '@deepseek-ai/dsh-typert-loader'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { TYPERT } from '../lib/typert.host.js'
import remote from '../lib/typert.remote-client.js'
import type {} from '../src/index.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'gis-asset-test': { kind: 'gis-asset-test' }
  }
}

void test('generated Asset Registry Remote exposes only eight operations and uses the durable registry', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'gis-asset-remote-'))
  const root = join(parent, 'registry')
  const importRoot = join(parent, 'imports')
  const sourceDirectory = 'staged'
  const file = 'marks.svg'
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    async function unseal(path: string): Promise<void> {
      await chmod(path, 0o700)
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (entry.isDirectory()) await unseal(join(path, entry.name))
      }
    }
    await unseal(parent)
    await rm(parent, { recursive: true })
  })
  await mkdir(join(importRoot, sourceDirectory), { recursive: true })
  const staged = join(importRoot, sourceDirectory, file)
  await writeFile(staged, '<svg><script/></svg>')
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(Gateway)
  await ctx.plugin(Loader)
  Object.assign(ctx.loader.builtins, { include: Include, tools: Tools, systemPrompt: SystemPrompt })
  ctx.effect(() => ctx.typert.register(validateTypertManifest('@deepseek-ai/dsh-gis-asset-registry', TYPERT)))
  const filePath = join(parent, 'cordis.yml')
  await writeFile(filePath, JSON.stringify([
    { id: 'prompt', name: 'cordis:systemPrompt' },
    { id: 'tools', name: 'cordis:tools' },
    { id: 'assets', name: new URL('../src/index.ts', import.meta.url).href, config: { root, importRoot } },
  ]))
  const composition = await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(filePath).href } })
  await ctx.loader.await()

  const namespace = 'gisAssetRegistry'
  const peer = new Peer(ctx, { principal: { kind: 'owner' } })
  const methodNames = [
    'activatePack', 'deactivatePack', 'inspectPack', 'installPack', 'listInventory', 'rollbackSnapshot', 'uninstallPack', 'verifySnapshot',
  ]
  assert.deepEqual(Object.keys(remote.methods).sort(), methodNames.map(method => `${namespace}/${method}`))
  const invoke = (method: string, args: Readonly<Record<string, unknown>> = {}): Promise<unknown> =>
    ctx.typertGateway.invoke({ peer, namespace, method, args, signal: peer.signal })

  const ungranted = new Peer(ctx, { principal: { kind: 'gis-asset-test' } })
  await assert.rejects(ctx.typertGateway.invoke({
    peer: ungranted, namespace, method: 'listInventory', args: {}, signal: ungranted.signal,
  }), { code: 'remote-access/denied' })
  await assert.rejects(invoke('install', {}))
  await assert.rejects(invoke('installPack', { input: { files: file } }))
  const input = { packId: 'regional', version: '1', kind: 'symbol-pack', sourceDirectory, files: [file] }
  assert.partialDeepStrictEqual(await invoke('installPack', { input: { ...input, sourceDirectory: '../staged' } }),
    { ok: false, code: 'INVALID_PATH' })
  assert.partialDeepStrictEqual(await invoke('installPack', { input }), { ok: false, code: 'FORBIDDEN_XML', path: file })
  assert.partialDeepStrictEqual(await invoke('listInventory'), { ok: true, value: { generation: 0, packs: [], history: [] } })

  await writeFile(staged, '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>')
  assert.partialDeepStrictEqual(await invoke('installPack', { input }), { ok: true, value: { packId: 'regional', fileCount: 1 } })
  const [installed] = await ctx.gisAssetRegistry.registry.listPacks()
  assert.ok(installed)
  const { packId, packDigest } = installed
  assert.partialDeepStrictEqual(await invoke('activatePack', { packId, selector: packDigest }), { ok: true, value: { generation: 1 } })
  const active = await ctx.gisAssetRegistry.registry.getActiveSnapshot()
  assert.deepEqual(await invoke('verifySnapshot', { digest: active.assetSnapshotDigest }),
    { ok: true, value: { assetSnapshotDigest: active.assetSnapshotDigest, activePackCount: 1 } })
  assert.partialDeepStrictEqual(await invoke('deactivatePack', { packId, expectedDigest: 'f'.repeat(64) }),
    { ok: false, code: 'STALE_PACK' })
  await assert.rejects(invoke('uninstallPack', { packId, packDigest, forceDeactivate: 'true' }))
  assert.partialDeepStrictEqual(await invoke('uninstallPack', { packId, packDigest, forceDeactivate: false }),
    { ok: false, code: 'ACTIVE_PACK' })
  assert.partialDeepStrictEqual(await invoke('deactivatePack', { packId, expectedDigest: packDigest }),
    { ok: true, value: { generation: 2 } })
  assert.deepEqual(await invoke('rollbackSnapshot', { target: active.assetSnapshotDigest }),
    { ok: true, value: { assetSnapshotDigest: active.assetSnapshotDigest, generation: 3 } })
  assert.deepEqual(await invoke('uninstallPack', { packId, packDigest, forceDeactivate: true }),
    { ok: true, value: { removed: true } })
  const final = await invoke('listInventory')
  const { snapshot, history } = await ctx.gisAssetRegistry.registry.inventory(50)
  assert.equal(snapshot.generation, 4)
  assert.deepEqual(history.map(row => row.generation), [3, 2, 1, 0])
  assert.deepEqual(final, { ok: true, value: { generation: 4, assetSnapshotDigest: snapshot.assetSnapshotDigest, history, packs: [] } })
  assert.partialDeepStrictEqual(await invoke('rollbackSnapshot', { target: 1 }), { ok: true, value: { generation: 5 } })
  assert.partialDeepStrictEqual(await invoke('listInventory'), { ok: true, value: {
    packs: [{ packId, version: '1', packDigest, kind: 'symbol-pack', fileCount: 1, active: true, installed: false }],
  } })

  const fiber = ctx.loader.resolve(`${composition}:assets`).fiber
  assert.ok(fiber)
  await fiber.dispose()
  await assert.rejects(invoke('listInventory'))
})
