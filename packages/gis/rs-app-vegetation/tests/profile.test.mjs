import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, minThreshold: 0.2, maxThreshold: 0.8 }),
  p => ({ ...p, minThreshold: '0.2; run()' }))
