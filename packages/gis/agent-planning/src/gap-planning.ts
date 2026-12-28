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
export type GapPlanningInput<Target extends GapPlanningTarget = GapPlanningTarget> = { capability: string } & (
  | { status: 'available'; mode: 'active'; target: Target }
  | { status: 'available'; mode: 'activation'; target: Target & { source: 'lib'; packId: string } }
  | { status: 'forbidden' | 'unknown' | 'unavailable'; reason: string }
  | { status: 'missing' }
)

/** Action for one requested capability. The Host must independently check authorization before applying advice. */
export type GapPlanningGuidance<Target extends GapPlanningTarget = GapPlanningTarget> = { capability: string } & (
  | { tier: 'core'; action: 'use'; target: Target }
  | { tier: 'lib'; action: 'activate'; target: Target & { source: 'lib'; packId: string } }
  | { tier: 'creation'; action: 'request-creation-mode'; profile: 'gis-dev-authoring'; requiresSeparateAuthorization: true }
  | { tier: null; action: 'refuse-creation-mode'; status: 'forbidden' | 'unknown' | 'unavailable'; reason: string }
)

/**
 * Turn a current discovery result into advice without changing the draft or granting authorization.
 * @param gap - A trusted assessment from the complete capability lookup.
 * @returns One action. Unavailable capabilities keep their status in refusal advice. Creation advice requires confirmed
 * absence and a separate grant in the authoring profile.
 */
export function planCapabilityGap<Target extends GapPlanningTarget>(gap: GapPlanningInput<Target>): GapPlanningGuidance<Target> {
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
