/** JSON commands and private newline-delimited IPC. Use configure with {"policy":{...}} and probe with
 * {"model":"..."} plus --live for a billable check. Credentials come only from the host.
 * Use <root> search --help for offline inspection and reconciliation of search reservations.
 */
import { unwatchFile, watchFile } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { isPipe, record, Refusal } from './common.ts'
import { launcher } from './index.ts'
import { searchReconcile } from './search-reconcile.ts'

function failure(error: unknown) {
  return { error: error instanceof Refusal ? error.code : 'CHECK_POLICY_STORAGE_AND_INSTANCE' }
}

async function main() {
  const [root, action, ...args] = process.argv.slice(2)
  if (!root || !action) throw new Refusal('EXPECTED_ROOT_AND_ACTION')
  if (action === 'search') {
    process.exitCode = searchReconcile(root, args)
    return
  }
  const pipe = isPipe(1)
  if (action === 'init-credential' || (action === 'serve' && (!isPipe(0) || !pipe))) {
    throw new Refusal('PRIVATE_PIPES_REQUIRED')
  }
  // Only the long-lived pipe owner has the active child's freeze channel.
  if (action === 'switch-packs') throw new Refusal('SWITCH_REQUIRES_SERVE')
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
