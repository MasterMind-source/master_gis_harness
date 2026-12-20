/** Workspace authorization and lifetime for local delivery. */
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Config } from './index.ts'
import { fail } from './receipt.ts'

/** Session used by the Host sandbox policy and delivery quota. */
export type DeliverySession = NonNullable<ToolRunContext['agent']>['session']

/** Capture the configured workspace identity and operation policy.
 * @param ctx - Host sandbox policy.
 * @param settings - Deployment configuration.
 * @returns Detached settings and a factory for a single export lifetime.
 */
export function deliveryOperation(ctx: Context, settings: Config) {
  const { python, workspaceRoot, maxSourceBytes, timeoutMs } = settings
  const config = Object.freeze({ python, workspaceRoot, maxSourceBytes, timeoutMs })
  const cwd = config.workspaceRoot
  if (
    !isAbsolute(config.python) || !Number.isSafeInteger(config.maxSourceBytes) ||
    config.maxSourceBytes < 1 || config.maxSourceBytes > 512 * 2 ** 20 ||
    !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 120000 ||
    cwd === '/' || realpathSync(cwd) !== cwd
  ) fail('CONFIG')
  const deployment = lstatSync(cwd, { bigint: true })
  if (!deployment.isDirectory()) fail('CONFIG')

  return {
    config,
    start(this: void, session: DeliverySession, caller: AbortSignal) {
      const deadline = performance.now() + config.timeoutMs
      const timer = AbortSignal.timeout(config.timeoutMs)
      const signal = AbortSignal.any([caller, timer])
      const tick = () => {
        if (timer.aborted || performance.now() >= deadline) fail('TIMEOUT')
        if (signal.aborted) fail('CANCELLED')
      }
      const policy = () => {
        tick()
        const info = lstatSync(cwd, { bigint: true })
        if (info.dev !== deployment.dev || info.ino !== deployment.ino || realpathSync(cwd) !== cwd) fail('ROOT_CHANGED')
        const p = ctx.sandboxPolicy.resolve({ session })
        if (
          session.header.cwd !== cwd ||
          p.workspaceRoot !== cwd ||
          (p.mode !== 'workspace-write' && p.mode !== 'danger-full-access') ||
          (p.sessionId !== undefined && p.sessionId !== session.id) ||
          p.additionalWritableRoots?.some(root => root.startsWith(cwd + sep))
        ) fail('WRITE_PERMISSION')
      }
      const scope: WorkspaceFileScope = { sessionId: session.id, workspaceRoot: cwd }
      return { session, scope, signal, deadline, tick, policy }
    },
  }
}
