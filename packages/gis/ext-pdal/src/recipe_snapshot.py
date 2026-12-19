"""Verify the host's exact recipe selection before using engine-specific operations."""
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from math import isfinite
from pathlib import Path
import re
from shutil import copyfile
from tempfile import TemporaryDirectory


class RecipeError(ValueError):
    """Stable refusal before engine execution."""


def require(condition, code="ASSET_SNAPSHOT_DRIFT"):
    if not condition:
        raise RecipeError(code)


def registered(staged, digest, job):
    pack = job.get("packId")
    recipe_id = job["recipeId"]
    require(isinstance(pack, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", pack))
    module_path = staged / "asset-resolver.py"
    try:
        require(sha256(module_path.read_bytes()).hexdigest() == job.get("resolverSha256"))
        spec = spec_from_file_location("asset_snapshot_resolver", module_path)
        require(spec is not None and spec.loader is not None)
        module = module_from_spec(spec)
        spec.loader.exec_module(module)
        with TemporaryDirectory(prefix="recipe-", dir="/tmp") as scratch:
            root = Path(scratch)
            snapshot = root / "snapshots" / digest
            payload = snapshot / "assets" / pack
            payload.mkdir(parents=True)
            copyfile(staged / "snapshot.json", snapshot / "snapshot.json")
            copyfile(staged / "recipe.json", payload / (recipe_id + ".json"))
            selected = module.AssetSnapshotResolver(root, digest).resolve_recipe(recipe_id)
        require(selected["assetSnapshotDigest"] == digest and selected["source"] == "snapshot"
                and selected["sha256"] == job["recipeSha256"])
    except (OSError, ValueError) as error:
        raise RecipeError("ASSET_SNAPSHOT_DRIFT") from error
    return selected["recipe"], module.validate_recipe_parameters


def bounded(spec, value):
    kind = spec["type"]
    if kind == "boolean":
        return type(value) is bool
    if kind == "string":
        return (isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_]+", value)
                and spec["minLength"] <= len(value) <= spec["maxLength"])
    return (type(value) in (int, float) and isfinite(value)
            and (kind != "integer" or abs(value) <= 2**53 - 1 and int(value) == value)
            and spec["min"] <= value <= spec["max"])


def resolve_recipe(job, staged=Path("/input")):
    """Return an admitted operation, its bounded values and its verified immutable identity."""
    try:
        catalog = (staged / "recipes.json").read_bytes()
    except OSError as error:
        raise RecipeError("ASSET_SNAPSHOT_DRIFT") from error
    builtin = sha256(catalog).hexdigest()
    require(isinstance(job, dict) and job.get("builtinDigest") == builtin)
    digest = job.get("assetSnapshotDigest")
    recipe_id = job.get("recipeId")
    require(isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest)
            and isinstance(recipe_id, str) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", recipe_id))
    supplied = job.get("supplied")
    require(isinstance(supplied, dict), "INVALID_PARAMETERS")
    require(type(job.get("legacy")) is bool)
    if job["legacy"]:
        require(digest == builtin and recipe_id == "las_xyz_stats_v1" and not supplied)
    algorithm = recipe_id
    schema = {}
    if digest == builtin:
        require(job.get("recipeSha256") == builtin and "packId" not in job and "resolverSha256" not in job)
    else:
        recipe, validate = registered(staged, digest, job)
        require(recipe["engine"] == "pdal", "CAPABILITY_NOT_APPROVED")
        algorithm = recipe["algorithm"]
        schema = recipe["parameters"]
        try:
            supplied = validate(recipe, supplied)
        except ValueError as error:
            raise RecipeError("INVALID_PARAMETERS") from error
    require(job.get("algorithm") == algorithm)
    specs = json.loads(catalog).get(algorithm)
    require(isinstance(specs, dict), "CAPABILITY_NOT_APPROVED")
    require(supplied.keys() <= specs.keys() and schema.keys() <= specs.keys(), "INVALID_PARAMETERS")
    checked = {key: supplied.get(key, spec.get("default")) for key, spec in specs.items()}
    require(all(bounded(specs[key], value) for key, value in checked.items()), "INVALID_PARAMETERS")
    if algorithm == "las_range":
        require(checked["min_z"] < checked["max_z"], "INVALID_PARAMETERS")
    if algorithm == "las_crop_reproject":
        require(checked["min_x"] < checked["max_x"] and checked["min_y"] < checked["max_y"], "INVALID_PARAMETERS")
    claimed = job.get("parameters")
    require(isinstance(claimed, dict) and claimed.keys() == checked.keys()
            and all(bounded(specs[key], claimed[key]) and claimed[key] == value for key, value in checked.items()))
    identity = {key: job[key] for key in ("recipeId", "algorithm", "assetSnapshotDigest", "recipeSha256")}
    return algorithm, checked, identity
