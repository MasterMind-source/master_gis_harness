/** Opt-in Linux integration with installed GIS bindings and the user systemd manager. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import type { SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { publicationCall } from '../../../guard/timeout-policy/tests/publication.ts'
import { launchLinuxScope, probeLinuxNative } from '../src/linux-scope.ts'
import { targetEnvironment } from '../src/runner-launch.ts'
import { bindManagedProcess } from '../src/spawn.ts'

const backends = {
  GDAL: 'from osgeo import gdal; assert gdal.GetDriverByName("MEM").Create("", 1, 1, 1).RasterCount == 1',
  QGIS: 'from qgis.core import QgsGeometry; assert QgsGeometry.fromWkt("POINT (1 2)").asPoint().x() == 1',
  GRASS: 'import grass.script as gs; assert gs.region()["rows"] > 0',
  Python: 'import math; assert math.hypot(3, 4) == 5',
}

// The child and grandchild both resist SIGTERM, requiring the scope to escalate.
const child = `
import os, signal, subprocess
signal.signal(signal.SIGTERM, signal.SIG_IGN)
leaf = subprocess.Popen(["/usr/bin/sleep", "60"])
with open("ready.tmp", "w") as f:
    print(os.getppid(), os.getpid(), leaf.pid, file=f)
os.rename("ready.tmp", "ready")
leaf.wait()
`

function processIds(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return { parent: Number(fields[1]), group: Number(fields[2]) }
}

describe.skipIf(process.env.DSH_TEST_GIS_LINUX !== '1')('Linux GIS scope cancellation', () => {
  for (const [backend, init] of Object.entries(backends)) {
    it.each(['abort', 'timeout', 'publication'] as const)(`${backend} %s leaves no live descendants or confirmed result`, async (mode) => {
      const scope = probeLinuxNative()
      if (scope === undefined) throw new Error('Linux native user scope required')
      const cwd = mkdtempSync(join(tmpdir(), 'dsh-gis-cancel-'))
      const ready = join(cwd, 'ready')
      const python = '/usr/bin/python3'
      const script = mode === 'publication' ? init : `${init}
import subprocess, sys
subprocess.run([sys.executable, "-c", ${JSON.stringify(child)}], check=True)`
      const argv = [python, '-c', script]
      if (backend === 'GRASS') argv.unshift('/usr/bin/grass', '--tmp-location', 'XY', '--exec')
      let pids: number[] = []
      let drained = false
      try {
        const { post, result, published } = await publicationCall(mode, async (signal, abort) => {
          const request: SubprocessSpawnSpec = {
            argv, cwd, signal, graceMs: 100,
            env: { HOME: cwd, TMPDIR: cwd, QT_QPA_PLATFORM: 'offscreen', OPENBLAS_NUM_THREADS: '1' },
            stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
          }
          const handle = bindManagedProcess(request, launchLinuxScope(request, targetEnvironment(request), scope))
          try {
            if (mode === 'publication') {
              const outcome = await handle.done
              if (outcome.exitCode !== 0) throw new Error(handle.collected.stderr?.readFrom(0).text)
            } else {
              const deadline = Date.now() + 5000
              while (!existsSync(ready)) {
                if (signal.aborted || Date.now() >= deadline) throw new Error(handle.collected.stderr?.readFrom(0).text || 'backend did not start')
                await sleep(20)
              }
              const [root, branch, leaf] = readFileSync(ready, 'utf8').trim().split(' ').map(Number)
              if (!root || !branch || !leaf) throw new Error('missing process identity')
              pids = [root, branch, leaf]
              const { group } = processIds(root)
              expect(processIds(branch)).toEqual({ parent: root, group })
              expect(processIds(leaf)).toEqual({ parent: branch, group })
              if (mode === 'abort') abort()
              await handle.done
              expect(signal.aborted).toBe(true)
            }
            drained = await handle.waitForExit()
          } finally {
            handle.terminate()
            await Promise.allSettled([handle.done, handle.waitForExit()])
          }
        })
        expect(drained, result.error?.message).toBe(true)
        if (mode !== 'publication') {
          expect(pids).toHaveLength(3)
          await expect.poll(() => pids.filter(pid => existsSync(`/proc/${pid}`))).toEqual([])
        } else {
          expect(post?.isError).toBe(false)
        }
        const failure = { isError: true, error: { info: {
          code: mode === 'timeout' ? 'TOOL_TIMEOUT' : 'ABORTED', publicationOutcome: 'unknown',
        } } }
        if (mode !== 'publication') expect(post).toMatchObject(failure)
        expect(result).toMatchObject(failure)
        expect(published).toEqual(result)
        expect(result).not.toHaveProperty('value')
        expect(JSON.stringify(result.content)).not.toContain('published')
      } finally {
        rmSync(cwd, { recursive: true, force: true })
      }
    }, 15000)
  }
})
