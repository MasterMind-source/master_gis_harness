/** DatasetProfile data admitted by this application and its Python worker. */
import { z } from 'zod'
import builtin from './backend-profile.json' with { type: 'json' }

const digest = z.string().regex(/^[a-f0-9]{64}$/u)

/** SHA-256 of the packaged backend-profile.json bytes. */
export const builtinProfileSha256 = '828a275ab56fa02d4407e67567bd51902d616897dd8d3b9e1f4b5abf12699dde'

/** Runtime versions, dataset fields and bounded worker limits for this application. */
export const profileSpec = z.strictObject({
  variant: z.literal(builtin.variant),
  python: z.literal(builtin.python),
  waveFile: z.string().regex(/^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}[A-Za-z0-9][A-Za-z0-9_.-]{0,96}\.txt$/u),
  waveSha256: digest,
  waveHeader: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ,._=:+-]{0,159}$/u),
  channels: z.number().int().min(6).max(1024),
  left: z.number().int().min(0).max(1023),
  right: z.number().int().min(0).max(1023),
  center: z.array(z.number().int().min(0).max(1023)).length(4),
  deleted: z.number().min(-1e38).max(-0.0001),
  minShoulder: z.number().positive().max(2),
  limits: z.strictObject({
    timeoutMs: z.number().int().min(1).max(builtin.limits.timeoutMs),
    cpuSeconds: z.number().int().min(1).max(builtin.limits.cpuSeconds),
    addressSpaceBytes: z.number().int().min(1).max(builtin.limits.addressSpaceBytes),
    maxInputBytes: z.number().int().min(1).max(builtin.limits.maxInputBytes),
  }),
}).refine(profile => profile.right < profile.channels
  && profile.center.every((band, index) => profile.left < band && band < profile.right
    && (index === 0 || band > (profile.center[index - 1] ?? profile.right))))
