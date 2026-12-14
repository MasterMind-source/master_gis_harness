/** Check open GIS Skill documents and their Profile admission budgets. */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_SCHEMA, Type, load } from 'js-yaml'

const root = fileURLToPath(new URL('../../', import.meta.url))
const kebab = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
// C11 leaves draft capability tags outside loadable metadata until approved.
const openFields = new Set(['name', 'description', 'disable-model-invocation', 'user-invocable'])
const privateData = /(?:\/(?:home|Users)\/|[A-Za-z]:\\Users\\|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-(?:proj-)?|ghp_|gho_|AIza)[A-Za-z0-9_-]{20,}|\b(?:api[_-]?key|access[_-]?token|password)\s*[:=]\s*["']?[\w-]{12,})/iu
const loaderSchema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', { kind: 'scalar' })])

/**
 * Validate frontmatter, text budget and distributable content.
 * @param {string} text - Complete Skill file.
 * @param {string} name - Parent directory name.
 * @returns {{name: string, descriptionChars: number, bodyLines: number, totalLines: number, modelVisible: boolean}}
 * Measured document metadata.
 */
export function checkSkill(text, name) {
  const raw = text.replaceAll('\r\n', '\n').replace(/\n$/u, '')
  const parts = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(raw)
  if (!parts) throw new Error(`${name}: YAML frontmatter is required`)
  const data = load(parts[1])
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${name}: expected YAML mapping`)
  for (const key of Object.keys(data)) {
    if (!kebab.test(key)) throw new Error(`${name}: invalid frontmatter key ${key}`)
    if (!openFields.has(key)) throw new Error(`${name}: C11 unapproved metadata field ${key}`)
  }
  if (data.name !== name || !kebab.test(name) || name.length > 48) throw new Error(`${name}: invalid name`)
  if (typeof data.description !== 'string' || !data.description.trim()) throw new Error(`${name}: missing description`)
  const descriptionChars = [...data.description].length
  if (descriptionChars > 160) throw new Error(`${name}: description exceeds 160 characters`)
  for (const key of ['disable-model-invocation', 'user-invocable']) {
    if (Object.hasOwn(data, key) && typeof data[key] !== 'boolean') throw new Error(`${name}: ${key} must be boolean`)
  }
  const modelVisible = data['disable-model-invocation'] !== true
  if (!modelVisible && data['user-invocable'] !== true) throw new Error(`${name}: user-only Skill requires user-invocable: true`)
  const bodyLines = parts[2].split('\n').length
  if (bodyLines < 30 || bodyLines > 150) throw new Error(`${name}: body must contain 30–150 lines`)
  if (privateData.test(raw)) throw new Error(`${name}: local path or credential pattern`)
  return { name, descriptionChars, bodyLines, totalLines: raw.split('\n').length, modelVisible }
}

function main() {
  const skillsRoot = join(root, 'skills')
  const skills = readdirSync(skillsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(({ name }) => checkSkill(readFileSync(join(skillsRoot, name, 'SKILL.md'), 'utf8'), name))
  const profiles = ['gis-core', 'gis-terrain-hydro'].map(profile => {
    const patch = load(readFileSync(join(root, 'packages/bundle', profile, 'cordis.patch.yml'), 'utf8'), { schema: loaderSchema })
    const preset = patch.flatMap(row => row.insert ?? []).find(row => row.id === `preset-${profile}`)
    const names = preset.config.plugins.find(row => row.id === 'tool-skill').config.modelSkillAllowlist
    if (!Array.isArray(names) || names.length > 10 || new Set(names).size !== names.length
      || names.some(name => typeof name !== 'string' || !kebab.test(name))) {
      throw new Error(`${profile}: invalid model Skill allowlist`)
    }
    if (skills.some(skill => !skill.modelVisible && names.includes(skill.name))) {
      throw new Error(`${profile}: user-only Skill declared model-visible`)
    }
    return { profile, configured: names.length, installed: skills.filter(skill => names.includes(skill.name)).length }
  })
  console.log(JSON.stringify({ skills, profiles }, null, 2))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main()
