/** Single-use, offline authoring trial. No profile installer or production loader. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { json, scaffold, validate } from './scaffold.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const here = import.meta.dirname
const sha = files => createHash('sha256').update(JSON.stringify(
  Object.keys(files).sort().map(file => [file, files[file]]))).digest('hex')
const env = { PATH: dirname(process.execPath) + ':/usr/bin', NODE_OPTIONS: '--max-old-space-size=4096' }

function materialize(directory, files, sealed = false) {
  mkdirSync(directory, { mode: 0o700 })
  for (const [file, value] of Object.entries(files)) {
    const path = join(directory, file)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, value, { flag: 'wx', mode: sealed ? 0o400 : 0o600 })
  }
  if (sealed) {
    for (const file of Object.keys(files)) chmodSync(dirname(join(directory, file)), 0o500)
    chmodSync(directory, 0o500)
  }
}

function uninstall(temp, profile, stages) {
  // All invocations are synchronous, bounded and PID-namespaced. bwrap reaps the namespace on exit.
  const registration = join(profile, 'bundle.json')
  if (existsSync(registration)) unlinkSync(registration)
  const references = existsSync(profile) ? readdirSync(profile).length : 0
  for (const stage of stages) {
    if (!existsSync(stage)) continue
    chmodSync(stage, 0o700)
    for (const entry of readdirSync(stage, { withFileTypes: true })) {
      if (entry.isDirectory()) chmodSync(join(stage, entry.name), 0o700)
    }
  }
  rmSync(temp, { recursive: true })
  assert.equal(references, 0)
  assert.equal(existsSync(temp), false)
  return { runnerStopped: true, references, removed: true }
}

/** @param temp Private temporary home. @param command Fixed Node arguments. @returns Bounded stdout. */
export function sandbox(temp, command) {
  const args = ['--unshare-all', '--unshare-user', '--unshare-net', '--disable-userns', '--new-session', '--die-with-parent',
    '--cap-drop', 'ALL', '--clearenv', '--ro-bind', '/usr/lib64', '/usr/lib64', '--symlink', 'usr/lib64', '/lib64',
    '--ro-bind', process.execPath, '/bin/node', '--proc', '/proc', '--dev', '/dev',
    '--ro-bind', join(root, 'packages/llm/llm/package.json'), '/home/package.json',
    '--ro-bind', temp, '/home/trial', '--ro-bind', join(here, 'probe.mjs'), '/probe.mjs',
    '--ro-bind', join(here, 'inspect.mjs'), '/inspect.mjs',
    '--size', '33554432', '--tmpfs', '/tmp', '--size', '8388608', '--tmpfs', '/work',
    '--chdir', '/work', '--setenv', 'HOME', '/home/trial', '--setenv', 'DSH_HOME', '/home/trial',
    '--setenv', 'PATH', '/bin', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'NODE_OPTIONS', env.NODE_OPTIONS]
  if (command[0] === '/inspect.mjs') args.push('--ro-bind', realpathSync(join(root, 'node_modules/typescript')), '/compiler')
  return execFileSync('/usr/bin/bwrap', [...args, '--remount-ro', '/', '/bin/node', ...command],
    { cwd: temp, env: {}, timeout: 20000, killSignal: 'SIGKILL', encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 262144 })
}

