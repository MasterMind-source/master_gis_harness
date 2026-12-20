import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: [
    { from: 'src/composite.py', to: 'lib' },
    { from: 'src/backend.py', to: 'lib' },
    { from: 'src/runtime.py', to: 'lib' },
    { from: 'src/format-decode.py', to: 'lib' },
    { from: 'src/scientific-decode.py', to: 'lib' },
    { from: 'src/scientific_source.py', to: 'lib' },
    { from: 'src/scientific_grid.py', to: 'lib' },
    { from: 'src/scientific_cog.py', to: 'lib' },
    { from: 'src/scientific_geoparquet.py', to: 'lib' },
    { from: '../raster-runtime/runtime.py', to: 'lib', rename: 'raster_mask_runtime.py' },
  ],
})
