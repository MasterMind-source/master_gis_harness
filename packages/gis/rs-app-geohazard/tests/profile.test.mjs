import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, source: { ...p.source, version: 'regional-export', rows: 1200 } }),
  p => ({ ...p, source: { ...p.source, url: 'javascript:alert(1)' } }))
