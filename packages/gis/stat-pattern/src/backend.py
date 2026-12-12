"""Compute bounded polygon contiguity and global Moran's I with the pinned PySAL runtime."""
from hashlib import sha256
from importlib.metadata import distributions
import json
import math
from pathlib import Path
import platform
import re
import resource
import sys
import warnings

PROFILE = Path(__file__).with_name("backend-profile.json")
LOCK = Path(__file__).with_name("requirements.cp314-linux-x86_64.lock")
DEPS = "/deps"
SOURCE = "source.gpkg"

class Refusal(Exception):
    """Phase and stable failure code carried to the native tool result."""
    def __init__(self, phase, code):
        super().__init__(code)
        self.phase = phase
        self.code = code

def refuse(phase,code):
    raise Refusal(phase,code)

def verify_backend():
    profile = json.loads(PROFILE.read_text())
    lock_hash = sha256(LOCK.read_bytes()).hexdigest()
    installed = {
        re.sub(r"[-_.]+", "-", item.metadata["Name"]).lower(): item.version
        for item in distributions(path=[DEPS])
    }
    abi = f"{sys.version_info.major}.{sys.version_info.minor}"
    if (installed != profile["packages"] or abi != profile["python"]
        or lock_hash != profile["lock_sha256"] or f"{sys.platform}-{platform.machine()}" != profile["platform"]):
        refuse("validating","DEPENDENCY_UNAVAILABLE")
    sys.path.insert(0,DEPS)
    return profile

def read_frame(job):
    import numpy as np
    import pyogrio
    import shapely

    request=job["request"]
    selected=[request["id_field"]]
    field=request.get("value_field")
    if field is not None:
        selected.append(field)
    try:
        frame=pyogrio.read_dataframe(SOURCE,layer=request["layer"],columns=selected,
                                      max_features=job["limits"]["max_features"]+1,IMMUTABLE="YES")
    except (RuntimeError,ValueError,pyogrio.errors.DataLayerError,pyogrio.errors.DataSourceError):
        refuse("validating","INVALID_INPUT")
    n=len(frame)
    if n>job["limits"]["max_features"]:
        refuse("validating","RESOURCE_LIMIT")
    try:
        geometry=frame.geometry
    except AttributeError:
        refuse("validating","INVALID_GEOMETRY")
    if not n or not set(selected).issubset(frame.columns):
        refuse("validating","INVALID_INPUT")
    ids=[]
    for value in frame[request["id_field"]]:
        if isinstance(value,(int,np.integer)) and not isinstance(value,bool):
            value=str(value)
        if not isinstance(value,str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}",value):
            refuse("validating","INVALID_INPUT")
        ids.append(value)
    if len(set(ids))!=len(ids):
        refuse("validating","INVALID_INPUT")
    # Polygon validity and numeric completeness are evaluated before constructing the graph.
    valid_geometry=(~geometry.is_empty & geometry.is_valid & geometry.geom_type.isin(["Polygon","MultiPolygon"])
                    & ~shapely.has_z(geometry.array) & ~shapely.has_m(geometry.array))
    source_geometry=int((~valid_geometry).sum())
    if field is not None:
        if frame[field].dtype.kind not in "iuf":
            refuse("validating","INVALID_INPUT")
        if frame[field].dtype.kind in "iu" and any(abs(int(value))>2**53-1 for value in frame[field].dropna()):
            refuse("validating","INVALID_INPUT")
        values=frame[field].to_numpy(dtype=np.float64,na_value=np.nan)
        valid_value=np.isfinite(values)
    else:
        values=None
        valid_value=np.ones(n,dtype=bool)
    excluded_value=int((valid_geometry.to_numpy() & ~valid_value).sum())
    positions=sorted(np.flatnonzero(valid_geometry.to_numpy() & valid_value),key=lambda pos:ids[pos])
    if not positions:
        refuse("validating","INVALID_GEOMETRY" if source_geometry==n else "INSUFFICIENT_SAMPLE")
    polygons=geometry.iloc[positions].to_list()
    values=None if values is None else values[positions]
    authority=None if frame.crs is None else frame.crs.to_authority()
    crs=None if authority is None else ":".join(authority)
    return polygons,[ids[pos] for pos in positions],values,crs,n,source_geometry,excluded_value

