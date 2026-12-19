"""Read one GEDI L1B receive waveform without changing its sample encoding."""

import csv
from ctypes import CDLL, byref, c_uint
from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

sys.path.insert(0, str(Path(__file__).parent))
from profile_worker import ProfileRefusal, select_profile


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE["limits"]
HDF5_SIGNATURE = b"\x89HDF\r\n\x1a\n"
GPS_EPOCH_SECONDS = 1198800018


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def backend():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS["addressSpaceBytes"]
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, value in (
        (resource.RLIMIT_AS, as_limit),
        (resource.RLIMIT_CPU, LIMITS["cpuSeconds"]),
        (resource.RLIMIT_FSIZE, LIMITS["maxCsvBytes"]),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (value, value))
    require(".".join(map(str, sys.version_info[:2])) == PROFILE["python"], "BACKEND_UNAVAILABLE")
    sys.path.append("/usr/lib64/python3.14/site-packages")
    from osgeo import gdal, osr
    import numpy as np

    gdal.UseExceptions()
    cache_bytes = LIMITS["gdalCacheBytes"]
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    proj = ".".join(
        map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro()))
    )
    major, minor, patch = c_uint(), c_uint(), c_uint()
    hdf5 = CDLL("libhdf5.so.310")
    require(hdf5.H5get_libversion(byref(major), byref(minor), byref(patch)) == 0, "BACKEND_UNAVAILABLE")
    hdf_version = ".".join(str(part.value) for part in (major, minor, patch))
    driver = gdal.GetDriverByName("HDF5")
    require(
        driver is not None
        and driver.GetMetadataItem("DCAP_MULTIDIM_RASTER") == "YES"
        and gdal.VersionInfo("RELEASE_NAME") == PROFILE["gdal"]
        and proj == PROFILE["proj"]
        and np.__version__ == PROFILE["numpy"]
        and hdf_version == PROFILE["hdf5"]
        and sha256(Path("/usr/share/proj/proj.db").read_bytes()).hexdigest() == PROFILE["projDatabaseSha256"],
        "BACKEND_UNAVAILABLE",
    )
    return gdal, np


def metadata_string(group, name):
    try:
        attribute = group.GetAttribute(name)
    except RuntimeError as exc:
        raise Refusal("PRODUCT_MISMATCH") from exc
    require(attribute is not None and attribute.GetDimensionCount() == 0, "PRODUCT_MISMATCH")
    return attribute.ReadAsString()


def group(parent, name, invalid="DATASET_INVALID"):
    try:
        result = parent.OpenGroup(name)
    except RuntimeError as exc:
        raise Refusal(invalid) from exc
    require(result is not None, invalid)
    return result


def vector(parent, name, types, max_size, *, exact=None, units=("",)):
    try:
        dataset = parent.OpenMDArray(name)
    except RuntimeError as exc:
        raise Refusal("DATASET_INVALID") from exc
    require(
        dataset is not None
        and len(dataset.GetDimensions()) == 1
        and dataset.GetDataType().GetNumericDataType() in types
        and dataset.GetUnit() in units,
        "DATASET_INVALID",
    )
    size = dataset.GetDimensions()[0].GetSize()
    require(0 < size <= max_size, "BUDGET_EXCEEDED")
    require(exact is None or size == exact, "DATASET_INVALID")
    return dataset, size


def read(np, dataset, dtype, start, count):
    try:
        values = np.frombuffer(dataset.Read(array_start_idx=[start], count=[count]), dtype=dtype)
    except (RuntimeError, ValueError, TypeError) as exc:
        raise Refusal("DATASET_INVALID") from exc
    require(values.size == count, "DATASET_INVALID")
    return values


def scalar(np, dataset, dtype, row):
    return read(np, dataset, dtype, row, 1)[0].item()


def available(dataset, value):
    nodata = dataset.GetNoDataValueAsDouble()
    return math.isfinite(value) and (nodata is None or value != nodata)


def check_return_quality(stale_class, degrade_class, settings):
    require(stale_class == settings["goodStaleReturnFlag"] and degrade_class == settings["goodDegradeFlag"],
            "QUALITY_EXCLUDED")


