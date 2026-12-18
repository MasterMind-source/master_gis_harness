/** Compile the business profile declarations and the PackForge profile targets. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_SCHEMA, Type, dump } from 'js-yaml'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const source = JSON.parse(readFileSync(new URL('./profiles.json', import.meta.url), 'utf8'))
const schema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  predicate: value => value !== null && typeof value === 'object' && typeof value.expression === 'string',
  represent: value => value.expression,
})])
const prefix = '@deepseek-ai/dsh-'
const shippingLayers = ['base', 'web-app', 'gis-data-preview'].map(id => prefix + id)

/** @returns Map of profile IDs to generated declarations, preset and distribution metadata. */
export function compileProfiles() {
  return Object.fromEntries(Object.entries(source.profiles).map(([id, profile]) => {
    const { name, modelSkills, userOnly, optional, tools, discovery } = profile
    if (id === 'gis-dev-authoring' && modelSkills.length !== 6) {
      throw new Error('GIS developer authoring requires six model Skills')
    }
    if (profile.pack !== false && tools.filter(key => key === 'gis-project-session').length !== 1) {
      throw new Error(`Business Profile requires one project-session mount: ${id}`)
    }
    const skills = [...modelSkills, ...userOnly]
    if (modelSkills.length > 10 || new Set(skills).size !== skills.length) throw new Error(`Invalid Skill admission in ${id}`)
    const agentRows = tools.map(key => {
      const row = structuredClone(source.rows[key])
      if (key === 'gis-workbench-policy' && id === 'gis-dev-authoring') row.config.authoring = true
      if (key === 'tool-skill') Object.assign(row.config, { modelSkillAllowlist: modelSkills, userSkillAllowlist: skills })
      if (key === 'skill-gis-bundled') row.config.allowlist = skills
      return row
    })
    const preset = { id, name, plugins: agentRows }
    const hosts = structuredClone(source.hosts)
    if (discovery) hosts['gis-agent-tool-discovery'].config = discovery
    Object.assign(hosts['gis-context-bridge'].config, { profile: id, modelSkillAllowlist: modelSkills })
    const { 'gis-plugin-catalog': catalog, ...otherHosts } = hosts
    const patch = [
      { id: 'agent-preset-registry', config: { default: id } },
      ...source.overrides,
      { insert: [catalog, { id: `preset-${id}`, name: prefix + 'agent-preset', config: preset }, ...Object.values(otherHosts)] },
    ]
    const plugins = [...tools.filter(key => key.startsWith('gis-') && !optional.includes(key)), 'gis-data-preview', catalog.id,
      'gis-agent-context', 'gis-agent-tool-discovery']
    if ([...plugins, ...optional].some(key => /(?:map-layout|map-styling|earth-engine|gpu|mcp)/u.test(key))) {
      throw new Error(`Unapproved module in ${id}`)
    }
    const bundle = {
      schema_id: 'gis-harness/bundle', schema_version: '1.0', id, name, version: source.version,
      includes_plugins: plugins, optional_plugins: optional, includes_skills: skills,
      includes_pipeline_templates: [], optional_mcp_connectors: [],
      activation: { mode: 'explicit', scope: 'profile' }, status: 'REVIEWED_METADATA',
    }
    const packProfile = { id, bundles: [...shippingLayers, prefix + id], skills, modelSkills }
    const dependencies = Object.fromEntries([prefix + 'agent-preset', ...agentRows.map(row => row.name),
      ...Object.values(hosts).map(row => row.name)].sort().map(name => [name, 'workspace:*']))
    return [id, { patch, preset, bundle, packProfile, dependencies }]
  }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const profiles = compileProfiles()
  if (process.argv[2] === '--pack-profiles') {
    console.log(JSON.stringify(Object.entries(profiles)
      .filter(([id]) => source.profiles[id].pack !== false)
      .map(([, profile]) => profile.packProfile)))
  } else {
    for (const [id, profile] of Object.entries(profiles)) {
      const directory = join(root, 'packages/bundle', id)
      const files = {
        'bundle.json': JSON.stringify(profile.bundle, null, 2) + '\n',
        'cordis.patch.yml': dump(profile.patch, { schema, lineWidth: 100 }),
      }
      for (const [name, content] of Object.entries(files)) {
        const path = join(directory, name)
        if (process.argv[2] === '--write') writeFileSync(path, content)
        else if (readFileSync(path, 'utf8') !== content) throw new Error(`Generated Profile drift: ${path}`)
      }
      const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      const dependencies = Object.entries(metadata.dependencies).sort(([a], [b]) => a.localeCompare(b))
      const expected = Object.entries(profile.dependencies).sort(([a], [b]) => a.localeCompare(b))
      if (JSON.stringify(dependencies) !== JSON.stringify(expected)) throw new Error(`Dependency drift: ${id}`)
    }
  }
}
