"""Fixed temporal query templates for one read-only SQLite snapshot."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import math
from pathlib import Path
import re
import resource
import sqlite3

RFC3339 = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
    r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
PREDICATE = {
    "timestamp_in_window": "ts >= :start AND ts < :end",
    "validity_overlaps": "ts < :end AND (until IS NULL OR until > :start)",
    "validity_contains_window": "ts <= :start AND (until IS NULL OR until >= :end)",
}
TEXT_TIME = {"TEXT", "DATETIME", "TIMESTAMP"}
SCALARS = TEXT_TIME | {"INTEGER", "REAL", "DOUBLE", "FLOAT", "NUMERIC"}

class Refusal(Exception):
    """Stable failure identity. The host supplies the public diagnostic."""

def parse_time(value):
    if (not isinstance(value, str) or not RFC3339.fullmatch(value) or value.endswith("-00:00")):
        raise Refusal("INVALID_TIME")
    try:
        delta = datetime.fromisoformat(value).astimezone(timezone.utc) - EPOCH
    except (ValueError, OverflowError):
        raise Refusal("INVALID_TIME") from None
    return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds

def format_time(value):
    return (EPOCH + timedelta(microseconds=value)).isoformat(timespec="microseconds").replace("+00:00", "Z")

def identifier(value):
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,62}", value):
        raise Refusal("INVALID_SCHEMA")
    return f'"{value}"'

def checked_columns(db, dataset, request):
    table = dataset["table"]
    tables = db.execute(
        "SELECT type FROM pragma_table_list WHERE schema='main' AND name=?", (table,)
    ).fetchall()
    if tables != [("table",)]:
        raise Refusal("INVALID_SCHEMA")
    names = {
        row[0]: (row[1].strip().upper(), row[2], row[3])
        for row in db.execute(
            'SELECT name,type,pk,hidden FROM pragma_table_xinfo(?,\'main\')', (table,)
        )
    }
    key = dataset["primaryKey"]
    if names.get(key) != ("INTEGER", 1, 0) or sum(bool(info[1]) for info in names.values()) != 1:
        raise Refusal("INVALID_SCHEMA")

    # SQLite rowid tables can have an INTEGER PRIMARY KEY DESC column with a separate
    # index. Reject non-rowid primary keys to keep the sort key unique and non-null.
    if db.execute("SELECT 1 FROM pragma_index_list(?) WHERE origin='pk'", (table,)).fetchone():
        raise Refusal("INVALID_SCHEMA")

    timestamps = [request["time_field"]] if request["time_field"] else list(request["validity_fields"].values())
    for field in timestamps:
        if field not in names or names[field][0] not in TEXT_TIME or names[field][2]:
            raise Refusal("FIELD_NOT_ALLOWED")
    for field in dataset["returnFields"]:
        if field not in names or names[field][0] not in SCALARS or names[field][2]:
            raise Refusal("FIELD_NOT_ALLOWED")

def scalar(value, budget):
    if value is None:
        return value
    if isinstance(value, str):
        if len(value.encode("utf-8")) > budget:
            raise Refusal("QUERY_LIMIT_EXCEEDED")
        return value
    if isinstance(value, int):
        return value if abs(value) <= 2**53 - 1 else str(value)
    if isinstance(value, float) and math.isfinite(value):
        return value
    raise Refusal("INVALID_SCHEMA")

def query(db, job):
    req, dataset = job["request"], job["dataset"]
    start, end = (parse_time(req["window"][key]) for key in ("start", "end"))
    if start >= end:
        raise Refusal("INVALID_INTERVAL")
    checked_columns(db, dataset, req)
    table, key = identifier(dataset["table"]), identifier(dataset["primaryKey"])
    projected = dataset["returnFields"]
    scan = db.execute(f"SELECT count(*) FROM (SELECT 1 FROM main.{table} LIMIT ?)", (job["maxRows"] + 1,)).fetchone()[0]
    if scan > job["maxRows"]:
        raise Refusal("QUERY_LIMIT_EXCEEDED")

    failure = None

    def normalized(value):
        nonlocal failure
        try:
            return parse_time(value)
        except Refusal as error:
            failure = str(error)
            raise

    def ending(start_value, end_value):
        nonlocal failure
        if end_value is None:
            if dataset["allowOpenEnd"]:
                return None
            failure = "TEMPORAL_SEMANTICS_UNKNOWN"
            raise Refusal(failure)
        finish = normalized(end_value)
        if normalized(start_value) >= finish:
            failure = "INVALID_INTERVAL"
            raise Refusal(failure)
        return finish

    db.create_function("temporal_time", 1, normalized, deterministic=True)
    db.create_function("temporal_end", 2, ending, deterministic=True)
    if req["time_field"]:
        first, last = identifier(req["time_field"]), "NULL"
    else:
        fields = req["validity_fields"]
        first = identifier(fields["from"])
        last = f'temporal_end({first}, {identifier(fields["to"])})'
    page_key = job["after"]
    values = dict(start=start, end=end, cap=req["limit"] + 1)
    after = ""
    if page_key is not None:
        values.update(after_time=int(page_key[0]), after_id=int(page_key[1]))
        after = "WHERE (m.ts, m.pk) > (:after_time, :after_id)"
    fields_sql = "".join(f",d.{identifier(field)}" for field in projected)
    predicate = PREDICATE[req["temporal_predicate"]]
    statement = f"""
        WITH checked AS MATERIALIZED (
          SELECT {key} AS pk, temporal_time({first}) AS ts, {last} AS until FROM main.{table}
        ), matched AS MATERIALIZED (
          SELECT pk, ts, until FROM checked WHERE {predicate}
        )
        SELECT m.pk, m.ts, m.until, (SELECT count(*) FROM matched){fields_sql}
        FROM matched AS m JOIN main.{table} AS d ON m.pk=d.{key}
        {after}
        ORDER BY m.ts, m.pk
        LIMIT :cap
    """
    try:
        rows = db.execute(statement, values)
        features = []
        total, more, last = 0, False, None
        feature_bytes = 0
        for pk, t0, t1, total, *attributes in rows:
            if len(features) == req["limit"]:
                more = True
                break
            feature = {
                "id": str(pk), "time_utc": format_time(t0), "valid_to_utc": None if t1 is None else format_time(t1),
                "attributes": [
                    {"field": field, "value": scalar(value, job["maxResultBytes"])}
                    for field, value in zip(projected, attributes, strict=True)
                ],
            }
            feature_bytes += len(encode(feature).encode("utf-8"))
            if feature_bytes > job["maxResultBytes"]:
                raise Refusal("QUERY_LIMIT_EXCEEDED")
            features.append(feature)
            last = [str(t0), str(pk)]
    except sqlite3.Error:
        if failure is not None:
            raise Refusal(failure) from None
        raise
    return dict(status="ok",features=features,matched_count=total,scanned_rows=scan,more=more,last=last,
                window_utc={"start": format_time(start), "end": format_time(end)},
                backend_version=sqlite3.sqlite_version)

def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)

def main():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = 512 * 1024**2
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    job = json.loads(Path("job.json").read_text(encoding="utf-8"))
    try:
        with closing(sqlite3.connect("file:source.sqlite?mode=ro&immutable=1", uri=True)) as db:
            db.execute("PRAGMA query_only=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA temp_store=MEMORY")
            result = encode(query(db, job))
        if len(result.encode("utf-8")) > job["maxResultBytes"]:
            raise Refusal("QUERY_LIMIT_EXCEEDED")
    except Refusal as error:
        result = encode(dict(status="error", code=str(error)))
    except sqlite3.DataError:
        result = encode(dict(status="error", code="QUERY_LIMIT_EXCEEDED"))
    except (sqlite3.DatabaseError, UnicodeError, ValueError):
        result = encode(dict(status="error", code="INVALID_SCHEMA"))
    except MemoryError:
        result = encode(dict(status="error", code="QUERY_LIMIT_EXCEEDED"))
    print(result)

if __name__ == "__main__":
    main()
