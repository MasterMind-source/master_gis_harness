/** GIS capability review and candidate release operations for trusted Host consumers. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  projectToolSchema, type ObjectJsonSchema,
  type ResolvedToolSet,
} from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { parseExtensionContract as parseContract } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { provideExtensionAuthoring } from './extension-workbench.ts'
import { digest } from './integrity.ts'
import { candidatePluginId, scaffoldPlugin, type PluginScaffoldResult } from './lifecycle.ts'
import type { ExtensionInventoryEntry } from './snapshot-store.ts'

export { extensionAuthoringSchema, qgisAuthoringAdapter } from './extension-authoring-schema.ts'
export { projectAuditDiagnostics, projectTrialDiagnostics } from './extension-diagnostics.ts'
export { auditExtension, validateExtensionCandidate, type StaticAuditResult, type ExtensionCandidate,
  runExtensionTrial, verifyTrialReceipt, type ExtensionTrialRequest, type TrialReceipt,
  extensionInvocation, extensionWorker, readExtensionResult, type ExtensionInvocation,
  type ExtensionReadback, type ExtensionResult } from './lifecycle.ts'
export { ReleaseError } from './integrity.ts'
export type { ExtensionInventoryEntry } from './snapshot-store.ts'
export { assertExtensionKeyDomain } from './extension-key.ts'
export { extensionVerificationKey, parseExtensionManifest, verifyExtensionManifestSignature } from './extension-manifest.ts'
export { RevocationStore, checkSnapshotAccess, trustDomain, type Revocation, type RevocationCheckpoint,
  type RevocationIdentity, type SnapshotAccess, type SnapshotIdentity, type TrustDomain } from './revocation.ts'
export { scaffoldPlugin, trialPlugin, auditPlugin, signPlugin, verifyPlugin,
  workflowContract, resourceBudget, type PluginTree } from './lifecycle.ts'
export { confirmAndMountExtension, exportExtensionBundle, importExternalExtensionBundle,
  type ConfirmExtensionRequest, type ExportExtensionBundleRequest, type ExtensionBundleIdentity,
  type ExtensionConfirmation, type ExtensionImportReview, type ExtensionInstallTarget,
  type ImportExtensionBundleRequest, type InstalledExtension } from './lifecycle.ts'
export { ExtensionSnapshotStore, extensionRevocationPath, type ExtensionTrust, initializeExtensionSigningKey,
  inspectExtensionPayload, verifyExtensionSnapshot,
  type ExtensionActiveState, type ExtensionDescriptor, type ExtensionManifest, type ExtensionPayloadFile,
  type ExtensionPublicKey, type ExtensionSelection, type ExtensionSignature, type ExtensionSnapshotInput,
  type VerifiedExtensionSnapshot } from './lifecycle.ts'

/** Host configuration for developer extension authoring. */
export interface Config {
  /** Launcher-provisioned storage. Authoring requires this grant. */
  devExtensions?: {
    /** Absolute private directory outside Session workspaces. */
    root: string
    /** Absolute directory containing the local signing key. */
    keyDirectory: string
    /** Pinned SHA-256 fingerprint of the local signing key. */
    keyFingerprint: string
    /** Absolute path to the signed revocation log. */
    revocationPath: string
    /** Absolute path to the current revocation checkpoint. */
    revocationCheckpointPath: string
    /** Public settings shared with extension execution and discovery. */
    extensions: {
      /** Absolute directory holding published snapshots and active selections. */
      storeRoot: string
      /** Absolute path to the public key for snapshot verification. */
      publicKeyPath: string
      /** Absolute path to the same public key for revocation verification. */
      revocationPublicKeyPath: string
      /** Trust domain reserved for locally authored extensions. */
      trustDomain: 'local-authoring'
    }
  }
  /** Authoring deadline in milliseconds, from 1 to 300000. Defaults to 180000. */
  authoringTimeoutMs?: number
}

