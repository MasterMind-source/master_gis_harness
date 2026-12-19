import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, sourceScale: 10000, maxAreaUnits: 1000000 }),
  p => ({ ...p, crs: 'file:///etc/passwd' }))
