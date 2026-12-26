/** Compile pack selections only from authenticated, installed releases. */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { hostEnv, pinWindowsPath, privatePrincipal, record, Refusal } from './common.ts'
import { initializeDevExtensionStorage, type DevExtensionStorage } from './dev-extensions.ts'
import { openRelease, type Domain } from './release.ts'

/** Absolute immutable version path returned by installRelease. */
export interface Release {
  directory: string
  /** Bound at selection. Legacy callers pin the digest through the version directory name. */
  digest?: string
}

function installed(release: Release, domain: Domain) {
  if (Object.keys(release).some(key => key !== 'directory' && key !== 'digest')) throw new Refusal('CHECK_RELEASE_PATHS')
  return openRelease(release.directory, domain, release.digest)
}

const compiler = 'packages/gis/bundle-manifest/compile.mjs'
const opts = { timeout: 30_000, windowsHide: true, stdio: 'pipe', encoding: 'utf8' } as const

/** Selectable pack metadata returned by the launcher list command. */
export type PackOption = {
  id: string
  kind: 'core' | 'extension' | 'flagship' | 'scenario' | 'alias'
  requiresSeparateAuthorization: boolean
}

/**
 * Load selectable packs from the verified compiler.
 * @param release - Installed version.
 * @param domain - Trusted entry selection, independent of IPC and policy.
 * @returns Pack options in compiler order.
 */
export function packOptions(release: Release, domain: Domain = 'release'): PackOption[] {
  const { runtime, index } = installed(release, domain)
  try {
    const value: unknown = JSON.parse(execFileSync(process.execPath, ['--no-global-search-paths', join(runtime, compiler), '--pack-options'],
      { ...opts, cwd: runtime, env: hostEnv() }))
    if (!Array.isArray(value) || value.length === 0) throw new Refusal('PACK_SET_INVALID')
    const seen = new Set<string>()
    return value.map((item: unknown): PackOption => {
      const { id, kind, requiresSeparateAuthorization } = record(item)
      if (typeof id !== 'string' || !/^gis-pack-[a-z0-9-]{1,80}$/u.test(id) || seen.has(id)
        || (kind !== 'core' && kind !== 'extension' && kind !== 'flagship' && kind !== 'scenario' && kind !== 'alias')
        || typeof requiresSeparateAuthorization !== 'boolean'
        || (kind === 'alias' && (id !== 'gis-pack-cartography' || requiresSeparateAuthorization))) {
        throw new Refusal('PACK_SET_INVALID')
      }
      seen.add(id)
      return { id, kind, requiresSeparateAuthorization }
    }).filter(option => Object.hasOwn(index, option.id))
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_SBOM_AND_COMPILER')
  }
}

type LaunchOverlay = { patch: string; digest: string }

function privateConfig(path: string, root: string | undefined) {
  try {
    if (!root || dirname(path) !== root || realpathSync(root) !== root || realpathSync(path) !== path) {
      throw new Refusal('UNSAFE_PACK_CONFIG')
    }
    const directory = privatePrincipal(root, 'directory', 'UNSAFE_PACK_CONFIG')
    const file = privatePrincipal(path, 'file', 'UNSAFE_PACK_CONFIG')
    if ('sid' in file) {
      if (!('sid' in directory) || file.sid !== directory.sid) throw new Refusal('UNSAFE_PACK_CONFIG')
      return pinWindowsPath({ path, sid: file.sid, kind: 'config' })
    }
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('UNSAFE_PACK_CONFIG')
  }
}

/** Compile the launch patch and bind it to the executable paths from the same verified version.
 * @param release - Installed version.
 * @param choices - Selected pack identifiers.
 * @param authorize - Developer grant for this launch only.
 * @param domain - Trusted entry selection.
 * @param packConfigPath - Optional host-managed private JSON file directly in the instance root.
 * @param instanceRoot - Trusted canonical instance root, required for developer launch or with a deployment file.
 * @param intent - Launch provisions storage for an authorized developer selection. Preview is read-only.
 * @returns Patch, verified runtime information and any provisioned Host extension storage.
 */
export function prepare(release: Release, choices: string[], authorize: boolean, domain: Domain,
  packConfigPath?: string, instanceRoot?: string, intent: 'preview' | 'launch' = 'preview'): {
  overlay: LaunchOverlay
  verified: ReturnType<typeof openRelease>
  devExtensions: DevExtensionStorage | undefined
} {
  if (choices.includes('gis-pack-geoai-dev') && (!authorize || choices.includes('gis-pack-workbench-all'))) {
    throw new Refusal('DEVELOPER_GRANT_REQUIRED')
  }
  const verified = installed(release, domain)
  const { runtime, digest, index } = verified
  if (choices.some(id => !Object.hasOwn(index, id))) throw new Refusal('PACK_SET_INVALID')
  const configPath = packConfigPath
  const pin = configPath === undefined ? undefined : privateConfig(configPath, instanceRoot)
  try {
    const devExtensions = intent === 'launch' ? initializeDevExtensionStorage(instanceRoot ?? '', choices, authorize) : undefined
    pin?.check()
    const patch = execFileSync(process.execPath, ['--no-global-search-paths', join(runtime, compiler),
      '--patch', ...choices, ...authorize ? ['--authorize-geoai-dev'] : [],
      ...devExtensions ? ['--trusted-dev-extensions'] : []],
    { ...opts, cwd: runtime,
      env: { ...hostEnv(), GIS_PACK_CONFIG: configPath, GIS_TRUSTED_DEV_EXTENSIONS: devExtensions && JSON.stringify(devExtensions) } })
    return { overlay: { patch, digest }, verified, devExtensions }
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_SBOM_AND_COMPILER')
  } finally { pin?.release() }
}

/** Preview an installed release with the same verification as start.
 * @param release - Installed version.
 * @param choices - Selected pack identifiers.
 * @param authorize - Developer grant for this invocation.
 * @param domain - Explicit test callers may opt into the fixture build.
 * @param packConfigPath - Optional host-managed private JSON file directly in the instance root.
 * @param instanceRoot - Trusted canonical instance root, required with a deployment file.
 * @returns YAML patch and signed manifest digest.
 */
export function compose(release: Release, choices: string[], authorize: boolean, domain: Domain = 'release',
  packConfigPath?: string, instanceRoot?: string): LaunchOverlay {
  return prepare(release, choices, authorize, domain, packConfigPath, instanceRoot).overlay
}
