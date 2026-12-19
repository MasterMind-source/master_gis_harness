"""Supervise a private X display, QGIS and a WebSocket helper until Host EOF or child exit."""
import os
from pathlib import Path
import select
import shutil
import stat
import struct
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mode_b import require, stamp, validate_archive


def copy_layers(root, project, private):
    """Reproduce the project's relative paths with independent files, never links to live data."""
    workspace = private.parents[len(project.parts) - 1]
    original = stamp(private, workspace)
    validate_archive(private)
    with zipfile.ZipFile(private) as archive:
        name = next(n for n in archive.namelist() if n.lower().endswith(".qgs"))
        layers = ET.fromstring(archive.read(name)).findall("./projectlayers/maplayer")
    sources = set()
    for layer in layers:
        require(layer.findtext("provider") in ("ogr", "gdal"))
        raw = layer.findtext("datasource", "").partition("|")[0]
        require(raw and not Path(raw).is_absolute())
        source = Path(os.path.abspath(root / project.parent / raw))
        require(source.is_relative_to(root) and source != root / project)
        require(Path(os.path.abspath(private.parent / raw)) == workspace / source.relative_to(root))
        sources.add(source)
        if source.suffix.lower() == ".shp":
            for ext in (".dbf", ".shx", ".prj", ".cpg", ".qpj"):
                sidecar = source.with_suffix(ext)
                if sidecar.exists():
                    sources.add(sidecar)
    for source in sources:
        before = stamp(source, root)
        target = workspace / source.relative_to(root)
        target.parent.mkdir(parents=True, exist_ok=True)
        require(target.parent.resolve() == target.parent)
        with source.open("rb") as data, target.open("xb") as copy:
            shutil.copyfileobj(data, copy)
        require(before == stamp(source, root))
        target.chmod(0o400)
    require(original == stamp(private, workspace))


def start_display(launch, xvfb):
    # Empty display number matches the free display selected by Xvfb via -displayfd.
    def field(data):
        return struct.pack(">H", len(data)) + data

    auth = Path(os.environ["XAUTHORITY"])
    auth.write_bytes(b"\xff\xff" + field(b"") + field(b"") + field(b"MIT-MAGIC-COOKIE-1") + field(os.urandom(16)))
    read, write = os.pipe()
    try:
        launch(xvfb, "-displayfd", str(write), "-auth", str(auth), "-nolisten", "tcp",
               "-screen", "0", "1280x800x24", pass_fds=(write,))
    finally:
        os.close(write)
    with os.fdopen(read, "rb") as pipe:
        number = pipe.readline(16).strip()
    require(number.isdigit())
    os.environ["DISPLAY"] = ":" + number.decode("ascii")


def main():
    os.umask(0o077)
    root, project, private, xvfb, qgis, backend, *helpers = sys.argv[1:]
    children = []

    def launch(*args, pass_fds=()):
        children.append(subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, pass_fds=pass_fds))

    def alive():
        return all(child.poll() is None for child in children) and not select.select([sys.stdin], [], [], 0)[0]

    def wait_socket(path):
        while not path.exists():
            require(alive())
            time.sleep(0.02)
        require(stat.S_ISSOCK(path.lstat().st_mode))

    try:
        copy_layers(Path(root), Path(project), Path(private))
        start_display(launch, xvfb)
        launch(qgis, "--nologo", "--noplugins", "--profiles-path", os.environ["QGIS_CUSTOM_CONFIG_PATH"],
               "--project", private)
        endpoint = Path.cwd() / "desktop.sock"
        if backend == "xpra":
            launch(helpers[0], "shadow", os.environ["DISPLAY"], "--daemon=no", "--bind=" + str(endpoint),
                   "--ws-upgrade=yes", "--mdns=no", "--pulseaudio=no", "--clipboard=no",
                   "--file-transfer=no", "--printing=no")
        else:
            rfb = Path.cwd() / "rfb.sock"
            launch(helpers[0], "-display", os.environ["DISPLAY"], "-localhost", "-unixsock", str(rfb),
                   "-rfbport", "0", "-no6", "-nopw", "-forever", "-shared", "-noclipboard")
            wait_socket(rfb)
            launch(helpers[1], "--unix-listen=" + str(endpoint), "--unix-target=" + str(rfb))
        wait_socket(endpoint)
        require(alive())
        print("ready", flush=True)
        while alive():
            select.select([sys.stdin], [], [], 0.1)
    finally:
        for child in reversed(children):
            if child.poll() is None:
                child.terminate()
        for child in reversed(children):
            try:
                child.wait(timeout=1)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()


if __name__ == "__main__":
    main()
