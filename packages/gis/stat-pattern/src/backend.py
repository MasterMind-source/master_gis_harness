"""Compute bounded polygon contiguity and global Moran's I with the pinned PySAL runtime."""
from contextlib import closing
from hashlib import sha256
from importlib.metadata import distributions
import json
import math
from pathlib import Path
import platform
import re
import resource
import sqlite3
import sys
import sysconfig
import warnings

PROFILE = Path(__file__).with_name("backend-profile.json")
LOCK = Path(__file__).with_name("requirements.cp314-linux-x86_64.lock")
DEPS = sysconfig.get_path("purelib") if sys.prefix != sys.base_prefix else "/deps"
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

def inspect_storage(request, cap):
    layer=request["layer"]
    value=request.get("value_field")
    id_field=request["id_field"]
    for name in [layer,id_field]+([] if value is None else [value]):
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}",name):
            refuse("validating","INVALID_INPUT")
    numeric_types={"TINYINT","SMALLINT","MEDIUMINT","INT","INTEGER","FLOAT","DOUBLE","REAL","NUMERIC","DECIMAL"}
    try:
        with closing(sqlite3.connect(Path(SOURCE).resolve().as_uri()+"?mode=ro&immutable=1",uri=True)) as db:
            db.execute("PRAGMA query_only=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            if db.execute("SELECT type FROM pragma_table_list WHERE schema='main' AND name=?",(layer,)).fetchall()!=[("table",)]:
                refuse("validating","INVALID_INPUT")
            srs=db.execute("""
                SELECT s.srs_id,s.organization,s.organization_coordsys_id,s.srs_name
                FROM gpkg_geometry_columns g JOIN gpkg_spatial_ref_sys s USING(srs_id)
                WHERE g.table_name=?
            """,(layer,)).fetchall()
            if len(srs)!=1:
                refuse("validating","INVALID_GEOMETRY")
            columns=dict(db.execute("SELECT name,type FROM pragma_table_xinfo(?, 'main') WHERE hidden=0",(layer,)))
            if id_field not in columns or (value is not None and columns.get(value,"").upper() not in numeric_types):
                refuse("validating","INVALID_INPUT")
            selected=f'typeof("{id_field}")'
            if value is not None:
                selected+=f""",typeof("{value}"),CASE WHEN typeof("{value}")='integer' THEN "{value}" END"""
            storage=db.execute(f'SELECT {selected} FROM main."{layer}" LIMIT ?',(cap+1,)).fetchall()
    except sqlite3.Error:
        refuse("validating","INVALID_INPUT")
    if len(storage)>cap:
        refuse("validating","RESOURCE_LIMIT")
    for id_type,*attr in storage:
        if id_type not in ("text","integer"):
            refuse("validating","INVALID_INPUT")
        if attr and (attr[0] not in ("real","integer","null") or attr[1] is not None and abs(attr[1])>2**53-1):
            refuse("validating","INVALID_INPUT")
    srs_id,organization,code,name=srs[0]
    if (srs_id<=0 or organization.upper()=="NONE" or name.casefold().startswith("undefined")
        or not re.fullmatch(r"[A-Za-z0-9_]{1,32}",organization) or code<=0):
        return len(storage),None
    return len(storage),f"{organization.upper()}:{code}"

def read_frame(job):
    import numpy as np
    import pyogrio
    import shapely

    request=job["request"]
    missing_policy=request.get("missing_policy","exclude")
    if missing_policy not in ("exclude","reject"):
        refuse("validating","INVALID_INPUT")
    storage_n,crs=inspect_storage(request,job["limits"]["max_features"])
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
    if not n or n!=storage_n or not set(selected).issubset(frame.columns):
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
    if missing_policy=="reject" and (source_geometry or excluded_value):
        refuse("validating","INVALID_GEOMETRY" if source_geometry else "INVALID_INPUT")
    polygons=geometry.iloc[positions].to_list()
    values=None if values is None else values[positions]
    return polygons,[ids[pos] for pos in positions],values,crs,n,source_geometry,excluded_value

def weight_graph(request,limits,polygons,ids,n,bad_geo,bad_value):
    import numpy as np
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
    sparse=matrix.sparse
    degree_counts=sparse.getnnz(axis=1).tolist()
    expected_s0=len(ids)-degree_counts.count(0) if request["row_standardize"] else edges
    expected_sums=[1 if degree else 0 for degree in degrees] if request["row_standardize"] else degrees
    if (degree_counts!=degrees or sparse.nnz!=edges or not math.isclose(matrix.s0,expected_s0,rel_tol=1e-12)
        or any(not math.isclose(float(value),expected,rel_tol=1e-12)
               for value,expected in zip(np.asarray(sparse.sum(axis=1)).reshape(-1),expected_sums,strict=True))):
        refuse("qc","QC_FAILED")
    for i,(_,neighbors) in enumerate(adjacency):
        row=sparse.data[sparse.indptr[i]:sparse.indptr[i+1]]
        expected=1/len(neighbors) if request["row_standardize"] and neighbors else 1
        if not all(math.isclose(float(weight),expected,rel_tol=1e-12) for weight in row):
            refuse("qc","QC_FAILED")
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
    centered=scaled-np.mean(scaled)
    energy=float(centered@centered)
    if not math.isfinite(energy) or energy<=0:
        refuse("analyzing","CONSTANT_FIELD")
    reference=stats["effective_n"]*float(centered@(matrix.sparse@centered))/(stats["s0"]*energy)
    if not math.isclose(reference,float(metric.I),rel_tol=1e-12,abs_tol=1e-14):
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
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = 2*1024**3
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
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
