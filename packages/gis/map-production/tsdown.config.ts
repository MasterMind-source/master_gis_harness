import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: ['composite.py', 'backend.py', 'files.py', 'thematic.py', 'runtime.py'].map(name => ({ from: `src/${name}`, to: 'lib' })),
})
