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
    { from: 'src/dataset-profile.json', to: 'lib' },
    { from: 'src/profile_worker.py', to: 'lib' },
  ],
})
