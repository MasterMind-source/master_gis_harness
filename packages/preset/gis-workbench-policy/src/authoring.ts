/** Trusted offline starter trial for the authorized developer preset. */
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { GisHarnessError } from './errors.ts'

const driver = fileURLToPath(new URL('../../../../scripts/gis-authoring/trial.mjs', import.meta.url))

/** The model supplies a brief only. No source, path, shell arguments or installation targets. */
export const authoringTool: ToolDefinition = {
  name: 'gis_author_trial',
  description: 'Create, validate and trial a user-* GIS starter in a disposable offline sandbox. Use js or ts for WGS84 point count/bbox, workbench for read-only workspace inventory. Return review files and cleanup evidence. Never installs code.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['id', 'requirement', 'kind'],
    properties: {
      id: { type: 'string', description: 'Lowercase user- slug, e.g. user-point-count' },
      requirement: { type: 'string', description: 'Single-line requirement in Chinese or English, up to 320 characters' },
      kind: { type: 'string', enum: ['js', 'ts', 'workbench'] },
      profile: { type: 'string', description: 'Business profile for workbench only, default gis-core' },
      capabilities: { type: 'array', items: { type: 'string', enum: ['workspace.discover', 'workspace.reference'] } },
    },
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  },
  async execute(args, exec) {
    exec.signal.throwIfAborted()
    const cwd = exec.agent?.session.header.cwd
    const input = JSON.stringify(args)
    if (!cwd || input.length > 4096) throw new GisHarnessError('Check workspace and brief size.', 'INVALID_INPUT')
    // Let the bounded driver finish its finally block even on caller cancellation.
    const receipt = await new Promise<unknown>((resolve, reject) => {
      const child = execFile(process.execPath, [driver], {
        cwd, env: { NODE_OPTIONS: '--max-old-space-size=4096' }, maxBuffer: 65536, timeout: 90000,
      }, (error, stdout) => {
        if (error) {
          reject(new GisHarnessError('Trial failed. Check external workspace, runtime and cleanup.', 'RECOVERY_REQUIRED'))
          return
        }
        try { resolve(JSON.parse(stdout)) } catch (cause) {
          reject(new GisHarnessError('Invalid trial receipt. Inspect review files.', 'OUTCOME_UNKNOWN', { cause }))
        }
      })
      child.stdin?.on('error', reject)
      child.stdin?.end(input)
    })
    exec.signal.throwIfAborted()
    return receipt
  },
}
