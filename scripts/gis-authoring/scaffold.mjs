/** Deterministic Cordis starter and non-installable task manifests. */
import { globSync, readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import catalog from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import { checkSkill } from '../gis-skills/check-skills.mjs'
import { validateTask } from '../gis-pack/tasks.mjs'

const base = new URL('../../', import.meta.url)
const ids = new Set(catalog.entries.map(row => row.id))
if (!ids.size || ids.size !== catalog.entries.length) throw new Error('INVALID_GIS_CATALOG')
const reserved = new Set(catalog.entries.flatMap(row => [row.id, row.packageName, ...row.tools]))
for (const file of globSync('packages/*/*/package.json', { cwd: base })) {
  const { name } = JSON.parse(readFileSync(new URL(file, base)))
  reserved.add(name)
  reserved.add(name.replace(/^@deepseek-ai\/dsh-/u, ''))
}

const request = z.strictObject({
  id: z.string().max(48),
  requirement: z.string().trim().min(1).max(320).regex(/^[^\p{Cc}]+$/u),
  kind: z.enum(['js', 'ts', 'workbench']),
  profile: z.enum(['gis-core', 'gis-3d-survey', 'gis-terrain-hydro', 'gis-remote-sensing']).optional(),
  capabilities: z.array(z.enum(['workspace.discover', 'workspace.reference'])).min(1).max(2).optional(),
})

export const json = value => JSON.stringify(value, null, 2) + '\n'

function manifest({ id, requirement, profile = 'gis-core', capabilities }) {
  const tools = capabilities ?? (/引用|reference/iu.test(requirement)
    ? ['workspace.discover', 'workspace.reference'] : ['workspace.discover'])
  if (new Set(tools).size !== tools.length || !/清点|目录|列出|发现|盘点|引用|inventory|list|discover|reference/iu.test(requirement)) {
    throw new Error('UNSUPPORTED_TASK')
  }
  return validateTask({
    kind: 'task-manifest', installablePack: false, id, title: requirement, profile,
    pack: profile.replace(/^gis-/u, 'gis-pack-'), formatVersion: 3, manifestVersion: 5,
    skills: ['skill-geodata-intake'],
    steps: tools.map(tool => ({ tool, plugin: 'gis-data-workspace',
      action: tool === 'workspace.discover' ? 'List workspace entries' : 'Reference the sample GeoJSON file' })),
    artifacts: [{ format: 'JSON', content: 'Read-only workspace inventory or file references' }],
  })
}

function plugin(id, requirement, ts) {
  const box = /包围盒|外接矩形|边界框|范围|bbox|bounding box|extent/iu.test(requirement)
  const count = /计数|数量|点数|count/iu.test(requirement)
  if (!box && !count) throw new Error('UNSUPPORTED_OPERATION')
  const tool = id.replaceAll('-', '_') + '_points'
  const operation = box ? 'WGS84 point count and axis-aligned bounding box' : 'WGS84 point count'
  const entry = ts ? 'dist/index.js' : 'src/index.js'
  const input = { type: 'object', additionalProperties: false, required: ['points'],
    properties: { points: { type: 'array', items: { type: 'array', items: { type: 'number' } } } } }
  const output = { type: 'object', additionalProperties: false, required: box ? ['count', 'bbox'] : ['count'],
    properties: { count: { type: 'integer' }, ...box && { bbox: { type: 'array', items: { type: 'number' } } } } }
  const source = `export const name = '${id}'
export const inject = ['tools']
export const TOOL_ID = '${tool}'

export function summarize(points${ts ? ': number[][]' : ''}) {
  if (!Array.isArray(points) || !points.length || points.length > 4096) throw new RangeError('POINT_COUNT')
  for (const p of points) {
    if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)
      || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) throw new RangeError('WGS84_POINT')
  }
${box ? `  const x = points.map(p => p[0])
  const y = points.map(p => p[1])
  return { count: points.length, bbox: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] }`
    : '  return { count: points.length }'}
}

export function apply(ctx${ts ? ': { tools: { register(tool: object): void } }' : ''}) {
  ctx.tools.register({
    name: TOOL_ID, description: '${operation}. Supply 1 to 4096 longitude/latitude pairs in degrees.',
    parameters: ${JSON.stringify(input)},
    output: {
      schema: ${JSON.stringify(output)},
      render: (_args${ts ? ': unknown' : ''}, value${ts ? ': unknown' : ''}) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args${ts ? ': { points: number[][] }' : ''}) {
      if (Object.keys(args).some(key => key !== 'points')) throw new Error('UNKNOWN_FIELD')
      return summarize(args.points)
    },
  })
}
`
  return {
    'package.json': json({
      name: '@gis-user/' + id, version: '0.1.0', private: true, type: 'module', exports: './' + entry,
      engines: { node: '>=24.9', dsh: '0.2.2-rc.1' }, cordis: { name: id, inject: ['tools'] },
      dsh: { bundle: { patch: 'cordis.patch.yml' } },
    }),
    'cordis.patch.yml': `- id: ${id}\n  name: '@gis-user/${id}'\n`,
    'schema.json': json({ input, output }),
    ['src/index.' + (ts ? 'ts' : 'js')]: source,
    ...ts && { 'tsconfig.json': json({ compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext',
      types: [], rootDir: 'src', outDir: 'dist', noEmitOnError: true }, files: ['src/index.ts'] }) },
    'tests/sample.test.mjs': `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize } from '../${entry}'
test('WGS84 sample and bounds', () => {
  assert.deepEqual(summarize([[2, 4], [-1, 7]]), { count: 2${box ? ', bbox: [-1, 4, 2, 7]' : ''} })
  for (const invalid of [[], [[181, 0]], [[0, 91]], [[0, NaN]], [[1]], Array(4097).fill([1, 2])]) {
    assert.throws(() => summarize(invalid))
  }
})
`,
    'SKILL.md': `---
name: ${id}
description: ${operation}
---

# ${operation}

## Before the trial

Use ${tool} with a small WGS84 point set.
Confirm that coordinates are in degrees.
Longitude comes first, latitude second.
Do not infer a missing CRS or transform projected points.

## Input contract

Supply one points array with 1 to 4096 pairs.
Each pair contains two finite numbers.
Longitude must be between -180 and 180.
Latitude must be between -90 and 90.
Reject empty arrays, missing coordinates and extra dimensions.

## Readback

Try [[2, 4], [-1, 7]].
The expected count is two.
${box ? 'Expect [-1, 4, 2, 7] in west, south, east, north order.' : 'The count includes duplicate observations.'}
Bounds do not wrap the antimeridian.
Check that [[181, 0]] fails.

## Review

Use only the disposable trial runner.
Keep credentials and private data out of samples.
Review the audit digest and four isolation results.
Check that no registrations remain after disposal.
Do not install this package into a production profile.
`,
  }
}

