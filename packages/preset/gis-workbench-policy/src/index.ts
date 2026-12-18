/** Native dispatch guard for the fixed GIS workbench presets. */
import { gisCapability, nativeFacts, renderVerifiedFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { authoringTool } from './authoring.ts'
import { object as receiptFields } from './receipt.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-tools'

export const name = 'gis-workbench-policy'
export const inject = ['tools', 'sandboxPolicy']

/** Deployment root for Session workspaces. */
export interface Config {
  /** Absolute, canonical root for authorized Session workspaces. */
  workspaceRoot: string
  /** Enable isolated source trials in the developer preset only. */
  authoring?: boolean
}

/** @param ctx - Preset scope. @param config - Canonical workbench deployment root. */
export function apply(ctx: Context, { workspaceRoot, authoring }: Config): void {
  if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot
    || realpathSync(workspaceRoot) !== workspaceRoot || workspaceRoot === sep) {
    throw new Error('GIS workbench requires a canonical deployment workspace directory.')
  }
  if (authoring === true) ctx.effect(() => ctx.tools.register(authoringTool))
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const sessionId = exec.agent?.session.id
    const plugin = gisCapability(exec.name)?.id
    if (!plugin || !sessionId || result.isError || decision.kind !== 'accept' || 'content' in decision
      || 'value' in decision || result.content.length !== 1) return decision
    const part = result.content[0]
    if (part?.type !== 'text' || !part.text.startsWith('{')) return decision
    let native: Record<string, unknown>
    try { native = receiptFields(JSON.parse(part.text)) }
    catch (_nonJson) { return decision }
    const workbench = { tool: exec.name, plugin, sessionId, callId: exec.callId }
    const verifiedFacts = nativeFacts(native, workbench)
    if (!verifiedFacts) return decision
    const text = JSON.stringify({ ...native, workbench, receiptVersion: 'gis.receipt.v2',
      verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) })
    return { ...decision, content: [{ type: 'text', text }] }
  })
  ctx.effect(() => ctx.tools.guard((execution) => {
    const session = execution.agent?.session
    if (session?.header.cwd === undefined) return 'GIS tools require a Session workspace.'
    const cwd = session.header.cwd
    const pathFromRoot = relative(workspaceRoot, cwd)
    if (pathFromRoot === '..' || pathFromRoot.startsWith('..' + sep) || isAbsolute(pathFromRoot)) {
      return 'The Session workspace is outside the GIS deployment root.'
    }
    let canonicalPath: string
    try { canonicalPath = realpathSync(cwd) } catch (_unavailable) {
      return 'The Session workspace is unavailable.'
    }
    if (canonicalPath !== cwd) return 'GIS tools require a canonical Session workspace.'
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (policy.workspaceRoot !== session.header.cwd) return 'GIS tools require access to the Session workspace.'
    const input = execution.arguments
    if (execution.name === 'working_directory') {
      if (input !== null && typeof input === 'object' && 'cd' in input) {
        return 'GIS tools use the fixed Session workspace directory.'
      }
      return
    }
    if (policy.mode !== 'read-only' || execution.name === 'skill' || gisCapability(execution.name)?.permissions.includes('readOnly')) return
    if (execution.name === 'gis_ext_gdal_ogr.run' && input !== null && typeof input === 'object'
      && 'algorithm_id' in input && input.algorithm_id === 'gdal.info.raster') return
    return 'This GIS tool requires a writable Session workspace.'
  }))
}

export { GisErrorTaxonomy, GisStatus, GisHarnessError, gisRetryPolicies, gisRetryPolicyFor, type GisErrorCode, type GisRetryPolicy } from './errors.ts'
export { auditedProducer, emitReceiptV2, renderVerifiedFacts, type VerifiedFact } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
export { producerReceipt, producerReceiptV1, type ProjectReceiptRequest } from './receipt.ts'
