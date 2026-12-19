"""Create and read back audited trajectory assets from a registered GeoPackage snapshot."""
import csv
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import file_digest
import json
import math
from pathlib import Path
import re
import resource

from osgeo import gdal, ogr, osr

ARTIFACTS = ("prepared.gpkg", "segments.csv", "audit.csv", "qc.json")
FIELDS = ("point_id", "object_id", "segment_id", "observed_at_utc", "source_row_id", "quality_flags")
SEGMENT_HEADER = ("segment_id", "object_id", "first_observed_at", "last_observed_at", "observations", "break_reason")
AUDIT_HEADER = ("source_ordinal", "source_row_id", "object_id", "observed_at", "observed_at_utc",
                "point_id", "segment_id", "decision", "reason")
TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
                  r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])")
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
LIMITATIONS = [
    "Positions and sampling support come from the source.",
    "Gaps and single-point segments are retained. Derived distances and stops require separate analysis.",
]

class Refusal(Exception):
    """Stable failure code without source identifiers or coordinates."""

@dataclass(frozen=True)
class Observation:
    ordinal: int
    row: str
    object_id: str
    original_time: str
    micros: int
    x: float
    y: float
    attributes: tuple

    @property
    def time_utc(self):
        return (EPOCH + timedelta(microseconds=self.micros)).isoformat(timespec="microseconds").replace("+00:00","Z")

def utc_micros(value):
    if not isinstance(value,str) or not TIME.fullmatch(value) or value.endswith("-00:00"):
        raise Refusal("INVALID_TIME")
    try:
        delta = datetime.fromisoformat(value).astimezone(timezone.utc) - EPOCH
    except (ValueError, OverflowError):
        raise Refusal("INVALID_TIME") from None
    return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds

def open_gpkg(path):
    db = gdal.OpenEx(str(path),gdal.OF_VECTOR | gdal.OF_READONLY,
                     allowed_drivers=["GPKG"],open_options=["IMMUTABLE=YES"])
    if db is None:
        raise Refusal("INVALID_SCHEMA")
    return db

def read_source(dataset, max_rows):
    with open_gpkg("source.gpkg") as db:
        layer = db.GetLayerByName(dataset["layer"])
        if layer is None:
            raise Refusal("FIELD_NOT_ALLOWED")
        if layer.GetGeomType() != ogr.wkbPoint:
            raise Refusal("GEOMETRY_INVALID")
        spatial = layer.GetSpatialRef()
        expected = osr.SpatialReference()
        expected.ImportFromEPSG(dataset["epsg"])
        if spatial is None or not spatial.IsProjected() or spatial.GetLinearUnits() != 1:
            raise Refusal("CRS_UNSUPPORTED")
        spatial.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        expected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        if not spatial.IsSame(expected):
            raise Refusal("CRS_UNSUPPORTED")
        definition = layer.GetLayerDefn()
        roles = [dataset[field] for field in ("row_id","object_id","observed_at")]
        indices = [definition.GetFieldIndex(field) for field in roles]
        if (len(set(indices))!=3 or min(indices)<0 or definition.GetFieldCount()>64
            or any(definition.GetFieldDefn(i).GetType()!=ogr.OFTString
                   or definition.GetFieldDefn(i).GetName()!=field for i,field in zip(indices,roles,strict=True))):
            raise Refusal("FIELD_NOT_ALLOWED")
        compare_fields = [i for i in range(definition.GetFieldCount()) if i not in indices]
        rows, seen = [], set()
        xmin,ymin,xmax,ymax = dataset["bounds"]
        for ordinal, item in enumerate(layer,1):
            if ordinal > max_rows:
                raise Refusal("BUDGET_EXCEEDED")
            row,obj,observed_at = (item.GetField(i) for i in indices)
            if any(not value or len(value)>128 or not value[0].isalnum()
                   or any(not (ch.isalnum() or ch in "._:-") for ch in value) for value in (row,obj)):
                raise Refusal("INVALID_SCHEMA")
            if row in seen:
                raise Refusal("DUPLICATE_ROW_ID")
            seen.add(row)
            micros = utc_micros(observed_at)
            geom = item.GetGeometryRef()
            if geom is None or geom.GetGeometryType()!=ogr.wkbPoint or geom.IsEmpty():
                raise Refusal("GEOMETRY_INVALID")
            x,y = geom.GetX(),geom.GetY()
            if not math.isfinite(x) or not math.isfinite(y):
                raise Refusal("GEOMETRY_INVALID")
            if not (xmin<=x<=xmax and ymin<=y<=ymax):
                raise Refusal("CRS_UNSUPPORTED")
            attrs = tuple((item.IsFieldSetAndNotNull(i),item.GetField(i)) for i in compare_fields)
            rows.append(Observation(ordinal,row,obj,observed_at,micros,x,y,attrs))
        if not rows:
            raise Refusal("INVALID_SCHEMA")
        return rows,spatial.ExportToWkt()

