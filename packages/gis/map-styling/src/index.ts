/** Native publication of reusable zonal map styles. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool, type InferArgs } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { registerStyleTools, type StyleRuntime } from './style-tools.ts'

export { CartographyError, cartographyReceipt, cartographyReceiptFields, cartographyRequiresInspection, cartographyXmlPolicy,
  parseCartographyReply, prepareCartographyOutput, runCartographyJob, validateCartographyRuntime } from './cartography.ts'
export type { CartographyRuntime } from './cartography.ts'
export { compileStyle, layerStyleSchema } from './style-spec.ts'
export type { LayerStyle } from './style-spec.ts'
export type { StyleRuntime } from './style-tools.ts'

export const name = 'dsh-gis-map-styling'
export const inject = ['tools', 'sandboxPolicy']
/** Canonical writable workspace roots on Linux. */
export interface Config {
  /** Session workspaces must be inside these absolute directories. */
  trustedRoots: string[]
  /** Opt in to the sandboxed QML and SLD tools. */
  cartography?: StyleRuntime | false
}
export const Config: z<Config> = z.object({
  trustedRoots: z.array(z.string()).required(),
  cartography: z.union([false, z.object({
    python: z.string(), qgisPrefix: z.string().required(), qgisVersion: z.string().required(),
    timeoutMs: z.number().required(), memoryBytes: z.number().required(),
    maxOutputBytes: z.number().required(), registryRoot: z.string(),
  })]),
})

const text = { type: 'string', required: true } as const
const swatch = {
  type: 'object', additionalProperties: false, properties: { label: text, color: text },
} as const
const parameters = {
  schemaVersion: { type: 'integer', enum: [1, 2], description: 'Omit for v1. Use 2 for Unicode, white and left-closed classes.' },
  classCodes: { type: 'array', items: { type: 'integer' }, description: 'v2 only. Unique integer raster codes (1–65535) in legend order. Defaults to 1 through N.' },
  upperBounds: {
    type: 'array', items: { type: 'number' }, required: true,
    description: 'Increasing finite thresholds. Equality stays below in v1 (1–3 bounds) and goes above in v2 (1–7 bounds, final class ≥ last threshold).',
  },
  classes: {
    type: 'array', items: swatch, required: true,
    description: 'One more class than thresholds. Distinct labels and #RRGGBB colors. v2 labels can include Chinese, units, area and percent.',
  },
  noData: { ...swatch, required: true, description: 'NoData swatch. Use white for blank v2 background.' },
  output: { ...text, description: 'New .json file. v1 uses an ASCII filename at workspace root. v2 accepts Unicode paths under existing workspace directories.' },
} as const
const output = {
  type: 'object', additionalProperties: false, properties: {
    success: { type: 'boolean', const: true, required: true },
    tool: { ...text, const: 'map.create_style' }, sessionId: text, callId: text,
    pluginVersion: { ...text, const: '1.0.0' },
    output: { type: 'object', additionalProperties: false, required: true, properties: {
      path: text, sha256: text, sizeBytes: { type: 'integer', required: true },
      mediaType: { ...text, const: 'application/json' },
    } },
    qc: { type: 'object', additionalProperties: false, required: true, properties: {
      status: { ...text, const: 'PASSED' }, readbackPassed: { type: 'boolean', const: true, required: true },
    } },
    execution: { type: 'object', additionalProperties: false, required: true, properties: {
      state: { ...text, const: 'completed' },
    } },
  },
} as const

function fail(code: string, message: string): never {
  throw Object.assign(new Error(`GIS_STYLE_${code}: ${message}`), { code: `GIS_STYLE_${code}` })
}

function canonicalStyle({ schemaVersion = 1, classCodes, upperBounds, classes, noData }: InferArgs<typeof parameters>) {
  const thematic = schemaVersion === 2
  if (!thematic && (!Object.is(schemaVersion, 1) || classCodes !== undefined)) fail('VERSION', 'Use v2 for class codes')
  let previous = -Infinity
  if (upperBounds.length < 1 || upperBounds.length > (thematic ? 7 : 3) || classes.length !== upperBounds.length + 1) {
    fail('BOUNDS', 'Use 2–4 classes in v1 or 2–8 in v2 with one fewer threshold')
  }
  for (const bound of upperBounds) {
    if (!Number.isFinite(bound) || bound <= previous) fail('BOUNDS', 'Use finite, strictly increasing bounds')
    previous = bound
  }
  const labels = new Set<string>()
  const colors = new Set<string>()
  const normalize = ({ label, color }: { label: string; color: string }) => {
    const hex = color.toLowerCase()
    const printable = thematic ? /^[^\p{C}\p{Zl}\p{Zp}]{1,64}$/u : /^[\x20-\x7e]{1,24}$/
    if (label !== label.trim() || !printable.test(label) || labels.has(label)) {
      fail('LABEL', 'Use unique trimmed labels up to 24 printable ASCII characters in v1 or 64 printable characters in v2')
    }
    if (!/^#[a-f0-9]{6}$/.test(hex) || (!thematic && hex === '#ffffff') || colors.has(hex)) {
      fail('COLOR', 'Use distinct #RRGGBB colors. White requires v2')
    }
    labels.add(label)
    colors.add(hex)
    return { label, color: hex }
  }
  const style = { schemaVersion, upperBounds, classes: classes.map(normalize), noData: normalize(noData) }
  if (!thematic) return style
  const codes = classCodes ?? classes.map((_, i) => i + 1)
  if (codes.length !== classes.length || new Set(codes).size !== codes.length
    || codes.some(code => !Number.isInteger(code) || code < 1 || code > 65535)) {
    fail('CODES', 'Provide one unique positive UInt16 code per class')
  }
  return { ...style, classCodes: codes }
}

