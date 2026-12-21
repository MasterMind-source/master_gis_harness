/** JSON commands and private newline-delimited IPC. Use configure with {"policy":{...}} and probe with
 * {"model":"..."} plus --live for a billable check. Credentials come only from the host.
 */
import { fstatSync, unwatchFile, watchFile } from 'node:fs'
import { Socket } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { record, Refusal } from './common.ts'
import { launcher } from './index.ts'

function failure(error: unknown) {
  return { error: error instanceof Refusal ? error.code : 'CHECK_POLICY_STORAGE_AND_INSTANCE' }
}

async function main() {
  const [root, action, ...args] = process.argv.slice(2)
  if (!root || !action) throw new Refusal('EXPECTED_ROOT_AND_ACTION')
  const output = fstatSync(1)
  // libuv reports S_IFIFO on Windows, where Node's Stats.isFIFO() always returns false.
  const pipe = output.isFIFO() || output.isSocket()
    || (process.platform === 'win32' && (output.mode & 0o170000) === 0o010000 && process.stdout instanceof Socket)
  if (action === 'serve' && (process.stdin.isTTY || !pipe)) throw new Refusal('PRIVATE_PIPES_REQUIRED')
  const app = await launcher(root, args.includes('--authorize-memory'))
  const lines = action === 'serve' ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : undefined
  const done = Promise.withResolvers<void>()
  function shutdown() {
    lines?.close()
    done.resolve()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.stdout.on('error', shutdown)
  try {
    if (lines) {
      for await (const line of lines) {
        try {
          if (line.length > 65536) throw new Refusal('IPC_SIZE')
          const request = record(JSON.parse(line))
          if (request.action === 'shutdown') break
          console.log(JSON.stringify({ result: await app.dispatch(request) }))
        } catch (error) { console.log(JSON.stringify(failure(error))) }
      }
    } else {
      const payload = args.find(text => !text.startsWith('--'))
      const fields = record(JSON.parse(payload ?? '{}'))
      const result = await app.dispatch({ ...fields, action,
        live: args.includes('--live'),
        authorizeGeoaiDev: args.includes('--authorize-geoai-dev') })
      if (action === 'start') {
        const ready = record(result)
        console.log(JSON.stringify(pipe ? ready : { url: ready.url }))
        const policy = join(root, 'policy.json')
        const warn = () => {
          const warning = app.restartWarning()
          if (warning) console.error(warning)
        }
        watchFile(policy, warn)
        warn()
        try { await Promise.race([done.promise, app.exited(String(ready.id))]) }
        finally { unwatchFile(policy, warn) }
      } else console.log(JSON.stringify(result))
    }
  } finally {
    lines?.close()
    process.stdin.pause()
    await app.close()
  }
}

main().catch((error: unknown) => {
  console.error(JSON.stringify(failure(error)))
  process.exitCode = 1
})
