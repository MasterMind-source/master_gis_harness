import { request } from 'node:https'
import { bboxCrs, digest, remoteProcess, fail, isRecipeError } from './contract.ts'
import type { Config } from './index.ts'

const originPattern = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u
const prefix = 'http://www.opengis.net/spec/ogcapi-processes-1/1.0/conf/'
const processPath = '/processes/' + remoteProcess
const jsonMax = 262_144
export const maxTiffBytes = 2_097_152

/** @param origin - configured endpoint. @returns Port of the exact loopback HTTPS origin. */
export function validatedPort(origin: string) {
  const port = Number(originPattern.exec(origin)?.[1])
  if (!Number.isSafeInteger(port) || port > 65535) fail('ENDPOINT_NOT_APPROVED')
  return port
}

function transfer(port: number, ca: Buffer, path: string, signal: AbortSignal, body?: string) {
  const processing = body !== undefined
  const limit = processing ? maxTiffBytes : jsonMax
  const mediaType = processing ? 'image/tiff' : 'application/json'
  const expectedMedia = path === '/openapi?f=json' ? 'application/vnd.oai.openapi+json' : mediaType
  return new Promise<Buffer>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, path, method: processing ? 'POST' : 'GET',
      ca, rejectUnauthorized: true, minVersion: 'TLSv1.2', agent: false,
      maxHeaderSize: 16_384, signal,
      headers: {
        accept: mediaType, 'accept-encoding': 'identity',
        ...(processing ? { prefer: 'respond-sync', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
      },
    }, (response) => {
      response.on('error', reject)
      response.on('aborted', () => { reject(new Error('incomplete response')) })
      const stop = (error: unknown) => { reject(error instanceof Error ? error : new Error('Invalid service response', { cause: error })); response.destroy() }
      try {
        const asyncReply = /\brespond-async\b/iu.test(String(response.headers['preference-applied'] ?? ''))
        if (response.statusCode !== 200 || response.headers.location !== undefined ||
          response.headers['content-location'] !== undefined || asyncReply ||
          response.headers['x-powered-by'] !== 'pygeoapi 0.24.0' ||
          response.headers['content-type']?.split(';')[0]?.trim() !== expectedMedia ||
          (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
          if (processing && (response.statusCode === 201 || response.statusCode === 202 ||
            asyncReply)) fail('SUBMISSION_UNKNOWN')
          fail(processing ? 'RESPONSE_UNSUPPORTED' : 'BACKEND_UNAVAILABLE')
        }
        const declared = response.headers['content-length']
        if (declared !== undefined && (!/^[0-9]+$/u.test(declared) || Number(declared) > limit)) fail('OUTPUT_LIMIT')
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > limit) {
            try { fail('OUTPUT_LIMIT') } catch (error) { stop(error) }
            return
          }
          chunks.push(chunk)
        })
        response.on('end', () => {
          if (size === 0 || (declared !== undefined && Number(declared) !== size)) {
            try { fail(processing ? 'RESPONSE_UNSUPPORTED' : 'BACKEND_UNAVAILABLE') } catch (error) { stop(error) }
          } else resolve(Buffer.concat(chunks, size))
        })
      } catch (error) { stop(error) }
    })
    req.on('error', reject)
    req.end(body)
  })
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param config - pinned HTTPS URL and response digests. @param ca - verified certificate.
 * @param signal - bounded identity request lifetime. */
export async function verifyEndpoint(config: Config, ca: Buffer, signal: AbortSignal) {
  const port = validatedPort(config.origin)
  const routes = [
    ['/conformance?f=json', config.conformanceSha256],
    ['/openapi?f=json', config.openapiSha256],
    [processPath + '?f=json', config.descriptionSha256],
  ] as const
  const [classes, api, process] = await Promise.all(routes.map(async ([path, expected]) => {
    const bytes = await transfer(port, ca, path, signal)
    if (digest(bytes) !== expected) fail('SCHEMA_DRIFT')
    let value: unknown
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
    catch (_error) { fail('SCHEMA_DRIFT') }
    if (!record(value)) fail('SCHEMA_DRIFT')
    return value
  }))
  if (!classes || !api || !process || !Array.isArray(classes.conformsTo) ||
    !['core','json','ogc-process-description','oas30'].every(key => (classes.conformsTo as unknown[]).includes(prefix + key)) ||
    typeof api.openapi !== 'string' || !api.openapi.startsWith('3.0.') || !record(api.paths) ||
    !Object.hasOwn(api.paths, processPath + '/execution') ||
    process.id !== remoteProcess || process.version !== '1.0.0' ||
    JSON.stringify(process.jobControlOptions) !== '["sync-execute"]' ||
    JSON.stringify(process.outputTransmission) !== '["value"]' ||
    !record(process.inputs) || Object.keys(process.inputs).sort().join(',') !== 'asset,bbox,bboxCrs' ||
    !record(process.outputs) || Object.keys(process.outputs).join(',') !== 'raster') fail('SCHEMA_DRIFT')
}

/** @param config - approved HTTPS endpoint. @param ca - verified certificate.
 * @param bbox - authorized CRS84 rectangle. @param signal - execution lifetime. @returns Received GeoTIFF bytes. */
export async function submitSubset(config: Config, ca: Buffer, bbox: number[], signal: AbortSignal) {
  const body = JSON.stringify({
    inputs: { asset: config.assetRef, bbox, bboxCrs },
    outputs: { raster: { transmissionMode: 'value', format: { mediaType: 'image/tiff' } } },
    response: 'raw',
  })
  try {
    return await transfer(validatedPort(config.origin), ca, processPath + '/execution', signal, body)
  } catch (error) {
    if (isRecipeError(error)) throw error
    fail('SUBMISSION_UNKNOWN')
  }
}
