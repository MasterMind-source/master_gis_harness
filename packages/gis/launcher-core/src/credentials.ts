/** Only the launcher may resolve upstream credentials. No command receives secrets in argv. */
import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseEnv, promisify } from 'node:util'
import { hostEnv, Refusal, trustedPython } from './common.ts'

const execute = promisify(execFile)
const service = 'gis-launcher-core'
/** Generic credential owned by the interactive Windows user. */
export const windowsTarget = service + '/deepseek'
const readGeneric = `import ctypes as c, sys
from ctypes import wintypes as w
class Credential(c.Structure):
    _fields_ = [('flags',w.DWORD), ('kind',w.DWORD), ('target',w.LPWSTR), ('comment',w.LPWSTR),
                ('modified',w.FILETIME), ('size',w.DWORD), ('blob',c.c_void_p)]
api = c.WinDLL('advapi32', use_last_error=True)
entry = c.POINTER(Credential)()
if not api.CredReadW(sys.argv[1], 1, 0, c.byref(entry)):
    sys.exit(c.get_last_error())
try:
    row = entry.contents
    if not row.blob or not 0 < row.size <= 5120 or row.size % 2:
        sys.exit(1)
    sys.stdout.buffer.write(c.string_at(row.blob, row.size).decode('utf-16-le').encode('ascii'))
finally:
    api.CredFree(entry)`

/** Read a generic credential over an inherited pipe. No native output escapes on failure.
 * @param target - Host-owned target name, independent of instance configuration.
 * @returns The current user's secret, or a credential refusal.
 */
export async function windowsCredential(target: string): Promise<string> {
  const python = trustedPython()
  try {
    const result = await execute(python, ['-I', '-B', '-S', '-c', readGeneric, target], {
      env: hostEnv(), windowsHide: true, timeout: 5000, maxBuffer: 8192, encoding: 'utf8',
    })
    return result.stdout
  } catch {
    throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
  }
}

async function hasCredentialFile() {
  const local = process.env.LOCALAPPDATA
  if (!local) return false
  try {
    await lstat(join(local, service, 'deepseek.xml'))
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

const windowsScript = `$ErrorActionPreference='Stop'
$c=Import-Clixml -LiteralPath (Join-Path $env:LOCALAPPDATA 'gis-launcher-core\\deepseek.xml')
if ($c -isnot [PSCredential]) {exit 1}
[Console]::Write($c.GetNetworkCredential().Password)`

/** Resolve only a provider-specific key or an explicitly matched shared configuration.
 * @param text - Private Linux memory configuration.
 * @param model - Requested model from the host allowlist.
 * @returns The configured secret, absent when no key is provisioned.
 */
export function memoryKey(text: string, model: string): string | undefined {
  const env = parseEnv(text)
  if (env.DEEPSEEK_API_KEY) return env.DEEPSEEK_API_KEY
  if (env.API_MODEL !== model || !env.API_BASE_URL || URL.parse(env.API_BASE_URL)?.href !== 'https://api.deepseek.com/') {
    throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
  }
  return env.API_KEY
}

/** Apply the same credential checks before startup and before each request.
 * @param lookup - Private credential source. Its diagnostics stay local.
 * @param model - Model with a validated tariff.
 * @returns A header-safe key for the trusted transport only.
 */
export async function requireCredential(lookup: ReturnType<typeof credentials>, model: string): Promise<string> {
  let secret
  try { secret = await lookup(model) }
  catch { throw new Refusal('CREDENTIAL_UNAVAILABLE', 503) }
  if (!secret || !/^[!-~]{1,4096}$/u.test(secret)) throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
  return secret
}

/** Keychain lookup under the current OS user or explicitly authorized headless Linux input.
 * @param memory - On Linux, opt in to reading the file named by `GIS_LAUNCHER_ENV_FILE` for each request.
 * @returns A fresh secret for one request. Errors carry no keychain output.
 * @throws `SET_GIS_LAUNCHER_ENV_FILE` when the opt-in has no configured path.
 */
export function credentials(memory: boolean): (model: string) => Promise<string | undefined> {
  const envFile = memory ? process.env.GIS_LAUNCHER_ENV_FILE : undefined
  if (memory) {
    if (process.platform !== 'linux') throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
    if (!envFile?.trim()) throw new Refusal('SET_GIS_LAUNCHER_ENV_FILE', 503)
  }
  return async (model) => {
    try {
      if (envFile) return memoryKey(await readFile(envFile, 'utf8'), model)
      if (process.platform === 'win32' && !await hasCredentialFile()) return await windowsCredential(windowsTarget)
      const [command, args] = process.platform === 'win32'
        ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', windowsScript]] as const
        : process.platform === 'darwin'
          ? ['security', ['find-generic-password', '-s', service, '-a', 'deepseek', '-w']] as const
          : ['secret-tool', ['lookup', 'service', service, 'account', 'deepseek']] as const
      return (await execute(command, args, {
        env: hostEnv(), windowsHide: true, timeout: 5000, maxBuffer: 8192, encoding: 'utf8',
      })).stdout.trim()
    } catch {
      throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
    }
  }
}
