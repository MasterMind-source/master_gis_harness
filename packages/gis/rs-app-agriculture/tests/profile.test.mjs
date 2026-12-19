import { profileTests } from './profile-cases.mjs'

profileTests(import.meta.url,
  p => ({ ...p, states: { ...p.states, HI: 'Hawaii' } }),
  p => ({ ...p, states: { IA: 'import os; run()' } }))
