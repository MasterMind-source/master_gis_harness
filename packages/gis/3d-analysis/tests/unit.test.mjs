import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const backend = fileURLToPath(new URL('../src/backend.py', import.meta.url))

test('worker checks finite XYZ, nanometre precision and size before C parsing', () => {
  const child = spawnSync('/usr/bin/python3', ['-I', '-B', '-c', `
import runpy, sys
check = runpy.run_path(sys.argv[1])['checked_point']
assert check(b'POINT Z (1 0 -1000000)') == b'POINT Z (1 0 -1000000)'
for point, code in [(b'POINT Z (0 0 1000000.000000001)', 'BUDGET_EXCEEDED'),
                    (b'POINT Z (0 0 NaN)', 'UNSUPPORTED_GEOMETRY'),
                    (b'POINT (0 0)', 'UNSUPPORTED_GEOMETRY'),
                    (b' ' * 513, 'BUDGET_EXCEEDED')]:
    try:
        check(point)
    except ValueError as error:
        assert str(error) == code
    else:
        raise AssertionError(point)
`, backend], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr)
})