const id = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u)
const pluginId = z.string().max(96).regex(/^gis-[a-z0-9]+(?:-[a-z0-9]+)*$/u)
const toolName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/u)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u)
const shortText = z.string().min(1).max(320).regex(/^[^\p{Cc}]+$/u)
const license = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,63}$/u)
const evidence = z.strictObject({
  id, sha256, kind: z.enum(['scoped-search','capability-review','data-license','dependency-license']),
})
const dependency = z.strictObject({
  kind: z.enum(['native-host','external-backend','gis-plugin']),
  identifier: z.string().regex(/^[a-zA-Z0-9@][a-zA-Z0-9@_.:/-]{0,95}$/u),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,63}$/u),
  license: license.optional(),
  licenseEvidence: id.optional(),
})
const qcChecks = ['source-integrity','negative-case','result-readback','independent-oracle','resource-bounds','cancellation'] as const
const proposed = z.strictObject({
  canonicalId: z.string().max(96).regex(candidatePluginId),
  tool: z.strictObject({
    name: toolName, inputSchemaJson: z.string().max(8192), outputSchemaJson: z.string().max(8192),
  }),
  data: z.strictObject({
    coordinates: z.enum(['image-pixels','source-crs','local-unreferenced','not-applicable']),
    unit: id, noData: z.enum(['preserve-mask','require-explicit','not-applicable']),
    sourceLicense: license.optional(), licenseEvidence: id.optional(),
  }),
  resources: z.strictObject({
    maxInputBytes: z.number().int().positive().max(536_870_912),
    maxOutputBytes: z.number().int().positive().max(67_108_864),
    timeoutMs: z.number().int().positive().max(300_000),
  }),
  qc: z.array(z.enum(qcChecks)).min(1).max(qcChecks.length),
  dependencies: z.array(dependency).max(12).default([]),
})
const brief = z.strictObject({
  schemaVersion: z.literal(1), requestId: id, capability: id, goal: shortText,
  candidate: proposed.optional(),
})
const review = z.strictObject({
  schemaVersion: z.literal(1), sessionId: z.string().min(1).max(160), capability: id,
  coverage: z.enum(['reviewed','incomplete']), searchEvidenceId: id.optional(),
  evidence: z.array(evidence).max(24),
  observations: z.array(z.strictObject({
    name: toolName, schemaSha256: sha256.optional(),
    fit: z.enum(['fits','different','unknown']),
    availability: z.enum(['observed','disabled','not-visible','dependency-missing','unknown']),
    evidenceId: id,
  })).max(32),
  occupiedPluginIds: z.array(pluginId).max(128).default([]),
  occupiedToolNames: z.array(toolName).max(128).default([]),
})

/** Declarative request and optional candidate Tool contract. */
export type CreationBrief = z.input<typeof brief>
/** The operator's scoped findings and versioned evidence, supplied by a trusted Host. */
export type CreationReview = z.input<typeof review>

type Failure = 'INVALID_BRIEF' | 'INVALID_REVIEW' | 'SCOPE_REQUIRED' | 'REVIEW_SCOPE_MISMATCH' | 'CREATION_UNAVAILABLE' | 'APPROVAL_MISMATCH'

/** The Host request failed before it could produce a proposal. */
export class CreationError extends Error {
  constructor(readonly code: Failure) {
    super(code)
    this.name = 'CreationError'
  }
}

type Blocker = 'NATIVE_STEP_REQUIRED' | 'REVIEW_EVIDENCE_REQUIRED' | 'SEARCH_INCOMPLETE'
  | 'EXISTING_CAPABILITY_UNAVAILABLE' | 'CAPABILITY_FIT_UNKNOWN'
  | 'SPECIFICATION_REQUIRED' | 'CANDIDATE_ID_COLLISION' | 'TOOL_NAME_COLLISION'
  | 'CONTRACT_SCHEMA_INVALID' | 'DATA_POLICY_INCOMPLETE' | 'LICENSE_EVIDENCE_REQUIRED'
  | 'QUALITY_CHECKS_REQUIRED' | 'GIS_PLUGIN_DEPENDENCY' | 'DEPENDENCY_CONFLICT'

type Evidence = z.output<typeof evidence>
type ToolContract = { name: string; inputSchema: ObjectJsonSchema; outputSchema: ObjectJsonSchema }
type Specification = Pick<z.output<typeof proposed>, 'canonicalId'|'data'|'resources'|'qc'|'dependencies'> & {
  tool: ToolContract
  sourceAccess: 'READ_ONLY'
  outputPolicy: 'NO_OVERWRITE'
  receipt: 'REQUIRED'
}

interface ReviewBasis {
  schemaVersion: 1
  requestId: string
  capability: string
  goal: string
  sessionId: string
  revision: string
  evidence: Evidence[]
}

/** Proposed plugin definition awaiting host review. */
export type CreationProposal = ReviewBasis & (
  | { status: 'REUSE_RECOMMENDED'; candidates: { name: string; schemaSha256: string; evidenceId: string }[] }
  | { status: 'BLOCKED'; blockers: Blocker[] }
  | {
    status: 'REVIEW_REQUIRED'
    specification: Specification
    handoff: {
      owner: 'MAIN'
      authorization: 'REQUIRED'
      validation: ['A_TECHNICAL_FEASIBILITY', 'B_ISOLATED_BUILD', 'C_PACKAGED_HOST']
    }
  }
)

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
/**
 * Match a finding to the native model-facing declaration without evaluating the tool.
 * @param declaration - Tool declaration whose schema is hashed.
 * @returns SHA-256 digest of the declared tool schema.
 */
export function creationToolSchemaSha256(declaration: ReturnType<typeof projectToolSchema>): string {
  return digest(declaration)
}

