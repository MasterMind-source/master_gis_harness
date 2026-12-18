/** Register standard GIS skill directories at bundled precedence. */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { BUNDLED_SKILL_RANK, type SkillCandidate } from '@deepseek-ai/dsh-skill'
import z from '@deepseek-ai/schemastery'
import { parse } from 'yaml'

/** Profile-scoped registration of installed GIS skills. */
export interface Config {
  /** Root directory of the available skills. */
  skillsRoot?: string
  /** Directory holding the selected profile. */
  profileDirectory?: string
  /** Entries explicitly permitted for this deployment. */
  allowlist: string[]
}

/** Deployment directory and Profile allowlist. */
export const Config: z<Config> = z.object({
  skillsRoot: z.string().min(1),
  profileDirectory: z.string().min(1),
  allowlist: z.array(z.string().pattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)).required(),
})

export const name = 'skill-gis-bundled'
export const inject = ['skills']

function splitSkill(raw: string, path: string): { metadata: Record<string, unknown>; content: string } {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  const metadata: unknown = frontmatter?.[1] === undefined ? undefined : parse(frontmatter[1])
  if (!frontmatter || typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    throw new Error(`Invalid GIS Skill frontmatter: ${path}`)
  }
  return { metadata: { ...metadata }, content: raw.slice(frontmatter[0].length).trim() }
}

/**
 * Register only installed directories admitted by the Profile.
 * @param ctx - Profile context carrying the scoped Skill registry.
 * @param config - Profile allowlist and optional absolute Skill directory.
 */
export function apply(ctx: Context, config: Config): void {
  const installed = config.profileDirectory === undefined ? undefined : join(config.profileDirectory, 'skills')
  const root = config.skillsRoot ?? (installed !== undefined && existsSync(installed)
    ? installed : fileURLToPath(new URL('../../../../skills/', import.meta.url)))
  if (!isAbsolute(root)) throw new Error('skill-gis-bundled requires an absolute skillsRoot')
  const allowed = new Set(config.allowlist)
  const candidates: SkillCandidate[] = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && allowed.has(entry.name))
    .map((entry) => {
      const directory = join(root, entry.name)
      const path = join(directory, 'SKILL.md')
      const { metadata } = splitSkill(readFileSync(path, 'utf8'), path)
      const { description, 'disable-model-invocation': disabled, 'user-invocable': user } = metadata
      if (metadata.name !== entry.name || typeof description !== 'string' || description.trim().length === 0
        || (disabled !== undefined && typeof disabled !== 'boolean')
        || (user !== undefined && typeof user !== 'boolean')
        || (disabled === true && user !== true)) {
        throw new Error(`Invalid GIS Skill metadata: ${path}`)
      }
      return {
        name: entry.name, description,
        invocation: { modelInvocable: disabled !== true, userInvocable: user !== false },
        provider: name, source: 'bundled', rank: BUNDLED_SKILL_RANK,
        resourceBase: { kind: 'directory', path: directory }, locator: path,
      }
    })

  ctx.skills.registerProvider(() => ({
    name,
    list: () => Promise.resolve(candidates),
    async get(candidate, options) {
      const { rank: _rank, locator, ...summary } = candidate
      if (typeof locator !== 'string') throw new TypeError('Expected a bundled GIS Skill file')
      const raw = await readFile(locator, { encoding: 'utf8', signal: options.signal })
      return { ...summary, content: splitSkill(raw, locator).content }
    },
  }))
}
