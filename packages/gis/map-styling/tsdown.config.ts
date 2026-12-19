import { defineConfig } from 'tsdown'

export default defineConfig({
  copy: ['style_worker.py', 'safe_xml.py'].map(name => ({ from: `src/${name}`, to: 'lib' })),
  entry: ['src/index.ts'], format: 'esm', fixedExtension: false, dts: true, platform: 'node', outDir: 'lib', clean: false,
})
