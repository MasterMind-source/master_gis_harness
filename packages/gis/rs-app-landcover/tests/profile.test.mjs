import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, legend: p.legend.map((item, index) => index === 0 ? { ...item, label: 'woody' } : item) }),
  p => ({ ...p, legend: [{ id: 1, label: 'x; run()', sourceCodes: [10] }] }))
