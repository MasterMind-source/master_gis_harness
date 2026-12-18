/** Only the launcher may resolve upstream credentials. No command receives secrets in argv. */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { parseEnv, promisify } from 'node:util'
import { hostEnv, Refusal } from './common.ts'

const execute = promisify(execFile)
const service = 'gis-launcher-core'
const windowsScript = `$ErrorActionPreference='Stop'
$c=Import-Clixml -LiteralPath (Join-Path $env:LOCALAPPDATA 'gis-launcher-core\\deepseek.xml')
if ($c -isnot [PSCredential]) {exit 1}
[Console]::Write($c.GetNetworkCredential().Password)`

/** Keychain lookup under the current OS user or explicitly authorized headless Linux input.
 * @param memory - Opt in to the designated in-memory source for this process only.
 * @returns A fresh secret for one request. Errors carry no keychain output.
 */
export function credentials(memory: boolean): () => Promise<string | undefined> {
  return async () => {
    try {
      if (memory) {
        if (process.platform !== 'linux') throw new Refusal('LINUX_ONLY')
        return parseEnv(await readFile('/home/master/data/api/ds.env', 'utf8')).DEEPSEEK_API_KEY
      }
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
