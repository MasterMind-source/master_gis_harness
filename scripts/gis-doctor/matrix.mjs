/** Shared readiness and bounded JSON for the GIS environment doctor and launcher. */
import spec from './capability-spec.json' with { type: 'json' }

const { schemaVersion, capabilities: definitions } = spec
/** Maximum UTF-8 size of a Doctor report, including the output newline. */
export const DOCTOR_REPORT_LIMIT_BYTES = 64 * 1024
const brokerRecovery = 'See docs/gis/operations.zh.md#recover-broker-leases for offline broker-cli.ts inspection and recovery.'
const ociFailures = new Map([
  ['OCI_ENGINE_MISSING', 'The selected OCI engine is not installed.'],
  ['OCI_ENDPOINT_NOT_LOCAL', 'The selected engine does not use a local connection.'],
  ['OCI_ENDPOINT_UNAVAILABLE', 'The selected engine connection is unavailable.'],
  ['OCI_BINDING', 'The instance OCI engine binding could not be verified.'],
  ['OCI_DAEMON_UNAVAILABLE', 'The selected engine is not serving Linux containers.'],
  ['OCI_IMAGE_UNAVAILABLE', 'The approved CPU image is missing from the selected engine.'],
  ['OCI_IMAGE_MISMATCH', 'The local OCI image did not match the approved image.'],
  ['OCI_GDAL_PROJ_FAILED', 'The OCI worker failed its GDAL and PROJ smoke test.'],
  ['OCI_PROBE_TIMEOUT', 'The OCI probe exceeded its time budget.'],
  ['OCI_PROBE_CLEANUP_FAILED', 'The OCI probe could not confirm container cleanup.'],
])
const credentialStates = new Set(['configured', 'missing', 'backend-unavailable', 'verification-failed', 'invalid-input'])
const credentialBackends = new Set(['secret-service', 'keychain', 'credential-manager'])

/** @returns Whether the selected local engine and CPU image passed the offline worker probe. */
export function ociReady(engine, probe) {
  return probe?.engine === engine && probe.reason === null && probe.daemonReady === true
    && probe.imagePresent === true && probe.gdalProjReady === true
}

function entry(id, status, code, message, remediation) {
  const definition = definitions[id]
  return {
    status, affectedPacks: [...definition.affectedPacks], affectedTools: [...definition.affectedTools],
    reason: { code, message: message ?? definition.message },
    remediation: remediation ?? definition.remediation,
  }
}

function tier(id, ready, code, message, failure = 'blocked') {
  if (ready) return entry(id, 'ready', 'READY', 'The capability is available.', 'No action required.')
  return entry(id, failure, code, message)
}

function unselected(id) {
  return entry(id, 'blocked', 'PACK_NOT_SELECTED', 'A pack providing this capability is not selected.',
    'Select a pack listed for this capability and rerun Doctor.')
}

/** @returns Reportable OCI readiness for the selected engine without paths or raw probe text. */
export function ociCapability(engine, mode, probe) {
  const code = probe?.engine === engine && ociFailures.has(probe.reason) ? probe.reason
    : mode === 'native' ? 'OCI_NOT_PROBED' : 'OCI_PROBE_FAILED'
  const capability = tier('oci_sandbox', ociReady(engine, probe), code, ociFailures.get(code))
  if (code === 'OCI_PROBE_CLEANUP_FAILED') {
    capability.remediation = 'Inspect the selected engine and confirm probe container cleanup before retrying.'
  }
  return capability
}

/** @param {import('../../packages/gis/sandbox-runner/hardware/index.mjs').ResourceBrokerSummary} summary - Read-only Broker observation.
 * @returns Path-free Broker health. A failed read leaves lease counts unknown.
 */
export function projectBrokerSummary({ status, active, quarantined, availableRamMiB, lockedRamMiB, totalRamMiB, leases }) {
  let stale = 0
  let orphaned = 0
  for (const { health } of leases) {
    if (health === 'stale') stale++
    if (health === 'orphaned') orphaned++
  }
  return { status, active, quarantined, availableRamMiB, lockedRamMiB, totalRamMiB,
    stale: status === 'read_error' ? null : stale, orphaned: status === 'read_error' ? null : orphaned }
}

/** Project six capabilities from measured facts. Probe text, paths and device identities stay private.
 * @param facts - Observations for a single profile and its selected deployment.
 * @returns Versioned readiness, with a safe reason and remediation for every capability.
 */
