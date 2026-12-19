/** Structured failures surfaced by registry operations. */
import type { AssetRegistryErrorCode } from './types.ts'

/** A failure with a stable code and an optional affected relative path. */
export class AssetRegistryError extends Error {
  override readonly name = 'AssetRegistryError'

  /**
   * @param code - Stable diagnostic code.
   * @param message - Description of the refusal or failure.
   * @param path - Affected relative path, when available.
   * @param options - Underlying error, when available.
   */
  constructor(
    readonly code: AssetRegistryErrorCode,
    message: string,
    readonly path?: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}
