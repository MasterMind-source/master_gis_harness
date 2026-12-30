# GIS workbench

English | [中文](gis.zh.md)

A profile selects one GIS preset. The catalog records static declarations. Tool discovery checks the active step, and execution still requires Session authorization. The preview service reads files under the configured workspace root. See the [GIS packages](../../packages/gis/README.md) for deployment details.

The profile supplies `GisAgentMountOptions` with deferred tool names, a plugin loader and live permission checks. An Agent can have at most one `GisAgentMount` controller. It stages a complete selection for subsequent steps and retains the previous selection if preparation fails.

`AgentIndex` lets a live Agent discover scientific sources, refresh metadata and query the [metadata index](../../packages/gis/metadata-index/README.md). Each operation checks the Agent, Session and workspace. Only the Host controls the shared index lifetime.

For semantic map QA, `SemanticQaHost` supplies the Session’s metered model, attachment storage and audit log. `SemanticQaPolicy` selects the model and limits image transfer, cost and response time.

[QGIS Studio](../../packages/gis/qgis-studio/README.md) opens a Host-approved `ProjectBinding` in a Session-owned `ModeBWorker`. The layout bridge shares that worker. A `ProjectLease` identifies the current mode and revision. Desktop operations use its `LeaseKey` to check the Session, project and lease generation.

For desktop input, `ComputerUseAcquire` pairs the page identifier in `ComputerUseController` with the project and generation in `ComputerUseDesktop`. The resulting `ComputerUseGuard` binds each `ComputerUseProposal` and `ComputerUseDecision` to one control lease. A `ComputerUseResult` reports status or a refusal code.

