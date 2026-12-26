#!/usr/bin/python3
"""Desktop test doubles for the executable overrides. Xvfb and the Host remain real."""
import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import sys
import time
import zipfile
import struct
import zlib


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def image(width, pixels):
    header = struct.pack(">IIBBBBB", width, 1, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) +
            chunk(b"IDAT", zlib.compress(b"\0" + pixels)) + chunk(b"IEND", b""))


def packet(data, index=0):
    return struct.pack(">BBBBI", 80, 0 if index else 16, 0, index, len(data)) + data


def message(payload, opcode=0x82):
    if len(payload) < 126:
        return bytes([opcode, len(payload)]) + payload
    return struct.pack(">BBH", opcode, 126, len(payload)) + payload


def desktop(client, stream, runtime):
    with (runtime / "controls.jsonl").open("a", buffering=1) as log:
        def receive():
            first = stream.read(2)
            if not first:
                raise EOFError
            log.write(json.dumps(first.hex()) + "\n")
            assert len(first) == 2 and first[0] == 130 and first[1] & 128
            size = first[1] & 127
            if size == 126:
                size = int.from_bytes(stream.read(2), "big")
            assert size <= 4096
            mask = stream.read(4)
            data = bytes(value ^ mask[i % 4] for i, value in enumerate(stream.read(size)))
            log.write(json.dumps(base64.b64encode(data).decode()) + "\n")
            return data

        try:
            assert b"5:hello" in receive()
            greeting = packet(b";5:hello<7:version5:6.3.1\x7f\x7f")
            window = packet(b";10:new-window\x01\x00\x00\x02\x01\x7f")
            ping = packet(b";4:ping=12345\x7f\x7f")
            client.sendall(message(greeting[:3], 2) + message(greeting[3:] + window + ping, 128))
            assert b"10:map-window" in receive()
            assert b"9:ping_echo" in receive()
            red, blue = b"\xff\0\0\xff", b"\0\0\xff\xff"
            first = packet(image(2, red + red), 7) + packet(b";4:draw\x01\0\0\x02\x013:png0:=81\x7f\0<\x7f\x7f")
            client.sendall(message(first[:5]) + message(first[5:]))
            assert b"15:damage-sequence=81" in receive()
            pixels = image(1, blue)
            second = b";4:draw\x01\x01\0\x01\x013:png%d/" % len(pixels) + pixels + b"=82\x7f\0<\x7f\x7f"
            client.sendall(message(packet(second)))
            assert b"15:damage-sequence=82" in receive()
            while True:
                receive()
        finally:
            log.write('null\n')


if sys.argv[1:] == ["--version"]:
    assert "STUDIO_TEST_SECRET" not in os.environ
    print("xpra v6.3.1")
    sys.exit(0)

cwd = Path.cwd()
assert all(Path(os.environ[key]).is_relative_to(cwd) for key in (
    "HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "QGIS_CUSTOM_CONFIG_PATH"))
assert os.environ["DISPLAY"].startswith(":") and Path(os.environ["XAUTHORITY"]).exists()
assert "STUDIO_TEST_SECRET" not in os.environ

if "--project" in sys.argv:
    project = Path(sys.argv[-1])
    layer = project.parent.parent / "points.geojson"
    assert zipfile.is_zipfile(project) and layer.is_file()
    with zipfile.ZipFile(project) as archive:
        contents = [(name, archive.read(name)) for name in archive.namelist()]
    with zipfile.ZipFile(project, "w") as archive:
        for name, data in contents:
            if name.endswith(".qgs"):
                data = data.replace(b"Sheet 1", b"Desktop sheet")
            archive.writestr(name, data)
    project.with_suffix(".json").write_text(json.dumps([os.getpid(), str(cwd)]))
    time.sleep(60)
else:
    runtime = Path(os.environ["XDG_RUNTIME_DIR"])
    endpoint = runtime / "desktop.sock"
    assert runtime.stat().st_mode & 0o777 == 0o700
    assert sys.argv[1:3] == ["shadow", os.environ["DISPLAY"]]
    assert {"--daemon=no", "--systemd-run=no", "--html=on", "--ws-upgrade=yes", "--socket-permissions=600",
            f"--socket-dir={runtime}", f"--socket-dirs={runtime}", f"--bind={endpoint}"} <= set(sys.argv)
    network = ("tcp", "ssl", "ws", "wss", "ssh", "rfb", "vsock", "quic")
    assert {arg for arg in sys.argv if arg.startswith("--bind-")} == {f"--bind-{name}=" for name in network}
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(str(endpoint))
    listener.listen()
    (runtime / "xpra.pid").write_text(str(os.getpid()))
    while True:
        client, _ = listener.accept()
        with client:
            raw = b""
            while b"\r\n\r\n" not in raw:
                part = client.recv(4096)
                if not part:
                    break
                raw += part
            if not raw:
                continue
            assert b"qgis." not in raw and b"cookie" not in raw.lower() and b"sessionId" not in raw
            assert b"Sec-WebSocket-Protocol: binary\r\n" in raw
            key = next(line.split(b":", 1)[1].strip() for line in raw.splitlines()
                       if line.lower().startswith(b"sec-websocket-key:"))
            accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
            client.sendall(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
                           b"Sec-WebSocket-Accept: " + accept + b"\r\nSet-Cookie: untrusted=1\r\n\r\n")
            try:
                with client.makefile("rb") as stream:
                    desktop(client, stream, runtime)
            except (ConnectionError, EOFError):
                pass
