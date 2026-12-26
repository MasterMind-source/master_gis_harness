/** Session-bound delegates and the text sent to the normal chat composer. */
import type {} from '@deepseek-ai/dsh-gis-asset-registry/remote'
import type { AssetPackInspection } from '@deepseek-ai/dsh-gis-asset-registry/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-gis-content-center/remote'
import type { AssetRow, ContentId, ExtensionRow } from '../types.ts'

type ContentRemote = Pick<TypertRemoteNamespaceMap['gisContentCenter'], 'setActiveTools' | 'rescanSkills' | 'setConnectorState'>
type AssetRemote = Pick<TypertRemoteNamespaceMap['gisAssetRegistry'], 'inspectPack'>

/** Names of the separately owned Assets page and extension management tool. */
export const assetsTabKind = 'gis-assets'
export const extensionTool = 'gis_extension_manage'

/** Extension management verbs presented to the user. */
export const extensionActions = ['enable', 'disable', 'rollback', 'revoke', 'uninstall'] as const

type ExtensionAction = typeof extensionActions[number]

/** Sanitized failure codes that can be shown alongside local recovery instructions. */
export type ActionFailure = { ok: false; code: string }
type Reply<T> = { ok: true; value: T } | ActionFailure

const unavailable = { ok: false, code: 'OPERATION_UNAVAILABLE' } as const
const digest = /^[a-f0-9]{64}$/u
const extensionId = /^[a-z][a-z0-9_-]{0,95}$/u
const assetId = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const assetVersion = /^[a-z0-9][a-z0-9._+-]{0,47}$/u
const fileType = /^\.[a-z0-9]{1,12}$/u

async function invoke<T>(call: () => Promise<RemoteResult<T>>): Promise<Reply<T>> {
  try {
    const reply = await call()
    if (reply.ok) return reply
    const code: string = reply.error.code
    switch (code) {
      case 'gis-content-center/session-unavailable':
      case 'gis-content-center/invalid-selection':
      case 'gis-content-center/operation-unavailable':
        return { ok: false, code }
      default:
        return unavailable
    }
  } catch (_namespaceUnavailable) {
    // A namespace can unload during a click. The pane refreshes after any mutation attempt.
    return unavailable
  }
}

function assetDetails(value: AssetPackInspection, row: AssetRow): Reply<AssetPackInspection> {
  const { packId, packDigest, version, kind, installed, pinned, fileCount, assetSnapshotDigest, manifest } = value
  if (packId !== row.inspectPack.packId || packDigest !== row.inspectPack.selector || !assetId.test(packId)
    || !digest.test(packDigest) || !digest.test(assetSnapshotDigest) || !assetVersion.test(version)
    || !Number.isSafeInteger(fileCount) || fileCount < 0
    || !Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes < 0) return unavailable
  return { ok: true, value: {
    packId, packDigest, version, kind, fileCount, installed, pinned, assetSnapshotDigest,
    manifest: {
      schemaVersion: manifest.schemaVersion, totalBytes: manifest.totalBytes,
      fileTypes: manifest.fileTypes.slice(0, 12).filter(type => fileType.test(type)),
    },
  } }
}

/**
 * Bind only the owner calls used by this pane to its Session.
 * @param sessionId - Session that owns the inventory being acted on.
 * @param remote - Mounted content-center namespace.
 * @param assets - Resolve the optional Assets namespace at the time of inspection.
 * @returns Session-bound delegates with display-safe outcomes.
 */
export function bindContentActions(sessionId: SessionId, remote: ContentRemote, assets: () => AssetRemote | undefined) {
  return {
    setActiveTools: (requested: readonly string[], name: string) => invoke(() => {
      const next = requested.includes(name) ? requested.filter(tool => tool !== name) : [...requested, name]
      return remote.setActiveTools(sessionId, next)
    }),
    inspectPack: async (row: AssetRow) => {
      const registry = assets()
      if (!registry) return unavailable
      const { packId, selector } = row.inspectPack
      const reply = await invoke(() => registry.inspectPack(sessionId, packId, selector))
      if (!reply.ok) return reply
      if (reply.value.ok) return assetDetails(reply.value.value, row)
      const { code } = reply.value
      return code === 'NOT_FOUND' || code === 'PACK_LIMIT' || code === 'INVALID_PACK' ? { ok: false, code } as const : unavailable
    },
    rescanSkills: () => invoke(() => remote.rescanSkills(sessionId)),
    setConnectorState: (id: ContentId, action: 'reconnect' | 'disconnect') =>
      invoke(() => remote.setConnectorState(sessionId, id, action)),
  }
}

/** Session-bound operations injected into the pane. */
export type ContentActions = ReturnType<typeof bindContentActions>

/**
 * Format the exact tool arguments for review as an ordinary unsent user message.
 * @param row - Extension and current snapshot selected in the inventory.
 * @param action - User-selected management verb.
 * @param instruction - Localized request to call the audited tool after the user sends the message.
 * @returns Chat draft text, or undefined if the extension reference cannot be used.
 */
export function extensionDraft(row: ExtensionRow, action: ExtensionAction, instruction: string): string | undefined {
  if (!extensionId.test(row.id) || !digest.test(row.snapshotId)) return undefined
  const target = { extension_id: row.id, expectedSnapshotId: row.snapshotId }
  const args = action === 'enable' || action === 'disable'
    ? { action: 'setEnabled', ...target, enabled: action === 'enable' }
    : { action, ...target }
  return `${instruction}\n\n${JSON.stringify(args, null, 2)}`
}
