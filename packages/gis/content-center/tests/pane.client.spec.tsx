// @vitest-environment jsdom
import { Context } from '@deepseek-ai/cordis'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ResourceSnapshot } from '@deepseek-ai/dsh-client-resources/client'
import { bindSnapshotSelector, makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { DraftAttachmentId, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionInputShell } from '@deepseek-ai/dsh-client-ui-conversation/src/client/input/facade.ts'
import type {} from '@deepseek-ai/dsh-gis-content-center/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindContentActions } from '../src/client/actions.ts'
import { Pane, StatusPill, type PaneProps, type StatusPillProps } from '../src/client/Pane.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { ContentId, GisContentInventory, PackContent } from '../src/types.ts'

afterEach(cleanup)

const revision = '0fb123987abc'.repeat(5) + '9876'
const id = (value: string) => value as ContentId
const states = { installed: true, ready: false, enabled: true, mounted: false, revoked: true }
const metadata = { states, trustDomain: 'local-authoring', health: 'degraded' } as const
const safeReason = 'QGIS_VIEWER_UNAVAILABLE'
const privatePath = '/private/workstation/connector.env'
const secret = 'FIXTURE_RAW_SECRET'
const rasterTool = 'raster.algebra'
const selectedTool = 'raster.mask_reclass'
const sessionId = SessionId('workbench/one')
const emptyInput: InputState = { draft: '', draftRev: 0, phase: 'plain', attachmentIds: [], occurrences: [], queue: [] }
const inventory: GisContentInventory = {
  packRevision: revision,
  bundleVersion: null,
  libTools: { requested: [], mounted: [], admitted: [] },
  catalog: {
    core: { entries: 30, packages: 28, tools: 53, workflowContracts: 43 },
    lib: { entries: 88, packages: 86, tools: 104, workflowContracts: 67 },
    cloud: { entries: 2, packages: 2, tools: 1, workflowContracts: 0 },
  },
  doctor: {
    ready: true,
    mode: 'native',
    capabilities: {
      core_vector_table: { status: 'ready', reasonCode: 'READY', affectedPacks: [] },
      qgis_cartography: { status: 'degraded', reasonCode: safeReason, affectedPacks: [] },
      geoai_gpu: { status: 'blocked', reasonCode: 'GPU_WORKER_UNAVAILABLE', affectedPacks: [] },
    },
  },
  packs: [
    { ...metadata, domain: 'packs', kind: 'core', id: id('gis-qgis-studio'), label: 'QGIS Studio',
      source: 'built-in', trustDomain: 'release', degradedReason: safeReason, effectTiming: 'instance-restart', toolNames: [] },
    { ...metadata, domain: 'packs', kind: 'lib', id: id('gis-raster-algebra'), label: 'Raster algebra',
      source: 'built-in', degradedReason: null, effectTiming: 'next-turn', toolNames: [rasterTool] },
  ],
  assets: [{
    ...metadata, domain: 'assets', kind: 'symbol-pack', id: id('contours'), label: 'contours',
    source: 'asset-registry', trustDomain: null, degradedReason: 'ASSET_NOT_INSTALLED', effectTiming: 'instant-hot',
    version: '1.0.0', packDigest: revision, assetSnapshotDigest: revision,
    inspectPack: { endpoint: 'gisAssetRegistry/inspectPack', packId: 'contours', selector: revision },
  }],
  skills: [{
    ...metadata, domain: 'skills', id: id('style-maps'), label: 'style-maps', status: 'blocked', whitelist: null,
    source: 'workspace', health: 'blocked', degradedReason: 'ALLOWLIST', effectTiming: 'instant-hot',
  }],
  extensions: [{
    ...metadata, domain: 'extensions', id: id('watershed'), label: 'watershed', source: 'authored',
    health: 'blocked', degradedReason: 'EXTENSION_REVOKED', snapshotId: revision, effectTiming: 'instant-hot',
    createdAt: null, approvedAt: null,
  }],
  connectors: [{
    ...metadata, domain: 'connectors', kind: 'qgis-desktop-mcp', id: id('mcp:desktop'),
    label: privatePath, source: 'mcp', trustDomain: null, degradedReason: secret, effectTiming: 'instant-hot',
    status: 'failed', generation: 1, registeredToolCount: 0,
  }],
  grants: [{
    ...metadata, domain: 'grants', kind: 'dev', id: id('developer'), label: 'Developer authoring', source: 'launcher',
    health: 'blocked', degradedReason: 'GRANT_INACTIVE', active: false, capabilityTier: null, effectTiming: 'launcher-restart',
  }],
  unavailable: [],
}

function paneFixture(value: GisContentInventory = inventory) {
  const remote = {
    setActiveTools: vi.fn<Parameters<typeof bindContentActions>[1]['setActiveTools']>(),
    rescanSkills: vi.fn<Parameters<typeof bindContentActions>[1]['rescanSkills']>(),
    setConnectorState: vi.fn<Parameters<typeof bindContentActions>[1]['setConnectorState']>(),
    manageExtension: vi.fn(),
  }
  const registry = { inspectPack: vi.fn<NonNullable<ReturnType<Parameters<typeof bindContentActions>[2]>>['inspectPack']>() }
  const openTab = vi.fn()
  const props = {
    sessionId,
    t: makeTranslate(en),
    useAccess: vi.fn(() => true),
    useResource: vi.fn(() => ({ status: 'live' as const, value, failure: undefined })),
    refresh: vi.fn<PaneProps['refresh']>().mockResolvedValue(undefined),
    actions: bindContentActions(sessionId, remote, () => registry),
    useTabInfo: () => ({ tab: { actions: { openTab }, navigation: { params: undefined, revision: 0 } } }),
    useInput: select => select(emptyInput),
    inputActions: { captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }), insertText: vi.fn(() => true) },
  } satisfies PaneProps
  return { props, remote, registry, openTab }
}

