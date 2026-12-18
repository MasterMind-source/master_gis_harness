import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/contracts.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: [{ from: 'src/grid.py', to: 'lib' }],
})
