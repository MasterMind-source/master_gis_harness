import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/hardware-advisor.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
  external: ['@deepseek-ai/dsh-gis-sandbox-runner/hardware'],
})
