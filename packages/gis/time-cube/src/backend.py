"""Write and verify bounded fixed-UTC NetCDF cubes from aligned GeoTIFF snapshots."""
from datetime import datetime,timedelta,timezone
from hashlib import file_digest,sha256
from importlib.metadata import distributions
from pathlib import Path
import errno
import json
import math
import os
import platform
import re
import resource
import signal
import sys
import sysconfig

DEPS = sysconfig.get_path("purelib") if sys.prefix != sys.base_prefix else "/deps"
PROFILE=Path(__file__).with_name("backend-profile.json")
LOCK=Path(__file__).with_name("requirements.cp314-linux-x86_64.lock")
EPOCH=datetime(1970,1,1,tzinfo=timezone.utc)
TIME=re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
                r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])")
CF_TIME="microseconds since 1970-01-01 00:00:00 +00:00"
COUNTS=("n_total","n_valid","n_excluded_qa","n_nodata")
LIMITATIONS=[
    "Mean weights eligible observations equally. It does not represent a duration-weighted mean.",
    "Results depend on the source measurements and supplied QA masks. Empty bins remain unsupported.",
]

class Refusal(Exception):
    """Stable worker failure without source paths."""

def verify_backend():
    profile=json.loads(PROFILE.read_text(encoding="utf-8"))
    installed={re.sub(r"[-_.]+","-",item.metadata["Name"]).lower():item.version
               for item in distributions(path=[DEPS])}
    abi=f"{sys.version_info.major}.{sys.version_info.minor}"
    if (installed!=profile["packages"] or abi!=profile["python"]
        or sha256(LOCK.read_bytes()).hexdigest()!=profile["lock_sha256"]
        or f"{sys.platform}-{platform.machine()}"!=profile["platform"]):
        raise Refusal("BACKEND_UNAVAILABLE")
    # Rasterio and pyproj ship databases matching their own PROJ versions.
    os.environ.pop("PROJ_DATA",None)
    sys.path.insert(0,DEPS)
    return profile

def micros(value):
    if not isinstance(value,str) or not TIME.fullmatch(value) or value.endswith("-00:00"):
        raise Refusal("INVALID_TIME")
    try:
        delta=datetime.fromisoformat(value).astimezone(timezone.utc)-EPOCH
    except (ValueError,OverflowError):
        raise Refusal("INVALID_TIME") from None
    return (delta.days*86400+delta.seconds)*1_000_000+delta.microseconds

def utc(value):
    return (EPOCH+timedelta(microseconds=value)).isoformat(timespec="microseconds").replace("+00:00","Z")

