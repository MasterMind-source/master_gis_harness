/** Cartography exchange on the same Session worker that produced the visible frame. */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { QgisLayoutBridge } from './index.ts'
import { wire } from './protocol.ts'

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
    description: 'Read the current QGIS project revision, ordered layers, data digests, print layouts and map frames.',
    parameters: {}, output,
    async execute(_args, execution) {
      return project(execution).inspect()
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'gis.qgis.sync',
    description: 'Edit the in-memory QGIS preview at the inspected revision. Use visibility (layerId, visible), order (layerIds), '
      + 'style (layerId, approved QML/SLD assetId), template (name, approved QPT assetId) or frame '
      + '(layoutId, frameId, layerIds, extent [west,south,east,north] in frame CRS). The saved file stays unchanged.',
    parameters: {
      revision: { type: 'integer', required: true },
      edit: { type: 'object', additionalProperties: true, required: true, description: 'An action and its fields.' },
    },
    output,
    async execute({ revision, edit }, execution) {
      const parsed = wire.edit.safeParse(edit)
      if (!parsed.success) throw new ToolArgsError(['Specify one supported QGIS edit action and its fields.'])
      return project(execution).sync(revision, parsed.data)
    },
  })))
}
