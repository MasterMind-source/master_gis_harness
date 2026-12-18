import z from "@deepseek-ai/schemastery";
import { GenerateOptions, ImageAttachmentAccess, ImageAttachmentAccessResolver, LlmAdapter, LlmError, LlmImageRequestPricing, LlmModelBadge, LlmModelInfo, ModelModality, PreparedAdapterCall, ResolvedRetryPolicy, RetryPolicyConfig, StreamChunk, SystemPromptUpdate, ToolUpdate } from "@deepseek-ai/dsh-llm";
import { AttachmentId, AttachmentStore, ImageAttachmentRef, ImageMediaType, ImageRequestTarget, ImageVariantId, ProjectedDimensions, RequestImageAttachment } from "@deepseek-ai/dsh-attachment";
import { AnonymousUserId } from "@deepseek-ai/dsh-anonymous-user-id";
import { Context, Volatile } from "@deepseek-ai/cordis";
import { LaunchEnvironmentSnapshot } from "@deepseek-ai/dsh-launch-environment";
import { DeepSeekLlmApiExtensionRequest, PreparedDeepSeekLlmApiExtensions } from "@deepseek-ai/dsh-deepseek-llm-api-extensions";
import { Branded } from "@deepseek-ai/dsh-brand";

//#region src/file-id.d.ts
/** Opaque identifier returned by the DeepSeek Files API. */
type DeepSeekFileId = Branded<'DeepSeekFileId'>;
/**
 * Brand a provider-returned file identifier after wire validation.
 * @param id - non-empty Files API identifier.
 * @returns the same string with its provider identity attached at type level.
 */
declare function DeepSeekFileId(id: string): DeepSeekFileId;
/** Non-secret digest identifying one endpoint and API-key file namespace. */
type DeepSeekFileScope = Branded<'DeepSeekFileScope'>;
/**
 * Brand a locally derived namespace digest.
 * @param scope - SHA-256 digest of endpoint and API key.
 * @returns the same string with namespace identity attached at type level.
 */
declare function DeepSeekFileScope(scope: string): DeepSeekFileScope;
//#endregion
//#region src/upload-index.d.ts
/** One durable remote upload mapping. Unix times are milliseconds. */
interface DeepSeekUploadRecord {
  scope: DeepSeekFileScope;
  /** Provider-independent normalized attachment from which the uploaded request version was derived. */
  attachmentId: AttachmentId;
  /** Complete request transformation identity, including route budgets and encoder parameters. */
  variantId: ImageVariantId;
  fileId: DeepSeekFileId;
  bytes: number;
  createdAt: number;
  expiresAt: number;
}
/** Candidate commit outcome when another process already published a reusable upload. */
interface UploadIndexCommit {
  record: DeepSeekUploadRecord;
  accepted: boolean;
}
/**
 * Derive a non-secret stable index namespace without persisting or logging authentication headers.
 * @param baseURL - normalized provider endpoint namespace.
 * @param credentials - serialized authentication headers used only as hash input.
 * @returns branded SHA-256 namespace digest.
 */
