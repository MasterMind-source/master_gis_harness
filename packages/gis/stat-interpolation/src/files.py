"""Descriptor-relative checked paths and bounded source snapshot hashing."""

from contextlib import ExitStack
import hashlib
import os
import stat


class Refusal(Exception):
    """Expected refusal with a stable error code."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def identity(st):
    return st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def hash_stream(stream, limit, target=None):
    digest, size = hashlib.sha256(), 0
    while block := stream.read(1 << 20):
        size += len(block)
        require(size <= limit, 'INPUT_SIZE', 'File exceeded its byte budget')
        digest.update(block)
        if target is not None:
            target.write(block)
    return digest.hexdigest(), size


def descend(fd, parts, stack):
    for part in parts:
        st = os.stat(part, dir_fd=fd, follow_symlinks=False)
        require(not stat.S_ISLNK(st.st_mode), 'SYMLINK', 'Path components may not be symlinks')
        fd = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=fd)
        stack.callback(os.close, fd)
    return fd


def workspace(path, roots, stack):
    require(isinstance(path, str) and path.startswith('/') and not path.startswith('//') and os.path.normpath(path) == path
            and any(os.path.commonpath((root, path)) == root for root in roots), 'WORKSPACE', 'Session root is not trusted')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    stack.callback(os.close, fd)
    return descend(fd, path[1:].split('/') if path != '/' else [], stack)


def relative(value, output=False):
    require(isinstance(value, str) and 0 < len(value) <= 1024 and all(ord(c) >= 32 and c not in '\\:|\x7f' for c in value)
            and all(p not in ('', '.', '..') and len(os.fsencode(p)) <= 255 for p in value.split('/')),
            'PATH', 'Use a Session-relative path without traversal')
    if output:
        require(all(all(c.isascii() and (c.isalnum() or c in '_.-') for c in p) and p[0].isalnum() for p in value.split('/')),
                'PATH', 'Output directory components must be safe ASCII names')
    return value


def parent(root, path, stack):
    *parts, leaf = path.split('/')
    return descend(root, parts, stack), leaf


def exists(directory, leaf):
    try:
        os.stat(leaf, dir_fd=directory, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False
