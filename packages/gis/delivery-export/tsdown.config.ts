/** Include the ZIP writer in the package's native runtime build. */
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'], format: 'esm', fixedExtension: false, dts: false, platform: 'node', outDir: 'lib', clean: false,
  copy: [{ from: 'src/zip-worker.py', to: 'lib' }],
})
