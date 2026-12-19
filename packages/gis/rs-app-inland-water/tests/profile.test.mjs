import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, model: { ...p.model, wavelengthNm: [660, 720], slope: '35.2', intercept: '-2.1' } }),
  p => ({ ...p, model: { ...p.model, slope: '35.2; run()' } }))
