"""Stage selected GeoParquet attributes for the pinned GeoPackage/PySAL worker."""
import json
import sys


def stage(source, target, request):
    """Read a bounded polygon table and write the registered layer into private scratch."""
    import geopandas as gpd
    import pyarrow as pa
    from pyarrow import compute, parquet

    columns = [request["id"]]
    if request.get("value") is not None:
        columns.append(request["value"])
    with parquet.ParquetFile(source) as file:
        schema = file.schema_arrow
        if file.metadata.num_rows > request["maxFeatures"]:
            raise ValueError("GeoParquet exceeds the feature budget")
        geo = json.loads((schema.metadata or {}).get(b"geo", b"{}"))
        geometry = geo.get("primary_column")
        if not geometry or geometry in columns or not set(columns + [geometry]).issubset(schema.names):
            raise ValueError("Use GeoParquet with the registered ID and value columns")
        for name in columns:
            data = file.read(columns=[name], use_threads=False)[name]
            if name == columns[0] and data.null_count:
                raise ValueError("Use a non-null observation ID")
            dtype = data.type
            if pa.types.is_integer(dtype):
                bounds = compute.min_max(data).as_py()
                if any(value is not None and abs(value) > 2**53-1 for value in bounds.values()):
                    raise ValueError("Integer values must be exactly representable")
            elif not (name == columns[0] and (pa.types.is_string(dtype) or pa.types.is_large_string(dtype))
                      or name != columns[0] and pa.types.is_floating(dtype)):
                raise ValueError("Use string or integer IDs and a numeric value column")
    frame = gpd.read_parquet(source, columns=[*columns, geometry])
    frame.to_file(target, layer=request["layer"], driver="GPKG", engine="pyogrio", index=False)


if __name__ == "__main__":
    stage("/input/source.parquet", "/output/source.gpkg", json.load(sys.stdin))
