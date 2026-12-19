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


def relative_parts(value: object) -> list[str]:
    require(isinstance(value, str) and value and len(value) <= 1024 and "\\" not in value and "\x00" not in value and ":" not in value and not value.startswith("/"), "PATH_DENIED", "Use a bounded workspace-relative POSIX path")
    parts = value.split("/")
    require(all(part and part not in {".", ".."} and not part.startswith(".gis-ext-gdal-ogr-") for part in parts), "PATH_DENIED", "Dot, parent and private staging components are forbidden")
    return parts


def safe_path(root: Path, value: object, exists: bool) -> Path:
    parts = relative_parts(value)
    current = root
    for part in parts[:-1]:
        current /= part
        require(current.exists() and current.is_dir() and not current.is_symlink(), "PATH_DENIED", "Input parent must be an existing nonsymlink directory")
    path = current / parts[-1]
    if exists:
        require(path.exists() and path.is_file() and not path.is_symlink(), "NOT_FOUND", "Input must be an existing regular file")
        return path
    require(not path.exists() and not path.is_symlink(), "OUTPUT_EXISTS", "Destination already exists")
    require(current.exists() and current.is_dir() and not current.is_symlink(), "PATH_DENIED", "Output parent must be an existing nonsymlink directory")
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


def raster_info(path: Path, max_cells: int) -> dict:
    ds = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY)
    require(ds is not None, "FORMAT_UNSUPPORTED", "Input is not a readable raster")
    width, height, bands = ds.RasterXSize, ds.RasterYSize, ds.RasterCount
    require(width > 0 and height > 0 and bands > 0 and width * height <= max_cells, "BUDGET_EXCEEDED", "Raster exceeds maxCells")
    projection = ds.GetProjection() or ""
    crs = ""
    if projection:
        ref = osr.SpatialReference(wkt=projection)
        auth = ref.GetAuthorityCode(None)
        crs = f"{ref.GetAuthorityName(None)}:{auth}" if auth and ref.GetAuthorityName(None) else projection
    return {"width": width, "height": height, "bandCount": bands, "driver": ds.GetDriver().ShortName, "crs": crs}


def validate_request(request: object):
    require(isinstance(request, dict), "INVALID_ARGUMENT", "Request must be an object")
    allowed = {"algorithm_id", "input", "layer", "output", "target_crs", "resampling", "format", "bands"}
    require(set(request).issubset(allowed) and isinstance(request.get("algorithm_id"), str) and request["algorithm_id"] in ALGORITHMS, "INVALID_ARGUMENT", "Unknown GDAL/OGR algorithm")
    algorithm = request["algorithm_id"]
    relative_parts(request.get("input"))
    if algorithm == "gdal.info.raster":
        require(set(request) == {"algorithm_id", "input"}, "INVALID_ARGUMENT", "gdal.info.raster accepts input only")
    else:
        require(isinstance(request.get("output"), str), "INVALID_ARGUMENT", "A new output is required")
        relative_parts(request["output"])
        require(request["output"] != request["input"], "PATH_DENIED", "Input and output must differ")
    if algorithm == "gdal.translate.raster":
        require(set(request) <= {"algorithm_id", "input", "output", "format", "bands"} and request.get("format") == "GTiff", "PARAMETER_UNSUPPORTED", "Only GTiff translation is enabled")
    elif algorithm == "gdal.warp.raster":
        require(set(request) <= {"algorithm_id", "input", "output", "format", "target_crs", "resampling"} and request.get("format") == "GTiff", "PARAMETER_UNSUPPORTED", "Warp requires GTiff output")
        require(isinstance(request.get("target_crs"), str) and EPSG.fullmatch(request["target_crs"]), "CRS_REQUIRED", "Warp requires an explicit EPSG target")
        require(request.get("resampling") in RESAMPLING, "PARAMETER_UNSUPPORTED", "Resampling must be near, bilinear or cubic")
    elif algorithm == "ogr.translate.vector":
        require(set(request) <= {"algorithm_id", "input", "output", "layer", "format"} and request.get("format") == "GPKG", "PARAMETER_UNSUPPORTED", "Only GPKG vector translation is enabled")
        require(isinstance(request.get("layer"), str) and NAME.fullmatch(request["layer"]), "LAYER_REQUIRED", "Vector translation requires an exact layer name")
    if "bands" in request:
        bands = request["bands"]
        require(isinstance(bands, list) and 1 <= len(bands) <= 32 and all(type(x) is int and x > 0 for x in bands) and len(set(bands)) == len(bands), "PARAMETER_UNSUPPORTED", "bands must be unique positive integers")


