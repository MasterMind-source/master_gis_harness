/** Export a reviewed sequence of committed native tool calls for local replay. */
import { createHash } from 'node:crypto'
import { readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { WorkflowSchemaValidationError } from '@deepseek-ai/dsh-gis-agent-planning'
import type { SessionInspection, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'

const path = z.string().min(1).refine(value => !isAbsolute(value) && !value.split(sep).includes('..'))
const step = z.strictObject({
  callId: z.string().min(1),
  tool: z.string().regex(/^[\w.-]+$/),
  parameters: z.record(z.string(), z.json()),
  expect: z.literal('success'),
})
const schema = z.strictObject({
  version: z.literal('workflow.v1'),
  source: z.strictObject({
    sessionId: z.string().min(1), eventCount: z.int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/), verified: z.literal(true),
  }),
  binding: z.strictObject({ type: z.literal('workspace-file'), placeholder: z.literal('$sample'), original: path }),
  steps: z.array(step).nonempty(),
}).refine(value => new Set(value.steps.map(s => s.callId)).size === value.steps.length
  && value.steps.some(s => hasBinding(s.parameters)))

/** Versioned local operator artifact. The digest covers the reviewed event prefix. */
export type FrozenWorkflow = z.infer<typeof schema>

function hasBinding(value: unknown): boolean {
  return value === '$sample' || (typeof value === 'object' && value !== null && Object.values(value).some(hasBinding))
}

function replace(parameters: unknown, from: string, to: string): string {
  return JSON.stringify(parameters, (_key, value: unknown) => value === from ? to : value)
}

/**
 * Pair each call with its successful result in the same model step, preserving call order.
 * @param inspection - Validated storage records in sequence order.
 * @param review - Operator approval of the exact event prefix and original sample.
 * @returns A closed template with whole-value path substitutions.
 */
export function freezeWorkflow(inspection: SessionInspection, review: {
  verified: boolean
  original: string
  eventCount: number
}): FrozenWorkflow {
  const { events, meta } = inspection
  if (!Object.is(review.verified, true) || review.eventCount !== events.length || review.original === '$sample') {
    throw new Error('Unverified Session')
  }
  const pending = new Map<string, { turn: number; step: number }>()
  const steps = []
  for (const [i, event] of events.entries()) {
    if (event.seq !== i) throw new Error('Noncontiguous Session')
    if (event.type === 'tool/call') {
      const { name, callId, arguments: raw } = event.data
      const args: unknown = JSON.parse(raw)
      if (hasBinding(args)) throw new Error('Reserved sample placeholder')
      pending.set(callId, event.data)
      const parameters: unknown = JSON.parse(replace(args, review.original, '$sample'))
      steps.push({ callId, tool: name, parameters, expect: 'success' })
    } else if (event.type === 'tool/result') {
      const { message, turn, step, error } = event.data
      const call = pending.get(message.toolCallId)
      if (message.isError || error || !call || call.turn !== turn || call.step !== step) throw new Error('Unverified tool result')
      pending.delete(message.toolCallId)
    }
  }
  if (pending.size) throw new Error('Incomplete tool sequence')
  return parseWorkflow({
    version: 'workflow.v1',
    source: { sessionId: meta.id, eventCount: events.length, verified: true,
      sha256: createHash('sha256').update(JSON.stringify(events)).digest('hex') },
    binding: { type: 'workspace-file', placeholder: '$sample', original: review.original }, steps,
  })
}

/**
 * Read the approved prefix from persistence before exporting or admitting a workflow.
 * @param storage - Host Session store.
 * @param source - Operator-selected Session and approved prefix.
 * @param directory - Optional export destination. Existing exports are never overwritten.
 * @returns The frozen workflow and its Session workspace.
 */
export async function readWorkflow(storage: SessionPersistence, source: {
  sessionId: string
  eventCount: number
  verified: boolean
  original: string
}, directory?: string): Promise<{ workflow: FrozenWorkflow; cwd: string }> {
  await storage.flush()
  const handle = await storage.open(SessionId(source.sessionId), 'read')
  try {
    const { events } = await handle.read(0, source.eventCount)
    const workflow = freezeWorkflow({ meta: handle.header, events, inheritedEventCount: handle.inheritedEventCount }, source)
    const cwd = handle.header.cwd
    if (!cwd || !isAbsolute(cwd)) throw new Error('Missing Session workspace')
    if (directory) writeFileSync(join(directory, 'workflow.v1.json'), JSON.stringify(workflow, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    return { workflow, cwd }
  } finally {
    await handle.close()
  }
}

/**
 * Decode an operator-supplied file before checking it against the stored prefix.
 * @param input - Parsed workflow JSON.
 * @returns Schema-checked workflow. Throws WorkflowSchemaValidationError with safe field and document hints.
 */
export function parseWorkflow(input: unknown): FrozenWorkflow {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new WorkflowSchemaValidationError(parsed.error.issues, 'v1')
  return parsed.data
}

/**
 * Bind a directory of regular files or a list of workspace-relative paths in code-unit order.
 * @param input - Parsed workflow JSON.
 * @param cwd - Canonical Session directory.
 * @param samples - Directory or explicit list, relative to cwd.
 * @returns Stable IDs, local sample paths and exact native tool arguments.
 */
export function bindWorkflow(input: unknown, cwd: string, samples: string | readonly string[]): {
  id: string
  sample: string
  steps: { tool: string; arguments: string; expect: 'success' }[]
}[] {
  const workflow = parseWorkflow(input)
  function checked(value: string) {
    const full = resolve(cwd, path.parse(value))
    if (realpathSync(full) !== full) throw new Error('Noncanonical sample')
    return full
  }
  const files = typeof samples === 'string'
    ? readdirSync(checked(samples), { withFileTypes: true }).filter(f => f.isFile()).map(f => join(samples, f.name))
    : samples
  const sorted = files.map((file) => {
    const full = checked(file)
    if (!statSync(full).isFile()) throw new Error('Expected regular sample')
    return relative(cwd, full)
  }).sort()
  if (!sorted.length || new Set(sorted).size !== sorted.length) throw new Error('Empty or duplicate samples')
  return sorted.map((sample, i) => ({
    id: 'sample_' + String(i + 1).padStart(3, '0'), sample,
    steps: workflow.steps.map(s => ({ tool: s.tool, arguments: replace(s.parameters, '$sample', sample), expect: s.expect })),
  }))
}
