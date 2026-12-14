import { join } from 'node:path'
import { build } from 'esbuild'
import { defineConfig } from 'tsdown'

export default defineConfig(({ env }) => env?.DSH_BUILD_FACE === 'client' ? { entry: '' } : {
  entry: ['src/index.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  fixedExtension: false,
  dts: false,
  clean: false,
  copy: [
    'src/backend.py', 'src/backend-profile.json', 'src/viewer.html', 'src/viewer.css',
    { from: 'node_modules/three/LICENSE', rename: 'three-LICENSE.txt' },
  ],
  hooks: {
    async 'build:done'({ options }) {
      await build({
        absWorkingDir: options.cwd,
        entryPoints: ['src/viewer.mjs'],
        bundle: true,
        platform: 'browser',
        format: 'iife',
        target: 'es2022',
        minify: true,
        legalComments: 'inline',
        outfile: join(options.outDir, 'viewer.js'),
      })
    },
  },
})
