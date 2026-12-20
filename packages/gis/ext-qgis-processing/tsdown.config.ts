import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: ['backend.py', 'custom.py', 'audit.py', 'hydrology.py', 'recipes.json'].map(name => ({ from: 'src/' + name, to: 'lib' })),
})