def create_output(temp: Path, request: dict) -> Path:
    return temp / Path(request["output"]).name


def run_request(job: dict) -> dict:
    request = job["request"]
    validate_request(request)
    root = Path(job["root"]).resolve()
    require(root.is_dir() and not root.is_symlink(), "WORKSPACE_REQUIRED", "Session workspace is not a directory")
    limits = job["limits"]
    actual_provider = provider()
    require(actual_provider["version"] == limits["gdalVersion"], "VERSION_UNSUPPORTED", "Detected GDAL version does not match the deployment declaration")
    input_path = safe_path(root, request["input"], True)
    input_before = source_stat(input_path, limits["maxFileBytes"])
    algorithm = request["algorithm_id"]
    detected = "raster" if algorithm.startswith("gdal.") else "vector"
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
            require(info["driver"] in {"GTiff", "ENVI", "MEM", "COG", "VRT"}, "FORMAT_UNSUPPORTED", "Raster driver is outside the approved input set")
            if algorithm == "gdal.warp.raster":
                require(info["crs"], "CRS_REQUIRED", "Warp requires a declared source CRS")
            temp_output = create_output(temp_root, request)
            kwargs = {"format": "GTiff", "creationOptions": ["COMPRESS=DEFLATE", "TILED=YES"]}
            if algorithm == "gdal.translate.raster":
                bands = request.get("bands")
                if bands:
                    kwargs["bandList"] = bands
                result = gdal.Translate(str(temp_output), str(input_path), **kwargs)
            else:
                kwargs.update({"dstSRS": request["target_crs"], "resampleAlg": RESAMPLING[request["resampling"]]})
                result = gdal.Warp(str(temp_output), str(input_path), **kwargs)
            require(result is not None, "OUTPUT_QC_FAILED", "GDAL did not create a raster")
            result = None
            produced = gdal.OpenEx(str(temp_output), gdal.OF_RASTER | gdal.OF_READONLY)
            require(produced is not None and produced.RasterXSize > 0 and produced.RasterYSize > 0, "OUTPUT_QC_FAILED", "Output raster could not be reopened")
            require(produced.GetDriver().ShortName == "GTiff", "OUTPUT_QC_FAILED", "Output driver is not GTiff")
            require(produced.RasterXSize * produced.RasterYSize <= limits["maxCells"], "BUDGET_EXCEEDED", "Output exceeds maxCells")
            output_info = raster_info(temp_output, limits["maxCells"])
            info["outputCrs"] = output_info["crs"]
            if algorithm == "gdal.warp.raster":
                require(output_info["crs"] == request["target_crs"], "OUTPUT_QC_FAILED", "Warp output CRS does not match the requested target")
            produced = None
            destination = safe_path(root, request["output"], False)
            destination.parent.mkdir(parents=False, exist_ok=True) if not destination.parent.exists() else None
            shutil.move(str(temp_output), str(destination))
            outputs = [file_record(root, destination, "GTiff")]
        else:
            ds = ogr.Open(str(input_path), 0)
            require(ds is not None, "FORMAT_UNSUPPORTED", "Input is not a readable vector dataset")
            layer = ds.GetLayerByName(request["layer"])
            require(layer is not None, "LAYER_REQUIRED", "Requested vector layer was not found")
            count = layer.GetFeatureCount()
            require(count >= 0 and count <= limits["maxFeatures"], "BUDGET_EXCEEDED", "Vector layer exceeds maxFeatures")
            info = {"layer": request["layer"], "featureCount": count, "driver": ds.GetDriver().ShortName, "crs": layer.GetSpatialRef().ExportToWkt() if layer.GetSpatialRef() else ""}
            temp_output = create_output(temp_root, request)
            result = gdal.VectorTranslate(str(temp_output), ds, format="GPKG", layers=[request["layer"]], accessMode="overwrite")
            require(result is not None, "OUTPUT_QC_FAILED", "GDAL did not create a GeoPackage")
            result = None
            ds = None
            check = ogr.Open(str(temp_output), 0)
            require(check is not None and check.GetLayerByName(request["layer"]) is not None, "OUTPUT_QC_FAILED", "Output GeoPackage could not be reopened")
            out_layer = check.GetLayerByName(request["layer"])
            require(out_layer.GetFeatureCount() == count, "OUTPUT_QC_FAILED", "Output feature count changed")
            check = None
            destination = safe_path(root, request["output"], False)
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


def recipe_path(value, suffix):
    require(isinstance(value, str) and len(value) <= 512 and re.search(suffix, value, re.IGNORECASE)
            and all(re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}', part) and not part.endswith('.')
                    and not re.match(r'(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)', part, re.IGNORECASE)
                    for part in value.split('/')), 'PATH_DENIED', 'Use a portable local recipe path')
    return value


