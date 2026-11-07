/** Real native services; filesystem writes below are test fixture preparation only. */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import Sessions from '@deepseek-ai/dsh-session'
import Projections from '@deepseek-ai/dsh-session-projection'
import Policy from '@deepseek-ai/dsh-sandbox-policy'
import Fs from '@deepseek-ai/dsh-fs-sandbox'
import * as Plugin from '../lib/index.js'
export { assert, join, readFile, writeFile }
export const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export async function setup(mode = 'workspace-write', config = {}, Provider = Fs, mount = true) {
  const temporary = await mkdtemp(join(tmpdir(), 'workspace-case-'))
  const root = join(temporary, 'workspace'), outside = join(temporary, 'outside')
  const ctx = new Context()
  try {
    await mkdir(root); await mkdir(outside)
    await ctx.plugin(SystemPrompt); await ctx.plugin(Tools); await ctx.plugin(Native)
    await ctx.plugin(Sessions); await ctx.plugin(Projections); await ctx.plugin(Policy, { mode, workspaceRoot: root })
    await ctx.plugin(Provider, { cwd: root })
    const fiber = mount ? ctx.plugin(Plugin, { maxEntries: 2, ...config }) : undefined; if (fiber) await fiber
    const session = ctx.sessions.create(undefined, { meta: { cwd: root } })
    const agent = { id: session.id, session, ctx }
    let ordinal = 0
    const call = async (name, args, options = {}) => {
      const result = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `workspace-${++ordinal}`, name: `workspace.${name}`, arguments: JSON.stringify(args) }], signal: options.signal ?? new AbortController().signal, agent: Object.hasOwn(options, 'agent') ? options.agent : agent })
      return result.results[0].result
    }
    const files = async () => {
      await copyFile(new URL('./data/featurecollection_point.json', import.meta.url), join(root, 'points.geojson'))
      await copyFile(new URL('./data/byte.tif', import.meta.url), join(root, 'elevation.tif'))
    }
    return { ctx, root, outside, temporary, fiber, session, agent, call, files, async cleanup() { await ctx.fiber.dispose(); await rm(temporary, { recursive: true, force: true }) } }
  } catch (error) { await ctx.fiber.dispose(); await rm(temporary, { recursive: true, force: true }); throw error }
}
export function ok(result) { assert.equal(result.isError, false, JSON.stringify(result)); return result.value }
export function failure(result, code) { assert.equal(result.isError, true, JSON.stringify(result)); if (code) assert.match(JSON.stringify(result), new RegExp(code)); return result }
export async function evidence(name, data) { if (process.env.WORKSPACE_EVIDENCE) await writeFile(join(process.env.WORKSPACE_EVIDENCE, name), JSON.stringify(data, null, 2) + String.fromCharCode(10)) }
