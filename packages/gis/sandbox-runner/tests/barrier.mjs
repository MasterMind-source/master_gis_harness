/** Hold the host after real worker readback, before the adapter can authorize publication. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function gated(setup, timeoutMs = 30000, mode = 'process') {
  const directory = await mkdtemp(join(tmpdir(), 'gis-host-barrier-'))
  const launcher = join(directory, 'host')
  const previous = process.env.GIS_HOST_PYTHON
  let instance
  async function cleanup() {
    if (previous === undefined) delete process.env.GIS_HOST_PYTHON
    else process.env.GIS_HOST_PYTHON = previous
    try { await instance?.cleanup() } finally { await rm(directory, { recursive: true, force: true }) }
  }
  try {
    await writeFile(launcher, `#!/usr/bin/python3 -I
import json, os, runpy, sys, time
from pathlib import Path
root = Path(__file__).parent
sys.argv = sys.argv[sys.argv.index('-u') + 1:] if '-u' in sys.argv else sys.argv[3:]
def on_return(frame, event, result):
    if event != 'return' or frame.f_code.co_name != 'run' or frame.f_code.co_filename != sys.argv[0]:
        return
    if not isinstance(result, dict) or 'stdout' not in result:
        return
    request = frame.f_locals['message']['request']
    if request.get('mode') != ${JSON.stringify(mode)}:
        return
    sys.setprofile(None)
    (root/'pending').write_text(json.dumps(dict(pid=os.getpid(), mode=request['mode'])))
    (root/'pending').rename(root/'ready')
    while not (root/'release').exists():
        try:
            frame.f_locals['self'].check()
        except frame.f_globals["Refusal"]:
            return
        time.sleep(.01)
sys.setprofile(on_return)
runpy.run_path(sys.argv[0], run_name='__main__')
`, { mode: 0o700 })
    process.env.GIS_HOST_PYTHON = launcher
    instance = await setup({ timeoutMs })
    return { ...instance, cleanup, ready: join(directory, 'ready'), release: () => writeFile(join(directory, 'release'), 'go') }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function barrier(instance) {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    try { return JSON.parse(await readFile(instance.ready, 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    await delay(10)
  }
  throw new Error('Sandbox worker readback did not finish')
}
