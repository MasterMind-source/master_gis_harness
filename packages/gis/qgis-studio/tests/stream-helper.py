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
elif "-unixsock" in sys.argv:
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(sys.argv[sys.argv.index("-unixsock") + 1])
    listener.listen()
    time.sleep(60)
else:
    listener = socket.socket(socket.AF_UNIX)
    endpoint = next(arg.split("=", 1)[1] for arg in sys.argv if arg.startswith(("--bind=", "--unix-listen=")))
    listener.bind(endpoint)
    listener.listen()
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
            key = next(line.split(b":", 1)[1].strip() for line in raw.splitlines()
                       if line.lower().startswith(b"sec-websocket-key:"))
            accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
            client.sendall(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n"
                           b"Sec-WebSocket-Accept: " + accept + b"\r\nSet-Cookie: untrusted=1\r\n\r\n")
            with client.makefile("rb") as stream:
                frame = stream.read(8)
                if frame:
                    assert frame[:2] == b"\x82\x82"
                    data = bytes(a ^ b for a, b in zip(frame[2:4], frame[6:8]))
                    client.sendall(b"\x82\x02" + data)
                    stream.read()
