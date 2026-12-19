import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, layers: [{ depth: '0-10', thicknessCm: 10 }, { depth: '10-20', thicknessCm: 10 }, { depth: '20-30', thicknessCm: 10 }] }),
  p => ({ ...p, layers: [{ depth: '../0-30', thicknessCm: 30 }] }))
