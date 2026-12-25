import { existsSync, globSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type CopyOptionsFn } from 'tsdown'
import { decoratorPlugin } from '../packages/typert/generator/lib/types/tsdown-plugin.js'
import { workspacePackageGlobs } from '../scripts/workspace-package-globs.ts'

const root = resolve(import.meta.dirname, '..')

function isBuildFaceClient(value: unknown): boolean {
  if (value === undefined || value === 'host') return false
  if (value === 'client') return true
  throw new Error(`tsdown: --env.DSH_BUILD_FACE must be host or client, received ${String(value)}`)
}

/** Copy declared GIS runtime resources with a same-named source. A package can supply its own copy rules. */
const copyGisResources: CopyOptionsFn = ({ cwd, pkg }) => {
  if (resolve(cwd, '..') !== resolve(root, 'packages/gis')) return []
  return (pkg?.files ?? []).flatMap(file => {
    const name = /^lib\/([\w][\w.-]*)$/.exec(file)?.[1]
    if (name === undefined || /\.[cm]?[jt]sx?$/.test(name)) return []
    const source = `src/${name}`
    return statSync(resolve(cwd, source), { throwIfNoEntry: false })?.isFile() ? [{ from: source }] : []
  })
}

/**
 * The ordinary workspace build consumes JavaScript emitted by the Host
 * TypeScript project after source-only Typert generation. The Client pass selects packages that
 * declare a browser bundle and lets their package-local configs emit both
 * their Node loader entry and browser artifact. `apps/desktop` bundles after
 * this pass (root package.json `build:lib:host`): its main bundle inlines
 * workspace devDependencies from their lib/ output, and tsdown builds
 * workspace members concurrently without ordering them.
 */
export default defineConfig(({ env }) => {
  const client = isBuildFaceClient(env?.DSH_BUILD_FACE)
  const manifests = globSync(['vendor/*/package.json', 'packages/*/*/package.json'], { cwd: root })
  // Resource-only packages ship their files directly and have no JavaScript entry to bundle.
  const packages = workspacePackageGlobs(manifests)
    .filter(dir => existsSync(resolve(root, dir, 'tsconfig.json')))
  return {
    cwd: root,
    workspace: [...packages, 'apps/cli', ...client ? [] : ['apps/desktop-host']],
    entry: client ? '' : ['lib/types/{index,startup}.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    // Shared Host chunks live beside independently generated Typert and Client modules.
    clean: client ? false : ['lib/*-*.js', '!lib/typert.*.js', '!lib/client.*.js'],
    copy: client ? undefined : copyGisResources,
    plugins: client ? [] : [decoratorPlugin()],
  }
})
