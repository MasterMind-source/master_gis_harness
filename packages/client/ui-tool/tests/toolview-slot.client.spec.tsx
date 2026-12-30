// @vitest-environment jsdom
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'

import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import type { ISession } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import {
  apply as applyChat, inject as injectChat, type ToolResultNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { SlotTestRuntime, contextMenuHook, stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { toolFileInject } from '../src/client/tool/file-menu.ts'
import { ReadRow } from '../src/client/tool/toolviews/read-row.tsx'
import { WebRow } from '../src/client/tool/toolviews/web-row.tsx'
import { useDisclosure } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/use-disclosure.ts'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { apply as applyConversation, inject as injectConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { apply as applyTool, inject as injectTool } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { toolSessionEvents } from './tool-fixtures.client.ts'

const SID = 's1' as SessionId
const WORKFLOW_RUN_ID = 'f09b7f99-6eb0-4bf5-91a7-04699c56d4aa'
// jsdom omits font loading events used by the resident composer.
const fonts = Object.getOwnPropertyDescriptor(document, 'fonts')
// Lexical measures a collapsed DOM range before publishing draft updates.
const rangeRect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect')

/** jsdom has no ResizeObserver; the composer seat publishes its height through one. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  if (fonts === undefined) Reflect.deleteProperty(document, 'fonts')
  else Object.defineProperty(document, 'fonts', fonts)
  if (rangeRect === undefined) Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect')
  else Object.defineProperty(Range.prototype, 'getBoundingClientRect', rangeRect)
})
// The chat store persists under its declared key; clear between cases.
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  Object.defineProperty(document, 'fonts', { configurable: true, value: new EventTarget() })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() })
})

const toolResult = (
  seq: number,
  callId: string,
  name: string,
  args = '{"command":"make build","description":"Build"}',
  over: Partial<ToolResultNode> = {},
): ToolResultNode => {
  const call = over.call === undefined ? { name, argsRaw: args } : over.call
  return {
    kind: 'tool-result', seq, time: seq * 1_000, callId,
    name: call?.name ?? '', args: call === null ? PartialArguments.EMPTY : PartialArguments.fromText(call.argsRaw),
    call,
    callTime: seq * 1_000 - 500,
    content: [], isError: false, subCalls: [], ...over,
  }
}

/** Test-owned AppFrame role: declares and renders the resident conversation area. */
type AppRootProps = PropsRenderSlots<'main'>
function AppRoot({ renderSlot }: AppRootProps) {
  return <>{renderSlot('main', {}, { entryKey: 'conversation' })}</>
}

const LAYOUT_CHILDREN = {
  'main': { kind: 'keyed', scope: 'root' },
} as const

/**
 * Real-stack bench: SlotTestRuntime with the session/layout doubles at the
 * service boundaries only, the package apply on its own
 * fiber, and the test AppFrame occupying 'root'.
 */
async function bench(nodes: ToolResultNode[], language?: string) {
  const runtime = await SlotTestRuntime.create()
  runtime.ctx.provide('fileDrag', { actions: { prepare: async () => ({ start: () => true, release: () => {} }), reportFailure: () => {} }, read: () => undefined } satisfies import('@deepseek-ai/cordis').Context['fileDrag'])
  const openWorkspacePath = vi.fn(async () => ({ ok: true, value: { opened: true } }))
  runtime.remote.provideNamespaces({ session: { openWorkspacePath } })
  runtime.ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
  const layout = { openDetails: vi.fn(), closeDetails: vi.fn() }
  runtime.ctx.provide('connection', { state: createSnapshotStore('connected') } as never)
  runtime.ctx.provide('layout', layout)
  const sidebarRight = { openResource: vi.fn<(address: string) => void>(), openTabIn: vi.fn() }
  runtime.ctx.provide('sidebarRight', sidebarRight as never)
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
    }),
    openSession: vi.fn(),
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  if (language !== undefined) locale.setLocale(language)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus })
  const prompt = vi.fn<ISession['prompt']>(async () => ({ ok: true, value: { accepted: true } }))
  await runtime.sessions.add({
    id: SID,
    summary: { title: 'S', displayTitle: 'S', cwd: '/w' },
    events: toolSessionEvents(nodes),
    session: {
      loadOlder: vi.fn<ISession['loadOlder']>(),
      prompt,
    },
  })
  await runtime.sessions.retainFor(runtime.ctx, SID, { source: 'mainView' }).ready
  await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
  await runtime.mount({ inject: [...injectConversation], apply: applyConversation })
  await runtime.mount({ inject: [...injectChat], apply: applyChat })
  await runtime.mount({ inject: [...injectTool], apply: applyTool })
  return { runtime, slots: runtime.slots, layout, openWorkspacePath, sidebarRight, prompt }
}

