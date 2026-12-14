#!/usr/bin/env node
/** Run the GIS environment diagnostic from the command line. */
import { readFile } from 'node:fs/promises'
import { diagnose, formatHuman, loadEnvSpec } from './index.mjs'

const stop = new AbortController()
process.once('SIGINT', () => stop.abort(new Error('Interrupted')))
process.once('SIGTERM', () => stop.abort(new Error('Terminated')))

try {
  const options = { signal: stop.signal }
  let json = false
  const args = process.argv.slice(2)
  while (args.length) {
    const flag = args.shift()
    if (flag === '--json' || flag === '--human') {
      json = flag === '--json'
      continue
    }
    if (!['--profile', '--config', '--env-spec'].includes(flag)) throw new Error('Unknown option ' + flag)
    const value = args.shift()
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag)
    if (flag === '--profile') options.profile = value
    if (flag === '--config') options.config = JSON.parse(value.trimStart().startsWith('{') ? value : await readFile(value, 'utf8'))
    if (flag === '--env-spec') options.spec = await loadEnvSpec(value)
  }
  const report = await diagnose(options)
  console.log(json ? JSON.stringify(report, null, 2) : formatHuman(report))
  process.exitCode = report.profiles.every(profile => profile.ready) ? 0 : 1
} catch (error) {
  console.error(error.message)
  process.exitCode = stop.signal.aborted ? 130 : 2
}
