import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: ['rule_pack.py', 'backend.py', 'files.py', 'runtime.py'].map(name => ({ from: `src/${name}`, to: 'lib' })),
})