function trial(brief, files, report) {
  const temp = mkdtempSync('/tmp/gis-trial-')
  const profile = join(temp, 'profiles/user')
  const stages = []
  report.temporaryHome = temp
  try {
    mkdirSync(profile, { recursive: true })
    const register = () => {
      const sha256 = sha(files)
      const path = join(temp, sha256)
      stages.push(path)
      materialize(path, files, true)
      const stage = '/home/trial/' + sha256
      const host = { network: readlinkSync('/proc/self/ns/net'), target: join(root, '.gis-trial-denied') }
      writeFileSync(join(profile, 'bundle.json'), json({ stage, sha256, kind: brief.kind, id: brief.id, host }))
      report.sha256 = sha256
      return stage
    }
    let stage = register()
    const { probes, compiled } = JSON.parse(sandbox(temp, ['/inspect.mjs']))
    report.probes = probes
    if (compiled) {
      files['dist/index.js'] = compiled
      stage = register()
    }
    if (brief.kind !== 'workbench') {
      sandbox(temp, ['--test', '--test-concurrency=1', stage + '/tests/sample.test.mjs'])
      report.unitTests = 'PASS'
    }
    // Bundle trusted runtime services only. Neither source nor test input enters the build graph.
    execFileSync(join(root, 'node_modules/.bin/esbuild'), [join(here, 'runner.mjs'), '--bundle', '--platform=node', '--tsconfig-raw={}',
      '--format=esm', '--banner:js=import {createRequire as buildRequire} from "node:module";const require=buildRequire(import.meta.url);',
      '--outfile=' + join(temp, 'runner.mjs')], { cwd: root, env, timeout: 15000, stdio: 'pipe' })
    report.readback = JSON.parse(sandbox(temp, ['/home/trial/runner.mjs']))
    assert.ok(report.readback.results.length)
    assert.equal(report.readback.registrationsAfterDispose, 0)
    const snapshot = Object.fromEntries(Object.keys(files).map(file =>
      [file, readFileSync(join(temp, report.sha256, file), 'utf8')]))
    assert.equal(sha(snapshot), report.sha256)
  } finally {
    report.uninstall = uninstall(temp, profile, stages)
  }
}

/** @param brief Model request. @param destination Existing external workspace. @param candidate Optional source map for auditing. @returns Review receipt. */
export function audit(brief, destination, candidate) {
  const workspace = realpathSync(destination)
  if ((workspace + sep).startsWith(root) || workspace === sep) throw new Error('EXTERNAL_WORKSPACE_REQUIRED')
  const output = mkdtempSync(join(workspace, 'gis-review-'))
  const report = { status: 'REJECTED', installed: false, directory: output }
  try {
    const files = candidate ?? scaffold(brief)
    report.sourceSha256 = sha(files)
    validate(brief, files)
    report.id = brief.id
    report.kind = brief.kind
    report.contract = 'PASS'
    const staged = { ...files }
    trial(brief, staged, report)
    materialize(join(output, 'source'), staged)
    report.status = 'PASS'
  } catch (error) {
    report.reason = /^[A-Z_]+$/u.test(error.message) ? error.message : 'VALIDATION_OR_TRIAL_FAILED'
    if (error.stderr) report.diagnostic = 'Check the local toolchain and isolated runtime. No install was attempted.'
  }
  const notice = 'Untrusted code is NOT installed into the production host.'
  writeFileSync(join(output, 'audit-report.json'), json(report))
  const summary = [`# GIS trial · ${report.status}`, notice,
    report.reason ?? `${report.id} (${report.kind}) passed the sample trial.`,
    `Source SHA-256  ${report.sourceSha256 ?? 'unavailable'}`]
  if (report.sha256) summary.push(`Staged SHA-256  ${report.sha256}`)
  if (report.probes) summary.push('## Isolation', ...Object.entries(report.probes).map(([key, value]) => `- ${key}  ${value}`))
  if (report.readback) summary.push('## Readback', ...report.readback.results.map(({ tool, value }) => `- ${tool}  ${JSON.stringify(value)}`))
  if (report.uninstall) summary.push('Runner stopped. Temporary profile removed with zero references.')
  else if (report.contract) summary.push('Cleanup unconfirmed. Inspect the trial directory before retrying.')
  writeFileSync(join(output, 'audit-summary.md'), summary.join('\n\n') + '\n')
  writeFileSync(join(output, 'APPROVAL_CHECKLIST.md'), `# Human review\n\n${notice}\n\n- [ ] Confirm source digest, identity, licenses and scope.\n- [ ] Check schema, unit tests, probes and sample results.\n- [ ] Verify zero references and removal. Reject any failed trial.\n- [ ] Keep code isolated after review. Approval grants no installation or host execution.\n`)
  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = audit(JSON.parse(readFileSync(0, 'utf8')), process.cwd())
  console.log(JSON.stringify(report))
}
