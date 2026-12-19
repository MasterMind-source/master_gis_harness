/** Machine-readable refusals from the GIS connector and desktop protocol. */
import { HarnessError } from '@deepseek-ai/dsh-llm'

/** Denial or settlement status safe to expose to protocol callers. */
export type GisPolicyCode = 'ROUTE_DENIED' | 'INVALID_ARGUMENT' | 'PATH_DENIED' | 'METHOD_DENIED'
  | 'ENDPOINT_DENIED' | 'POSTGIS_READ_ONLY' | 'GEOSERVER_PUBLISH_DENIED'
  | 'WRITE_TOKEN_REJECTED' | 'WRITE_BLOCKED' | 'UNKNOWN_OUTCOME' | 'RECONCILIATION_DENIED'
  | 'REVISION_MISMATCH' | 'DATA_DIGEST_MISMATCH' | 'BUSY' | 'BACKEND_ERROR'

/** Policy refusal carrying a stable code and a public diagnostic. */
export class GisPolicyError extends HarnessError {
  declare readonly code: GisPolicyCode

  /** @param code - Machine-readable status.
   * @param message - Public diagnostic without internal paths.
   * @param options - Underlying failure for host diagnostics.
   */
  constructor(code: GisPolicyCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, code, options)
  }
}
