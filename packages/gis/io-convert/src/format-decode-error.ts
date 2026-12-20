/** Stable refusal codes for format validation, codec trust and dispatch. */

const messages = {
  INVALID_FORMAT_REQUEST: 'Check the listed request fields against the decode schema.',
  AMBIGUOUS_FORMAT_REQUEST: 'Supply the listed format or selectors explicitly.',
  AMBIGUOUS_CODEC: 'Select an enabled codec with codec_extension_id or a frozen snapshot_id.',
  UNSUPPORTED_FORMAT: 'Select an available decoder for this format or enable an approved codec.',
  WORKSPACE_REQUIRED: 'Run the decoder from a Session under the configured workspace root.',
  PATH_DENIED: 'Use permitted workspace-relative input and output paths.',
  EXTENSIONS_NOT_CONFIGURED: 'Configure the extension store and pinned public key.',
  INVALID_EXTENSION_CONFIG: 'Configure absolute paths for the store and an independent public key PEM.',
  EXTENSION_KEY_INVALID: 'Check the configured Ed25519 public key PEM.',
  INVALID_EXTENSION_ACTIVE: 'Inspect the extension activation map before retrying.',
  EXTENSION_NOT_ACTIVE: 'Select an enabled codec or supply an approved snapshot ID.',
  EXTENSION_WRONG_KIND: 'Select a codec extension.',
  EXTENSION_SIGNATURE_INVALID: 'Restore the signed snapshot matching the pinned public key.',
  EXTENSION_MANIFEST_MISMATCH: 'Check the approved codec ID, capability tag and manifest digest.',
  EXTENSION_SNAPSHOT_INVALID: 'Restore the complete approved snapshot and check its files.',
  INVALID_CODEC_PARAMS: 'Supply codec parameters that match the signed parameter schema.',
  INVALID_CODEC_OUTPUT: 'Use output_path only for a codec that returns exactly one artifact.',
} as const

/** Machine-readable refusal from the decode tool before execution or publication. */
export type FormatDecodeErrorCode = keyof typeof messages

/** Sandbox refusals retain the codes from the sandbox runner. */
export class FormatDecodeError extends Error {
  /**
   * @param code - Stable machine-readable refusal.
   * @param cause - Internal diagnostic.
   * @param fields - Request fields that need correction.
   */
  constructor(readonly code: FormatDecodeErrorCode, cause?: unknown, readonly fields: readonly string[] = []) {
    super(code + ' — ' + messages[code] + (fields.length ? ' Fields: ' + fields.join(', ') : ''), { cause })
    this.name = 'FormatDecodeError'
  }
}