async function publish(cwd: string, filename: string, bytes: Buffer, signal: AbortSignal): Promise<void> {
  const directory = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const pinned = `/proc/self/fd/${directory.fd}`
  let staging: string | undefined
  let staged: string | undefined
  try {
    if (await realpath(pinned) !== cwd) fail('PATH', 'Workspace location changed')
    staging = await mkdtemp(join(pinned, '.gis-style-'))
    staged = join(staging, 'style.json')
    const held = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try { await held.writeFile(bytes); await held.sync() } finally { await held.close() }
    if (await realpath(pinned) !== cwd) fail('PATH', 'Workspace moved before publication')
    signal.throwIfAborted()
    const destination = join(pinned, filename)
    try { await link(staged, destination) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('OUTPUT_EXISTS', 'Choose a new style name')
      throw error
    }
    const published = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await published.stat()
      const observed = Buffer.alloc(bytes.length)
      if (!stat.isFile() || stat.size !== bytes.length
        || (await published.read(observed, 0, bytes.length, 0)).bytesRead !== bytes.length
        || !observed.equals(bytes) || (await published.stat()).size !== bytes.length
        || await realpath(pinned) !== cwd) fail('QC', 'Published style could not be verified')
    } finally { await published.close() }
  } finally {
    if (staged) await unlink(staged).catch(() => {})
    if (staging) await rmdir(staging).catch(() => {})
    await directory.close()
  }
}

/** @param ctx - native providers. @param config - authorized workspace roots. */
export function apply(ctx: Context, config: Config): void {
  const roots = [...config.trustedRoots]
  if (process.platform !== 'linux' || !roots.length
    || roots.some(root => !isAbsolute(root) || root === sep || resolve(root) !== root || root.includes('\0'))) {
    fail('CONFIG', 'Configure canonical workspace roots on Linux')
  }
  if (config.cartography) registerStyleTools(ctx, config.cartography, roots)
  const lifetime = new AbortController()
  const active = new Set<Promise<void>>()
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: 'map.create_style',
      description: 'Write a reusable v1 zonal or v2 thematic JSON style with explicit thresholds, colors and legend labels.',
      parameters,
      output: { schema: output, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd || session.id !== exec.agent.id) fail('WORKSPACE', 'An authenticated Session workspace is required')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd
          || !isAbsolute(cwd) || resolve(cwd) !== cwd || !roots.some(root => cwd === root || cwd.startsWith(root + sep))) {
          fail('PATH', 'Session workspace is outside the configured writable roots')
        }
        if (args.schemaVersion === 2) {
          if (args.output.length > 1024 || !args.output.endsWith('.json') || basename(args.output) === '.json'
            || /[\\:|\p{C}]/u.test(args.output)
            || args.output.split('/').some(part => !part || part === '.' || part === '..' || Buffer.byteLength(part) > 255)) {
            fail('PATH', 'Use a workspace-relative .json file in an existing directory')
          }
        } else if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,120}\.json$/.test(args.output)) {
          fail('PATH', 'Use a new ASCII .json filename')
        }
        const bytes = Buffer.from(JSON.stringify(canonicalStyle(args)) + '\n')
        const signal = AbortSignal.any([exec.signal, lifetime.signal])
        signal.throwIfAborted()
        const pending = publish(join(cwd, dirname(args.output)), basename(args.output), bytes, signal)
        active.add(pending)
        try { await pending } finally { active.delete(pending) }
        return {
          success: true, tool: 'map.create_style', sessionId: session.id, callId: exec.callId, pluginVersion: '1.0.0',
          output: { path: args.output, sha256: createHash('sha256').update(bytes).digest('hex'),
            sizeBytes: bytes.length, mediaType: 'application/json' },
          qc: { status: 'PASSED', readbackPassed: true }, execution: { state: 'completed' },
        } as const
      },
    }))
    return async () => { unregister(); lifetime.abort(); await Promise.allSettled([...active]) }
  })
}
