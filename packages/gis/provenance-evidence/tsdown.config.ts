import { defineConfig } from 'tsdown'
export default defineConfig({ entry: ['src/index.ts'], format: 'esm', fixedExtension: false, dts: false, platform: 'node', outDir: 'lib', clean: false })
