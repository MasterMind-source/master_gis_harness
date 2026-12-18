/** Linux namespace launch policy; no ambient host root or environment reaches GDAL. @module */
import type { Config } from './index.ts'

/**
 * @param config - Explicit host executables.
 * @param backend - Read-only backend file.
 * @param input - Pinned approved directory.
 * @param job - Private writable staging.
 * @returns Fail-closed bubblewrap argv.
 */
export function sandboxArgv(config: Config, backend: string, input: string, job: string): string[] {
  if (process.platform !== 'linux' || !config.bubblewrap.startsWith('/usr/') || !config.python.startsWith('/usr/')) throw new Error('BACKEND_UNAVAILABLE: Linux system Python and bubblewrap required')
  return [config.bubblewrap, '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--ro-bind', input, '/input',
    '--dir', '/app', '--ro-bind', backend, '/app/backend.py', '--bind', job, '/job', '--chdir', '/job',
    '--clearenv', '--setenv', 'HOME', '/job', '--setenv', 'TMPDIR', '/job',
    '--setenv', 'OPENBLAS_NUM_THREADS', '1', '--setenv', 'OMP_NUM_THREADS', '1',
    '--setenv', 'GDAL_DRIVER_PATH', 'disable', '--setenv', 'GDAL_PYTHON_DRIVER_PATH', 'disable',
    '--setenv', 'GDAL_SKIP', 'VRT', '--setenv', 'GDAL_CONFIG_FILE', '/dev/null',
    '--setenv', 'GDAL_PAM_ENABLED', 'NO', '--setenv', 'PROJ_NETWORK', 'OFF',
    config.python, '-I', '-B', '/app/backend.py']
}
