"""Decode a packed scientific plane and publish a tiled, readback-checked GeoTIFF."""
import hashlib
import math
from pathlib import Path

import numpy as np
from PIL import TiffImagePlugin, TiffTags
from pyproj import CRS


TILE = 64
NODATA = np.nan
MAX_CELLS = 1_000_000


def number(attrs, key, default):
    """Read scalar scale, offset or fill metadata from either container."""
    value = np.asarray(attrs.get(key, default))
    if value.size != 1:
        raise ValueError(f"{key} must be scalar")
    return value.item()


def bounded(arrays, index, limits):
    """Check aligned layouts and bound both selected samples and touched chunks before reading."""
    shape = arrays[0][0].shape
    if len(shape) != 3 or not 0 <= index < shape[0] or min(shape[1:]) < 2 or math.prod(shape[1:]) > MAX_CELLS:
        raise ValueError("Expected a bounded [time,y,x] dataset containing the selected time index")
    bytes_used = math.prod(shape[1:]) * 8
    chunks_used = 0
    for array, chunks in arrays:
        if array.shape != shape or array.dtype.kind not in "iuf":
            raise ValueError("QA and data must be aligned numeric arrays")
        if chunks is None:
            bytes_used += math.prod(shape[1:]) * array.dtype.itemsize
            chunks_used += 1
        else:
            count = math.prod(math.ceil(n / c) for n, c in zip(shape[1:], chunks[1:]))
            bytes_used += count * math.prod(chunks) * array.dtype.itemsize
            chunks_used += count
    if bytes_used > limits["max_decompressed_bytes"] or chunks_used > limits["max_chunks"]:
        raise ValueError("The selected plane exceeds the decode byte or chunk limit")
    return shape[1:]


def coordinate(array, size):
    """Read one checked axis of cell centers."""
    if array.shape != (size,) or array.dtype.kind not in "iuf":
        raise ValueError("Expected one numeric coordinate per cell center")
    return np.asarray(array[:], dtype=float)


def netcdf(path, variable, qa_variable, index, limits):
    """Read raw CF-NetCDF samples with automatic mask and packing disabled."""
    from netCDF4 import Dataset

    with Dataset(path, "r") as source:
        source.set_auto_maskandscale(False)
        data, qa = source.variables[variable], source.variables[qa_variable]
        if data.dimensions != qa.dimensions:
            raise ValueError("CF data and QA must have identical dimensions")
        arrays = [(var, var.chunking()) for var in (data, qa)]
        rows, cols = bounded([(var, None if chunks == "contiguous" else chunks) for var, chunks in arrays], index, limits)
        _, y_name, x_name = data.dimensions
        x, y = coordinate(source[x_name], cols), coordinate(source[y_name], rows)
        attrs = {key: data.getncattr(key) for key in data.ncattrs()}
        qa_fill = qa.get_fill_value()
        attrs.setdefault("_FillValue", data.get_fill_value())
        if "grid_mapping" in attrs:
            mapping = source.variables[attrs["grid_mapping"]]
            crs = CRS.from_cf({key: mapping.getncattr(key) for key in mapping.ncattrs()})
        else:
            if source[x_name].units != "degrees_east" or source[y_name].units != "degrees_north":
                raise ValueError("CF projected grids require an explicit grid_mapping")
            crs = CRS.from_epsg(4326)
        return data[index], qa[index], attrs, qa_fill, x, y, crs


