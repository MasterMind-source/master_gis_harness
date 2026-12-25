import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'tsdown'
import { generateStarterDataset } from './generate-starter.mjs'

export default defineConfig({
  entry: ['src/index.ts', 'src/copy-starter.ts'],
  outDir: 'lib',
  platform: 'node',
  format: 'esm',
  fixedExtension: false,
  dts: false,
  clean: ['lib/*.js'],
  copy: ['pipeline.py', 'composite.py', 'backend.py', 'files.py', 'thematic.py', 'runtime.py'].map(name => ({ from: `src/${name}`, to: 'lib' })),
  hooks: {
    'build:done': ({ options }) => {
      const temporary = mkdtempSync(join(tmpdir(), 'gis-map-starter-'))
      try {
        const starter = join(temporary, 'starter')
        generateStarterDataset(starter)
        cpSync(starter, join(options.outDir, 'starter'), { recursive: true })
      } finally {
        rmSync(temporary, { recursive: true, force: true })
      }
    },
  },
})
