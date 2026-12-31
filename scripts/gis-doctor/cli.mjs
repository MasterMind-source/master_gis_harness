#!/usr/bin/env node
/** Run the GIS environment diagnostic from the command line. */
import { readFile } from 'node:fs/promises'
import { serializeDoctorReport } from './evidence-schema.mjs'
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
    if (!['--profile', '--config', '--env-spec'].includes(flag)) throw new Error('Unknown Doctor option')
    const value = args.shift()
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag)
    if (flag === '--profile') options.profile = value
    if (flag === '--config') {
      try { options.config = JSON.parse(value.trimStart().startsWith('{') ? value : await readFile(value, 'utf8')) }
      catch { throw new Error('Could not read the Doctor JSON config') }
    }
    if (flag === '--env-spec') {
      try { options.spec = await loadEnvSpec(value) }
      catch { throw new Error('Could not read the Doctor environment specification') }
    }
  }
  const report = await diagnose(options)
  if (json) process.stdout.write(serializeDoctorReport(report))
  else console.log(formatHuman(report))
  process.exitCode = report.ready ? 0 : 1
} catch {
  console.error(stop.signal.aborted ? 'Doctor interrupted.'
    : 'Doctor could not produce a report. Check the command options, JSON config and environment specification.')
  process.exitCode = stop.signal.aborted ? 130 : 2
}
