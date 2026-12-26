/** Single-action input channel to the private Xvfb. Xpra remains a read-only frame source. */
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { accessSync, closeSync, constants, fstatSync, mkdirSync, openSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path'
import type { ComputerUseExecution } from './computer-use-host.ts'
import type { QgisStudio } from './index.ts'
import { ModeAAdapter, probeModeA, type ModeAConfig } from './mode-a.ts'
import type { LeaseKey } from './project.ts'
import { StudioError } from './protocol.ts'
import type { ProjectBinding } from './worker.ts'

const endpoint = '.studio-input.sock'

// The launcher pins this helper read-only at /helpers/Xvfb inside L1_BWRAP. The parent
// becomes Xvfb and the input child learns the display only from its private displayfd.
function displayHelper(binary: string) {
  return `#!/usr/bin/python3 -I
import json, os, socket, stat, struct, subprocess, sys, unicodedata

if sys.argv[0] != "/helpers/Xvfb" or os.environ.get("XAUTHORITY") != "/work/runtime/Xauthority":
    sys.exit(1)
index = sys.argv.index("-displayfd") + 1
ready = int(sys.argv[index])
read, write = os.pipe()
if os.fork():
    os.set_inheritable(write, True)
    os.close(ready)
    sys.argv[index] = str(write)
    os.execv(${JSON.stringify(binary)}, ["Xvfb", *sys.argv[1:]])

os.close(write)
with os.fdopen(read, "rb") as pipe:
    number = pipe.readline(16).strip()
if not number.isdigit():
    sys.exit(1)
os.environ["DISPLAY"] = ":" + number.decode("ascii")
path = "/workspace/${endpoint}"
if os.path.lexists(path) and stat.S_ISSOCK(os.lstat(path).st_mode):
    os.unlink(path)
listener = socket.socket(socket.AF_UNIX)
listener.bind(path)
listener.listen(1)
os.write(ready, number + b"\\n")
os.close(ready)

def dispatch(target):
    kind = target["actionCategory"]
    payload = b""
    if kind == "click":
        x, y = target["x"], target["y"]
        if type(x) != int or type(y) != int or not (0 <= x < 1280 and 0 <= y < 800):
            raise ValueError()
        args = ["mousemove", str(x), str(y), "click", "1"]
    elif kind == "type":
        text = target["text"]
        if not 0 < len(text.encode("utf-16-le")) <= 1024 or any(
                unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") for c in text):
            raise ValueError()
        payload = text.encode("utf-8")
        args = ["type", "--file", "-"]
    elif kind == "hotkey" and target["key"] in ("Escape", "Tab", "Enter", "Left", "Right", "Up", "Down"):
        args = ["key", "Return" if target["key"] == "Enter" else target["key"]]
    else:
        raise ValueError()
    subprocess.run(["/usr/bin/xdotool", *args], input=payload, check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

while True:
    client, _ = listener.accept()
    with client:
        # Only the Host is outside this PID namespace.
        if struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0] != 0:
            continue
        with client.makefile("rb") as request:
            data = request.read(4097)
        if not data:
            continue
        if len(data) > 4096:
            sys.exit(1)
        dispatch(json.loads(data))
        client.sendall(b"1")
`
}

function displayBinary(config: ModeAConfig) {
  const override = config.helpers?.Xvfb
  const paths = override === undefined
    ? (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, 'Xvfb')) : [override]
  for (const path of paths) {
    try {
      if (!isAbsolute(path) || !statSync(path).isFile()) continue
      accessSync(path, constants.X_OK)
      return realpathSync(path)
    } catch (_error) {
      // Continue discovery past absent and inaccessible PATH entries.
    }
  }
}

/** @internal Bind input only when the real X server is available on the read-only system mount. */
export class InputDesktop extends ModeAAdapter {
  private readonly helper: string | undefined
  private installed: string | undefined

  constructor(private readonly owner: QgisStudio, private readonly projectBinding: (sessionId: string) => ProjectBinding,
    private readonly original: ModeAConfig) {
    const binary = displayBinary(original)
    const helper = process.platform === 'linux' && binary?.startsWith('/usr/')
      ? join(tmpdir(), 'qgis-input-' + randomUUID(), 'Xvfb') : undefined
    super(owner, projectBinding, helper ? { ...original, helpers: { ...original.helpers, Xvfb: helper } } : original)
    this.helper = helper
  }

  override probe() { return probeModeA(this.original) }

  override async start(key: LeaseKey) {
    this.owner.computerUse.checkDesktop(key)
    if (this.helper) {
      const binary = displayBinary(this.original)
      if (!binary?.startsWith('/usr/') || (this.installed && binary !== this.installed)) {
        throw new StudioError('MODE_A_UNAVAILABLE', { cause: await this.probe() })
      }
      if (!this.installed) {
        mkdirSync(dirname(this.helper), { mode: 0o700 })
        try {
          writeFileSync(this.helper, displayHelper(binary), { flag: 'wx', mode: 0o700 })
          this.installed = binary
        } catch (cause) {
          rmSync(dirname(this.helper), { recursive: true, force: true })
          throw new StudioError('MODE_A_FAILED', { cause })
        }
      }
    }
    return super.start(key)
  }

  /** Remove the pinned helper after all launches have settled. */
  dispose() {
    if (this.helper && this.installed) {
      rmSync(dirname(this.helper), { recursive: true, force: true })
      this.installed = undefined
    }
  }

  /** @param execution - Single-use, schema-checked approval from ComputerUseHost.
   * @returns Completion only after the isolated input process confirms the action. Any rejection quarantines the desktop.
   */
  async execute(execution: ComputerUseExecution): Promise<void> {
    const { desktop, leaseGeneration, signal, target } = execution
    const lease = this.owner.lease(desktop.sessionId)
    if (!this.installed || !lease.privateCopyPath || lease.leaseGeneration !== desktop.leaseGeneration
      || lease.projectId !== desktop.projectId || this.owner.computerUse.fence(desktop).revokedGeneration >= leaseGeneration) {
      throw new StudioError('STALE_LEASE')
    }
    const { projectPath, timeoutMs } = this.projectBinding(desktop.sessionId)
    const workspace = lease.privateCopyPath.slice(0, -(sep + projectPath).length)
    const data = Buffer.from(JSON.stringify(target))
    if (data.length > 4096) throw new StudioError('INVALID_INPUT')
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    lifetime.throwIfAborted()
    // Linux O_PATH pins the socket without following a replacement symlink. The full
    // private workspace path can exceed sockaddr_un.sun_path.
    const fd = openSync(join(workspace, endpoint), 0o10000000 | constants.O_NOFOLLOW)
    try {
      if (!fstatSync(fd).isSocket()) throw new StudioError('MODE_A_FAILED')
      const socket = connect({ path: '/proc/self/fd/' + String(fd), signal: lifetime })
      try {
        await once(socket, 'connect')
        lifetime.throwIfAborted()
        execution.check()
        socket.end(data)
        let acknowledged = false
        const replies: AsyncIterable<Buffer> = socket
        for await (const reply of replies) {
          if (acknowledged || reply.length !== 1 || reply[0] !== 0x31) throw new StudioError('MODE_A_FAILED')
          acknowledged = true
        }
        if (!acknowledged) throw new StudioError('MODE_A_FAILED')
      } finally { socket.destroy() }
    } finally { closeSync(fd) }
  }
}
