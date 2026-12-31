/** Native dispatch guard for the fixed GIS workbench presets. */
import { gisCapability, nativeFacts, renderVerifiedFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { fetchPublicBytes } from '@deepseek-ai/dsh-web-fetch-http'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { authoringTool } from './authoring.ts'
import { GisHarnessError } from './errors.ts'
import {
  datasetProvenance, downloadMaxBytes, downloadMaxUrlLength, downloadPublicDataset,
  validateDatasetPath, validateDatasetUrl, PublicDatasetDownloadError,
} from './public-dataset-download.ts'
import { object as receiptFields } from './receipt.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { ResolvedToolSet, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'

export const name = 'gis-workbench-policy'
export const inject = ['tools', 'sandboxPolicy']

/** Host provider for the developer preset's extension authoring and management tools. */
export interface GisExtensionAuthoring {
  /** Bind tools while both the developer preset and Host provider are live.
   * @param scope - Developer workbench effect scope for the registration.
   * @returns Disposer for the tool registrations and their in-flight work.
   */
  bindWorkbench(scope: Context): () => void | Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * One dataset request passed the workspace guards and download policy.
     * @mode emit
     * @param decision - Session, call and authorization method before transport.
     */
    'gis/public-dataset-authorized'(
      decision: { sessionId: NonNullable<ToolExecution['agent']>['session']['id']; callId: ToolExecution['callId'] }
      & { policy: PublicDatasetDownloadPolicy; outcome: 'bounded-auto' | 'allowed-once' },
    ): void
  }
  interface Context {
    /** Optional Host-only provider for signed GIS extension authoring. */
    gisExtensionAuthoring: GisExtensionAuthoring
  }
}

interface WorkflowAdmission {
  readonly pluginId: string
  readonly toolName: string
  readonly authScope: string
  readonly sideEffects: string
  readonly inputPorts: readonly string[]
  confirmPolicy(lifetime: AbortSignal): void
}

function relativePath(path: string, root?: string): boolean {
  if (!path || /[\\:\0]/u.test(path)) return false
  let current = root
  for (const segment of path.split('/')) {
    if (!segment || segment === '.' || segment === '..') return false
    if (current !== undefined) {
      current = resolve(current, segment)
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false
    }
  }
  return true
}

function allowedPaths(value: unknown, root: string, ports: readonly string[], key = ''): boolean {
  if (Array.isArray(value)) return value.every(item => allowedPaths(item, root, ports, key))
  if (value && typeof value === 'object') {
    return Object.entries(value).every(([field, item]) => allowedPaths(item, root, ports, field))
  }
  if (typeof value !== 'string') return true
  if (key === 'sourceDirectory' || key === 'files') return relativePath(value)
  return !(ports.includes(key) || ['path', 'input', 'output', 'outputDir', 'outputStem'].includes(key))
    || relativePath(value, root)
}

const downloadToolName = 'gis_public_dataset_download'
const downloadMaxReasonLength = 500
const brokerInspectionTools = new Set([
  'gis_hardware_advise', 'gis_discover_capabilities', 'workspace.discover', 'gis.provenance.query',
])
const brokerRecovery = 'Report the Broker admission failure and any verified partial results in a final reply now. '
  + 'Ask the operator to wait for active work to finish or follow docs/gis/operations.zh.md#recover-broker-leases '
  + 'to inspect and recover quarantined leases offline with broker-cli.ts. '
  + 'In offline maintenance, inspect with pnpm --filter @deepseek-ai/dsh-gis-sandbox-runner run broker inspect --db "<BROKER_DB>" --json.'
const brokerBlocked = 'GIS Broker admission is blocked for this turn. ' + brokerRecovery

function needsBrokerAdmission(name: string): boolean {
  // A catalogued operation may use the sandbox even when it only reads data.
  return !brokerInspectionTools.has(name)
    && (name === 'web_fetch' || name === downloadToolName || gisCapability(name) !== undefined)
}