function knownLicense(value: string | undefined): boolean {
  return value !== undefined && !/^(?:unknown|unverified|noassertion|none)$/iu.test(value)
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Trusted Host review of a proposed GIS capability. */
    gisAgentPluginCreation: GisAgentPluginCreation
  }
}

/** Assess reuse and produce a review-only handoff using current native admission. */
export default class GisAgentPluginCreation extends Service {
  static inject = ['agents', 'tools']
  private closed = false
  private readonly readInventory: ReturnType<typeof provideExtensionAuthoring>

  constructor(ctx: Context, config?: Config) {
    super(ctx, 'gisAgentPluginCreation')
    this.readInventory = provideExtensionAuthoring(ctx, config)
    ctx.effect(() => () => { this.closed = true }, 'close GIS proposal reads on unload')
  }

  /** Discover the configured developer store from an authenticated Agent's workspace.
   * @param agent - Live Agent selected by the trusted Host.
   * @returns Installed summaries, or undefined when the developer store is unconfigured.
   * @throws If the grant, workspace or store could not be verified.
   */
  async listExtensions(agent: Agent): Promise<readonly ExtensionInventoryEntry[] | undefined> {
    if (this.closed) throw new CreationError('CREATION_UNAVAILABLE')
    return this.readInventory?.(agent)
  }

  /**
   * Build a bounded proposal using trusted, scoped findings supplied by the Host.
   * @param agent - exact live Agent.
   * @param toolSet - admission for the current step.
   * @param request - a structured CreationBrief.
   * @param findings - versioned CreationReview facts for the same Agent and capability.
   * @param signal - caller cancellation.
   * @returns A reuse recommendation, blockers, or a review-only specification, with no side effects.
   */
  propose(agent: Agent, toolSet: ResolvedToolSet | undefined, request: unknown, findings: unknown, signal: AbortSignal): CreationProposal {
    signal.throwIfAborted()
    if (this.closed) throw new CreationError('CREATION_UNAVAILABLE')
    if (this.ctx.agents.get(agent.id) !== agent) throw new CreationError('SCOPE_REQUIRED')
    const wanted = brief.safeParse(request)
    if (!wanted.success) throw new CreationError('INVALID_BRIEF')
    const checked = review.safeParse(findings)
    if (!checked.success) throw new CreationError('INVALID_REVIEW')
    const input = wanted.data
    const facts = checked.data
    if (facts.sessionId !== String(agent.id) || facts.capability !== input.capability) throw new CreationError('REVIEW_SCOPE_MISMATCH')
    const evidenceById = new Map(facts.evidence.map(item => [item.id, item]))
    if (evidenceById.size !== facts.evidence.length
      || new Set(facts.observations.map(item => item.name)).size !== facts.observations.length) {
      throw new CreationError('INVALID_REVIEW')
    }
    const result = this.evaluate(agent, toolSet, input, facts, evidenceById)
    const base = {
      schemaVersion: 1 as const, requestId: input.requestId, capability: input.capability, goal:input.goal, sessionId: facts.sessionId,
      evidence: [...evidenceById.values()].sort((a,b) => compare(a.id,b.id)),
      ...result,
    }
    signal.throwIfAborted()
    return { ...base, revision: digest(base) }
  }

  /** Recheck live admission and evidence before scaffolding the exact Host-approved revision.
   * @param agent - Live proposing Agent.
   * @param toolSet - Current native step.
   * @param request - Original creation brief.
   * @param findings - Current scoped evidence.
   * @param authorizedRevision - Revision approved independently by the Host.
   * @param signal - Cancellation signal.
   * @returns A private in-memory worker template and its digest-bound receipt.
   */
  scaffold(agent: Agent, toolSet: ResolvedToolSet | undefined, request: unknown, findings: unknown,
    authorizedRevision: string, signal: AbortSignal): PluginScaffoldResult {
    const proposal = this.propose(agent, toolSet, request, findings, signal)
    if (proposal.status !== 'REVIEW_REQUIRED' || proposal.revision !== authorizedRevision)
      throw new CreationError('APPROVAL_MISMATCH')
    return scaffoldPlugin({ canonicalId: proposal.specification.canonicalId, reviewDigest: proposal.revision })
  }

