/** Exact, directional exceptions to the shipped SDK/Desktop capability comparison. */
import { createRequire } from 'node:module'

export type ToolMode = 'standard' | 'ptc'

interface Exception {
  tool: string
  side: 'sdk' | 'desktop'
  reason: string
}

const sdkOnly = [
  'ask_user_question', process.platform === 'win32' ? 'pwsh' : 'bash', 'create_goal',
  'edit', 'get_goal', 'glob', 'grep', 'interrupt_agent', 'job_kill', 'job_list', 'job_output',
  'list_agents', 'plugin_manager', 'present', 'read', 'read_image', 'schedule_create',
  'schedule_edit', 'schedule_list', 'schedule_view', 'send_message', 'subagent', 'subagent_fork',
  'todo_write', 'update_goal', 'web_fetch', 'web_search', 'workflow', 'write',
]
const core = createRequire(import.meta.url)('@deepseek-ai/dsh-gis-core/bundle.json') as { includes_plugins: string[] }
const evidence = core.includes_plugins.find(id => id.endsWith('-evidence'))
if (evidence === undefined) throw new Error('GIS core is missing evidence queries')
const gisOnly = [
  'gis_discover_capabilities', 'gis.delivery.export', evidence.replace(/-evidence$/u, '-query').replaceAll('-', '.'), 'gis_metadata_index.query',
  'project.associate', 'project.create', 'project.query', 'project.session', 'project.update',
  'vector.reproject', 'workspace.discover', 'workspace.initializeDirectory', 'workspace.reference', 'workspace.resolve',
  'map.compliance_check', 'map.produce', 'dataset.attributes.clean', 'dataset.schema_validate', 'spatial.relate',
  'vector.buffer', 'vector.geometry.measure', 'vector.geometry.repair', 'vector.geometry.simplify',
  'vector.overlay.difference', 'vector.overlay.erase', 'vector.overlay.intersection', 'vector.overlay.union', 'vector.topology.validate',
]
const differences: Exception[] = [
  ...sdkOnly.map((tool): Exception => ({ tool, side: 'sdk', reason: 'General SDK tools are outside the GIS workbench.' })),
  ...gisOnly.map((tool): Exception => ({ tool, side: 'desktop', reason: 'The GIS workbench supplies domain tools.' })),
]

/** Both SDK executors compare against the same Web default. */
export const toolParityExceptions: Record<ToolMode, readonly Exception[]> = {
  standard: differences,
  ptc: differences,
}

/**
 * Compare actual step-admitted sets, rejecting both drift and unused exceptions.
 * @param mode - SDK executor compared with gis-core.
 * @param sdk - SDK capability names.
 * @param desktop - Desktop capability names.
 * @param exceptions - exact one-sided product differences with their rationale.
 */
export function assertToolParity(
  mode: ToolMode, sdk: readonly string[], desktop: readonly string[],
  exceptions = toolParityExceptions[mode],
): void {
  if (sdk.length === 0 || desktop.length === 0) throw new Error(`Empty tool inventory: ${mode}`)
  const only = {
    sdk: new Set(sdk.filter(name => !desktop.includes(name))),
    desktop: new Set(desktop.filter(name => !sdk.includes(name))),
  }
  const stale: string[] = []
  for (const exception of exceptions) {
    if (!exception.reason.trim()) throw new Error(`Tool exception requires a reason: ${exception.tool}`)
    if (!only[exception.side].delete(exception.tool)) stale.push(`${exception.side}:${exception.tool}`)
  }
  if (only.sdk.size || only.desktop.size || stale.length) {
    throw new Error([
      `SDK/Desktop tool mismatch: ${mode}`,
      `Missing from SDK: ${[...only.desktop].sort().join(', ') || '(none)'}`,
      `Only in SDK: ${[...only.sdk].sort().join(', ') || '(none)'}`,
      `Stale exceptions: ${stale.sort().join(', ') || '(none)'}`,
    ].join('\n'))
  }
}
