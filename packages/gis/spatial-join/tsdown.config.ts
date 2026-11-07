/** Include the fixed Python worker in the normal package artifact build. */
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: [{ from: 'src/backend.py', to: 'lib' }],
})
