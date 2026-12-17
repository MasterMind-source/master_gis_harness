/** Resolve non-GIS workspace peers from the selected checkout. */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.GIS_REGRESSION_HOST
const installed = join(process.cwd(), 'node_modules')
const groups = ['vendor', ...readdirSync(join(root, 'packages'), { withFileTypes: true })
  .filter(item => item.isDirectory()).map(item => join('packages', item.name))]
const entries = new Map()
for (const group of groups) {
  const directory = join(root, group)
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    if (!item.isDirectory()) continue
    const base = join(directory, item.name)
    const manifest = join(base, 'package.json')
    const source = join(base, 'src', 'index.ts')
    if (!existsSync(manifest) || !existsSync(source)) continue
    const { name } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (name.startsWith('@deepseek-ai/') && !name.startsWith('@deepseek-ai/dsh-gis-')) {
      entries.set(name, pathToFileURL(source).href)
    }
  }
}
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/') && existsSync(join(installed, specifier, 'package.json'))) {
      return next(specifier, context)
    }
    const source = entries.get(specifier)
    if (source) return next(source, context)
    if (specifier === 'zod') {
      return next(specifier, { ...context, parentURL: entries.get('@deepseek-ai/dsh-api-workspace-files') })
    }
    return next(specifier, context)
  },
})
