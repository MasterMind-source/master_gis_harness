"""Fail-closed Linux network denial for the system PyQGIS worker."""

import ctypes
import errno


def deny_network():
    """Block creation and connection of sockets before opening a dataset."""
    lib = ctypes.CDLL('libseccomp.so.2')
    lib.seccomp_init.argtypes = [ctypes.c_uint32]
    lib.seccomp_init.restype = ctypes.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    lib.seccomp_syscall_resolve_name.restype = ctypes.c_int
    lib.seccomp_rule_add.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_load.argtypes = [ctypes.c_void_p]
    lib.seccomp_release.argtypes = [ctypes.c_void_p]
    ctx = lib.seccomp_init(0x7fff0000)
    if not ctx:
        raise RuntimeError('Cannot initialize libseccomp')
    try:
        for name in (b'socket', b'connect', b'socketpair'):
            syscall = lib.seccomp_syscall_resolve_name(name)
            if syscall < 0 or lib.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, syscall, 0) != 0:
                raise RuntimeError('Cannot configure network denial')
        if lib.seccomp_load(ctx) != 0:
            raise RuntimeError('Cannot activate network denial')
    finally:
        lib.seccomp_release(ctx)
