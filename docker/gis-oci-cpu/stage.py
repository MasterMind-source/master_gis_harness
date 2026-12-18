"""Fedora CPU tools and per-worker Python environments from the local GIS archives."""

import json
import os
from pathlib import Path
import subprocess
import tarfile
import zipfile


def venv(ctx, name, wheels):
    source = ctx.repo / "packages/gis" / name / "src"
    lock = source / (
        "backend-requirements.txt" if name == "stat-regression" else "requirements.cp314-linux-x86_64.lock"
    )
    env = ctx.dest("/opt/venvs/" + name)
    subprocess.run(
        ["uv", "venv", "--offline", "--no-project", "--python", "/usr/bin/python3", env], check=True
    )
    subprocess.run(
        [
            "uv",
            "pip",
            "install",
            "--offline",
            "--no-index",
            "--no-cache",
            "--no-build",
            "--link-mode=copy",
            "--require-hashes",
            "--no-deps",
            "--python",
            env / "bin/python3",
            "--find-links",
            wheels,
            "-r",
            lock,
        ],
        check=True,
    )
    ctx.records[name] = dict(lock=ctx.digest(lock), wheels=str(wheels.name))
    if name == "stat-regression":
        ctx.link("/opt/venvs/stat-regression/lib/python3.14/site-packages/osgeo", ctx.site + "/osgeo")


def database(ctx):
    packages = sorted((ctx.runs / "gis-ext-postgis-GzmyRata/raw").glob("*.rpm"))
    if len(packages) != 4:
        raise ValueError("Expected four signed PostgreSQL/PostGIS RPMs")
    subprocess.run(["rpm", "-K", *packages], check=True)
    ctx.records["rpm"] = {p.name: ctx.digest(p) for p in packages}
    for rpm in packages:
        with subprocess.Popen(["rpm2cpio", rpm], stdout=subprocess.PIPE) as src:
            subprocess.run(
                [
                    "cpio",
                    "-idmu",
                    "--quiet",
                    "--no-absolute-filenames",
                    "./usr/bin/*",
                    "./usr/lib64/*",
                    "./usr/share/pgsql/*",
                    "./usr/share/licenses/*",
                ],
                stdin=src.stdout,
                cwd=ctx.root,
                check=True,
            )
            if src.wait():
                raise ValueError("RPM extraction failed")
    ctx.binaries.extend(
        ctx.dest("/usr/bin/" + name)
        for name in ("postgres", "initdb", "pg_ctl", "createdb", "psql", "pg_isready")
    )
    ctx.binaries.extend(ctx.dest("/usr/lib64/pgsql").glob("*.so"))
    ctx.dest("/pg").mkdir()


def external(ctx):
    packages = ctx.repo / "packages/gis"
    for name, folder in [
        ("rnx2rtkp", "gis-ext-rtklib-hInLo474"),
        ("gama-local", "gis-survey-adjustment-ME4ETrIX"),
    ]:
        binary = ctx.copy(ctx.runs / folder / "backend" / name, "/usr/bin/" + name)
        ctx.binaries.append(binary)
        ctx.records[name] = ctx.digest(binary)
    if (
        ctx.records["rnx2rtkp"]
        != json.loads((packages / "ext-rtklib/src/backend-profile.json").read_text())["executableSha256"]
    ):
        raise ValueError("Unexpected RTKLIB build")
    ctx.copy(ctx.runs / "gis-3d-analysis-1gvt83Fl/runtime/approved", "/approved")
    for path, expected in json.loads((packages / "3d-analysis/src/backend-profile.json").read_text())[
        "libraries"
    ].items():
        if not ctx.dest(path).exists():
            ctx.copy(path)
        if ctx.digest(ctx.dest(path)) != expected:
            raise ValueError(path)
    ctx.link("/usr/lib64/libSFCGAL.so.2", "../../approved/libSFCGAL.so.2.0.0")
    ctx.link("/usr/lib64/libgmpxx.so.4", "../../approved/libgmpxx.so.4")
    wb = ctx.runs / "gis-ext-whitebox-vrwTGlC8"
    profile = json.loads((wb / "runtime.json").read_text())
    (archive,) = (wb / "raw").glob("*.conda")
    if ctx.digest(archive) != profile["packageSha256"]:
        raise ValueError(archive)
    with zipfile.ZipFile(archive) as zip_file:
        (member,) = (p for p in zip_file.namelist() if p.startswith("pkg-"))
        with zip_file.open(member) as src, tarfile.open(fileobj=src, mode="r:zst") as tar:
            out = ctx.dest("/wbt/bin/whitebox_tools")
            out.parent.mkdir(parents=True)
            out.write_bytes(tar.extractfile(profile["binaryPath"]).read())
            if ctx.digest(out) != profile["binarySha256"]:
                raise ValueError(out)
            out.chmod(0o755)
            ctx.binaries.append(out)
    ctx.copy(packages / "ext-whitebox/src/settings.json", "/wbt/bin/settings.json")
    ctx.copy(wb / "runtime-metadata", "/usr/share/licenses/whitebox")
    ctx.link("/usr/bin/whitebox_tools", "/wbt/bin/whitebox_tools")
    otb = ctx.runs / "gis-ext-otb-kzCDtpPg/raw/OTB-10.0.0-Linux_RedHat.tar.gz"
    if ctx.digest(otb) != "81e7d4d7b761a83462c1174cfd4db7b1f1ad2d5a246f7ac898c31b1e2ca05d19":
        raise ValueError(otb)
    dist = ctx.temp / "otb"
    subprocess.run(
        ["tar", "-xzf", otb, "--no-same-owner", "--one-top-level=" + dist.name], cwd=ctx.temp, check=True
    )
    for path, expected in json.loads((packages / "ext-otb/src/backend-files.json").read_text()).items():
        src = dist / path
        if not src.resolve().is_relative_to(dist) or ctx.digest(src) != expected:
            raise ValueError(path)
        ctx.copy(src, "/otb/" + path)
    ctx.copy(dist / "share/licenses", "/usr/share/licenses/otb")
    ctx.dependencies(
        [
            ctx.dest("/otb/bin/otbApplicationLauncherCommandLine"),
            ctx.dest("/otb/lib/otb/applications/otbapp_EdgeExtraction.so"),
        ],
        str(ctx.dest("/otb/lib")),
    )


