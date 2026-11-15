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
    { from: 'src/backend.py', to: 'lib' },
    { from: 'src/expression.py', to: 'lib' },
    { from: 'src/runtime.py', to: 'lib' },
    { from: 'src/descriptor.py', to: 'lib' },
  ],
})
