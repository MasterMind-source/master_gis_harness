/** Host-only credential setup and lookup. Native subprocesses receive secrets only through private pipes. */
import { spawn, type SpawnOptions } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { parseEnv } from 'node:util'
import { hostEnv, Refusal, trustedPython } from './common.ts'

const service = 'gis-launcher-core'
const account = 'deepseek'
const maxKeyBytes = 4096
const windowsKeyBytes = 1280 // Credential Manager allows 2560 bytes for the UTF-16LE blob.
/** Generic credential owned by the interactive Windows user. */
export const windowsTarget = service + '/' + account

const windowsScript = `import ctypes as c, sys
from ctypes import wintypes as w

class Credential(c.Structure):
    _fields_ = [('flags', w.DWORD), ('kind', w.DWORD), ('target', w.LPWSTR), ('comment', w.LPWSTR),
                ('modified', w.FILETIME), ('size', w.DWORD), ('blob', c.c_void_p), ('persist', w.DWORD),
                ('count', w.DWORD), ('attrs', c.c_void_p), ('alias', w.LPWSTR), ('name', w.LPWSTR)]

api = c.WinDLL('advapi32.dll', use_last_error=True, winmode=0x800)
pointer = c.POINTER(Credential)
api.CredReadW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, c.POINTER(pointer)]
api.CredReadW.restype = w.BOOL
api.CredWriteW.argtypes = [pointer, w.DWORD]
api.CredWriteW.restype = w.BOOL
api.CredFree.argtypes = [c.c_void_p]
api.CredFree.restype = None
action, target = sys.argv[1:]
generic, local_machine = 1, 2
if action == 'write':
    secret = sys.stdin.buffer.read(${windowsKeyBytes + 1})
    if not 0 < len(secret) <= ${windowsKeyBytes}:
        sys.exit(21)
    blob = c.create_string_buffer(secret.decode('ascii').encode('utf-16-le'))
    entry = Credential(0, generic, target, None, w.FILETIME(), len(blob) - 1, c.addressof(blob),
                       local_machine, 0, None, None, '${account}')
    if not api.CredWriteW(c.byref(entry), 0):
        sys.exit(1)
else:
    entry = pointer()
    if not api.CredReadW(target, generic, 0, c.byref(entry)):
        sys.exit(20 if c.get_last_error() == 1168 else 1)
    try:
        row = entry.contents
        if not row.blob or not 0 < row.size <= ${windowsKeyBytes * 2} or row.size % 2:
            sys.exit(21)
        try:
            secret = c.string_at(row.blob, row.size).decode('utf-16-le').encode('ascii')
        except UnicodeError:
            sys.exit(21)
        sys.stdout.buffer.write(secret)
    finally:
        api.CredFree(entry)`

// Keychain's command-line setter takes the password as an argument. Use the
// Security framework so it receives bytes directly and returns typed OSStatus values.
const macScript = `import ctypes as c, sys

security = c.CDLL('/System/Library/Frameworks/Security.framework/Security')
foundation = c.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
ptr, uint = c.c_void_p, c.c_uint32
find = security.SecKeychainFindGenericPassword
find.argtypes = [ptr, uint, c.c_char_p, uint, c.c_char_p, c.POINTER(uint), c.POINTER(ptr), c.POINTER(ptr)]
find.restype = c.c_int32
add = security.SecKeychainAddGenericPassword
add.argtypes = [ptr, uint, c.c_char_p, uint, c.c_char_p, uint, c.c_char_p, c.POINTER(ptr)]
add.restype = c.c_int32
modify = security.SecKeychainItemModifyAttributesAndData
modify.argtypes = [ptr, ptr, uint, c.c_char_p]
modify.restype = c.c_int32
security.SecKeychainItemFreeContent.argtypes = [ptr, ptr]
security.SecKeychainItemFreeContent.restype = c.c_int32
foundation.CFRelease.argtypes = [ptr]
foundation.CFRelease.restype = None

action, service, account = sys.argv[1:]
service, account = service.encode('ascii'), account.encode('ascii')
query = (None, len(service), service, len(account), account)
item_not_found = -25300
if action == 'write':
    secret = sys.stdin.buffer.read(${maxKeyBytes + 1})
    if not 0 < len(secret) <= ${maxKeyBytes}:
        sys.exit(21)
    item = ptr()
    status = find(*query, None, None, c.byref(item))
    if status == item_not_found:
        status = add(*query, len(secret), secret, None)
    elif status == 0:
        try:
            status = modify(item, None, len(secret), secret)
        finally:
            foundation.CFRelease(item)
    sys.exit(0 if status == 0 else 1)
else:
    size, password = uint(), ptr()
    status = find(*query, c.byref(size), c.byref(password), None)
    if status != 0:
        sys.exit(20 if status == item_not_found else 1)
    try:
        if not password or not 0 < size.value <= ${maxKeyBytes}:
            sys.exit(21)
        sys.stdout.buffer.write(c.string_at(password, size.value))
    finally:
        if password:
            security.SecKeychainItemFreeContent(None, password)`

