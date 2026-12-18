#!/usr/bin/env python3
"""Verify GIS archives against independently installed stock and fork hosts."""

import argparse
import json
import os
import subprocess
from pathlib import Path

from business import PREFIX, ROOT, inspect_package
from probe import document
from reinstall import install


# The atomic test covers individually loadable service packages. Packages with
# their own platform or data approvals need their corresponding native fixtures.
ATOMIC_CANDIDATES = {
    PREFIX + "gis-bundle-manifest": {},
    PREFIX + "gis-plugin-catalog": {},
    PREFIX + "gis-agent-tool-discovery": {"labels": []},
}


def deploy(parent, target):
    subprocess.run(["pnpm", "--filter", "@deepseek-ai/dsh", "deploy", "--legacy", "--prod", "--offline",
                    "--ignore-scripts", "--config.allow-unused-patches=true", "--config.node-linker=hoisted",
                    "--config.auto-install-peers=false", "--config.link-workspace-packages=true",
                    "--config.hoist-workspace-packages=false", str(target)], cwd=parent, check=True)


    subprocess.run(["node", "--import", "tsx/esm", ROOT / "scripts/gis-pack/runtime-closure.mjs",
                    parent, target], cwd=parent, check=True)


def stock(output, host):
    stage = output / "matrix-1"
    stage.mkdir()
    inventory = json.loads((output / "package-inventory.json").read_bytes())
    verified = []
    excluded = {}
    for name, row in inventory.items():
        if name == PREFIX + "gis-ext-earth-engine":
            excluded[name] = "GIS_FORK_PERSISTENCE_EVENTS"
            continue
        if name not in ATOMIC_CANDIDATES:
            excluded[name] = "ATOMIC_STOCK_MOUNT_NOT_VERIFIED"
            continue
        _, files = inspect_package(Path(row["path"]).read_bytes())
        package = host / "node_modules" / name
        for key, data in files.items():
            path = package / key.removeprefix("package/")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        result = subprocess.run(["node", ROOT / "scripts/gis-pack/stock-smoke.mjs", host, name,
                                 json.dumps(ATOMIC_CANDIDATES[name]), stage / name.split("/")[-1]],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        (stage / (name.split("/")[-1] + ".log")).write_text(result.stdout)
        if result.returncode == 0:
            verified.append(name)
        else:
            excluded[name] = "STOCK_MOUNT_FAILED"
    (output / "matrix-1.json").write_bytes(document({
        "stockRevision": os.getenv("GIS_STOCK_REVISION"), "verifiedAtomicWhitelist": sorted(verified), "excluded": excluded,
        "inspectedTarballs": len(inventory),
    }))


def fork(output, host_template, browser_module=None):
    stage = output / "matrix-2"
    stage.mkdir()
    results = {}
    for archive in sorted((output / "packs").glob("*.dspack")):
        lane = stage / archive.stem
        lane.mkdir()
        host = lane / "host"
        subprocess.run(["cp", "-a", "--reflink=auto", str(host_template), str(host)], check=True)
        home = lane / "home"
        workspace = lane / "workspace"
        workspace.mkdir()
        profiles = install(archive, host, home)
        result = {}
        for profile in profiles:
            name = profile["id"]
            env = dict(os.environ, DSH_HOME=str(home), GIS_WORKSPACE_ROOT=str(workspace),
                       DSH_TELEMETRY_DISABLED="1", COREPACK_ENABLE_NETWORK="0")
            report = lane / (name + ".json")
            command = ["node", ROOT / "scripts/gis-pack/smoke.mjs", host, name, workspace, report]
            if browser_module:
                command.append(str(browser_module))
            with (lane / (name + ".log")).open("w") as log:
                subprocess.run(["node", host / "lib/bin.js", "--profile", name, "--dump-config"],
                               cwd=workspace, env=env, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=30)
                run = subprocess.run(command, cwd=workspace, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=100)
            result[name] = {"exit": run.returncode, "report": str(report)}
        results[archive.stem] = result
    report = {"packs": results, "coexistence": "RECORDED_PER_PROFILE"}
    (output / "matrix-2.json").write_bytes(document(report))
    if not results or any(row["exit"] for profiles in results.values() for row in profiles.values()):
        raise ValueError("At least one imported Profile failed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("deploy", "stock", "fork"))
    parser.add_argument("output", type=Path)
    parser.add_argument("host", type=Path)
    parser.add_argument("--browser-module", type=Path)
    args = parser.parse_args()
    if args.action == "deploy":
        deploy(args.host.resolve(), args.output.resolve())
    elif args.action == "stock":
        stock(args.output.resolve(), args.host.resolve())
    else:
        fork(args.output.resolve(), args.host.resolve(), args.browser_module)
