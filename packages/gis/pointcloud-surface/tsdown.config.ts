import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: true,
  clean: false,
  copy: [{ from: 'src/backend.py', to: 'lib' }],
})
