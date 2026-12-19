import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: [
    { from: 'src/backend.py', to: 'lib' },
    { from: 'src/recipes.json', to: 'lib' },
    { from: 'src/recipe_snapshot.py', to: 'lib' },
  ],
})
