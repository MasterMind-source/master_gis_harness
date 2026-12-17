/** Mount one atomic GIS package under a clean stock DSH profile. */
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [installation, name, configJson, directory] = process.argv.slice(2)
await mkdir(directory)
process.env.DSH_HOME = directory
process.env.DSH_TELEMETRY_DISABLED = '1'
const id = name.replace('@deepseek-ai/dsh-', '')
const require = createRequire(join(installation, 'package.json'))
const profile = join(directory, 'profiles', 'web')
const localModules = join(profile, 'node_modules', '@deepseek-ai')
await mkdir(localModules, { recursive: true })
await symlink(join(installation, 'node_modules', name), join(profile, 'node_modules', name), 'dir')
await writeFile(join(profile, 'package.json'), JSON.stringify({
  name: 'dsh-profile-web', private: true, dependencies: { [name]: '*' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
}))
const patch = join(directory, 'atomic.patch.yml')
await writeFile(patch, JSON.stringify([{ insert: [{ id, name, config: JSON.parse(configJson) }] }]))
const { runProfile } = await import(pathToFileURL(join(installation, 'lib/profile-boot.js')))
const { loadLayeredEnv } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')))
const { ctx } = await runProfile({
  environment: loadLayeredEnv('dsh'), profile: 'web', patchFiles: [patch],
  args: ['--host', '127.0.0.1', '--port', '0', '--no-open'],
})
try {
  const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === id)
  assert.ok(entry)
  assert.equal(entry.fiber?.state, 2)
  console.log(JSON.stringify({ name, origin: require.resolve(name), state: 'active' }))
} finally {
  await ctx.fiber.dispose()
}
