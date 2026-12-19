"""Fixed, bounded statsmodels worker. The host passes only read-only snapshots."""
import hashlib
from importlib import metadata
import json
import math
import os
import statistics
import struct
from pathlib import Path
import platform
import re
import resource
import sys
import sysconfig
import warnings

sys.path.insert(0, str(Path(__file__).parent))
from profile_worker import ProfileRefusal, select_profile


RUNTIME = Path(sysconfig.get_path("purelib") if sys.prefix != sys.base_prefix else "/runtime")


class Rejected(ValueError):
    """A bounded, public worker error code."""


def require(condition, code="INVALID_SCHEMA"):
    if not condition:
        raise Rejected(code)


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs))
    return value


def bad_constant(_value):
    raise Rejected("INVALID_SCHEMA")


def load(path):
    with Path(path).open(encoding="utf-8") as handle:
        return json.load(handle, object_pairs_hook=unique_object, parse_constant=bad_constant)


def fields(value, names):
    require(type(value) is dict and value.keys() == set(names.split()))


def text(value, max_length=240):
    require(type(value) is str and 0 < len(value) <= max_length and value.strip()
            and all(c.isprintable() for c in value))
    return value


def names(value):
    return re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}", text(value, 80)) is not None


def digest(value):
    return re.fullmatch(r"[a-f0-9]{64}", text(value, 64)) is not None


def limited_numbers(values, width, limit):
    require(type(values) is list and len(values) == width)
    require(all(type(v) in (int, float) and -limit <= v <= limit for v in values), "MISSING_OR_INVALID_VALUE")


def audit_data(data, encoding, limits):
    fields(data, "schema_id ids y X features response_name response_unit sampling_unit observation_window missing_policy encoding_receipt")
    require(data["schema_id"] == "regression-data/1" and data["missing_policy"] == "reject")
    fields(data["encoding_receipt"], "ref sha256")
    text(data["encoding_receipt"]["ref"])
    require(digest(data["encoding_receipt"]["sha256"]))
    for key in ("response_name", "response_unit", "sampling_unit", "observation_window"):
        text(data[key])
    ids, y, rows, features = (data[key] for key in ("ids", "y", "X", "features"))
    require(type(ids) is list and type(rows) is list and type(features) is list)
    n, p = len(ids), len(features)
    require(3 <= n <= limits["rows"] and 1 <= p <= limits["columns"] and n > p + 1, "RESOURCE_OR_SAMPLE_LIMIT")
    require(all(names(item) for item in ids) and len(set(ids)) == n and len(rows) == n)
    limited_numbers(y, n, limits["absoluteValue"])
    require(min(y) != max(y), "CONSTANT_RESPONSE")
    for row in rows:
        limited_numbers(row, p, limits["absoluteValue"])
    for feature in features:
        fields(feature, "name unit encoding source_field levels reference_level")
        require(names(feature["name"]) and feature["name"].lower() not in ("intercept", "rho", "lambda"))
        text(feature["unit"])
        text(feature["source_field"])
        require(feature["encoding"] == "numeric_identity" and feature["levels"] == []
                and feature["reference_level"] is None, "UNSUPPORTED_ENCODING")
    require(len({feature["name"] for feature in features}) == p)
    fields(encoding, "schema_id status sources features response_field")
    require(encoding["schema_id"] == "regression-encoding/1" and encoding["status"] == "completed"
            and encoding["features"] == features, "ENCODING_UNVERIFIED")
    text(encoding["response_field"])
    sources = encoding["sources"]
    require(type(sources) is list and 1 <= len(sources) <= 64, "ENCODING_UNVERIFIED")
    for source in sources:
        fields(source, "id source license sha256")
        text(source["id"])
        text(source["source"], 500)
        text(source["license"])
        require(digest(source["sha256"]), "ENCODING_UNVERIFIED")
    return ids, y, rows, features