declare function deepSeekFileScope(baseURL: string, credentials: string): DeepSeekFileScope;
/** Atomic local index shared by every DeepSeek session in this DSH home. */
declare class DeepSeekUploadIndex {
  /** Absolute owner-private JSON index path. */
  readonly path: string;
  /**
   * @param path - explicit test path; omission uses `DSH_HOME/llm-deepseek/files-v3.json`.
   */
  constructor(path?: string);
  private load;
  private save;
  /**
   * Read one reusable mapping.
   * @param scope - endpoint/API-key namespace.
   * @param variantId - complete request-image transformation identity.
   * @param now - current Unix time in milliseconds.
   * @param refreshMarginMs - remaining lifetime below which a mapping is not reused.
   * @returns the mapping when it has enough lifetime remaining.
   */
  get(scope: DeepSeekFileScope, variantId: ImageVariantId, now: number, refreshMarginMs: number): Promise<DeepSeekUploadRecord | undefined>;
  /**
   * Publish a completed upload unless another process already published a reusable mapping.
   * @param candidate - completed remote upload.
   * @param now - current Unix time in milliseconds.
   * @param refreshMarginMs - minimum reusable remaining lifetime.
   * @returns the winning record and whether the candidate entered the index.
   */
  commit(candidate: DeepSeekUploadRecord, now: number, refreshMarginMs: number): Promise<UploadIndexCommit>;
  /**
   * Remove exact mappings in one locked rewrite without deleting concurrently installed successors.
   * @param scope - endpoint/API-key namespace.
   * @param generations - exact remote generations being invalidated; pairs absent from the index are ignored.
   */
  remove(scope: DeepSeekFileScope, generations: readonly Pick<DeepSeekUploadRecord, 'variantId' | 'fileId'>[]): Promise<void>;
  /**
   * Remove every local mapping for one remote namespace.
   * @param scope - endpoint/API-key namespace.
   */
  clear(scope: DeepSeekFileScope): Promise<void>;
}
//#endregion
//#region src/file-store.d.ts
/** Shared Files-store limit for each request image, including file-id references. */
declare const MAX_IMAGE_BYTES: number;
/** Resolved file-store policy from the plugin configuration. */
interface DeepSeekFilePolicy {
  expiresAfterSeconds: number;
  refreshMarginSeconds: number;
  quotaCleanupBatch: number;
}
/** Connection facts needed by file operations. */
interface DeepSeekFileConnection {
  baseURL: string;
  /** Provider-resolved authentication headers for this endpoint. */
  headers: Readonly<Record<string, string>>;
}
/** Result of one file-id resolution. */
interface DeepSeekFileReference {
  record: DeepSeekUploadRecord;
  uploaded: boolean;
}
interface FileStoreOptions {
  index?: DeepSeekUploadIndex;
  now?: () => number;
  fetch?: typeof fetch;
}
/** User-scoped durable file-id reuse for the DeepSeek route. */
declare class DeepSeekFileStore {
  private readonly index;
  private readonly now;
  private readonly fetchImpl;
  private readonly inflight;
  /**
   * @param options - testable index, clock, and transport boundaries.
   */
  constructor(options?: FileStoreOptions);
  private client;
  /**
   * Resolve or upload one deterministic request image. Concurrent calls share one upload while retaining independent waits.
   * @param version - deterministic model-request bytes and complete transformation identity.
   * @param connection - endpoint and API-key snapshot.
   * @param policy - expiry and quota-recovery policy.
   * @param signal - cancellation of this wait; shared transport stops when no waiter remains.
   * @returns a reusable file id and whether this call published a new upload.
   */
  ensureUploaded(version: RequestImageAttachment, connection: DeepSeekFileConnection, policy: DeepSeekFilePolicy, signal?: AbortSignal): Promise<DeepSeekFileReference>;
  private ensureUploadedOnce;
  /**
   * Invalidate exact local mappings in one index update after a model request rejects their remote ids.
   * @param generations - request-image variants with the exact file id the request used for each.
   * @param connection - endpoint and API-key snapshot.
   */
  invalidate(generations: readonly Pick<DeepSeekUploadRecord, 'variantId' | 'fileId'>[], connection: DeepSeekFileConnection): Promise<void>;
  /**
   * Delete the indexed remote file for one attachment and remove its local mapping.
   * @param version - exact request-image version to release.
   * @param connection - endpoint and API-key snapshot.
   * @param policy - expiry policy used to locate a reusable mapping.
   * @param signal - request cancellation.
   * @returns whether an indexed file existed and was deleted.
   */
  release(version: RequestImageAttachment, connection: DeepSeekFileConnection, policy: DeepSeekFilePolicy, signal?: AbortSignal): Promise<boolean>;
  /**
   * Delete the oldest provider files whose names identify harness ownership.
   * @param connection - endpoint and API-key snapshot.
   * @param count - positive maximum number of files to delete.
   * @param signal - request cancellation.
   * @returns number of successfully deleted files.
   */
  reclaimOldestOwned(connection: DeepSeekFileConnection, count: number, signal?: AbortSignal): Promise<number>;
  /**
   * Delete every remote harness-owned file in the active API-key namespace and clear its index.
   * @param connection - endpoint and API-key snapshot.
   * @param signal - request cancellation.
   * @returns number of deleted files.
   */
  releaseAll(connection: DeepSeekFileConnection, signal?: AbortSignal): Promise<number>;
}
//#endregion
//#region src/types.d.ts
/** One optional model entry advertised by the direct-fetch adapter. */
interface DeepSeekCatalogModel {
  /** Wire model id accepted by the configured endpoint. */
  id: string;
  /** Selector label; defaults to {@link id}. */
  name?: string;
  /** Optional selector detail for deployments with similar model variants. */
  description?: string;
  /** Known combined request/response context capacity; omitted when deployment metadata is unavailable. */
  contextWindow?: number;
  /** Per-request output cap for this model; omission falls back to the profile's {@link DeepSeekConnectionOptions.maxTokens}. */
  maxTokens?: number;
  /** Accepted request modalities; omission is text-only. */
  inputModalities?: ModelModality[];
  /**
   * Total-pixel budget replacing the published token-grid projection for one
   * deterministic request preview, or the 512-by-512 `low` preset; omission
   * projects onto the token grid.
   */
  imagePixelBudget?: number | 'low';
  /** Encoded-byte target for one deterministic request preview; the smallest quality-ladder output is used when no quality fits. */
  imageMaxBytes?: number;
  /**
   * `'in-history'` declares that the endpoint reads the latest `system`
   * message at any position of the conversation as the complete effective
   * system prompt; omission means only a leading system message is read.
   */
  systemPromptUpdate?: SystemPromptUpdate;
  /**
   * `'addition-only'` declares that the endpoint activates a `defer_loading`
   * tool from a later `tool_addition` block; `'in-history'` additionally
   * reads removal notices in conversation order. Omission declares the
   * complete tool list on every request.
   */
  toolUpdate?: ToolUpdate;
}
/**
 * Validated connection facts for one operation. The plugin's
 * `resolveAdapterOptions` is the one explicit resolve step producing this
 * shape; the adapter trusts it and re-reads it per operation, which is what
 * makes a configuration change reach the next request without re-registration.
 */
