/** Translate structured failures from preview readers and the Gateway. */
import type { SelectionFailure } from './types.ts'

/**
 * Map unknown failure codes to UNAVAILABLE without exposing error details.
 * @param code - A machine-readable failure code from the owning operation.
 * @returns A fixed category safe to transport and localize.
 */
export function selectionFailure(code: unknown): SelectionFailure {
  switch (code) {
    case 'EXPIRED':
    case 'SELECTION_EXPIRED':
      return 'EXPIRED'
    case 'STALE':
    case 'NONCE_MISMATCH':
    case 'REVISION_MISMATCH':
    case 'INPUT_CHANGED':
    case 'CHANGED':
      return 'STALE'
    case 'SESSION_DENIED':
    case 'PATH_DENIED':
    case 'OUTSIDE_WORKSPACE':
    case 'SYMLINK':
    case 'PERMISSION':
    case 'EACCES':
    case 'EPERM':
    case 'gateway/lookup-not-found':
    case 'gateway/context-not-found':
    case 'gateway/interactions-forbidden':
      return 'SESSION_DENIED'
    case 'INVALID_GEOMETRY':
    case 'INVALID_INPUT':
    case 'VIEW_REQUEST':
    case 'gateway/input-invalid':
    case 'gateway/bad-request':
      return 'INVALID_GEOMETRY'
    default:
      return 'UNAVAILABLE'
  }
}