def audit_assumptions(declared, evidence):
    fields(declared, "sampling innovation exogeneity mean_specification")
    fields(evidence, "schema_id status declaration basis")
    require(evidence["schema_id"] == "regression-assumptions/1" and evidence["status"] == "completed"
            and evidence["declaration"] == declared, "ASSUMPTIONS_UNVERIFIED")
    text(evidence["basis"], 2000)
    require(declared["sampling"] != "repeated_or_clustered", "UNSUPPORTED_SAMPLING")
    expected = {
        "sampling": {"independent_cross_section"},
        "innovation": {"independent_homoskedastic", "independent_heteroskedastic", "independent_homoskedastic_gaussian"},
        "exogeneity": {"asserted"},
        "mean_specification": {"predeclared_linear"},
    }
    return [key for key, accepted in expected.items() if declared[key] not in accepted]


def backend_identity(profile):
    require(platform.python_version() == profile["python"], "BACKEND_UNVERIFIED")
    installed = {key: metadata.version(key) for key in profile["distributions"]}
    require(installed == profile["distributions"], "BACKEND_UNVERIFIED")
    libraries = {}
    for distribution in ("numpy", "scipy"):
        binaries = list((RUNTIME / (distribution + ".libs")).glob("*openblas*.so*"))
        require(len(binaries) == 1, "BACKEND_UNVERIFIED")
        with binaries[0].open("rb") as library:
            libraries[binaries[0].name] = hashlib.file_digest(library, "sha256").hexdigest()
    require(libraries == profile["blas_sha256"], "BACKEND_UNVERIFIED")
    return dict(variant=profile["variant"], python=platform.python_version(), distributions=installed,
                blas_sha256=libraries, libc=list(platform.libc_ver()), recipe=profile["recipe"])


