/** Diagnostics and exact exception consumption for cross-profile tool comparison. */
import { expect, it } from 'vitest'
import { assertToolParity, toolParityExceptions } from './tool-parity.ts'

it('accepts an exact directional exception and rejects it after the profiles converge', () => {
  const exceptions = [{ tool: 'desktop_only', side: 'desktop' as const, reason: 'Requires a graphical client.' }]
  expect(() => { assertToolParity('standard', ['read'], ['read', 'desktop_only'], exceptions) }).not.toThrow()
  expect(() => { assertToolParity('standard', ['read'], ['read'], exceptions) }).toThrow('Stale exceptions: desktop:desktop_only')
  expect(() => { assertToolParity('standard', ['read', 'desktop_only'], ['read'], exceptions) }).toThrow('Only in SDK: desktop_only')
})

it('reports unexpected differences in both directions without hiding shared additions', () => {
  expect(() => { assertToolParity('standard', ['read', 'new_shared'], ['new_shared', 'read'], []) }).not.toThrow()
  expect(() => { assertToolParity('ptc', ['read', 'sdk_extra'], ['read', 'present'], []) }).toThrow(
    'Missing from SDK: present\nOnly in SDK: sdk_extra',
  )
})

it('rejects empty observations, undocumented exceptions and duplicate exceptions', () => {
  expect(() => { assertToolParity('standard', [], [], []) }).toThrow('Empty tool inventory')
  expect(() => { assertToolParity('standard', ['read'], ['read'], [
    { tool: 'extra', side: 'sdk', reason: ' ' },
  ]) }).toThrow('requires a reason')
  const exception = { tool: 'extra', side: 'sdk' as const, reason: 'Intentional.' }
  expect(() => { assertToolParity('standard', ['read', 'extra'], ['read'], [exception, exception]) }).toThrow('Stale exceptions: sdk:extra')
})

it.each(['standard', 'ptc'] as const)('keeps shared skill and directory tools in %s and isolates GIS from shell access', (mode) => {
  const shared = ['skill', 'working_directory']
  const inventory = (side: 'desktop' | 'sdk') => [
    ...shared, ...toolParityExceptions[mode].filter(item => item.side === side).map(item => item.tool),
  ]
  const sdk = inventory('sdk')
  const desktop = inventory('desktop')
  const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
  expect(sdk).toContain(shell)
  expect(desktop).toContain('vector.buffer')
  expect(() => { assertToolParity(mode, sdk, desktop) }).not.toThrow()
  expect(() => { assertToolParity(mode, sdk, [...desktop, shell]) }).toThrow(`Stale exceptions: sdk:${shell}`)
  expect(() => { assertToolParity(mode, sdk.filter(name => name !== 'skill'), desktop) }).toThrow('Missing from SDK: skill')
})
