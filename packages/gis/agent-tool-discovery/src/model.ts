/** Model-facing GIS discovery, registered in the owning preset's scope. */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { RuntimeSources } from '@deepseek-ai/dsh-gis-plugin-catalog'
import type { Context } from '@deepseek-ai/cordis'

/** Registration ID of the capability discovery tool. */
export const discoveryToolId = 'gis.discover_capabilities'
/** Model-visible name of the capability discovery tool. */
export const discoveryToolName = 'gis_discover_capabilities'

export type RuntimeReader = (agent: Agent, signal: AbortSignal) => Promise<RuntimeSources>


/**
 * Register capability discovery for the selected preset.
 * @param ctx - Cordis context owning the registration.
 * @param presetId - Preset used to resolve current tool admission.
 * @param runtime - Reads live capability observations.
 */
export function installDiscoveryTool(ctx: Context, presetId: string, runtime: RuntimeReader): void {
  const definition = defineTool({
    name: discoveryToolName,
    description: 'Find GIS tools admitted in this step and discover related capabilities and skills. Candidate status describes its catalog design. Check the exact name in capabilities for current availability. For activation mode, select the required tool names with gis_set_active_tools and wait for the next step before calling them.',
    parameters: {
      text: { type: 'string', description: 'One case-insensitive substring of a name or category, such as map or topology. If a search returns no matches, try one shorter fragment or omit this field.' },
      limit: { type: 'integer', description: 'Maximum cards per group (1–20, default 10).' },
      expectedCatalogVersion: { type: 'string', description: 'Catalog version from a previous discovery.' },
      capabilities: { type: 'array', items: { type: 'string' }, description: 'Exact capability IDs, tool names, library pack or asset IDs, or approved extension tags to assess (up to 20).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, { agent, toolSet, signal }) {
      if (!agent || !toolSet) return { status: 'STEP_REQUIRED' }
      return ctx.gisAgentToolDiscovery.discoverCapabilities(agent, toolSet, args, ctx.gisPluginCatalog, presetId, runtime, signal)
    },
  })
  ctx.effect(() => ctx.tools.register(definition))
}
