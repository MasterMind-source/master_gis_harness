/** Structured failures surfaced by registry operations. */
import type { AssetRegistryErrorCode } from './types.ts'

/** A failure with a stable code and an optional affected relative path. */
export class AssetRegistryError extends Error {
  override readonly name = 'AssetRegistryError'
  readonly code: AssetRegistryErrorCode
  readonly path?: string

  /**
   * @param code - Stable diagnostic code.
   * @param message - Description of the refusal or failure.
   * @param path - Affected relative path, when available.
   * @param options - Underlying error, when available.
   */
  constructor(
    code: AssetRegistryErrorCode,
    message: string,
    path?: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.code = code
    if (path !== undefined) this.path = path
  }
}
