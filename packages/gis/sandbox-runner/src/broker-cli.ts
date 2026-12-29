/** Offline operator entry point for inspecting and recovering one GIS resource lease. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statfsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  canonicalDockerSocket, inspectResourceBroker, matchesOciRecoveryTarget, needsRuntimeEvidence, recoverResourceLease,
  type ActiveLease, type LeaseRuntime, type RecoveryChecks, type RecoveryEvidence,
} from './resource-broker.ts'

const usage = `Usage: broker [inspect] [--db PATH] [--json]
       broker quarantine|settle --db PATH --lease ID --confirm TOKEN [--json] EVIDENCE

Inspect prints a confirmation token for each outstanding lease. Inspect again before
each transition. Recovery requires Linux and an explicit database path.

Required evidence for both transitions:
  --maintenance-evidence REF   Verify all sharing instances are stopped and restart
                               is inhibited. Keep that fence in place through commit.
  --exit-source supervisor|process-group|sandbox|execution-log  --exit-evidence REF
  --cleanup-evidence REF       Independent confirmation of completed scratch cleanup.

For uncertain publication:
  --publication published|not-published|not-applicable  --publish-evidence REF

For leases without recorded isolation or recovery targets:
  --runtime-evidence REF       Identify the run's isolation and any missing targets.
  --runtime host|L1_BWRAP|L1_OCI --cgroup-mode used|none if isolation was unrecorded.

Use the exact recorded targets, including those bound at quarantine.
Verify unrecorded targets against the launch record:
  OCI:    --oci-engine podman|docker --container FULL_ID_OR_EXACT_NAME
          Docker also requires --oci-socket PATH for the run's local Unix socket.
  Cgroup: --cgroup-path PATH for the exact cgroup v2 subtree used by the run.
  GPU:    The broker collects live UUID-scoped telemetry.
`

const valueFlags = [
  'db', 'lease', 'confirm', 'maintenance-evidence', 'exit-source', 'exit-evidence', 'cleanup-evidence',
  'publication', 'publish-evidence', 'runtime', 'cgroup-mode', 'runtime-evidence',
  'oci-engine', 'oci-socket', 'container', 'cgroup-path',
] as const

type ValueFlag = typeof valueFlags[number]
type Values = Partial<Record<ValueFlag, string>>
type Inspection = NonNullable<ReturnType<typeof inspectResourceBroker>>
type Snapshot = Inspection & { identity: NonNullable<Inspection['identity']> }

class CliError extends Error {
  constructor(readonly code: string, message: string, cause?: unknown) {
    super(message, { cause })
  }
}

function requireValue(values: Values, flag: ValueFlag) {
  const value = values[flag]
  if (!value?.trim()) throw new CliError('USAGE', `Supply --${flag}. See --help.`)
  return value
}

function select<const T extends string>(values: Values, flag: ValueFlag, allowed: readonly T[]) {
  const selected = requireValue(values, flag)
  const value = allowed.find(item => item === selected)
  if (!value) throw new CliError('USAGE', `Use ${allowed.join(' or ')} for --${flag}.`)
  return value
}

function confirmation({ path, identity }: Snapshot, { health: _health, ...lease }: ActiveLease) {
  return createHash('sha256').update(JSON.stringify({ path, identity, lease })).digest('hex')
}

function recordedRuntime(lease: Readonly<ActiveLease>): LeaseRuntime | undefined {
  if (lease.runtime) return lease.runtime
  const details = lease.quarantineDetails
  if (lease.quarantineReason !== 'OWNER_LOST' || !details || !('runtime' in details)) return undefined
  const runtime = details.runtime
  if (runtime && typeof runtime === 'object' && 'mode' in runtime && 'cgroup' in runtime
    && (runtime.mode === 'host' || runtime.mode === 'L1_BWRAP' || runtime.mode === 'L1_OCI')
    && typeof runtime.cgroup === 'boolean') return { mode: runtime.mode, cgroup: runtime.cgroup }
  return undefined
}

function showSnapshot(snapshot: Snapshot, json: boolean) {
  const leases = snapshot.leases.map((lease) => {
    const runtime = recordedRuntime(lease)
    const checks = ['DB/WAL and lease identity', 'stopped instances and restart fence', 'independent exit and scratch cleanup']
    if (!runtime || needsRuntimeEvidence(lease, runtime)) checks.push('evidence of actual isolation and any unrecorded targets')
    if (runtime?.mode === 'L1_OCI') checks.push('target OCI container absent')
    if (runtime?.cgroup) checks.push('target cgroup empty or absent')
    if (lease.gpuDeviceUuid) checks.push('live GPU telemetry')
    if (lease.quarantineReason === 'PUBLICATION_UNKNOWN' || lease.quarantineReason === 'OUTCOME_UNKNOWN') {
      checks.push('publication disposition and evidence')
    }
    return { ...lease, confirmation: confirmation(snapshot, lease), checks }
  })
  if (json) {
    console.log(JSON.stringify({ ...snapshot, leases }, null, 2))
    return
  }
  const { path, identity, available, total } = snapshot
  console.log(`Broker ${path}\nDB identity ${JSON.stringify(identity.db)}\nWAL identity ${JSON.stringify(identity.wal)}`)
  console.log(`Available ${available.ramMiB} / ${total.ramMiB} MiB RAM, ${available.cpuThreads} / ${total.cpuThreads} CPU threads`)
  if (!leases.length) console.log('No outstanding leases.')
  for (const lease of leases) {
    console.log(`${lease.state} ${lease.leaseId} generation ${lease.leaseGeneration} (${lease.health})${lease.quarantineReason ? ` ${lease.quarantineReason}` : ''}`)
    console.log(`  RAM ${lease.ramMiB} MiB, owner PID ${lease.ownerPid}, run ${JSON.stringify(lease.runId)}, heartbeat ${lease.heartbeatAt}`)
    console.log(`  Owner start ${JSON.stringify(lease.ownerStart)}, isolation ${JSON.stringify(lease.runtime)}, GPU ${lease.gpuDeviceUuid ?? 'none'}`)
    if (lease.ociContainerId) console.log(`  Container ${JSON.stringify(lease.ociContainerId)}`)
    if (lease.ociEngine) console.log(`  OCI engine ${lease.ociEngine}${lease.dockerSocket ? ` at ${JSON.stringify(lease.dockerSocket)}` : ''}`)
    if (lease.cgroupPath) console.log(`  Cgroup ${JSON.stringify(lease.cgroupPath)}`)
    console.log(`  Recovery checks ${lease.checks.join(', ')}`)
    console.log(`  Confirm with --lease ${lease.leaseId} --confirm ${lease.confirmation}`)
  }
}

function recoveryTarget(values: Values, flag: 'container' | 'cgroup-path', recorded: string | null) {
  const target = requireValue(values, flag)
  if (recorded !== null && target !== recorded) {
    throw new CliError('RUNTIME_CHECK_FAILED', `Use the exact recorded --${flag} from broker inspect.`)
  }
  return target
}

function checkContainer(values: Values, container: string) {
  const engine = select(values, 'oci-engine', ['podman', 'docker'])
  if (!/^[a-zA-Z0-9][\w.-]{0,127}$/u.test(container)) {
    throw new CliError('USAGE', 'Use the full container ID or exact container name from the launch record.')
  }
  const socket = engine === 'docker' ? requireValue(values, 'oci-socket') : undefined
  if (socket !== undefined && (!isAbsolute(socket) || !statSync(socket, { throwIfNoEntry: false })?.isSocket())) {
    throw new CliError('RUNTIME_CHECK_FAILED', 'Use the local Docker Unix socket from the launch record.')
  }
  const local = socket ? `--host=unix://${socket}` : '--remote=false'
  const filter = /^[a-f0-9]{64}$/u.test(container) ? `id=${container}` : `name=^/?${container.replaceAll('.', '\\.')}$`
  let found
  try {
    const { HOME, PATH, XDG_RUNTIME_DIR, XDG_CONFIG_HOME, XDG_DATA_HOME } = process.env
    found = execFileSync(engine, [local, 'container', 'ls', '--all', '--quiet', '--no-trunc', '--filter', filter], {
      encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 8192,
      env: { HOME, PATH, XDG_RUNTIME_DIR, XDG_CONFIG_HOME, XDG_DATA_HOME, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch (error) {
    throw new CliError('RUNTIME_CHECK_FAILED', `Could not query the local ${engine} for container ${container}.`, error)
  }
  if (found) throw new CliError('RUNTIME_CHECK_FAILED', `The target container ${container} still exists.`)
  return `${engine} ${socket ?? 'local storage'}: no container matched ${filter}`
}

function checkCgroup(path: string) {
  const root = '/sys/fs/cgroup'
  const directory = resolve(path)
  if (!isAbsolute(path) || !directory.startsWith(`${root}/`) || statfsSync(root).type !== 0x63677270) {
    throw new CliError('RUNTIME_CHECK_FAILED', 'Use the exact recorded subtree under the cgroup v2 mount /sys/fs/cgroup.')
  }
  try {
    const events = readFileSync(`${directory}/cgroup.events`, 'utf8')
    if (/^populated 0$/mu.test(events)) return `${directory}/cgroup.events: populated 0`
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT'
      && !statSync(directory, { throwIfNoEntry: false })) return `${directory}: cgroup absent`
    throw new CliError('RUNTIME_CHECK_FAILED', `Could not verify ${directory}/cgroup.events.`, error)
  }
  throw new CliError('RUNTIME_CHECK_FAILED', `Could not confirm an empty cgroup at ${directory}.`)
}

function checkOciTarget(values: Values, lease: Readonly<ActiveLease>) {
  const ociContainerId = recoveryTarget(values, 'container', lease.ociContainerId)
  const ociEngine = select(values, 'oci-engine', ['podman', 'docker'])
  const dockerSocket = ociEngine === 'docker' ? canonicalDockerSocket(requireValue(values, 'oci-socket')) : undefined
  if (ociEngine === 'docker' && dockerSocket === undefined) {
    throw new CliError('RUNTIME_CHECK_FAILED', 'Use the local Docker Unix socket from the launch record.')
  }
  if (!matchesOciRecoveryTarget(lease, ociEngine, dockerSocket)) {
    throw new CliError('RUNTIME_CHECK_FAILED', 'Use the recorded OCI engine and Docker socket from broker inspect. Settlement requires a complete quarantine target.')
  }
  const probeValues: Values = { 'oci-engine': ociEngine, ...dockerSocket !== undefined && { 'oci-socket': dockerSocket } }
  return {
    ociContainerId, ociEngine, dockerSocket,
    containerAbsent: checkContainer(probeValues, ociContainerId),
  }
}

function recoveryChecks(values: Values): RecoveryChecks {
  const maintenance = requireValue(values, 'maintenance-evidence')
  const operatorEvidence: Pick<RecoveryEvidence, 'exit' | 'cleanup' | 'publication'> = {
    exit: {
      source: select(values, 'exit-source', ['supervisor', 'process-group', 'sandbox', 'execution-log']),
      evidence: requireValue(values, 'exit-evidence'),
    },
    cleanup: requireValue(values, 'cleanup-evidence'),
    ...(values.publication !== undefined || values['publish-evidence'] !== undefined) && {
      publication: {
        disposition: select(values, 'publication', ['published', 'not-published', 'not-applicable']),
        evidence: requireValue(values, 'publish-evidence'),
      },
    },
  }
  return {
    instances: () => ({ stopped: true, restartBlocked: true, evidence: maintenance }),
    verify(lease: Readonly<ActiveLease>): RecoveryEvidence {
      const { leaseId, leaseGeneration, runId } = lease
      const runtime = recordedRuntime(lease) ?? {
        mode: select(values, 'runtime', ['host', 'L1_BWRAP', 'L1_OCI']),
        cgroup: select(values, 'cgroup-mode', ['used', 'none']) === 'used',
      }
      const runtimeEvidence = needsRuntimeEvidence(lease, runtime) ? requireValue(values, 'runtime-evidence') : undefined
      const cgroup = runtime.cgroup ? recoveryTarget(values, 'cgroup-path', lease.cgroupPath) : undefined
      return {
        ...operatorEvidence, leaseId, leaseGeneration, runId, runtime, runtimeEvidence,
        ...runtime.mode === 'L1_OCI' && checkOciTarget(values, lease),
        ...cgroup !== undefined && { cgroupPath: cgroup, cgroupEmpty: checkCgroup(cgroup) },
      }
    },
  }
}

function main() {
  const stringOptions = Object.fromEntries(
    valueFlags.map(flag => [flag, { type: 'string' }]),
  ) as Record<ValueFlag, { type: 'string' }>
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    ...stringOptions,
    json: { type: 'boolean' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log(usage.trimEnd())
    return
  }
  const [action = 'inspect'] = positionals
  if (positionals.length > 1 || (action !== 'inspect' && action !== 'quarantine' && action !== 'settle')) {
    throw new CliError('USAGE', 'Choose inspect, quarantine or settle. See --help.')
  }
  const flags: Values = values
  if (action === 'inspect' && valueFlags.some(flag => flag !== 'db' && flags[flag] !== undefined)) {
    throw new CliError('USAGE', 'Use only --db or --json with inspect.')
  }
  const db = action === 'inspect' && flags.db === undefined ? undefined : resolve(requireValue(flags, 'db'))
  const inspected = inspectResourceBroker(db)
  if (!inspected) throw new CliError('BROKER_NOT_FOUND', 'Broker database is absent. Check the configured location or supply --db.')
  if (!inspected.identity) throw new CliError('BROKER_IDENTITY_UNAVAILABLE', 'This platform does not supply the POSIX identities used by the broker CLI.')
  const snapshot = { ...inspected, identity: inspected.identity }
  if (action === 'inspect') {
    showSnapshot(snapshot, Boolean(values.json))
    return
  }
  const id = requireValue(flags, 'lease')
  const token = requireValue(flags, 'confirm')
  const lease = snapshot.leases.find(row => row.leaseId === id)
  if (!lease || token !== confirmation(snapshot, lease)) {
    throw new CliError('STALE_CONFIRMATION', 'Inspect this database again and confirm its current lease token.')
  }
  const checks = recoveryChecks(flags)
  if (!values.json) {
    console.error(`Confirmed ${action} for ${lease.state} lease ${id} generation ${lease.leaseGeneration}`)
  }
  const result = recoverResourceLease({ path: snapshot.path, identity: snapshot.identity, lease, action }, checks)
  if (values.json) console.log(JSON.stringify({ leaseId: id, ...result }))
  else console.log(`${id} ${result.state} (recovery audit ${result.recoveryId})`)
}

if (import.meta.main) {
  try {
    main()
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'BROKER_CLI_FAILED'
    const message = error instanceof Error ? error.message : 'Broker operation failed.'
    console.error(JSON.stringify({ code, message }))
    process.exitCode = 1
  }
}
