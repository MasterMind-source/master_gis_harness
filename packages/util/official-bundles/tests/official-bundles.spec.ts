/** Shipped profile templates, and the offline catalog that does not depend on installed provider packages or registry requests. */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { OFFICIAL_ON_DEMAND_CATALOG, ON_DEMAND_BUNDLES, PROFILE_TEMPLATES } from '../src/index.ts'

describe('Official on-demand catalog', () => {
  it('offers native subagents with offline metadata', () => {
    expect(ON_DEMAND_BUNDLES).toEqual(['@deepseek-ai/dsh-subagent-claude-code', '@deepseek-ai/dsh-subagent-codex'])
    expect(OFFICIAL_ON_DEMAND_CATALOG.map(entry => entry.packageName)).toEqual(ON_DEMAND_BUNDLES)
    for (const entry of OFFICIAL_ON_DEMAND_CATALOG) {
      expect(entry.meta.icon).toMatch(/^data:image\/svg\+xml;base64,/)
      for (const text of [entry.meta.title, entry.meta.description]) {
        if (typeof text === 'string') throw new Error('Official metadata requires both shipped languages')
        expect(text.en).toMatch(/\S/)
        expect(text.zh).toMatch(/\S/)
      }
      expect(entry).not.toHaveProperty('version')
    }
  })
})

describe('Shipped profile templates', () => {
  it('ships both version fields on every GIS context bridge', () => {
    const profiles = Object.keys(PROFILE_TEMPLATES).filter(id => id.startsWith('gis-'))
    expect(profiles).toHaveLength(5)
    for (const id of profiles) {
      const patch = readFileSync(new URL(`../../../bundle/${id}/cordis.patch.yml`, import.meta.url), 'utf8')
      const bridge = patch.split('id: gis-context-bridge')[1]?.split(/\n    - id:/u)[0]
      expect(bridge).toMatch(/bundleVersion: \d+\.\d+\.\d+/u)
      expect(bridge).toMatch(/packRevision: [a-f0-9]{64}/u)
    }
  })

  it('stack each mode bundle on base except the standalone minimal SDK', () => {
    expect(PROFILE_TEMPLATES).toEqual({
      acp: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] },
      web: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-gis-data-preview', '@deepseek-ai/dsh-gis-core'] },
      'gis-core': { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-gis-data-preview', '@deepseek-ai/dsh-gis-core'] },
      'gis-terrain-hydro': { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-gis-data-preview', '@deepseek-ai/dsh-gis-terrain-hydro'] },
      'gis-remote-sensing': { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-gis-data-preview', '@deepseek-ai/dsh-gis-remote-sensing'] },
      'gis-3d-survey': { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-gis-data-preview', '@deepseek-ai/dsh-gis-3d-survey'] },
      'gis-dev-authoring': { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-gis-data-preview', '@deepseek-ai/dsh-gis-dev-authoring'] },
      headless: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] },
      sdk: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'] },
      'sdk-minimal': { bundles: ['@deepseek-ai/dsh-sdk-minimal'] },
    })
  })
})

describe('Assembled GIS profile compaction', () => {
  it.each(['default', 'launcher'])('mounts both compactors without the result pruner on Web and GIS Core (%s)', async (mode) => {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const { fileURLToPath } = await import('node:url')
    const fixture = fileURLToPath(new URL('./assembled-gis.mjs', import.meta.url))
    await promisify(execFile)(process.execPath, ['--import', 'tsx/esm', fixture, mode], { timeout: 30_000 })
  }, 35_000)
})