interface DeepSeekConnectionOptions {
  /** Messages API root; custom paths remain unchanged. */
  baseURL: string;
  /** Request defaults applied to every call (thinking mode, effort). */
  defaults: RequestDefaults;
  /** Default per-request output cap; explicit request values win. */
  maxTokens: number;
  /** Positive context capacity used when the selected model has no exact value. */
  defaultContextWindow: number;
  /** Advisory models exposed to discovery consumers; requests remain unrestricted. */
  models: readonly DeepSeekCatalogModel[];
  /** Maximum provider idle time while one stream read is outstanding. */
  streamIdleTimeoutMs: number;
  /** Maximum accumulated file-referenced image bytes in one request. */
  maxRequestFilesBytes: number;
  /** Maximum accumulated base64 image payload after Files API fallback. */
  maxInlineRequestImageBytes: number;
  /** Maximum number of represented images in one request. */
  maxImagesPerRequest: number;
  /** Raw-byte removal step after the file-reference bound is exceeded. */
  imageOffloadByteQuantum: number;
  /** Base64-byte removal step after the inline fallback bound is exceeded. */
  inlineImageOffloadByteQuantum: number;
  /** Image-count removal step after the count bound is exceeded. */
  imageOffloadCountQuantum: number;
  /** Maximum duration of one request-image Files API resolution. */
  filesApiTimeoutMs: number;
  /** Upload expiry, refresh, and quota-recovery policy. */
  visionMode?: "inline-only" | "files-first";
  filePolicy: DeepSeekFilePolicy;
  /** Provider-owned model-request retry policy, already resolved. */
  retryPolicy: ResolvedRetryPolicy;
}
/** Authentication captured by the provider for one request and its file operations. */
interface DeepSeekRequestAuth {
  /** Credential headers sent unchanged to the resolved endpoint. */
  headers: Readonly<Record<string, string>>;
  /** Classify a failure using the captured credential; callback failure preserves the original error. */
  onRequestError?: (error: unknown) => Promise<unknown>;
}
/** Constructor options for {@link DeepSeekAdapter}: the operation-local resolution hooks the plugin owns. */
interface DeepSeekAdapterOptions<Connection extends DeepSeekConnectionOptions = DeepSeekConnectionOptions> {
  /** Report unusable native Messages replay metadata without exposing content or signatures. */
  onReplayDegrade?: (detail: {
    provider: string;
    model: string;
    reason: string;
  }) => void;
  /** Report extension fields omitted from one request because the merged request failed to serialize. */
  onExtensionsOmitted?: (detail: {
    provider: string;
    model: string;
    fields: readonly string[];
    error: unknown;
  }) => void;
  /** Report an extension acceptance failure after HTTP 2xx; the request continues. */
  onExtensionsUnaccepted?: (detail: {
    provider: string;
    model: string;
    error: unknown;
  }) => void;
  /** Provider label for selectors; omission uses the protocol family name. */
  providerName?: string;
  /** Provider-owned catalog availability; omission exposes no discovery entries. */
  discoverModels?: (provider: string) => Promise<LlmModelInfo[]>;
  /** Current validated connection facts; called once per operation. */
  options: () => Connection;
  /**
   * Resolve the connection for one exact-model lookup or prepared call, for
   * example after a provider-owned catalog load; must settle promptly after
   * `signal` aborts. Omission uses {@link options}.
   */
  connect?: (signal?: AbortSignal) => Promise<Connection>;
  /** Refuse a model before any network I/O by throwing an `LlmError`; omission admits every model. */
  admit?: (connection: Connection, model: string) => void;
  /** Resolve authentication from this request's connection snapshot; never re-read the endpoint. */
  resolveAuth: (connection: Connection) => Promise<DeepSeekRequestAuth>;
  /** Resolve the harness-home anonymous id shared with telemetry and feedback. */
  resolveUserId: () => AnonymousUserId;
  /** Resolve the current durable attachment service; absence rejects image input. */
  resolveAttachments?: () => AttachmentStore | undefined;
  /** Bridge one attachment reference into the current model-tool execution world. */
  resolveImageAccess?: (attachments: AttachmentStore, ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined;
  /** Resolve the process-wide upload reuse store. */
  resolveFiles?: () => DeepSeekFileStore;
  /** Prepare the official API's plugin-contributed top-level fields for one exact wire request. */
  prepareExtensions: (request: DeepSeekLlmApiExtensionRequest) => Promise<PreparedDeepSeekLlmApiExtensions>;
}
/** Adapter-level request defaults (from plugin config). */
interface RequestDefaults {
  thinking?: 'enabled' | 'disabled' | undefined;
  reasoningEffort?: 'off' | 'low' | 'high' | 'max' | undefined;
}
//#endregion
//#region src/config.d.ts
/** Shared Messages request configuration, without provider credential selection. */
interface Config {
  /** Endpoint base; falls back to $DEEPSEEK_BASE_URL from a trusted environment layer, then the public API. */
  baseURL: Volatile<string | undefined>;
  /** Deployment thinking policy; `disabled` limits every conversation request to `off`. */
  thinking: Volatile<'enabled' | 'disabled' | undefined>;
  /** Default thinking effort (default `high`); `off` disables thinking per request. */
  reasoningEffort: Volatile<'off' | 'low' | 'high' | 'max' | undefined>;
  /** Default per-request output cap (default 256,000); a model's own cap and explicit request values win. */
  maxTokens: Volatile<number>;
  /** Positive context capacity used when the selected model has no exact value (default 1,000,000). */
  defaultContextWindow: Volatile<number>;
  /** Advisory models shown by discovery consumers; defaults to V4.1 Flash and V4 Pro. */
  models: Volatile<DeepSeekCatalogModel[]>;
  /** Maximum provider idle time while one stream read is outstanding (default five minutes). */
  streamIdleTimeoutMs: Volatile<number>;
  /** Maximum accumulated file-referenced image bytes per chat request (default 128 MiB). */
  visionMode: Volatile<"inline-only" | "files-first">;
  maxRequestFilesBytes: Volatile<number>;
  /** Maximum accumulated base64 image payload after Files API fallback (default 20 MiB). */
  maxInlineRequestImageBytes: Volatile<number>;
  /** Maximum number of represented images per chat request (default 600). */
  maxImagesPerRequest: Volatile<number>;
  /** Raw-byte removal step after the request exceeds its file bound (default 64 MiB). */
  imageOffloadByteQuantum: Volatile<number>;
  /** Base64-byte removal step after inline fallback exceeds its bound (default 10 MiB). */
  inlineImageOffloadByteQuantum: Volatile<number>;
  /** Image-count removal step after the request exceeds its count bound (default 20). */
  imageOffloadCountQuantum: Volatile<number>;
  /** Maximum duration of one request-image Files API resolution (default one minute). */
  filesApiTimeoutMs: Volatile<number>;
  /** Explicit lifetime assigned to each uploaded image (default seven days). */
  fileExpiresAfterSeconds: Volatile<number>;
  /** Remaining lifetime below which an indexed file is replaced (default one hour). */
  fileRefreshMarginSeconds: Volatile<number>;
  /** Oldest harness-owned files deleted before one quota-recovery upload retry (default 100). */
  fileQuotaCleanupBatch: Volatile<number>;
  /** Provider-owned model-request retry policy; omission uses normal mode with five retries. */
  retryPolicy: Volatile<RetryPolicyConfig | undefined>;
}
/** Plain options accepted by the provider resolver. */
type Options = { [K in keyof Config]?: Config[K] extends Volatile<infer T> ? Exclude<T, undefined> : never };
/** Read the current value behind every reference of a validated Config.
 * @param config Parsed plugin Config.
 * @returns Plain options for the resolver.
 */
declare function plainOptions(config: Config): Options;
/**
 * Schemas of the catalog-entry fields other than `id` and `inputModalities`,
 * whose requiredness and defaults differ between a `models` entry and a
 * provider's per-model overrides.
 */
declare const catalogModelFields: {
  name: z<string, string, "plain">;
  description: z<string, string, "plain">;
  contextWindow: z<number, number, "plain">;
  maxTokens: z<number, number, "plain">;
  imagePixelBudget: z<number | "low", number | "low", "plain">;
  imageMaxBytes: z<number, number, "plain">;
  systemPromptUpdate: z<"in-history", "in-history", "plain">;
  toolUpdate: z<"in-history" | "addition-only", "in-history" | "addition-only", "plain">;
};
/** Shared schema fields for Messages protocol options. */
declare const deepSeekConfigFields: {
  baseURL: z<string, string, "volatile">;
  thinking: z<"enabled" | "disabled", "enabled" | "disabled", "volatile">;
  reasoningEffort: z<"low" | "off" | "high" | "max", "low" | "off" | "high" | "max", "volatile">;
  maxTokens: z<number, number, "volatile-defined">;
  defaultContextWindow: z<number, number, "volatile-defined">;
  models: z<NoInfer<DeepSeekCatalogModel[]>, NoInfer<DeepSeekCatalogModel[]>, "volatile-defined">;
  streamIdleTimeoutMs: z<number, number, "volatile-defined">;
  visionMode: z<"inline-only" | "files-first", "inline-only" | "files-first", "volatile-defined">;
  maxRequestFilesBytes: z<number, number, "volatile-defined">;
  maxInlineRequestImageBytes: z<number, number, "volatile-defined">;
  maxImagesPerRequest: z<number, number, "volatile-defined">;
  imageOffloadByteQuantum: z<number, number, "volatile-defined">;
  inlineImageOffloadByteQuantum: z<number, number, "volatile-defined">;
  imageOffloadCountQuantum: z<number, number, "volatile-defined">;
  filesApiTimeoutMs: z<number, number, "volatile-defined">;
  fileExpiresAfterSeconds: z<number, number, "volatile-defined">;
  fileRefreshMarginSeconds: z<number, number, "volatile-defined">;
  fileQuotaCleanupBatch: z<number, number, "volatile-defined">;
  retryPolicy: z<NoInfer<RetryPolicyConfig>, NoInfer<RetryPolicyConfig>, "volatile">;
};
declare const Config: z<Schemastery.ObjectS<NoInfer<{
  baseURL: z<string, string, "volatile">;
  thinking: z<"enabled" | "disabled", "enabled" | "disabled", "volatile">;
  reasoningEffort: z<"low" | "off" | "high" | "max", "low" | "off" | "high" | "max", "volatile">;
  maxTokens: z<number, number, "volatile-defined">;
  defaultContextWindow: z<number, number, "volatile-defined">;
  models: z<NoInfer<DeepSeekCatalogModel[]>, NoInfer<DeepSeekCatalogModel[]>, "volatile-defined">;
  streamIdleTimeoutMs: z<number, number, "volatile-defined">;
  visionMode: z<"inline-only" | "files-first", "inline-only" | "files-first", "volatile-defined">;
  maxRequestFilesBytes: z<number, number, "volatile-defined">;
  maxInlineRequestImageBytes: z<number, number, "volatile-defined">;
  maxImagesPerRequest: z<number, number, "volatile-defined">;
  imageOffloadByteQuantum: z<number, number, "volatile-defined">;
  inlineImageOffloadByteQuantum: z<number, number, "volatile-defined">;
  imageOffloadCountQuantum: z<number, number, "volatile-defined">;
  filesApiTimeoutMs: z<number, number, "volatile-defined">;
  fileExpiresAfterSeconds: z<number, number, "volatile-defined">;
  fileRefreshMarginSeconds: z<number, number, "volatile-defined">;
  fileQuotaCleanupBatch: z<number, number, "volatile-defined">;
  retryPolicy: z<NoInfer<RetryPolicyConfig>, NoInfer<RetryPolicyConfig>, "volatile">;
}>>, Schemastery.ObjectT<NoInfer<{
  baseURL: z<string, string, "volatile">;
  thinking: z<"enabled" | "disabled", "enabled" | "disabled", "volatile">;
  reasoningEffort: z<"low" | "off" | "high" | "max", "low" | "off" | "high" | "max", "volatile">;
  maxTokens: z<number, number, "volatile-defined">;
  defaultContextWindow: z<number, number, "volatile-defined">;
  models: z<NoInfer<DeepSeekCatalogModel[]>, NoInfer<DeepSeekCatalogModel[]>, "volatile-defined">;
  streamIdleTimeoutMs: z<number, number, "volatile-defined">;
  visionMode: z<"inline-only" | "files-first", "inline-only" | "files-first", "volatile-defined">;
  maxRequestFilesBytes: z<number, number, "volatile-defined">;
  maxInlineRequestImageBytes: z<number, number, "volatile-defined">;
  maxImagesPerRequest: z<number, number, "volatile-defined">;
  imageOffloadByteQuantum: z<number, number, "volatile-defined">;
  inlineImageOffloadByteQuantum: z<number, number, "volatile-defined">;
  imageOffloadCountQuantum: z<number, number, "volatile-defined">;
  filesApiTimeoutMs: z<number, number, "volatile-defined">;
  fileExpiresAfterSeconds: z<number, number, "volatile-defined">;
  fileRefreshMarginSeconds: z<number, number, "volatile-defined">;
  fileQuotaCleanupBatch: z<number, number, "volatile-defined">;
  retryPolicy: z<NoInfer<RetryPolicyConfig>, NoInfer<RetryPolicyConfig>, "volatile">;
}>>, "plain">;
/** Public API default; the internal endpoint comes from $DEEPSEEK_BASE_URL. */
declare const PUBLIC_BASE_URL = "https://api.deepseek.com/anthropic";
/** Complete protocol settings captured for one request operation. */
type ResolvedDeepSeekOptions = DeepSeekConnectionOptions;
/**
 * Whether a resolved catalog is the built-in one, which is what a `models`
 * setting nobody customized resolves to.
 * @param models - catalog resolved by {@link resolveAdapterOptions}.
 * @returns whether `models` equals the resolved built-in catalog, entry by entry and in order.
 */
declare function isBuiltInCatalog(models: readonly DeepSeekCatalogModel[]): boolean;
/**
 * The one explicit resolve step from raw config to validated protocol
 * settings. Programmatic construction may bypass Schemastery normalization, so
 * every default and bound is re-judged here — for the composition entry at
 * load (fail loud) and for each settings snapshot at its first use.
 * @param config - raw plugin config or resolved settings snapshot.
 * @param environment - this run's environment layers, or `undefined` outside
 * the product CLI. Every layer may supply an endpoint: the product trusts the
 * project it is launched in, so a checkout can point its own agent at the
 * gateway that checkout is meant to use.
 * @returns validated protocol settings; `models` holds one resolved entry per
 * input model in input order, or the built-in catalog when `models` is absent.
 */
declare function resolveAdapterOptions(config: Options, environment?: LaunchEnvironmentSnapshot): ResolvedDeepSeekOptions;
//#endregion
//#region src/defaults.d.ts
/** Shared provider limits and Chat Files API defaults. */
/** Default maximum idle interval while an adapter stream read is outstanding. */
declare const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300000;
/** Default combined request/response context capacity. */
declare const DEFAULT_CONTEXT_WINDOW = 1000000;
/** Default per-request output-token cap. */
declare const DEFAULT_MAX_TOKENS = 256000;
/** Default bound on accumulated base64 image payload after Files API fallback. */
declare const DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES: number;
/** Deterministic raw-byte removal step. */
declare const DEFAULT_IMAGE_OFFLOAD_BYTE_QUANTUM: number;
/** Deterministic base64-byte removal step after Files API fallback. */
declare const DEFAULT_INLINE_IMAGE_OFFLOAD_BYTE_QUANTUM: number;
/** Deterministic image-count removal step. */
declare const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 20;
/** Default explicit lifetime for uploaded images. */
declare const DEFAULT_FILE_EXPIRY_SECONDS: number;
/** Default proactive refresh window for indexed file ids. */
declare const DEFAULT_FILE_REFRESH_MARGIN_SECONDS: number;
/** Default number of oldest harness-owned files removed on quota recovery. */
declare const DEFAULT_FILE_QUOTA_CLEANUP_BATCH = 100;
/** Default deadline for resolving one request image through the Files API. */
declare const DEFAULT_FILES_API_TIMEOUT_MS = 60000;
//#endregion
//#region src/adapter.d.ts
/** DeepSeek provider using Messages content and native thinking replay. */
declare class DeepSeekAdapter<C extends DeepSeekConnectionOptions = DeepSeekConnectionOptions> extends LlmAdapter {
  private readonly dependencies;
  private readonly files;
  private readonly imageAccess;
  constructor(dependencies: DeepSeekAdapterOptions<C>);
  providerInfo(provider: string): {
    id: string;
    name: string;
  };
  providerRetryPolicy(_provider: string): import("@deepseek-ai/dsh-llm").ResolvedRetryPolicy;
  listModels(provider: string): Promise<import("@deepseek-ai/dsh-llm").LlmModelInfo[] | never[]>;
  resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<import("@deepseek-ai/dsh-llm").LlmResolvedModelInfo>;
  imageRequestPricing(_provider: string, model: string): import("@deepseek-ai/dsh-llm").LlmImageRequestPricing;
  imageRequestTarget(_provider: string, model: string, image: ImageAttachmentRef): import("@deepseek-ai/dsh-attachment").ImageRequestTarget;
  prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall>;
  stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk>;
  private connection;
  private generate;
  private request;
}
//#endregion
//#region src/request-pricing.d.ts
/** Default bound on accumulated file-referenced image bytes per request. */
declare const DEFAULT_MAX_REQUEST_FILES_BYTES: number;
/** Provider request image-count limit. */
declare const DEFAULT_MAX_IMAGES_PER_REQUEST = 600;
/** Total-pixel budget matching provider low-detail image input. */
declare const DEFAULT_LOW_DETAIL_IMAGE_PIXEL_BUDGET: number;
/** Encoded-byte target for one deterministic model-request image; the smallest quality-ladder output is used when no quality fits. */
declare const DEFAULT_REQUEST_IMAGE_MAX_BYTES: number;
/**
 * Provider per-side limit for a request carrying 15 or more images, applied
 * to every request image so the image count never changes a projection.
 */
declare const REQUEST_IMAGE_MAX_DIMENSION = 4096;
/**
 * Resolve the encoded-byte target one DeepSeek model route applies to every request image.
 * @param model - Advertised model route and its optional image overrides.
 * @returns the route's encoded-byte target.
 * @internal
 */
declare function resolveRequestImageMaxBytes(model: DeepSeekCatalogModel): number;
/**
 * Resolve the deterministic request target one DeepSeek model route chooses
 * for one source image: the published token grid unless the model overrides
 * it with a pixel budget, then the provider per-side limit, then the route's
 * encoded-byte target. Small images are never enlarged.
 * @param model - Advertised model route and its optional image overrides.
 * @param source - intrinsic dimensions of the normalized attachment.
 * @returns Complete request dimensions and encoded-byte target.
 * @internal
 */
declare function resolveRequestImageTarget(model: DeepSeekCatalogModel, source: Pick<ImageAttachmentRef, 'width' | 'height'>): ImageRequestTarget;
/**
 * Build the request-image pricing for one DeepSeek route from a validated
 * connection snapshot. Uncatalogued and text-only models price every
 * occurrence as its deterministic text substitution; image-capable models
 * price an offloaded occurrence as its placeholder text and a retained one by
 * its projected request dimensions, with each occurrence's handle or
 * placeholder text built through the same access resolution the serializer
 * uses. Access paths resolve at pricing time, so a path that changes before
 * the request only shifts the text price by its own length.
 * @param connection - validated connection facts of the pricing resolution.
 * @param model - exact model id named by the request header.
 * @param resolveAccess - current execution-world access resolution shared with request serialization.
 * @returns synchronous per-occurrence pricing for the route.
 */
declare function deepSeekImageRequestPricing(connection: DeepSeekConnectionOptions, model: string, resolveAccess?: ImageAttachmentAccessResolver): LlmImageRequestPricing;
//#endregion
//#region src/image-tokens.d.ts
/**
 * Dimensions the harness sends so the provider keeps the whole image: the
 * source itself when its patch-padded grid fits the token cap, otherwise the
 * source aspect ratio at the solved grid's long edge. The provider pads the
 * short edge to whole patches on its side. Rounding the aspect-preserving
 * short edge can change the token count from the source's solved grid;
 * request pricing uses the sent dimensions. Small images are never enlarged.
 * @param width - positive integer source width in pixels.
 * @param height - positive integer source height in pixels.
 * @returns the request dimensions to encode.
 */
declare function deepSeekRequestImageDimensions(width: number, height: number): ProjectedDimensions;
/**
 * Vision tokens DeepSeek charges for one request image of the given
 * dimensions.
 * @param width - positive integer request-image width in pixels.
 * @param height - positive integer request-image height in pixels.
 * @returns the provider vision-token price, at most 1024.
 */
declare function deepSeekImageTokens(width: number, height: number): number;
//#endregion
//#region src/files-api.d.ts
/** Minimum provider-supported file lifetime. */
declare const MIN_FILE_EXPIRY_SECONDS = 3600;
/** Maximum provider-supported file lifetime. */
declare const MAX_FILE_EXPIRY_SECONDS = 2592000;
/** Maximum Files API upload size. */
declare const MAX_FILE_UPLOAD_BYTES: number;
/** Current per-key file-count quota. */
declare const MAX_STORED_FILE_COUNT = 10000;
/** Current per-key storage quota. */
declare const MAX_STORED_FILE_BYTES: number;
/** Validated provider file metadata. */
interface DeepSeekFileObject {
  id: DeepSeekFileId;
  bytes: number;
  createdAt: number;
  filename: string;
  /** Upload-time reuse deadline; list and retrieve responses omit this field. */
  expiresAt?: number;
}
/** One page returned by `GET /files`. */
interface DeepSeekFilePage {
  data: DeepSeekFileObject[];
  firstId?: DeepSeekFileId;
  lastId?: DeepSeekFileId;
  hasMore: boolean;
}
interface FilesApiOptions {
  baseURL: string;
  /** Provider-resolved authentication headers for this endpoint. */
  headers: Readonly<Record<string, string>>;
  fetch?: typeof fetch;
}
/** Direct Files client retaining the configured URL root and refusing redirects before credentials can leave its origin. */
declare class DeepSeekFilesClient {
  private readonly baseURL;
  private readonly authHeaders;
  private readonly fetchImpl;
  /**
   * @param options - endpoint, authentication headers, and optional test transport.
   */
  constructor(options: FilesApiOptions);
  private request;
  /**
   * Upload one image with an explicit expiry.
   * @param input - deterministic request-version bytes, media type, filename, lifetime, and cancellation.
   * @returns the validated file and reuse deadline. Messages omits expiry metadata;
   *   its deadline uses upload creation plus the requested lifetime.
   */
  upload(input: {
    data: Uint8Array;
    mediaType: ImageMediaType;
    filename: string;
    expiresAfterSeconds: number;
    signal?: AbortSignal;
  }): Promise<DeepSeekFileObject & {
    expiresAt: number;
  }>;
  /**
   * List one provider-ordered page of files.
   * @param options - pagination and cancellation.
   * @returns the validated page with null cursors omitted.
   */
  list(options?: {
    after?: DeepSeekFileId;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<DeepSeekFilePage>;
  /**
   * Retrieve one file object.
   * @param fileId - provider file identifier.
   * @param signal - request cancellation.
   * @returns the validated file object.
   */
  retrieve(fileId: DeepSeekFileId, signal?: AbortSignal): Promise<DeepSeekFileObject>;
  /**
   * Delete one provider file.
   * @param fileId - provider file identifier.
   * @param signal - request cancellation.
   */
  delete(fileId: DeepSeekFileId, signal?: AbortSignal): Promise<void>;
}
//#endregion
//#region src/model-info.d.ts
/** Advertise one catalog entry.
 * @param provider - registered provider id.
 * @param model - advisory catalog entry.
 * @param badge - selector badge a model listing declares for the entry.
 * @returns selector metadata.
 */
declare function catalogModelInfo(provider: string, model: DeepSeekCatalogModel, badge?: LlmModelBadge): LlmModelInfo;
//#endregion
//#region src/listing-config.d.ts
/** Default deadline of one model-listing request and of a first-use wait. */
declare const DEFAULT_MODELS_TIMEOUT_MS = 5000;
/** Default interval between automatic listing refreshes after first use. */
declare const DEFAULT_MODELS_MAX_AGE_MS = 600000;
/** Listing fields of a route Config. */
interface ModelListingConfig {
  /** Deadline of one listing request, which also bounds a first-use wait (default five seconds). */
  modelsTimeoutMs: Volatile<number>;
  /**
   * Listing refresh interval after first use; failures retry at the same interval (default ten minutes).
   * Zero refreshes on each access and disables automatic refresh.
   */
  modelsMaxAgeMs: Volatile<number>;
}
/** Schemas of the {@link ModelListingConfig} fields. */
declare const modelListingConfigFields: {
  modelsTimeoutMs: z<number, number, "volatile-defined">;
  modelsMaxAgeMs: z<number, number, "volatile-defined">;
};
/** Plain listing options accepted by {@link resolveListingTiming}. */
interface ModelListingOptions {
  modelsTimeoutMs?: number;
  modelsMaxAgeMs?: number;
}
/** Listing cache timing of one configuration generation. */
interface ListingTiming {
  /** Deadline of one listing request. */
  readonly timeoutMs: number;
  /** Listing age after which the next access refreshes it. */
  readonly maxAgeMs: number;
}
/** Listing endpoint and cache timing of one configuration generation. */
interface ListingSettings extends ListingTiming {
  /** Listing endpoint; it always shares the Messages origin. */
  readonly url: string;
}
/**
 * Validate listing timing. Settings updates can reach it without schema validation, so every bound is judged here.
 * @param options - plain listing options; absent values take the defaults.
 * @param owner - plugin name that prefixes each failure message.
 * @returns the validated timing.
 * @throws Error when a value is outside its schema bounds.
 */
declare function resolveListingTiming(options: ModelListingOptions, owner: string): ListingTiming;
//#endregion
//#region src/listing.d.ts
/** Code of a listing deadline's timeout reason; {@link requestModelListing} reports it as `TIMEOUT`. */
declare const LISTING_TIMEOUT = "MODEL_LISTING_TIMEOUT";
/**
 * The listing endpoint of a Messages root.
 * @param baseURL - Messages `baseURL`.
 * @returns `/models` at the origin of `baseURL`, the only origin that receives the route's credential.
 */
declare function modelListingURL(baseURL: string): string;
/** The requirement one listing entry declares under this client's product token. */
type ClientRequirement = {
  readonly kind: 'none';
} | {
  readonly kind: 'min-version';
  readonly version: string;
} | {
  readonly kind: 'invalid';
};
/** Capabilities a usable listing entry declares, in catalog vocabulary. */
interface ListedFacts {
  /** Accepted request modalities this build sends. */
  readonly inputModalities: readonly ModelModality[];
  /** Combined request and response context, when declared. */
  readonly contextWindow?: number;
  /** Output capability, when declared. */
  readonly maxOutputTokens?: number;
  /** Messages system prompt mode, when declared; any value other than `in-history` reads as `leading-only`. */
  readonly systemPromptUpdate?: 'in-history' | 'leading-only';
  /** Messages tool update mode, when declared; any value other than `in-history` or `addition-only` reads as `leading-only`. */
  readonly toolUpdate?: 'in-history' | 'addition-only' | 'leading-only';
}
/** A badge one listing entry declares, or why this build cannot display it. */
type ListedBadge = {
  readonly kind: 'badge';
  readonly badge: LlmModelBadge;
} | {
  readonly kind: 'invalid';
  readonly reason: string;
};
/** Declared capabilities, or why the Messages transport cannot drive the model. */
type ListedCapabilities = {
  readonly usable: true;
  readonly facts: ListedFacts;
} | {
  readonly usable: false;
  readonly reason: string;
};
/** One decoded listing entry; unusable capabilities never hide its id, name, or requirement. */
interface ListingEntry {
  /** Wire model id. */
  readonly id: string;
  /** Display name, when the entry declares a non-empty one. */
  readonly name?: string;
  /** Requirement declared under `client_requirements[APP_IDENTITY.product]`. */
  readonly requirement: ClientRequirement;
  /** Declared capabilities. */
  readonly capabilities: ListedCapabilities;
  /**
   * Selector badge declared under `client_metadata[APP_IDENTITY.product].badge`; absent when the
   * entry declares none, and never a reason to hide the entry.
   */
  readonly badge?: ListedBadge;
}
/** A decoded listing with at least one entry. */
interface ModelListing {
  /** Entries in listing order. */
  readonly entries: readonly ListingEntry[];
  /** Rows without a usable id, and repeated ids. */
  readonly skipped: number;
}
/**
 * Decode one `/models` body entry by entry.
 * @param body - parsed JSON response.
 * @returns the entries with a usable id, in listing order.
 * @throws LlmError `INVALID_RESPONSE` when the body has no `data` array or no usable entry.
 */
declare function parseModelListing(body: unknown): ModelListing;
/**
 * Request and decode one model listing. Redirects fail, so credentials stay on the requested origin.
 * @param url - listing endpoint.
 * @param headers - authentication headers for this endpoint.
 * @param signal - cancellation and deadline of the whole exchange.
 * @returns the decoded listing.
 * @throws LlmError `TIMEOUT` when a {@link LISTING_TIMEOUT} deadline elapses before a complete body, `ABORTED` for
 *   another abort, `TRANSPORT` for a network failure, `HTTP_<status>` for a non-2xx answer,
 *   and `INVALID_RESPONSE` for a body that is not a JSON listing.
 */
declare function requestModelListing(url: string, headers: Readonly<Record<string, string>>, signal: AbortSignal): Promise<ModelListing>;
//#endregion
//#region src/listing-cache.d.ts
/** Host-owned inputs of one cache instance. */
interface ListingCacheDependencies {
  /** Latest route configuration for automatic refresh; `undefined` stops following the listing. */
  readonly settings: () => ListingSettings | undefined;
  /** The credential the route sends to `url`, or `undefined` when it has none. */
  readonly credential: (url: string) => Promise<string | undefined>;
  /** Perform one listing request authenticated with `credential`; `signal` carries the {@link LISTING_TIMEOUT} request deadline. */
  readonly load: (url: string, credential: string, signal: AbortSignal) => Promise<ModelListing>;
  /** Wall clock used for listing age. */
  readonly now: () => number;
  /** Report a loaded listing. */
  readonly info: (message: string) => void;
  /** Report the first failure of a failing streak. */
  readonly warn: (message: string) => void;
  /** Publish a changed view; readers can immediately read `current()`. */
  readonly changed: () => void;
}
/** What request resolution reads. */
interface ListingView {
  /** Whether a credential is available for the listing endpoint. */
  readonly authenticated: boolean;
  /** Last successful listing for this scope; `undefined` until one succeeds. */
  readonly listing: ModelListing | undefined;
}
/** One route's listing cache; each endpoint and credential pair has its own scope. */
declare class ModelListingCache {
  private readonly dependencies;
  private scope;
  private listing;
  /** Settle time of the latest load in this scope; `undefined` before the first one settles. */
  private settledAt;
  private inflight;
  private request;
  private generation;
  private failing;
  private closed;
  private timer;
  private readonly pending;
  /** @param dependencies - credential, transport, clock, and diagnostic callbacks. */
  constructor(dependencies: ListingCacheDependencies);
  /**
   * The last published view, without I/O.
   * @returns the credential state and listing of the current scope.
   */
  current(): ListingView;
  /**
   * Resolve the view for the current credential. The first access of a scope
   * waits for its load, which the request deadline bounds; later accesses
   * return at once and refresh a stale listing in the background. After a load settles,
   * automatic refresh uses the latest route settings; failures retain the last successful listing, including badges.
   * @param settings - endpoint and timing of the caller's configuration generation.
   * @param signal - abandons this wait only; the shared load continues.
   * @returns the view after any first load of the scope settles.
   */
  view(settings: ListingSettings, signal?: AbortSignal): Promise<ListingView>;
  /** Discard the listing and abort any in-flight load; the next access loads again and waits like a first access. */
  invalidate(): void;
  /**
   * Stop automatic refresh and abort loads; later results and accesses change nothing.
   * @returns completion of all admitted loads and automatic credential lookups.
   */
  dispose(): Promise<void>;
  private rescope;
  private start;
  private notify;
  private schedule;
  private refresh;
}
//#endregion
//#region src/host.d.ts
/**
 * Own a route's listing refreshes, stderr diagnostics, and catalog-change notifications.
 * @param ctx - provider plugin lifetime.
 * @param owner - plugin name used in diagnostics.
 * @param provider - route whose catalog changes.
 * @param dependencies - current configuration, credentials, and listing transport.
 * @returns the cache, disposed with the provider after its active work settles.
 */
declare function createModelListingCache(ctx: Context, owner: string, provider: string, dependencies: Pick<ListingCacheDependencies, 'settings' | 'credential' | 'load'>): ModelListingCache;
/**
 * Register one provider with request-local transport services and live retry policy.
 * @param ctx - provider plugin lifetime with the LLM registry injected.
 * @param provider - exact route owned by this plugin.
 * @param dependencies - provider-owned discovery, credential, and configuration callbacks.
 */
declare function registerDeepSeekProvider<C extends DeepSeekConnectionOptions>(ctx: Context, provider: string, dependencies: Pick<DeepSeekAdapterOptions<C>, 'options' | 'resolveAuth' | 'providerName' | 'discoverModels' | 'connect' | 'admit'>): void;
//#endregion
//#region src/listed-catalog.d.ts
/** Field overrides for one model; unset fields and empty lists inherit the underlying entry. */
type ModelOverride = Omit<DeepSeekCatalogModel, 'id'>;
/** Why this build refuses one listed model before network I/O. */
type CatalogRefusal = {
  readonly kind: 'upgrade-required';
  readonly requiredVersion: string;
} | {
  readonly kind: 'unsupported';
};
/** Inputs of one catalog resolution. */
interface ListedCatalogInput {
  /** Entries of the last successful listing, or `undefined` before one succeeds. */
  readonly listing: readonly ListingEntry[] | undefined;
  /** Validated models this build supports, carrying its client-side knowledge. */
  readonly supported: readonly DeepSeekCatalogModel[];
  /** Overrides by model id, holding only the fields each one declares. */
  readonly overrides: Readonly<Record<string, ModelOverride>>;
  /** Route output cap that a listed output capability bounds. */
  readonly routeMaxTokens: number;
  /** This build's semantic version. */
  readonly clientVersion: string;
}
/** One resolved listed catalog. */
interface ListedCatalog {
  /** Selectable models in listing order, or this build's models when no listing succeeded. */
  readonly offered: readonly DeepSeekCatalogModel[];
  /** Entries request resolution consults: offered models, then supported models the listing does not offer. */
  readonly resolution: readonly DeepSeekCatalogModel[];
  /** Listed models refused before network I/O, by id. */
  readonly refusals: ReadonlyMap<string, CatalogRefusal>;
  /** Listed badges of offered models, by id. */
  readonly badges: ReadonlyMap<string, LlmModelBadge>;
  /** Listing entries hidden because their declarations are unreadable or unusable, and offered models whose badge is dropped. */
  readonly problems: readonly string[];
  /** Configuration diagnostics for `modelOverrides`. */
  readonly overrideErrors: readonly string[];
}
/**
 * Resolve a route's catalog from its listing. A declared minimum client version decides a
 * listed model's availability; without one, only models this build supports
 * are offered and the other listed models stay hidden.
 * @param input - listing, supported models, overrides, route cap, and this build's version.
 * @returns offered models, request-resolution entries, refusals, and diagnostics.
 */
declare function resolveListedCatalog(input: ListedCatalogInput): ListedCatalog;
/**
 * Refuse a listed model this build cannot serve, before any network I/O.
 * @param model - requested wire model id.
 * @param refusal - the catalog's refusal for `model`, or `undefined` when it is admitted.
 * @throws LlmError `CLIENT_UPGRADE_REQUIRED` naming the required and current versions, or `MODEL_UNSUPPORTED`.
 */
declare function refuseListedModel(model: string, refusal: CatalogRefusal | undefined): void;
//#endregion
export { type CatalogRefusal, type ClientRequirement, Config, DEFAULT_CONTEXT_WINDOW, DEFAULT_FILES_API_TIMEOUT_MS, DEFAULT_FILE_EXPIRY_SECONDS, DEFAULT_FILE_QUOTA_CLEANUP_BATCH, DEFAULT_FILE_REFRESH_MARGIN_SECONDS, DEFAULT_IMAGE_OFFLOAD_BYTE_QUANTUM, DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM, DEFAULT_INLINE_IMAGE_OFFLOAD_BYTE_QUANTUM, DEFAULT_LOW_DETAIL_IMAGE_PIXEL_BUDGET, DEFAULT_MAX_IMAGES_PER_REQUEST, DEFAULT_MAX_INLINE_REQUEST_IMAGE_BYTES, DEFAULT_MAX_REQUEST_FILES_BYTES, DEFAULT_MAX_TOKENS, DEFAULT_MODELS_MAX_AGE_MS, DEFAULT_MODELS_TIMEOUT_MS, DEFAULT_REQUEST_IMAGE_MAX_BYTES, DEFAULT_STREAM_IDLE_TIMEOUT_MS, DeepSeekAdapter, type DeepSeekAdapterOptions, type DeepSeekCatalogModel, type DeepSeekConnectionOptions, type DeepSeekFileConnection, DeepSeekFileId, type DeepSeekFileId as DeepSeekFileIdType, type DeepSeekFileObject, type DeepSeekFilePage, type DeepSeekFilePolicy, type DeepSeekFileReference, DeepSeekFileStore, DeepSeekFilesClient, type DeepSeekRequestAuth, DeepSeekUploadIndex, type DeepSeekUploadRecord, LISTING_TIMEOUT, type ListedBadge, type ListedCapabilities, type ListedCatalog, type ListedCatalogInput, type ListedFacts, type ListingCacheDependencies, type ListingEntry, type ListingSettings, type ListingTiming, type ListingView, MAX_FILE_EXPIRY_SECONDS, MAX_FILE_UPLOAD_BYTES, MAX_IMAGE_BYTES, MAX_STORED_FILE_BYTES, MAX_STORED_FILE_COUNT, MIN_FILE_EXPIRY_SECONDS, type ModelListing, ModelListingCache, type ModelListingConfig, type ModelListingOptions, type ModelOverride, type Options, PUBLIC_BASE_URL, REQUEST_IMAGE_MAX_DIMENSION, type RequestDefaults, type ResolvedDeepSeekOptions, catalogModelFields, catalogModelInfo, createModelListingCache, deepSeekConfigFields, deepSeekFileScope, deepSeekImageRequestPricing, deepSeekImageTokens, deepSeekRequestImageDimensions, isBuiltInCatalog, modelListingConfigFields, modelListingURL, parseModelListing, plainOptions, refuseListedModel, registerDeepSeekProvider, requestModelListing, resolveAdapterOptions, resolveListedCatalog, resolveListingTiming, resolveRequestImageMaxBytes, resolveRequestImageTarget };
//# sourceMappingURL=index.d.mts.map