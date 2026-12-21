import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/contracts.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: ['lib/catalog.generated-*.js'],
  copy: [{ from: 'src/grid.py', to: 'lib' }],
})