function paneProps(value: GisContentInventory = inventory): PaneProps {
  return paneFixture(value).props
}

function category(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
  return within(screen.getByRole('region', { name }))
}

function devInventory(): GisContentInventory {
  return {
    ...inventory,
    extensions: [{ ...inventory.extensions[0]!, states: { ...states, revoked: false }, degradedReason: null }],
  }
}

describe('GIS content center', () => {
  it('shows all six categories with sources, trust, health, independent states and effect timing', () => {
    render(<Pane {...paneProps()} />)
    const deployment = screen.getByText('Deployment information').closest('details')
    expect(deployment?.open).toBe(false)
    fireEvent.click(screen.getByText('Deployment information'))
    expect(screen.getByText(revision)).toBeTruthy()
    const categories = within(screen.getByRole('group', { name: 'Content categories' }))
    const cases = [
      ['Packs & built-in catalog', 'QGIS Studio service', 'Built-in', 'Release', 'Degraded', safeReason, 'Instance restart'],
      ['Hot-swappable assets', 'contours', 'Asset registry', 'None', 'Degraded', 'ASSET_NOT_INSTALLED', 'Immediately'],
      ['Workspace skills', 'style-maps', 'Workspace', 'Local authoring', 'Blocked', 'ALLOWLIST', 'Immediately'],
      ['Self-authored dev extensions', 'watershed', 'Self-authored', 'Local authoring', 'Blocked', 'EXTENSION_REVOKED', 'Immediately'],
      ['MCP connectors', 'Unnamed item', 'MCP', 'None', 'Degraded', 'Unavailable', 'Immediately'],
      ['Session grants', 'Developer authoring grant', 'Launcher', 'Local authoring', 'Blocked', 'GRANT_INACTIVE', 'Launcher restart'],
    ] as const
    for (const [domain, title, source, trust, health, reason, timing] of cases) {
      fireEvent.click(categories.getByRole('button', { name: domain }))
      expect(categories.getByRole('button', { name: domain, pressed: true })).toBeTruthy()
      const section = within(screen.getByRole('region', { name: domain }))
      const card = within(section.getAllByRole('listitem')[0]!)
      if (domain === 'Packs & built-in catalog') fireEvent.click(card.getByRole('button', { name: `Details for ${title}` }))
      for (const label of ['Source', 'Trust domain', 'Health', 'Diagnostic', 'Lifecycle', 'Takes effect']) {
        expect(card.getByText(label)).toBeTruthy()
      }
      expect(card.getByRole('heading', { name: title })).toBeTruthy()
      for (const badge of [source, trust, health, reason, timing, 'Installed · Yes', 'Ready · No',
        'Enabled · Yes', 'Mounted · No', 'Revoked · Yes']) {
        expect(card.getAllByText(badge).length).toBeGreaterThan(0)
      }
      if (domain === 'MCP connectors') {
        expect(section.getByText('QGIS Desktop MCP connector')).toBeTruthy()
        expect(section.getByText('qgis-desktop-mcp')).toBeTruthy()
      }
    }
  })

  it('shows sanitized diagnostics and distinguishes unavailable categories from empty categories', () => {
    const view = render(<Pane {...paneProps({ ...inventory, unavailable: ['connectors'], assets: [] })} />)
    fireEvent.click(screen.getByRole('button', { name: 'MCP connectors' }))
    expect(screen.getByRole('status').textContent).toContain('could not be fully checked')
    expect(view.container.innerHTML).not.toContain(privatePath)
    expect(view.container.innerHTML).not.toContain(secret)
    expect(screen.queryByText('No items in this category.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Hot-swappable assets' }))
    expect(screen.getByText('No items in this category.')).toBeTruthy()
  })

  it('presents a loading state, a safe error and retry, and retains the last inventory on refresh failure', () => {
    const props = paneProps()
    const failure = new RemoteError('gis-content-center/operation-unavailable', privatePath, {})
    const loading: ResourceSnapshot<GisContentInventory> = { status: 'loading', value: undefined, failure: undefined }
    const failed: ResourceSnapshot<GisContentInventory> = { status: 'failed', value: undefined, failure }
    const view = render(<Pane {...props} useResource={() => loading} />)
    expect(screen.getByRole('status', { name: 'Loading content inventory' })).toBeTruthy()
    view.rerender(<Pane {...props} useResource={() => failed} />)
    expect(screen.getByRole('alert').textContent).toContain('Could not load the content inventory.')
    expect(view.container.innerHTML).not.toContain(privatePath)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(props.refresh).toHaveBeenCalledOnce()
    view.rerender(<Pane {...props} useResource={() => ({ ...failed, value: inventory })} />)
    expect(screen.getByText('QGIS Studio service')).toBeTruthy()
    expect(screen.getByRole('alert')).toBeTruthy()
    view.rerender(<Pane {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh inventory' }))
    expect(props.refresh).toHaveBeenCalledTimes(2)
  })

  const scenario = 'gis-pack-scenario-accessibility'
  const foundation = 'gis-pack-foundation'
  const catalogPacks: PackContent[] = [
    { ...metadata, domain: 'packs', kind: 'pack', id: id(foundation), label: foundation, toolNames: ['vector.buffer'],
      source: 'pack', health: 'ready', degradedReason: null, effectTiming: 'instance-restart',
      states: { ...states, mounted: true, ready: true } },
    { ...metadata, domain: 'packs', kind: 'pack', id: id(scenario), label: scenario, toolNames: ['network.build'],
      source: 'pack', health: 'unknown', degradedReason: null, effectTiming: 'launcher-restart',
      deployment: { members: ['gis-pack-vector-data', 'gis-pack-spatial-analytics'], developerAuthorization: false, mcpConnectors: [] } },
    { ...metadata, domain: 'packs', kind: 'preset', id: id('gis-core'), label: 'GIS core', health: 'unknown',
      source: 'built-in', degradedReason: null, effectTiming: 'before-first-turn', toolNames: ['dataset.schema_validate'] },
  ]

  it('finds a task by localized copy and tool name and combines health and mount filters', () => {
    render(<Pane {...paneProps({ ...inventory, packs: catalogPacks })} />)
    const center = within(screen.getByRole('region', { name: 'Content center' }))
    const section = within(center.getByRole('region', { name: 'Packs & built-in catalog' }))
    expect(section.getByRole('heading', { name: foundation })).toBeTruthy()
    expect(section.getAllByRole('listitem')).toHaveLength(3)
    fireEvent.change(section.getByRole('searchbox'), { target: { value: 'road network.build' } })
    fireEvent.change(section.getByLabelText('Health'), { target: { value: 'unknown' } })
    fireEvent.change(section.getByLabelText('Mount status'), { target: { value: 'unmounted' } })
    const card = within(section.getByRole('listitem'))
    const toggle = card.getByRole('button', { name: `Details for ${scenario}`, expanded: false })
    expect(card.getByRole('heading', { name: scenario })).toBeTruthy()
    expect(card.queryByText('network.build')).toBeNull()
    fireEvent.click(toggle)
    const detail = within(card.getByRole('region', { name: `Details for ${scenario}` }))
    expect(detail.getByText('network.build')).toBeTruthy()
    expect(detail.getByText(/Accessibility .*Preview pack switch.*Confirm switch/)).toBeTruthy()
    expect(detail.getByText(/gis-pack-vector-data, gis-pack-spatial-analytics/)).toBeTruthy()
    fireEvent.click(toggle)
    expect(card.queryByRole('region')).toBeNull()
    fireEvent.change(section.getByLabelText('Mount status'), { target: { value: 'mounted' } })
    expect(section.getByRole('status').textContent).toBe('No catalog entries match these filters.')
  })

  it('opens an exact pack from another domain and distinguishes a preset from a Launcher switch', () => {
    const props = paneProps({ ...inventory, packs: catalogPacks })
    const view = render(<Pane {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Hot-swappable assets' }))
    view.rerender(<Pane {...props} useTabInfo={() => ({ tab: { ...props.useTabInfo().tab,
      navigation: { params: { packId: scenario }, revision: 1 },
    } })} />)
    const section = within(screen.getByRole('region', { name: 'Packs & built-in catalog' }))
    const trigger = section.getByRole('button', { name: `Details for ${scenario}`, expanded: true })
    expect(document.activeElement).toBe(trigger)
    expect(section.getByRole('region', { name: `Details for ${scenario}` })).toBeTruthy()
    fireEvent.change(section.getByLabelText('Content type'), { target: { value: 'agentPresets' } })
    fireEvent.click(section.getByRole('button', { name: 'Details for GIS core' }))
    const preset = within(section.getByRole('region', { name: 'Details for GIS core' }))
    expect(preset.getByText(/agent preset picker before sending the first turn/)).toBeTruthy()
    expect(preset.queryByText(/Confirm switch/)).toBeNull()
  })

  it('opens the Content Center tab with a pill that counts only degraded or blocked Doctor capabilities', () => {
    const openTab = vi.fn<StatusPillProps['openTab']>()
    const props = paneProps()
    const view = render(<><StatusPill {...props} openTab={openTab} /><Pane {...props} /></>)
    const pill = screen.getByRole('button', { name: /Open content center.*2 degraded or blocked/ })
    expect(within(pill).getByText('2 affected')).toBeTruthy()
    expect(pill.textContent).not.toContain(revision.slice(0, 12))
    fireEvent.click(pill)
    expect(openTab).toHaveBeenCalledWith('gis-content-center')
    expect(props.useResource).toHaveBeenCalledWith('dsh-resource://gis-content/workbench%2Fone')

    const healthy = paneProps({ ...inventory, doctor: { ready: true, mode: 'native',
      capabilities: { core_vector_table: { status: 'ready', reasonCode: 'READY', affectedPacks: [] } } } })
    view.rerender(<StatusPill {...healthy} openTab={openTab} />)
    expect(screen.getByRole('button', { name: /0 degraded or blocked/ })).toBeTruthy()

    const masked = paneProps({ ...inventory, packRevision: privatePath, doctor: { ready: null, mode: null, capabilities: {} } })
    view.rerender(<StatusPill {...masked} openTab={openTab} />)
    expect(screen.getByRole('button', { name: /Open content center.*Capability status unavailable/ })).toBeTruthy()
    expect(view.container.innerHTML).not.toContain(privatePath)
  })

  it('shows one optional viewer degradation and neutral statuses for all four inapplicable native tiers', () => {
    const notSelected = { status: 'not-applicable', reasonCode: 'PACK_NOT_SELECTED', affectedPacks: [] } as const
    const props = paneProps({ ...inventory, doctor: { ...inventory.doctor, capabilities: {
      ...inventory.doctor.capabilities,
      geoai_cpu: notSelected, geoai_gpu: notSelected, dev_authoring: notSelected,
      oci_sandbox: { status: 'not-applicable', reasonCode: 'OCI_NOT_PROBED', affectedPacks: [] },
    } } })
    const t = makeTranslate(zh)
    render(<><StatusPill {...props} t={t} openTab={vi.fn()} /><Pane {...props} t={t} /></>)
    expect(screen.getByText('1 项受影响').dataset.health).toBe('degraded')
    const tiers = within(screen.getByLabelText('Doctor 能力状态'))
    expect(tiers.getAllByText('未启用').map(badge => badge.dataset.health)).toEqual(Array(3).fill('not-applicable'))
    expect(tiers.getByText('可选（原生模式）').dataset.health).toBe('not-applicable')
    expect(tiers.getByText('可选查看器不可用').dataset.health).toBe('degraded')
  })

  it.each([
    ['native', 'core_vector_table', 'SANDBOX_UNAVAILABLE'],
    ['oci', 'oci_sandbox', 'OCI_NOT_PROBED'],
  ] as const)('shows a red affected badge for a blocker in %s mode', (mode, tier, reasonCode) => {
    const props = paneProps({ ...inventory, doctor: { ready: false, mode, capabilities: {
      [tier]: { status: 'blocked', reasonCode, affectedPacks: [] },
    } } })
    render(<><StatusPill {...props} openTab={vi.fn()} /><Pane {...props} /></>)
    expect(screen.getByText('1 affected').dataset.health).toBe('blocked')
    expect(within(screen.getByLabelText('Doctor capabilities')).getByText('Blocked').dataset.health).toBe('blocked')
  })

  it('does not request or show owner inventory when access is denied', () => {
    const props = { ...paneProps(), useAccess: () => false }
    render(<><StatusPill {...props} openTab={vi.fn()} /><Pane {...props} /></>)
    expect(props.useResource).toHaveBeenCalledWith('')
    expect(props.useResource).not.toHaveBeenCalledWith('dsh-resource://gis-content/workbench%2Fone')
    expect(screen.getByText('Only the host owner can view this inventory.')).toBeTruthy()
    expect(screen.queryByText(revision)).toBeNull()
    expect(screen.queryByRole('button', { name: /Open content center/ })).toBeNull()
  })

  it('uses Simplified Chinese labels in the pane and the topbar', () => {
    const props = { ...paneProps(), t: makeTranslate(zh) }
    render(<><StatusPill {...props} openTab={vi.fn()} /><Pane {...props} /></>)
    const categories = within(screen.getByRole('group', { name: '内容分类' }))
    for (const name of ['部署包与内置目录', '热插拔资产', '工作区技能', '自编开发扩展', 'MCP 连接器', '会话授权']) {
      expect(categories.getByRole('button', { name })).toBeTruthy()
    }
    expect(screen.getByRole('button', { name: /打开内容中心.*2 项能力降级或受阻/ })).toBeTruthy()
    fireEvent.click(categories.getByRole('button', { name: '会话授权' }))
    for (const label of ['来源', '信任域', '健康状态', '诊断原因', '已安装 · 是', '已挂载 · 否', '重启启动器']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
  })

  it('toggles an exact Lib tool for the next turn and preserves other requested tools', async () => {
    const initial = { ...inventory, libTools: { ...inventory.libTools, requested: [selectedTool] } }
    const { props, remote } = paneFixture(initial)
    const submission = Promise.withResolvers<Awaited<ReturnType<typeof remote.setActiveTools>>>()
    const refresh = Promise.withResolvers<undefined>()
    remote.setActiveTools.mockReturnValueOnce(submission.promise)
    props.refresh.mockReturnValueOnce(refresh.promise)
    const view = render(<Pane {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Details for Raster algebra' }))
    const button = screen.getByRole<HTMLButtonElement>('button', { name: `${rasterTool} · Next turn`, pressed: false })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(remote.setActiveTools).toHaveBeenCalledExactlyOnceWith(sessionId, [selectedTool, rasterTool])
    expect(button.disabled).toBe(true)
    expect(props.refresh).not.toHaveBeenCalled()
    const requested = [selectedTool, rasterTool]
    await act(async () => { submission.resolve({ ok: true, value: { requested, effectTiming: 'next-turn' } }) })
    expect(props.refresh).toHaveBeenCalledOnce()
    expect(button.disabled).toBe(true)
    view.rerender(<Pane {...props} useResource={() => ({ status: 'live', failure: undefined,
      value: { ...initial, libTools: { ...initial.libTools, requested } },
    })} />)
    await act(async () => { refresh.resolve(undefined) })
    expect(screen.getByRole('button', { name: `${rasterTool} · Next turn`, pressed: true })).toBe(button)
    remote.setActiveTools.mockResolvedValueOnce({ ok: true, value: { requested: [selectedTool], effectTiming: 'next-turn' } })
    fireEvent.click(button)
    await waitFor(() => { expect(props.refresh).toHaveBeenCalledTimes(2) })
    expect(remote.setActiveTools).toHaveBeenLastCalledWith(sessionId, [selectedTool])
    expect(screen.getByText('Tool selection staged for the next turn.')).toBeTruthy()
  })

  it('keeps the inventory visible and reports a safe code when staging a Lib selection fails', async () => {
    const { props, remote } = paneFixture()
    remote.setActiveTools.mockResolvedValueOnce({ ok: false,
      error: new RemoteError('gis-content-center/invalid-selection', `${privatePath} ${secret}`, {}),
    })
    const view = render(<Pane {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Details for Raster algebra' }))
    fireEvent.click(screen.getByRole('button', { name: `${rasterTool} · Next turn` }))
    expect((await screen.findByRole('alert')).textContent).toContain('gis-content-center/invalid-selection')
    expect(screen.getByRole('heading', { name: 'Raster algebra' })).toBeTruthy()
    expect(props.refresh).toHaveBeenCalledOnce()
    expect(view.container.textContent).not.toContain(privatePath)
    expect(view.container.textContent).not.toContain(secret)
  })

  it('inspects the exact selected asset with a bounded summary and delegates lifecycle actions to Assets', async () => {
    const { props, registry, openTab } = paneFixture()
    const reply = Promise.withResolvers<Awaited<ReturnType<typeof registry.inspectPack>>>()
    registry.inspectPack.mockReturnValueOnce(reply.promise)
    render(<Pane {...props} />)
    const assets = category('Hot-swappable assets')
    expect(assets.getAllByRole('button').map(button => button.textContent)).toEqual(['Open Assets tab', 'Inspect pack'])
    fireEvent.click(assets.getByRole('button', { name: 'Inspect pack' }))
    expect(assets.getByRole('status').textContent).toContain('Reading pack details')
    expect(registry.inspectPack).toHaveBeenCalledExactlyOnceWith(sessionId, 'contours', revision)
    const fileTypes = ['.svg', privatePath, `.${secret}`, ...Array.from({ length: 13 }, (_, index) => `.type${index}`)]
    await act(async () => { reply.resolve({ ok: true, value: { ok: true, value: {
      packId: 'contours', kind: 'symbol-pack', version: '1.0.0', packDigest: revision,
      assetSnapshotDigest: revision, fileCount: 2, installed: true, pinned: false,
      manifest: { schemaVersion: 1, totalBytes: 2048, fileTypes },
    } } }) })
    const details = assets.getByRole('region', { name: 'Asset pack details' })
    expect(details.textContent).toContain('1.0.0')
    expect(details.textContent).toContain(revision)
    expect(details.textContent).toContain('2048')
    expect(details.textContent).toContain('.svg')
    for (const hidden of [privatePath, secret, '.type9']) expect(details.textContent).not.toContain(hidden)
    fireEvent.click(assets.getByRole('button', { name: 'Close pack details' }))
    expect(assets.queryByRole('region', { name: 'Asset pack details' })).toBeNull()
    registry.inspectPack.mockResolvedValueOnce({ ok: true, value: { ok: false, code: 'NOT_FOUND', message: secret, path: privatePath } })
    fireEvent.click(assets.getByRole('button', { name: 'Inspect pack' }))
    const error = await assets.findByRole('alert')
    expect(error.textContent).toContain('NOT_FOUND')
    expect(error.textContent).not.toContain(privatePath)
    expect(error.textContent).not.toContain(secret)
    fireEvent.click(assets.getByRole('button', { name: 'Open Assets tab' }))
    expect(openTab).toHaveBeenCalledExactlyOnceWith('gis-assets')
    expect(assets.queryByRole('button', { name: /activate|rollback|uninstall/i })).toBeNull()
  })

  it('rescans the canonical workspace skill directory and shows the returned diagnostics before inventory finishes refreshing', async () => {
    const { props, remote } = paneFixture({ ...inventory, unavailable: ['skills'] })
    const refresh = Promise.withResolvers<undefined>()
    props.refresh.mockReturnValueOnce(refresh.promise)
    remote.rescanSkills.mockResolvedValueOnce({ ok: true, value: {
      complete: true, degradedReason: null, skills: [{ ...inventory.skills[0]!, id: id('updated-skill'), label: 'updated-skill',
        status: 'active', whitelist: { model: 'allowed', user: 'blocked' } }],
    } })
    render(<Pane {...props} />)
    const skills = category('Workspace skills')
    const button = skills.getByRole<HTMLButtonElement>('button', { name: 'Rescan workspace skills' })
    fireEvent.click(button)
    expect(remote.rescanSkills).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(await skills.findByRole('heading', { name: 'updated-skill' })).toBeTruthy()
    expect(skills.getByText('Model allowlist')).toBeTruthy()
    expect(skills.getByText('Allowed')).toBeTruthy()
    expect(skills.getByText('Active')).toBeTruthy()
    expect(skills.queryByRole('heading', { name: 'style-maps' })).toBeNull()
    expect(props.refresh).toHaveBeenCalledOnce()
    expect(button.disabled).toBe(true)
    await act(async () => { refresh.resolve(undefined) })
    expect(button.disabled).toBe(false)
    remote.rescanSkills.mockResolvedValueOnce({ ok: true, value: { complete: false, degradedReason: 'ROOT_UNREADABLE', skills: [] } })
    fireEvent.click(button)
    expect((await skills.findByRole('alert')).textContent).toContain('ROOT_UNREADABLE')
  })

  it.each([
    ['enable', { action: 'setEnabled', enabled: true }],
    ['disable', { action: 'setEnabled', enabled: false }],
    ['rollback', { action: 'rollback' }],
    ['revoke', { action: 'revoke' }],
    ['uninstall', { action: 'uninstall' }],
  ])('drafts %s in the real chat input and sends only when the user submits', async (action, args) => {
    const { props, remote, registry } = paneFixture(devInventory())
    const sink = vi.fn<ConstructorParameters<typeof SessionInputShell>[0]['defaultSink']>(async () => ({ kind: 'success' }))
    const shell = new SessionInputShell({ actx: new Context(), defaultSink: sink, commandAttachments: {
      serialize: async () => [], release: () => {}, unsupportedNotice: () => '',
    } })
    try {
      render(<Pane {...props} useInput={bindSnapshotSelector(shell.state)} inputActions={shell.actions} />)
      const extensions = category('Self-authored dev extensions')
      fireEvent.click(extensions.getByRole('button', { name: `Draft ${action}` }))
      const preview = within(extensions.getByRole('region', { name: 'Action draft preview' }))
      const actionLabel = preview.getByText('Action').nextElementSibling?.textContent
      expect(actionLabel).toBeTruthy()
      expect(preview.getByText('Extension ID').nextElementSibling?.textContent).toBe('watershed')
      expect(preview.getByText('Expected current snapshot').nextElementSibling?.textContent).toBe(revision)
      if ('enabled' in args) expect(preview.getByText('Set enabled').nextElementSibling?.textContent).toBe(args.enabled ? 'Yes' : 'No')
      else expect(preview.queryByText('Set enabled')).toBeNull()
      expect(shell.state.getSnapshot().draft).toBe('')
      fireEvent.click(preview.getByRole('button', { name: 'Add draft to chat' }))
      expect(extensions.getByText(/Review it in chat/)).toBeTruthy()
      const draft = shell.state.getSnapshot().draft
      const [instruction, details] = draft.split('\n\n')
      expect(instruction).toContain('gis_extension_manage')
      expect(instruction).toContain('tool approval')
      if (action === 'rollback') expect(instruction).toContain('previous extension snapshot')
      expect(details).toContain(`(action): ${actionLabel} (${args.action})`)
      expect(details).toContain('(extension_id): watershed')
      expect(details).toContain(`(expectedSnapshotId): ${revision}`)
      if ('enabled' in args) expect(details).toContain(`(enabled): ${args.enabled ? 'Yes' : 'No'} (${args.enabled})`)
      expect(details).not.toContain('{')
      expect(sink).not.toHaveBeenCalled()
      await act(async () => { shell.actions.submit() })
      expect(sink).toHaveBeenCalledOnce()
      expect(sink.mock.calls[0]?.slice(0, 3)).toEqual([draft, [], 'queue'])
      for (const procedure of [...Object.values(remote), ...Object.values(registry)]) expect(procedure).not.toHaveBeenCalled()
    } finally { shell.dispose() }
  })

  it('announces a conflict before drafting and re-enables insertion when the real composer clears', () => {
    const { props } = paneFixture(devInventory())
    const shell = new SessionInputShell({ actx: new Context(), defaultSink: async () => ({ kind: 'success' }),
      commandAttachments: { serialize: async () => [], release: () => {}, unsupportedNotice: () => '' } })
    try {
      shell.actions.setDraft('Existing message')
      render(<Pane {...props} useInput={bindSnapshotSelector(shell.state)} inputActions={shell.actions} />)
      const extensions = category('Self-authored dev extensions')
      expect(extensions.getByRole('status').textContent).toContain('Chat already has a draft')
      fireEvent.click(extensions.getByRole('button', { name: 'Draft uninstall' }))
      const add = extensions.getByRole<HTMLButtonElement>('button', { name: 'Add draft to chat' })
      expect(add.disabled).toBe(true)
      fireEvent.click(add)
      expect(shell.state.getSnapshot().draft).toBe('Existing message')
      const attachment = 'test-attachment' as DraftAttachmentId
      act(() => { shell.actions.setDraft(''); shell.actions.addAttachments([attachment]) })
      expect(add.disabled).toBe(true)
      expect(extensions.getByRole('status').textContent).toContain('Chat already has a draft')
      act(() => { shell.actions.removeAttachment(attachment) })
      expect(add.disabled).toBe(false)
      fireEvent.click(add)
      expect(shell.state.getSnapshot().draft).toContain('Uninstall extension (uninstall)')
    } finally { shell.dispose() }
  })

  it('localizes the preview and blocks insertion while the composer is sending', () => {
    const { props } = paneFixture(devInventory())
    render(<Pane {...props} t={makeTranslate(zh)} useInput={select => select({ ...emptyInput, phase: 'sending' })} />)
    const extensions = category('自编开发扩展')
    expect(extensions.getByRole('status').textContent).toContain('聊天正在处理请求')
    fireEvent.click(extensions.getByRole('button', { name: '起草停用请求' }))
    const preview = within(extensions.getByRole('region', { name: '操作草稿预览' }))
    expect(preview.getByText('停用扩展')).toBeTruthy()
    expect(preview.getByText('设为启用').nextElementSibling?.textContent).toBe('否')
    expect(preview.getByRole<HTMLButtonElement>('button', { name: '将草稿加入聊天' }).disabled).toBe(true)
    fireEvent.click(preview.getByRole('button', { name: '取消预览' }))
    expect(extensions.queryByRole('region', { name: '操作草稿预览' })).toBeNull()
    expect(props.inputActions.insertText).not.toHaveBeenCalled()
  })

  it('refuses a draft revision that changes between the preview render and insertion', () => {
    const { props } = paneFixture(devInventory())
    render(<Pane {...props} inputActions={{ ...props.inputActions,
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 1 }) }} />)
    const extensions = category('Self-authored dev extensions')
    fireEvent.click(extensions.getByRole('button', { name: 'Draft uninstall' }))
    fireEvent.click(extensions.getByRole('button', { name: 'Add draft to chat' }))
    expect(extensions.getByRole('alert').textContent).toContain('Check that chat is ready and empty')
    expect(props.inputActions.insertText).not.toHaveBeenCalled()
  })

  it('reconnects and disconnects QGIS Desktop MCP with one operation in flight and safe feedback', async () => {
    const { props, remote } = paneFixture()
    const reply = Promise.withResolvers<Awaited<ReturnType<typeof remote.setConnectorState>>>()
    const connector = inventory.connectors[0]!
    remote.setConnectorState.mockReturnValueOnce(reply.promise)
    const view = render(<Pane {...props} />)
    const connectors = category('MCP connectors')
    const reconnect = connectors.getByRole<HTMLButtonElement>('button', { name: 'Reconnect' })
    const disconnect = connectors.getByRole<HTMLButtonElement>('button', { name: 'Disconnect' })
    expect(connectors.getByText('QGIS Desktop MCP connector')).toBeTruthy()
    expect(connectors.queryByText('QGIS Studio service')).toBeNull()
    fireEvent.click(reconnect)
    fireEvent.click(disconnect)
    expect(remote.setConnectorState).toHaveBeenCalledExactlyOnceWith(sessionId, connector.id, 'reconnect')
    expect(connectors.getByRole('status').textContent).toContain('Updating connector state')
    expect(reconnect.disabled && disconnect.disabled).toBe(true)
    const connected = { ...connector, status: 'connected' as const, generation: 2 }
    await act(async () => { reply.resolve({ ok: true, value: connected }) })
    view.rerender(<Pane {...props} useResource={() => ({ status: 'live', failure: undefined,
      value: { ...inventory, connectors: [connected] },
    })} />)
    expect(disconnect.disabled).toBe(false)
    remote.setConnectorState.mockResolvedValueOnce({ ok: true, value: { ...connected, status: 'disconnected' } })
    fireEvent.click(disconnect)
    await waitFor(() => { expect(props.refresh).toHaveBeenCalledTimes(2) })
    expect(remote.setConnectorState).toHaveBeenLastCalledWith(sessionId, connector.id, 'disconnect')
    expect(connectors.getByRole('status').textContent).toContain('Connector disconnected')
    remote.setConnectorState.mockResolvedValueOnce({ ok: false,
      error: new RemoteError('gis-content-center/operation-unavailable', `${secret} ${privatePath}`, {}),
    })
    fireEvent.click(reconnect)
    expect((await connectors.findByRole('alert')).textContent).toContain('gis-content-center/operation-unavailable')
    expect(view.container.textContent).not.toContain(secret)
    expect(view.container.textContent).not.toContain(privatePath)
    expect(props.refresh).toHaveBeenCalledTimes(3)
  })

  it('shows grant expiry and launcher authorization without grant controls', () => {
    const { props, remote } = paneFixture()
    render(<Pane {...props} />)
    const grants = category('Session grants')
    expect(grants.getByText(/expires on use, replacement, or session end/)).toBeTruthy()
    expect(grants.getByText(/expires when the workbench unloads/)).toBeTruthy()
    expect(grants.getByText(/--authorize-geoai-dev/)).toBeTruthy()
    expect(grants.queryAllByRole('button')).toEqual([])
    expect(grants.queryAllByRole('switch')).toEqual([])
    for (const procedure of Object.values(remote)) expect(procedure).not.toHaveBeenCalled()
  })
})