export function capabilityMatrix({
  platform, mode, engine, packs, coreReady, cpuRuntimeReady, nativeSandboxReady, qgisReady, qgisExtrasReady = true,
  gpuReady, oci, authoringAuthorized = false, credential, broker,
}) {
  const sandboxReady = ociReady(engine, oci)
  const nativeAllowed = platform === 'linux' && mode === 'native'
  const workerReady = (nativeAllowed && nativeSandboxReady === true) || (mode === 'oci' && sandboxReady)
  const cpu = cpuRuntimeReady === true && workerReady
  const core = coreReady === true && cpu
  const matches = id => packs === undefined || definitions[id].affectedPacks.some(pack => packs.includes(pack))
  const devSelected = packs?.includes('gis-pack-geoai-dev') === true
  const allowedDev = devSelected && !packs.includes('gis-pack-workbench-all') && authoringAuthorized === true

  const brokerBlocked = broker?.availableRamMiB === 0
  const quarantineBlocked = brokerBlocked && broker.status === 'quarantine_blocked'
  const capabilities = {
    core_vector_table: brokerBlocked ? entry('core_vector_table', 'blocked',
      quarantineBlocked ? 'BROKER_QUARANTINED' : 'BROKER_EXHAUSTED',
      quarantineBlocked ? 'No Broker RAM is available and quarantined leases are holding capacity.'
        : 'No Broker RAM is available.',
      (quarantineBlocked ? '' : 'Wait for active work to release capacity. ') + brokerRecovery)
      : tier('core_vector_table', core, workerReady ? 'CORE_RUNTIME_UNAVAILABLE' : 'SANDBOX_UNAVAILABLE'),
    qgis_cartography: !matches('qgis_cartography') ? unselected('qgis_cartography')
      : tier('qgis_cartography', workerReady && qgisReady === true && qgisExtrasReady === true,
        qgisReady === true ? 'QGIS_VIEWER_UNAVAILABLE' : 'QGIS_RUNTIME_UNAVAILABLE', undefined,
        workerReady ? 'degraded' : 'blocked'),
    geoai_cpu: !matches('geoai_cpu') ? unselected('geoai_cpu')
      : tier('geoai_cpu', cpu, 'CPU_WORKER_UNAVAILABLE'),
    geoai_gpu: !matches('geoai_gpu') ? unselected('geoai_gpu')
      : tier('geoai_gpu', sandboxReady && mode === 'oci' && gpuReady === true,
        'GPU_WORKER_UNAVAILABLE', undefined, workerReady ? 'degraded' : 'blocked'),
    oci_sandbox: ociCapability(engine, mode, oci),
    dev_authoring: !devSelected ? unselected('dev_authoring')
      : tier('dev_authoring', allowedDev && cpu, allowedDev ? 'CPU_WORKER_UNAVAILABLE' : 'DEV_AUTHORIZATION_REQUIRED'),
  }
  const degraded = Object.entries(capabilities).some(([id, capability]) => id !== 'core_vector_table'
    && (id !== 'oci_sandbox' || mode === 'oci') && capability.status !== 'ready'
    && capability.reason.code !== 'PACK_NOT_SELECTED')
  return {
    schemaVersion, mode, engine, ...(packs === undefined ? {} : { packs: [...new Set(packs)].filter(pack => spec.packs.includes(pack)) }),
    ready: core && !brokerBlocked, degraded, capabilities,
    ...(broker && { broker }),
    ...(credentialStates.has(credential?.status) ? { credential: {
      status: credential.status,
      backend: credentialBackends.has(credential.backend) ? credential.backend : null,
    } } : {}),
  }
}

/** Bound a complete JSON report including the output newline. Drop detail as a unit before failing closed.
 * @param required - Schema version, profile readiness, capabilities and their reasons.
 * @param detail - Optional diagnostic fields owned by the producer.
 * @param expanded - Optional detailed versions of required fields with the same readiness values.
 * @returns The bounded report, with truncated set when optional detail was omitted.
 */
export function boundedProjection(required, detail = {}, expanded = {}) {
  const fits = value => Buffer.byteLength(JSON.stringify(value), 'utf8') + 1 <= DOCTOR_REPORT_LIMIT_BYTES
  const full = { ...required, ...detail, ...expanded }
  if (fits(full)) return full
  const reduced = { ...required, truncated: true }
  if (fits(reduced)) return reduced
  throw new Error('Doctor readiness exceeds the 64 KiB report limit.')
}
