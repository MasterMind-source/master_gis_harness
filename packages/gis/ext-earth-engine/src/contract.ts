/** Offline request and observation contracts for Earth Engine image exports. */
import { createHash } from 'node:crypto'
import { z } from 'zod'

/** Native package identity. */
export const name = 'gis-ext-earth-engine'

const code = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u)
const token = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u)
const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const band = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)
const longitude = z.number().min(-180).max(180)
const latitude = z.number().min(-90).max(90)
const bounds = z.tuple([longitude, latitude, longitude, latitude])
  .refine(([west, south, east, north]) => west < east && south < north)
const outputPath = z.string().regex(/^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u)
const project = z.string().regex(/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[1-9][0-9]{5,19})$/u)
const bucket = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u)
const prefix = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}){0,4}$/u)
const assetName = z.string().regex(/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+){1,8}$/u)
  .max(240).refine(path => !path.split('/').some(segment => segment === '.' || segment === '..'))
const stamp = z.iso.datetime({ precision: 3 })
export const requestId = z.string().regex(/^[A-Za-z0-9-]{1,60}$/u)
const maximumPixels = 4_000_000
const maximumWorkingBytes = 512 * 1024 * 1024

function distinct(values: readonly string[]) {
  return new Set(values).size === values.length
}

const gridSpec = z.strictObject({
  ref: code, crs: z.literal('EPSG:4326'),
  width: z.int().min(1).max(maximumPixels), height: z.int().min(1).max(maximumPixels),
  scaleX: z.number().gt(0).max(360), scaleY: z.number().lt(0).min(-180),
  translateX: longitude, translateY: latitude,
})
const artifactBand = z.strictObject({
  dataType: z.enum(['Byte', 'Int8', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64']),
  scale: z.number().refine(value => value !== 0), offset: z.number(),
  validity: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('nodata'), value: z.number() }),
    z.strictObject({ mode: z.literal('internal-mask') }),
  ]),
})
const sampleBytes = { Byte: 1, Int8: 1, UInt16: 2, Int16: 2, UInt32: 4, Int32: 4, Float32: 4, Float64: 8 }

const asset = z.strictObject({
  ref: code, remoteName: assetName, datasetVersion: token, metadataSha256: hash,
  allowedAoi: bounds, gridRefs: z.array(code).min(1).max(32).refine(distinct),
  bands: z.array(z.strictObject({
    name: band, sampleBytes: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8)]),
    unit: z.string().min(1).max(32), artifact: artifactBand.optional(),
  }).refine(value => !value.artifact || sampleBytes[value.artifact.dataType] === value.sampleBytes)).min(1).max(32),
}).refine(value => distinct(value.bands.map(item => item.name)))

/** The closed image export request. Identifiers are resolved against the deployment catalog. */
export const imageExportRequest = z.strictObject({
  provider_ref: code, template_id: z.literal('image_export_v1'), catalog_revision: token,
  asset_ref: code, bands: z.array(band).min(1).max(8).refine(distinct),
  aoi: z.strictObject({ crs: z.literal('OGC:CRS84'), bbox: bounds }),
  grid_ref: code, destination_ref: code, output_dir: outputPath, approval_ref: token,
})

const catalogSpec = z.strictObject({
  providerRef: code, projectRef: code, projectId: project,
  apiOrigin: z.literal('https://earthengine.googleapis.com'), storageOrigin: z.literal('https://storage.googleapis.com'),
  catalogRevision: token, credentialPolicyRevision: token, costPolicyRevision: token,
  maxPixels: z.int().min(1).max(maximumPixels), maxWorkingBytes: z.int().min(1).max(maximumWorkingBytes),
  assets: z.array(asset).min(1).max(32), grids: z.array(gridSpec).min(1).max(32),
  destinations: z.array(z.strictObject({ ref: code, bucket, prefix, region: code })).min(1).max(16),
}).refine(value => distinct(value.assets.map(item => item.ref)) && distinct(value.grids.map(item => item.ref))
  && distinct(value.destinations.map(item => item.ref)))

type Catalog = z.infer<typeof catalogSpec>
type ApprovedAsset = z.infer<typeof asset>
type ImageExportPlan = Pick<Catalog, 'apiOrigin' | 'storageOrigin' | 'projectId' | 'projectRef' |
  'credentialPolicyRevision' | 'costPolicyRevision'> & {
    request: z.infer<typeof imageExportRequest>
    asset: ApprovedAsset
    bands: ApprovedAsset['bands']
    grid: z.infer<typeof gridSpec>
    destination: Catalog['destinations'][number]
    budget: {
      pixels: number
      workingBytes: number
      maxPixels: number
      maxWorkingBytes: number
    }
    parameterSha256: string
  }

