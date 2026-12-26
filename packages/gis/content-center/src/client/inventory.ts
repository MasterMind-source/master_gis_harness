/** Resource address and display-safe inventory fields shared by the pane and header. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Right-sidebar page kind. */
export const tabKind = 'gis-content-center'

/**
 * Address the owner inventory for one live Session.
 * @param sessionId - Session whose inventory is displayed.
 * @returns The shared resource address.
 */
export function inventoryAddress(sessionId: SessionId): string {
  return `dsh-resource://gis-content/${encodeURIComponent(sessionId)}`
}

/** Only codes owned by the Doctor, workspace skills, asset registry, extension, connector and grant projections. */
export const diagnosticCodes: ReadonlySet<string> = new Set([
  'DOCTOR_UNAVAILABLE', 'BACKEND_NOT_READY', 'CLOUD_CAPABILITY_UNAVAILABLE',
  'CORE_RUNTIME_UNAVAILABLE', 'SANDBOX_UNAVAILABLE', 'QGIS_VIEWER_UNAVAILABLE', 'QGIS_RUNTIME_UNAVAILABLE',
  'CPU_WORKER_UNAVAILABLE', 'GPU_WORKER_UNAVAILABLE', 'DEV_AUTHORIZATION_REQUIRED', 'PACK_NOT_SELECTED',
  'OCI_ENGINE_MISSING', 'OCI_ENDPOINT_NOT_LOCAL', 'OCI_ENDPOINT_UNAVAILABLE', 'OCI_BINDING',
  'OCI_DAEMON_UNAVAILABLE', 'OCI_IMAGE_UNAVAILABLE', 'OCI_IMAGE_MISMATCH', 'OCI_GDAL_PROJ_FAILED',
  'OCI_PROBE_TIMEOUT', 'OCI_PROBE_CLEANUP_FAILED', 'OCI_NOT_PROBED', 'OCI_PROBE_FAILED',
  'ASSET_NOT_INSTALLED', 'EXTENSION_REVOKED', 'GRANT_INACTIVE',
  'INVALID_SKILL', 'SYMLINK', 'ROOT_UNREADABLE', 'NOT_IN_CATALOG', 'DUPLICATE_NAME',
  'INVOCATION_DISABLED', 'ALLOWLIST', 'CATALOG_INCOMPLETE', 'WORKSPACE_UNAVAILABLE',
  'MCP_CONNECT_FAILED', 'MCP_SYNC_FAILED', 'MCP_CONNECTION_LOST',
  'MCP_DRAIN_TIMEOUT', 'MCP_CLOSE_UNCONFIRMED', 'MCP_CONNECTOR_UNAVAILABLE',
])