def weight_graph(request,limits,polygons,ids,n,bad_geo,bad_value):
    import shapely
    from libpysal.weights import Queen,Rook

    if int(shapely.get_num_coordinates(polygons).sum())>limits["max_vertices"]:
        refuse("weights","RESOURCE_LIMIT")
    method=request["method"]
    engine={"queen":Queen,"rook":Rook}[method]
    with warnings.catch_warnings():
        warnings.simplefilter("ignore",UserWarning)
        matrix=engine.from_iterable(polygons,ids=ids,silence_warnings=True)
    matrix.id_order=ids
    matrix.transform="R" if request["row_standardize"] else "B"
    adjacency=[[key,sorted(matrix.neighbors[key])] for key in ids]
    degrees=[len(neighbors) for _,neighbors in adjacency]
    edges=sum(degrees)
    if edges>limits["max_edges"]:
        refuse("weights","RESOURCE_LIMIT")
    neighbor_sets={key:set(values) for key,values in adjacency}
    symmetry=all(all(neighbor in neighbor_sets and neighbor!=key and key in neighbor_sets[neighbor]
                     for neighbor in neighbors) and len(neighbors)==len(neighbor_sets[key])
                 for key,neighbors in adjacency)
    if not symmetry:
        refuse("weights","WEIGHTS_INVALID")
    islands=sorted(key for key,neighbors in adjacency if not neighbors)
    if islands!=sorted(matrix.islands) or not math.isfinite(matrix.s0):
        refuse("qc","QC_FAILED")
    payload=dict(method=method,row_standardize=request["row_standardize"],adjacency=adjacency)
    stats=dict(method=method,row_standardize=request["row_standardize"],input_n=n,effective_n=len(ids),
               excluded_geometry=bad_geo,excluded_value=bad_value,islands=len(islands),island_sample=islands[:16],
               components=int(matrix.n_components),directed_edges=edges,degree_min=min(degrees),degree_max=max(degrees),
               degree_mean=edges/len(ids),symmetric_graph=symmetry,symmetric_weights=not bool(matrix.asymmetries),
               s0=float(matrix.s0),sha256=sha256(encode(payload).encode()).hexdigest())
    return matrix,stats

def moran(request,limits,matrix,stats,values):
    import numpy as np
    from esda import Moran

    if stats["islands"]:
        refuse("analyzing","ISLANDS_PRESENT")
    if stats["effective_n"]<4:
        refuse("analyzing","INSUFFICIENT_SAMPLE")
    if values.max()==values.min():
        refuse("analyzing","CONSTANT_FIELD")
    permutations=request["permutations"]
    if (permutations>limits["max_permutations"] or
        stats["directed_edges"]*permutations>limits["max_edge_traversals"]):
        refuse("analyzing","RESOURCE_LIMIT")
    # An affine rescaling preserves Moran's statistic and bounds intermediates for finite values.
    scaled=values/np.max(np.abs(values))
    if scaled.max()==scaled.min():
        refuse("analyzing","CONSTANT_FIELD")
    np.random.seed(request["seed"])
    with np.errstate(invalid="ignore",divide="ignore",over="ignore"):
        metric=Moran(scaled,matrix,transformation="r" if request["row_standardize"] else "b",
                     permutations=permutations,two_tailed=True)
    if not (math.isfinite(metric.I) and math.isfinite(metric.EI) and len(metric.sim)==permutations
            and np.isfinite(metric.sim).all()):
        refuse("qc","QC_FAILED")
    observed=float(metric.I)
    expected=float(metric.EI)
    tolerance=32*np.finfo(np.float64).eps*max(1.0,abs(observed),abs(expected))
    # ESDA's smaller-tail p_sim is not the two-sided absolute-deviation decision used here.
    extreme=int(np.count_nonzero(np.abs(metric.sim-expected)+tolerance>=abs(observed-expected)))
    variance=float(metric.VI_rand)
    return dict(statistic="moran_global",I=observed,expected_I=expected,
                variance_randomization=variance if math.isfinite(variance) and variance>=0 else None,
                p_value=(extreme+1)/(permutations+1),permutations=permutations,extreme=extreme,
                seed=request["seed"],tie_tolerance=float(tolerance),alternative="two_sided_abs_from_expected",
                multiple_testing="none")

def encode(value):
    return json.dumps(value,separators=(",",":"),ensure_ascii=False,allow_nan=False)

def execute(job):
    profile=verify_backend()
    import pyogrio
    import shapely

    request=job["request"]
    polygons,ids,values,crs,n,bad_geo,bad_value=read_frame(job)
    matrix,stats=weight_graph(request,job["limits"],polygons,ids,n,bad_geo,bad_value)
    analysis=None if values is None else moran(request,job["limits"],matrix,stats,values)
    packages=profile["packages"]
    versions={name:packages[name] for name in ("esda","libpysal","numpy","scipy","pyogrio")}
    versions.update(gdal=pyogrio.__gdal_version_string__,geos=shapely.geos_version_string,lock_sha256=profile["lock_sha256"])
    return dict(status="ok",weights=stats,analysis=analysis,crs=crs,backend=versions)

if __name__=="__main__":
    try:
        resource.setrlimit(resource.RLIMIT_AS,(2*1024**3,2*1024**3))
        if sys.argv[1:]==["--probe"]:
            result=dict(status="ready",lock_sha256=verify_backend()["lock_sha256"])
        else:
            result=execute(json.loads(Path("job.json").read_text(encoding="utf-8")))
    except Refusal as error:
        result=dict(status="error",phase=error.phase,code=error.code)
    except ImportError:
        result=dict(status="error",phase="validating",code="DEPENDENCY_UNAVAILABLE")
    except MemoryError:
        result=dict(status="error",phase="validating",code="RESOURCE_LIMIT")
    except (RuntimeError,ValueError,OSError):
        result=dict(status="error",phase="qc",code="QC_FAILED")
    print(encode(result))