def fit(profile, identity, req, settings):
    import numpy as np
    from statsmodels.regression.linear_model import OLS
    from statsmodels.stats.multitest import multipletests
    from statsmodels.stats.outliers_influence import OLSInfluence

    limits = profile["limits"]
    data = load("/input/data.json")
    ids, y, rows, features = audit_data(data, load("/input/encoding.json"), limits)
    require(not settings["responseName"] or settings["responseName"] == data["response_name"], "INVALID_PROFILE")
    require(not settings["fitFeatureNames"] or settings["fitFeatureNames"] == [feature["name"] for feature in features],
            "INVALID_PROFILE")
    gates = audit_assumptions(req["assumptions"], load("/input/evidence.json"))
    alpha = req["alpha"]
    require(type(alpha) in (int, float) and 0 < alpha < 1)
    y = np.asarray(y, dtype=np.float64)
    x = np.asarray(rows, dtype=np.float64)
    scale = x.std(axis=0)
    require(np.all(scale > 0), "RANK_DEFICIENT")
    z = np.column_stack((np.ones(len(ids)), x))
    standardized = np.column_stack((z[:, 0], (x - x.mean(axis=0)) / scale))
    sv = np.linalg.svd(z, compute_uv=False)
    sv_diagnostics = np.linalg.svd(standardized, compute_uv=False)
    threshold = limits["rankRelativeTolerance"] * sv[0]
    rank = int(np.count_nonzero(sv > threshold))
    require(rank == z.shape[1], "RANK_DEFICIENT")
    conditions = [float(s[0] / s[-1]) for s in (sv, sv_diagnostics)]
    require(max(conditions) <= settings["maxConditionNumber"], "ILL_CONDITIONED")
    with warnings.catch_warnings():
        warnings.simplefilter("error", RuntimeWarning)
        model = OLS(y, z, missing="raise", hasconst=True)
        # Probe leverage with the QR fit before the HC3 calculation can divide by 1 - h.
        base = model.fit(method="qr", use_t=False)
        leverage = OLSInfluence(base).hat_matrix_diag
        require(np.isfinite(leverage).all() and min(leverage) >= -1e-10
                and min(1 - leverage) > settings["minOneMinusLeverage"], "HC3_UNSTABLE")
        result = model.fit(method="qr", cov_type="HC3", use_t=False)
        estimates, fitted, residuals = result.params, result.fittedvalues, result.resid
        require(all(np.isfinite(a).all() for a in (estimates, fitted, residuals)), "QC_FAILED")
        require(np.allclose(y, fitted + residuals, rtol=1e-12, atol=1e-10), "QC_FAILED")
        covariance = result.cov_params()
        errors = result.bse
        require(np.isfinite(covariance).all() and np.isfinite(errors).all()
                and np.allclose(covariance, covariance.T, rtol=1e-10, atol=1e-12)
                and min(covariance.diagonal()) >= 0 and max(errors) <= limits["maxStandardError"], "HC3_UNSTABLE")
        raw, adjusted, intervals = None, None, None
        if not gates:
            # QR roundoff can leave small nonzero residuals for a perfectly linear response.
            roundoff = limits["residualRoundoffFactor"] * np.finfo(float).eps * np.linalg.norm(y) * conditions[0]
            require(min(errors) > 0 and np.linalg.norm(residuals) > roundoff, "HC3_UNSTABLE")
            raw = result.pvalues
            _, adjusted, _, _ = multipletests(raw, alpha=alpha, method="holm")
            intervals = result.conf_int(alpha=alpha)
            require(np.isfinite(intervals).all() and np.all(intervals[:, 0] <= estimates)
                    and np.all(estimates <= intervals[:, 1]) and np.all(raw >= 0)
                    and np.all(adjusted >= raw) and np.all(adjusted <= 1), "HC3_UNSTABLE")
        metrics = dict(ols_r2=float(result.rsquared), loglik=float(result.llf), aic=float(result.aic), bic=float(result.bic))
        require(all(np.isfinite(v) for v in metrics.values()), "QC_FAILED")
    parameter_names = ["intercept"] + [f["name"] for f in features]
    coefficients = []
    for i, name in enumerate(parameter_names):
        coefficients.append(dict(name=name, backend_index=i, estimate=float(estimates[i]),
                                 standard_error=None if gates else float(errors[i]),
                                 raw_p=None if raw is None else float(raw[i]),
                                 adjusted_p=None if adjusted is None else float(adjusted[i]),
                                 ci=None if intervals is None else intervals[i].tolist(),
                                 unit=data["response_unit"] if i == 0 else f'{data["response_unit"]}/{features[i - 1]["unit"]}'))
    qc = dict(rank=rank, rank_threshold=float(threshold), singular_values=sv.tolist(),
              standardized_singular_values=sv_diagnostics.tolist(), condition=conditions[0],
              standardized_condition=conditions[1], max_leverage=float(max(leverage)),
              max_reconstruction_error=float(max(abs(y - fitted - residuals))))
    return dict(status="ok", backend=identity, ids=ids, fitted=fitted.tolist(), residuals=residuals.tolist(),
                coefficients=coefficients, covariance=None if gates else covariance.tolist(), metrics=metrics,
                qc=qc, inference_eligible=not gates, inference_gates=gates, features=features,
                units=dict(response=data["response_unit"], sampling=data["sampling_unit"],
                           observation_window=data["observation_window"], response_name=data["response_name"]))


def ratio_feature(settings):
    return dict(name=settings["ratioName"], unit="1", encoding="numeric_identity",
                source_field=f'B{settings["numeratorBand"]}/B{settings["denominatorBand"]}',
                levels=[], reference_level=None)


UNKNOWN = dict.fromkeys(("sampling", "innovation", "exogeneity", "mean_specification"), "unknown")


def raster_driver():
    from osgeo import gdal
    gdal.UseExceptions()
    gdal.SetConfigOption("GDAL_PAM_ENABLED", "NO")
    gdal.SetConfigOption("PROJ_NETWORK", "OFF")
    gdal.SetConfigOption("GDAL_NUM_THREADS", "1")
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
    require(gdal.GetDriverByName("GTiff") is not None, "BACKEND_UNVERIFIED")
    return gdal


