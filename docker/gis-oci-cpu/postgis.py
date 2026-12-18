"""Check peer identity, SQL ACLs and anonymous volume disposal on the local Docker engine."""

import hashlib
import json
import struct
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid

image = "gis-oci-cpu:v7"
prefix = "gis-peer-" + uuid.uuid4().hex
flags = [
    "--pull=never",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=128",
    "--memory=1g",
    "--memory-swap=1g",
    "--cpus=1",
    "--label=" + prefix,
]
evidence = dict(image=image, flags=flags, transcript=[])
out = Path(sys.argv[1])


def docker(*args, check=True):
    p = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=40)
    if check and p.returncode:
        raise RuntimeError(args[0], p.stderr)
    return p.stdout.strip()


def inspect(cid):
    (item,) = json.loads(docker("container", "inspect", cid))
    host = item["HostConfig"]
    assert host["NetworkMode"] == "none" and host["ReadonlyRootfs"]
    assert host["Memory"] == host["MemorySwap"] == 2**30 and host["PidsLimit"] == 128
    assert host["CapDrop"] == ["ALL"] and "no-new-privileges" in host["SecurityOpt"]
    return item


def sql(statement, *, reader=False, denied=None, user=None, database="postgres"):
    cid = client if reader else admin
    args = [
        "psql",
        "-XAtw",
        "-v",
        "ON_ERROR_STOP=1",
        "-v",
        "VERBOSITY=verbose",
        "-h",
        "/pg",
        "-U",
        user or ("gis_points_reader" if reader else "fixture_admin"),
        "-d",
        database,
        "-c",
        statement,
    ]
    p = subprocess.run(["docker", "exec", cid, *args], capture_output=True, text=True, timeout=20)
    line = dict(
        uid=1000 if reader else 26,
        sql=statement,
        database=database,
        user=args[9],
        exit=p.returncode,
        stdout=p.stdout.strip(),
        stderr=p.stderr.strip(),
    )
    evidence["transcript"].append(line)
    print(line, flush=True)
    if denied:
        assert p.returncode and denied in p.stderr, line
    else:
        assert p.returncode == 0, line
    return line["stdout"]


