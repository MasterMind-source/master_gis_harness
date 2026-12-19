import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, intervalMinutes: 15, limits: { ...p.limits, maxRows: 3000 } }),
  p => ({ ...p, intervalMinutes: '6; run()' }))
