from collections import Counter, defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory
import csv
import hashlib
import json
import os
import sqlite3
import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.collections import PatchCollection
from matplotlib.font_manager import FontProperties
from matplotlib.path import Path as PlotPath
from matplotlib.patches import PathPatch
from osgeo import ogr
from PIL import Image
import sys

ogr.UseExceptions()
root = Path.cwd()
ws = root / "workspace"
ev = root / "evidence"
intake = json.loads((ev / "intake.json").read_text())
bands = ("exact", "added_25m", "added_50m", "outside_50m")
colors = ["#C8473D", "#D58B20", "#137D95", "#93A7AC"]
names = {
    "Brooklyn": "布鲁克林",
    "Manhattan": "曼哈顿",
    "Queens": "皇后区",
    "Bronx": "布朗克斯",
    "Staten Island": "斯塔滕岛",
}


def sha(p):
    with p.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def load(path, name):
    ds = ogr.Open(str(path), 0)
    layer = ds.GetLayerByName(name)
    return [
        (f.items(), f.GetGeometryRef().Clone()) for f in layer
    ], layer.GetSpatialRef().Clone()


def polygons(g):
    if ogr.GT_Flatten(g.GetGeometryType()) == ogr.wkbPolygon:
        yield g
    else:
        for i in range(g.GetGeometryCount()):
            yield from polygons(g.GetGeometryRef(i))


def add_layer(ds, name, srs, kind, items, fields):
    layer = ds.CreateLayer(name, srs, kind)
    for k in fields:
        layer.CreateField(
            ogr.FieldDefn(
                k, ogr.OFTInteger if k.endswith("_matches") else ogr.OFTString
            )
        )
    layer.StartTransaction()
    for props, geom in items:
        f = ogr.Feature(layer.GetLayerDefn())
        for k, v in props.items():
            f.SetField(k, v)
        f.SetGeometry(geom)
        layer.CreateFeature(f)
    layer.CommitTransaction()


def csv_write(path, rows):
    with path.open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]))
        w.writeheader()
        w.writerows(rows)


points, srs = load(ws / "inputs/entrances-utm.gpkg", "entrances")
borough_shapes, _ = load(ws / "inputs/boroughs-utm.gpkg", "boroughs")
flood_shapes, _ = load(ws / "inputs/floodplain-utm.gpkg", "floodplain")
point_geometry = {p["row_id"]: g for p, g in points}
assert len(point_geometry) == intake["usableRows"]

