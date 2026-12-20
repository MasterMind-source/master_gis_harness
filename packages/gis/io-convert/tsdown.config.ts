import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: [
    { from: 'src/composite.py', to: 'lib' },
    { from: 'src/backend.py', to: 'lib' },
    { from: 'src/runtime.py', to: 'lib' },
    { from: 'src/format-decode.py', to: 'lib' },
  ],
})
