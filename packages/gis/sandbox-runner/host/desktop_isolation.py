"""Own one persistent L1_BWRAP desktop. Host stdin is the lifetime of the lease."""
from contextlib import ExitStack
import json
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from runner import (Directory, Refusal, bwrap_args, parts, public_path, require,
                    require_bwrap_platform, stream, version)

WORKERS = Path(__file__).resolve().parents[2] / 'qgis-studio/workers'
LAUNCH_ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}
DESKTOP_ENV = LAUNCH_ENV | {
    'HOME': '/work', 'TMPDIR': '/tmp', 'USER': 'desktop', 'LOGNAME': 'desktop',
    'XDG_CONFIG_HOME': '/work/config', 'XDG_CACHE_HOME': '/work/cache',
    'XDG_DATA_HOME': '/work/data', 'XDG_STATE_HOME': '/work/state',
    'XDG_RUNTIME_DIR': '/work/runtime', 'QGIS_CUSTOM_CONFIG_PATH': '/work/profile',
    'QT_QPA_PLATFORM': 'xcb', 'QT_XCB_GL_INTEGRATION': 'none',
    'PROJ_NETWORK': 'OFF', 'OMP_NUM_THREADS': '1',
    'OPENBLAS_NUM_THREADS': '1', 'GDAL_NUM_THREADS': '1',
}


def pin_helper(stack, path):
    """Keep overrides outside /usr pinned to individual executables until bubblewrap mounts them."""
    if Path(path).is_relative_to('/usr'):
        return path
    fd = os.open(path, os.O_PATH | os.O_NOFOLLOW)
    stack.callback(os.close, fd)
    require(stat.S_ISREG(os.fstat(fd).st_mode), 'ISOLATION_UNAVAILABLE')
    return fd


def command(session, workspace, project, python, helpers):
    """Inspect the private archive read-only before granting the desktop its writable copy."""
    require_bwrap_platform()
    require(re.fullmatch(r'/usr/bin/python3(?:\.\d+)?', python), 'ISOLATION_UNAVAILABLE')
    argv = ['--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache',
            '--ro-bind-try', '/etc/fonts', '/etc/fonts',
            '--ro-bind', str(session / 'passwd'), '/etc/passwd',
            '--ro-bind', str(session / 'group'), '/etc/group',
            '--ro-bind', str(WORKERS), '/app', '--tmpfs', '/tmp',
            '--dir', '/tmp/.X11-unix']
    private = '/workspace/' + project
    if helpers is None:
        argv.extend(['--ro-bind', str(workspace), '/workspace', '--tmpfs', '/work'])
        args = ['--layers', private]
    else:
        argv.extend(['--bind', str(workspace), '/workspace', '--bind', str(session / 'home'), '/work',
                     '--bind', str(session / 'runtime'), '/work/runtime'])
        args = [private]
        for name, path in zip(('Xvfb', 'qgis', 'xpra'), helpers, strict=True):
            if isinstance(path, int):
                target = '/helpers/' + name
                argv.extend(['--ro-bind-fd', str(path), target])
                args.append(target)
            else:
                args.append(path)
    for key, value in DESKTOP_ENV.items():
        argv.extend(['--setenv', key, value])
    return [*bwrap_args('/usr'), '--unshare-net', '--unshare-pid', '--unshare-ipc', *argv,
            '--remount-ro', '/', '--chdir', '/work', '--', python, '-I', '-B', '/app/mode_a.py', *args]


def check_owner():
    if select.select([sys.stdin], [], [], 0)[0]:
        raise SystemExit(0)


def supervise(session, workspace, project, python, helpers, output=None, pass_fds=()):
    """Keep stdin open through startup. EOF first requests clean exit, then kills the namespace."""
    check_owner()
    child = subprocess.Popen(command(session, workspace, project, python, helpers),
                             env=LAUNCH_ENV, stdin=subprocess.PIPE, stdout=output, pass_fds=pass_fds)
    try:
        while child.poll() is None:
            if select.select([sys.stdin], [], [], 0.05)[0]:
                raise SystemExit(0)
        if child.returncode == 65:
            raise Refusal('MODE_A_FAILED')
        require(child.returncode == 0, 'ISOLATION_UNAVAILABLE')
    finally:
        child.stdin.close()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def copy_layers(root, project, workspace, sources):
    """Copy pinned regular files only. Neither sandbox can see the Host workspace."""
    require(isinstance(sources, list) and all(isinstance(p, str) for p in sources))
    paths = set()
    for name in sources:
        relative = Path(*parts(name))
        require(relative != project)
        public_path(relative)
        paths.add(relative)
        if relative.suffix.lower() == '.shp':
            for ext in ('.dbf', '.shx', '.prj', '.cpg', '.qpj'):
                sidecar = relative.with_suffix(ext)
                if (root / sidecar).exists():
                    paths.add(sidecar)
    for relative in paths:
        check_owner()
        with ExitStack() as stack:
            directory = Directory(stack, root / relative.parent, root)
            source, before = directory.open(relative.name)
            if relative.suffix.lower() == '.gpkg':
                require(not any((directory.held / (relative.name + ext)).exists() for ext in ('-wal', '-journal')))
            target = workspace / relative
            require(target.parent.resolve() == target.parent)
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as copy:
                stream(source, before.st_size, check_owner, copy, public=True, empty=True)
                os.fchmod(copy.fileno(), 0o400)
            directory.check()
            require(version(before) == version((directory.held / relative.name).lstat()))


def main():
    os.umask(0o077)
    require_bwrap_platform()
    python, root, project, private, *helpers = sys.argv[1:]
    relative = Path(*parts(project))
    workspace = Path(private).parents[len(relative.parts) - 1]
    require(workspace.name == 'workspace' and workspace / relative == Path(private)
            and Path(private).resolve(strict=True) == Path(private))
    session = Path.cwd()
    (session / 'runtime').mkdir(mode=0o700)
    (session / 'home/profile').mkdir(mode=0o700, parents=True)
    uid, gid = os.getuid(), os.getgid()
    (session / 'passwd').write_text(f'desktop:x:{uid}:{gid}::/work:/bin/sh\n')
    (session / 'group').write_text(f'desktop:x:{gid}:\n')
    with tempfile.TemporaryFile(dir=session) as manifest:
        supervise(session, workspace, project, python, None, manifest)
        manifest.seek(0)
        try:
            copy_layers(Path(root), relative, workspace, json.load(manifest))
        except (Refusal, OSError, ValueError) as error:
            raise Refusal('MODE_A_FAILED') from error
    with ExitStack() as stack:
        pinned = [pin_helper(stack, path) for path in helpers]
        supervise(session, workspace, project, python, pinned,
                  pass_fds=tuple(fd for fd in pinned if isinstance(fd, int)))


if __name__ == '__main__':
    def stop(_signal, _frame):
        raise SystemExit(0)

    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, stop)
    try:
        main()
    except (Refusal, OSError, ValueError, subprocess.SubprocessError) as error:
        failure = 'MODE_A_FAILED' if isinstance(error, Refusal) and str(error) == 'MODE_A_FAILED' else 'ISOLATION_UNAVAILABLE'
        print(failure, flush=True)
        sys.exit(1)
