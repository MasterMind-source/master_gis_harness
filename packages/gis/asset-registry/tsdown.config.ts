import { clientBundle } from '../../client/tsdown.client.ts'

export default clientBundle(import.meta.dirname, ['lib/types/index.js'], {
  hostPhase: true,
  lib: {
    copy: [
      { from: '../../../lib/index.json', to: 'lib/official-library' },
      { from: '../../../lib/assets/*', to: 'lib/official-library/assets' },
    ],
  },
})
