import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: ['label_worker.py', 'labeling.py'].map(name => ({ from: `src/${name}`, to: 'lib' })),
})
