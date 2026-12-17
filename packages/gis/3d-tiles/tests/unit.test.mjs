import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

test('worker rejects overflow, duplicate keys, invalid half axes and an escaping URI', () => {
  const result = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
import runpy
m = runpy.run_path('lib/backend.py')
assert not m['GLB_URI'].fullmatch('../outside.glb')
for method, value, code in [('read_json', b'{"a":1e400}', 'INVALID_JSON'),
                            ('read_json', b'{"a":1,"a":2}', 'INVALID_JSON'),
                            ('box', {'box':[0]*12}, 'UNSUPPORTED_BOX')]:
    try:
        m[method](value)
    except m['Rejection'] as error:
        assert str(error) == code
    else:
        raise AssertionError(value)
`], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})
