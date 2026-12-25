import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/trainer.ts', 'src/vision-guide.ts', 'src/tabular-ml.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
})
