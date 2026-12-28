"""Bounded GDAL/OGR provider operations through explicit Python bindings."""
from __future__ import annotations

import argparse
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import re
import shutil
import tempfile
import time

from osgeo import gdal, ogr, osr

_recipe_spec = spec_from_file_location('recipe_worker', Path(__file__).with_name('recipe_worker.py'))
recipes = module_from_spec(_recipe_spec)
_recipe_spec.loader.exec_module(recipes)

gdal.UseExceptions()
ogr.UseExceptions()
TOOL = "gis_ext_gdal_ogr.run"
ALGORITHMS = {"gdal.info.raster", "gdal.translate.raster", "gdal.warp.raster", "ogr.translate.vector"}
EPSG = re.compile(r"^EPSG:[1-9][0-9]{0,7}$")
NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,62}$")
RESAMPLING = {"near": gdal.GRA_NearestNeighbour, "bilinear": gdal.GRA_Bilinear, "cubic": gdal.GRA_Cubic}
RASTER_INPUT = "data/input.tif"
VECTOR_INPUT = "data/input.gpkg"
RASTER_OUTPUT = "out/result.tif"
VECTOR_OUTPUT = "out/result.gpkg"
CUTLINE_INPUT = "data/mask.gpkg"


class Refusal(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def require(condition: bool, code: str, message: str):
    if not condition:
        raise Refusal(code, message)


def canonical(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(path: Path) -> str:
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            result.update(chunk)
    return result.hexdigest()


def relative_parts(value: object, field: str, example: str) -> list[str]:
    guidance = f"Path: use a portable workspace-relative {field} such as `{example}`."
    require(isinstance(value, str) and value and len(value) <= 1024 and "\\" not in value and "\x00" not in value and ":" not in value and not value.startswith("/"), "PATH_DENIED", guidance)
    parts = value.split("/")
    require(all(part and part not in {".", ".."} and not part.startswith(".gis-ext-gdal-ogr-") for part in parts), "PATH_DENIED", guidance)
    return parts


def safe_path(root: Path, value: object, field: str, example: str) -> Path:
    parts = relative_parts(value, field, example)
    current = root
    for part in parts[:-1]:
        current /= part
        require(current.is_dir() and not current.is_symlink(), "PATH_DENIED",
                f"Path: use an existing workspace directory for {field}, such as in `{example}`.")
    path = current / parts[-1]
    if field != "output":
        require(path.is_file() and not path.is_symlink(), "NOT_FOUND",
                f"Path: use an existing regular file for {field}, such as `{example}`.")
        return path
    require(not path.exists() and not path.is_symlink(), "OUTPUT_EXISTS",
            f"Path: choose an unused output such as `{example}`.")
    require(current.is_dir() and not current.is_symlink(), "PATH_DENIED",
            f"Path: use an existing workspace directory for output, such as in `{example}`.")
    return path


def file_record(root: Path, path: Path, detected: str) -> dict:
    relative = path.relative_to(root).as_posix()
    size = path.stat().st_size
    return {"path": relative, "sha256": digest(path), "sizeBytes": size, "detectedFormat": detected}


def provider() -> dict:
    version = gdal.VersionInfo("RELEASE_NAME") or gdal.VersionInfo("--version") or "unknown"
    if version.startswith("GDAL "):
        version = version.split()[1]
    return {"name": "GDAL Python bindings", "version": version, "mode": "python-bindings"}


def source_stat(path: Path, max_bytes: int):
    size = path.stat().st_size
    require(size > 0 and size <= max_bytes, "BUDGET_EXCEEDED", "Input exceeds maxFileBytes")
    return path.stat().st_mtime_ns, path.stat().st_size, digest(path)


def check_unchanged(path: Path, before):
    now = path.stat()
    require((now.st_mtime_ns, now.st_size, digest(path)) == before, "INPUT_CHANGED", "Input changed during GDAL/OGR execution")


def checked_open(open_dataset, code: str, message: str):
    try:
        dataset = open_dataset()
    except RuntimeError:
        raise Refusal(code, message) from None
    require(dataset is not None, code, message)
    return dataset


def public_crs(value: str) -> str:
    # WKT names can contain spaces. Stop at the next quote to preserve other identifiers.
    return re.sub(r'(?:[A-Za-z]:[/\\]|\\|(?<![A-Za-z0-9_.-])/(?!\s)|/(?:tmp|home|var/tmp|output)/)[^"]*', '[redacted]', value)


def raster_info(path: Path, max_cells: int) -> dict:
    ds = checked_open(lambda: gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY),
                      "FORMAT_UNSUPPORTED", f"Format: use a readable raster such as GeoTIFF in `{RASTER_INPUT}`.")
    width, height, bands = ds.RasterXSize, ds.RasterYSize, ds.RasterCount
    require(width > 0 and height > 0 and bands > 0 and width * height <= max_cells, "BUDGET_EXCEEDED", "Raster exceeds maxCells")
    projection = ds.GetProjection() or ""
    crs = ""
    if projection:
        ref = osr.SpatialReference(wkt=projection)
        auth = ref.GetAuthorityCode(None)
        crs = f"{ref.GetAuthorityName(None)}:{auth}" if auth and ref.GetAuthorityName(None) else projection
    return {"width": width, "height": height, "bandCount": bands, "driver": ds.GetDriver().ShortName, "crs": public_crs(crs)}


def validate_request(request: object):
    require(isinstance(request, dict), "INVALID_ARGUMENT", "Parameters: supply the tool arguments as an object.")
    allowed = {"algorithm_id", "input", "layer", "output", "target_crs", "resampling", "format", "bands"}
    require(set(request).issubset(allowed), "INVALID_ARGUMENT", "Parameters: remove undeclared tool fields.")
    require(isinstance(request.get("algorithm_id"), str) and request["algorithm_id"] in ALGORITHMS,
            "INVALID_ARGUMENT", "Parameters: select a supported algorithm_id.")
    algorithm = request["algorithm_id"]
    is_vector = algorithm == "ogr.translate.vector"
    output_example = VECTOR_OUTPUT if is_vector else RASTER_OUTPUT
    relative_parts(request.get("input"), "input", VECTOR_INPUT if is_vector else RASTER_INPUT)
    if algorithm == "gdal.info.raster":
        require("format" not in request, "INVALID_ARGUMENT", "Format: omit format for gdal.info.raster.")
        require("output" not in request, "INVALID_ARGUMENT", "Path: omit output for gdal.info.raster.")
        require("layer" not in request, "INVALID_ARGUMENT", "Layer: omit layer for raster input.")
        require(set(request) == {"algorithm_id", "input"}, "INVALID_ARGUMENT",
                "Parameters: gdal.info.raster accepts only algorithm_id and input.")
    else:
        require(isinstance(request.get("output"), str), "INVALID_ARGUMENT",
                f"Path: supply a new workspace-relative output such as `{output_example}`.")
        relative_parts(request["output"], "output", output_example)
        require(request["output"] != request["input"], "PATH_DENIED",
                f"Path: choose an output distinct from input, such as `{output_example}`.")
        expected_format = "GPKG" if is_vector else "GTiff"
        require(request.get("format") == expected_format, "PARAMETER_UNSUPPORTED",
                f"Format: set format to {expected_format}, for example with output `{output_example}`.")
        require(is_vector or "layer" not in request, "PARAMETER_UNSUPPORTED", "Layer: omit layer for raster input.")
    if algorithm == "gdal.translate.raster":
        require(set(request) <= {"algorithm_id", "input", "output", "format", "bands"}, "PARAMETER_UNSUPPORTED",
                "Parameters: omit warp options for raster translation.")
    elif algorithm == "gdal.warp.raster":
        require(set(request) <= {"algorithm_id", "input", "output", "format", "target_crs", "resampling"},
                "PARAMETER_UNSUPPORTED", "Parameters: omit bands for raster warp.")
        require(isinstance(request.get("target_crs"), str) and EPSG.fullmatch(request["target_crs"]), "CRS_REQUIRED",
                "Parameter target_crs: supply an EPSG identifier such as EPSG:3857.")
        require(isinstance(request.get("resampling"), str) and request["resampling"] in RESAMPLING,
                "PARAMETER_UNSUPPORTED", "Parameter resampling: use near, bilinear or cubic.")
    elif algorithm == "ogr.translate.vector":
        require(set(request) <= {"algorithm_id", "input", "output", "layer", "format"}, "PARAMETER_UNSUPPORTED",
                "Parameters: omit raster options for vector translation.")
        require(isinstance(request.get("layer"), str) and NAME.fullmatch(request["layer"]), "LAYER_REQUIRED",
                "Layer: set layer to an exact input layer name such as roads.")
    if "bands" in request:
        bands = request["bands"]
        require(isinstance(bands, list) and 1 <= len(bands) <= 32 and all(type(x) is int and x > 0 for x in bands) and len(set(bands)) == len(bands), "PARAMETER_UNSUPPORTED", "Parameter bands: supply up to 32 distinct positive band numbers.")


def create_output(temp: Path, request: dict) -> Path:
    return temp / Path(request["output"]).name


def run_request(job: dict) -> dict:
    request = job["request"]
    validate_request(request)
    root = Path(job["root"]).resolve()
    require(root.is_dir() and not root.is_symlink(), "WORKSPACE_REQUIRED", "Path: open a Session with an available workspace.")
    limits = job["limits"]
    actual_provider = provider()
    require(actual_provider["version"] == limits["gdalVersion"], "VERSION_UNSUPPORTED", "Detected GDAL version does not match the deployment declaration")
    algorithm = request["algorithm_id"]
    is_raster = algorithm.startswith("gdal.")
    input_path = safe_path(root, request["input"], "input", RASTER_INPUT if is_raster else VECTOR_INPUT)
    input_before = source_stat(input_path, limits["maxFileBytes"])
    detected = "raster" if is_raster else "vector"
    input_record = file_record(root, input_path, detected)
    started = time.monotonic()
    info = None
    outputs = []
    temp_root = Path(tempfile.mkdtemp(prefix=".gis-ext-gdal-ogr-", dir=str(root)))
    try:
        if algorithm == "gdal.info.raster":
            info = raster_info(input_path, limits["maxCells"])
        elif algorithm in {"gdal.translate.raster", "gdal.warp.raster"}:
            info = raster_info(input_path, limits["maxCells"])
            require(info["driver"] in {"GTiff", "ENVI", "MEM", "COG", "VRT"}, "FORMAT_UNSUPPORTED",
                    f"Format: supply a supported raster, such as GeoTIFF in `{RASTER_INPUT}`.")
            if algorithm == "gdal.warp.raster":
                require(info["crs"], "CRS_REQUIRED", "Source CRS: use a raster with a declared coordinate reference system.")
            temp_output = create_output(temp_root, request)
            kwargs = {"format": "GTiff", "creationOptions": ["COMPRESS=DEFLATE", "TILED=YES"]}
            if algorithm == "gdal.translate.raster":
                bands = request.get("bands")
                if bands:
                    require(max(bands) <= info["bandCount"], "PARAMETER_UNSUPPORTED",
                            "Parameter bands: select band numbers present in input, starting at 1.")
                    kwargs["bandList"] = bands
                result = gdal.Translate(str(temp_output), str(input_path), **kwargs)
            else:
                kwargs.update({"dstSRS": request["target_crs"], "resampleAlg": RESAMPLING[request["resampling"]]})
                result = gdal.Warp(str(temp_output), str(input_path), **kwargs)
            require(result is not None, "OUTPUT_QC_FAILED", "GDAL did not create a raster")
            result = None
            produced = checked_open(lambda: gdal.OpenEx(str(temp_output), gdal.OF_RASTER | gdal.OF_READONLY),
                                    "OUTPUT_QC_FAILED", "Output raster could not be reopened")
            require(produced.RasterXSize > 0 and produced.RasterYSize > 0, "OUTPUT_QC_FAILED", "Output raster is empty")
            require(produced.GetDriver().ShortName == "GTiff", "OUTPUT_QC_FAILED", "Output driver is not GTiff")
            require(produced.RasterXSize * produced.RasterYSize <= limits["maxCells"], "BUDGET_EXCEEDED", "Output exceeds maxCells")
            output_info = raster_info(temp_output, limits["maxCells"])
            info["outputCrs"] = output_info["crs"]
            if algorithm == "gdal.warp.raster":
                require(output_info["crs"] == request["target_crs"], "OUTPUT_QC_FAILED", "Warp output CRS does not match the requested target")
            produced = None
            destination = safe_path(root, request["output"], "output", RASTER_OUTPUT)
            destination.parent.mkdir(parents=False, exist_ok=True) if not destination.parent.exists() else None
            shutil.move(str(temp_output), str(destination))
            outputs = [file_record(root, destination, "GTiff")]
        else:
            ds = checked_open(lambda: ogr.Open(str(input_path), 0), "FORMAT_UNSUPPORTED",
                              f"Format: use a readable vector dataset such as GeoPackage in `{VECTOR_INPUT}`.")
            layer = ds.GetLayerByName(request["layer"])
            require(layer is not None, "LAYER_REQUIRED", "Layer: set layer to a name present in the input dataset.")
            count = layer.GetFeatureCount()
            require(count >= 0 and count <= limits["maxFeatures"], "BUDGET_EXCEEDED", "Vector layer exceeds maxFeatures")
            info = {"layer": request["layer"], "featureCount": count, "driver": ds.GetDriver().ShortName, "crs": public_crs(layer.GetSpatialRef().ExportToWkt()) if layer.GetSpatialRef() else ""}
            temp_output = create_output(temp_root, request)
            result = gdal.VectorTranslate(str(temp_output), ds, format="GPKG", layers=[request["layer"]], accessMode="overwrite")
            require(result is not None, "OUTPUT_QC_FAILED", "GDAL did not create a GeoPackage")
            result = None
            ds = None
            check = checked_open(lambda: ogr.Open(str(temp_output), 0), "OUTPUT_QC_FAILED",
                                 "Output GeoPackage could not be reopened")
            require(check.GetLayerByName(request["layer"]) is not None, "OUTPUT_QC_FAILED", "Output GeoPackage is missing the selected layer")
            out_layer = check.GetLayerByName(request["layer"])
            require(out_layer.GetFeatureCount() == count, "OUTPUT_QC_FAILED", "Output feature count changed")
            check = None
            destination = safe_path(root, request["output"], "output", VECTOR_OUTPUT)
            shutil.move(str(temp_output), str(destination))
            outputs = [file_record(root, destination, "GPKG")]
        if info and info.get("driver"):
            input_record["detectedFormat"] = info["driver"]
        check_unchanged(input_path, input_before)
        if outputs:
            require(outputs[0]["sizeBytes"] <= limits["maxOutputBytes"], "BUDGET_EXCEEDED", "Output exceeds maxOutputBytes")
        checks = ["provider backend version detected", "input identity verified before publication"]
        if outputs:
            checks.append("output reopened and format checked")
        return {"success": True, "tool": TOOL, "algorithm_id": algorithm, "provider": actual_provider, "parametersHash": hashlib.sha256(canonical(request).encode()).hexdigest(), "input": input_record, "outputs": outputs, "info": info or {}, "qc": {"status": "PASS", "checks": checks, "warnings": ["Scientific validation remains UNVERIFIED"]}, "durationMs": max(0, int((time.monotonic() - started) * 1000)), "provenance": {"sessionId": job["context"]["sessionId"], "callId": job["context"]["callId"], "algorithmSchemaVersion": "1", "engineeringValidation": "SCOPED_EVIDENCE", "scientificValidation": "UNVERIFIED"}}
    finally:
        shutil.rmtree(temp_root, ignore_errors=True)


def recipe_path(root, value, field, data_format, example):
    require(isinstance(value, str) and len(value) <= 512
            and all(re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}', part) and not part.endswith('.')
                    and not re.match(r'(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)', part, re.IGNORECASE)
                    for part in value.split('/')), 'PATH_DENIED',
            f'Path: use a portable workspace-relative {field} such as `{example}`.')
    suffix = r'\.gpkg\Z' if data_format == 'GPKG' else r'\.tiff?\Z'
    require(re.search(suffix, value, re.IGNORECASE), 'PATH_DENIED',
            f'Format: use {data_format} for {field} with a matching extension, such as `{example}`.')
    return safe_path(root, value, field, example)


