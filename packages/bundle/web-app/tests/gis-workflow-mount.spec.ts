/** GIS Workflow reuses authenticated Web Remote while generic execution stays disabled. */
import { fileURLToPath } from 'node:url'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { expect, it } from 'vitest'

it('mounts the GIS Workflow Host alongside scheduler and connection and hard-disables generic executors', () => {
  const patch = loadOverlayPatches('gis-workflow', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
  const inserted = patch.flatMap(row => row.insert ?? [])
  const host = inserted.filter(row => row.id === 'gis-workflow-dag-host')
  expect(host).toHaveLength(1)
  expect(host[0]).toMatchObject({
    name: '@deepseek-ai/dsh-schedule/workflow-dag-host', inject: ['gisHardwareAdvisor'],
  })
  expect(inserted.map(row => row.id)).toEqual(expect.arrayContaining(['api-remotes', 'connection', 'ui-sidebar-right']))
  for (const id of ['tool-bash', 'tool-pwsh', 'workflow-ptc', 'tool-workflow']) {
    expect(patch.filter(row => row.id === id)).toMatchObject([{ disabled: true }])
  }
})
