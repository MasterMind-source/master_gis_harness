/** Cartography exchange on the same Session worker that produced the visible frame. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { QgisLayoutBridge } from './index.ts'
import { StudioError, wire } from './protocol.ts'

/** Secondary GIS extension slot. */
export const name = 'gis-qgis-layout-bridge'
/** The bridge only accesses already approved Studio projects. */
export const inject = ['gisQgisStudio', 'tools']

const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args: unknown, value: object) => [{ type: 'text' as const, text: JSON.stringify(value) }],
} as const

/** @param ctx - Scoped Studio and tool registry. */
export function apply(ctx: Context): void {
  const studio = ctx.gisQgisStudio
  const bridge: QgisLayoutBridge = { current: studio.current.bind(studio) }
  ctx.provide('gisQgisLayoutBridge', bridge)
  function project({ agent, signal }: ToolRunContext) {
    signal.throwIfAborted()
    const session = agent?.session
    if (!session?.header.cwd) throw new ToolArgsError(['Open a QGIS Studio project in this Session.'])
    return bridge.current(session.id, session.header.cwd)
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'gis.qgis.inspect',
    description: 'Read revision, ordered layers, data digests, print layouts and map frames for an existing .qgz or .qgs project open in this Session. '
      + 'Inspect standalone data files with file or format-specific tools.',
    parameters: {}, output,
    async execute(_args, execution) {
      return project(execution).inspect()
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'gis.qgis.sync',
    description: 'Edit the in-memory QGIS preview at the inspected revision. Use visibility (layerId, visible), order (layerIds), '
      + 'style (layerId, approved QML/SLD assetId), template (name, approved QPT assetId, optional replace), frame '
      + '(layoutId, frameId, layerIds, extent [west,south,east,north] in frame CRS), or render (layoutId). '
      + 'Asset edits also accept asset_id, version, and snapshotDigest or snapshot_id.',
    parameters: {
      revision: { type: 'integer', required: true },
      edit: { type: 'object', additionalProperties: true, required: true, description: 'An action and its fields.' },
    },
    output,
    async execute({ revision, edit }, execution) {
      const worker = project(execution)
      try {
        if (edit.action === 'render' && typeof edit.layoutId === 'string') {
          const { png, ...metadata } = await worker.renderLayout(edit.layoutId, revision)
          return { ...metadata, bytes: png.length }
        }
        const parsed = wire.edit.safeParse(edit)
        if (!parsed.success) throw new ToolArgsError(['Specify one supported QGIS edit action and its fields.'])
        const workflow = execution.toolSet && 'gisWorkflow' in execution.toolSet ? execution.toolSet.gisWorkflow : undefined
        const snapshotDigest = workflow === undefined ? undefined
          : workflow && typeof workflow === 'object' && 'assetSnapshotDigest' in workflow ? workflow.assetSnapshotDigest : null
        return await worker.sync(revision, parsed.data, { snapshotDigest, signal: execution.signal })
      } catch (error) {
        if (error instanceof StudioError) throw new ToolArgsError([error.message])
        throw error
      }
    },
  })))
}
