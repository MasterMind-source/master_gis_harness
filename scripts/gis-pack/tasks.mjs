/** Task manifests describe work on installed business profiles. They carry no installable payload. */
import { readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { compileProfiles } from '../../packages/gis/bundle-manifest/compile.mjs'
import catalog from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import { checkSkill } from '../gis-skills/check-skills.mjs'

const profiles = compileProfiles()
const directory = new URL('./tasks/', import.meta.url)
const text = z.string().trim().min(1)
const schema = z.strictObject({
  kind: z.literal('task-manifest'),
  installablePack: z.literal(false),
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  title: text,
  profile: text,
  pack: text,
  formatVersion: z.literal(3),
  manifestVersion: z.literal(5),
  skills: z.array(text).nonempty(),
  steps: z.array(z.strictObject({ plugin: text, tool: text, action: text })).nonempty(),
  artifacts: z.array(z.strictObject({ format: text, content: text })).nonempty(),
})

/**
 * Resolve required mounted or on-demand tools and model Skills against one business profile.
 * @param input Parsed manifest data.
 * @returns The validated task, or throws on an incompatible reference.
 */
export function validateTask(input) {
  const task = schema.parse(input)
  const profile = Object.hasOwn(profiles, task.profile) && profiles[task.profile]
  if (!profile || task.profile === 'gis-dev-authoring' || task.pack !== task.profile.replace(/^gis-/u, 'gis-pack-')) {
    throw new Error(`Invalid business pack for ${task.profile}`)
  }
  for (const { plugin, tool } of task.steps) {
    const entry = catalog.entries.find(item => item.id === plugin)
    const row = profile.preset.plugins.find(item => item.id === plugin)
    const mounted = profile.bundle.includes_plugins.includes(plugin)
      && row && !row.disabled && row.name === entry?.packageName
    const onDemand = entry?.source === 'lib' && !entry.requiresSeparateAuthorization
      && profile.bundle.optional_plugins.includes(plugin)
    if (!entry?.tools.includes(tool) || !(mounted || onDemand)) {
      throw new Error(`${task.profile} does not provide ${plugin} / ${tool}`)
    }
  }
  for (const skill of task.skills) {
    if (!profile.packProfile.modelSkills.includes(skill)
      || !checkSkill(readFileSync(new URL(`../../skills/${skill}/SKILL.md`, import.meta.url), 'utf8'), skill).modelVisible) {
      throw new Error(`${task.profile} does not admit ${skill}`)
    }
  }
  return task
}

/** @returns All validated task manifests in filename order, each keyed by its file stem. */
export function loadTasks() {
  return readdirSync(directory).filter(file => file.endsWith('.json')).sort().map(file => {
    const task = validateTask(JSON.parse(readFileSync(new URL(file, directory), 'utf8')))
    if (file !== task.id + '.json') throw new Error(`Task identity mismatch in ${file}`)
    return task
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(loadTasks(), null, 2))
}