hazard = ogr.Open(str(ws / "inputs/floodplain-utm.gpkg"), 0)
hazard_layer = hazard.GetLayerByName("floodplain")
native = {}
checks = []
for radius, suffix, base in (
    (0, "exact", "entrances-utm"),
    (25, "25m", "entrances-25m"),
    (50, "50m", "entrances-50m"),
):
    product = ws / f"screen-{suffix}.gpkg"
    event = json.loads((ev / (product.name + ".receipt.json")).read_text())
    receipt = event["value"]
    assert (
        not event["isError"]
        and event["tool"] == "spatial.relate"
        and receipt["qc"]["readbackPassed"]
    )
    assert receipt["predicate"] == "intersects" and receipt["mode"] == "relation_count"
    assert (
        receipt["output"]["sha256"] == sha(product)
        and Path(receipt["output"]["path"]).name == product.name
    )
    for inp in receipt["inputs"]:
        path = ws / inp["path"]
        assert path.is_relative_to(ws) and sha(path) == inp["sha256"]
    actual, actual_srs = load(product, receipt["output"]["layer"])
    source, _ = load(
        ws / f"inputs/{base}.gpkg", "entrances" if radius == 0 else "entrance_buffers"
    )
    source_db = ogr.Open(str(ws / f"inputs/{base}.gpkg"), 0)
    input_layer = "entrances" if radius == 0 else "entrance_buffers"
    source_fids = {
        f["row_id"]: f.GetFID() for f in source_db.GetLayerByName(input_layer)
    }
    by_id = {p["row_id"]: (p, g) for p, g in source}
    assert srs.IsSame(actual_srs) and len(actual) == len(points)
    matches = {}
    for p, g in actual:
        identifier = p["row_id"]
        count = p.pop("match_count")
        assert p.pop("a_fid") == source_fids[identifier]
        assert p.pop("a_layer") == input_layer
        assert p.pop("a_sha256") == receipt["inputs"][0]["sha256"]
        expected, geom = by_id[identifier]
        assert p == expected and g.Equals(geom) and identifier not in matches
        x1, x2, y1, y2 = geom.GetEnvelope()
        hazard_layer.SetSpatialFilterRect(
            x1 - 0.001, y1 - 0.001, x2 + 0.001, y2 + 0.001
        )
        independent = sum(
            bool(f.GetGeometryRef().Intersects(geom)) for f in hazard_layer
        )
        assert independent == count, (radius, identifier, count, independent)
        matches[identifier] = count
    assert (
        set(matches) == set(point_geometry)
        and sum(matches.values()) == receipt["metrics"]["pairs"]
    )
    native[radius] = matches
    checks.append(
        {
            "output": product.name,
            "callId": event["callId"],
            "sha256": sha(product),
            "rows": len(matches),
            "pairCount": sum(matches.values()),
            "matchedRecords": sum(m > 0 for m in matches.values()),
            "pluginReadback": True,
            "independentGeosMatches": True,
        }
    )

refusal = json.loads((ev / "screen-crs-reject.gpkg.receipt.json").read_text())
assert refusal["isError"] and "CRS" in json.dumps(refusal["value"]).upper()
assert not (ws / "screen-crs-reject.gpkg").exists()
assert [(c["rows"], c["matchedRecords"], c["pairCount"]) for c in checks] == [
    (2120, 106, 106),
    (2120, 134, 176),
    (2120, 164, 241),
]
rows = []
for info, _ in points:
    key = info["row_id"]
    exact, near25, near50 = (native[r][key] for r in (0, 25, 50))
    assert 0 <= exact <= near25 <= near50
    band = (
        bands[0] if exact else bands[1] if near25 else bands[2] if near50 else bands[3]
    )
    rows.append(
        {
            **info,
            "screening_band": band,
            "point_matches": exact,
            "buffer25_matches": near25,
            "buffer50_matches": near50,
        }
    )


def counts(group):
    counter = Counter(row["screening_band"] for row in group)
    return {"records": len(group), **{band: counter[band] for band in bands}}


totals = counts(rows)
borough_groups = defaultdict(list)
complex_groups = defaultdict(list)
for row in rows:
    borough_groups[row["borough"]].append(row)
    complex_groups[row["complex_id"]].append(row)
boroughs = [
    {
        "borough": key,
        **counts(group),
        "exact_share_pct": round(
            100 * sum(r["screening_band"] == "exact" for r in group) / len(group), 2
        ),
        "complexes_exact": len(
            {r["complex_id"] for r in group if r["screening_band"] == "exact"}
        ),
    }
    for key, group in borough_groups.items()
]


def boro_order(r):
    return (-r["exact"], -r["added_25m"], -r["added_50m"], r["borough"])


boroughs.sort(key=boro_order)
complexes = [
    {
        "complex_id": key,
        "complex_name": " / ".join(sorted({r["complex_name"] for r in group})),
        "borough": " / ".join(sorted({r["borough"] for r in group})),
        **counts(group),
    }
    for key, group in complex_groups.items()
    if any(r["screening_band"] != "outside_50m" for r in group)
]
complexes.sort(
    key=lambda r: (-r["exact"], -r["added_25m"], -r["added_50m"], r["complex_id"])
)
totals.update(
    cumulative_25m=totals["exact"] + totals["added_25m"],
    cumulative_50m=len(rows) - totals["outside_50m"],
    complexes=len(complex_groups),
    complexes_exact=sum(r["exact"] > 0 for r in complexes),
    complexes_within_50m=len(complexes),
)
access = {
    label: counts([r for r in rows if (r["entry_allowed"], r["exit_allowed"]) == key])
    for label, key in [
        ("exit_only", ("NO", "YES")),
        ("entry_only", ("YES", "NO")),
        ("neither", ("NO", "NO")),
    ]
}


