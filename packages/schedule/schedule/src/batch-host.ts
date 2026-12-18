/** Web Session activation owns the batch consumer independently of client connections. */
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { batchRoot, BatchQueue, type ExecuteStep } from './batch-queue.ts'
import { proxyWatchdog } from './batch-watchdog.ts'
import { parseWorkflow, readWorkflow } from './frozen-workflow.ts'

const count = z.int().positive()
const rasterCounts = z.object({ width: count, height: count, cellCount: count, maxCells: count })
  .refine(m => m.cellCount > m.maxCells && m.cellCount % (m.width * m.height) === 0)

function dispatch(resolve: (id: SessionId) => Promise<Agent>): ExecuteStep {
  return async (id, step) => {
    const agent = await resolve(SessionId(id))
    const tools = agent.ctx.get('tools')
    if (!tools || agent.session.id !== id) throw new Error('Batch Session unavailable')
    return agent.runMaintenance(async (signal) => {
      const call = { type: 'tool-call' as const, id: ToolCallId(randomUUID()), name: step.tool, arguments: step.arguments }
      const { results } = await tools.execute({ agent, calls: [call], signal, maxParallelToolCalls: 1 })
      const [reply] = results
      if (results.length !== 1 || reply?.callId !== call.id) throw new Error('Missing native result')
      const { result } = reply
      if (result.isError) {
        const info = result.error.info
        if (info?.publicationOutcome === 'unknown') return { ok: false, code: 'UNKNOWN_PUBLICATION' }
        if (step.tool === 'raster.inspect' && info?.code === 'INPUT_SIZE') {
          const metrics = rasterCounts.safeParse(info.metrics)
          if (metrics.success) return { ok: false, code: 'RASTER_DIMENSION_EXCEEDED', ...metrics.data }
        }
        return { ok: false, code: info?.code ?? 'UNKNOWN' }
      }
      const value = result.value
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        if (value.crsWkt === null || value.crsWkt === '' || value.crs === null || value.crs === ''
          || value.code === 'CRS_MISSING' || value.code === 'MISSING_CRS') return { ok: false, code: 'MISSING_CRS' }
        if (value.success === false) return { ok: false, code: typeof value.code === 'string' ? value.code : 'UNKNOWN' }
      }
      return { ok: true, value }
    })
  }
}

/** Local operator entry point. This capability is never registered as a model tool or a remote method. */
export class BatchHost {
  private queue: BatchQueue | undefined
  private stopped = false
  private readonly root = batchRoot()

  constructor(private readonly ctx: Context, private readonly resolve: (id: SessionId) => Promise<Agent>) {
    if (existsSync(join(this.root, 'batch.sqlite'))) {
      try { this.start() } catch { ctx.logger.warn('Batch lock or storage unavailable. Check the owning Host before restarting.') }
    }
  }

  private open() {
    if (this.stopped) throw new Error('Batch Host stopped')
    if (!this.queue) {
      const file = join(this.root, 'watchdog.json')
      const config = existsSync(file) ? z.strictObject({
        socket: z.string().startsWith('/'), token: z.string().regex(/^[a-f0-9]{64}$/),
      }).parse(JSON.parse(readFileSync(file, 'utf8'))) : undefined
      this.queue = new BatchQueue(this.root, dispatch(this.resolve), config && proxyWatchdog(config.socket, config.token))
    }
    return this.queue
  }

  private start() {
    void this.open().drain().catch(() => {
      this.ctx.logger.warn('Batch storage or lease failed. Inspect pending publication intents before restarting.')
    })
  }

  /** Recheck the operator artifact against the committed prefix before admitting any native call.
   * @param input - Exported workflow to revalidate.
   * @param samples - Workspace directory or list of sample paths.
   * @returns The new batch identifier.
   */
  async submit(input: unknown, samples: string | readonly string[]): Promise<ReturnType<BatchQueue['enqueue']>> {
    const workflow = parseWorkflow(input)
    const stored = await readWorkflow(this.ctx.sessionPersistence, { ...workflow.source, original: workflow.binding.original })
    if (!isDeepStrictEqual(stored.workflow, workflow)) throw new Error('Edited workflow')
    const batch = this.open().enqueue(workflow, stored.cwd, samples)
    this.start()
    return batch
  }

  /** Read the local audit, including quarantine and reconciliation reasons.
   * @param batch - Identifier returned on admission.
   * @returns The local batch summary and individual item states.
   */
  audit(batch: string): ReturnType<BatchQueue['audit']> {
    return this.open().audit(batch)
  }

  /** Drain the in-flight call before disposing the Session activation provider. */
  async close(): Promise<void> {
    this.stopped = true
    await this.queue?.close()
  }
}
