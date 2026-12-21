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
    {
      from: ['scientific-decode.py', 'scientific_source.py', 'scientific_grid.py',
        'scientific_cog.py', 'scientific_geoparquet.py'].map(name => '../../../lib/codecs/scientific/' + name),
      to: 'lib/codecs/scientific',
    },
    { from: '../raster-runtime/runtime.py', to: 'lib', rename: 'raster_mask_runtime.py' },
  ],
})
