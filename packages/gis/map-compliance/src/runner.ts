/** Sandboxed worker execution and bounded receipt validation. @module */
import { SandboxError, withSandbox, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { renderVerifiedFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { fileURLToPath } from 'node:url'
import { isAbsolute, parse, posix, resolve } from 'node:path'
import type { Config } from './index.ts'
import { failure, parseReceipt, complianceTool } from './schema.ts'
import { pinRules, type RulePin } from './rule-snapshot.ts'
import type { CallIdentity, Receipt, Request } from './schema.ts'

const ceilings = {
  maxFileBytes: 536870912, maxZones: 1000,
  maxOutputBytes: 8388608, memoryBytes: 4294967296, timeoutMs: 180000,
}

/** One local worker at a time; retain private files if process exit cannot be confirmed. */
export class ComplianceRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<ToolReceipt> | undefined
  private exitUnknown = false
  private readonly options: Config

  /**
   * @param config - Approved deployment paths and resource limits.
   * @param backend - Packaged compliance worker path.
   */
  constructor(config: Config, private readonly backend: string) {
    if (!posix.isAbsolute(config.python) || posix.resolve(config.python) !== config.python || config.python.includes('\0')
      || !posix.isAbsolute(config.qgisPrefix) || posix.resolve(config.qgisPrefix) !== config.qgisPrefix || config.qgisPrefix.includes('\0')
      || !/^[A-Za-z0-9_.-]{1,80}$/.test(config.qgisVersion)
      || !config.trustedRoots.length
      || config.trustedRoots.some(root => !isAbsolute(root) || root === parse(root).root || resolve(root) !== root || root.includes('\0'))) {
      throw failure('CONTRACT', 'Configure an absolute interpreter and canonical trusted roots')
    }
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    }
    if (config.memoryBytes < 1_073_741_824) throw failure('CONTRACT', 'PyQGIS requires at least 1 GiB memoryBytes')
    const { registryRoot } = config
    if (registryRoot !== undefined && (!isAbsolute(registryRoot) || registryRoot === parse(registryRoot).root
      || resolve(registryRoot) !== registryRoot || registryRoot.includes('\0'))) {
      throw failure('CONTRACT', 'Configure a canonical absolute rule registry root')
    }
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }

  /**
   * @param request - bounded compliance request.
   * @param root - authenticated Session workspace.
   * @param caller - native cancellation signal.
   * @param identity - authenticated Session and call IDs.
   * @param workflow - Trusted workflow invocation metadata when present.
   * @param authorize - Recheck publish permission after worker execution.
   * @returns Validated receipt after the worker exits and its temporary files are removed.
   */
  async execute(
    request: Request, root: string, caller: AbortSignal, identity: CallIdentity, workflow: unknown, authorize: () => void,
  ): Promise<ToolReceipt> {
    if (this.lifetime.signal.aborted || this.exitUnknown) throw failure('BACKEND_UNAVAILABLE', 'Worker is not available')
    if (this.pending) throw failure('BUSY', 'Wait for the active compliance check to finish')
    const pending = this.run(request, root, caller, identity, workflow, authorize)
    this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.exitUnknown = true
      throw error
    } finally { this.pending = undefined }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity,
    workflow: unknown, authorize: () => void): Promise<ToolReceipt> {
    const { python, trustedRoots, qgisPrefix, qgisVersion, registryRoot, ...limits } = this.options
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    signal.throwIfAborted()
    if (!isAbsolute(root) || resolve(root) !== root || !trustedRoots.some(dir => root === dir || root.startsWith(dir + '/'))) {
      throw failure('WORKSPACE', 'Use a Session in an authorized workspace')
    }
    const { rulePack, assetSnapshotDigest } = request
    if (rulePack === undefined ? request.rules === undefined || assetSnapshotDigest !== undefined
      : request.rules !== undefined || assetSnapshotDigest === undefined) {
      throw failure('RULESET', 'Supply local rules or a rulePack with assetSnapshotDigest')
    }
    const base = { tool: complianceTool, args: request, root, trustedRoots, qgisPrefix,
      qgisVersion, limits, context: identity }
    const job = JSON.stringify(base)
    if (Buffer.byteLength(job) > 65536) throw failure('INPUT', 'Compliance request exceeds the job byte limit')

    const config = this.options
    function parseWorker(text: string, pin?: RulePin) {
      authorize()
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch (error) {
        throw new Error('CONTRACT: Worker returned invalid compliance JSON', { cause: error })
      }
      if (value && typeof value === 'object' && 'success' in value && value.success === false) {
        if ('code' in value && typeof value.code === 'string' && /^[A-Z_]{1,40}$/.test(value.code)
          && 'message' in value && typeof value.message === 'string' && value.message.length <= 256) throw failure(value.code, value.message)
        throw failure('CONTRACT', 'Worker returned an invalid refusal')
      }
      const receipt = complianceFacts(parseReceipt(value, request, identity, config, pin))
      if (Buffer.byteLength(text) > limits.maxOutputBytes || Buffer.byteLength(JSON.stringify(receipt)) > limits.maxOutputBytes) {
        throw failure('OUTPUT_LIMIT', 'Compliance receipt exceeds maxOutputBytes')
      }
      return receipt
    }

    if (rulePack === undefined || assetSnapshotDigest === undefined) {
      return await withWorkspace({ worker: this.backend, fields: ['map', 'metadata', 'rules'],
        target: 'compliance-report.json', stdoutBytes: Math.max(limits.maxOutputBytes, 4096) }, base, signal, text => parseWorker(text))
    }
    if (!registryRoot) throw failure('REGISTRY_UNAVAILABLE', 'Configure the registry containing the pinned rule pack')
    if (workflow !== undefined && (!workflow || typeof workflow !== 'object' || !('assetSnapshotDigest' in workflow)
      || workflow.assetSnapshotDigest !== assetSnapshotDigest)) {
      throw failure('ASSET_SNAPSHOT_DRIFT', 'Use the asset snapshot pinned by the workflow')
    }
    const { pin, bytes, index } = await pinRules(registryRoot, rulePack, assetSnapshotDigest, limits.maxFileBytes)
    const prepared = JSON.stringify({ tool: complianceTool, args: request, limits, context: identity, rulePin: pin })
    if (Buffer.byteLength(prepared) > 65536) throw failure('INPUT', 'Compliance request exceeds the job byte limit')
    const inputs = [{ name: 'source.png', path: request.map }, { name: 'metadata.json', path: request.metadata }]
      .map(input => ({ ...input, maxBytes: limits.maxFileBytes }))
    const target = 'compliance-report.json'
    const resolver = fileURLToPath(new URL('../host/resolver.py', import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry')))
    return await withSandbox({
      root, worker: this.backend, resources: [fileURLToPath(new URL('./files.py', import.meta.url)),
        fileURLToPath(new URL('./rule_pack.py', import.meta.url)), resolver],
      python, inputs, memoryBytes: limits.memoryBytes,
      inputBytes: inputs.length * limits.maxFileBytes + bytes.length + Buffer.byteLength(index) + Buffer.byteLength(prepared),
      outputBytes: Math.max(2 ** 20, limits.maxFileBytes, limits.maxOutputBytes), stdoutBytes: Math.max(limits.maxOutputBytes, 4096),
      destination: { path: target, directory: false, files: [target] },
    }, signal, async (sandbox) => {
      await sandbox.prepare('job.json', prepared)
      await sandbox.prepare('rule-snapshot.json', index)
      await sandbox.prepare('rule-pack.json', bytes)
      const { stdout, outputs } = await sandbox.run({}, ['--pinned'])
      const receipt = parseWorker(stdout, pin)
      const report = outputs[target]
      if (report?.sha256 !== receipt.report.sha256 || report.bytes !== receipt.report.sizeBytes
        || Object.keys(outputs).length !== 1
        || inputs.some((input, index) => sandbox.inputs[input.name]?.sha256 !== receipt.inputs[index]?.sha256)) {
        throw failure('CONTRACT', 'The frozen inputs or report differ from compliance readback')
      }
      await sandbox.readback()
      authorize()
      return receipt
    })
  }

  /** Cancel the active call and await worker settlement before teardown. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
type ToolReceipt = ReturnType<typeof complianceFacts>

function complianceFacts(receipt: Receipt) {
  const counts = { PASS: 0, FAIL: 0, WARN: 0 }
  for (const check of receipt.summary.checks) {
    if (check.category === 'technical' && check.result !== 'UNKNOWN') counts[check.result]++
  }
  const metrics = [['technicalPassCount', 'PASS'], ['technicalFailCount', 'FAIL'], ['technicalWarnCount', 'WARN']] as const
  const verifiedFacts = metrics.map(([name, status]) => ({
    name, value: counts[status],
    unit: 'checks', definition: 'Technical findings reported as ' + status, formulaVersion: '1',
    sourceField: 'summary.checks', readbackHash: receipt.report.sha256,
  }))
  return { ...receipt, plugin: 'gis-map-compliance' as const, pluginVersion: '1.0.0' as const,
    receiptVersion: 'gis.receipt.v2' as const, verifiedFacts, deliveryCard: renderVerifiedFacts(verifiedFacts) }
}
