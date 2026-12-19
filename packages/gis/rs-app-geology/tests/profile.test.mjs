import { profileTests } from '../../rs-app-agriculture/tests/profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, waveFile: 'assets/regional-wavelengths.txt', minShoulder: 0.02 }),
  p => ({ ...p, waveFile: 'assets/../wavelengths.txt' }))