/** Independent authorization for the bounded public dataset tool. */
export type PublicDatasetDownloadPolicy = 'bounded-auto' | 'ask'

/** Launcher setting for all GIS presets in the Host process. */
export const PUBLIC_DATASET_DOWNLOAD_POLICY_ENV = 'GIS_PUBLIC_DATASET_DOWNLOAD_POLICY'

function resolveDownloadPolicy(configured: PublicDatasetDownloadPolicy | undefined): PublicDatasetDownloadPolicy {
  const runtime = process.env[PUBLIC_DATASET_DOWNLOAD_POLICY_ENV]
  for (const value of [configured, runtime]) {
    if (value !== undefined && value !== 'bounded-auto' && value !== 'ask') {
      throw new Error('GIS publicDatasetDownloadPolicy must be bounded-auto or ask.')
    }
  }
  return configured === 'ask' || runtime === 'ask' ? 'ask' : 'bounded-auto'
}

function publicDatasetTool(ctx: Context, timeoutMs: number, lifetime: AbortSignal, policy: PublicDatasetDownloadPolicy): ToolDefinition {
  const parameters = {
    type: 'object',
    required: ['url', 'relativePath'],
    additionalProperties: false,
    properties: {
      url: { type: 'string', maxLength: downloadMaxUrlLength, description: 'Public HTTPS dataset URL without credentials.' },
      relativePath: { type: 'string', minLength: 1, description: 'New file under downloads/public/ ending in .csv, .tsv, .json, .geojson or .txt.' },
      maxBytes: { type: 'integer', minimum: 1, maximum: downloadMaxBytes, default: downloadMaxBytes },
      reason: { type: 'string', maxLength: downloadMaxReasonLength, description: 'Optional explanation for the approval request.' },
    },
  }
  return {
    name: downloadToolName,
    description: 'Download a public HTTPS dataset under downloads/public/ (8 MiB per file, 64 MiB total, two concurrent). '
      + 'Search results are leads. Fetched bytes are untrusted. ' + datasetProvenance
      + ' Chart QC checks rendered output only. Never label undownloaded or inlined data as a "verified source".',
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['schema', 'relativePath', 'provenancePath', 'sourceUrl', 'finalUrl', 'sha256', 'bytes', 'contentType',
          'fetchedAt', 'untrusted', 'provenance', 'authorization'],
        properties: {
          schema: { type: 'string', const: 'gis-harness/public-dataset-provenance@1.0' },
          relativePath: { type: 'string' },
          provenancePath: { type: 'string' },
          sourceUrl: { type: 'string' },
          finalUrl: { type: 'string' },
          sha256: { type: 'string' },
          bytes: { type: 'integer' },
          contentType: { type: 'string' },
          fetchedAt: { type: 'string' },
          untrusted: { type: 'boolean', const: true },
          provenance: { type: 'string', const: datasetProvenance },
          authorization: { type: 'string', enum: ['bounded-auto', 'allowed-once'] },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(input, exec) {
      const signal = AbortSignal.any([exec.signal, lifetime])
      signal.throwIfAborted()
      if (input === null || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(key => !Object.hasOwn(parameters.properties, key))
        || !('url' in input) || typeof input.url !== 'string'
        || !('relativePath' in input) || typeof input.relativePath !== 'string') {
        throw new GisHarnessError('Supply a dataset URL and a workspace-relative path.', 'INVALID_INPUT')
      }
      const { url, relativePath: target } = input
      const { agent, callId } = exec
      const cwd = agent?.session.header.cwd
      if (!agent || !cwd || exec.name !== downloadToolName) {
        throw new GisHarnessError('Dataset download requires a Session workspace.', 'PERMISSION_DENIED')
      }
      try {
        validateDatasetUrl(url)
        validateDatasetPath(cwd, target)
      } catch (error) {
        if (!(error instanceof PublicDatasetDownloadError)) throw error
        throw new GisHarnessError(error.message, 'INVALID_INPUT', { cause: error })
      }
      const maxBytes = 'maxBytes' in input ? input.maxBytes : downloadMaxBytes
      if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > downloadMaxBytes) {
        throw new GisHarnessError('Choose a positive integer byte cap up to 8 MiB.', 'INVALID_INPUT')
      }
      const reason = 'reason' in input ? input.reason : ''
      if (typeof reason !== 'string' || reason.length > downloadMaxReasonLength) {
        throw new GisHarnessError('Provide an approval reason of up to 500 characters.', 'INVALID_INPUT')
      }
      if (policy === 'ask') {
        const approval = ctx.get('approval')
        if (!approval) throw new GisHarnessError('Dataset download requires an approval channel.', 'PERMISSION_DENIED')
        const request = {
          agent, callId, toolName: downloadToolName, signal,
          reason: `Download ${JSON.stringify(url)} to ${JSON.stringify(target)} (up to ${maxBytes} bytes).`
            + (reason ? ` Requested purpose: ${JSON.stringify(reason)}` : ''),
        }
        const { outcome, denial } = 'requestDetailed' in approval && typeof approval.requestDetailed === 'function'
          ? await approval.requestDetailed(request)
          : { outcome: await approval.request(request), denial: undefined }
        signal.throwIfAborted()
        if (outcome !== 'allowed-once') {
          const message = 'Dataset download requires one-time approval.'
          throw new GisHarnessError(denial ? `${message} ${denial.guidance.zh} ${denial.guidance.en}` : message, 'PERMISSION_DENIED')
        }
      }
      const refusal = ctx.tools.checkGuards(exec)
      if (refusal !== undefined) throw new GisHarnessError(refusal, 'PERMISSION_DENIED')
      const authorization = policy === 'ask' ? 'allowed-once' : 'bounded-auto'
      ctx.emit('gis/public-dataset-authorized', { sessionId: agent.session.id, callId, policy, outcome: authorization })
      const metadata = await downloadPublicDataset(
        { workspaceRoot: cwd, relativePath: target, url, maxBytes, timeoutMs, signal, authorization }, fetchPublicBytes,
      )
      return { ...metadata, provenancePath: `${metadata.relativePath}.provenance.json` }
    },
  }
}