def open_vector(path, name, limits, field='layer'):
    require(not any(Path(str(path) + suffix).exists() for suffix in ('-wal', '-shm')),
            'PATH_DENIED', 'Path: close other writers to the GeoPackage and checkpoint it before retrying.')
    require(isinstance(name, str) and NAME.fullmatch(name), 'LAYER_REQUIRED',
            f'Layer: set {field} to an exact GeoPackage layer name.')
    example = CUTLINE_INPUT if field == 'cutlineLayer' else VECTOR_INPUT
    ds = checked_open(lambda: gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY,
                                         allowed_drivers=['GPKG'], sibling_files=[]),
                      'FORMAT_UNSUPPORTED', f'Format: use a readable single-file GeoPackage such as `{example}`.')
    layer = ds.GetLayerByName(name)
    require(layer is not None, 'LAYER_REQUIRED', f'Layer: set {field} to a name present in the GeoPackage.')
    count = layer.GetFeatureCount()
    require(0 <= count <= limits['maxFeatures'], 'BUDGET_EXCEEDED', 'Vector feature budget exceeded')
    return ds, layer, count


def bounds(params):
    west, south, east, north = (params[key] for key in ('west', 'south', 'east', 'north'))
    require(west < east and south < north, 'INVALID_PARAMETERS',
            'Parameters: set west below east and south below north in params.')
    return west, south, east, north