def open_vector(path, name, limits):
    require(not any(Path(str(path) + suffix).exists() for suffix in ('-wal', '-shm')),
            'PATH_DENIED', 'Close and checkpoint the GeoPackage before running this recipe')
    require(isinstance(name, str) and NAME.fullmatch(name), 'LAYER_REQUIRED', 'Select a named GeoPackage layer')
    ds = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'], sibling_files=[])
    require(ds is not None, 'FORMAT_UNSUPPORTED', 'Cannot open a single-file GeoPackage')
    layer = ds.GetLayerByName(name)
    require(layer is not None, 'LAYER_REQUIRED', 'Requested layer is missing')
    count = layer.GetFeatureCount()
    require(0 <= count <= limits['maxFeatures'], 'BUDGET_EXCEEDED', 'Vector feature budget exceeded')
    return ds, layer, count


def bounds(params):
    west, south, east, north = (params[key] for key in ('west', 'south', 'east', 'north'))
    require(west < east and south < north, 'INVALID_PARAMETERS', 'Use ordered clip bounds')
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
            require(params['band'] <= source.RasterCount, 'INVALID_PARAMETERS', 'Selected band is out of range')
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
    require(is_vector == ('layer' in request), 'INVALID_ARGUMENT', 'Supply a layer only for vector recipes')
    output_format = operation['output']
    require(('output' in request) == (output_format is not None) and
            ('format' not in request or request['format'] == output_format), 'INVALID_ARGUMENT', 'Use the recipe output format')
    require(bool(operation.get('cutline')) == ('cutline' in request) == ('cutlineLayer' in request),
            'INVALID_ARGUMENT', 'Supply a cutline and its layer only for cutline recipes')
    root = Path(job['root'])
    limits = job['limits']
    actual_provider = provider()
    require(actual_provider['version'] == limits['gdalVersion'], 'VERSION_UNSUPPORTED', 'GDAL version differs from deployment')
    input_path = safe_path(root, recipe_path(request['input'], r'\.gpkg\Z' if is_vector else r'\.tiff?\Z'), True)
    before = source_stat(input_path, limits['maxFileBytes'])
    destination = (safe_path(root, recipe_path(request['output'], r'\.gpkg\Z' if output_format == 'GPKG' else r'\.tiff?\Z'), False)
                   if output_format else None)
    started = time.monotonic()
    overlay = overlay_before = None
    if operation.get('cutline'):
        overlay = safe_path(root, recipe_path(request['cutline'], r'\.gpkg\Z'), True)
        overlay_before = source_stat(overlay, limits['maxFileBytes'])
        mask, layer, count = open_vector(overlay, request['cutlineLayer'], limits)
        require(count > 0 and layer.GetSpatialRef() is not None
                and ogr.GT_Flatten(layer.GetGeomType()) in (ogr.wkbPolygon, ogr.wkbMultiPolygon),
                'FORMAT_UNSUPPORTED', 'Use a polygon cutline layer with a CRS')
        layer = None
        mask.Close()

    if is_vector:
        source, layer, count = open_vector(input_path, request['layer'], limits)
        ref = layer.GetSpatialRef()
        info = {'layer': request['layer'], 'featureCount': count, 'driver': 'GPKG',
                'crs': ref.ExportToWkt() if ref else ''}
    else:
        source = gdal.OpenEx(str(input_path), gdal.OF_RASTER | gdal.OF_READONLY,
                             allowed_drivers=['GTiff'], sibling_files=[])
        require(source is not None and source.GetFileList() == [str(input_path)], 'FORMAT_UNSUPPORTED', 'Use a single GeoTIFF')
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
    try:
        with open(args.job, "rb") as stream:
            job = json.loads(stream.read(65537))
        result = run_recipe(job) if 'recipeJob' in job else run_request(job)
    except recipes.RecipeRefusal as error:
        result = {'success': False, 'code': str(error), 'message': 'GDAL/OGR recipe verification failed'}
    except Refusal as error:
        result = {"success": False, "code": error.code, "message": str(error)}
    except (MemoryError, OverflowError):
        result = {"success": False, "code": "BUDGET_EXCEEDED", "message": "GDAL/OGR worker resource limit exceeded"}
    except FileNotFoundError:
        result = {"success": False, "code": "NOT_FOUND", "message": "Input, output parent or GDAL resource is missing"}
    except Exception:
        result = {"success": False, "code": "BACKEND_ERROR", "message": "GDAL/OGR provider operation failed"}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
