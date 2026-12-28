import { Context, FiberState } from '@deepseek-ai/cordis'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import { SessionStore, type Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'
import type { GisContentInventory } from '../src/types.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'content-test-guest': { kind: 'content-test-guest' }
  }
}

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })

const fakeSecret = 'fixture-credential-4165'
const privatePath = '/private/workbench/customer-a'
const digest = 'a'.repeat(64)
const lib = 'raster.algebra'
const source = SessionId('source')
const other = SessionId('other')
const calls = [
  ['listContent', {}],
  ['inspectContent', { domain: 'grants', id: 'geoai' }],
  ['setActiveTools', { tools: [lib] }],
  ['rescanSkills', {}],
  ['setConnectorState', { connectorId: 'mcp:desktop', action: 'reconnect' }],
] as const

const modelPolicy = Object.freeze(['allowed'])
const userPolicy = Object.freeze(['allowed', 'user-only'])

async function setup({ geoaiMounted = true, devAuthorized = false, geoaiCpu, mode = 'native', backendReady = true, capabilities }: {
  geoaiMounted?: boolean
  devAuthorized?: boolean
  geoaiCpu?: { status: 'blocked' | 'degraded'; reasonCode: string }
  mode?: 'native' | 'oci'
  backendReady?: boolean
  capabilities?: GisContentInventory['doctor']['capabilities']
} = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(Gateway)
  await ctx.plugin(SessionStore)
  await ctx.plugin({ apply })
  const first = ctx.sessions.create(source, { meta: { cwd: privatePath } })
  const second = ctx.sessions.create(other, { meta: { cwd: '/private/workbench/customer-b' } })
  const firstAgent = { session: first, id: first.id, ctx,
    model: { current: () => ({ provider: 'test', model: 'test' }) },
    runMaintenance: vi.fn((job: (signal: AbortSignal) => Promise<unknown>) => job(new AbortController().signal)) }
  const agents = new Map([[source, firstAgent]])
  ctx.provide('agents', agents)
  const configs = [
    { options: { id: 'gis-context-bridge' }, fiber: { state: FiberState.ACTIVE, effectiveConfig: {
      profile: 'gis-core', enabledPacks: ['gis-pack-foundation'], packRevision: digest,
      bundleVersion: '1.0.0', deferredTools: [lib], doctorSnapshot: privatePath + '/doctor.json',
    } } },
    { options: { id: 'preset-gis-core' }, fiber: { state: FiberState.ACTIVE, effectiveConfig: {
      id: 'gis-core', plugins: [{ id: 'tool-skill', config: {
        modelSkillAllowlist: modelPolicy, userSkillAllowlist: userPolicy,
      } }],
    } } },
  ]
  ctx.provide('loader', { entries: () => configs })
  const readSnapshot = vi.fn((): GisContentInventory['libTools'] => ({ requested: [lib], mounted: [], admitted: [] }))
  ctx.provide('gisThematicActivation', { readSnapshot })
  ctx.provide('gisPluginCatalog', { runtimeAggregate: vi.fn(async () => ({ sources: { installation: { value: [
    { id: 'gis-agent-context', loader: 'active', packageResolution: 'resolvable' },
  ] } } })) })
  const dispose = vi.fn()
  const execute = vi.fn(async ({ calls }: { calls: readonly { name: string; arguments: string }[] }) => {
    const call = calls[0]
    if (call?.name === 'gis_set_active_tools') {
      const { names } = JSON.parse(call.arguments) as { names: unknown }
      return { results: [{ result: { isError: false, value: { status: 'STAGED', active: names } } }] }
    }
    return { results: [{ result: { isError: false, value: {
      status: 'OK', backendReady, mode, snapshotRef: fakeSecret, runtimeCapabilities: capabilities ?? {
        core_vector_table: { status: 'ready', reasonCode: 'READY', affectedPacks: ['gis-pack-foundation'], host: privatePath },
        qgis_cartography: { status: 'blocked', reasonCode: privatePath, affectedPacks: [privatePath] },
        ...(geoaiCpu && { geoai_cpu: { ...geoaiCpu, affectedPacks: ['gis-pack-geoai-dev'] } }),
      },
    } } }] }
  })
  ctx.provide('tools', {
    executable: (name: string, agent: object) => name !== 'gis_author_trial' || (devAuthorized && agent === firstAgent)
      ? {} : undefined,
    resolve: async () => ({ dispose }), execute,
  })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write', workspaceRoot: privatePath }) })
  const listInventory = vi.fn(async () => ({ ok: true, value: { assetSnapshotDigest: digest, packs: [
    { packId: 'regional', version: '1', kind: 'symbol-pack', packDigest: digest, installed: true, active: false, path: privatePath },
    { packId: privatePath, version: '1', kind: 'recipe', packDigest: digest, installed: true, active: true },
  ] } }))
  ctx.provide('gisAssetRegistry', { listInventory })
  const discovered = (['active', 'blocked', 'shadowed', 'invalid', 'discovered'] as const).map(state => ({
    path: privatePath + '/' + state, name: state === 'invalid' ? privatePath : state, state,
    reason: state === 'blocked' ? 'ALLOWLIST' : undefined,
    whitelist: state === 'invalid' ? null : { model: state === 'blocked' ? 'blocked' : 'allowed', user: 'allowed', key: fakeSecret },
  }))
  const diagnostics = vi.fn(async () => ({ root: 'skills', complete: true, discovered }))
  const rescan = vi.fn(async () => ({ root: 'skills', complete: true, discovered: [discovered[0]] }))
  const serviceFor = vi.fn((agent, name) =>
    agent === firstAgent && name === 'skillFilesystem' ? { diagnostics, rescan } : undefined)
  ctx.provide('agentPresets', { composedPreset: () => 'gis-core', serviceFor })
  const listExtensions = vi.fn(async () => [{
    extensionId: 'watershed', displayName: privatePath, source: 'authored', trustDomain: 'local-authoring',
    snapshotId: 'signed-snapshot', installed: true, ready: false, enabled: true, mounted: false, revoked: true,
    createdAt: '2026-01-01T00:00:00.000Z', approvedAt: '2026-01-02T00:00:00.000Z', key: fakeSecret,
  }])
  ctx.provide('gisAgentPluginCreation', { listExtensions })
  const connector = { connectorId: 'mcp:desktop', serverName: privatePath, kind: 'qgis-desktop-mcp',
    state: 'connected', generation: 1, registeredToolCount: 3, errorCode: null, credentials: fakeSecret }
  const readStatus = vi.fn((session: Session) => session === first ? [connector] : [])
  const setConnectorState = vi.fn(async (session: Session, id: string, action: string) => {
    if (session !== first || id !== connector.connectorId) throw new Error(privatePath + ' ' + fakeSecret)
    return { ...connector, state: action === 'disconnect' ? 'disconnected' : 'connected', generation: 2,
      registeredToolCount: action === 'disconnect' ? 0 : 3 }
  })
  ctx.provide('mcpConnectors', { readStatus, setConnectorState })
  const grantStatus = vi.fn((session: Session) => ({
    geoai: session === first ? { active: true, capabilityTier: 'geoai_cpu', token: fakeSecret, script: privatePath }
      : { active: false, capabilityTier: null },
    dev: { active: false, capabilityTier: null, nonce: fakeSecret },
  }))
  if (geoaiMounted) {
    ctx.provide('gisGeoaiReview', { grantStatus: (session: Session) => grantStatus(session === first ? second : session) })
    ctx.provide('gisPluginActivation', {
      serviceFor: (agent: object, service: string) =>
        agent === firstAgent && service === 'gisGeoaiReview' ? { grantStatus } : undefined,
    })
  }
  const owner = new Peer(ctx, { principal: { kind: 'owner' } })
  const guest = new Peer(ctx, { principal: { kind: 'content-test-guest' } })
  const invoke = (method: string, args: Readonly<Record<string, unknown>> = {}, sessionId = source, peer = owner) =>
    ctx.typertGateway.invoke({ peer, namespace: 'gisContentCenter', method, args: { sessionId, ...args } })
  return { ctx, first, second, firstAgent, agents, owner, guest, invoke, execute, dispose, listInventory, listExtensions,
    readSnapshot, diagnostics, rescan, serviceFor, readStatus, setConnectorState, grantStatus }
}