def hdf5(path, variable, qa_variable, index, limits):
    """Read local HDF5 datasets and explicit grid metadata from the selected source."""
    import h5py

    def dataset(source, name):
        parts = name.strip("/").split("/")
        for part in parts:
            if not isinstance(source, h5py.Group) or not isinstance(source.get(part, getlink=True), h5py.HardLink):
                raise ValueError("HDF5 inputs must use local hard-linked datasets")
            source = source[part]
        if not isinstance(source, h5py.Dataset) or source.is_virtual or source.external:
            raise ValueError("Expected a local HDF5 dataset")
        return source

    with h5py.File(path, "r", rdcc_nbytes=2 ** 20) as source:
        data, qa = dataset(source, variable), dataset(source, qa_variable)
        rows, cols = bounded([(var, var.chunks) for var in (data, qa)], index, limits)
        x = coordinate(dataset(source, data.attrs.get("x_coordinates", "x")), cols)
        y = coordinate(dataset(source, data.attrs.get("y_coordinates", "y")), rows)
        epsg = number(data.attrs, "epsg", None)
        if type(epsg) is not int:
            raise ValueError("HDF5 data requires an integer epsg attribute")
        return data[index], qa[index], dict(data.attrs), number(qa.attrs, "_FillValue", None), x, y, CRS.from_epsg(epsg)


def unpack(raw, qa, attrs, qa_fill, params):
    """Mask multi-bit QA classes and fill samples before applying CF scale and offset."""
    offset, width = params["bit_offset"], params["bit_width"]
    codes = params["keep_codes"]
    if qa.dtype.kind not in "iu" or not 0 <= offset < offset + width <= qa.dtype.itemsize * 8:
        raise ValueError("QA bit range must fit the stored integer type")
    if not codes or any(code < 0 or code >= 2 ** width for code in codes):
        raise ValueError("Each keep code must fit the selected bit range")
    unsigned = qa.view(np.dtype(qa.dtype.str.replace("i", "u")))
    selected = (unsigned >> np.uint64(offset)) & np.uint64(2 ** width - 1)
    valid = np.isfinite(raw) & np.isin(selected, codes)
    if qa_fill is not None:
        valid &= qa != qa_fill
    for key in ("_FillValue", "missing_value"):
        fill = number(attrs, key, None)
        if fill is not None:
            valid &= raw != fill
    scale = float(number(attrs, "scale_factor", 1))
    add = float(number(attrs, "add_offset", 0))
    values = np.full(raw.shape, NODATA)
    values[valid] = raw[valid].astype(np.float64) * scale + add
    if not (math.isfinite(scale) and math.isfinite(add) and np.all(np.isfinite(values[valid]))):
        raise ValueError("Decoded samples and packing metadata must be finite")
    return values, scale, add


def spacing(axis):
    """Return the signed cell spacing for a strictly monotone regular axis."""
    steps = np.diff(axis)
    if (not np.all(np.isfinite(axis)) or steps[0] == 0
            or not np.all(np.sign(steps) == np.sign(steps[0]))
            or not np.allclose(steps, steps[0], rtol=1e-8, atol=0)):
        raise ValueError("Only regular, monotone coordinate axes are supported")
    return abs(steps[0])


def tiled_tiff(path, values, west, north, dx, dy, crs):
    """Write float64 tiles using Pillow's TIFF directory writer and reopen them for verification."""
    epsg = crs.to_epsg()
    if epsg is None or epsg >= 32767 or not (crs.is_geographic or crs.is_projected):
        raise ValueError("The output GeoTIFF needs a horizontal EPSG CRS")
    rows, cols = values.shape
    tiles = [(y, x) for y in range(0, rows, TILE) for x in range(0, cols, TILE)]
    tile_bytes = TILE * TILE * 8
    tags = TiffImagePlugin.ImageFileDirectory_v2()
    key = 2048 if crs.is_geographic else 3072
    model = 2 if crs.is_geographic else 1
    fields = {
        256: cols, 257: rows, 258: 64, 259: 1, 262: 1, 277: 1, 284: 1,
        322: TILE, 323: TILE, 324: (0,) * len(tiles), 325: (tile_bytes,) * len(tiles), 339: 3,
        33550: (dx, dy, 0.0), 33922: (0.0, 0.0, 0.0, west, north, 0.0),
        34735: (1, 1, 0, 3, 1024, 0, 1, model, 1025, 0, 1, 1, key, 0, 1, epsg),
        42113: "nan",
    }
    for tag, value in fields.items():
        tags[tag] = value
    for tag in (324, 325):
        tags.tagtype[tag] = TiffTags.LONG
    for tag in (33550, 33922):
        tags.tagtype[tag] = TiffTags.DOUBLE
    tags.tagtype[34735] = TiffTags.SHORT
    first = 8 + len(tags.tobytes(8))
    tags[324] = tuple(first + i * tile_bytes for i in range(len(tiles)))
    with path.open("xb") as file:
        if tags.save(file) != first:
            raise ValueError("Unexpected TIFF tile start")
        tile = np.empty((TILE, TILE), dtype="<f8")
        for y, x in tiles:
            window = values[y:y + TILE, x:x + TILE]
            tile.fill(NODATA)
            tile[:window.shape[0], :window.shape[1]] = window
            file.write(tile.tobytes())
    with path.open("rb") as raw:
        actual = TiffImagePlugin.ImageFileDirectory_v2(raw.read(8))
        raw.seek(actual.next)
        actual.load(raw)
        if any(actual[tag] != tags[tag] for tag in fields):
            raise ValueError("GeoTIFF metadata readback differs")
        for (y, x), offset, length in zip(tiles, actual[324], actual[325]):
            raw.seek(offset)
            tile = np.frombuffer(raw.read(length), dtype="<f8").reshape(TILE, TILE)
            expected = values[y:y + TILE, x:x + TILE]
            if not np.array_equal(tile[:expected.shape[0], :expected.shape[1]], expected, equal_nan=True):
                raise ValueError("GeoTIFF data readback differs")