def patches(items):
    for _, geom in items:
        for polygon in polygons(geom):
            xy, ops = [], []
            for i in range(polygon.GetGeometryCount()):
                ring = polygon.GetGeometryRef(i)
                vertices = [p[:2] for p in ring.GetPoints()]
                if len(vertices) < 4:
                    continue
                xy.extend(vertices)
                ops.extend(
                    [PlotPath.MOVETO]
                    + [PlotPath.LINETO] * (len(vertices) - 2)
                    + [PlotPath.CLOSEPOLY]
                )
            if xy:
                yield PathPatch(PlotPath(xy, ops))


def map_image(path):
    font = FontProperties(fname=sys.argv[1])
    fig = plt.figure(figsize=(15.8, 9.7), dpi=114, facecolor="#F5F8F7")

    def text(x, y, label, fontsize=12, shade="#173743", **kwargs):
        fig.text(
            x, y, label, fontproperties=font, fontsize=fontsize, color=shade, **kwargs
        )

    text(0.05, 0.951, "交通资产规划  /  公开数据复核", 13, "#397179")
    text(0.05, 0.891, "纽约轨道交通出入口洪泛区筛查", 33)
    text(
        0.05,
        0.846,
        "MTA 2024 年出入口 × FEMA 2015 初步洪泛区  ·  年发生概率 1%  ·  含斯塔滕岛铁路",
        13,
    )
    captions = (
        "出入口记录",
        "洪泛区命中",
        "25 米内新增",
        "25–50 米新增",
        "基线命中综合体",
    )
    nums = [
        totals[k]
        for k in ("records", "exact", "added_25m", "added_50m", "complexes_exact")
    ]
    for i, (cap, num, shade) in enumerate(
        zip(captions, nums, ["#173743", *colors[:3], "#173743"])
    ):
        x = 0.055 + i * 0.187
        text(x, 0.771, f"{num:,}", 32, shade)
        text(x, 0.738, cap, 12)
    ax = fig.add_axes([0.05, 0.119, 0.535, 0.59])
    ax.set_facecolor("#DEEDF1")
    for items, fill, edge in [
        (borough_shapes, "#FCFAF1", "#90A9AA"),
        (flood_shapes, "#A7CDDA", "none"),
    ]:
        ax.add_collection(
            PatchCollection(
                list(patches(items)), facecolor=fill, edgecolor=edge, linewidth=0.55
            )
        )
    for band, shade in reversed(list(zip(bands, colors))):
        coords = [
            point_geometry[r["row_id"]].GetPoint_2D()
            for r in rows
            if r["screening_band"] == band
        ]
        if coords:
            ax.scatter(
                *zip(*coords),
                s=17 if band != bands[-1] else 4,
                c=shade,
                alpha=0.86,
                linewidths=0.32 if band != bands[-1] else 0,
                edgecolors="white",
            )
    boxes = [g.GetEnvelope() for _, g in borough_shapes]
    left = min(e[0] for e in boxes) - 700
    bottom = min(e[2] for e in boxes) - 700
    ax.set(
        xlim=(left, max(e[1] for e in boxes) + 700),
        ylim=(bottom, max(e[3] for e in boxes) + 700),
        aspect="equal",
        xticks=[],
        yticks=[],
    )
    for edge in ax.spines.values():
        edge.set_edgecolor("#AEC7CB")
    ax.annotate(
        "N",
        xy=(0.945, 0.95),
        xytext=(0.945, 0.86),
        xycoords="axes fraction",
        ha="center",
        arrowprops={"arrowstyle": "-|>", "lw": 1.1, "color": "#173743"},
    )
    ax.plot([left + 1800, left + 6800], [bottom + 1550] * 2, color="#173743", lw=2)
    ax.text(left + 4300, bottom + 2330, "5 km", ha="center", fontsize=8)
    for info, g in borough_shapes:
        if info["borough"] == "Manhattan":
            continue
        x, y = g.PointOnSurface().GetPoint_2D()
        ax.text(
            x,
            y,
            info["borough"],
            fontsize=8,
            ha="center",
            color="#385A68",
            bbox={"facecolor": "white", "alpha": 0.82, "edgecolor": "none", "pad": 1.5},
        )
    text(0.597, 0.681, "按行政区安排复核", 19)
    text(0.597, 0.645, "以基线命中记录数排序，分母为各区出入口记录。", 11)
    for x, header in (
        (0.6, "行政区"),
        (0.755, "记录"),
        (0.81, "命中"),
        (0.875, "+25 m"),
        (0.945, "+50 m"),
    ):
        text(x, 0.589, header, 10, ha="left" if x == 0.6 else "right")
    for i, r in enumerate(boroughs):
        y = 0.542 - i * 0.052
        text(0.6, y, names[r["borough"]], 12)
        for x, key, shade in zip(
            (0.755, 0.81, 0.875, 0.945),
            ("records", "exact", "added_25m", "added_50m"),
            ["#173743", *colors[:3]],
        ):
            text(x, y, str(r[key]), 12, shade, ha="right")
        fig.add_artist(
            plt.Line2D([0.6, 0.945], [y - 0.02] * 2, color="#D0DFE0", lw=0.7)
        )
    text(0.597, 0.25, "怎么读这张图", 16)
    text(0.597, 0.208, "● 洪泛区命中", 11, colors[0])
    text(0.71, 0.208, "● 25 米内新增", 11, colors[1])
    text(0.84, 0.208, "● 25–50 米新增", 11, colors[2])
    text(0.597, 0.17, "浅蓝面是初步洪泛区，灰点位于 50 米窗口之外。", 10)
    text(0.597, 0.136, "缓冲值只用于复核位置敏感性。投影 EPSG:26918。", 10)
    text(
        0.05,
        0.064,
        "资料  MTA Open Data（2024） · NYC DOT / FEMA（2015 PFIRM） · NYC Planning（26c）",
        10,
    )
    text(0.05, 0.035, "规划桌面筛查。现场应核验入口位置、标高、防护与管理状态。", 10)
    fig.savefig(path, facecolor=fig.get_facecolor())
    plt.close(fig)