/** @param raw Model-supplied brief. @returns Closed, reviewable source file map. */
export function scaffold(raw) {
  const parsed = request.safeParse(raw)
  if (!parsed.success) throw new Error('INVALID_OR_UNAPPROVED_REQUEST')
  const { id, requirement, kind, profile, capabilities } = parsed.data
  if (reserved.has(id) || !/^user-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)) {
    throw new Error('RESERVED_ID')
  }
  if (/earth[-_ ]?engine|mcp|gama|defer|写入|pnpm|install/iu.test(requirement)) throw new Error('UNAPPROVED_CAPABILITY')
  if (kind === 'workbench') return { 'task.json': json(manifest(parsed.data)) }
  if (profile || capabilities) throw new Error('INVALID_PLUGIN_OPTIONS')
  return plugin(id, requirement, kind === 'ts')
}

/** @param brief Original request. @param files In-memory candidate, never a caller-controlled path. */
export function validate(brief, files) {
  const expected = scaffold(brief)
  if (brief.kind === 'workbench') validateTask(JSON.parse(files['task.json']))
  else {
    const pkg = JSON.parse(files['package.json'])
    if (pkg.scripts || pkg.dependencies || pkg.devDependencies) throw new Error('INSTALL_FORBIDDEN')
    if (Object.values(files).some(text => /\bpnpm\s+add\b|node:(?!test|assert)|@deepseek-ai\/|plugin-manager|process\.|import\s*\(/u.test(text))) {
      throw new Error('HOST_ACCESS_FORBIDDEN')
    }
  }
  // Only reviewed templates can cross into the executable stage, including the tests.
  if (!isDeepStrictEqual(files, expected)) throw new Error('CONTRACT_MISMATCH')
  if (brief.kind !== 'workbench') checkSkill(files['SKILL.md'], brief.id)
}
