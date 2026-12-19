import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, minQualityPercentFloor: 75 }),
  p => ({ ...p, minQualityPercentFloor: '75; run()' }))
