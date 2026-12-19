import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, fires: { Control: { layer: 'Control_Severity', year: 2024, featureCount: 50 } } }),
  p => ({ ...p, database: '../unexpected.gdb' }))
