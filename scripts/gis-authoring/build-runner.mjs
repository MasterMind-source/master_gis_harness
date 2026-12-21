/** Bundle built Host services for the offline trial after the Host build completes. */
import { isBuiltin } from 'node:module'
import { build } from 'tsdown'

await build({
  config: false,
  tsconfig: false,
  // Disable Rolldown auto-discovery too. Workspace path aliases point at uncompiled sources.
  inputOptions: { tsconfig: false },
  entry: { 'runner.bundle': 'scripts/gis-authoring/runner.mjs' },
  outDir: 'scripts/gis-authoring',
  clean: ['scripts/gis-authoring/runner.bundle.mjs'],
  platform: 'node',
  format: 'esm',
  fixedExtension: true,
  dts: false,
  deps: { alwaysBundle: id => !isBuiltin(id), onlyBundle: false },
  outputOptions: { codeSplitting: false },
})