type CredentialBackend = 'secret-service' | 'keychain' | 'credential-manager'
type CredentialState = 'configured' | 'missing' | 'backend-unavailable' | 'invalid-input' | 'verification-failed'

/** Safe to report to Desktop and Doctor. A configured entry passed local validation only. */
export interface CredentialStatus {
  /** Result of the requested operation. */
  status: CredentialState
  /** Native store selected for this OS, if supported. */
  backend: CredentialBackend | null
  /** Fixed user guidance for the result. */
  remediation: string | null
}

interface CredentialHost {
  platform: NodeJS.Platform
  python(): string
  spawn(command: string, args: string[], options: SpawnOptions): ReturnType<typeof spawn>
}

const local: CredentialHost = { platform: process.platform, python: trustedPython, spawn }
const guidance: Record<CredentialBackend, string> = {
  'secret-service': 'Install libsecret tools and start and unlock Secret Service in your desktop session.',
  keychain: 'Unlock your macOS login Keychain, allow launcher access, and check the trusted launcher Python.',
  'credential-manager': 'Sign in to Windows interactively and check Credential Manager and the trusted launcher Python.',
}
const setupGuidance = 'Enter the DeepSeek API key using the native launcher setup.'

function status(backend: CredentialBackend | null, state: CredentialState): CredentialStatus {
  const remediation: Record<CredentialState, string | null> = {
    configured: null,
    missing: setupGuidance,
    'backend-unavailable': backend ? guidance[backend] : 'Use a supported Linux, macOS, or Windows host.',
    'invalid-input': 'Enter an API key within the native store’s size limit using printable ASCII without spaces.',
    'verification-failed': 'The key could not be verified. Review the entry in the OS credential store, then run setup again.',
  }
  return { status: state, backend, remediation: remediation[state] }
}

function backendFor(platform: NodeJS.Platform): CredentialBackend | null {
  switch (platform) {
    case 'linux': return 'secret-service'
    case 'darwin': return 'keychain'
    case 'win32': return 'credential-manager'
    default: return null
  }
}

type Command = { file: string; args: string[] }
type NativeStore = { read: Command; write: Command }

function nativeStore(host: CredentialHost, backend: CredentialBackend, target = windowsTarget): NativeStore {
  if (backend === 'secret-service') {
    const file = '/usr/bin/secret-tool'
    const entry = ['service', service, 'account', account]
    return {
      read: { file, args: ['lookup', ...entry] },
      write: { file, args: ['store', '--label=GIS Launcher (DeepSeek)', ...entry] },
    }
  }
  const file = host.python()
  const windows = backend === 'credential-manager'
  const flags = ['-I', '-B', '-S', '-c', windows ? windowsScript : macScript]
  const entry = windows ? [target] : [service, account]
  return {
    read: { file, args: [...flags, 'read', ...entry] },
    write: { file, args: [...flags, 'write', ...entry] },
  }
}

function run(host: CredentialHost, command: Command, input?: string) {
  return new Promise<{ code: number | null; output: Buffer; diagnostic: boolean; overflow: boolean }>((resolve) => {
    const reading = input === undefined
    const child = host.spawn(command.file, command.args, {
      env: hostEnv(), windowsHide: true, timeout: 5000, killSignal: 'SIGKILL',
      stdio: reading ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'ignore', 'ignore'],
    })
    const chunks: Buffer[] = []
    let bytes = 0
    let failed = false
    let diagnostic = false
    let overflow = false
    const fail = () => { failed = true }
    child.on('error', fail)
    child.stdout?.on('error', fail)
    child.stderr?.on('error', fail)
    child.stdin?.on('error', fail)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (overflow) return
      bytes += chunk.length
      if (bytes > maxKeyBytes) {
        overflow = true
        child.kill('SIGKILL')
      } else {
        chunks.push(chunk)
      }
    })
    child.stderr?.on('data', () => { diagnostic = true })
    child.once('close', (code) => {
      resolve({
        code: failed ? null : code,
        output: !failed && code === 0 && !overflow ? Buffer.concat(chunks, bytes) : Buffer.alloc(0),
        diagnostic,
        overflow,
      })
    })
    child.stdin?.end(input)
  })
}

function validKey(key: string | undefined, limit = maxKeyBytes): key is string {
  return key !== undefined && key.length > 0 && key.length <= limit && !/[^!-~]/u.test(key)
}

type Readback = { status: 'configured'; key: string } | { status: 'missing' | 'backend-unavailable' | 'verification-failed' }

async function readNative(host: CredentialHost, backend: CredentialBackend, command: Command): Promise<Readback> {
  const { code, output, diagnostic, overflow } = await run(host, command)
  if (overflow || (backend !== 'secret-service' && code === 21)) return { status: 'verification-failed' }
  // libsecret exits 1 for no match without writing a diagnostic.
  const missing = backend === 'secret-service' ? code === 1 && !diagnostic : code === 20
  if (missing) return { status: 'missing' }
  if (code !== 0) return { status: 'backend-unavailable' }
  const key = output.toString('latin1')
  return validKey(key) ? { status: 'configured', key } : { status: 'verification-failed' }
}