def samples(path, role, limits, settings):
    table = load(path)
    require(table["schema"] == "raster-samples/1" and table["success"] is True)
    params, rows = table["parameters"], table["records"]
    require(params["datasetRole"] == role and type(rows) is list)
    require(3 <= len(rows) <= limits["rows"] and table["summary"]["rows"] == len(rows),
            "RESOURCE_OR_SAMPLE_LIMIT")
    for source in (table["source"], table["table"]):
        text(source["path"], 500)
        require(digest(source["sha256"]))
    unit = text(params["measuredUnit"])
    text(params["columns"]["measured"])
    limited_numbers(table["transform"], 6, limits["absoluteValue"])
    text(table["raster_crs_wkt"], 16384)
    ids, lines, ratios = set(), set(), []
    numerator_band, denominator_band = (settings[key] for key in ("numeratorBand", "denominatorBand"))
    for row in rows:
        key, line = row["original_id"], row["source_row"]
        require(row["dataset_role"] == role and row["duplicate_id"] is False and names(key)
                and key not in ids and type(line) is int and line >= 2 and line not in lines)
        ids.add(key)
        lines.add(line)
        require(row["measured_unit"] == unit and all(type(row[k]) is int and row[k] >= 0 for k in ("row", "col")))
        limited_numbers([row["measured_value"], row["x"], row["y"]], 3, limits["absoluteValue"])
        bands = {}
        for sample in row["bands"]:
            band = sample["band"]
            require(type(band) is int and band not in bands)
            bands[band] = sample
        require(all(b in bands and bands[b]["status"] == "OK" for b in (denominator_band, numerator_band)), "MISSING_OR_INVALID_VALUE")
        denominator, numerator = bands[denominator_band]["value"], bands[numerator_band]["value"]
        limited_numbers([denominator, numerator], 2, limits["absoluteValue"])
        require(denominator > 0 and numerator >= 0, "MISSING_OR_INVALID_VALUE")
        ratios.append(numerator / denominator)
    limited_numbers(ratios, len(rows), limits["absoluteValue"])
    return table, ratios


