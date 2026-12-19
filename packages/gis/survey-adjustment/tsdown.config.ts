import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: [
    'composite.py', 'backend.py', 'backend-profile.json',
  ].map(name => ({ from: `src/${name}`, to: 'lib' })),
})