def contour(source, target, params):
    with ogr.GetDriverByName('GPKG').CreateDataSource(str(target)) as result:
        layer = result.CreateLayer('contours', source.GetSpatialRef(), ogr.wkbLineString)
        layer.CreateField(ogr.FieldDefn('elevation', ogr.OFTReal))
        band = source.GetRasterBand(1)
        nodata = band.GetNoDataValue()
        code = gdal.ContourGenerate(band, params['interval'], 0.0, [], nodata is not None,
                                    nodata if nodata is not None else 0, layer, -1, 0)
        require(code == 0, 'OUTPUT_QC_FAILED', 'GDAL could not generate contours')


def raster_recipe(operation, params, source, target, overlay, overlay_layer):
    action = operation['action']
    if action == 'contour':
        contour(source, target, params)
        return
    options = {'format': 'GTiff', 'creationOptions': ['COMPRESS=DEFLATE', 'TILED=YES']}
    result = None
    if action == 'translate':
        if 'band' in params:
            require(params['band'] <= source.RasterCount, 'INVALID_PARAMETERS',
                    'Parameter band: select a band present in input, starting at 1.')
            options['bandList'] = [params['band']]
        result = gdal.Translate(str(target), source, **options)
    elif action == 'clip':
        west, south, east, north = bounds(params)
        result = gdal.Translate(str(target), source, projWin=[west, north, east, south], **options)
    elif action == 'dem':
        result = gdal.DEMProcessing(str(target), source, operation['mode'], computeEdges=True, **options, **params)
    elif action == 'warp':
        require(source.GetSpatialRef() is not None, 'CRS_REQUIRED', 'Warp requires a source CRS')
        result = gdal.Warp(str(target), source, dstSRS=params['targetCrs'], resampleAlg=params['resampling'], **options)
    elif action == 'cutline':
        require(source.GetSpatialRef() is not None, 'CRS_REQUIRED', 'Cutline requires a raster CRS')
        result = gdal.Warp(str(target), source, cutlineDSName=str(overlay), cutlineLayer=overlay_layer,
                           cropToCutline=True, **options)
    require(result is not None, 'OUTPUT_QC_FAILED', 'GDAL did not create the recipe output')
    result.Close()


