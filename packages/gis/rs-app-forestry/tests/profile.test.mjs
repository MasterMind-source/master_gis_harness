import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, minThresholdCm: 550, maxThresholdCm: 2500 }),
  p => ({ ...p, minThresholdCm: '550; run()' }))
