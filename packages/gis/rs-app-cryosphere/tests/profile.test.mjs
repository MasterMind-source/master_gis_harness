import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, grid: { ...p.grid, id: 'REGIONAL_IMS', width: 1024 } }),
  p => ({ ...p, grid: { ...p.grid, crsWkt: '../grid.wkt' } }))
