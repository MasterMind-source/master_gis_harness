/** Bundle the GeoPackage tool and its read-only worker resources. */
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: ['backend.py', 'recipes.json', 'recipe_worker.py'].map(name => ({ from: 'src/' + name, to: 'lib' })),
})
