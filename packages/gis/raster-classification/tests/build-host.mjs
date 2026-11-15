/** Compile the isolated real peer closure; preserve package identities. */
import { readFile, copyFile } from 'node:fs/promises'
import { resolve } from 'node:path'
const { build } = await import(resolve('node_modules/esbuild/lib/main.js'))
const packages = JSON.parse(await readFile('build-input.json', 'utf8'))
for (const [directory, manifest] of Object.entries(packages)) {
  if (directory.endsWith('/raster-classification')) {
    await build({ entryPoints: [resolve(directory, 'src/schema.ts')], outfile: resolve(directory, 'tests/validation-schema.js'), bundle: true, packages: 'external', format: 'esm', platform: 'node', target: 'node24', tsconfigRaw: { compilerOptions: {} } })
    continue
  }
  const entries = new Map([['index', 'src/index.ts']])
  for (const [key, value] of Object.entries(manifest.exports ?? {})) {
    if (key === '.' || key.includes('*') || key.endsWith('.json') || key.endsWith('.py')) continue
    const target = typeof value === 'string' ? value : value.default
    if (!target?.endsWith('.js')) continue
    const basename = target.split('/').at(-1).replace('.js', '')
    let source = `src/${basename}.ts`
    if (basename === 'pipeline') source = 'src/pipeline.ts'
    if (basename === 'runner') source = 'src/bin.ts'
    try { await readFile(resolve(directory, source)) } catch { continue }
    entries.set(target.replace(/^\.\/lib\//, '').replace('.js', ''), source)
  }
  for (const [out, source] of entries) {
    await build({ entryPoints: [resolve(directory, source)], outfile: resolve(directory, `lib/${out}.js`), bundle: true, packages: 'external', format: 'esm', platform: 'node', target: 'node24', sourcemap: true, tsconfigRaw: { compilerOptions: {} } })
  }
  if (directory.endsWith('/raster-io')) for (const name of ['backend.py','runtime.py','paths.py']) await copyFile(resolve(directory, 'src', name), resolve(directory, 'lib', name))
  if (manifest.name === '@deepseek-ai/schemastery') await copyFile(resolve(directory, 'lib/index.js'), resolve(directory, 'lib/index.mjs'))
}
