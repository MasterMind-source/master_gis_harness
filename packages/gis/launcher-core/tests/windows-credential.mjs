/** Interactive Windows integration. Only touch a fresh session-scoped generic credential. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { hostEnv } from '../src/common.ts'
import { windowsCredential } from '../src/credentials.ts'

const access = `import ctypes as c, sys
from ctypes import wintypes as w
class Credential(c.Structure):
    _fields_ = [('flags',w.DWORD), ('kind',w.DWORD), ('target',w.LPWSTR), ('comment',w.LPWSTR),
                ('modified',w.FILETIME), ('size',w.DWORD), ('blob',c.c_void_p), ('persist',w.DWORD),
                ('count',w.DWORD), ('attrs',c.c_void_p), ('alias',w.LPWSTR), ('name',w.LPWSTR)]
api = c.WinDLL('advapi32', use_last_error=True)
action, target = sys.argv[1:]
if action == 'write':
    blob = c.create_string_buffer(sys.stdin.buffer.read().decode('ascii').encode('utf-16-le'))
    entry = Credential(0,1,target,None,w.FILETIME(),len(blob)-1,c.addressof(blob),1,0,None,None,'dummy')
    ok = api.CredWriteW(c.byref(entry), 0)
elif action == 'delete':
    ok = api.CredDeleteW(target, 1, 0)
else:
    ptr = c.POINTER(Credential)()
    ok = api.CredReadW(target, 1, 0, c.byref(ptr))
    if ok:
        api.CredFree(ptr)
if not ok:
    sys.exit(c.get_last_error())`

test('Windows Credential Manager returns the dummy once provisioned and confirms deletion', {
  skip: process.platform !== 'win32',
}, async () => {
  const target = 'gis-launcher-core/test-' + randomUUID()
  const dummy = randomUUID()
  function call(action) {
    const result = spawnSync('python.exe', ['-I', '-B', '-c', access, action, target], {
      input: action === 'write' ? dummy : '', env: hostEnv(), windowsHide: true, timeout: 5000,
    })
    assert.ifError(result.error)
    return result.status
  }
  const notFound = 1168
  assert.equal(call('check'), notFound)
  assert.equal(call('write'), 0)
  try {
    assert.ok(await windowsCredential(target) === dummy)
  } finally {
    assert.equal(call('delete'), 0)
    assert.equal(call('check'), notFound)
  }
  await assert.rejects(windowsCredential(target), /CREDENTIAL_UNAVAILABLE/)
})
