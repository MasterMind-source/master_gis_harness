"""Fixed, bounded statsmodels worker. The host passes only read-only snapshots."""
import hashlib
from importlib import metadata
import json
from pathlib import Path
import platform
import re
import resource
import sys
import warnings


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
        binaries = list(Path("/runtime", distribution + ".libs").glob("*openblas*.so*"))
        require(len(binaries) == 1, "BACKEND_UNVERIFIED")
        with binaries[0].open("rb") as library:
            libraries[binaries[0].name] = hashlib.file_digest(library, "sha256").hexdigest()
    require(libraries == profile["blas_sha256"], "BACKEND_UNVERIFIED")
    return dict(variant=profile["variant"], python=platform.python_version(), distributions=installed,
                blas_sha256=libraries, libc=list(platform.libc_ver()), recipe=profile["recipe"])


def fit(profile, identity):
    import numpy as np
    from statsmodels.regression.linear_model import OLS
    from statsmodels.stats.multitest import multipletests
    from statsmodels.stats.outliers_influence import OLSInfluence

    limits = profile["limits"]
    data = load("/input/data.json")
    ids, y, rows, features = audit_data(data, load("/input/encoding.json"), limits)
    req = load("/input/request.json")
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
    require(max(conditions) <= limits["maxConditionNumber"], "ILL_CONDITIONED")
    with warnings.catch_warnings():
        warnings.simplefilter("error", RuntimeWarning)
        model = OLS(y, z, missing="raise", hasconst=True)
        # Probe leverage with the QR fit before the HC3 calculation can divide by 1 - h.
        base = model.fit(method="qr", use_t=False)
        leverage = OLSInfluence(base).hat_matrix_diag
        require(np.isfinite(leverage).all() and min(leverage) >= -1e-10
                and min(1 - leverage) > limits["minOneMinusLeverage"], "HC3_UNSTABLE")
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


def main():
    profile = load("/app/backend-profile.json")
    limits = profile["limits"]
    for key, val in [(resource.RLIMIT_AS, limits["addressSpaceBytes"]), (resource.RLIMIT_CPU, limits["cpuSeconds"]),
                     (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 0)]:
        resource.setrlimit(key, (val, val))
    sys.path.append("/runtime")
    try:
        identity = backend_identity(profile)
        if sys.argv[1:] == ["--probe"]:
            # Import the compiled solver and exercise HC3 on a non-exact control.
            from statsmodels.regression.linear_model import OLS
            controls = OLS([1., 2., 2., 4.], [[1., 0.], [1., 1.], [1., 2.], [1., 3.]], hasconst=True)
            result = controls.fit(method="qr", cov_type="HC3", use_t=False)
            require(abs(result.params[1] - 0.9) < 1e-12 and 0 < result.bse[1] < 1, "BACKEND_UNVERIFIED")
            reply = dict(status="ready", backend=identity, probe_slope=float(result.params[1]))
        else:
            reply = fit(profile, identity)
    except Rejected as error:
        reply = dict(status="error", code=str(error))
    except (ImportError, metadata.PackageNotFoundError, OSError):
        reply = dict(status="error", code="BACKEND_UNVERIFIED")
    except (ValueError, UnicodeError, OverflowError, RecursionError):
        reply = dict(status="error", code="INVALID_SCHEMA")
    except RuntimeWarning:
        reply = dict(status="error", code="BACKEND_WARNING")
    print(json.dumps(reply, ensure_ascii=True, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