outputs = [
    "nyc-flood-review.png",
    "nyc-review-layers.gpkg",
    "entrance-screening.csv",
    "borough-summary.csv",
    "complex-review.csv",
    "review-brief.md",
]
with TemporaryDirectory(prefix=".review-stage-", dir=ws) as tmp:
    stage = Path(tmp)
    map_image(stage / outputs[0])
    csv_write(stage / outputs[2], rows)
    csv_write(stage / outputs[3], boroughs)
    csv_write(stage / outputs[4], complexes)
    db = ogr.GetDriverByName("GPKG").CreateDataSource(str(stage / outputs[1]))
    for band in bands[:3]:
        add_layer(
            db,
            band,
            srs,
            ogr.wkbPoint,
            [
                (r, point_geometry[r["row_id"]])
                for r in rows
                if r["screening_band"] == band
            ],
            list(rows[0]),
        )
    add_layer(
        db,
        "nyc_boroughs_context",
        srs,
        ogr.wkbMultiPolygon,
        [
            (p, ogr.ForceToMultiPolygon(g.SimplifyPreserveTopology(30)))
            for p, g in borough_shapes
        ],
        ["borough"],
    )
    merged = ogr.Geometry(ogr.wkbMultiPolygon)
    for _, g in flood_shapes:
        for p in polygons(g):
            merged.AddGeometry(p)
    simple = ogr.ForceToMultiPolygon(
        merged.UnionCascaded().SimplifyPreserveTopology(35)
    )
    assert simple.IsValid()
    add_layer(
        db,
        "pfirm_context_simplified",
        srs,
        ogr.wkbMultiPolygon,
        [({"vintage": "2015 PFIRM; 35 m simplification for display"}, simple)],
        ["vintage"],
    )
    db = None
    verified = ogr.Open(str(stage / outputs[1]), 0)
    assert verified.GetLayerCount() == 5
    for band in bands[:3]:
        assert verified.GetLayerByName(band).GetFeatureCount() == totals[band]
    verified = None
    with sqlite3.connect(stage / outputs[1]) as checker:
        assert checker.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    lines = [
        "# 纽约轨道交通出入口洪泛区复核简报",
        "",
        f"全市 {totals['records']:,} 条记录、{totals['complexes']} 个综合体。基线命中 {totals['exact']} 条、涉及 {totals['complexes_exact']} 个综合体。25 米内新增 {totals['added_25m']} 条，25–50 米新增 {totals['added_50m']} 条。",
        "",
        "| 行政区 | 记录 | 基线命中 | 基线占比 | 25 米新增 | 25–50 米新增 |",
        "|---|---:|---:|---:|---:|---:|",
        *[
            f"| {names[r['borough']]} | {r['records']} | {r['exact']} | {r['exact_share_pct']}% | {r['added_25m']} | {r['added_50m']} |"
            for r in boroughs
        ],
        "",
        f"按基线绝对数先复核{names[boroughs[0]['borough']]}和{names[boroughs[1]['borough']]}。仅出站 {access['exit_only']['records']} 条，基线命中 {access['exit_only']['exact']} 条。仅进站 {access['entry_only']['records']} 条，基线命中 {access['entry_only']['exact']} 条。现场再确认方向和管理状态。",
        "",
        "## 口径和交接",
        "",
        "点面相交计入边界接触。计数以 MTA 源记录为单位，以 complex_id 汇总综合体。25/50 米为 EPSG:26918 下位置敏感性窗口。简化轮廓用于显示，分析使用完整洪泛面。",
        "",
        "2015 年初步洪泛区用于历史规划筛查。确认现场位置、标高、排水、防护和当前运营状态后再作业务判断。",
        "",
        "三个原生工具结果的哈希、属性和几何通过读回，全部点面匹配数经 OGR/GEOS 独立核验。",
        "",
        *[f"- [{s['title']}]({s['url']})" for s in intake["sources"]],
    ]
    (stage / outputs[5]).write_text("\n".join(lines) + "\n")
    assert all(not (ws / name).exists() for name in outputs)
    for name in outputs:
        os.link(stage / name, ws / name)

with Image.open(ws / outputs[0]) as image:
    assert image.format == "PNG"
    dimensions = list(image.size)
    image.verify()
with Image.open(ws / outputs[0]) as image:
    assert image.convert("RGB").getextrema()[0][0] < 100
report = {
    "pngDimensions": dimensions,
    "status": "PASS",
    "nativeReadback": checks,
    "crsRefusalLeftNoOutput": True,
    "totals": totals,
    "boroughs": boroughs,
    "access": access,
    "complexesFirstFiveByAbsoluteExact": complexes[:5],
    "method": "Intersects includes boundary. Bands are exclusive, cumulative counts are per source row_id.",
    "limitations": intake["scope"],
    "deliverables": [
        {"path": n, "sha256": sha(ws / n), "bytes": (ws / n).stat().st_size}
        for n in outputs
    ],
}
(ev / "business-readback.json").write_text(
    json.dumps(report, ensure_ascii=False, indent=2) + "\n"
)
print(json.dumps(report, ensure_ascii=False))
