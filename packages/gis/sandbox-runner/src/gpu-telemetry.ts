/** Bounded, read-only device measurements for admission and post-exit verification. */
import { execFileSync } from 'node:child_process'

/** Host observation for exactly one device. All memory measurements are in MiB. */
export interface GpuDeviceTelemetry {
  uuid: string
  computePids: number[]
  usedVramMiB: number
  totalVramMiB: number
  probedAt: string
}

/** A trusted adapter must take a fresh sample or throw within its deadline. */
export type GpuDeviceTelemetryProbe = (uuid: string) => GpuDeviceTelemetry

function query(fields: string, uuid?: string) {
  const args = [fields, '--format=csv,noheader,nounits']
  if (uuid) args.push('--id=' + uuid)
  return execFileSync('nvidia-smi', args, {
    timeout: 5000, killSignal: 'SIGKILL', windowsHide: true, encoding: 'utf8',
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}

const deviceId = /^GPU-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u

/** @returns Physical NVIDIA UUIDs in driver order, without starting a CUDA context. */
export function nvidiaDeviceUuids(): string[] {
  return query('--query-gpu=uuid').split(/\r?\n/u).filter(uuid => deviceId.test(uuid))
}

/**
 * Query the NVIDIA driver for a single physical device without starting a compute context.
 * @param uuid - Full NVIDIA device UUID.
 * @returns Live device memory and compute PIDs. Missing or ambiguous driver data fails closed.
 */
export function probeGpuDeviceTelemetry(uuid: string): GpuDeviceTelemetry {
  if (!deviceId.test(uuid)) throw new Error('Expected a complete NVIDIA GPU UUID.')
  const memory = query('--query-gpu=uuid,memory.used,memory.total', uuid)
  const [identity, used, total, ...extra] = memory.split(',').map(field => field.trim())
  if (identity !== uuid || extra.length || !used || !total || !/^\d+$/u.test(used) || !/^\d+$/u.test(total)
    || !Number.isSafeInteger(+total) || +total <= 0 || +used > +total) throw new Error('Invalid NVIDIA memory report.')
  const apps = query('--query-compute-apps=gpu_uuid,pid', uuid)
  const computePids = apps ? apps.split(/\r?\n/u).map((row) => {
    const [id, pid, ...rest] = row.split(',').map(field => field.trim())
    if (id !== uuid || rest.length || !pid || !/^[1-9]\d*$/u.test(pid) || !Number.isSafeInteger(+pid)) {
      throw new Error('Invalid NVIDIA process report.')
    }
    return +pid
  }) : []
  return { uuid, computePids, usedVramMiB: +used, totalVramMiB: +total, probedAt: new Date().toISOString() }
}