  private evaluate(agent: Agent, toolSet: ResolvedToolSet | undefined, input: z.output<typeof brief>,
    facts: z.output<typeof review>, proofs: Map<string,Evidence>,
  ): ExtractState {
    if (!toolSet) return { status:'BLOCKED',blockers:['NATIVE_STEP_REQUIRED'] }
    if (facts.observations.some(item => proofs.get(item.evidenceId)?.kind !== 'capability-review')) {
      return { status:'BLOCKED',blockers:['REVIEW_EVIDENCE_REQUIRED'] }
    }
    const current = new Map(this.ctx.tools.definitions(agent).map(definition => [definition.name,definition]))
    const admitted = new Map(this.ctx.tools.definitions(agent,toolSet)
      .filter(definition => current.get(definition.name) === definition)
      .map(definition => [definition.name,definition]))
    const fits = facts.observations.filter(item => item.fit === 'fits')
    const candidates = fits.flatMap((item) => {
      const definition = admitted.get(item.name)
      if (!definition || item.availability !== 'observed' || item.schemaSha256 === undefined
        || creationToolSchemaSha256(projectToolSchema(definition,false)) !== item.schemaSha256) return []
      return [{ name:item.name,schemaSha256:item.schemaSha256,evidenceId:item.evidenceId }]
    }).sort((a,b) => compare(a.name,b.name))
    if (candidates.length) return { status:'REUSE_RECOMMENDED',candidates }
    if (fits.length) return { status:'BLOCKED',blockers:['EXISTING_CAPABILITY_UNAVAILABLE'] }
    if (facts.observations.some(item => item.fit === 'unknown')) return { status:'BLOCKED',blockers:['CAPABILITY_FIT_UNKNOWN'] }
    if (facts.coverage !== 'reviewed') return { status:'BLOCKED',blockers:['SEARCH_INCOMPLETE'] }
    if (!facts.searchEvidenceId || proofs.get(facts.searchEvidenceId)?.kind !== 'scoped-search') {
      return { status:'BLOCKED',blockers:['REVIEW_EVIDENCE_REQUIRED'] }
    }

    const spec = input.candidate
    if (!spec) return { status:'BLOCKED',blockers:['SPECIFICATION_REQUIRED'] }
    const blockers: Blocker[] = []
    if (facts.occupiedPluginIds.includes(spec.canonicalId)) blockers.push('CANDIDATE_ID_COLLISION')
    if (facts.occupiedToolNames.includes(spec.tool.name) || current.has(spec.tool.name)) blockers.push('TOOL_NAME_COLLISION')
    const inputSchema = parseContract(spec.tool.inputSchemaJson)
    const outputSchema = parseContract(spec.tool.outputSchemaJson)
    if (!inputSchema || !outputSchema) blockers.push('CONTRACT_SCHEMA_INVALID')
    if ((spec.data.coordinates === 'image-pixels' && spec.data.unit !== 'pixel')
      || (spec.data.coordinates === 'not-applicable' && spec.data.unit !== 'none')) blockers.push('DATA_POLICY_INCOMPLETE')
    if (!knownLicense(spec.data.sourceLicense) || !spec.data.licenseEvidence || proofs.get(spec.data.licenseEvidence)?.kind !== 'data-license'
      || spec.dependencies.some(dep => !knownLicense(dep.license) || !dep.licenseEvidence
        || proofs.get(dep.licenseEvidence)?.kind !== 'dependency-license')) blockers.push('LICENSE_EVIDENCE_REQUIRED')
    if (!qcChecks.slice(0,3).every(check => spec.qc.includes(check))) blockers.push('QUALITY_CHECKS_REQUIRED')
    if (spec.dependencies.some(dep => dep.kind === 'gis-plugin'
      || dep.identifier.startsWith('@deepseek-ai/dsh-gis-') || dep.identifier.startsWith('gis-'))) blockers.push('GIS_PLUGIN_DEPENDENCY')
    if (new Set(spec.dependencies.map(dep => dep.identifier)).size !== spec.dependencies.length) blockers.push('DEPENDENCY_CONFLICT')
    if (!inputSchema || !outputSchema || blockers.length) return { status:'BLOCKED',blockers }

    return {
      status:'REVIEW_REQUIRED',
      specification:{
        canonicalId:spec.canonicalId,
        tool:{ name:spec.tool.name,inputSchema,outputSchema },
        data:spec.data,resources:spec.resources,qc:[...new Set(spec.qc)].sort(compare),
        dependencies:[...spec.dependencies].sort((a,b) => compare(a.identifier,b.identifier)),
        sourceAccess:'READ_ONLY',outputPolicy:'NO_OVERWRITE',receipt:'REQUIRED',
      },
      handoff:{ owner:'MAIN',authorization:'REQUIRED',
        validation:['A_TECHNICAL_FEASIBILITY','B_ISOLATED_BUILD','C_PACKAGED_HOST'] },
    }
  }
}

type ExtractState =
  | Pick<Extract<CreationProposal,{ status:'REUSE_RECOMMENDED' }>,'status'|'candidates'>
  | Pick<Extract<CreationProposal,{ status:'BLOCKED' }>,'status'|'blockers'>
  | Pick<Extract<CreationProposal,{ status:'REVIEW_REQUIRED' }>,'status'|'specification'|'handoff'>
