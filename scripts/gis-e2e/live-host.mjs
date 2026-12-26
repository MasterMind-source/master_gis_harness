/** Exclusive launcher and Web proxy entrypoint for authorized Linux runs. */
import { createLiveHostLauncher, runLiveHost } from './live-protocol.mjs'

export { accounting } from './live-accounting.mjs'
export { liveEvidenceRoot, sessionEvidence, toolOutcomes, webTurn } from './live-evidence.mjs'
export {
  bindSpatialCatalog, deploymentEnv, liveOptions, readSpatialCatalog, stageData, webPackConfig, writePackConfig,
} from './live-options.mjs'
export { webReply, webRequest } from './live-protocol.mjs'
export { prepareTestRelease } from './live-release.mjs'

/**
 * Capture the credential path and batch deployment once before any tool or compiler starts.
 * @param env - Runner environment to scrub in place, including aliases of the file.
 * @returns A serial proxy launcher accepting root, packs directory, mode, model and optional CLI flags.
 * Web callers keep the ephemeral local token in memory and close the proxy after the browser and Host exit.
 */
export function isolateLiveHost(env = process.env) {
  return createLiveHostLauncher(new URL(import.meta.url),env)
}

if (import.meta.main) runLiveHost(process.argv.slice(2))
