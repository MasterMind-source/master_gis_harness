/** Native PluginManager selection and guarded compensation for a single bundle. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { PROFILE_PATCH_FILENAME, readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import type { ChangeResult } from '@deepseek-ai/dsh-plugin-manager'

type Application = ChangeResult['application']

/** Profile state and separately observed native application outcome. */
export interface ProfileMutationReceipt {
  bundle: string
  enabled: boolean
  application: Application
  beforeDigest: string
  afterDigest: string | null
  expectedDigest: string
  native?: ChangeResult
}

/** Result of checking and compensating a previous Profile selection. */
export type ProfileCompensation =
  | { status: 'restored'; receipt: ProfileMutationReceipt }
  | { status: 'concurrent-drift' | 'manual-recovery-required' | 'cancelled'; observedDigest: string }
  | { status: 'rollback-failed'; receipt: ProfileMutationReceipt }

/** @param ctx - running Profile.
 * @returns Current persisted configuration and its fingerprint function. */
export function profileState(ctx: Context) {
  const { dir, home, name, patchPath, overlays } = ctx.profileContext
  const profile = readProfileManifest(name, dir)
  const settings = [patchPath, join(home, PROFILE_PATCH_FILENAME), join(dir, 'pnpm-lock.yaml')]
    .map(path => existsSync(path) ? readFileSync(path, 'utf8') : null)
  const fingerprint = (value: typeof profile) => createHash('sha256')
    .update(JSON.stringify([value, settings, overlays])).digest('hex')
  const bundles = profile.dsh?.profile?.bundles ?? []
  return {
    bundles,
    digest: fingerprint(profile),
    select(bundle: string, enabled: boolean) {
      const next = enabled ? [...bundles.filter(name => name !== bundle), bundle] : bundles.filter(name => name !== bundle)
      return fingerprint({ ...profile, dsh: { ...profile.dsh, profile: { ...profile.dsh?.profile, bundles: next } } })
    },
  }
}

/** @param ctx - current Profile. @param bundle - installed bundle to select.
 * @param enabled - desired selection. @param before - checked persisted state.
 * @param signal - cancellation before native dispatch.
 * @returns Persisted digests and the independent native application outcome. */
export async function mutateProfile(ctx: Context, bundle: string, enabled: boolean,
  before: ReturnType<typeof profileState>, signal: AbortSignal): Promise<ProfileMutationReceipt> {
  const expectedDigest = before.select(bundle, enabled)
  const receipt = { bundle, enabled, beforeDigest: before.digest, expectedDigest }
  if (signal.aborted) return { ...receipt, afterDigest: before.digest, application: 'cancelled' }
  try {
    const native = await ctx.pluginManager.setBundleEnabled(bundle, enabled)
    const afterDigest = profileState(ctx).digest
    const observed = afterDigest === expectedDigest
      || (native.application === 'cancelled' && afterDigest === before.digest)
    return { ...receipt, afterDigest, native, application: observed ? native.application : 'failed' }
  } catch (cause) {
    ctx.logger('gis-plugin-activation').error('Profile selection outcome is unknown for %s: %s', bundle, cause)
    return { ...receipt, afterDigest: null, application: 'failed' }
  }
}
