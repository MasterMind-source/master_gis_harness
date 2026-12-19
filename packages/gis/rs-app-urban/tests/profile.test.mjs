import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, resolutionM: 500, maxCellM2: 250000 }),
  p => ({ ...p, crs: 'javascript:run()' }))
