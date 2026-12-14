/** Model-visible Skill admissions for the four shipped GIS Profiles. */
import { compileProfiles } from '../../packages/gis/bundle-manifest/compile.mjs'

/** One model Skill allowlist per Profile. */
export const profileSkills = Object.fromEntries(Object.entries(compileProfiles())
  .map(([name, profile]) => [name, profile.packProfile.modelSkills]))

/** All declared business Profiles are shipped as templates. */
export const releasedProfiles = new Set(Object.keys(profileSkills))