def run(request):
    """Accept trial selectors or workbench decode selectors."""
    if request["protocol"] != "gis.extension.invoke.v1" or request["kind"] != "codec":
        raise ValueError("Expected a codec invocation")
    params = request["params"]
    selectors = request.get("decode")
    if selectors is None:
        selectors = {**params["trial_selection"], "target_grid": "native", "level": "none",
                     "max_decompressed_bytes": 64 * 2 ** 20, "max_chunks": 4096}
    elif "trial_selection" in params:
        raise ValueError("Use the explicit decode selectors for workbench calls")
    index = selectors["time_slice"]
    if (type(index) is not int or selectors["level"] != "none" or selectors["target_grid"] != "native"
            or set(selectors) & {"qa_mask", "bands", "overview", "columns", "bbox", "output_format"}):
        raise ValueError("Select a zero-based time index, level none, native grid and codec QA params")
    reader = {"netcdf": netcdf, "hdf5": hdf5}[selectors["format"]]
    source = Path(request["inputs"]["source"])
    decoded = reader(source, selectors["variable"], params["qa_variable"], index, selectors)
    raw, qa, attrs, qa_fill, x, y, crs = decoded
    if not crs.equals(CRS.from_user_input(selectors["crs"]), ignore_axis_order=True):
        raise ValueError("Selected CRS must match the source grid")
    values, scale, add = unpack(raw, qa, attrs, qa_fill, params)
    dx, dy = spacing(x), spacing(y)
    if x[0] > x[-1]:
        values = values[:, ::-1]
    if y[0] < y[-1]:
        values = values[::-1, :]
    west, north = x.min() - dx / 2, y.max() + dy / 2
    name = "qa-decoded.tif"
    tiled_tiff(Path(request["output_dir"]) / name, values, west, north, dx, dy, crs)
    with source.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return {
        "value": {
            "source_sha256": digest, "format": selectors["format"], "variable": selectors["variable"], "time_slice": index,
            "qa": {key: params[key] for key in ("qa_variable", "bit_offset", "bit_width", "keep_codes")},
            "scale_factor": scale, "add_offset": add, "valid_pixels": int(np.isfinite(values).sum()),
            "metricFacts": [{"scope": "batch", "name": "valid_pixels", "sourceField": "valid_pixels",
                             "unit": "pixels", "definition": "Finite decoded pixels retained by QA and fill masks",
                             "formulaVersion": "1"}],
            "shape": list(values.shape), "epsg": crs.to_epsg(), "geotransform": [west, dx, 0, north, 0, -dy],
            "nodata": "NaN", "tile_shape": [TILE, TILE], "readback_verified": True,
        },
        "files": [name],
    }
