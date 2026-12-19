import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: ['backend.py', 'files.py', 'runtime.py', 'print_worker.py'].map(name => ({ from: `src/${name}`, to: 'lib' })),
})
