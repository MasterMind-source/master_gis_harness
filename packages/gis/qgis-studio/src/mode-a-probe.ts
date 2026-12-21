/** Discover the host prerequisites for a private Xpra desktop. */
import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join } from 'node:path'

/** The executables used by the managed Xpra desktop. */
export const modeAHelpers = ['Xvfb', 'qgis', 'xpra'] as const
type Helper = typeof modeAHelpers[number]

/** Operator-provided executable overrides for the Xpra desktop. */
export type ModeAHelpers = Partial<Record<Helper, string | undefined>>

/** Public, path-free capability report for the optional desktop. */
export type ModeAStatus = {
  backend: 'xpra'
  display: 'xvfb' | null
} & ({
  available: true
  xpraVersion: string
  missingHelpers: Helper[]
  reason: null
} | {
  available: false
  xpraVersion: null
  missingHelpers: Helper[]
  fallbackMode: 'mode-b'
  reason: {
    code: 'MISSING_HELPERS' | 'XPRA_VERSION_CHECK_FAILED' | 'XPRA_HTML5_UNAVAILABLE'
    guidance: string
  }
})

function executable(name: Helper, override?: string) {
  const candidates = override === undefined ? (process.env.PATH ?? '').split(delimiter)
    .filter(isAbsolute).map(dir => join(dir, name)) : [override]
  for (const candidate of candidates) {
    try {
      const path = realpathSync(candidate)
      if (!statSync(path).isFile()) continue
      accessSync(path, constants.X_OK)
      return path
    } catch (_error) {
      // Missing, dangling and inaccessible files cannot be launch candidates.
    }
  }
}

function xpraVersion(path: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(path, ['--version'], {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8',
      timeout: 1000, maxBuffer: 4096, killSignal: 'SIGKILL',
    }, (error, stdout) => {
      resolve(error ? undefined : /^xpra v?(\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?)$/iu.exec(stdout.trim())?.[1])
    })
  })
}

function hasHtml5(xpra: string): boolean {
  const share = join(dirname(dirname(xpra)), 'share')
  for (const root of [join(share, 'xpra', 'www'), join(share, 'xpra-html5'), join(share, 'xpra-html5', 'www')]) {
    try {
      if (['index.html', 'js/Client.js'].every((asset) => {
        const path = join(root, asset)
        if (!statSync(path).isFile()) return false
        accessSync(path, constants.R_OK)
        return true
      })) return true
    } catch (_error) {
      // A missing or unreadable asset makes this installation root unusable.
    }
  }
  return false
}

type ProbeResult =
  | { status: ModeAStatus & { available: false } }
  | {
    status: ModeAStatus & { available: true }
    args: string[]
  }

/** Resolve launch paths and the public status from the executable and HTML5 assets.
 * @param overrides - Absolute executable overrides from validated Host settings.
 * @returns The Xpra launch paths on success, or operator guidance with a Mode B fallback.
 */
export async function resolveModeA(overrides?: ModeAHelpers): Promise<ProbeResult> {
  const paths = {
    Xvfb: executable('Xvfb', overrides?.Xvfb),
    qgis: executable('qgis', overrides?.qgis),
    xpra: executable('xpra', overrides?.xpra),
  }
  const { Xvfb, qgis, xpra } = paths
  const common = { backend: 'xpra', display: Xvfb ? 'xvfb' : null } as const
  const missingHelpers = modeAHelpers.filter(name => paths[name] === undefined)
  if (xpra === undefined || Xvfb === undefined || qgis === undefined) {
    return { status: { ...common, available: false, xpraVersion: null, missingHelpers, fallbackMode: 'mode-b',
      reason: { code: 'MISSING_HELPERS', guidance: 'Make Xpra with HTML5 support, Xvfb and QGIS available on the host.' } } }
  }
  const version = await xpraVersion(xpra)
  if (!version) {
    return { status: { ...common, available: false, xpraVersion: null, missingHelpers, fallbackMode: 'mode-b',
      reason: { code: 'XPRA_VERSION_CHECK_FAILED', guidance: 'Verify that the host Xpra executable responds to xpra --version.' } } }
  }
  if (!hasHtml5(xpra)) {
    return { status: { ...common, available: false, xpraVersion: null, missingHelpers, fallbackMode: 'mode-b',
      reason: { code: 'XPRA_HTML5_UNAVAILABLE', guidance: 'Install the Xpra HTML5 client assets under the Xpra installation prefix.' } } }
  }
  return { status: { ...common, available: true, xpraVersion: version, missingHelpers: [], reason: null },
    args: [Xvfb, qgis, xpra] }
}
