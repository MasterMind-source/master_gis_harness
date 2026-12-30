/** Read-only planning advice for current capability assessments. */
import { assertNever } from '@deepseek-ai/dsh-util-values'

/** Minimum activation details required to plan against a discovery target. */
export interface GapPlanningTarget {
  canonicalId: string
  source: 'core' | 'lib' | 'approved-extension'
  packId: string | null
  requiredTools: readonly string[]
  requiredAssets: readonly string[]
  requiresSeparateAuthorization: boolean
}

/** Assessment supplied by the trusted discovery caller for the current Agent and step. */
export type GapPlanningInput<Target extends GapPlanningTarget = GapPlanningTarget> = {
  capability: string
  runtime?: { remediation?: string }
} & (
  | { status: 'available'; mode: 'active'; target: Target }
  | { status: 'available'; mode: 'activation'; target: Target & { source: 'lib'; packId: string } }
  | { status: 'forbidden' | 'unknown' | 'unavailable'; reason: string }
  | { status: 'missing' }
)

const messages = {
  active: 'Use the capability in this step.',
  deferred: 'Select the required library tools with gis_set_active_tools and use them starting in the next step.',
  preset_required: 'Select a recommended preset before the first turn of a new session.',
  pack_inactive: 'Check which pack provides this capability, then switch to it in Launcher and restart the workbench.',
  selected: 'Check the exact tool to confirm it is available in this step.',
  policy_forbidden: 'Current policy blocks this capability. Explain the restriction and continue within the permitted tools.',
  dev_authorization_required: 'Request separate authorization for the GeoAI developer launch. Obtain single-use approval for the specific run when required. For GPU training use trusted Host approvedTrainer with --include-dev --authorize-geoai-dev. Free GPU scripts are prohibited (BLOCKED_NO_HW_VRAM_ISOLATION).',
  unobserved: 'Current observations are incomplete. Refresh discovery before deciding which action is available.',
  not_probed: 'Run Doctor to check the required runtime before deciding whether it is available.',
  runtime_unavailable: 'The required runtime is UNAVAILABLE. Check the host, OCI worker or GPU reported by Doctor.',
  ambiguous: 'Several capabilities match. Check the exact tool or capability ID.',
  missing: 'The exact lookup confirmed this capability is missing. Request separate authorization to author it in gis-dev-authoring.',
}

/** Fields consumed from the discovery guidance paired with one exact gap. */
interface DiscoveryAttribution {
  capability: string
  reasonCode: keyof typeof messages
  nextAction: string
  recommendedPacks: readonly string[]
  recommendedPresets?: readonly string[]
}

/** Action for one requested capability. The Host must independently check authorization before applying advice. */
export type GapPlanningGuidance<Target extends GapPlanningTarget = GapPlanningTarget> = {
  capability: string
  guidance?: Omit<DiscoveryAttribution, 'capability'> & { message: string }
} & (
  | { tier: 'core'; action: 'use'; target: Target }
  | { tier: 'lib'; action: 'activate'; target: Target & { source: 'lib'; packId: string } }
  | { tier: 'creation'; action: 'request-creation-mode'; profile: 'gis-dev-authoring'; requiresSeparateAuthorization: true }
  | { tier: null; action: 'refuse-creation-mode'; status: 'forbidden' | 'unknown' | 'unavailable'; reason: string }
)

/**
 * Turn a current discovery result into advice without changing the draft or granting authorization.
 * @param gap - A trusted assessment from the complete capability lookup.
 * @param attribution - The optional capabilityGuidance row at the same index of the same lookup.
 * @returns The planning action with plain-language guidance when attribution is supplied. A mismatched row yields
 * unknown refusal advice. Creation advice requires confirmed absence and a separate grant in the authoring profile.
 */
export function planCapabilityGap<Target extends GapPlanningTarget>(gap: GapPlanningInput<Target>,
  attribution?: DiscoveryAttribution): GapPlanningGuidance<Target> {
  if (!attribution) return planFromGap(gap)
  const { reasonCode, nextAction, recommendedPacks, recommendedPresets } = attribution
  const missing = gap.status === 'missing'
  if (attribution.capability !== gap.capability || missing !== (reasonCode === 'missing')
    || missing !== (nextAction === 'request_creation_mode')) {
    return planFromGap<Target>({ capability: gap.capability, status: 'unknown', reason: 'discovery-guidance-mismatch' })
  }
  let message = messages[reasonCode]
  if (reasonCode === 'pack_inactive' && recommendedPacks.length) {
    message = `Switch to ${recommendedPacks.join(' or ')} in Launcher and restart the workbench.`
  } else if (reasonCode === 'preset_required' && recommendedPresets?.length) {
    message = `Select ${recommendedPresets.join(' or ')} before the first turn of a new session.`
  } else if ((reasonCode === 'runtime_unavailable' || reasonCode === 'not_probed') && gap.runtime?.remediation) {
    message += ' ' + gap.runtime.remediation
  }
  return { ...planFromGap(gap), guidance: {
    reasonCode, nextAction, recommendedPacks, ...(recommendedPresets && { recommendedPresets }), message,
  } }
}

function planFromGap<Target extends GapPlanningTarget>(gap: GapPlanningInput<Target>): GapPlanningGuidance<Target> {
  const { capability } = gap
  switch (gap.status) {
    case 'available':
      if (gap.mode === 'active') return { capability, tier: 'core', action: 'use', target: gap.target }
      return { capability, tier: 'lib', action: 'activate', target: gap.target }
    case 'missing':
      return { capability, tier: 'creation', action: 'request-creation-mode',
        profile: 'gis-dev-authoring', requiresSeparateAuthorization: true }
    case 'forbidden':
    case 'unknown':
    case 'unavailable':
      return { capability, tier: null, action: 'refuse-creation-mode', status: gap.status, reason: gap.reason }
    default:
      return assertNever(gap)
  }
}