def compute(gdal, np, request, settings):
    path = Path("/input/gedi.h5")
    with path.open("rb") as stream:
        require(stream.read(8) == HDF5_SIGNATURE, "INVALID_HDF5")
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_MULTIDIM_RASTER | gdal.OF_READONLY, allowed_drivers=["HDF5"])
    except RuntimeError as exc:
        raise Refusal("INVALID_HDF5") from exc
    with dataset:
        require(dataset.GetFileList() == [str(path)], "INVALID_HDF5")
        root = dataset.GetRootGroup()
        identity = group(
            group(root, "METADATA", "PRODUCT_MISMATCH"), "DatasetIdentification", "PRODUCT_MISMATCH"
        )
        require(
            metadata_string(root, "short_name") == metadata_string(identity, "shortName") == "GEDI_L1B"
            and metadata_string(identity, "VersionID") == "01"
            and metadata_string(identity, "PGEVersion") == "003"
            and metadata_string(identity, "fileName") == request["granule"] + ".h5",
            "PRODUCT_MISMATCH",
        )
        beam = group(root, request["beam"], "BEAM_MISSING")
        geo = group(beam, "geolocation")
        maximum = LIMITS["maxShots"]
        ids, total_shots = vector(beam, "shot_number", (gdal.GDT_UInt64,), maximum, units=("", "counter"))
        matching = np.flatnonzero(read(np, ids, "=u8", 0, total_shots) == int(request["shotNumber"]))
        require(matching.size != 0, "SHOT_MISSING")
        require(matching.size == 1, "SHOT_AMBIGUOUS")
        row = int(matching[0])
        location_ids, _ = vector(
            geo, "shot_number", (gdal.GDT_UInt64,), maximum, exact=total_shots, units=("", "counter")
        )
        require(scalar(np, location_ids, "=u8", row) == int(request["shotNumber"]), "SHOT_ALIGNMENT")
        starts, _ = vector(
            beam,
            "rx_sample_start_index",
            (gdal.GDT_UInt64,),
            maximum,
            exact=total_shots,
            units=("", "index (origin 1)"),
        )
        counts, _ = vector(
            beam,
            "rx_sample_count",
            (gdal.GDT_UInt16,),
            maximum,
            exact=total_shots,
            units=("", "sample intervals"),
        )
        start = scalar(np, starts, "=u8", row)
        count = scalar(np, counts, "=u2", row)
        waveform, total_samples = vector(
            beam,
            "rxwaveform",
            (gdal.GDT_Float32,),
            LIMITS["maxStoredSamples"],
            units=("", "counts from the ADC", "ADC counts", "counts"),
        )
        require(
            1 <= start <= total_samples and count >= settings["minSamples"] and start - 1 + count <= total_samples,
            "WAVEFORM_RANGE",
        )
        require(count <= LIMITS["maxSamples"], "BUDGET_EXCEEDED")
        stale, _ = vector(
            beam, "stale_return_flag", (gdal.GDT_Byte,), maximum, exact=total_shots, units=("", "boolean")
        )
        degrade, _ = vector(
            geo, "degrade", (gdal.GDT_Byte, gdal.GDT_Int8), maximum, exact=total_shots, units=("", "flag")
        )
        stale_class = scalar(np, stale, "=u1", row)
        degrade_class = scalar(np, degrade, "=u1", row)
        check_return_quality(stale_class, degrade_class, settings)
        ancillary = group(beam, "ancillary")
        epoch, _ = vector(
            ancillary, "master_time_epoch", (gdal.GDT_Float64,), 1, exact=1, units=("", "seconds")
        )
        require(scalar(np, epoch, "=f8", 0) == GPS_EPOCH_SECONDS, "INVALID_TIME")
        dt, _ = vector(
            beam, "delta_time", (gdal.GDT_Float64,), maximum, exact=total_shots, units=("", "seconds")
        )
        time = scalar(np, dt, "=f8", row)
        require(available(dt, time) and 0 <= time <= 1000000000, "INVALID_TIME")
        positions = {}
        for label, suffix in [("bin0", "bin0"), ("lastBin", "lastbin")]:
            endpoint = []
            for coordinate, minval, maxval, units in [
                ("longitude", -180, 180, ("", "degrees_east", "degrees")),
                ("latitude", -90, 90, ("", "degrees_north", "degrees")),
                ("elevation", settings["minTerrainHeightM"], settings["maxTerrainHeightM"], ("", "meters", "metres", "m")),
            ]:
                key = coordinate + "_" + suffix
                position, _ = vector(geo, key, (gdal.GDT_Float64,), maximum, exact=total_shots, units=units)
                value = scalar(np, position, "=f8", row)
                require(available(position, value) and minval <= value <= maxval, "INVALID_ENDPOINT")
                endpoint.append(value)
            positions[label] = endpoint
        span = positions["bin0"][2] - positions["lastBin"][2]
        require(span > 0 and span >= settings["minCanopySpanM"], "INVALID_ENDPOINT")
        values = read(np, waveform, "=f4", start - 1, count)
        require(
            all(available(waveform, value) and abs(value) <= settings["maxAbsAdc"] for value in values),
            "INVALID_WAVEFORM",
        )
    output = Path("/output/waveform.csv")
    with output.open("x", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow(("bin_index", "adc_count"))
        writer.writerows((index, format(float(value), ".9g")) for index, value in enumerate(values))
    with output.open(newline="") as stream:
        reader = csv.reader(stream)
        require(next(reader) == ["bin_index", "adc_count"], "OUTPUT_QC_FAILED")
        rows = list(reader)
        require(
            len(rows) == count
            and all(
                int(index) == i and np.float32(value) == values[i] for i, (index, value) in enumerate(rows)
            ),
            "OUTPUT_QC_FAILED",
        )
    return dict(
        status="ok",
        sampleCount=count,
        storageStartOneBased=start,
        storageSampleCount=total_samples,
        shotRowZeroBased=row,
        beamShotCount=total_shots,
        deltaTimeSeconds=time,
        masterTimeEpochGpsSeconds=GPS_EPOCH_SECONDS,
        **positions,
        minimumAdc=float(values.min()),
        maximumAdc=float(values.max()),
        meanAdc=math.fsum(values.tolist()) / count,
        peakBinZeroBased=int(values.argmax()),
        staleReturnFlag=stale_class,
        degradeFlag=degrade_class,
    )


def main():
    probe = sys.argv[1:] == ["--probe"]
    try:
        gdal, np = backend()
        if probe:
            result = dict(
                status="ready",
                build=f"GDAL {PROFILE['gdal']} / HDF5 {PROFILE['hdf5']} / NumPy {PROFILE['numpy']}",
            )
        else:
            result = compute(gdal, np, json.loads(Path("/input/request.json").read_text()), select_profile())
    except (Refusal, ProfileRefusal) as exc:
        result = dict(status="error", code=str(exc))
    except Exception:
        result = dict(status="error", code="BACKEND_UNAVAILABLE" if probe else "BACKEND_FAILED")
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
