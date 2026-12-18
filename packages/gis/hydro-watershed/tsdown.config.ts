import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'], format: 'esm', fixedExtension: false, dts: true,
  platform: 'node', outDir: 'lib', clean: false,
  copy: ['composite.py', 'backend.py', 'files.py', 'publication.py', 'runtime.py'].map(name => ({ from: `src/${name}`, to: 'lib' })),
})
