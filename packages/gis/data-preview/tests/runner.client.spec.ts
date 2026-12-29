import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { errorMessage } from '../src/client/useDatasetReads.tsx'

it('localizes preview refusals from the sandbox and broker', () => {
  for (const code of ['RESOURCE_BUSY', 'CHECK_GIS_HOST_PYTHON', 'ERR_SQLITE_ERROR']) {
    expect(errorMessage(code, key => en[key])).not.toBe(en.READ_FAILED)
    expect(errorMessage(code, key => zh[key])).not.toBe(zh.READ_FAILED)
  }
})
