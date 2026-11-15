"""FD-anchored filesystem primitives adapted from raster-io; no dataset parsing."""
from __future__ import annotations
import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import stat
import tempfile


class Refusal(Exception):
    """Stable business failure, without a partial descriptor."""
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def relative(value):
    require(isinstance(value, str) and 0 < len(value) <= 4096 and not any(c in value for c in ('\\', ':', '|', '\0')) and not value.startswith('/') and all(p not in ('', '.', '..') for p in value.split('/')), 'PATH', 'Use a workspace-relative path without special or dot components')
    require(Path(value).suffix.lower() in ('.dat', '.tif', '.tiff'), 'PATH', 'Only .dat/.tif/.tiff are supported')
    return value


def identity(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def open_dir(path, stack):
    require(isinstance(path, str) and os.path.isabs(path) and os.path.normpath(path) == path, 'WORKSPACE', 'Configure a canonical absolute workspace/root')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    stack.callback(os.close, fd)
    for component in path.split('/')[1:]:
        if not component:
            continue
        # O_DIRECTORY can report ENOTDIR for a symlink; classify it before open.
        require(not stat.S_ISLNK(os.stat(component, dir_fd=fd, follow_symlinks=False).st_mode), 'SYMLINK', 'Workspace directories must not be symlinks')
        fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        stack.callback(os.close, fd)
    return fd


def open_source(root_fd, value, stack):
    fd = root_fd
    for component in value.split('/')[:-1]:
        require(not stat.S_ISLNK(os.stat(component, dir_fd=fd, follow_symlinks=False).st_mode), 'SYMLINK', 'Source directories must not be symlinks')
        fd = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        stack.callback(os.close, fd)
    leaf = value.split('/')[-1]
    st = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
    require(not stat.S_ISLNK(st.st_mode), 'SYMLINK', 'Source must not be a symlink')
    require(stat.S_ISREG(st.st_mode), 'NOT_FILE', 'Source must be a regular file')
    source = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    stack.callback(os.close, source)
    require(identity(st) == identity(os.fstat(source)), 'CHANGED', 'Source changed while opening')
    return source, st


def digest(fd, destination=None, limit=None):
    os.lseek(fd, 0, os.SEEK_SET)
    h = hashlib.sha256()
    size = 0
    while chunk := os.read(fd, 1024 * 1024):
        size += len(chunk)
        require(limit is None or size <= limit, 'CHANGED', 'Source grew while reading')
        h.update(chunk)
        if destination is not None:
            destination.write(chunk)
    return h.hexdigest()