def assemble(rows, job):
    ordered=sorted(rows,key=lambda r:(r.object_id,r.micros,r.row))
    gap=job["gap_micros"]
    allow_duplicates=job["request"]["duplicate_policy"]=="collapse_exact"
    points,segments,audit,objects=[],[],[],set()
    last=None
    current=None
    for row in ordered:
        same_object=last is not None and last.object_id==row.object_id
        delta=row.micros-last.micros if same_object else None
        equal=delta==0
        if equal:
            if not allow_duplicates or (row.x,row.y,row.attributes)!=(last.x,last.y,last.attributes):
                raise Refusal("DUPLICATE_TIMESTAMP_CONFLICT")
            values=points[-1]
            values["quality_flags"]="DUPLICATE_COLLAPSED"
        else:
            if delta is None or delta>gap:
                objects.add(row.object_id)
                if len(objects)>job["max_objects"] or len(segments)>=job["max_segments"]:
                    raise Refusal("BUDGET_EXCEEDED")
                current=[f"s{len(segments)+1:06d}",row.object_id,row.time_utc,row.time_utc,0,
                         "OBJECT_START" if delta is None else "GAP"]
                segments.append(current)
            current[3]=row.time_utc
            current[4]+=1
            values=dict(zip(FIELDS,(f"p{len(points)+1:06d}",row.object_id,current[0],row.time_utc,row.row,"NONE"),strict=True))
            values.update(x=row.x,y=row.y)
            points.append(values)
            last=row
        audit.append((row.ordinal,row.row,row.object_id,row.original_time,row.time_utc,values["point_id"],
                      values["segment_id"],"COLLAPSE" if equal else "KEEP",
                      "EXACT_DUPLICATE" if equal else "SOURCE_OBSERVATION"))
    summary=dict(input_rows=len(rows),points=len(points),objects=len(objects),segments=len(segments),
                 collapsed=len(rows)-len(points),singletons=sum(s[4]==1 for s in segments),
                 reordered=any(item.ordinal!=i for i,item in enumerate(ordered,1)))
    return points,segments,sorted(audit),summary

def write_outputs(path, points, segments, audit, wkt):
    spatial=osr.SpatialReference(wkt=wkt)
    with ogr.GetDriverByName("GPKG").CreateDataSource(str(path/"prepared.gpkg")) as db:
        layer=db.CreateLayer("prepared_points",spatial,ogr.wkbPoint,options=["SPATIAL_INDEX=NO"])
        for field in FIELDS:
            layer.CreateField(ogr.FieldDefn(field,ogr.OFTString))
        layer.StartTransaction()
        for row in points:
            feature=ogr.Feature(layer.GetLayerDefn())
            for field in FIELDS:
                feature.SetField(field,row[field])
            geom=ogr.Geometry(ogr.wkbPoint)
            geom.AddPoint_2D(row["x"],row["y"])
            feature.SetGeometry(geom)
            layer.CreateFeature(feature)
        layer.CommitTransaction()
    for filename,header,rows in (("segments.csv",SEGMENT_HEADER,segments),("audit.csv",AUDIT_HEADER,audit)):
        with (path/filename).open("w",encoding="utf-8",newline="") as stream:
            writer=csv.writer(stream,lineterminator="\n")
            writer.writerow(header)
            writer.writerows(rows)

