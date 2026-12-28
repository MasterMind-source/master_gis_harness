import { defineConfig } from 'tsdown'

export default defineConfig({
  copy: [{ from: '../../../lib/index.json', to: 'lib/official-library' }],
})
