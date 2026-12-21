"""Host-owned, per-invocation scratch with live aggregate accounting."""
from contextlib import contextmanager
import os
from pathlib import Path
import shutil
import stat
import sys

from files import Directory, Refusal, mount_id, require

# Retain free space for concurrent host activity between supervisor checks.
HEADROOM = 256 << 20


def check_limits(config):
    """Validate the physical grant and derive mapping and disk allowances."""
    memory = config.get('memoryBytes', 2 << 30)
    tier = config.get('memoryTierGiB')
    require(type(memory) is int and memory > 0, 'CONFIG')
    if memory > 4 << 30:
        require(config.get('image') == 'sci' and config.get('mode') == 'L1_OCI', 'CONFIG')
    if tier == 6:
        require(type(tier) is int and memory == 6 << 30, 'CONFIG')
    elif 'memoryTierGiB' in config:
        require(type(tier) is int and tier in (1, 2, 4) and memory <= tier << 30, 'CONFIG')
    else:
        # The broker rounds physical grants up to MiB before admission.
        require(memory <= 6143 << 20, 'CONFIG')
    address = memory + (1 << 30 if tier else 0)
    supplied = config.get('nativeAddressSpaceBytes', address)
    require(type(supplied) is int and supplied == address, 'CONFIG')
    quota = config.get('stagingBytes', min(memory * 2, 8 << 30))
    require(type(quota) is int and 0 < quota < 2**53, 'CONFIG')
    return address, quota


def disk_parent(stack, task):
    if sys.platform != 'linux':
        return task
    # Session roots may themselves live in the host's memory-backed /tmp.
    for path in (task.path, Path('/var/tmp')):
        directory = task if path == task.path else Directory(stack, path)
        prefix = str(mount_id(directory.fd)) + ' '
        with open('/proc/self/mountinfo') as mounts:
            for line in mounts:
                if line.startswith(prefix) and line.split(' - ', 1)[1].split()[0] not in ('tmpfs', 'ramfs'):
                    return directory
    raise Refusal('DISK_FULL')


def remove_private(path, identity):
    try:
        require(os.path.samestat(identity, path.lstat()), 'CLEANUP_FAILED')
        shutil.rmtree(path)
    except OSError as error:
        raise Refusal('CLEANUP_FAILED') from error


def charge(directory, remaining, check, error='STAGING_LIMIT'):
    """Count regular files without following worker-created links or directory swaps."""
    def changed(error):
        if not isinstance(error, FileNotFoundError):
            raise error

    if hasattr(os, 'fwalk'):
        rows = os.fwalk(directory, onerror=changed)
    else:
        rows = ((base, dirs, files, None) for base, dirs, files in os.walk(directory, onerror=changed))
    for base, _, files, fd in rows:
        check()
        for name in files:
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False) if fd is not None else (Path(base) / name).lstat()
            except FileNotFoundError:
                continue  # Temporary files may disappear during the scan.
            if stat.S_ISREG(info.st_mode):
                remaining -= info.st_size
                require(remaining >= 0, error)
    return remaining


class Scratch:
    def __init__(self, stack, task, quota):
        self.quota = quota
        self.parent = disk_parent(stack, task)
        self.name = task.path.name + '-scratch'
        self.path = self.parent.path / self.name
        self.held = self.parent.held / self.name
        self.held.mkdir(mode=0o700)
        self.identity = self.held.lstat()
        stack.callback(remove_private, self.held, self.identity)
        self.directory = Directory(stack, self.path)
        require(os.path.samestat(self.identity, self.directory.identity), 'PATH_CHANGED')
        if sys.platform == 'linux':
            require(self.identity.st_uid == os.getuid() and self.identity.st_mode & 0o077 == 0)
        self.claim = dict(device=str(self.identity.st_dev), inode=str(self.identity.st_ino))

    @contextmanager
    def invocation(self, output, output_bytes, check, workspace=False):
        self.directory.check()
        path = self.directory.held / 'tmp'
        path.mkdir(mode=0o700)
        identity = path.lstat()
        try:
            require(shutil.disk_usage(path).free >= self.quota + HEADROOM +
                    (output_bytes if identity.st_dev == output.stat().st_dev else 0), 'DISK_FULL')

            def monitor():
                check()
                require(shutil.disk_usage(path).free >= HEADROOM, 'DISK_FULL')
                require(shutil.disk_usage(output).free >= 16 << 20, 'DISK_FULL')
                remaining = charge(path, self.quota, check)
                # Job-file adapters also reconstruct their disposable workspace in /output.
                charge(output, output_bytes + (remaining if workspace else 0), check, 'BUDGET_EXCEEDED')

            yield self.path / 'tmp', monitor
        finally:
            remove_private(path, identity)