def readback(path, points, segments, audit, wkt):
    with open_gpkg(path/"prepared.gpkg") as db:
        layer=db.GetLayerByName("prepared_points")
        if layer.GetFeatureCount()!=len(points) or not layer.GetSpatialRef().IsSame(osr.SpatialReference(wkt=wkt)):
            raise Refusal("QC_FAILED")
        for feature,row in zip(layer,points,strict=True):
            if feature.GetField("observed_at_utc")!=row["observed_at_utc"]:
                raise Refusal("TIMEZONE_ROUNDTRIP_FAILED")
            g=feature.GetGeometryRef()
            if (g.GetX(),g.GetY())!=(row["x"],row["y"]) or any(feature.GetField(k)!=row[k] for k in FIELDS):
                raise Refusal("QC_FAILED")
    for filename,header,expected in (("segments.csv",SEGMENT_HEADER,segments),("audit.csv",AUDIT_HEADER,audit)):
        with (path/filename).open(encoding="utf-8",newline="") as stream:
            reader=csv.reader(stream)
            if next(reader)!=list(header) or list(reader)!=[[str(v) for v in row] for row in expected]:
                raise Refusal("QC_FAILED")
    if len({row[1] for row in audit})!=len(audit) or sum(row[7]=="KEEP" for row in audit)!=len(points):
        raise Refusal("QC_FAILED")
    if sum(segment[4] for segment in segments)!=len(points):
        raise Refusal("QC_FAILED")

def identity(path):
    with path.open("rb") as stream:
        return dict(name=path.name,sha256=file_digest(stream,"sha256").hexdigest(),bytes=path.stat().st_size)

def write_json(path,data):
    path.write_text(json.dumps(data,indent=2,ensure_ascii=False)+"\n",encoding="utf-8")

def prepare(job):
    version=gdal.VersionInfo("RELEASE_NAME")
    if version!=job["gdal_version"]:
        raise Refusal("BACKEND_UNAVAILABLE")
    proj=".".join(str(f()) for f in (osr.GetPROJVersionMajor,osr.GetPROJVersionMinor,osr.GetPROJVersionMicro))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = 1024**3
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    cap=job["max_output_bytes"]
    resource.setrlimit(resource.RLIMIT_FSIZE,(cap,cap))
    gdal.UseExceptions()
    if identity(Path("source.gpkg"))["sha256"]!=job["source"]["sha256"]:
        raise Refusal("QC_FAILED")
    rows,srs=read_source(job["dataset"],job["max_rows"])
    points,segments,audit,summary=assemble(rows,job)
    out=Path("out")
    write_outputs(out,points,segments,audit,srs)
    readback(out,points,segments,audit,srs)
    qc=dict(status="PASS",readback=True,source_conservation=True,utc_microseconds_preserved=True)
    write_json(out/"qc.json",dict(qc,summary=summary))
    artifacts=[identity(out/name) for name in ARTIFACTS]
    write_json(out/"manifest.json",dict(schema_version="1",tool_id="trajectory.prepare",tool_version="0.1.0",
        **job["execution"], source=job["source"], field_mapping=job["request"]["fields"],
        duplicate_policy=job["request"]["duplicate_policy"],outlier_policy=job["request"]["outlier_policy"],
        gap_microseconds=job["gap_micros"],segment_extent="first_and_last_observed_instants",
        crs=dict(epsg=job["dataset"]["epsg"],wkt=srs,axis_order=["easting","northing"],unit="metre",
                 approved_bounds=job["dataset"]["bounds"]),
        budgets={key:job[key] for key in ("max_rows","max_objects","max_segments","max_output_bytes")},
        backend=dict(algorithm="utc-gap-v1",gdal=version,proj=proj),summary=summary,artifacts=artifacts,
        source_evidence="audit.csv",csv_null="empty_field",limitations=LIMITATIONS,scientific_status="UNVERIFIED"))
    artifacts.append(identity(out/"manifest.json"))
    if sum(item["bytes"] for item in artifacts)>cap:
        raise Refusal("BUDGET_EXCEEDED")
    return dict(status="ok",summary=summary,gdal=version,proj=proj,artifacts=artifacts)

if __name__=="__main__":
    try:
        result=prepare(json.loads(Path("job.json").read_text(encoding="utf-8")))
    except Refusal as error:
        result=dict(status="error",code=str(error))
    except MemoryError:
        result=dict(status="error",code="BUDGET_EXCEEDED")
    except (RuntimeError, OSError, ValueError, StopIteration):
        result=dict(status="error",code="QC_FAILED")
    print(json.dumps(result,separators=(",",":")))
