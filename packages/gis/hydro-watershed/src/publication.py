"""Atomically publish the complete watershed directory on Linux."""

from contextlib import ExitStack
import ctypes
import errno
import hashlib
import os
from pathlib import Path
import secrets
import shutil

from files import Refusal, require, workspace


def replace_never(root, stage, destination):
    try:
        rename = ctypes.CDLL(None, use_errno=True).renameat2
    except AttributeError as error:
        raise Refusal('PUBLICATION', 'Linux exclusive rename is required') from error
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(root, os.fsencode(stage), root, os.fsencode(destination), 1):
        code = ctypes.get_errno()
        if code in (errno.EEXIST, errno.ENOTEMPTY):
            raise Refusal('OUTPUT_EXISTS', 'Choose a new output directory')
        raise OSError(code, os.strerror(code))


def copy_verified(source, directory, name, entry):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    with os.fdopen(fd, 'wb') as target, source.open('rb') as data:
        shutil.copyfileobj(data, target)
        target.flush()
        os.fsync(target.fileno())
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, 'rb') as actual:
        require(os.fstat(actual.fileno()).st_size == entry['sizeBytes']
                and hashlib.file_digest(actual, 'sha256').hexdigest() == entry['sha256'],
                'QC', 'Bundle member failed publication readback')


def publish_bundle(job, root, destination, temporary, sources, entries):
    stage = f'.gis-hydro-stage-{secrets.token_hex(12)}'
    os.mkdir(stage, 0o700, dir_fd=root)
    names = [Path(entry['path']).name for entry in entries]
    renamed = False
    try:
        held = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
        try:
            for name, entry in zip(names, entries, strict=True):
                copy_verified(temporary / name, held, name, entry)
            os.fsync(held)
            with ExitStack() as stack:
                current = workspace(job['root'], job['trustedRoots'], stack)
                require(os.path.samestat(os.fstat(root), os.fstat(current))
                        and os.path.samestat(os.fstat(held), os.stat(stage, dir_fd=root, follow_symlinks=False)),
                        'PUBLICATION', 'Workspace or staging directory changed')
                for source in sources:
                    source.verify(current)
                require((temporary / 'job.json').is_file(), 'CANCELLED', 'Publication cancelled')
                replace_never(root, stage, destination)
                renamed = True
                require(os.path.samestat(os.fstat(held), os.stat(destination, dir_fd=current, follow_symlinks=False)),
                        'PUBLICATION', 'Published directory changed')
                for source in sources:
                    source.verify(current)
            os.fsync(root)
        finally:
            if not renamed:
                for name in names:
                    try:
                        os.unlink(name, dir_fd=held)
                    except FileNotFoundError:
                        pass
            os.close(held)
    finally:
        if not renamed:
            os.rmdir(stage, dir_fd=root)