admin = client = volume = None
before = set(docker("volume", "ls", "-q").splitlines())
try:
    admin = docker(
        "create",
        *flags,
        "--user=26:26",
        "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=384m",
        "--volume=/pg",
        image,
        "sh",
        "-ec",
        """initdb -D /tmp/data -U fixture_admin --auth-local=peer --auth-host=reject --no-locale -E UTF8
exec postgres -D /tmp/data -k /pg -c listen_addresses= -c logging_collector=off -c shared_buffers=24MB -c max_connections=8""",
    )
    docker("start", admin)
    item = inspect(admin)
    (mount,) = [m for m in item["Mounts"] if m["Destination"] == "/pg"]
    volume = mount["Name"]
    (info,) = json.loads(docker("volume", "inspect", volume))
    assert re.fullmatch("[0-9a-f]{64}", volume) and volume not in before
    assert info["Driver"] == "local" and not info.get("Options") and mount["Type"] == "volume" and mount["RW"]
    evidence.update(admin=admin, adminUser=item["Config"]["User"], socket=mount, volumeDriver=info["Driver"])
    for _ in range(60):
        if (
            subprocess.run(
                [
                    "docker",
                    "exec",
                    admin,
                    "pg_isready",
                    "-q",
                    "-h",
                    "/pg",
                    "-U",
                    "fixture_admin",
                    "-d",
                    "postgres",
                ],
                timeout=6,
            ).returncode
            == 0
        ):
            break
        if not inspect(admin)["State"]["Running"]:
            raise RuntimeError("PostgreSQL exited")
        time.sleep(0.25)
    else:
        raise TimeoutError("PostgreSQL startup")
    sql("""CREATE EXTENSION postgis;
CREATE ROLE gis_points_reader LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
REVOKE ALL ON DATABASE postgres FROM PUBLIC;
GRANT CONNECT ON DATABASE postgres TO gis_points_reader;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE TABLE public.parcels(id int PRIMARY KEY, geom geometry(Polygon,3857) NOT NULL);
INSERT INTO public.parcels VALUES (1,ST_MakeEnvelope(0,0,3,4,3857));
GRANT SELECT ON public.parcels TO gis_points_reader;
ALTER ROLE gis_points_reader SET default_transaction_read_only=on;""")
    evidence["versions"] = sql("SELECT version(),postgis_full_version()")
    assert (
        sql("SELECT current_user, current_setting('listen_addresses'),inet_server_addr() IS NULL")
        == "fixture_admin||t"
    )
    client = docker(
        "create",
        *flags,
        "--user=1000:1000",
        f"--mount=type=volume,src={volume},dst=/pg,readonly,volume-nocopy",
        image,
        "sleep",
        "240",
    )
    docker("start", client)
    item = inspect(client)
    (peer,) = item["Mounts"]
    assert peer["Destination"] == "/pg" and peer["Name"] == volume and peer["RW"] is False
    evidence.update(client=client, clientUser=item["Config"]["User"], clientMounts=item["Mounts"])
    for cid, uid in [(admin, "26"), (client, "1000")]:
        assert docker("exec", cid, "id", "-u") == uid
    assert (
        sql(
            "SELECT current_user,current_setting('transaction_read_only'),inet_server_addr() IS NULL,ST_Area(geom) FROM parcels",
            reader=True,
        )
        == "gis_points_reader|on|t|12"
    )
    sql("SELECT 1", reader=True, user="fixture_admin", denied="Peer authentication failed")
    # Explicit READ WRITE makes the role ACL, not the session default, responsible for rejection.
    for statement in (
        "INSERT INTO parcels SELECT 2,geom FROM parcels",
        "CREATE TABLE public.bad(i int)",
        "DROP TABLE parcels",
    ):
        sql("BEGIN READ WRITE; " + statement + "; ROLLBACK", reader=True, denied="42501")
    assert sql("SELECT count(*),sum(ST_Area(geom)) FROM parcels", reader=True) == "1|12"
    sql("CREATE DATABASE gis_harness")
    sql(Path(__file__).with_name("points.sql").read_text(), database="gis_harness")
    oid = sql("SELECT 'gis_approved.points_v1'::regclass::oid", database="gis_harness")
    digest = hashlib.sha256(
        b"".join(struct.pack("<qdd", i, x, 4500000) for i, x in [(1, 500000), (2, 500100)])
    ).hexdigest()
    worker = subprocess.run(
        ["node", "--import", "tsx/esm", Path(__file__).with_name("workers.mjs"), admin, oid, digest],
        text=True,
        capture_output=True,
        timeout=100,
    )
    evidence["runner"] = dict(exit=worker.returncode, stdout=worker.stdout, stderr=worker.stderr)
    assert worker.returncode == 0, evidence["runner"]
    evidence["passed"] = True
finally:
    if admin:
        logs = subprocess.run(["docker", "logs", admin], capture_output=True, text=True, timeout=10)
        evidence["serverLog"] = logs.stdout + logs.stderr
        print(evidence["serverLog"][-1400:])
    for cid in docker("ps", "-aq", "--filter", "label=" + prefix).splitlines():
        docker("rm", "-fv", cid, check=False)
    remaining = set(docker("volume", "ls", "-q").splitlines())
    if volume and volume not in before and volume in remaining:
        docker("volume", "rm", volume, check=False)
    evidence["residualContainers"] = docker("ps", "-aq", "--filter", "label=" + prefix).splitlines()
    evidence["residualVolumes"] = sorted(set(docker("volume", "ls", "-q").splitlines()) - before)
    out.write_text(json.dumps(evidence, indent=2) + "\n")
    assert not evidence["residualContainers"] and not evidence["residualVolumes"]