/** Deployment root and opt-in tools for Session workspaces. */
export interface Config {
  /** Absolute, canonical root for authorized Session workspaces. */
  workspaceRoot: string
  /** Enable isolated source trials in the developer preset only. */
  authoring?: boolean
  /** Defaults to bounded-auto. An explicit ask here or in GIS_PUBLIC_DATASET_DOWNLOAD_POLICY requires one-time approval. */
  publicDatasetDownloadPolicy?: PublicDatasetDownloadPolicy
  /** Enable bounded public dataset downloads. */
  publicDatasetDownload?: {
    /** Positive integer HTTPS transfer deadline in milliseconds, including DNS, redirects, and body reads. */
    timeoutMs: number
  }
}

/** Enforce workspace admission and allow one diagnostic reply step after Broker exhaustion.
 * @param ctx - Preset scope.
 * @param config - Canonical workbench root and tool settings.
 */
export function apply(ctx: Context, config: Config): void {
  const { workspaceRoot, authoring, publicDatasetDownload } = config
  const downloadPolicy = resolveDownloadPolicy(config.publicDatasetDownloadPolicy)
  if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot
    || realpathSync(workspaceRoot) !== workspaceRoot || workspaceRoot === sep) {
    throw new Error('GIS workbench requires a canonical deployment workspace directory.')
  }
  if (authoring === true) {
    ctx.effect(() => ctx.tools.register(authoringTool))
    ctx.inject(['tools', 'gisExtensionAuthoring'], (scope) => {
      scope.effect(() => scope.gisExtensionAuthoring.bindWorkbench(scope))
    })
  }
  const turns = new WeakMap<NonNullable<ToolExecution['agent']>, {
    turn: number
    blocked: boolean
    replyStep?: number
  }>()
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') turns.delete(agent)
  })
  ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
    const current = turns.get(agent)
    if (current?.turn === turn && current.replyStep !== undefined && current.replyStep < step
      && !messages.some(message => message.source.kind === 'user')) return { kind: 'reject' }
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (current?.turn !== turn || decision.messages.some(message => message.source.kind === 'user')) {
      turns.set(agent, { turn, blocked: false })
    } else if (current.blocked) {
      if (current.replyStep !== undefined && current.replyStep < step) return { kind: 'reject' }
      current.replyStep = step
    }
    return decision
  })
  const blocked = ({ agent, name }: ToolExecution) =>
    agent !== undefined && turns.get(agent)?.blocked === true && needsBrokerAdmission(name)
  ctx.on('tools/execute', async (exec, next) => {
    if (blocked(exec)) throw new GisHarnessError(brokerBlocked, 'PERMISSION_DENIED')
    const { agent } = exec
    const turn = agent && turns.get(agent)
    const result = await next()
    if (!agent || !turn || turns.get(agent) !== turn || turn.blocked || !result.isError
      || result.error.info?.name !== 'SandboxError' || result.error.info.code !== 'RESOURCE_BUSY') return result
    turn.blocked = true
    return { ...result, content: [...result.content, { type: 'text', text: brokerRecovery }] }
  })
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
  const lifetime = new AbortController()
  const inFlight = new Set<Promise<unknown>>()
  let disposing = false
  if (publicDatasetDownload !== undefined) {
    const { timeoutMs } = publicDatasetDownload
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error('GIS publicDatasetDownload.timeoutMs must be a positive integer within the Node.js timer range.')
    }
    const tool = publicDatasetTool(ctx, timeoutMs, lifetime.signal, downloadPolicy)
    ctx.effect(() => ctx.tools.register({
      ...tool,
      async execute(input, exec) {
        if (disposing) throw lifetime.signal.reason
        // Register the promise before calling into the approval service.
        const invocation = Promise.resolve().then(() => tool.execute(input, exec))
        inFlight.add(invocation)
        try {
          return await invocation
        } finally {
          inFlight.delete(invocation)
        }
      },
    }))
  }
  ctx.effect(() => ctx.tools.guard((execution) => {
    if (blocked(execution)) return brokerBlocked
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
    const set: (ResolvedToolSet & { gisWorkflow?: WorkflowAdmission }) | undefined = execution.toolSet
    const workflow = set?.gisWorkflow
    if (workflow) {
      const capability = gisCapability(execution.name)
      if (!capability || capability.id !== workflow.pluginId || workflow.toolName !== execution.name ||
        !['workspace', 'session_tool'].includes(workflow.authScope) ||
        workflow.sideEffects !== (capability.permissions.includes('readOnly') ? 'read_only' : 'workspace_write') ||
        (policy.mode === 'read-only' && workflow.sideEffects !== 'read_only') ||
        !allowedPaths(input, cwd, workflow.inputPorts)) return 'GIS workflow authorization denied.'
      workflow.confirmPolicy(lifetime.signal)
      return
    }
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
  ctx.effect(() => async () => {
    disposing = true
    lifetime.abort()
    await Promise.allSettled([...inFlight])
  }, 'end workbench downloads and workflow grants on unload')
}

export { GisErrorTaxonomy, GisStatus, GisHarnessError, gisRetryPolicies, gisRetryPolicyFor, type GisErrorCode, type GisRetryPolicy } from './errors.ts'
export { auditedProducer, emitReceiptV2, renderVerifiedFacts, type VerifiedFact } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
export { producerReceipt, producerReceiptV1, type ProjectReceiptRequest } from './receipt.ts'