def timeline(job):
    request=job["request"]
    window=request["window"]
    start,end=micros(window["start"]),micros(window["end"])
    seconds=window["step_seconds"]
    if type(seconds) is not int or not 1<=seconds<=31_622_400:
        raise Refusal("INVALID_INTERVAL")
    step=seconds*1_000_000
    if end<=start or (end-start)%step:
        raise Refusal("INVALID_INTERVAL")
    count=(end-start)//step
    if count>job["limits"]["max_bins"]:
        raise Refusal("BUDGET_EXCEEDED")
    bins=[[] for _ in range(count)]
    used=set()
    for index,obs in enumerate(job["observations"]):
        instant=micros(obs["acquired_at"])
        if instant!=micros(obs["registered_at"]):
            raise Refusal("INVALID_TIME")
        if instant in used:
            raise Refusal("DUPLICATE_TIMESTAMP")
        used.add(instant)
        if not start<=instant<end:
            raise Refusal("INVALID_INTERVAL")
        bins[(instant-start)//step].append((instant,index,obs))
    for group in bins:
        group.sort(key=lambda row:row[0])
    return bins,start,end,step

def identity(path):
    with path.open("rb") as stream:
        return dict(name=path.name,sha256=file_digest(stream,"sha256").hexdigest(),bytes=path.stat().st_size)

def grid_of(dataset):
    affine=tuple(dataset.transform.to_gdal())
    if (not all(map(math.isfinite,affine)) or affine[1]<=0 or affine[5]>=0 or affine[2]!=0 or affine[4]!=0
        or dataset.tags().get("AREA_OR_POINT","Area")!="Area"):
        raise Refusal("GRID_MISMATCH")
    if dataset.crs is None:
        raise Refusal("CRS_UNSUPPORTED")
    wkt=dataset.crs.to_wkt(version="WKT2_2019")
    if not wkt or len(wkt)>16384:
        raise Refusal("CRS_UNSUPPORTED")
    return dict(width=dataset.width,height=dataset.height,wkt=wkt,affine=list(affine),pixel_support="Area")

def open_tiff(path):
    import rasterio
    try:
        return rasterio.open(path,mode="r",driver="GTiff",sharing=False)
    except rasterio.errors.RasterioError:
        raise Refusal("INVALID_SCHEMA") from None

def metadata(job,bins):
    request=job["request"]
    limits=job["limits"]
    base=None
    scale_offset=None
    for group in bins:
        for _,index,obs in group:
            if obs["unit"]!=request["unit"] or obs["measurement_kind"]!=request["measurement_kind"]:
                raise Refusal("UNIT_INCOMPATIBLE")
            if (identity(Path(f"data-{index}.tif"))["sha256"]!=obs["input_sha256"]
                    or identity(Path(f"qa-{index}.tif"))["sha256"]!=obs["qa_sha256"]):
                raise Refusal("INPUT_CHANGED")
            with open_tiff(f"data-{index}.tif") as data, open_tiff(f"qa-{index}.tif") as qa:
                grid=grid_of(data)
                if grid_of(qa)!=grid or base is not None and grid!=base:
                    raise Refusal("GRID_MISMATCH")
                if qa.count!=1 or qa.dtypes[0]!="uint8" or qa.nodata is not None:
                    raise Refusal("QA_REQUIRED")
                band=obs["band"]
                if band>data.count or data.dtypes[band-1] not in {
                    "uint8","int8","uint16","int16","uint32","int32","float32","float64"
                }:
                    raise Refusal("FIELD_NOT_ALLOWED")
                if data.units[band-1] not in (None,"",obs["unit"]):
                    raise Refusal("UNIT_INCOMPATIBLE")
                current=(data.scales[band-1],data.offsets[band-1])
                if (not all(map(math.isfinite,current)) or current[0]<=0
                    or scale_offset is not None and current!=scale_offset):
                    raise Refusal("UNIT_INCOMPATIBLE")
                if base is None:
                    base=grid
                    scale_offset=current
                    cells=grid["width"]*grid["height"]
                    if (not cells or cells>limits["max_cells"] or cells*len(job["observations"])>limits["max_cell_observations"]
                        or cells*len(bins)>limits["max_output_cells"]):
                        raise Refusal("BUDGET_EXCEEDED")
    if base is None:
        raise Refusal("INVALID_SCHEMA")
    base["sha256"]=sha256(encode(base).encode()).hexdigest()
    return base,scale_offset

def sample(index,observation,scale,offset):
    import numpy as np
    with open_tiff(f"data-{index}.tif") as src, open_tiff(f"qa-{index}.tif") as mask:
        band=observation["band"]
        raw=src.read(band)
        nodata=src.nodatavals[band-1]
        source_valid=(src.read_masks(band)!=0)&np.isfinite(raw)
        if nodata is not None and math.isfinite(nodata):
            source_valid &= raw!=nodata
        qa=mask.read(1)
        if not np.all((qa==0)|(qa==1)) or not np.all(mask.read_masks(1)!=0):
            raise Refusal("QA_REQUIRED")
    eligible=source_valid&(qa==1)
    with np.errstate(over="ignore",invalid="ignore"):
        physical=raw.astype(np.float64)*scale+offset
    if not np.isfinite(physical[source_valid]).all():
        raise Refusal("UNIT_INCOMPATIBLE")
    return np.where(eligible,physical,np.nan), source_valid, eligible

def reduce_bins(job,bins,grid,scale_offset):
    import numpy as np

    req=job["request"]
    shape=(len(bins),grid["height"],grid["width"])
    counts={name:np.zeros(shape,dtype=np.int32) for name in COUNTS}
    out=np.full(shape,np.nan,dtype=np.float64)
    for b,group in enumerate(bins):
        if not group:
            continue
        totals,valid,qa,nodata=(counts[name][b] for name in COUNTS)
        totals.fill(len(group))
        average=np.zeros(shape[1:],dtype=np.float64) if req["operation"]=="mean" else None
        for _,index,observation in group:
            values,source_valid,eligible=sample(index,observation,*scale_offset)
            valid+=eligible
            nodata+=~source_valid
            qa+=source_valid & ~eligible
            if average is not None:
                old=average[eligible]
                current=values[eligible]
                n=valid[eligible]
                same_sign=np.signbit(old)==np.signbit(current)
                merged=np.empty_like(old)
                merged[same_sign]=old[same_sign]+(current[same_sign]-old[same_sign])/n[same_sign]
                differing=~same_sign
                merged[differing]=old[differing]*(1-1/n[differing])+current[differing]/n[differing]
                average[eligible]=merged
        stat=valid if average is None else average
        supported=valid>=req["min_valid"]
        if not np.isfinite(stat[supported]).all():
            raise Refusal("QC_FAILED")
        out[b]=np.where(supported,stat,np.nan)
    if not np.array_equal(counts["n_total"],counts["n_valid"]+counts["n_excluded_qa"]+counts["n_nodata"]):
        raise Refusal("QC_FAILED")
    return out,counts

def write_cube(path,req,grid,variable,unit,start,step,out,counts):
    import numpy as np
    from pyproj import CRS
    import xarray as xr

    wkt=grid["wkt"]
    crs=CRS.from_wkt(wkt)
    cf=crs.to_cf()
    if crs.is_geographic:
        xy=(dict(standard_name="longitude",units="degrees_east",axis="X"),
            dict(standard_name="latitude",units="degrees_north",axis="Y"))
    elif crs.is_projected and all(axis.unit_name=="metre" for axis in crs.axis_info[:2]):
        xy=(dict(standard_name="projection_x_coordinate",units="m",axis="X"),
            dict(standard_name="projection_y_coordinate",units="m",axis="Y"))
    else:
        raise Refusal("CRS_UNSUPPORTED")
    if "grid_mapping_name" not in cf:
        raise Refusal("CRS_UNSUPPORTED")
    cf.update(spatial_ref=wkt,crs_wkt=wkt,GeoTransform=" ".join(map(str,grid["affine"])))
    x0,dx,_,y0,_,dy=grid["affine"]
    time=np.arange(out.shape[0],dtype=np.int64)*step+start
    bounds=np.column_stack((time,time+step))
    x=x0+(np.arange(grid["width"])+0.5)*dx
    y=y0+(np.arange(grid["height"])+0.5)*dy
    geo_dims=("time","y","x")
    variables={name:(geo_dims,data,dict(units="1",grid_mapping="crs")) for name,data in counts.items()}
    variables.update(
        value=(geo_dims,out,dict(units=unit,grid_mapping="crs",long_name=f"{req['operation']} of eligible {variable}")),
        time_bounds=(("time","bounds"),bounds),
        crs=((),np.int32(0),cf),
    )
    dataset=xr.Dataset(
        variables,coords=dict(
            time=("time",time,dict(units=CF_TIME,calendar="proleptic_gregorian",bounds="time_bounds",axis="T")),
            x=("x",x,xy[0]),y=("y",y,xy[1]),
        ),attrs=dict(Conventions="CF-1.9",interval="[start,end)",observation_variable=variable,min_valid=req["min_valid"]),
    )
    encoding={name:dict(zlib=True,complevel=3,_FillValue=None) for name in COUNTS}
    encoding["value"]=dict(zlib=True,complevel=3,_FillValue=float("nan"))
    for name in ("time","time_bounds","x","y","crs"):
        encoding[name]=dict(_FillValue=None)
    dataset.to_netcdf(path,engine="netcdf4",format="NETCDF4",encoding=encoding)
    dataset.close()
    return time,bounds,x,y

def check_cube(path,grid,coords,values,counts,minimum,unit,operation):
    import netCDF4
    import numpy as np

    time,bounds,x,y=coords
    with netCDF4.Dataset(path,mode="r") as ds:
        ds.set_auto_maskandscale(False)
        dimensions=("time","y","x")
        if (set(ds.dimensions)!={"time","bounds","y","x"} or len(ds.dimensions["bounds"])!=2
            or set(ds.variables)!={"time","time_bounds","x","y","value","crs",*COUNTS}
            or ds.Conventions!="CF-1.9" or ds.interval!="[start,end)" or ds.min_valid!=minimum
            or ds["value"].dimensions!=dimensions or ds["value"].units!=unit
            or ds["value"].grid_mapping!="crs" or ds["value"].dtype!=np.dtype("float64")
            or not np.isnan(ds["value"]._FillValue) or ds["crs"].crs_wkt!=grid["wkt"]
            or ds["crs"].GeoTransform!=" ".join(map(str,grid["affine"]))
            or ds["time"].bounds!="time_bounds" or ds["time"].calendar!="proleptic_gregorian"
            or ds["time"].units!=CF_TIME or ds["time"].dtype!=np.dtype("int64")
            or ds["time_bounds"].dimensions!=("time","bounds")):
            raise Refusal("QC_FAILED")
        if not all(np.array_equal(ds[name][:],data) for name,data in zip(("time","time_bounds","x","y"),coords,strict=True)):
            raise Refusal("QC_FAILED")
        totals={name:0 for name in COUNTS}
        unsupported=0
        for name in COUNTS:
            if ds[name].dimensions!=dimensions or ds[name].dtype!=np.dtype("int32") or ds[name].units!="1":
                raise Refusal("QC_FAILED")
        for b in range(len(time)):
            actual={name:ds[name][b] for name in COUNTS}
            if not all(np.array_equal(data,counts[name][b]) for name,data in actual.items()):
                raise Refusal("QC_FAILED")
            measured=ds["value"][b]
            nodata=actual["n_valid"]<minimum
            if (not np.array_equal(measured,values[b],equal_nan=True) or not np.array_equal(np.isnan(measured),nodata)
                or (operation=="count" and not np.array_equal(measured[~nodata],actual["n_valid"][~nodata]))):
                raise Refusal("QC_FAILED")
            for name,data in actual.items():
                totals[name]+=int(data.sum(dtype=np.int64))
            unsupported+=int(np.count_nonzero(nodata))
        return totals,unsupported


def write_qa(path,grid,counts):
    """Store each bin's support counts in NetCDF order, including zero support."""
    import numpy as np
    import rasterio

    transform=rasterio.Affine.from_gdal(*grid["affine"])
    crs=rasterio.crs.CRS.from_wkt(grid["wkt"])
    bands=[(f"{name}_{i}",counts[name][i]) for i in range(len(counts["n_valid"])) for name in COUNTS]
    with rasterio.open(path,"w",driver="GTiff",width=grid["width"],height=grid["height"],
                       count=len(bands),dtype="uint16",transform=transform,crs=crs,compress="deflate") as dst:
        for index,(name,data) in enumerate(bands,1):
            dst.write(data,index)
            dst.set_band_description(index,name)
    with open_tiff(path) as src:
        if src.crs!=crs or src.transform!=transform or src.count!=len(bands) or src.nodata is not None:
            raise Refusal("QC_FAILED")
        for index,(name,data) in enumerate(bands,1):
            if src.descriptions[index-1]!=name or not np.array_equal(src.read(index),data):
                raise Refusal("QC_FAILED")

def encode(value):
    return json.dumps(value,separators=(",",":"),allow_nan=False,ensure_ascii=False)

def write_json(path,value):
    path.write_text(json.dumps(value,indent=2,allow_nan=False,ensure_ascii=False)+"\n",encoding="utf-8")

def execute(job,profile):
    import netCDF4
    import numpy as np
    import pyproj
    import rasterio

    req=job["request"]
    cap=job["limits"]["max_output_bytes"]
    signal.signal(signal.SIGXFSZ,signal.SIG_IGN)
    resource.setrlimit(resource.RLIMIT_FSIZE,(cap,cap))
    bins,start,end,step=timeline(job)
    with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",GDAL_PAM_ENABLED="NO",PROJ_NETWORK="OFF"):
        grid,scaling=metadata(job,bins)
        values,counts=reduce_bins(job,bins,grid,scaling)
        write_qa(Path("out/qa.tif"),grid,counts)
    axis=dict(start_utc=utc(start),end_utc=utc(end),step_seconds=step//1_000_000,bins=len(bins))
    outfile=Path("out/cube.nc")
    variable=job["observations"][0]["variable"]
    unit="1" if req["operation"]=="count" else req["unit"]
    coords=write_cube(outfile,req,grid,variable,unit,start,step,values,counts)
    total,unsupported=check_cube(outfile,grid,coords,values,counts,req["min_valid"],unit,req["operation"])
    if total["n_total"]!=grid["width"]*grid["height"]*len(job["observations"]):
        raise Refusal("QC_FAILED")
    summary=dict(observations=len(job["observations"]),bins=len(bins),empty_bins=sum(not group for group in bins),
                 output_cells=values.size,unsupported_cells=unsupported,**total)
    packages=profile["packages"]
    backend={name:packages[name] for name in ("xarray","rasterio","netcdf4","numpy")}
    backend.update(gdal=rasterio.__gdal_version__,proj=pyproj.proj_version_str,lock_sha256=profile["lock_sha256"])
    qc=dict(status="PASS",readback=True,shape_axes_verified=True,sample_counts_conserved=True,
            insufficient_as_nodata=True,summary=summary)
    write_json(Path("out/qc.json"),qc)
    artifacts=[identity(outfile),identity(Path("out/qa.tif")),identity(Path("out/qc.json"))]
    lineage=[dict(obs,acquired_at_utc=utc(time),bin_index=b) for b,group in enumerate(bins) for time,_,obs in group]
    manifest=Path("out/manifest.json")
    write_json(manifest,dict(
        schema_version="1",tool_id="cube.aggregate_rasters",tool_version="0.1.0",**job["execution"],
        **({"decodedSources": job["decodedSources"]} if "decodedSources" in job else {}),
        inputs=lineage,grid_identity=grid,time_axis=axis,interval="[start,end)",count_precedence=["source_nodata","qa_excluded","valid"],
        operation=req["operation"],min_valid=req["min_valid"],measurement_kind=req["measurement_kind"],variable=variable,
        source_unit=req["unit"],unit=unit,scale=scaling[0],offset=scaling[1],limits=job["limits"],
        backend=backend,summary=summary,artifacts=artifacts,scientific_status="UNVERIFIED",limitations=LIMITATIONS,
    ))
    artifacts.append(identity(manifest))
    if sum(item["bytes"] for item in artifacts)>cap:
        raise Refusal("BUDGET_EXCEEDED")
    return dict(status="ok",grid=grid,axis=axis,summary=summary,backend=backend,artifacts=artifacts,variable=variable,unit=unit)

if __name__=="__main__":
    try:
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = 2*1024**3
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
        profile=verify_backend()
        if sys.argv[1:]==["--probe"]:
            result=dict(status="ready",lock_sha256=profile["lock_sha256"])
        else:
            result=execute(json.loads(Path("job.json").read_text(encoding="utf-8")),profile)
    except Refusal as error:
        result=dict(status="error",code=str(error))
    except ImportError:
        result=dict(status="error",code="BACKEND_UNAVAILABLE")
    except MemoryError:
        result=dict(status="error",code="BUDGET_EXCEEDED")
    except OSError as error:
        result=dict(status="error",code="BUDGET_EXCEEDED" if error.errno==errno.EFBIG else "QC_FAILED")
    except (RuntimeError,ValueError,OverflowError,KeyError,AttributeError):
        result=dict(status="error",code="QC_FAILED")
    print(encode(result))