def stage(ctx):
    for path in ("etc/fonts", "var/tmp", "run", "tmp", "dev", "proc", "var/cache", "usr/sbin"):
        ctx.dest(path).mkdir(exist_ok=True, parents=True)
    for path in ("lib", "lib64", "bin", "sbin"):
        ctx.link(path, "usr/" + path)
    ctx.link("/usr/bin/python3", "python3.14")
    ctx.link("/usr/sbin/ldconfig", "../bin/ldconfig")
    ctx.link("/etc/os-release", "../usr/lib/os-release")
    ctx.dest("/etc/passwd").write_text(
        "root:x:0:0:root:/root:/bin/false\nfixture_admin:x:26:26::/tmp:/bin/false\ngis_points_reader:x:1000:1000::/tmp:/bin/false\n"
    )
    ctx.dest("/etc/group").write_text("root:x:0:\nfixture_admin:x:26:\ngis_points_reader:x:1000:\n")
    ctx.dest("/etc/fonts/fonts.conf").write_text(
        "<fontconfig><dir>/usr/share/fonts</dir><cachedir>/tmp/fonts</cachedir></fontconfig>"
    )
    ctx.dest("/etc/ld.so.conf").write_text("/usr/lib64/grass84/lib\n")
    for name in (
        "ldconfig sh env ls cat id whoami locale which basename dirname uname cut sed awk grep "
        "mkdir chmod rm pwd touch date head tr sort wc mktemp sleep true false "
        "qgis_process pdal sqlite3 proj projinfo assimp perl"
    ).split():
        ctx.binaries.append(ctx.copy("/usr/bin/" + name))
    for path in (
        "/usr/lib/os-release",
        "/usr/lib/locale/C.utf8",
        "/usr/lib64/libmvec.so.1",
        "/usr/lib64/libseccomp.so.2",
        "/usr/bin/grass",
        "/usr/bin/exiftool",
        "/usr/lib64/grass84",
        "/usr/share/qgis/resources",
        "/usr/share/qgis/python",
        "/usr/lib64/qgis/plugins",
        "/usr/lib64/qt5/plugins/platforms/libqoffscreen.so",
        "/usr/lib64/qt5/plugins/sqldrivers/libqsqlite.so",
        "/usr/share/fonts/dejavu-sans-fonts",
        "/usr/share/perl5",
        "/usr/lib64/perl5",
        "/usr/lib64/libpq.so.5",
        "/usr/lib64/libpdalcpp.so.19",
        "/usr/lib64/ld-linux-x86-64.so.2",
    ):
        ctx.copy(path)
    ctx.records["assimp"] = subprocess.check_output(["rpm", "-q", "assimp"], text=True).strip()
    ctx.dest("/etc/gis-assimp.rpm").write_text(ctx.records["assimp"] + "\n")
    for name in ("PyQt5", "qgis", "PIL", "yaml", "osgeo_utils"):
        ctx.copy(Path(ctx.site) / name)
    for name in (
        "packaging",
        "click",
        "certifi",
        "attrs",
        "attr",
        "typing_extensions.py",
        "six.py",
        "psycopg",
        "psycopg-3.2.13.dist-info",
    ):
        ctx.copy(Path("/usr/lib/python3.14/site-packages") / name, ctx.site + "/" + name)
    for path in (
        "python3.14/site-packages/PyQt5",
        "python3.14/site-packages/qgis",
        "python3.14/site-packages/PIL",
        "grass84/lib",
        "qgis/plugins",
        "perl5",
        "qt5/plugins",
    ):
        ctx.binaries.extend(ctx.dest("/usr/lib64/" + path).rglob("*.so"))
    ctx.binaries.extend(ctx.dest("/usr/lib64/grass84/bin").glob("*"))
    flow = (
        ctx.runs.parent.parent
        / "master_gis_experiments/m3/flow-venv/lib/python3.14/site-packages/regression-wheels.pth"
    )
    for line in flow.read_text().splitlines():
        wheel = Path(line).resolve(strict=True)
        if not wheel.is_relative_to(Path.home() / ".cache/uv/archive-v0"):
            raise ValueError(wheel)
        for package in wheel.iterdir():
            if not package.name.startswith("."):
                ctx.copy(package, ctx.site + "/" + package.name)
    external(ctx)
    database(ctx)
    venv(ctx, "time-cube", ctx.runs / "gis-time-cube-sum-Eyi4hUe9/wheels")
    venv(ctx, "stat-regression", ctx.runs / "gis-stat-regression-Z2NoUw83/wheels")
    wheels = Path(os.environ.get("GIS_STAT_WHEELS", ctx.runs / "gis-stat-pattern-7s6YDljP/wheels"))
    if not wheels.is_dir() and os.environ.get("GIS_ALLOW_PARTIAL") == "1":
        ctx.records["missing"] = ["stat-pattern"]
        print("INCOMPLETE: missing stat-pattern wheelhouse", flush=True)
    else:
        venv(ctx, "stat-pattern", wheels)
