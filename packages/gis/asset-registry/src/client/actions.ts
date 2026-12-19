/** Translate Assets tab actions to generated Host Remote calls. */
import type { RemoteResult, TypertRemoteNamespaceMap } from '@deepseek-ai/dsh-typert-protocol'
import type { AssetInventoryView, AssetOperation, AssetPackInput } from '../types.ts'

/** Methods available while the registry namespace is mounted. */
export type AssetRemote = TypertRemoteNamespaceMap['gisAssetRegistry']

/** Expected Host refusals and ambiguous transport failures have distinct recovery paths. */
export type AssetReply<T> = AssetOperation<T> | { ok: false; code: 'TRANSPORT' }

/** Commands carry the exact row or generation the operator selected. */
export type AssetCommand =
  | { kind: 'install'; input: AssetPackInput }
  | { kind: 'activate' | 'deactivate'; packId: string; packDigest: string }
  | { kind: 'uninstall'; packId: string; packDigest: string; force: boolean }
  | { kind: 'rollback'; target: number | string }
  | { kind: 'verify'; digest: string }

type ActionResult =
  | { kind: 'verify'; result: AssetReply<{ assetSnapshotDigest: string }> }
  | { kind: 'change'; result: AssetReply<object>; inventory: AssetReply<AssetInventoryView> }

async function invoke<T>(run: () => Promise<RemoteResult<AssetOperation<T>>>): Promise<AssetReply<T>> {
  const unavailable = { ok: false, code: 'TRANSPORT' } as const
  try {
    const reply = await run()
    return reply.ok ? reply.value : unavailable
  } catch (_transportFailure) {
    // The request may have reached the Host. The caller refreshes before enabling mutations.
    return unavailable
  }
}

/** @param remote - The mounted registry namespace. @returns A snapshot of the current inventory or a refusal. */
export function readInventory(remote: AssetRemote): Promise<AssetReply<AssetInventoryView>> {
  return invoke(() => remote.listInventory())
}

function change(remote: AssetRemote, command: Exclude<AssetCommand, { kind: 'verify' }>): Promise<AssetReply<object>> {
  switch (command.kind) {
    case 'install': return invoke(() => remote.installPack(command.input))
    case 'activate': return invoke(() => remote.activatePack(command.packId, command.packDigest))
    case 'deactivate': return invoke(() => remote.deactivatePack(command.packId, command.packDigest))
    case 'rollback': return invoke(() => remote.rollbackSnapshot(command.target))
    case 'uninstall': return invoke(() => remote.uninstallPack(command.packId, command.packDigest, command.force))
  }
}

/**
 * @param remote - The mounted registry namespace.
 * @param command - The selected operation and its explicit target.
 * @returns The operation outcome and, after every mutation attempt, a fresh inventory read.
 */
export async function runAssetAction(remote: AssetRemote, command: AssetCommand): Promise<ActionResult> {
  if (command.kind === 'verify') {
    return { kind: 'verify', result: await invoke(() => remote.verifySnapshot(command.digest)) }
  }
  const result = await change(remote, command)
  return { kind: 'change', result, inventory: await readInventory(remote) }
}

/** @param input - A typed manifest draft. @returns An exact file list parsed from the operator's lines. */
export function manifestFromLines(input: Omit<AssetPackInput, 'files'>, files: string): AssetPackInput {
  return { ...input, files: files.split(/\r?\n/u).map(path => path.trim()).filter(Boolean) }
}

/** @param input - A digest or prior generation entered by the operator. @returns A valid target, if any. */
export function rollbackTarget(input: string): number | string | undefined {
  const value = input.trim()
  if (/^[a-f0-9]{64}$/u.test(value)) return value
  if (/^(?:0|[1-9]\d*)$/u.test(value) && Number.isSafeInteger(Number(value))) return Number(value)
}