def serialize(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n"


def prepare(req, limits, table, ratios, settings):
    rows, params = table["records"], table["parameters"]
    sources = [dict(id="raster-samples/1", source=req["samples"]["ref"], sha256=req["samples"]["sha256"],
                    license="unknown")]
    for key in ("source", "table"):
        source = table[key]
        sources.append(dict(id=key, source=source["path"], sha256=source["sha256"],
                            license=source.get("license", "unknown")))
    encoding = dict(schema_id="regression-encoding/1", status="completed", sources=sources,
                    features=[ratio_feature(settings)], response_field=params["columns"]["measured"])
    encoded = serialize(encoding)
    data = dict(schema_id="regression-data/1", ids=["training:" + r["original_id"] for r in rows],
                y=[r["measured_value"] for r in rows], X=[[x] for x in ratios], features=[ratio_feature(settings)],
                response_name=settings["rasterResponseName"], response_unit=params["measuredUnit"], sampling_unit="point",
                observation_window="unknown", missing_policy="reject",
                encoding_receipt=dict(ref=req["encoding_path"], sha256=hashlib.sha256(encoded.encode()).hexdigest()))
    audit_data(data, encoding, limits)
    body = serialize(data)
    evidence = dict(schema_id="regression-assumptions/1", status="completed", declaration=UNKNOWN,
                    basis="No scientific assumptions verified for training data SHA-256 " +
                          hashlib.sha256(body.encode()).hexdigest())
    return dict(status="prepared", n=len(rows), data=body, encoding=encoded, evidence=serialize(evidence),
                declaration=UNKNOWN)


def equation(training, ratios, validation, limits, settings):
    manifest, fit_doc, params = (load("/input/" + name + ".json") for name in ("manifest", "fit", "coefficients"))
    require(manifest["schema_id"] == "regression-manifest/1" and manifest["tool"] == "spatial.regression.fit"
            and manifest["plugin"] == "gis-stat-regression" and manifest["model"] == "ols_hc3"
            and manifest["status"] == "completed" and manifest["p"] == 1
            and manifest["n"] == len(training["records"]) and manifest["qc"]["numerical"] == "PASS"
            and manifest["execution"]["exit_code"] == 0, "MODEL_MISMATCH")
    # Bind the fit to the original training values even when a caller supplies a new data receipt.
    inputs = manifest["inputs"]
    registration = load("/input/encoding.json")
    source = registration["sources"][0]
    request = dict(samples=dict(ref=source["source"], sha256=source["sha256"]), encoding_path=inputs["encoding"]["ref"])
    prepared = prepare(request, limits, training, ratios, settings)
    for key, field in (("data", "data"), ("encoding", "encoding"), ("assumptions", "evidence")):
        payload = prepared[field].encode()
        require(inputs[key]["sha256"] == hashlib.sha256(payload).hexdigest()
                and inputs[key]["bytes"] == len(payload), "MODEL_MISMATCH")
    require(fit_doc["schema_id"] == "regression-result/1" and fit_doc["features"] == [ratio_feature(settings)]
            and all(fit_doc[k] == manifest[k] for k in ("inputs", "units", "session_id", "call_id", "model", "n", "p", "status"))
            and fit_doc["units"]["response_name"] == settings["rasterResponseName"]
            and fit_doc["units"]["response"] == training["parameters"]["measuredUnit"] == validation["parameters"]["measuredUnit"],
            "MODEL_MISMATCH")
    require(params["schema_id"] == "regression-coefficients/1" and
            [(c["name"], c["backend_index"]) for c in params["coefficients"]] ==
            [("intercept", 0), (settings["ratioName"], 1)], "MODEL_MISMATCH")
    values = [c["estimate"] for c in params["coefficients"]]
    require(all(type(v) in (int, float) and math.isfinite(v) for v in values), "MODEL_MISMATCH")
    return values


def read_predictions(table, ratios, intercept, slope):
    from osgeo import osr
    gdal = raster_driver()
    dataset = gdal.OpenEx("/input/prediction.tif", gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"])
    require(dataset is not None and dataset.RasterCount == 1, "RASTER_INVALID")
    crs = osr.SpatialReference()
    crs.ImportFromWkt(table["raster_crs_wkt"])
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    actual = dataset.GetSpatialRef()
    transform = dataset.GetGeoTransform(can_return_null=True)
    require(actual and actual.IsSame(crs) and transform and
            all(math.isclose(a, b, rel_tol=0, abs_tol=1e-9)
                for a, b in zip(transform, table["transform"], strict=True)), "GRID_MISMATCH")
    inverse = gdal.InvGeoTransform(transform)
    require(inverse, "GRID_MISMATCH")
    band = dataset.GetRasterBand(1)
    require(band.DataType in (gdal.GDT_Float32, gdal.GDT_Float64)
            and band.GetScale() in (None, 1) and band.GetOffset() in (None, 0)
            and band.GetUnitType() in ("", table["parameters"]["measuredUnit"]), "RASTER_INVALID")
    mask, nodata = band.GetMaskBand(), band.GetNoDataValue()
    points = []
    for row, ratio in zip(table["records"], ratios, strict=True):
        col, line = (math.floor(v) for v in gdal.ApplyGeoTransform(inverse, row["x"], row["y"]))
        require(0 <= col < dataset.RasterXSize and 0 <= line < dataset.RasterYSize
                and (col, line) == (row["col"], row["row"]), "GRID_MISMATCH")
        require(mask.ReadRaster(col, line, 1, 1) == b"\xff", "RASTER_INVALID")
        prediction, = struct.unpack("=d", band.ReadRaster(col, line, 1, 1, buf_type=gdal.GDT_Float64))
        require(math.isfinite(prediction) and prediction != nodata, "RASTER_INVALID")
        direct = intercept + slope * ratio
        expected = struct.unpack("=f", struct.pack("=f", direct))[0] if band.DataType == gdal.GDT_Float32 else direct
        require(math.isfinite(direct) and prediction == expected, "PREDICTION_MISMATCH")
        observed = row["measured_value"]
        points.append(dict(dataset_role="validation", original_id=row["original_id"], source_row=row["source_row"],
                           row=line, col=col, measured=observed, predicted=prediction, equation=direct,
                           residual=observed - prediction))
    return points


def validate(limits, settings):
    training, training_ratios = samples("/input/training.json", "training", limits, settings)
    table, ratios = samples("/input/samples.json", "validation", limits, settings)
    locations = {(r["x"], r["y"]) for r in training["records"]}
    require(training["source"]["sha256"] == table["source"]["sha256"]
            and training["table"]["sha256"] != table["table"]["sha256"]
            and training["transform"] == table["transform"] and training["raster_crs_wkt"] == table["raster_crs_wkt"]
            and not any((r["x"], r["y"]) in locations for r in table["records"]), "MODEL_MISMATCH")
    points = read_predictions(table, ratios, *equation(training, training_ratios, table, limits, settings))
    n = len(points)
    measured, predicted = ([r[key] for r in points] for key in ("measured", "predicted"))
    require(min(measured) != max(measured) and min(predicted) != max(predicted), "CONSTANT_RESPONSE")
    sse = math.fsum(r["residual"] ** 2 for r in points)
    mean = statistics.fmean(measured)
    sst = math.fsum((y - mean) ** 2 for y in measured)
    metrics = dict(R2_corr=statistics.correlation(measured, predicted) ** 2, R2_1to1=1 - sse / sst,
                   RMSE=math.sqrt(sse / n), MAE=statistics.fmean(abs(r["residual"]) for r in points),
                   max_abs_difference=max(abs(r["predicted"] - r["equation"]) for r in points))
    require(all(map(math.isfinite, metrics.values())), "QC_FAILED")
    return dict(status="validated", n=n, unit=table["parameters"]["measuredUnit"], metrics=metrics, points=points)


def main():
    profile = load("/app/backend-profile.json")
    limits = profile["limits"]
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits["addressSpaceBytes"]
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for key, val in [(resource.RLIMIT_AS, as_limit), (resource.RLIMIT_CPU, limits["cpuSeconds"]),
                     (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 0)]:
        resource.setrlimit(key, (val, val))
    sys.path.insert(0, str(RUNTIME))
    try:
        identity = backend_identity(profile)
        if sys.argv[1:] == ["--probe"]:
            # Import the compiled solver and exercise HC3 on a non-exact control.
            from statsmodels.regression.linear_model import OLS
            controls = OLS([1., 2., 2., 4.], [[1., 0.], [1., 1.], [1., 2.], [1., 3.]], hasconst=True)
            result = controls.fit(method="qr", cov_type="HC3", use_t=False)
            require(abs(result.params[1] - 0.9) < 1e-12 and 0 < result.bse[1] < 1, "BACKEND_UNVERIFIED")
            gdal = raster_driver().VersionInfo("RELEASE_NAME") if (RUNTIME / "osgeo").exists() else None
            reply = dict(status="ready", backend=identity, probe_slope=float(result.params[1]), gdal=gdal)
        else:
            settings = select_profile()
            require(settings["numeratorBand"] != settings["denominatorBand"], "INVALID_PROFILE")
            req = load("/input/request.json")
            match req["operation"]:
                case "prepare":
                    reply = prepare(req, limits, *samples("/input/samples.json", "training", limits, settings), settings)
                case "validate":
                    reply = validate(limits, settings)
                case "fit":
                    reply = fit(profile, identity, req, settings)
                case _:
                    raise Rejected("INVALID_SCHEMA")
    except (Rejected, ProfileRefusal) as error:
        reply = dict(status="error", code=str(error))
    except (ImportError, metadata.PackageNotFoundError, OSError):
        reply = dict(status="error", code="BACKEND_UNVERIFIED")
    except RuntimeError:
        reply = dict(status="error", code="RASTER_INVALID")
    except (ValueError, KeyError, IndexError, AttributeError, TypeError, ArithmeticError, RecursionError, struct.error):
        reply = dict(status="error", code="INVALID_SCHEMA")
    except RuntimeWarning:
        reply = dict(status="error", code="BACKEND_WARNING")
    print(json.dumps(reply, ensure_ascii=True, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