export const intentSpec = z.strictObject({ principal: token, sessionId: token, now: stamp, requestId })
const approvalSpec = z.strictObject({
  ref: token, principal: token, sessionId: token, expiresAt: stamp, parameterSha256: hash,
  costPolicyRevision: token, credentialPolicyRevision: token,
})

/** Closed failure codes safe to report without deployment identifiers. */
export type ExportContractErrorCode =
  | 'INVALID_SCHEMA' | 'PROVIDER_NOT_APPROVED' | 'ASSET_NOT_APPROVED' | 'GRID_UNSUPPORTED'
  | 'DESTINATION_NOT_APPROVED' | 'BUDGET_NOT_ENFORCEABLE' | 'APPROVAL_REQUIRED'
  | 'AUTHORIZATION_DENIED' | 'PROJECT_NOT_READY'

/** An error that carries the contract code and omits the raw request. */
export class ExportContractError extends Error {
  constructor(readonly code: ExportContractErrorCode) {
    super(code)
    this.name = 'ExportContractError'
  }
}

function fail(code: ExportContractErrorCode): never {
  throw new ExportContractError(code)
}

/**
 * Resolve an offline intent from a trusted catalog.
 * @param input - original image export request.
 * @param catalogInput - host-approved catalog snapshot.
 * @returns an authorized-scope plan for host use before matching the grant.
 */
export function planImageExport(input: unknown, catalogInput: unknown): ImageExportPlan {
  const requestResult = imageExportRequest.safeParse(input)
  const catalogResult = catalogSpec.safeParse(catalogInput)
  if (!requestResult.success) return fail('INVALID_SCHEMA')
  if (!catalogResult.success) return fail('PROJECT_NOT_READY')
  const request = requestResult.data
  const catalog = catalogResult.data
  if (request.provider_ref !== catalog.providerRef || request.catalog_revision !== catalog.catalogRevision) {
    return fail('PROVIDER_NOT_APPROVED')
  }
  const image = catalog.assets.find(item => item.ref === request.asset_ref)
  if (!image) return fail('ASSET_NOT_APPROVED')
  const [west, south, east, north] = request.aoi.bbox
  const [allowedWest, allowedSouth, allowedEast, allowedNorth] = image.allowedAoi
  if (west < allowedWest || south < allowedSouth || east > allowedEast || north > allowedNorth) return fail('ASSET_NOT_APPROVED')
  const bands = request.bands.map(value => image.bands.find(item => item.name === value) ?? fail('ASSET_NOT_APPROVED'))
  const grid = catalog.grids.find(item => item.ref === request.grid_ref)
  // This slice uses a raster that covers exactly the approved requested area.
  if (!grid || !image.gridRefs.includes(grid.ref) || west !== grid.translateX || north !== grid.translateY ||
    east !== grid.translateX + grid.width * grid.scaleX || south !== grid.translateY + grid.height * grid.scaleY) {
    return fail('GRID_UNSUPPORTED')
  }
  const destination = catalog.destinations.find(item => item.ref === request.destination_ref)
  if (!destination) return fail('DESTINATION_NOT_APPROVED')
  const pixels = grid.width * grid.height
  const workingBytes = pixels * bands.reduce((bytes, item) => bytes + item.sampleBytes + 1, 0)
  if (pixels > catalog.maxPixels || workingBytes > catalog.maxWorkingBytes) return fail('BUDGET_NOT_ENFORCEABLE')
  const plan = {
    request, projectId: catalog.projectId, projectRef: catalog.projectRef, apiOrigin: catalog.apiOrigin,
    storageOrigin: catalog.storageOrigin, credentialPolicyRevision: catalog.credentialPolicyRevision,
    costPolicyRevision: catalog.costPolicyRevision, asset: image, bands, grid, destination,
    budget: { pixels, workingBytes, maxPixels: catalog.maxPixels, maxWorkingBytes: catalog.maxWorkingBytes },
  }
  const parameterSha256 = createHash('sha256').update(JSON.stringify(plan)).digest('hex')
  return { ...plan, parameterSha256 }
}

/**
 * Compare an already verified, trusted host grant to an offline transport plan.
 * Grant issuance, authentication and one-time consumption belong to the host.
 * @param input - original image export request.
 * @param catalog - host-approved catalog snapshot.
 * @param hostIntent - caller, Session and request identity supplied by the host.
 * @param verifiedGrant - approval already verified by the host.
 * @returns the validated transport plan for the approved request.
 */
