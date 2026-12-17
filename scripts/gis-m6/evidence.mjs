/** Shared filesystem and native host setup for offline Step 13 acceptance. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const root = fileURLToPath(new URL('../../', import.meta.url))
export const experiments = resolve(root, '../master_gis_experiments')
export const output = join(experiments, 'm6/step13-product')
mkdirSync(output, { recursive: true })
assert(relative(root, realpathSync(output)).startsWith('../'), 'Evidence must be outside the checkout')
export const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex')
export const read = file => JSON.parse(readFileSync(file, 'utf8'))
export const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
export const cloud = Object.fromEntries(['gis-ext-earth-engine', 'gis-ext-ogc-processes']
  .map(id => [id, { status: 'DEFERRED_BY_USER', label: '云端暂缓' }]))

export function command(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 120_000, ...options })
  return { program, args, exitCode: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error?.code }
}

export function python(script, args) {
  const result = command('/usr/bin/python3', ['-I', '-B', join(root, 'scripts/gis-m6', script), ...args])
  assert.equal(result.exitCode, 0, JSON.stringify(result))
  return result.stdout
}

export async function nativeHost(lane, workspaceRoot) {
  const base = join(root, 'packages')
  const packages = new Map()
  for (const group of readdirSync(base, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
    for (const pkg of readdirSync(join(base, group.name), { withFileTypes: true }).filter(entry => entry.isDirectory())) {
      const dir = join(base, group.name, pkg.name)
      try {
        const manifest = read(join(dir, 'package.json'))
        if (manifest.main) packages.set(manifest.name, pathToFileURL(join(dir, manifest.main)).href)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return next(packages.get(specifier) ?? specifier, context)
    },
  })
  const profile = join(lane, 'profile.json')
  const entries = ['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native', 'subprocess-local']
    .map(id => ({ id, name: '@deepseek-ai/dsh-' + id }))
  entries.push({ id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy',
    config: { mode: 'workspace-write', workspaceRoot } })
  save(profile, entries)
  const { boot } = await import('@deepseek-ai/dsh-app-boot')
  const ctx = await boot('gis-m6', profile, undefined, undefined, pathToFileURL(lane + '/').href)
  const session = ctx.sessions.create('m6', { meta: { cwd: workspaceRoot } })
  const agent = { id: session.id, session, ctx }
  const children = []
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn = spec => {
    const handle = spawn(spec)
    children.push({ executable: spec.argv[0], handle })
    return handle
  }
  let sequence = 0
  return {
    async apply(id, config) {
      const plugin = await import('@deepseek-ai/dsh-gis-' + id)
      await plugin.apply(ctx, { workspaceRoot, ...config })
    },
    tools: () => ctx.tools.schemas().map(tool => tool.name),
    async call(name, args) {
      const reply = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(90_000), calls: [
        { type: 'tool-call', id: 'm6-' + ++sequence, name, arguments: JSON.stringify(args) },
      ] })
      assert.equal(reply.results.length, 1)
      return reply.results[0].result
    },
    async exits(from = 0) {
      return Promise.all(children.slice(from).map(async ({ executable, handle }) => ({
        executable, exited: await handle.waitForExit(AbortSignal.timeout(5000)),
      })))
    },
    childCount: () => children.length,
    async close() {
      try { await ctx.fiber.dispose() } finally { hooks.deregister() }
    },
  }
}

export function asset(workspace, path) {
  return { path, sha256: sha(join(workspace, path)) }
}

export function declaration(workspace, path, value) {
  mkdirSync(dirname(join(workspace, path)), { recursive: true })
  save(join(workspace, path), value)
  return asset(workspace, path)
}