describe('keyed toolview hole through the real machinery', () => {
  it('uses toolview Slot capabilities without a Markdown provider and resolves paths at the gesture', async () => {
    const b = await bench([])
    try {
      const opened = vi.spyOn(b.runtime.ctx.contextMenus, 'open')
      const block = toolResult(3, 'read-file', 'read', '{"file_path":"src/a.ts","offset":42}')
      const fileEntry = b.runtime.slots.entries('tool.call.toolview').find(entry => entry.options.key === 'read')!
      const resolveFilePath = fileEntry.inject!(SID as never).resolveFilePath as (path: string) => string
      const props = {
        sessionId: SID, toolName: 'read', callId: block.callId, phase: 'result', block, useDisclosure,
        useContextMenu: contextMenuHook((target, point) => { b.runtime.ctx.contextMenus.open(target, point) }),
        resolveFilePath, openFile: vi.fn(), t: b.runtime.ctx.locale.bind('conversation'),
      } as Parameters<typeof ReadRow>[0]
      const view = render(<ReadRow {...props} />)
      await b.runtime.sessions.setProjection(SID, 'workingDirectory', '/w/moved')
      const file = view.getByRole('button', { name: 'src/a.ts' })
      fireEvent.contextMenu(file, { clientX: 12, clientY: 34 })
      expect(opened).toHaveBeenLastCalledWith({ kind: 'file', value: { sessionId: SID, path: '/w/moved/src/a.ts', line: 42 } }, { x: 12, y: 34 })
      await b.runtime.sessions.setProjection(SID, 'workingDirectory', null)
      fireEvent.keyDown(file, { key: 'F10', shiftKey: true })
      expect(opened).toHaveBeenLastCalledWith({ kind: 'file', value: { sessionId: SID, path: '/w/src/a.ts', line: 42 } }, { x: 0, y: 0 })
      expect(props.openFile).not.toHaveBeenCalled()
      expect(view.container.querySelector('[aria-expanded="true"]')).toBeNull()
      view.rerender(<WebRow {...props} phase="result" toolName="web_fetch" block={toolResult(4, 'url', 'web_fetch', '{"url":"https://example.com/file"}')} />)
      const url = view.getByRole('link')
      fireEvent.contextMenu(url, { clientX: 56, clientY: 78 })
      fireEvent.keyDown(url, { key: 'F10', shiftKey: true })
      expect(opened).toHaveBeenLastCalledWith({ kind: 'url', value: { sessionId: SID, url: 'https://example.com/file' } }, { x: 0, y: 0 })
      expect(opened).toHaveBeenCalledTimes(4)
      expect(view.container.querySelector('[aria-expanded="true"]')).toBeNull()
      const absent = toolFileInject(b.runtime.ctx)('missing' as SessionId)
      expect(absent.resolveFilePath('file.ts')).toBe('file.ts')
    } finally {
      await b.runtime.dispose()
    }
  })

  it('dispatches registered rows by entryKey and unregistered tools to the GenericToolCard fallback', async () => {
    const b = await bench([
      toolResult(3, 'c1', 'bash'),
      toolResult(4, 'c2', 'mystery', '{"n":1}'),
    ])
    const view = b.runtime.renderRoot()
    // bash: the sample plugin's keyed registration took the row (root
    // session → global arm, decided inside the component off useSessions).
    expect(view.container.querySelector('[data-sample="bash"]')).not.toBeNull()
    expect(view.getByText('Bash')).toBeTruthy()
    expect(view.getByText('Build')).toBeTruthy()
    // mystery: no registration under that key → render-site fallback.
    expect(view.getByText('Tool call')).toBeTruthy()
    await b.runtime.dispose()
  })

  it('summarizes a recorded GIS overlay before exposing its raw arguments and result', async () => {
    const args = '{"input":"parcels.gpkg","overlay":"districts.gpkg","output":"deliveries/intersection.gpkg"}'
    const result = JSON.stringify({
      success: true, output: { path: 'deliveries/intersection.gpkg', layer: 'overlay', count: 32 },
      qc: { featureCount: 32, readbackPassed: true },
    })
    const b = await bench([
      toolResult(3, 'gis-overlay', 'vector.overlay.intersection', args, { content: [{ type: 'text', text: result }] }),
    ], 'zh')
    try {
      const view = b.runtime.renderRoot()
      const card = within(view.getByRole('region', { name: '矢量处理与空间关联' }))
      expect(card.getByText('已返回结果')).toBeTruthy()
      expect(card.getByText('输出要素').nextElementSibling?.textContent).toBe('32')
      fireEvent.click(card.getByRole('button', { name: '预览 deliveries/intersection.gpkg' }))
      expect(b.sidebarRight.openResource).toHaveBeenCalledWith('dsh-resource://file/session/s1/deliveries/intersection.gpkg')
      expect(card.getByText('在地图中抽查输出图层，并核对要素数和空间关系。')).toBeTruthy()
      const toggle = card.getByRole('button', { name: '原始参数与输出' })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      expect(card.queryByText(args)).toBeNull()
      expect(card.queryByText(result)).toBeNull()
      fireEvent.click(toggle)
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(card.getByText(args)).toBeTruthy()
      expect(card.getByText(result)).toBeTruthy()
      fireEvent.click(toggle)
      expect(card.queryByText(result)).toBeNull()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('uses the recorded CRS identifier in the buffer card and keeps WKT in the raw receipt', async () => {
    const wkt = 'PROJCS["WGS 84 / UTM zone 18N", ...]'
    const result = JSON.stringify({ success: true, output: { path: 'buffer.gpkg', crs: wkt, crsAuthority: 'EPSG:32618' } })
    const b = await bench([
      toolResult(3, 'gis-buffer', 'vector.buffer', '{}', { content: [{ type: 'text', text: result }] }),
    ], 'zh')
    try {
      const card = within(b.runtime.renderRoot().getByRole('region', { name: '矢量处理与空间关联' }))
      expect(card.getByText('EPSG:32618')).toBeTruthy()
      expect(card.queryByText(wkt)).toBeNull()
      fireEvent.click(card.getByRole('button', { name: '原始参数与输出' }))
      expect(card.getByText(result)).toBeTruthy()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('reports recorded workflow progress from the workflow receipt', async () => {
    const result = JSON.stringify({
      success: true,
      readback: { state: 'running', completedNodes: 2, totalNodes: 5, artifactCount: 1 },
    })
    const b = await bench([
      toolResult(3, 'gis-workflow', 'gis.workflow.status', '{"runId":"run-1"}', { content: [{ type: 'text', text: result }] }),
    ], 'zh')
    try {
      const view = b.runtime.renderRoot()
      const card = within(view.getByRole('region', { name: 'GIS 工作流' }))
      expect(card.getByText('工作流运行中')).toBeTruthy()
      expect(card.getByText('已完成节点').nextElementSibling?.textContent).toBe('2')
      expect(card.getByText('节点总数').nextElementSibling?.textContent).toBe('5')
      expect(card.getByText(/批次状态和汇总结果/)).toBeTruthy()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('preserves legacy capability gaps and staged tool selection with only a disclosure action', async () => {
    const discovery = JSON.stringify({
      status: 'OK',
      admittedTools: ['workspace.discover'],
      candidateCapabilities: [{ id: 'gis-hydro-watershed', source: 'lib' }],
      capabilityGaps: [{ capability: 'geoai.run_python', status: 'forbidden', reason: 'separate-authorization' }],
    })
    const activation = JSON.stringify({ status: 'STAGED', active: ['hydro.watershed'] })
    const b = await bench([
      toolResult(3, 'gis-discovery', 'gis_discover_capabilities', '{}', { content: [{ type: 'text', text: discovery }] }),
      toolResult(4, 'gis-selection', 'gis_set_active_tools', '{"names":["hydro.watershed"]}', { content: [{ type: 'text', text: activation }] }),
    ], 'zh')
    try {
      const view = b.runtime.renderRoot()
      const [discoveryCard, activationCard] = view.getAllByRole('region', { name: 'GIS 能力引导' }).map(element => within(element))
      expect(discoveryCard!.getByText('workspace.discover')).toBeTruthy()
      expect(discoveryCard!.getByText('gis-hydro-watershed')).toBeTruthy()
      expect(discoveryCard!.getByText('需要独立授权')).toBeTruthy()
      expect(activationCard!.getByText('选择已准备，下一步生效')).toBeTruthy()
      expect(activationCard!.getByText('hydro.watershed')).toBeTruthy()
      for (const card of [discoveryCard!, activationCard!]) {
        expect(card.getAllByRole('button').map(button => button.textContent)).toEqual(['原始参数与输出'])
        expect(card.queryAllByRole('link')).toHaveLength(0)
        fireEvent.click(card.getByRole('button', { name: '原始参数与输出' }))
        expect(card.getAllByRole('button')).toHaveLength(1)
        expect(card.queryAllByRole('link')).toHaveLength(0)
      }
      expect(b.openWorkspacePath).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('opens raster and chart outputs, inserts an editable draft, and leaves another draft intact', async () => {
    const outputs = [
      { path: 'runs/elevation/slope.tif' }, { path: 'runs/plot/chart.svg' }, { path: 'runs/plot/chart.pdf' },
    ]
    const b = await bench([
      toolResult(3, 'raster', 'terrain.derive', '{}', { content: [{ type: 'text', text: JSON.stringify({ output: outputs[0] }) }] }),
      toolResult(4, 'chart', 'map.statistics.chart', '{}', { content: [{ type: 'text', text: JSON.stringify({
        ok: true, outputDir: 'runs/plot', outputs: outputs.slice(1),
      }) }] }),
    ], 'en')
    try {
      const view = b.runtime.renderRoot()
      const terrain = within(view.getByRole('region', { name: 'Terrain and hydrology' }))
      const map = within(view.getByRole('region', { name: 'Map production' }))
      fireEvent.click(terrain.getByRole('button', { name: 'Preview runs/elevation/slope.tif' }))
      for (const { path } of outputs.slice(1)) fireEvent.click(map.getByRole('button', { name: `Preview ${path}` }))
      expect(b.sidebarRight.openResource.mock.calls).toEqual(outputs.map(({ path }) => [`dsh-resource://file/session/s1/${path}`]))
      const draft = view.getByRole('textbox')
      const chartDraft = map.getByRole<HTMLButtonElement>('button', { name: 'Fill draft' })
      await act(async () => { fireEvent.click(chartDraft) })
      expect(draft.textContent).toContain('runs/plot/chart.svg')
      const existing = draft.textContent
      const input = b.runtime.ctx.conversation.input.for(b.runtime.sessions.scope(SID)!)
      expect(input.state.getSnapshot().draft).toContain('runs/plot/chart.svg')
      const terrainDraft = terrain.getByRole<HTMLButtonElement>('button', { name: 'Fill draft' })
      expect(terrainDraft.disabled).toBe(true)
      fireEvent.click(terrainDraft)
      expect(view.getByRole('textbox').textContent).toBe(existing)
      expect(b.prompt).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('renders attributed pack, preset, activation and runtime guidance and routes chips in the current session', async () => {
    const result = {
      status: 'OK',
      capabilityGaps: [
        { capability: 'terrain.derive', status: 'unknown' },
        { capability: 'map.produce', status: 'unknown' },
        { capability: 'hydro.watershed', status: 'available', mode: 'activation' },
        { capability: 'geoai.run_python', status: 'unavailable', runtime: { reasonCode: 'CUDA_UNAVAILABLE' } },
      ],
      capabilityGuidance: [
        { capability: 'terrain.derive', reasonCode: 'pack_inactive', nextAction: 'switch_pack_and_restart',
          recommendedPacks: ['gis-pack-terrain-hydro'] },
        { capability: 'map.produce', reasonCode: 'preset_required', nextAction: 'select_preset_before_first_turn',
          recommendedPacks: [], recommendedPresets: ['remote-sensing'] },
        { capability: 'hydro.watershed', reasonCode: 'deferred', nextAction: 'activate_next_step', recommendedPacks: [] },
        { capability: 'geoai.run_python', reasonCode: 'runtime_unavailable', nextAction: 'check_runtime', recommendedPacks: [] },
      ],
    }
    const b = await bench([
      toolResult(3, 'guidance', 'gis_discover_capabilities', '{}', { content: [{ type: 'text', text: JSON.stringify(result) }] }),
    ], 'en')
    try {
      const view = b.runtime.renderRoot()
      const card = within(view.getByRole('region', { name: 'GIS capability guidance' }))
      const [pack, preset, deferred, runtime] = card.getAllByRole('listitem').map(element => within(element))
      const inspect = pack!.getByRole('button', { name: 'Inspect pack gis-pack-terrain-hydro' })
      expect(pack!.getByText(/Launcher, then restart/)).toBeTruthy()
      expect(preset!.getByText(/before sending the first message/)).toBeTruthy()
      expect(preset!.getByText(/Recommended presets.*remote-sensing/)).toBeTruthy()
      expect(preset!.queryByRole('button', { name: /Inspect pack/ })).toBeNull()
      expect(deferred!.getByText(/gis_set_active_tools.*next step/)).toBeTruthy()
      expect(runtime!.getByText(/host runtime, OCI worker, or GPU is unavailable/)).toBeTruthy()
      expect(runtime!.getByText(/Blocker.*CUDA_UNAVAILABLE/)).toBeTruthy()
      expect(runtime!.getByText(/Check the affected component in Doctor/)).toBeTruthy()
      fireEvent.click(inspect)
      expect(b.sidebarRight.openTabIn).toHaveBeenCalledWith(SID, 'gis-content-center', { params: { packId: 'gis-pack-terrain-hydro' } })
      fireEvent.click(deferred!.getByRole('button', { name: 'Fill draft for hydro.watershed' }))
      expect(view.getByRole('textbox').textContent).toContain('Help me confirm the next step for hydro.watershed.')
      expect(b.prompt).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it('shows recorded workflow stage, verified time, node counts, sample counts and blocker in Chinese', async () => {
    const result = { ok: true, readback: {
      run: { runId: WORKFLOW_RUN_ID, state: 'paused', error: { code: 'BUDGET_EXCEEDED' } },
      stage: 'tile-checkpoint',
      verifiedFacts: [{ name: 'durationMs', value: 1250, unit: 'ms' }],
      completedNodes: 2, totalNodes: 5,
      nodes: [{ nodeId: 'tiles', fanOutProgress: { total: 12, completed: 4, reused: 1, failed: 2, pending: 6 } }],
    } }
    const b = await bench([
      toolResult(3, 'status', 'gis.workflow.status', '{}', { content: [{ type: 'text', text: JSON.stringify(result) }] }),
    ], 'zh')
    try {
      const card = within(b.runtime.renderRoot().getByRole('region', { name: 'GIS 工作流' }))
      expect(card.getByText('已暂停')).toBeTruthy()
      expect(card.getByText('记录的阶段').nextElementSibling?.textContent).toBe('tile-checkpoint')
      expect(card.getByText('记录的耗时').nextElementSibling?.textContent).toBe('1250 毫秒')
      expect(card.getByText('已完成节点').nextElementSibling?.textContent).toBe('2')
      expect(card.getByText('节点总数').nextElementSibling?.textContent).toBe('5')
      expect(card.getByText('tiles 的批次样本')).toBeTruthy()
      expect(card.getByText('样本总数').nextElementSibling?.textContent).toBe('12')
      expect(card.getByText('已复用').nextElementSibling?.textContent).toBe('1')
      expect(card.getByText('待运行').nextElementSibling?.textContent).toBe('6')
      expect(card.getByText('阻塞原因').nextElementSibling?.textContent).toBe('BUDGET_EXCEEDED')
      expect(card.queryByRole('progressbar')).toBeNull()
      expect(card.queryByText(/\d+%/)).toBeNull()
      fireEvent.click(card.getByRole('button', { name: '打开工作流' }))
      expect(b.sidebarRight.openTabIn).toHaveBeenCalledWith(SID, 'workflow-canvas', { params: { workflowRunId: WORKFLOW_RUN_ID } })
    } finally {
      await b.runtime.dispose()
    }
  })

  it('keeps cross-session, failed, and unsafe outputs from opening previews', async () => {
    const b = await bench([
      toolResult(3, 'other-session', 'vector.buffer', '{}', { content: [{ type: 'text', text: JSON.stringify({
        sessionId: 'foreign-session', output: { path: 'private.gpkg' },
      }) }] }),
      toolResult(4, 'failed-output', 'terrain.derive', '{}', { content: [{ type: 'text', text: JSON.stringify({
        success: false, output: { path: 'unfinished.tif' },
      }) }] }),
      toolResult(5, 'escaped-output', 'map.statistics.chart', '{}', { content: [{ type: 'text', text: JSON.stringify({
        outputs: [{ path: '../other/chart.svg' }, { path: 'https://example.com/chart.svg' }],
      }) }] }),
    ], 'en')
    try {
      const view = b.runtime.renderRoot()
      expect(view.queryByRole('button', { name: /Preview|Fill draft/ })).toBeNull()
      expect(view.queryByText('private.gpkg')).toBeNull()
      expect(view.getByText('unfinished.tif')).toBeTruthy()
      expect(view.getByText('../other/chart.svg')).toBeTruthy()
      expect(b.sidebarRight.openResource).not.toHaveBeenCalled()
    } finally {
      await b.runtime.dispose()
    }
  })

  it.each([
    { attempts: 2, stopReason: 'no_improvement', caption: '末轮未改善，保留较早的最佳结果' },
    { attempts: 1, stopReason: 'passed', caption: '所有指标达到质检阈值' },
  ])('shows the published PNG and distinct QA round labels after $attempts attempts', async ({ attempts, stopReason, caption }) => {
    const sha256 = 'a'.repeat(64)
    const selectedArtifact = { file: 'layout.png', sha256, bytes: 512 }
    const first = {
      round: 1, pngSha256: sha256, adjustments: {},
      metrics: { blankRatio: 0.85, edgeClipRatio: attempts === 1 ? 0 : 0.025,
        clippedEdges: attempts === 1 ? [] : ['right'], contrastRatio: 3.2, labelOverlapRate: 0 },
    }
    const worse = {
      round: 2, pngSha256: 'b'.repeat(64), adjustments: { canvasPaddingMm: 1 },
      metrics: { blankRatio: 0.9, edgeClipRatio: 0.04, clippedEdges: ['top'], contrastRatio: 2.8, labelOverlapRate: 0.01 },
    }
    const result = JSON.stringify({
      success: true,
      output: { path: 'deliveries/production.json', sha256: 'c'.repeat(64), sizeBytes: 1024 },
      manifest: {
        layerCount: 3, pages: [], files: [selectedArtifact],
        visualQa: { maxRounds: 3, rounds: attempts === 1 ? [first] : [first, worse], selectedRound: 1, selectedArtifact, stopReason },
      },
    })
    const b = await bench([
      toolResult(3, 'gis-map', 'map.produce_cartography', '{"output":"deliveries"}', { content: [{ type: 'text', text: result }] }),
    ], 'zh')
    try {
      const view = b.runtime.renderRoot()
      const card = within(view.getByRole('region', { name: '地图制作' }))
      expect(card.getByText('最后尝试轮次').nextElementSibling?.textContent).toBe(String(attempts))
      expect(card.getByText('选用轮次').nextElementSibling?.textContent).toBe('1')
      expect(card.getByText(caption)).toBeTruthy()
      expect(card.getByRole('region', { name: '视觉质检' }).tabIndex).toBe(0)
      const rows = within(card.getByRole('table', { name: '视觉质检' })).getAllByRole('row')
      expect(rows).toHaveLength(attempts + 1)
      expect(within(rows[1]!).getByText('已选用')).toBeTruthy()
      expect(within(rows[1]!).getByText('85%')).toBeTruthy()
      expect(within(rows[1]!).getByText('3.2')).toBeTruthy()
      if (attempts === 2) {
        expect(within(rows[2]!).queryByText('已选用')).toBeNull()
        expect(within(rows[2]!).getByText('上')).toBeTruthy()
        expect(within(rows[2]!).getByText('4%')).toBeTruthy()
        expect(within(rows[2]!).getByText('1%')).toBeTruthy()
      }
      const png = card.getByRole('button', { name: '打开 deliveries/layout.png' })
      expect(card.getAllByRole('button', { name: /\.png$/ })).toHaveLength(1)
      await b.runtime.sessions.setProjection(SID, 'workingDirectory', '/w/other')
      fireEvent.click(png)
      expect(b.sidebarRight.openResource).toHaveBeenCalledWith('dsh-resource://file/session/s1/deliveries/layout.png')
    } finally {
      await b.runtime.dispose()
    }
  })

  it('renders Auto denial copy through the real machinery', async () => {
    const b = await bench([
      toolResult(
        3,
        'bash-1',
        'bash',
        '{"command":"rm -rf build","description":"Clean"}',
        {
          content: [{ type: 'text', text: 'Tool execution rejected by user' }],
          isError: true,
          error: {
            name: 'AutoReviewDeniedError',
            code: 'AUTO_REVIEW_DENIED',
            reason: '  precise scope\r\nwas not authorized  ',
          },
        },
      ),
    ])
    const view = b.runtime.renderRoot()

    expect(view.getByText('Rejected by Auto review')).toBeTruthy()
    expect(view.queryByText('Tool execution rejected by user')).toBeNull()
    const row = view.container.querySelector<HTMLElement>('[data-expandable]')
    expect(row).not.toBeNull()
    fireEvent.click(row!)

    expect(view.queryByText('IN')).toBeNull()
    expect(view.getByText('OUT')).toBeTruthy()
    expect(view.getByText('Tool was not executed. Reason: precise scope was not authorized')).toBeTruthy()
    expect(view.queryByText('Tool execution rejected by user')).toBeNull()
    await b.runtime.dispose()
  })

  it('does not let external skill or Cordis keyed rows hide an Auto denial', async () => {
    const denied = (seq: number, callId: string, name: string) => toolResult(
      seq,
      callId,
      name,
      '{}',
      {
        content: [{ type: 'text', text: 'Tool execution rejected by user' }],
        isError: true,
        error: {
          name: 'AutoReviewDeniedError',
          code: 'AUTO_REVIEW_DENIED',
          reason: 'outside the authorized scope',
        },
      },
    )
    const b = await bench([
      denied(3, 'skill-1', 'skill'),
      denied(4, 'cordis-1', 'cordis_define'),
    ])
    b.slots.register(
      { name: 'tool.call.toolview', key: 'skill' },
      () => <div data-testid="external-skill-row" />,
    )
    b.slots.register(
      { name: 'tool.call.toolview', key: 'cordis_define' },
      () => <div data-testid="external-cordis-row" />,
    )

    const view = b.runtime.renderRoot()
    expect(view.queryByTestId('external-skill-row')).toBeNull()
    expect(view.queryByTestId('external-cordis-row')).toBeNull()
    expect(view.getAllByText('Rejected by Auto review')).toHaveLength(2)
    await b.runtime.dispose()
  })

  it('renders top-level Cordis calls with lifecycle titles over the generic variants', async () => {
    const b = await bench([
      toolResult(3, 'cordis-1', 'cordis_runtime_inspect', '{"what":"api","name":"tools"}'),
      toolResult(4, 'cordis-2', 'cordis_run', '{"id":"dyn-2"}'),
      toolResult(5, 'cordis-3', 'cordis_stop', '{"id":"dyn-2"}'),
      toolResult(6, 'cordis-4', 'cordis_undefine', '{"id":"dyn-2"}'),
    ])
    const view = b.runtime.renderRoot()

    // Every one of these rows is user-visible on each model define/run, so each
    // names its act and carries the package id rather than falling back to the
    // generic "Tool call · <name> · <id>" row.
    const rowText = (name: string) => view.container.querySelector(`[data-tool="${name}"]`)?.textContent
    expect(rowText('cordis_runtime_inspect')).toContain('Query Cordis environment')
    expect(rowText('cordis_run')).toContain('Run Cordis Plugindyn-2')
    expect(rowText('cordis_stop')).toContain('Stop Cordis Plugindyn-2')
    expect(rowText('cordis_undefine')).toContain('Remove Cordis Plugindyn-2')
    // No run-control verb is a code row; the program is cordis_define's, and its
    // own keyed card owns that rendering.
    expect(view.container.querySelector('[data-variant="code"]')).toBeNull()
    await b.runtime.dispose()
  })

  it('file-path clicks travel owner openFile → chat inject → the right Sidebar', async () => {
    const b = await bench([toolResult(3, 'c1', 'read', '{"path":"src/a.ts"}')])
    const view = b.runtime.renderRoot()
    view.getByText('src/a.ts').click()
    await vi.waitFor(() => {
      expect(b.sidebarRight.openResource).toHaveBeenCalledWith('dsh-resource://file/session/s1/src/a.ts')
    })
    // Nothing on this path reaches the local machine any more.
    expect(b.openWorkspacePath).not.toHaveBeenCalled()
    await b.runtime.dispose()
  })

  it('bash summary clicks open nothing at all', async () => {
    const b = await bench([toolResult(3, 'c1', 'bash')])
    const view = b.runtime.renderRoot()
    view.getByText('Build').click()
    expect(b.sidebarRight.openResource).not.toHaveBeenCalled()
    expect(b.openWorkspacePath).not.toHaveBeenCalled()
    await b.runtime.dispose()
  })

  it('a live keyed registration takes over its tool row and unload reverts to the fallback', async () => {
    const b = await bench([toolResult(3, 'c2', 'mystery', '{"n":1}')])
    const view = b.runtime.renderRoot()
    expect(view.getByText('Tool call')).toBeTruthy()
    let dispose = (): void => {}
    dispose = b.slots.register(
      { name: 'tool.call.toolview', key: 'mystery' },
      () => <div data-testid="mystery-row" />)
    await b.runtime.flush()
    // Per-key version tick: the row flipped without a remount of the view.
    expect(view.getByTestId('mystery-row')).toBeTruthy()
    expect(view.queryByText('Tool call')).toBeNull()
    dispose()
    await b.runtime.flush()
    expect(view.queryByTestId('mystery-row')).toBeNull()
    expect(view.getByText('Tool call')).toBeTruthy()
    await b.runtime.dispose()
  })

  it('a duplicate key registration fails loud at load', async () => {
    const b = await bench([])
    expect(() => b.slots.register(
      { name: 'tool.call.toolview', key: 'bash' },
      () => null,
    )).toThrow(/key "bash"/)
    await b.runtime.dispose()
  })

  it('the inject channel feeds (sessionId) => I into the row component', async () => {
    const b = await bench([toolResult(3, 'c3', 'probe', '{"x":1}')])
    const poked: string[] = []
    b.slots.register({
      name: 'tool.call.toolview',
      key: 'probe',
      // Two-way business face: data derived from the session id out, a
      // callback closing over it back in — the askuser-pattern inject shape.
      inject: (sessionId: SessionId) => ({
        mark: `for:${sessionId}`,
        poke: () => { poked.push(sessionId) },
      }),
    }, ({ mark, poke }: ToolCallViewProps & { mark: string; poke: () => void }) => (
      <button data-testid="probe-row" onClick={poke}>{mark}</button>
    ))
    const view = b.runtime.renderRoot()
    const row = view.getByTestId('probe-row')
    expect(row.textContent).toBe(`for:${SID}`)
    row.click()
    expect(poked).toEqual([SID])
    await b.runtime.dispose()
  })
})

describe('registrant declaration injection', () => {
  it('runs a registrant before ui-tool and waits on the actual toolview declaration', async () => {
    const runtime = await SlotTestRuntime.create()
    runtime.ctx.provide('fileDrag', { actions: { prepare: async () => ({ start: () => true, release: () => {} }), reportFailure: () => {} }, read: () => undefined } satisfies import('@deepseek-ai/cordis').Context['fileDrag'])
    runtime.remote.provideNamespaces({
      session: {
        openWorkspacePath: vi.fn(async () => ({ ok: true, value: { opened: true } })),
      },
    })
    runtime.ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
    runtime.ctx.provide('connection', { state: createSnapshotStore('connected') } as never)
    runtime.ctx.provide('layout', { openDetails: vi.fn(), closeDetails: vi.fn() })
    runtime.ctx.provide('sidebarRight', { openResource: vi.fn() } as never)
    runtime.ctx.provide('uiWorkspace', {
      openWorkspace: vi.fn(async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
        beforeOpen(SID)
      }),
      openSession: vi.fn(),
    } as never)
    const locale = new LocaleRuntime(runtime.ctx)
    runtime.ctx.provide('locale', locale)
    runtime.slots.installLocale(locale)
    runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
    await runtime.mount({ inject: [...injectMenus], apply: applyMenus })
    await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)

    // Third-party posture, mounted BEFORE ui-conversation. Plugin apply runs,
    // while slots.inject waits for the declaration itself.
    let applyRuns = 0
    const registrantApply = (registrantCtx: typeof runtime.ctx): void => {
      applyRuns += 1
      registrantCtx.slots.inject('tool.call.toolview', () => registrantCtx.slots.register(
        { name: 'tool.call.toolview', key: 'late' }, () => null))
    }
    const late = runtime.ctx.plugin({
      name: 'late-registrant',
      inject: ['slots'],
      apply: registrantApply,
    })
    await Promise.resolve()
    await late.await()
    expect(applyRuns).toBe(1)
    expect(runtime.slots.entries('tool.call.toolview')).toHaveLength(0)

    // Mounting the package declares the slot and activates the waiting entry.
    await runtime.mount({ inject: [...injectConversation], apply: applyConversation })
    await runtime.mount({ inject: [...injectChat], apply: applyChat })
    await runtime.mount({ inject: [...injectTool], apply: applyTool })
    expect(runtime.slots.entries('tool.call.toolview').map(e => e.options.key))
      .toEqual(expect.arrayContaining(['bash', 'late']))
    await runtime.dispose()
  })
})
