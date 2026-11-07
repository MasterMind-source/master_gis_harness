/** Package the fixed private worker and reviewed GeoPackage schema alongside the native plugin. */
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'], outDir: 'lib', platform: 'node', format: 'esm',
  fixedExtension: false, dts: false, clean: false,
  copy: [{ from: 'src/backend.py', to: 'lib' }, { from: 'src/gpkg-schema.json', to: 'lib' }],
})