export function prepareImageExport(
  input: unknown, catalog: unknown, hostIntent: unknown, verifiedGrant: unknown,
): ReturnType<typeof authorizeImageExport> {
  return authorizeImageExport(planImageExport(input, catalog), hostIntent, verifiedGrant)
}

export function authorizeImageExport(plan: ReturnType<typeof planImageExport>, hostIntent: unknown, verifiedGrant: unknown) {
  const intent = intentSpec.safeParse(hostIntent)
  const approval = approvalSpec.safeParse(verifiedGrant)
  if (!intent.success || !approval.success) return fail('APPROVAL_REQUIRED')
  const now = Date.parse(intent.data.now)
  const expiresAt = Date.parse(approval.data.expiresAt)
  if (!Number.isFinite(now) || !Number.isFinite(expiresAt) || expiresAt <= now ||
    approval.data.ref !== plan.request.approval_ref || approval.data.principal !== intent.data.principal ||
    approval.data.sessionId !== intent.data.sessionId || approval.data.parameterSha256 !== plan.parameterSha256 ||
    approval.data.credentialPolicyRevision !== plan.credentialPolicyRevision ||
    approval.data.costPolicyRevision !== plan.costPolicyRevision) return fail('AUTHORIZATION_DENIED')
  const grid = plan.grid
  return {
    apiOrigin: plan.apiOrigin, storageOrigin: plan.storageOrigin, projectId: plan.projectId,
    assetName: plan.asset.remoteName, region: plan.request.aoi.bbox, bands: plan.bands.map(item => item.name),
    operationPath: '/v1/projects/' + plan.projectId + '/image:export',
    sdkArguments: {
      requestId: intent.data.requestId, description: 'gis-ee-' + intent.data.requestId,
      maxPixels: String(plan.budget.pixels),
      grid: {
        crsCode: grid.crs, dimensions: { width: grid.width, height: grid.height },
        affineTransform: { scaleX: grid.scaleX, shearX: 0, translateX: grid.translateX,
          shearY: 0, scaleY: grid.scaleY, translateY: grid.translateY },
      },
      fileExportOptions: { fileFormat: 'GEO_TIFF', cloudStorageDestination: {
        bucket: plan.destination.bucket, filenamePrefix: plan.destination.prefix + '/' + intent.data.requestId + '/export',
      } },
    },
    parameterSha256: plan.parameterSha256,
  }
}

const operation = z.object({
  name: z.string().min(1).max(250), done: z.boolean().optional(),
  error: z.object({ code: z.int().min(1).max(16) }).optional(),
  response: z.object({}).optional(),
})

type ObservedOperationState = 'REMOTE_PENDING' | 'REMOTE_CANCELLED' | 'REMOTE_FAILED' | 'REMOTE_SUCCEEDED'
  | 'REMOTE_SUCCEEDED_AFTER_CANCEL' | 'REMOTE_STATE_UNKNOWN' | 'CANCEL_REQUESTED_UNCONFIRMED'

/**
 * Interpret an Operation observation before local collection.
 * @param payload - bounded transport reply.
 * @param expectedName - operation identity from the approved project and durable export.
 * @param cancellationRequested - whether the host has recorded a cancellation request.
 * @returns the matched remote state, or an unknown state when the reply cannot confirm it.
 */
export function observeOperation(
  payload: unknown, expectedName: string, cancellationRequested: boolean,
): ObservedOperationState {
  const parsed = operation.safeParse(payload)
  const unknown = cancellationRequested ? 'CANCEL_REQUESTED_UNCONFIRMED' : 'REMOTE_STATE_UNKNOWN'
  if (!/^projects\/[a-z0-9-]+\/operations\/[A-Za-z0-9_-]{1,128}$/u.test(expectedName) ||
    !parsed.success || parsed.data.name !== expectedName) return unknown
  const { done, response, error } = parsed.data
  if (!done) return response || error || cancellationRequested ? unknown : 'REMOTE_PENDING'
  if (Boolean(response) === Boolean(error)) return unknown
  if (error?.code === 1) return 'REMOTE_CANCELLED'
  if (error) return 'REMOTE_FAILED'
  return cancellationRequested ? 'REMOTE_SUCCEEDED_AFTER_CANCEL' : 'REMOTE_SUCCEEDED'
}

/** Stop native activation until a real execution capability has been implemented and validated. */
export function apply(): never {
  return fail('PROJECT_NOT_READY')
}
