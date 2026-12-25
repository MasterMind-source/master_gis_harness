import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/workflow-dag.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
})
