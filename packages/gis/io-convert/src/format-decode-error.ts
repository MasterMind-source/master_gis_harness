/** Stable refusal codes for format validation, codec trust and dispatch. */
import type { z } from 'zod'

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
  EXTENSION_NOT_ACTIVE: 'Enable the requested codec snapshot before executing it.',
  EXTENSION_REVOKED: 'Select an approved replacement for the revoked codec snapshot.',
  EXTENSION_REVOCATION_INVALID: 'Check the pinned revocation authority, log, checkpoint and floor.',
  EXTENSION_WRONG_KIND: 'Select a codec extension.',
  EXTENSION_SIGNATURE_INVALID: 'Restore the signed snapshot matching the pinned public key.',
  EXTENSION_MANIFEST_MISMATCH: 'Check the approved codec ID, capability tag and manifest digest.',
  EXTENSION_SNAPSHOT_INVALID: 'Restore the complete approved snapshot and check its files.',
  INVALID_CODEC_PARAMS: 'Supply the required fields and their types in codec params. Check the signed schema for further constraints.',
  INVALID_CODEC_OUTPUT: 'Use output_path only for a codec that returns exactly one artifact.',
  INVALID_SCIENTIFIC_DATASET: 'Check the dataset structure, coordinates and declared data types.',
  UNSUPPORTED_SCIENTIFIC_LAYOUT: 'Use fixed-width numeric arrays and a supported local scientific layout.',
  SCIENTIFIC_LIMIT_EXCEEDED: 'Use a dataset and selection within the scientific decoding limits.',
  SCIENTIFIC_OCI_REQUIRED: 'Use the pinned local gis-oci-sci:v9 image in OCI mode.',
  INVALID_QA: 'Select an aligned integer QA variable and a rule within its word width.',
} as const

/** Machine-readable refusal from the decode tool before execution or publication. */
export type FormatDecodeErrorCode = keyof typeof messages

/** Sandbox refusals retain the codes from the sandbox runner. */
export class FormatDecodeError extends Error {
  /**
   * @param code - Stable machine-readable refusal.
   * @param cause - Internal diagnostic.
   * @param fields - Request fields that need correction.
   * @param details - Bounded dataset candidates or refusal detail safe for the caller.
   */
  constructor(readonly code: FormatDecodeErrorCode, cause?: unknown, readonly fields: readonly string[] = [],
    readonly details?: z.core.util.JSONType) {
    super(code + ' — ' + messages[code] + (fields.length ? ' Fields: ' + fields.join(', ') + '.' : '')
      + (details === undefined ? '' : ' ' + JSON.stringify(details)), { cause })
    this.name = 'FormatDecodeError'
  }
}
