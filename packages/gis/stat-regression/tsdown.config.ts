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
    'dataset-profile.json', 'profile_worker.py', 'composite.py', 'backend.py', 'backend-profile.json', 'backend-requirements.txt',
  ].map(name => ({ from: `src/${name}`, to: 'lib' })),
})