describe('GIS content center Host', () => {
  it('projects all six owner domains, deployment observations and independent states without private fields', async () => {
    const host = await setup()
    const result = await host.invoke('listContent')
    const packs: unknown = expect.arrayContaining([expect.objectContaining({ id: 'gis-pack-foundation', effectTiming: 'instance-restart' })])
    const skillRows = ['active', 'shadowed', 'blocked', 'invalid', 'discovered'].map((status): unknown =>
      expect.objectContaining({ status, source: 'workspace', effectTiming: 'instant-hot' }))
    const skills: unknown = expect.arrayContaining(skillRows)
    expect(result).toMatchObject({
      packRevision: digest, bundleVersion: '1.0.0',
      catalog: { core: { entries: 30 }, lib: { entries: 88 }, cloud: { entries: 2 } },
      libTools: { requested: [lib], mounted: [], admitted: [] },
      doctor: { ready: true, mode: 'native', capabilities: {
        core_vector_table: { status: 'ready', reasonCode: 'READY', affectedPacks: ['gis-pack-foundation'] },
        qgis_cartography: { status: 'blocked', reasonCode: 'UNKNOWN', affectedPacks: [] },
      } },
      packs,
      assets: [{ label: 'regional', assetSnapshotDigest: digest, states: { installed: true, ready: true, enabled: false },
        inspectPack: { endpoint: 'gisAssetRegistry/inspectPack', packId: 'regional', selector: digest } }],
      skills,
      extensions: [{ id: 'watershed', label: 'watershed', trustDomain: 'local-authoring', snapshotId: 'signed-snapshot',
        approvedAt: '2026-01-02T00:00:00.000Z', states: { installed: true, ready: false, enabled: true, mounted: false, revoked: true } }],
      connectors: [{ id: 'mcp:desktop', kind: 'qgis-desktop-mcp', status: 'connected', generation: 1 }],
      grants: [{ id: 'geoai', active: true, capabilityTier: 'geoai_cpu' },
        { id: 'dev', active: false, effectTiming: 'launcher-restart' }],
      unavailable: [],
    })
    const payload = JSON.stringify(result)
    for (const fragment of [privatePath, fakeSecret, '"token"', '"script"', '"nonce"', '"key"', '"credentials"']) {
      expect(payload).not.toContain(fragment)
    }
    expect(host.diagnostics).toHaveBeenCalledWith({ modelSkillAllowlist: modelPolicy, userSkillAllowlist: userPolicy })
    expect(host.grantStatus).toHaveBeenCalledWith(host.first)
    expect(host.readStatus).toHaveBeenCalledWith(host.first)
    expect(host.readSnapshot).toHaveBeenCalledWith(host.firstAgent)
    expect(host.listExtensions).toHaveBeenCalledWith(host.firstAgent)
    expect(host.dispose).toHaveBeenCalledOnce()
  })

  it('retains neutral Doctor tiers and keeps the foundation pack ready', async () => {
    const capabilities = {
      core_vector_table: { status: 'ready', reasonCode: 'READY', affectedPacks: ['gis-pack-foundation'] },
      oci_sandbox: { status: 'not-applicable', reasonCode: 'OCI_NOT_PROBED', affectedPacks: [] },
      geoai_cpu: { status: 'not-applicable', reasonCode: 'PACK_NOT_SELECTED', affectedPacks: [] },
    } as const
    const host = await setup({ capabilities })
    host.readSnapshot.mockReturnValue({ requested: [], mounted: ['geoai.run_python'], admitted: [] })
    const result = await host.invoke('listContent') as GisContentInventory
    expect(result.doctor).toEqual({ ready: true, mode: 'native', capabilities })
    expect(result.packs.find(row => row.id === 'gis-pack-foundation')).toMatchObject({ health: 'ready', degradedReason: null })
    expect(result.packs.find(row => row.id === 'gis-geoai-lab')).toMatchObject({ health: 'unknown', degradedReason: null })
  })

  it.each([
    ['native', 'core_vector_table', 'SANDBOX_UNAVAILABLE'],
    ['native', 'core_vector_table', 'CORE_RUNTIME_UNAVAILABLE'],
    ['oci', 'oci_sandbox', 'OCI_NOT_PROBED'],
  ] as const)('retains a blocked %s tier %s with %s in pack health', async (mode, tier, reasonCode) => {
    const capabilities = { [tier]: { status: 'blocked' as const, reasonCode, affectedPacks: ['gis-pack-foundation'] } }
    const host = await setup({ mode, backendReady: false, capabilities })
    const result = await host.invoke('listContent') as GisContentInventory
    expect(result.doctor).toEqual({ ready: false, mode, capabilities })
    expect(result.packs.find(row => row.id === 'gis-pack-foundation')).toMatchObject({ health: 'blocked', degradedReason: reasonCode,
      states: { ready: false } })
  })

  it('inspects only the selected domain with a bounded pointer to the existing Assets UI', async () => {
    const host = await setup()
    const result = await host.invoke('inspectContent', { domain: 'assets', id: `regional:${digest}` })
    expect(result).toMatchObject({ domain: 'assets', packDigest: digest,
      inspectPack: { endpoint: 'gisAssetRegistry/inspectPack', selector: digest } })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(4097)
    expect(host.listExtensions).not.toHaveBeenCalled()
    expect(host.execute).not.toHaveBeenCalled()
    await expect(host.invoke('inspectContent', { domain: 'assets', id: 'absent' })).resolves.toBeNull()
    await expect(host.invoke('inspectContent', { domain: 'assets', id: privatePath }))
      .rejects.toMatchObject({ code: 'gis-content-center/invalid-selection' })
  })

  it('lists and inspects the scoped developer grant without a GeoAI review service', async () => {
    const host = await setup({ geoaiMounted: false, devAuthorized: true })
    const dev = { id: 'dev', active: true, capabilityTier: 'dev_authoring', effectTiming: 'launcher-restart' }
    await expect(host.invoke('listContent')).resolves.toMatchObject({ grants: [dev] })
    await expect(host.invoke('inspectContent', { domain: 'grants', id: 'dev' })).resolves.toMatchObject(dev)
    await expect(host.invoke('listContent', {}, other)).resolves.toMatchObject({ grants: [] })
    expect(host.grantStatus).not.toHaveBeenCalled()
  })

  it.each([
    ['blocked', 'CPU_RUNTIME_UNAVAILABLE', 'CPU_RUNTIME_UNAVAILABLE'],
    ['degraded', privatePath, 'UNKNOWN'],
  ] as const)('projects %s Doctor CPU health on the mounted GeoAI Lab', async (status, reasonCode, degradedReason) => {
    const host = await setup({ geoaiCpu: { status, reasonCode } })
    host.readSnapshot.mockReturnValue({ requested: ['geoai.run_python'], mounted: ['geoai.run_python'], admitted: [] })
    const lab = { id: 'gis-geoai-lab', health: status, degradedReason, states: { mounted: true, ready: false } }
    const result = await host.invoke('listContent') as GisContentInventory
    expect(result.doctor).toMatchObject({ ready: true, capabilities: { geoai_cpu: { status, reasonCode: degradedReason } } })
    expect(result.packs.find(row => row.id === lab.id)).toMatchObject(lab)
    expect(JSON.stringify(result)).not.toContain(privatePath)
    await expect(host.invoke('inspectContent', { domain: 'packs', id: lab.id })).resolves.toMatchObject(lab)
  })

  it('uses the native Lib selector during maintenance, rejects non-Lib names and allows clearing', async () => {
    const host = await setup()
    await expect(host.invoke('setActiveTools', { tools: ['shell'] }))
      .rejects.toMatchObject({ code: 'gis-content-center/invalid-selection' })
    expect(host.execute).not.toHaveBeenCalled()
    await expect(host.invoke('setActiveTools', { tools: [lib] })).resolves.toEqual({ requested: [lib], effectTiming: 'next-turn' })
    await expect(host.invoke('setActiveTools', { tools: [] })).resolves.toEqual({ requested: [], effectTiming: 'next-turn' })
    expect(host.firstAgent.runMaintenance).toHaveBeenCalledTimes(2)
    const invocations = host.execute.mock.calls.map(([batch]) => batch.calls.map((call) => {
      const args: unknown = JSON.parse(call.arguments)
      return [call.name, args]
    }))
    expect(invocations)
      .toEqual([[['gis_set_active_tools', { names: [lib] }]], [['gis_set_active_tools', { names: [] }]]])
    expect(host.dispose).toHaveBeenCalledTimes(2)
  })

  it('rescans through the bound skill provider using the existing allowlists', async () => {
    const host = await setup()
    await expect(host.invoke('rescanSkills')).resolves.toMatchObject({
      complete: true, degradedReason: null, skills: [{ status: 'active', whitelist: { model: 'allowed', user: 'allowed' } }],
    })
    expect(host.serviceFor).toHaveBeenCalledWith(host.firstAgent, 'skillFilesystem')
    expect(host.rescan).toHaveBeenCalledExactlyOnceWith({ modelSkillAllowlist: modelPolicy, userSkillAllowlist: userPolicy })
    expect(modelPolicy).toEqual(['allowed'])
    expect(userPolicy).toEqual(['allowed', 'user-only'])
    expect(host.diagnostics).not.toHaveBeenCalled()
  })

  it('delegates both connector actions to the owning Session and refuses cross-session control', async () => {
    const host = await setup()
    for (const [action, status] of [['disconnect', 'disconnected'], ['reconnect', 'connected']]) {
      await expect(host.invoke('setConnectorState', { connectorId: 'mcp:desktop', action }))
        .resolves.toMatchObject({ status, generation: 2 })
      expect(host.setConnectorState).toHaveBeenLastCalledWith(host.first, 'mcp:desktop', action)
    }
    await expect(host.invoke('listContent', {}, other)).resolves.toMatchObject({
      connectors: [], extensions: [], skills: [], grants: [{ active: false }, { active: false }],
    })
    await expect(host.invoke('setConnectorState', { connectorId: 'mcp:desktop', action: 'reconnect' }, other))
      .rejects.toMatchObject({ code: 'gis-content-center/operation-unavailable',
        message: 'The connector state could not be confirmed. Refresh the Session inventory.' })
    expect(host.setConnectorState).toHaveBeenCalledTimes(2)
    host.setConnectorState.mockRejectedValueOnce(new Error(`${fakeSecret} ${privatePath}`))
    await expect(host.invoke('setConnectorState', { connectorId: 'mcp:desktop', action: 'reconnect' }))
      .rejects.toMatchObject({ code: 'gis-content-center/operation-unavailable',
        message: 'The connector state could not be confirmed. Refresh the Session inventory.' })
  })

  it.each(calls)('refuses guest, absent invocation and cold Session access to %s', async (method, args) => {
    const host = await setup()
    await expect(host.invoke(method, args, source, host.guest)).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(host.invoke(method, args, SessionId('cold')))
      .rejects.toMatchObject({ code: 'gis-content-center/session-unavailable' })
    host.ctx.remoteAccess.registerPolicy('content-test-guest', {
      bindings: () => [
        { role: { name: 'test:broad-session', resource: 'session', actions: [`gisContentCenter/${method}`] },
          resource: { kind: 'session', id: source } },
      ],
    })
    await expect(host.invoke(method, args, source, host.guest))
      .rejects.toMatchObject({ code: 'gis-content-center/session-unavailable' })
    await expect(host.invoke(method, args, other, host.guest)).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(Reflect.apply(host.ctx.gisContentCenter[method], host.ctx.gisContentCenter, [source]))
      .rejects.toMatchObject({ code: 'gis-content-center/session-unavailable' })
    expect(host.listInventory).not.toHaveBeenCalled()
    expect(host.execute).not.toHaveBeenCalled()
    expect(host.rescan).not.toHaveBeenCalled()
    expect(host.setConnectorState).not.toHaveBeenCalled()
  })

  it('withdraws results if the owning Agent closes while the inventory is in flight', async () => {
    const host = await setup()
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof host.listInventory>>>()
    const started = Promise.withResolvers<undefined>()
    host.listInventory.mockImplementationOnce(() => {
      started.resolve(undefined)
      return pending.promise
    })
    const read = host.invoke('listContent')
    await started.promise
    host.agents.delete(source)
    pending.resolve({ ok: true, value: { packs: [], assetSnapshotDigest: digest } })
    await expect(read).rejects.toMatchObject({ code: 'gis-content-center/session-unavailable' })
  })

  it('exposes no extension or grant writer and contains source errors', async () => {
    const host = await setup()
    await expect(host.invoke('manageExtension')).rejects.toBeDefined()
    await expect(host.invoke('issueGrant')).rejects.toBeDefined()
    host.listExtensions.mockRejectedValueOnce(new Error(`${fakeSecret} ${privatePath}`))
    await expect(host.invoke('listContent')).resolves.toMatchObject({ extensions: [], unavailable: ['extensions'] })
    host.listInventory.mockRejectedValueOnce(new Error(`${fakeSecret} ${privatePath}`))
    await expect(host.invoke('inspectContent', { domain: 'assets', id: 'regional' })).rejects.toMatchObject({
      code: 'gis-content-center/operation-unavailable',
      message: 'Could not inspect the selected item. Refresh the GIS inventory.',
    })
  })
})
