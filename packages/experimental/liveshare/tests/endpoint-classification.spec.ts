/**
 * Runtime cases for the viewer endpoint classification.
 *
 * The Host derives `POLICY_DECIDED_ACTIONS` from this table and checks it against the policy roles at
 * runtime; these cases pin the diagnostics it reports when the derived action set drifts.
 */
import { describe, expect, it } from 'vitest'
import {
  STUDIO_OWNER_ENDPOINTS, VIEWER_ENDPOINT_CLASSES, assertSameViewerActions, readerPolicyEndpoints, studioEndpointClass,
} from '../src/endpoint-classification.ts'

/** The table's keys, used as the expected set in the runtime cases. */
const CLASSIFIED = Object.keys(VIEWER_ENDPOINT_CLASSES)

describe('viewer endpoint classification', () => {
  it.each([
    'gisDataPreview/qgisDesktop', 'gisComputerUse/getLeaseStatus', 'gisComputerUse/acquireLease',
    'gisComputerUse/releaseLease', 'gisComputerUse/proposeAction', 'gisComputerUse/approveAction',
    'gisComputerUse/rejectAction', 'gisComputerUse/emergencyStop', 'gisComputerUse/getAuditLog',
  ] as const)('reserves %s for the owner regardless of reader declarations', (endpoint) => {
    expect(STUDIO_OWNER_ENDPOINTS[endpoint]).toBe('owner-only')
    expect(studioEndpointClass(endpoint)).toBe('owner-only')
    expect(readerPolicyEndpoints({ [endpoint]: 'reader-session-read' })).toEqual([])
  })

  it('reserves future computer use methods without denying unrelated preview reads', () => {
    expect(studioEndpointClass('gisComputerUse/futureApproval')).toBe('owner-only')
    expect(studioEndpointClass('gisDataPreview/preview')).toBeUndefined()
  })

  it.each([
    'gisContentCenter/listContent', 'gisContentCenter/inspectContent', 'gisContentCenter/setActiveTools',
    'gisContentCenter/rescanSkills', 'gisContentCenter/setConnectorState', 'gisAssetRegistry/inspectPack',
  ] as const)('classifies %s as owner-only', (endpoint) => {
    expect(VIEWER_ENDPOINT_CLASSES[endpoint]).toBe('owner-only')
  })

  it('reports the endpoint a classification is missing', () => {
    const incomplete = Object.fromEntries(
      Object.entries(VIEWER_ENDPOINT_CLASSES).filter(([endpoint]) => endpoint !== 'session/prompt'),
    )
    expect(() => { assertSameViewerActions(Object.keys(incomplete), CLASSIFIED, 'VIEWER_ENDPOINT_CLASSES') })
      .toThrow('liveshare: VIEWER_ENDPOINT_CLASSES must name exactly the same actions; '
        + 'missing ["session/prompt"]; unexpected []')
  })

  it('reports the endpoint a classification adds beyond the expected set', () => {
    const extra = { ...VIEWER_ENDPOINT_CLASSES, 'newPlugin/endpoint': 'plugin-offered' }
    expect(() => { assertSameViewerActions(Object.keys(extra), CLASSIFIED, 'VIEWER_ENDPOINT_CLASSES') })
      .toThrow('liveshare: VIEWER_ENDPOINT_CLASSES must name exactly the same actions; '
        + 'missing []; unexpected ["newPlugin/endpoint"]')
  })
})