/** Check whether the current OS user can read a valid native entry.
 * @param host - Trusted launcher process adapter. Defaults to the local OS and its verified interpreter.
 * @returns Status and fixed remediation without the credential or native diagnostics.
 */
export async function credentialStatus(host = local): Promise<CredentialStatus> {
  const backend = backendFor(host.platform)
  if (!backend) return status(null, 'backend-unavailable')
  try {
    return status(backend, (await readNative(host, backend, nativeStore(host, backend).read)).status)
  } catch {
    return status(backend, 'backend-unavailable')
  }
}

/** Set the native entry from a trusted host input and verify its exact readback.
 * A failed write can have an unknown outcome. After a reported write success, verification
 * failures leave the store for the operator to inspect, since it may contain a concurrent update.
 * @param key - Key collected in the trusted launcher, outside the renderer.
 * @param host - Trusted launcher process adapter. Defaults to the local OS and its verified interpreter.
 * @returns Setup status and fixed remediation without the credential or native diagnostics.
 */
export async function initializeCredential(key: string, host = local): Promise<CredentialStatus> {
  const backend = backendFor(host.platform)
  if (!backend) return status(null, 'backend-unavailable')
  if (!validKey(key, backend === 'credential-manager' ? windowsKeyBytes : maxKeyBytes)) {
    return status(backend, 'invalid-input')
  }
  let store: NativeStore
  try {
    store = nativeStore(host, backend)
    if ((await run(host, store.write, key)).code !== 0) return status(backend, 'backend-unavailable')
  } catch {
    return status(backend, 'backend-unavailable')
  }
  try {
    const result = await readNative(host, backend, store.read)
    if (result.status === 'configured' && result.key === key) return status(backend, 'configured')
  } catch {
    return status(backend, 'verification-failed')
  }
  return status(backend, 'verification-failed')
}

/** Read a generic credential over an inherited pipe. No native output escapes on failure.
 * @param target - Host-owned target name, independent of instance configuration.
 * @returns The current user's secret, or a credential refusal.
 */
export async function windowsCredential(target: string): Promise<string> {
  const backend = 'credential-manager'
  const { read } = nativeStore(local, backend, target)
  try {
    const result = await readNative(local, backend, read)
    if (result.status === 'configured') return result.key
  } catch {
    throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
  }
  throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
}

/** Resolve only a provider-specific key or an explicitly matched shared configuration.
 * @param text - Private Linux memory configuration.
 * @param model - Requested model from the host allowlist.
 * @returns The configured secret, absent when no key is provisioned.
 */
export function memoryKey(text: string, model: string): string | undefined {
  const env = parseEnv(text)
  if (env.DEEPSEEK_API_KEY) return env.DEEPSEEK_API_KEY
  if (env.API_MODEL !== model || !env.API_BASE_URL || URL.parse(env.API_BASE_URL)?.href !== 'https://api.deepseek.com/') {
    throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
  }
  return env.API_KEY
}

/** Apply the same credential checks before startup and before each request.
 * @param lookup - Private credential source. Its diagnostics stay local.
 * @param model - Model with a validated tariff.
 * @returns A header-safe key for the trusted transport only.
 */
export async function requireCredential(lookup: ReturnType<typeof credentials>, model: string): Promise<string> {
  let secret
  try { secret = await lookup(model) }
  catch { throw new Refusal('CREDENTIAL_UNAVAILABLE', 503) }
  if (!validKey(secret)) throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
  return secret
}

/** Native credential lookup under the current OS user or explicitly authorized headless Linux input.
 * @param memory - On Linux, opt in to reading the file named by `GIS_LAUNCHER_ENV_FILE` for each request.
 * @param host - Trusted launcher process adapter. Defaults to the local OS and its verified interpreter.
 * @returns A fresh secret for one request. Errors carry no native diagnostics.
 * @throws `SET_GIS_LAUNCHER_ENV_FILE` when the opt-in has no configured path.
 */
export function credentials(memory: boolean, host = local): (model: string) => Promise<string | undefined> {
  const envFile = memory ? process.env.GIS_LAUNCHER_ENV_FILE : undefined
  if (memory) {
    if (host.platform !== 'linux') throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
    if (!envFile?.trim()) throw new Refusal('SET_GIS_LAUNCHER_ENV_FILE', 503)
  }
  return async (model) => {
    try {
      if (envFile) return memoryKey(await readFile(envFile, 'utf8'), model)
      const backend = backendFor(host.platform)
      if (backend) {
        const result = await readNative(host, backend, nativeStore(host, backend).read)
        if (result.status === 'configured') return result.key
      }
    } catch {
      throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
    }
    throw new Refusal('CREDENTIAL_UNAVAILABLE', 503)
  }
}
