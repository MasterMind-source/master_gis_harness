import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { projectError, runStudioProject } from '../src/qgis-project-host.ts'

test('distinguishes closed project, untrusted workspace and unavailable desktop viewer', async () => {
  const deployment = process.cwd()
  const scope = { workspaceRoot: join(deployment, 'workspace'), sessionId: 'session' }
  const studio = {
    requireTrustedWorkspace: async () => {},
    projectState: async () => { throw Object.assign(new Error('worker is closed'), { code: 'CLOSED' }) },
    modeA: { probe: async () => ({ available: false, code: 'QGIS_VIEWER_UNAVAILABLE', fallbackMode: 'mode-b' }) },
  }
  const session = { header: { cwd: scope.workspaceRoot } }
  const services = {
    sessions: new Map([[scope.sessionId, session]]),
    agents: new Map([[scope.sessionId, { id: scope.sessionId, session }]]),
    tools: { execute: async () => ({ results: [{ result: { isError: false, value: { projects: [], truncated: false } } }] }) },
    gisQgisStudio: studio,
  }
  const ctx = { get: name => services[name] }
  const request = action => runStudioProject(ctx, studio, scope, deployment, { action }, AbortSignal.timeout(5000))

  assert.deepEqual(await request('status'), {
    ok: true, kind: 'project', project: null, frame: null, code: 'NO_QGIS_PROJECT',
  })
  assert.deepEqual(await request('list_projects'), {
    ok: true, kind: 'projects', projects: [], truncated: false, code: 'QGIS_VIEWER_UNAVAILABLE', fallbackMode: 'mode-b',
  })
  const refusal = Object.assign(new Error('private deployment directory'), { code: 'UNTRUSTED_WORKSPACE' })
  studio.requireTrustedWorkspace = async () => { throw refusal }
  await assert.rejects(request('list_projects'), error => projectError(error) === 'UNTRUSTED_WORKSPACE')
  assert.equal(projectError(new Error('worker failed')), 'UNAVAILABLE')
})