def run_recipe(job, staged=Path('/input')):
    request = job['request']
    selection = job['recipeJob']
    algorithm, operation, params = recipes.select(selection, request['algorithm_id'], {}, staged)
    require(algorithm == request['algorithm_id'] and request.keys() <= {
        'algorithm_id', 'input', 'output', 'layer', 'format', 'cutline', 'cutlineLayer',
        'recipe', 'recipePack', 'assetSnapshotDigest', 'params',
    }, 'INVALID_ARGUMENT', 'Use the selected algorithm ID and declared recipe fields')
    requested = {key: request[key] for key in ('recipe', 'recipePack', 'assetSnapshotDigest') if key in request}
    requested['params'] = request.get('params', {})
    require(requested == selection['selection'], 'ASSET_SNAPSHOT_DRIFT', 'Recipe request and worker selection differ')
    is_vector = operation['source'] == 'vector'
    layer_guidance = 'set layer to an existing GeoPackage layer name such as roads' if is_vector else 'omit layer for raster input'
    require(is_vector == ('layer' in request), 'INVALID_ARGUMENT', f'Layer: {layer_guidance}.')
    output_format = operation['output']
    output_example = VECTOR_OUTPUT if output_format == 'GPKG' else RASTER_OUTPUT
    format_guidance = f'set format to {output_format} or omit it' if output_format else 'omit format for a read-only recipe'
    require('format' not in request or request['format'] == output_format, 'INVALID_ARGUMENT', f'Format: {format_guidance}.')
    output_guidance = f'supply a new workspace-relative output such as `{output_example}`' if output_format else 'omit output for a read-only recipe'
    require(('output' in request) == (output_format is not None), 'INVALID_ARGUMENT', f'Path: {output_guidance}.')
    has_cutline = bool(operation.get('cutline'))
    cutline_guidance = f'supply a workspace-relative cutline such as `{CUTLINE_INPUT}`' if has_cutline else 'omit cutline for this recipe'
    require(has_cutline == ('cutline' in request), 'INVALID_ARGUMENT', f'Path: {cutline_guidance}.')
    cutline_layer_guidance = 'set cutlineLayer to an existing polygon layer name such as mask' if has_cutline else 'omit cutlineLayer for this recipe'
    require(has_cutline == ('cutlineLayer' in request), 'INVALID_ARGUMENT', f'Layer: {cutline_layer_guidance}.')
    root = Path(job['root'])
    limits = job['limits']
    actual_provider = provider()
    require(actual_provider['version'] == limits['gdalVersion'], 'VERSION_UNSUPPORTED', 'GDAL version differs from deployment')
    input_path = recipe_path(root, request['input'], 'input', 'GPKG' if is_vector else 'GTiff',
                             VECTOR_INPUT if is_vector else RASTER_INPUT)
    before = source_stat(input_path, limits['maxFileBytes'])
    destination = recipe_path(root, request['output'], 'output', output_format, output_example) if output_format else None
    started = time.monotonic()
    overlay = overlay_before = None
    if has_cutline:
        overlay = recipe_path(root, request['cutline'], 'cutline', 'GPKG', CUTLINE_INPUT)
        overlay_before = source_stat(overlay, limits['maxFileBytes'])
        mask, layer, count = open_vector(overlay, request['cutlineLayer'], limits, 'cutlineLayer')
        require(count > 0 and layer.GetSpatialRef() is not None
                and ogr.GT_Flatten(layer.GetGeomType()) in (ogr.wkbPolygon, ogr.wkbMultiPolygon),
                'FORMAT_UNSUPPORTED', 'Layer: choose a nonempty polygon cutline layer with a declared CRS.')
        layer = None
        mask.Close()

    if is_vector:
        source, layer, count = open_vector(input_path, request['layer'], limits)
        ref = layer.GetSpatialRef()
        info = {'layer': request['layer'], 'featureCount': count, 'driver': 'GPKG',
                'crs': public_crs(ref.ExportToWkt()) if ref else ''}
    else:
        guidance = f'Format: use a readable single-file GeoTIFF such as `{RASTER_INPUT}`.'
        source = checked_open(lambda: gdal.OpenEx(str(input_path), gdal.OF_RASTER | gdal.OF_READONLY,
                                                  allowed_drivers=['GTiff'], sibling_files=[]),
                              'FORMAT_UNSUPPORTED', guidance)
        require(source.GetFileList() == [str(input_path)], 'FORMAT_UNSUPPORTED', guidance)
        info = raster_info(input_path, limits['maxCells'])
    outputs = []
    with tempfile.TemporaryDirectory(prefix='.gis-ext-gdal-ogr-', dir=root) as scratch:
        if destination:
            target = Path(scratch) / destination.name
            if is_vector:
                options = {'format': 'GPKG', 'layers': [request['layer']]}
                if 'targetCrs' in params:
                    require(bool(info['crs']), 'CRS_REQUIRED', 'Vector reprojection requires a source CRS')
                    options['dstSRS'] = params['targetCrs']
                if 'west' in params:
                    options['clipSrc'] = list(bounds(params))
                product = gdal.VectorTranslate(str(target), source, **options)
                require(product is not None, 'OUTPUT_QC_FAILED', 'GDAL did not create a GeoPackage')
                product.Close()
            else:
                raster_recipe(operation, params, source, target, overlay, request.get('cutlineLayer'))
            if output_format == 'GPKG':
                product, layer, produced_count = open_vector(target, request.get('layer', 'contours'), limits)
                if is_vector and 'west' not in params:
                    require(count == produced_count, 'OUTPUT_QC_FAILED', 'Vector feature count changed')
                if 'targetCrs' in params:
                    ref = layer.GetSpatialRef()
                    require(ref is not None and ref.GetAuthorityName(None) == 'EPSG'
                            and 'EPSG:' + ref.GetAuthorityCode(None) == params['targetCrs'],
                            'OUTPUT_QC_FAILED', 'Vector output CRS did not match')
                    info['outputCrs'] = params['targetCrs']
                layer = None
                product.Close()
            else:
                observed = raster_info(target, limits['maxCells'])
                require(observed['driver'] == 'GTiff', 'OUTPUT_QC_FAILED', 'Expected GeoTIFF output')
                info['outputCrs'] = observed['crs']
                if 'targetCrs' in params:
                    require(observed['crs'] == params['targetCrs'], 'OUTPUT_QC_FAILED', 'Raster output CRS did not match')
            require(list(Path(scratch).iterdir()) == [target], 'OUTPUT_QC_FAILED', 'Recipe output has unexpected sidecars')
            require(0 < target.stat().st_size <= limits['maxOutputBytes'], 'BUDGET_EXCEEDED', 'Recipe output exceeds maxOutputBytes')
        source.Close()
        check_unchanged(input_path, before)
        if overlay:
            check_unchanged(overlay, overlay_before)
        if destination:
            shutil.move(str(target), str(destination))
            outputs.append(file_record(root, destination, output_format))
    checks = ['provider backend version detected', 'input identity verified before publication', 'recipe snapshot verified']
    if outputs:
        checks.append('output reopened and format checked')
    return {
        'success': True, 'tool': TOOL, 'algorithm_id': algorithm, 'provider': actual_provider,
        'recipeAlgorithm': algorithm, 'assetSnapshotDigest': selection['assetSnapshotDigest'], 'recipeSha256': selection['recipeSha256'],
        'parametersHash': hashlib.sha256(canonical([request, selection]).encode()).hexdigest(),
        'input': file_record(root, input_path, info['driver']), 'outputs': outputs, 'info': info,
        'qc': {'status': 'PASS', 'checks': checks, 'warnings': ['Scientific validation remains UNVERIFIED']},
        'durationMs': max(0, int((time.monotonic() - started) * 1000)),
        'provenance': {**job['context'], 'algorithmSchemaVersion': '1', 'engineeringValidation': 'SCOPED_EVIDENCE',
                       'scientificValidation': 'UNVERIFIED'},
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    args = parser.parse_args()
    # GDAL can emit diagnostics containing native paths independently of its exceptions.
    gdal.PushErrorHandler("CPLQuietErrorHandler")
    try:
        with open(args.job, "rb") as stream:
            job = json.loads(stream.read(65537))
        result = run_recipe(job) if 'recipeJob' in job else run_request(job)
    except recipes.RecipeRefusal as error:
        code = str(error)
        message = ('Parameters: use the selected recipe parameter names, types and bounds.' if code == 'INVALID_PARAMETERS'
                   else 'GDAL/OGR recipe verification failed')
        result = {'success': False, 'code': code, 'message': message}
    except Refusal as error:
        result = {"success": False, "code": error.code, "message": str(error)}
    except (MemoryError, OverflowError):
        result = {"success": False, "code": "BUDGET_EXCEEDED", "message": "GDAL/OGR worker resource limit exceeded"}
    except FileNotFoundError:
        result = {"success": False, "code": "NOT_FOUND",
                  "message": f"Path: check that the input, such as `{RASTER_INPUT}`, and the output directory exist."}
    except Exception:
        result = {"success": False, "code": "BACKEND_ERROR", "message": "GDAL/OGR provider operation failed"}
    finally:
        gdal.PopErrorHandler()
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