See the [GIS product guides](../../README.md#packs) for pack selection, sandboxed execution, delivery and GeoAI. The [workflow guide](../gis/workflows.md) covers node validation, approval and readback.

The GeoAI [`driverRegistry`](../../packages/gis/geoai-lab/src/driver-registry.ts) identifies approved model drivers. A [`TrainingRegistration`](../../packages/gis/geoai-lab/src/trainer.ts) binds a producer to the live Session. The producer stages its private metrics directory, publishes the verified directory on success or cancels the registration on failure.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxgisagentcontext--gisagentcontext"></a>

### `ctx.gisAgentContext` — `GisAgentContext`

Read-only contextual projection over native Session and filesystem services.

```ts cordis-catalog
/**
 * Rank and project a bounded, authorized snapshot without opening file contents.
 * @param session - the actual live Session whose header supplies the workspace.
 * @param input - candidates and observations supplied by a trusted Host owner.
 * @param authorize - checks the Session, reference and observations against the current grant.
 * It is called again before publication and must honor cancellation.
 * @param signal - caller cancellation; an abort rejects without a partial snapshot.
 * @returns the snapshot with aggregate gaps, omission counts and hardware guidance when it fits.
 * Reports stale fields when the file changes between inspection and publication.
 * Rejects if the Session is unavailable, a provider throws, or the JSON envelope exceeds the budget.
 */
async select( session: Session, input: ContextRequest, authorize: ContextAuthorize, signal: AbortSignal, ): Promise<ContextSnapshot>
```

Types: [Session](session.md)

Source: [`packages/gis/agent-context/src/index.ts`](../../packages/gis/agent-context/src/index.ts)

<a id="ctxgisagentplanning--gisagentplanning"></a>

### `ctx.gisAgentPlanning` — `GisAgentPlanning`

Validate plans, compare revisions and dispatch reviewed workflow nodes.

```ts cordis-catalog
/**
 * Execute one reviewed workflow node with the live Agent's scoped tools and workbench policy.
 * @param agent - Session owner, idle at acquisition.
 * @param request - Compiled graph, run and node identity, and incoming port values.
 * @param signal - Caller cancellation. Started work drains before lease release.
 * @returns Execution-local native value and evidence. Check verified before reuse.
 * @throws WorkflowExecutionError on refusal or failure. Effects may remain after dispatch.
 */
async executeWorkflowNode(agent: Agent, request: WorkflowNodeRequest, signal: AbortSignal): Promise<WorkflowNodeResult>

/**
 * Validate a graph and its proposed tool arguments against live step declarations.
 * @param agent - private reference to the live Agent.
 * @param toolSet - the native step admission, or undefined to return a blocked proposal.
 * @param input - a version 1 PlanDraft, validated at this boundary.
 * @param signal - caller cancellation.
 * @returns Topology and blockers. READY_FOR_AGENT indicates structural checks passed.
 */
prepare(agent: Agent, toolSet: ResolvedToolSet | undefined, input: unknown, signal: AbortSignal): PlanProposal

/**
 * Record a settled native result supplied by the Host that dispatched the call.
 * @param agent - Owner of the execution and plan revision.
 * @param input - Exact draft used for dispatch.
 * @param revision - Digest from plan preparation.
 * @param stepId - Step the host dispatched.
 * @param call - Dispatched tool identity.
 * @param settled - Corresponding result from native execution.
 * @param signal - Cancellation of the observation request itself.
 * @returns An agent-scoped observation with a detached success receipt or classified failure.
 */
observe(agent: Agent, input: unknown, revision: string, stepId: string, call: { id: ToolCallResult['callId']; name: string }, settled: ToolCallResult, signal: AbortSignal): PlanExecutionObservation

/**
 * Review a correction to the failed step's inputs or arguments without dispatching it.
 * @param agent - Agent that owns the failure observation.
 * @param previous - Exact draft that produced the observation.
 * @param next - Proposed draft with a local correction.
 * @param observation - Settled result recorded by observe.
 * @param signal - Caller cancellation.
 * @returns The corrected step and transitively invalidated steps from compare.
 */
replan(agent: Agent, previous: unknown, next: unknown, observation: PlanExecutionObservation, signal: AbortSignal): PlanImpact

/**
 * Review a proposed revision against the exact earlier draft and propagate structural impact.
 * @param agent - private reference to the live Agent.
 * @param previous - caller-retained version 1 PlanDraft.
 * @param next - revised version 1 PlanDraft with the same planId.
 * @param expectedPreviousRevision - matching fingerprint from prepare or compare.
 * @param signal - caller cancellation.
 * @returns A deterministic change set. Run prepare again to check the new step's admission.
 */
compare(agent: Agent, previous: unknown, next: unknown, expectedPreviousRevision: string, signal: AbortSignal): PlanImpact

/**
 * Bind a separately versioned, host-verified evidence set to one structural revision.
 * @param agent - owning live Agent.
 * @param input - version one plan.
 * @param records - host receipts and readback digests.
 * @param signal - caller cancellation.
 * @returns The immutable evidence fingerprint to retain outside the manifest.
 */
evidenceRevision(agent: Agent, input: unknown, records: unknown, signal: AbortSignal): string

/**
 * Propagate version, integrity and permission changes through the dependency graph.
 * @param agent - owning live Agent.
 * @param previous - earlier plan draft.
 * @param next - revised plan draft.
 * @param proof - prior and current host observations plus independently held revision pins.
 * @param signal - caller cancellation.
 * @returns Structural impact, evidence reasons and affected steps in topological order.
 */
compareEvidence(agent: Agent, previous: unknown, next: unknown, proof: { previous: unknown current: unknown revision: string evidenceRevision: string branch: string }, signal: AbortSignal): EvidenceImpact
```

Types: [Agent](core.md) · [ResolvedToolSet](tools.md) · [ToolCallResult](tools.md)

Source: [`packages/gis/agent-planning/src/index.ts`](../../packages/gis/agent-planning/src/index.ts)

<a id="ctxgisagentplugincreation--gisagentplugincreation"></a>

### `ctx.gisAgentPluginCreation` — `GisAgentPluginCreation`

Assess reuse and produce a review-only handoff using current native admission.

```ts cordis-catalog
/** Discover the configured developer store from an authenticated Agent's workspace.
 * @param agent - Live Agent selected by the trusted Host.
 * @returns Installed summaries, or undefined when the developer store is unconfigured.
 * @throws If the grant, workspace or store could not be verified.
 */
async listExtensions(agent: Agent): Promise<readonly ExtensionInventoryEntry[] | undefined>

/**
 * Build a bounded proposal using trusted, scoped findings supplied by the Host.
 * @param agent - exact live Agent.
 * @param toolSet - admission for the current step.
 * @param request - a structured CreationBrief.
 * @param findings - versioned CreationReview facts for the same Agent and capability.
 * @param signal - caller cancellation.
 * @returns A reuse recommendation, blockers, or a review-only specification, with no side effects.
 */
propose(agent: Agent, toolSet: ResolvedToolSet | undefined, request: unknown, findings: unknown, signal: AbortSignal): CreationProposal

/** Recheck live admission and evidence before scaffolding the exact Host-approved revision.
 * @param agent - Live proposing Agent.
 * @param toolSet - Current native step.
 * @param request - Original creation brief.
 * @param findings - Current scoped evidence.
 * @param authorizedRevision - Revision approved independently by the Host.
 * @param signal - Cancellation signal.
 * @returns A private in-memory worker template and its digest-bound receipt.
 */
scaffold(agent: Agent, toolSet: ResolvedToolSet | undefined, request: unknown, findings: unknown, authorizedRevision: string, signal: AbortSignal): PluginScaffoldResult
```

Types: [Agent](core.md) · [ResolvedToolSet](tools.md)

Source: [`packages/gis/agent-plugin-creation/src/index.ts`](../../packages/gis/agent-plugin-creation/src/index.ts)

<a id="ctxgisagenttooldiscovery--gisagenttooldiscovery"></a>

### `ctx.gisAgentToolDiscovery` — `GisAgentToolDiscovery`

Select approved declarations without running tools or resolving their activation conditions.

```ts cordis-catalog
/**
 * Compare only the live, admitted definitions in a genuine Agent's step.
 * @param agent - exact live Agent, held by the trusted Host caller.
 * @param toolSet - native admission captured for this step. Omission rejects before reading names.
 * @param request - exact filters, bounds and optional revalidation reference.
 * @param signal - caller cancellation, propagated without publishing a result.
 * @returns candidates or a gap in the authorized, labelled view. This view grants no dispatch permission.
 */
discover(agent: Agent, toolSet: ResolvedToolSet | undefined, request: DiscoveryRequest, signal: AbortSignal): DiscoveryResult

/**
 * Recheck a signed binding in a newly admitted step without dispatching.
 * @param agent - original live Agent.
 * @param toolSet - new native step selection.
 * @param prior - earlier candidate whose registration must still be active.
 * @param signal - cancellation supplied by the caller.
 * @returns The refreshed candidate, with runtime executability still unknown.
 */
reverify(agent: Agent, toolSet: ResolvedToolSet, prior: DiscoveryCandidate, signal: AbortSignal): DiscoveryCandidate

/**
 * Model discovery revalidates the directory across steps and reports step-local admission separately.
 * @param agent - Initiating agent.
 * @param toolSet - Resolved tools for this step.
 * @param request - Literal or bilingual intent card search and limit, plus optional exact capability requests.
 * @param catalog - Installed GIS catalog service.
 * @param presetId - Selected agent preset.
 * @param readRuntime - Reads current host capabilities.
 * @param signal - Cancels discovery. Disposal cancels outstanding requests and waits for their readers to close.
 * @returns Bounded cards and, when requested, one gap assessment for each exact selector. Assessments grant no dispatch rights.
 */
async discoverCapabilities(agent: Agent, toolSet: ResolvedToolSet, request: DiscoveryRequest, catalog: GisPluginCatalog, presetId: string, readRuntime: RuntimeReader, signal: AbortSignal): Promise<RuntimeDiscoveryResult>
```

Types: [Agent](core.md) · [ResolvedToolSet](tools.md)

Source: [`packages/gis/agent-tool-discovery/src/index.ts`](../../packages/gis/agent-tool-discovery/src/index.ts)

<a id="ctxgisassetregistry--gisassetregistry"></a>

### `ctx.gisAssetRegistry` — `GisAssetRegistry`

Host service exposing the registry writer and snapshot-pinned reads.

```ts cordis-catalog
/** Import declared entries from a staged operator-owned local directory.
 * @param input - Pack declaration with an import-root-relative directory.
 * @returns The installed pack index.
 */
async install(input: AssetPackInput): Promise<AssetPack>

/**
 * Read installed versions and activation history under one registry lock.
 * @returns The active snapshot, pack summaries and up to 50 prior committed generations.
 */
@Remote listInventory(): Promise<AssetOperation<AssetInventoryView>>

/**
 * Inspect one pack index for an owner Peer with a live Session.
 * @param sessionId - Session resource authorizing the read.
 * @param packId - Pack ID.
 * @param selector - Exact version or pack SHA-256.
 * @returns Up to 2 KiB of JSON, including at most 12 file types. `pinned`
 *   indicates membership in the returned snapshot digest.
 */
@Remote({ resources: { session: (sessionId: SessionId) => sessionId } }) async inspectPack(sessionId: SessionId, packId: string, selector: string): Promise<AssetOperation<AssetPackInspection>>

/**
 * Install an operator-staged data pack through the Host sanitizer.
 * @param input - Manifest with a staging-root-relative directory and exact file list.
 * @returns The installed pack summary or the admission refusal.
 */
@Remote installPack(input: AssetPackInput): Promise<AssetOperation<AssetPackSummary>>

/**
 * Publish a verified installed version in the active snapshot.
 * @param packId - Pack ID.
 * @param selector - Exact installed version or full pack digest.
 * @returns The resulting generation and digest, or a refusal.
 */
@Remote activatePack(packId: string, selector: string): Promise<AssetOperation<AssetGeneration>>

/**
 * Remove the displayed version from the active set if its digest still matches.
 * @param packId - Pack ID.
 * @param expectedDigest - Full digest of the active version shown to the caller.
 * @returns The resulting generation and digest, or a refusal if another version is active.
 */
@Remote deactivatePack(packId: string, expectedDigest: string): Promise<AssetOperation<AssetGeneration>>

/**
 * Restore a verified historical snapshot as a new generation.
 * @param target - Prior committed generation or full snapshot digest.
 * @returns The new generation and restored digest after content verification, or a refusal.
 */
@Remote rollbackSnapshot(target: number | string): Promise<AssetOperation<AssetGeneration>>

/**
 * Remove the confirmed version while retaining historical snapshot data.
 * @param packId - Pack ID.
 * @param packDigest - Exact pack digest confirmed by the caller.
 * @param forceDeactivate - Consent to deactivate this exact version if it is active.
 * @returns Confirmation that the selected version was removed, or a refusal.
 */
@Remote uninstallPack(packId: string, packDigest: string, forceDeactivate: boolean): Promise<AssetOperation<{ removed: true }>>

/**
 * Check the selected snapshot index and every file against their recorded digests.
 * @param digest - Full digest of the snapshot to verify.
 * @returns The digest and active-pack count after checking the complete tree, or a refusal.
 */
@Remote verifySnapshot(digest: string): Promise<AssetOperation<{ assetSnapshotDigest: string; activePackCount: number }>>

/** Open an immutable snapshot for a query or worker invocation.
 * @param digest - Pinned snapshot SHA-256.
 * @returns The resolver with the deployment's builtin manifest.
 */
openSnapshot(digest: string): Promise<AssetSnapshotResolver>

/** List packs and verified profile and recipe summaries at one generation.
 * @param verify - Whether to verify the complete snapshot tree.
 * @returns Registry inventory and resolved manifest summaries.
 */
async list(verify: boolean): Promise<ToolInventory>
```

Types: [SessionId](core.md)

Source: [`packages/gis/asset-registry/src/plugin.ts`](../../packages/gis/asset-registry/src/plugin.ts)

<a id="ctxgisbundlemanifest--gisbundlemanifest"></a>

### `ctx.gisBundleManifest` — `GisBundleManifest`

Read-only resolution of GIS combination declarations against a scoped Host inventory.

```ts cordis-catalog
/**
 * Check a bundle against a fixed inventory without changing the profile.
 * @param document - Untrusted bundle declaration.
 * @param snapshot - Available packages and deployment settings.
 * @param signal - Cancels preflight.
 * @returns Compatibility results and any blockers.
 */
async validateBundle(document: unknown, snapshot: BundleInventory, signal: AbortSignal): Promise<BundlePreflight>
```

Source: [`packages/gis/bundle-manifest/src/index.ts`](../../packages/gis/bundle-manifest/src/index.ts)

<a id="ctxgiscomputeruse--giscomputeruse"></a>

### `ctx.gisComputerUse` — `GisComputerUse`

Owner-only RPCs for one isolated desktop. Studio owns the leases, nonces and execution lifecycle.

```ts cordis-catalog
/** Read the desktop identity and controller status.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Private page identifier.
 * @param signal - Gateway request lifetime.
 * @returns Status with pending details only for the current controller.
 */
@Remote getLeaseStatus(workspaceFileScope: WorkspaceFileScope, request: ComputerUseController, signal: AbortSignal): Promise<ComputerUseResult>

/** Acquire exclusive control of the observed desktop.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Page identifier and observed desktop.
 * @param signal - Gateway request lifetime.
 * @returns Status with a fresh control generation, or a refusal.
 */
@Remote acquireLease(workspaceFileScope: WorkspaceFileScope, request: ComputerUseAcquire, signal: AbortSignal): Promise<ComputerUseResult>

/** Release control and invalidate the pending proposal.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Current page and control generation.
 * @param signal - Gateway request lifetime.
 * @returns Released status or a refusal while execution is in progress.
 */
@Remote releaseLease(workspaceFileScope: WorkspaceFileScope, request: ComputerUseGuard, signal: AbortSignal): Promise<ComputerUseResult>

/** Stage one action against a displayed frame.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Controller, frame digest and bounded target.
 * @param signal - Gateway request lifetime.
 * @returns Status with a redacted preview and single-use nonce, or a refusal.
 */
@Remote proposeAction(workspaceFileScope: WorkspaceFileScope, request: ComputerUseProposal, signal: AbortSignal): Promise<ComputerUseResult>

/** Consume one proposal and attempt execution on the same frame.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Controller and pending nonce.
 * @param signal - Gateway request lifetime.
 * @returns Status after execution or a failure including unknown outcomes.
 */
@Remote approveAction(workspaceFileScope: WorkspaceFileScope, request: ComputerUseDecision, signal: AbortSignal): Promise<ComputerUseResult>

/** Discard one pending proposal without execution.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Controller and pending nonce.
 * @param signal - Gateway request lifetime.
 * @returns Updated status or a refusal for a stale decision.
 */
@Remote rejectAction(workspaceFileScope: WorkspaceFileScope, request: ComputerUseDecision, signal: AbortSignal): Promise<ComputerUseResult>

/** Revoke control and stop the observed desktop from any owner page.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Project and desktop generation to stop.
 * @param signal - Gateway request lifetime.
 * @returns Stop status or an unknown outcome if cleanup failed.
 */
@Remote emergencyStop(workspaceFileScope: WorkspaceFileScope, request: ComputerUseDesktop, signal: AbortSignal): Promise<ComputerUseResult>

/** Read the bounded audit history for the current Session.
 * @param workspaceFileScope - Gateway-resolved Session and workspace.
 * @param request - Private page identifier.
 * @param signal - Gateway request lifetime.
 * @returns Status and redacted entries in chronological order.
 */
@Remote getAuditLog(workspaceFileScope: WorkspaceFileScope, request: ComputerUseController, signal: AbortSignal): Promise<ComputerUseResult>
```

Source: [`packages/gis/data-preview/src/index.ts`](../../packages/gis/data-preview/src/index.ts)

<a id="ctxgiscontentcenter--giscontentcenter"></a>

### `ctx.gisContentCenter` — `GisContentCenter`

Session-scoped content inventory and delegates to the existing Skill, Lib and MCP owners.

```ts cordis-catalog
/** List the safe inventory over all content owners.
 * @param sessionId - Active Session of the Host owner.
 * @returns Detached observations, with unavailable domains identified separately.
 */
@Remote({ resources: { session: sessionIdOf } }) async listContent(sessionId: SessionId): Promise<GisContentInventory>

/** Inspect one safe inventory row using its domain and opaque ID.
 * @param sessionId - Active Session of the Host owner.
 * @param domain - Domain of the selected item.
 * @param id - Item ID from the Session inventory.
 * @returns A summary of at most 4 KiB, or null when the item is absent.
 */
@Remote({ resources: { session: sessionIdOf } }) async inspectContent(sessionId: SessionId, domain: ContentRef['domain'], id: ContentId): Promise<GisContentInspection | null>

/** Replace the selection while the Agent holds an idle maintenance slot.
 * @param sessionId - Active Session of the Host owner.
 * @param tools - Complete desired list of exact Lib tool names.
 * @returns Selection accepted by the thematic tool owner for the next turn.
 */
@Remote({ resources: { session: sessionIdOf } }) async setActiveTools(sessionId: SessionId, tools: readonly string[]): Promise<{ readonly requested: readonly string[] readonly effectTiming: 'next-turn' }>

/** Refresh discovery for the Session's canonical workspace skill directory.
 * @param sessionId - Active Session of the Host owner.
 * @returns Refreshed diagnostics with the configured model and user policy applied.
 */
@Remote({ resources: { session: sessionIdOf } }) async rescanSkills(sessionId: SessionId): Promise<SkillRescanResult>

/** Request a controlled change to the Session's connector transport.
 * @param sessionId - Active Session of the Host owner.
 * @param connectorId - Connector from the Session inventory.
 * @param action - Reconnect after draining or disconnect.
 * @returns The safe status observed after the connector owner settles the change.
 */
@Remote({ resources: { session: sessionIdOf } }) async setConnectorState(sessionId: SessionId, connectorId: ContentId, action: 'reconnect' | 'disconnect'): Promise<ConnectorContent>
```

Types: [SessionId](core.md)

Source: [`packages/gis/content-center/src/index.ts`](../../packages/gis/content-center/src/index.ts)

<a id="ctxgiscoordinate--coordinateservice"></a>

### `ctx.gisCoordinate` — `CoordinateService`

Host-owned point entry; never registered as an extra model Tool.

```ts cordis-catalog
/**
 * Transform the requested point coordinates in the authorized workspace.
 * @param request - strict bounded 2D point request.
 * @param exec - trusted Host Session execution context; never JSON tool input.
 * @returns complete point result or typed failure without partial points.
 */
coordinateTransformPoints(request: PointRequest, exec: ExecutionContext): Promise<ObjectValue>
```

Source: [`packages/gis/coordinate/src/index.ts`](../../packages/gis/coordinate/src/index.ts)

<a id="ctxgisdatapreview--gisdatapreview"></a>

### `ctx.gisDataPreview` — `GisDataPreview`

Session previews and owner-only Studio desktop requests. File reads require deployment and Session access.

```ts cordis-catalog
/**
 * Render a workspace thumbnail within the configured resource limits.
 * @param workspaceFileScope - authenticated Session workspace.
 * @param path - supported workspace file.
 * @param signal - caller cancellation.
 * @returns safe preview metadata or refusal.
 */
@Remote async preview(workspaceFileScope: WorkspaceFileScope, path: string, signal: AbortSignal): Promise<PreviewResult>

/**
 * Read a bounded dataset view and cancel superseded requests in the same lane.
 * @param workspaceFileScope - authenticated Session workspace.
 * @param path - supported workspace dataset.
 * @param request - bounded metadata, vector, or raster view.
 * @param signal - caller cancellation.
 * @returns A read-only dataset view or a refusal.
 */
@Remote async inspect(workspaceFileScope: WorkspaceFileScope, path: string, request: DatasetPreviewRequest, signal: AbortSignal): Promise<DatasetPreviewResult>

/** Retrieve a rendered Studio frame or resolve a click on that exact frame.
 * @param workspaceFileScope - Authorized Session and workspace.
 * @param path - Relative name of the already open project.
 * @param pixel - Displayed frame and pixel, or null to read the last tool pick.
 * @param signal - Request lifetime.
 * @returns Current PNG and pick, or refusal after a navigation or project change.
 */
@Remote async qgisFrame(workspaceFileScope: WorkspaceFileScope, path: string, pixel: QgisPixel | null, signal: AbortSignal): Promise<QgisFrameResult>

/** Run a layer command against the owner's currently displayed Studio frame.
 * @param workspaceFileScope - Authenticated Session and workspace.
 * @param path - Relative name of the already open project.
 * @param frameKey - Revision and sequence of the displayed PNG.
 * @param command - Layer edit, attribute query or selection.
 * @param signal - Request lifetime.
 * @returns A structured refusal or the worker result, including redraw status for an acknowledged mutation.
 */
@Remote async qgisInteract(workspaceFileScope: WorkspaceFileScope, path: string, frameKey: QgisFrameKey, command: QgisInteraction, signal: AbortSignal): Promise<QgisInteractionResult>

/** Manage the owner's Mode B project and its print layouts under the Studio lease.
 * @param workspaceFileScope - Authenticated Session and workspace.
 * @param request - Requested Studio project or layout action.
 * @param signal - Invocation lifetime.
 * @returns Authorized state or a path-free refusal. The caller must read current state after an uncertain mutation.
 */
@Remote async qgisProject(workspaceFileScope: WorkspaceFileScope, request: QgisProjectRequest, signal: AbortSignal): Promise<QgisProjectResult>

/** Dispatch a desktop tool for the owner of the current Gateway invocation.
 * @param workspaceFileScope - Authenticated Session workspace.
 * @param action - Start a helper or mint a single-use ticket.
 * @param projectId - Project from the current handover.
 * @param leaseGeneration - Generation returned by begin.
 * @param signal - Request lifetime.
 * @returns Launch or connection details only for the authorized parent page.
 */
@Remote async qgisDesktop(workspaceFileScope: WorkspaceFileScope, action: 'mode_a_start' | 'mode_a_ticket', projectId: string, leaseGeneration: number, signal: AbortSignal): Promise<QgisDesktopResult>

/** Issue an attachment against the authenticated Session and the current disk revision.
 * @param workspaceFileScope - Authenticated Session and authorized root.
 * @param intent - Requested preview selection.
 * @param signal - Cancellation of the issuance request.
 * @returns A short-lived receipt or a safe refusal category.
 */
@Remote async mintSelection(workspaceFileScope: WorkspaceFileScope, intent: SelectionIntent, signal: AbortSignal): Promise<SelectionResult>

/**
 * Read the exact HTML granted by 3D preparation to this authenticated Session.
 * @param workspaceFileScope - Authenticated Session workspace.
 * @param artifactRef - Relative viewer artifact path.
 * @param expectedSha256 - Digest recorded when the viewer was prepared.
 * @param signal - Cancels delivery.
 * @returns Verified viewer content or a refusal.
 */
@Remote async viewer3d(workspaceFileScope: WorkspaceFileScope, artifactRef: string, expectedSha256: string, signal: AbortSignal): Promise<ViewerDeliveryResult>
```

Source: [`packages/gis/data-preview/src/index.ts`](../../packages/gis/data-preview/src/index.ts)

<a id="ctxgisextensionauthoring--gisextensionauthoring"></a>

### `ctx.gisExtensionAuthoring` — `GisExtensionAuthoring`

Host provider for the developer preset's extension authoring and management tools.

```ts cordis-catalog
/** Bind tools while both the developer preset and Host provider are live.
 * @param scope - Developer workbench effect scope for the registration.
 * @returns Disposer for the tool registrations and their in-flight work.
 */
bindWorkbench(scope: Context): () => void | Promise<void>
```

Source: [`packages/preset/gis-workbench-policy/src/index.ts`](../../packages/preset/gis-workbench-policy/src/index.ts)

<a id="ctxgismapsemanticqa--mapsemanticqahost"></a>

### `ctx.gisMapSemanticQa` — `MapSemanticQaHost`

Optional trusted Host services for the Session that requested semantic QA.

```ts cordis-catalog
/**
 * Resolve semantic map QA for the invoking Session under the Host's image policy.
 * @param exec - Authorized cartography invocation.
 * @returns Metered model and audit services with the image policy, or undefined when unavailable.
 */
resolve(exec: ToolRunContext): { host: SemanticQaHost; policy: SemanticQaPolicy } | undefined
```

Types: [ToolRunContext](tools.md)

Source: [`packages/gis/map-production/src/index.ts`](../../packages/gis/map-production/src/index.ts)

<a id="ctxgismetadataindex--metadataindex"></a>

### `ctx.gisMetadataIndex` — `MetadataIndex`

In-memory index owned by one Cordis fiber. Disposal cancels and joins its sole operation.

```ts cordis-catalog
/** Bind Host operations to a live preset member, including when several Agents share the mount.
 * @param session - Session owned by the requesting Agent.
 * @param current - Recheck the Agent, initiator and preset lifetime.
 * @returns An operation handle without access to the shared service lifetime.
 */
forPresetAgent(session: { id: string; header: { cwd?: string } }, current: () => boolean): AgentIndex

/** Observe source stats for a later approved content read.
 * @param path - Workspace-relative scientific source.
 * @param exec - Authorized native Session.
 * @returns Complete file evidence or sorted Zarr member evidence. */
discoverScientific(path: string, exec: Execution): Promise<ScientificDiscovery>

/** Acquire bounded scientific header facts and invalidate older observations on failure.
 * @param path - Workspace-relative NetCDF, HDF5, Zarr or GeoParquet source.
 * @param exec - Authorized native Session.
 * @returns Indexed record and stat evidence for a later approved content read. */
refreshScientific(path: string, exec: Execution): Promise<IndexedIdentity & { discovery: ScientificDiscovery }>

/**
 * Explicit host-only preview acquisition. No caller-provided metadata or source history is accepted.
 * @param path - Safe relative source.
 * @param exec - Native authorized Session.
 * @returns Indexed identity.
 */
refreshPreview(path: string, exec: Execution): Promise<IndexedIdentity>

/**
 * Explicit bounded schema validation through the existing professional owner.
 * @param path - Safe relative GeoPackage.
 * @param layer - Exact layer.
 * @param exec - Native authorized Session.
 * @returns Indexed identity.
 */
refreshValidation(path: string, layer: string, exec: Execution): Promise<IndexedIdentity>

/**
 * Query metadata only. Every page checks live authorization and source freshness within budgets.
 * @param input - Bounded filters and opaque cursor.
 * @param exec - Native Session.
 * @returns A stable sorted page; changed/revoked sources are hidden and old cursors fail.
 */
query(input: Query, exec: Execution): Promise<MetadataPage>

/** Abort and await owned operations, then discard all volatile records and signing material. */
async close(): Promise<void>
```

Source: [`packages/gis/metadata-index/src/index.ts`](../../packages/gis/metadata-index/src/index.ts)

<a id="ctxgispluginactivation--gispluginactivation"></a>

### `ctx.gisPluginActivation` — `GisPluginActivation`

Owns Agent tool mounts, native bundle selection and approved extension execution.

```ts cordis-catalog
/**
 * Own the complete deferred selection until Agent, profile or explicit disposal.
 * @param agent - Live Agent whose context carries its own scope key.
 * @param options - Trusted profile loader and live admission policy.
 * @returns The exclusive controller. A second owner is rejected until cleanup completes.
 */
createAgentMount(agent: AdmissionAgent, options: GisAgentMountOptions): GisAgentMount

/**
 * Read the existing mount owned by this exact Agent.
 * @param agent - Agent whose thematic selection to observe.
 * @param toolSet - Existing step grant. Omit to read without admission.
 * @returns The current observation, or undefined when no live owner is available.
 */
readAgentActivation(agent: AdmissionAgent, toolSet?: ResolvedToolSet): GisAgentActivationSnapshot | undefined

/**
 * Resolve an isolated service from the Agent's own admitted mount.
 * @param agent - Exact Agent that owns the selection.
 * @param name - Isolated service requested by the Host.
 * @returns The live service, or undefined without admission, including during revocation and teardown.
 */
serviceFor(agent: AdmissionAgent, name: GisIsolatedService): object | undefined

/**
 * Read the current enabled selection on each call. Each match passes snapshot and revocation verification.
 * @param filter - Optional kind and exact capability tag.
 * @param signal - Caller cancellation. Disposal also cancels and drains outstanding reads.
 * @returns Verified extension descriptors in ID order, or an empty list before store configuration.
 * @throws A selection, verification or cancellation failure prevents returning any descriptors.
 */
async listApprovedExtensions(filter: ApprovedExtensionFilter = {}, signal?: AbortSignal): Promise<ApprovedExtension[]>

/**
 * Resolve an enabled operator or authenticate a pinned snapshot independently of the active map.
 * @param request - Selector, optional pins, parameters and workspace file paths.
 * @param cwd - Authorized absolute Session workspace.
 * @param signal - Caller cancellation.
 * @returns Verified execution result after sandbox cleanup and optional exclusive publication.
 */
runOperator(request: OperatorRequest, cwd: string, signal: AbortSignal): Promise<OperatorResult>

/**
 * Read the profile selection and reject concurrent changes or ambiguous inventory identities.
 * @param scope - the calling Host's current profile.
 * @param signal - optional cancellation signal.
 * @returns Observed saved bundle selection, optional Loader state and a fresh snapshot ID.
 */
async readActivationStatus(scope: ProfileScope, signal?: AbortSignal): Promise<ActivationSnapshot>

/**
 * Compute the effect of a selection without applying it.
 * @param intent - logical selects and deselects tied to a current snapshot.
 * @param signal - optional cancellation signal.
 * @returns Read-only plan with required closure, blockers and profile-wide impact.
 */
async previewActivation(intent: ActivationIntent, signal?: AbortSignal): Promise<ActivationPreview>

/**
 * Restrict a registered tool to explicit session admission.
 * @param agent - Agent in the current Profile.
 * @param name - an already registered global tool.
 * @returns Agent-local control with admission initially revoked.
 */
gateSessionTool(agent: AdmissionAgent, name: string): SessionToolAdmission

/**
 * Check a catalog owner without granting or replacing an Agent's existing tool admission.
 * @param agent - Live Session owner.
 * @param pluginId - Canonical owner from the Host catalog.
 * @param name - Exact registered tool.
 * @param toolSet - Agent's current native resolution.
 * @param signal - Cancellation during profile observation.
 * @returns A live recheck for this registration and route, or undefined when inactive.
 */
async workflowAdmission(agent: AdmissionAgent, pluginId: string, name: string, toolSet: object, signal: AbortSignal): Promise<(() => boolean) | undefined>

/**
 * Apply a confirmed change after checking the current snapshot.
 * @param intent - confirmed single-operation intent tied to a current preview.
 * @param signal - cancellation before dispatch. A native operation already dispatched is read back.
 * @returns Native outcome and the Profile digests for compensation.
 */
async applyProfileSelection(intent: ActivationIntent, signal: AbortSignal): Promise<ProfileMutationReceipt>

/**
 * Restore a previous selection only while its receipt still matches.
 * @param receipt - original receipt from this service instance.
 * @param signal - cancellation before dispatch.
 * @returns Verified restoration, drift, or the reason the operator must recover manually.
 */
async compensateProfileSelection(receipt: ProfileMutationReceipt, signal: AbortSignal): Promise<ProfileCompensation>

/**
 * Collect the settings needed for manual recovery.
 * @returns Identity, location, ordered selection and digest for an operator's manual Profile recovery.
 */
readProfileRecoveryState(): { name: string; dir: string; patchPath: string; bundles: string[]; digest: string }
```

Types: [ResolvedToolSet](tools.md)

Source: [`packages/gis/plugin-activation/src/index.ts`](../../packages/gis/plugin-activation/src/index.ts)

<a id="ctxgisplugincatalog--gisplugincatalog"></a>

### `ctx.gisPluginCatalog` — `GisPluginCatalog`

Native Host-only catalog provider. Every query observes current registrations and package resolution.

```ts cordis-catalog
/**
 * Filter catalog entries against the current host inventory.
 * @param query - Bounded filters, page size and optional cursor from this provider.
 * @param view - Native scope, tool admission and cancellation for this read.
 * @returns One stable page of matching designs and live Host observations.
 */
async listCatalog(query: CatalogQuery = {}, view: CatalogView = {}): Promise<CatalogPage>

/**
 * Resolve one canonical ID against the current host inventory.
 * @param id - Canonical GIS plugin ID.
 * @param view - Native scope, tool admission and cancellation for this read.
 * @returns The design and current native observations for that ID.
 */
async getCatalogEntry(id: string, view: CatalogView = {}): Promise<CatalogEntry>

/**
 * Read all packaged designs with independent live source observations.
 * @param view - Agent scope, active preset and tool set.
 * @param inputs - Runtime observations for the selected scope.
 * @returns Combined catalog, installation and admission status.
 */
async runtimeAggregate(view: CatalogView, inputs: RuntimeSources): Promise<RuntimeAggregate>
```

Source: [`packages/gis/plugin-catalog/src/index.ts`](../../packages/gis/plugin-catalog/src/index.ts)

<a id="ctxgisqgislayoutbridge--qgislayoutbridge"></a>

### `ctx.gisQgisLayoutBridge` — `QgisLayoutBridge`

Cartography access to a project already opened by the Host.

```ts cordis-catalog
/** Require a live Studio project in the caller's workspace.
 * @param sessionId - Authenticated Session.
 * @param root - Current Session workspace.
 * @returns The same worker that renders the preview.
 */
current(sessionId: string, root: string): ModeBWorker
```

Source: [`packages/gis/qgis-studio/src/index.ts`](../../packages/gis/qgis-studio/src/index.ts)

<a id="ctxgisqgisstudio--qgisstudio"></a>

### `ctx.gisQgisStudio` — `QgisStudio`

The Host owns approval and file access. Each Session has at most one live project.

```ts cordis-catalog
/** Require a canonical workspace inside the deployment's approved roots before listing projects, checking status or opening a project.
 * @param root - Workspace from the authenticated Session.
 * @returns Completion after canonical workspace verification. Rejects with UNTRUSTED_WORKSPACE otherwise.
 */
async requireTrustedWorkspace(root: string): Promise<void>

/** Reserve the Session and inspect its approved project.
 * @param sessionId - Authenticated Session.
 * @param binding - Approved file and trusted style and template documents.
 * @returns The initialized Qt worker. Failure closes the child and releases the slot.
 */
async open(sessionId: string, binding: ProjectBinding): Promise<ModeBWorker>

/** Discover eligible QGIS files in the workspace without opening them.
 * @param root - Authorized workspace from the caller's Session.
 * @returns Sorted workspace-relative paths and whether the scan reached its entry or result limit.
 */
listProjects(root: string): Promise<{ projects: string[]; truncated: boolean }>

/** Replace the active Mode B project within the same Session workspace.
 * @param key - Lease of the outgoing project.
 * @param binding - Approved target project in the same Session workspace.
 * @returns The new project's state after the old Qt process has exited.
 */
async switchProject(key: LeaseKey, binding: ProjectBinding): Promise<{ state: z.output<typeof wire.snapshot> draftRecovery: DraftRecovery lease: ProjectLease }>

/** Require the workspace that owns the open project.
 * @param sessionId - Authenticated Session.
 * @param root - Current Session workspace.
 * @param key - Optional lease of an existing project viewer.
 * @returns The bound worker. A workspace change requires another grant.
 */
current(sessionId: string, root: string, key?: LeaseKey): ModeBWorker

/** Read the current desktop lease without changing its generation.
 * @param sessionId - Authenticated Session.
 * @returns Live metadata for checking a ticket before every desktop connection.
 */
lease(sessionId: string): ProjectLease

/** Read the live Mode B state for a Session that still owns the workspace.
 * @param sessionId - Authenticated Session with an open Mode B project.
 * @param root - Authorized workspace from the Session.
 * @returns Project state, the current lease and metadata for the recovery prompt.
 */
projectState(sessionId: string, root: string): Promise<{ state: z.output<typeof wire.snapshot> draftRecovery: DraftRecovery lease: ProjectLease }>

/** Restore a persisted draft into a clean Mode B project whose saved digest still matches.
 * @param key - Currently open Mode B project.
 * @param guard - Optional identity from the last recovery prompt.
 * @param view - Canvas view or default extent.
 * @returns The recovered state and its rendered canvas.
 */
recoverDraft(key: LeaseKey, guard: z.input<typeof draftGuard> = {}, view?: z.input<typeof wire.view>): Promise<{ state: z.output<typeof wire.snapshot> lease: ProjectLease preview: FrameKey & Omit<z.output<typeof wire.frame>, 'png'> & { png: Buffer } draftRecovery: { readonly available: false } }>

/** Remove the persisted draft and reload the saved project if live edits are present.
 * @param key - Currently open Mode B project.
 * @param draft - Exact digest, revision and lease of the checkpoint to remove.
 * @param projectRevision - Live revision seen by the caller.
 * @returns The saved project state. A stale request rejects before changing the worker or checkpoint.
 */
discardDraft(key: LeaseKey, draft: { projectDigest: string; revision: number; lease: number }, projectRevision: number): Promise<{ state: z.output<typeof wire.snapshot> lease: ProjectLease draftRecovery: { readonly available: false } }>

/** Publish live Mode B edits atomically and clear their persisted draft after a successful save.
 * @param key - Currently open Mode B project.
 * @param revision - Optional project revision being saved.
 * @returns The clean project state and saved file digest.
 */
save(key: LeaseKey, revision?: number): Promise<{ state: z.output<typeof wire.snapshot> lease: ProjectLease draftRecovery: { readonly available: false } newSha256: string }>

/** Observe lease transitions across all open projects.
 * @param listener - Synchronous revocation observer. Invalidate tickets whenever mode leaves mode_a.
 * @returns Listener disposer for the adapter's lifetime.
 */
onLeaseChange(listener: (lease: ProjectLease) => void): () => void

/** Suspend preview edits and stage a private desktop copy.
 * @param sessionId - Authenticated Session with a clean preview.
 * @returns The Host-only private path and desktop lease.
 */
async beginModeAHandover(sessionId: string): Promise<ProjectLease>

/** Publish the desktop copy if the approved base still matches.
 * @param key - Session, project and generation from the stopped desktop editor.
 * @returns Reloaded Mode B revision and saved SHA-256 digest.
 */
async commitModeAHandover(key: LeaseKey): Promise<ProjectLease & { newSha256: string }>

/** Discard the private copy and resume the preview.
 * @param key - Session, project and generation to discard.
 * @returns Mode B metadata after checking the original file.
 */
async abortModeAHandover(key: LeaseKey): Promise<ProjectLease>

/** Check feature identity against the live project and workspace.
 * @param sessionId - Owning Session.
 * @param root - Authorized workspace.
 * @param selection - Desktop v1 feature identity.
 * @returns Project file identity after live verification.
 */
async verifySelection(sessionId: string, root: string, selection: unknown): Promise<{ path: string; sha256: string }>

/** Release the project and advance the revision for the next open.
 * @param sessionId - Session releasing its project.
 * @returns Completion after the old process and its private directories are gone.
 */
async close(sessionId: string): Promise<void>

/** Stop admitting projects and close all active workers.
 * @returns Completion after all Sessions stop and new opens are disabled. */
async dispose(): Promise<void>
```

Source: [`packages/gis/qgis-studio/src/index.ts`](../../packages/gis/qgis-studio/src/index.ts)

<a id="ctxgisschemaclean--schemacleanservice"></a>

### `ctx.gisSchemaClean` — `SchemaCleanService`

Host entry points share the same authorization, budgets and cleanup as the Tools.

```ts cordis-catalog
/**
 * Check a dataset against the requested schema without writing it.
 * @param args - Strict validation JSON.
 * @param exec - Host Session identity.
 * @returns Read-only findings or refusal.
 */
schemaValidate(args: Record<string,unknown>,exec:ExecutionContext): Promise<Record<string, JsonValue>>

/**
 * Publish cleaned attributes after verifying the output.
 * @param args - Explicit mapping and ordered rules.
 * @param exec - Host Session identity.
 * @returns Readback-verified output receipt or refusal.
 */
attributesClean(args: Record<string,unknown>,exec:ExecutionContext): Promise<Record<string, JsonValue>>
```

Source: [`packages/gis/schema-clean/src/index.ts`](../../packages/gis/schema-clean/src/index.ts)

<a id="ctxgisselectionbudget--gisselectionbudget"></a>

### `ctx.gisSelectionBudget` — `GisSelectionBudget`

The GIS context bridge accounts for complete selection messages, including their JSON framing.

```ts cordis-catalog
/** Check the pending selections against the configured turn limit.
 * @param snapshots - Verified JSON snapshots for one message.
 * @param used - Bytes already admitted in the same turn, or zero for a single preview.
 * @returns Whether the entire message fits.
 */
fits(snapshots: readonly string[], used: number): boolean
```

Source: [`packages/gis/data-preview/src/index.ts`](../../packages/gis/data-preview/src/index.ts)

<a id="ctxgisthematicactivation--gisthematicactivation"></a>

### `ctx.gisThematicActivation` — `GisThematicActivation`

Host observation of one Agent's thematic tools under the bridge's live route policy.

```ts cordis-catalog
/**
 * Read the selection and grants under the current route policy.
 * @param agent - Live Agent selected by the Host.
 * @param toolSet - An existing step grant. Omit to use the Agent's most recent assembled step, if available.
 * @returns Read-only activation state, or undefined without a live thematic mount.
 */
readSnapshot(agent: Agent, toolSet?: ResolvedToolSet): GisAgentActivationSnapshot | undefined
```

Types: [Agent](core.md) · [ResolvedToolSet](tools.md)

Source: [`packages/preset/gis-context-bridge/src/activation.ts`](../../packages/preset/gis-context-bridge/src/activation.ts)

<a id="ctxgistrainingmonitor--gistrainingmonitor"></a>

### `ctx.gisTrainingMonitor` — `GisTrainingMonitor`

Host registration for approved trainers monitored by the Schedule plugin.

```ts cordis-catalog
/** Register a reviewed producer in its live Session.
 * @param session - Live Session.
 * @param kind - Device selected by the approved trainer.
 * @param model - Fixed driver name.
 * @returns Host-only lifecycle handle.
 */
registerTraining(session: Session, kind: 'cpu' | 'gpu', model: keyof typeof driverRegistry | 'reviewed_cpu' | 'yolo_detect'): TrainingRegistration
```

Types: [Session](session.md)

Source: [`packages/gis/geoai-lab/src/trainer.ts`](../../packages/gis/geoai-lab/src/trainer.ts)

<a id="ctxgisworkflowdagtools--workflowdagtools"></a>

### `ctx.gisWorkflowDagTools` — `WorkflowDagTools`

The scheduling provider invoked by workflow tools with their real Session and cancellation.

Source: [`packages/gis/agent-planning/src/workflow-dag-contract.ts`](../../packages/gis/agent-planning/src/workflow-dag-contract.ts)

<a id="gis-events"></a>

### `gis/*` events

<a id="gisauthorize-receipt-v1--serial"></a>

#### `gis/authorize-receipt-v1` — serial

Ask the project owner to revalidate a linked output against the current grants and file bytes.

```ts cordis-catalog
/**
 * Ask the project owner to revalidate a linked output against the current grants and file bytes.
 * @mode serial
 * @param exec - Tool invocation and cancellation signal.
 * @param request - Project revision, source Session and linked call to verify.
 * @returns The authorized path and digest, or undefined when no handler grants access.
 */
'gis/authorize-receipt-v1'(exec: ToolRunContext, request: ProjectReceiptRequest): Promise<{ path: string; sha256: string } | undefined>
```

Types: [ToolRunContext](tools.md)

Source: [`packages/preset/gis-workbench-policy/src/receipt.ts`](../../packages/preset/gis-workbench-policy/src/receipt.ts)

<a id="gispublic-dataset-authorized--emit"></a>

#### `gis/public-dataset-authorized` — emit

One dataset request passed the workspace guards and download policy.

```ts cordis-catalog
/**
 * One dataset request passed the workspace guards and download policy.
 * @mode emit
 * @param decision - Session, call and authorization method before transport.
 */
'gis/public-dataset-authorized'( decision: { sessionId: NonNullable<ToolExecution['agent']>['session']['id']; callId: ToolExecution['callId'] } & { policy: PublicDatasetDownloadPolicy; outcome: 'bounded-auto' | 'allowed-once' }, ): void
```

Types: [ToolExecution](tools.md)

Source: [`packages/preset/gis-workbench-policy/src/index.ts`](../../packages/preset/gis-workbench-policy/src/index.ts)

<a id="gisrevoke-thematic-tools--serial"></a>

#### `gis/revoke-thematic-tools` — serial

Revoke an Agent's thematic tools when the selection is cleared or the Host withdraws access.

```ts cordis-catalog
/**
 * Revoke an Agent's thematic tools when the selection is cleared or the Host withdraws access.
 * @mode serial
 * @param payload - The Agent whose selection to revoke and whose calls to drain.
 */
'gis/revoke-thematic-tools'(payload: { agent: Agent }): undefined | Promise<undefined>
```

Types: [Agent](core.md)

Source: [`packages/preset/gis-context-bridge/src/activation.ts`](../../packages/preset/gis-context-bridge/src/activation.ts)
<!-- END GENERATED cordis-surface -->
