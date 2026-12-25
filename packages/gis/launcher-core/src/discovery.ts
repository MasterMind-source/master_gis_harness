/** Discover installed releases independently of the native host's launcher build. */
import { readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { Refusal } from './common.ts'
import { inspectRelease, type Domain } from './release.ts'

/** Explicit paths name one installed version. Each automatic location owns a releases/<sha256> store. */
export interface ReleaseLocations {
  directory?: string
  environment?: string
  resources?: string
  sibling?: string
  systemData?: string
}

/** Verified version offered for selection. The signed version label is optional and never determines priority. */
export interface ReleaseCandidate {
  directory: string
  digest: string
  version: string | null
  source: keyof ReleaseLocations
}

/**
 * Verify explicit paths exclusively. Otherwise return every distinct verified digest in location order.
 * Automatic locations may contain unrelated, incomplete or untrusted installations.
 * @param locations - Host locations, independent of the renderer.
 * @param domain - Signing domain selected by the launcher entry.
 * @returns Candidates without executing any release. Invalid explicit locations throw a Refusal.
 */
export function discoverReleases(locations: ReleaseLocations, domain: Domain = 'release'): ReleaseCandidate[] {
  function inspect(directory: string, source: keyof ReleaseLocations): ReleaseCandidate {
    if (!isAbsolute(directory)) throw new Refusal('CHECK_RELEASE_PATHS')
    const { digest, version } = inspectRelease(directory, domain)
    return { directory, digest, version, source }
  }
  for (const source of ['directory', 'environment'] as const) {
    const directory = locations[source]
    if (directory !== undefined) return [inspect(directory, source)]
  }
  const candidates = new Map<string, ReleaseCandidate>()
  const visited = new Set<string>()
  for (const source of ['resources', 'sibling', 'systemData'] as const) {
    const base = locations[source]
    if (!base || !isAbsolute(base) || visited.has(base)) continue
    visited.add(base)
    const store = join(base, 'releases')
    let names: string[]
    try { names = readdirSync(store).sort() }
    catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw new Refusal('CHECK_RELEASE_PATHS')
    }
    for (const digest of names) {
      if (!/^[0-9a-f]{64}$/u.test(digest) || candidates.has(digest)) continue
      try { candidates.set(digest, inspect(join(store, digest), source)) }
      catch (error) {
        // An invalid automatic candidate cannot grant trust or hide another verified installation.
        if (!(error instanceof Refusal)) throw error
      }
    }
  }
  return [...candidates.values()]
}
