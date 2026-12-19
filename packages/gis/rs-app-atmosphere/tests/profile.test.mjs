import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, minAod: -0.25, maxAod: 35 }),
  p => ({ ...p, missingAod: '__import__("os")' }))
