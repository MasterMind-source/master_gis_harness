"""Offline Matplotlib renderer for validated, inline statistical chart requests."""

import hashlib
import json
import os
import re
import sys
import tempfile
import warnings
from datetime import datetime, timezone
from io import BytesIO
from math import fsum
from pathlib import Path
from textwrap import fill
from xml.etree import ElementTree as ET


def check_png(raw):
    """Bound the Agg canvas before loading any pixels, then check visible contrast."""
    from PIL import Image

    if not raw.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"):
        raise ValueError("PNG header")
    if not raw.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82"):
        raise ValueError("PNG end")
    width, height = (int.from_bytes(raw[i:i + 4], "big") for i in (16, 20))
    if not (64 <= width <= 4096 and 64 <= height <= 4096 and width * height <= 10_000_000):
        raise ValueError("PNG dimensions")
    with Image.open(BytesIO(raw), formats=["PNG"]) as image:
        if image.size != (width, height) or image.mode != "RGBA" or image.is_animated:
            raise ValueError("Unexpected Agg canvas")
        image.verify()
    with Image.open(BytesIO(raw), formats=["PNG"]) as image:
        image.load()
        background = Image.new("RGB", image.size, "white")
        background.paste(image, mask=image.getchannel("A"))
        if all(high - low < 16 for low, high in background.getextrema()) or sum(background.convert("L").histogram()[:240]) < 16:
            raise ValueError("Blank chart")


def check_svg(raw):
    """Accept only the static vector and editable text subset emitted by the renderer."""
    text = raw.decode("utf-8")
    if not text.startswith("<svg ") or "<!" in text or "<?" in text or "\0" in text:
        raise ValueError("SVG declaration")
    svg = "{http://www.w3.org/2000/svg}"
    root = ET.fromstring(text)
    elements = {svg + tag for tag in ("svg", "title", "defs", "style", "g", "path", "use", "text", "clipPath", "rect")}
    attributes = {"id", "version", "width", "height", "viewBox", "x", "y", "d", "style"}
    paths = list(root.iter(svg + "path"))
    if root.tag != svg + "svg" or not paths:
        raise ValueError("SVG chart")
    path_ids = {path.get("id") for path in paths}
    for node in root.iter():
        if node.tag not in elements:
            raise ValueError("SVG element")
        if node.tag == svg + "style" and (len(node) or not re.fullmatch(
                r"\*\{stroke-linejoin:\s*round;\s*stroke-linecap:\s*butt;?\}", node.text or "")):
            raise ValueError("SVG stylesheet")
        for name, value in node.attrib.items():
            if name == "type" and node.tag == svg + "style" and value == "text/css":
                continue
            if name in ("href", "{http://www.w3.org/1999/xlink}href"):
                if node.tag != svg + "use" or not re.fullmatch(r"#[\w.-]+", value) or value[1:] not in path_ids:
                    raise ValueError("SVG reference")
            elif name == "clip-path":
                if not re.fullmatch(r"url\(#[\w.-]+\)", value):
                    raise ValueError("SVG clip")
            elif name == "transform":
                if not re.fullmatch(r"(?:(?:matrix|rotate|scale|translate)\([-+0-9., eE]+\) *)+", value):
                    raise ValueError("SVG transform")
            elif name not in attributes or re.search(r"[()@\\/{}]", value):
                raise ValueError("SVG attribute")


def verify_files(directory):
    """Bind independent decode results to the bytes in the read-only snapshot."""
    verified = {}
    for name, check in (("chart.png", check_png), ("chart.svg", check_svg)):
        path = directory / name
        if path.exists():
            raw = path.read_bytes()
            check(raw)
            verified[name] = hashlib.sha256(raw).hexdigest()
    return verified


if __name__ == "__main__" and sys.argv[1:] == ["--verify"]:
    try:
        print(json.dumps(verify_files(Path("/input"))))
    except (ValueError, OSError, SyntaxError):
        print(json.dumps({"error": "OUTPUT_QC_FAILED"}))
    sys.exit(0)

os.environ["MPLBACKEND"] = "Agg"
os.environ["MPLCONFIGDIR"] = tempfile.mkdtemp(prefix="mpl-", dir="/tmp")

import matplotlib as mpl
import matplotlib.dates as mdates
import matplotlib.pyplot as plt
from matplotlib import font_manager
import numpy as np

DPI = 300
COLORS = ("#0072B2", "#D55E00", "#009E73", "#CC79A7", "#E69F00", "#56B4E9", "#000000", "#F0E442")
INK = "#202A35"
AVAILABLE_FONTS = {font.name for font in font_manager.fontManager.ttflist}
FALLBACKS = ("Noto Sans CJK SC", "Noto Sans CJK JP", "Noto Sans CJK TC", "Droid Sans Fallback")
if not AVAILABLE_FONTS.intersection(FALLBACKS):
    for font in Path("/usr/share/fonts").rglob("NotoSansCJK*.ttc"):
        font_manager.fontManager.addfont(font)
        AVAILABLE_FONTS.add(font_manager.FontProperties(fname=font).get_name())

THEME = {
    "font.family": ["DejaVu Sans", *(name for name in FALLBACKS if name in AVAILABLE_FONTS)],
    "font.size": 10,
    "text.color": INK,
    "text.parse_math": False,
    "axes.labelcolor": INK,
    "axes.edgecolor": "#657485",
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.titleweight": "bold",
    "axes.titlesize": 14,
    "axes.titlepad": 12,
    "axes.axisbelow": True,
    "axes.grid": True,
    "axes.grid.axis": "y",
    "grid.color": "#DCE2EA",
    "grid.linewidth": 0.6,
    "xtick.color": INK,
    "ytick.color": INK,
    "legend.frameon": False,
    "legend.fontsize": 8,
    "svg.fonttype": "none",
    "pdf.fonttype": 42,
    "savefig.facecolor": "white",
}


def figure(panel=False, height=5.0):
    fig = plt.figure(figsize=(8.6, height), layout="constrained")
    if panel:
        grid = fig.add_gridspec(1, 2, width_ratios=(4.4, 1.25))
        note = fig.add_subplot(grid[0, 1])
        note.set_axis_off()
        return fig, fig.add_subplot(grid[0, 0]), note
    return fig, fig.add_subplot(), None


def annotation(panel, n, metrics):
    lines = [f"N  {n:,}"]
    for label, value in metrics.items():
        shown = "—" if value is None else f"{value:.4g}"
        lines.append(f"{'R²' if label == 'R2' else label}  {shown}")
    panel.text(
        0.05, 0.94, "\n".join(lines), transform=panel.transAxes, va="top", linespacing=1.6,
        bbox={"boxstyle": "round,pad=0.65", "facecolor": "#F4F7FA", "edgecolor": "#DCE2EA"},
    )


def rms(values):
    scale = np.max(np.abs(values))
    return float(scale * np.sqrt(np.mean((values / scale) ** 2))) if scale else 0.0


def error_metrics(errors):
    shifted = errors - errors[0]
    center = shifted.mean()
    return {"Bias": fsum(errors) / len(errors), "RMSE": rms(errors), "ubRMSE": rms(shifted - center)}


def fit(x, y):
    """Return end points of the least-squares line over the sampled x domain."""
    left, right = x.min(), x.max()
    if left == right:
        return None
    scaled_x = (x - left) / (right - left)
    centered_x = scaled_x - scaled_x.mean()
    centered_y = y - y[0]
    slope = np.dot(centered_x, centered_y) / np.dot(centered_x, centered_x)
    intercept = centered_y.mean() - slope * scaled_x.mean() + y[0]
    return [left, right], [intercept, intercept + slope]


def density_scatter(chart):
    x, y = (np.asarray(chart[axis], dtype=float) for axis in ("x", "y"))
    fig, ax, panel = figure(panel=True)
    low, high = min(x.min(), y.min()), max(x.max(), y.max())
    padding = (high - low) * 0.05 if high > low else max(abs(low) * 0.05, 0.5)
    low, high = low - padding, high + padding
    cells = ax.hexbin(x, y, gridsize=38, extent=(low, high, low, high), mincnt=1, bins="log", cmap="viridis", linewidths=0)
    colorbar = fig.colorbar(cells, ax=ax, label="Observations per hexagon", shrink=0.85)
    colorbar.solids.set_rasterized(False)
    ax.plot([low, high], [low, high], "--", color=INK, linewidth=1, label="1:1 reference")
    fitted = fit(x, y)
    if fitted:
        ax.plot(*fitted, color=COLORS[1], linewidth=1.7, label="Least-squares fit")
    ax.set(xlim=(low, high), ylim=(low, high), aspect="equal")
    ax.grid(visible=True, axis="both")
    ax.legend(loc="lower right")
    correlation = None
    if np.ptp(x) and np.ptp(y):
        scaled_x, scaled_y = ((axis - axis.min()) / np.ptp(axis) for axis in (x, y))
        correlation = float(np.clip(np.corrcoef(scaled_x, scaled_y)[0, 1], -1, 1))
    metrics = {"R": correlation, "R2": correlation ** 2 if correlation is not None else None, **error_metrics(y - x)}
    annotation(panel, len(x), metrics)
    return fig, ax, {"n": len(x), "metrics": metrics}


def timestamp(value):
    date = datetime.fromisoformat(value)
    return date.astimezone(timezone.utc) if date.tzinfo else date.replace(tzinfo=timezone.utc)


def time_series(chart):
    fig, ax, _ = figure()
    groups = []
    for index, series in enumerate(chart["series"]):
        points = series["points"]
        times = mdates.date2num([timestamp(point["date"]) for point in points])
        values = np.asarray([point["value"] for point in points], dtype=float)
        present = np.isfinite(values)
        color = COLORS[index]
        name = fill(series["name"], 25)
        raw_band = [point.get("band", {}) for point in points]
        if any(raw_band):
            lower, upper = (np.asarray([band.get(edge, np.nan) for band in raw_band]) for edge in ("lower", "upper"))
            ax.fill_between(times, lower, upper, color=color, alpha=0.17, linewidth=0, label=f"{name} band")
        ax.plot(times, values, color=color, linewidth=1.6, marker=".", markersize=4, label=name)
        if any("climatology" in point for point in points):
            reference = [point.get("climatology", np.nan) for point in points]
            ax.plot(times, reference, ":", color=color, linewidth=1.4, marker=".", markersize=3, label=f"{name} climatology")
        if series.get("trend"):
            fitted = fit(times[present], values[present])
            if fitted:
                ax.plot(*fitted, "--", color=color, linewidth=1.2, label=f"{name} trend")
        groups.append({"name": series["name"], "n": int(present.sum())})
    for marker in chart.get("breakpoints", []):
        label = marker.get("name", "Breakpoint")
        ax.axvline(mdates.date2num(timestamp(marker["date"])), color="#697788", linestyle="-.", linewidth=1, label=fill(label, 25))
    locator = mdates.AutoDateLocator(minticks=3, maxticks=8)
    ax.xaxis.set_major_locator(locator)
    ax.xaxis.set_major_formatter(mdates.ConciseDateFormatter(locator))
    handles, labels = ax.get_legend_handles_labels()
    legend = dict(zip(labels, handles))
    ax.legend(legend.values(), legend.keys(), loc="upper center", bbox_to_anchor=(0.5, -0.16), ncols=min(4, len(legend)))
    return fig, ax, {"n": sum(group["n"] for group in groups), "groups": groups}


def box_plot(chart):
    fig, ax, _ = figure()
    samples = [group["values"] for group in chart["groups"]]
    groups = [{"name": group["name"], "n": len(group["values"])} for group in chart["groups"]]
    jitter, show_mean = chart.get("jitter", False), chart.get("showMean", False)
    boxes = ax.boxplot(
        samples, widths=0.54, patch_artist=True, showfliers=not jitter, showmeans=show_mean,
        medianprops={"color": INK, "linewidth": 1.45},
        meanprops={"marker": "D", "markeredgecolor": INK, "markerfacecolor": "white", "markersize": 5, "zorder": 4},
        flierprops={"marker": "o", "markersize": 3, "markeredgecolor": INK, "alpha": 0.65},
    )
    rng = np.random.default_rng(0)
    for index, (box, values) in enumerate(zip(boxes["boxes"], samples), 1):
        color = COLORS[(index - 1) % len(COLORS)]
        box.set(facecolor=mpl.colors.to_rgba(color, 0.20), edgecolor=INK)
        if jitter:
            ax.scatter(index + rng.uniform(-0.17, 0.17, len(values)), values, s=8, color=INK, alpha=0.38, linewidths=0)
    labels = [f"{fill(group['name'], 15)}\n(n={group['n']:,})" for group in groups]
    rotation = 30 if len(groups) > 6 else 0
    ax.set_xticks(range(1, len(groups) + 1), labels, rotation=rotation, ha="right" if rotation else "center")
    handles, labels = [boxes["medians"][0]], ["Median"]
    if show_mean:
        handles.append(boxes["means"][0])
        labels.append("Mean")
    ax.legend(handles, labels, loc="best")
    return fig, ax, {"n": sum(group["n"] for group in groups), "groups": groups}


def error_distribution(chart):
    errors = np.asarray(chart["residuals"], dtype=float)
    fig, ax, panel = figure(panel=True)
    metrics = error_metrics(errors)
    mean, sigma = metrics["Bias"], metrics["ubRMSE"]
    p5, p50, p95 = np.percentile(errors, [5, 50, 95])
    metrics.update(MAE=float(np.mean(np.abs(errors))), P5=float(p5), P50=float(p50), P95=float(p95))
    bins = min(50, max(5, int(np.ceil(np.sqrt(len(errors))))))
    low, high = errors.min(), errors.max()
    if high - low <= bins * np.spacing(abs(mean)):
        padding = max(0.5, bins * np.spacing(abs(mean)))
        low, high = low - padding, high + padding
    ax.hist(
        errors, bins=bins, range=(low, high), density=True, color=COLORS[0], alpha=0.30,
        edgecolor=COLORS[0], linewidth=0.65, label="Residuals",
    )
    if sigma > 0:
        from scipy.stats import gaussian_kde, norm

        standardized = (errors - mean) / sigma
        z = np.linspace(min(-3.5, standardized.min()), max(3.5, standardized.max()), 401)
        grid = mean + sigma * z
        ax.plot(grid, gaussian_kde(standardized)(z) / sigma, color=COLORS[0], linewidth=1.7, label="Gaussian KDE")
        ax.plot(grid, norm.pdf(z) / sigma, color=COLORS[2], linestyle=":", linewidth=1.65, label="Fitted normal")
        for i, value in enumerate((mean - sigma, mean + sigma)):
            ax.axvline(value, color=COLORS[1], linestyle="--", linewidth=1.05, label="Mean ± 1σ" if i == 0 else None)
    ax.axvline(0, color=INK, linestyle="-.", linewidth=1.2, label="Zero residual")
    ax.axvline(mean, color=COLORS[1], linewidth=1.45, linestyle=":" if mean == 0 else "-", label="Mean")
    ax.legend(loc="best", ncols=2)
    annotation(panel, len(errors), metrics)
    return fig, ax, {"n": len(errors), "metrics": metrics}


def feature_importance(chart):
    features = chart["features"]
    signed = chart.get("signed", False)
    selected = sorted(features, key=lambda item: abs(item["importance"]) if signed else item["importance"], reverse=True)
    selected = selected[:chart.get("top_k", 20)]
    fig, ax, _ = figure(height=max(5.0, 1.8 + 0.36 * len(selected)))
    scores = [item["importance"] for item in selected]
    positions = range(len(selected))
    colors = [COLORS[1] if signed and score < 0 else COLORS[0] for score in scores]
    ax.barh(positions, scores, color=colors, height=0.58, zorder=2)
    for position, item in enumerate(selected):
        value = item["importance"]
        low = high = value
        if "std" in item:
            low, high = value - item["std"], value + item["std"]
        elif "ci_low" in item:
            low, high = item["ci_low"], item["ci_high"]
        if low != high:
            ax.errorbar(value, position, xerr=[[value - low], [high - value]], fmt="none", ecolor=INK, capsize=3, zorder=3)
        positive = value >= 0
        ax.annotate(
            f"{value:.4g}", (high if positive else low, position), xytext=(5 if positive else -5, 0),
            textcoords="offset points", ha="left" if positive else "right", va="center", fontsize=9,
        )
    ax.set_yticks(positions, [fill(item["name"], 25) for item in selected])
    ax.invert_yaxis()
    ax.axvline(0, color=INK, linewidth=0.9, zorder=1)
    ax.margins(x=0.22)
    ax.grid(visible=False, axis="y")
    ax.grid(visible=True, axis="x")
    summary = {"n": len(features), "metrics": {"displayedFeatures": len(selected)}}
    if "method" in chart:
        summary["method"] = chart["method"]
        ax.text(1, -0.17, fill(f"Method: {chart['method']}", 48), transform=ax.transAxes, ha="right", va="top", fontsize=9)
    if signed:
        swatches = [
            mpl.patches.Patch(color=color, label=label)
            for color, label in ((COLORS[0], "Nonnegative"), (COLORS[1], "Negative"))
        ]
        ax.legend(handles=swatches, loc="upper left", bbox_to_anchor=(0, -0.13), ncols=2)
    return fig, ax, summary


def pdp(chart):
    fig, ax, _ = figure()
    grid = np.asarray(chart["grid_values"])
    average = np.asarray(chart["average"])
    curves = chart.get("ice_curves", [])
    rug = chart.get("rug_values", [])
    if "std" in chart:
        std = np.asarray(chart["std"])
        ax.fill_between(grid, average - std, average + std, color=COLORS[0], alpha=0.16, label="Mean ± 1 SD")
    for index, curve in enumerate(curves):
        ax.plot(grid, curve, color="#697788", linewidth=0.65, alpha=0.34, label="ICE curves" if index == 0 else None)
    ax.plot(grid, average, color=COLORS[0], linewidth=2, marker="o", markersize=3, label="Partial dependence")
    if rug:
        ax.plot(
            rug, np.full(len(rug), 0.025), transform=ax.get_xaxis_transform(), linestyle="none",
            color=INK, alpha=0.42, marker="|", markersize=6, label="Observed feature values",
        )
    ax.legend(loc="best")
    return fig, ax, {"n": len(grid), "metrics": {"iceCurves": len(curves), "rugSamples": len(rug)}}


def ordinary_summary(ax, series, handles, values_key):
    counts = [len(item[values_key]) for item in series]
    summary = {"n": sum(counts)}
    if "name" in series[0]:
        names = [item["name"] for item in series]
        ax.legend(handles, [fill(name, 14) for name in names], loc="upper center",
                  bbox_to_anchor=(0.5, -0.17), ncols=min(4, len(names)))
        summary["groups"] = [{"name": name, "n": count} for name, count in zip(names, counts)]
    return summary


def line(chart):
    fig, ax, _ = figure()
    series = chart.get("series", [chart])
    handles = []
    styles = ("-", "--", "-.", ":")
    for i, item in enumerate(series):
        x, y = item["x"], item["y"]
        handle, = ax.plot(x, y, color=COLORS[i], linestyle=styles[i % len(styles)], linewidth=1.75,
                          marker="o" if len(x) <= 40 else None, markersize=3.5)
        handles.append(handle)
    ax.margins(x=0.04, y=0.09)
    return fig, ax, ordinary_summary(ax, series, handles, "x")


def bar(chart):
    fig, ax, _ = figure()
    categories = chart["categories"]
    series = chart.get("series", [chart])
    positions = np.arange(len(categories))
    width = 0.78 / len(series)
    handles = [
        ax.bar(positions + (i - (len(series) - 1) / 2) * width, item["values"], width=width, color=COLORS[i])
        for i, item in enumerate(series)
    ]
    last = len(categories) - 1
    ticks = np.unique(np.linspace(0, last, min(12, len(categories)), dtype=int))
    rotation = 30 if len(ticks) > 6 else 0
    ax.set_xticks(ticks, [fill(categories[i], 12) for i in ticks], rotation=rotation, ha="right" if rotation else "center")
    ax.axhline(0, color="#657485", linewidth=0.75)
    ax.margins(x=0.03, y=0.10)
    return fig, ax, ordinary_summary(ax, series, handles, "values")


def scatter(chart):
    fig, ax, _ = figure()
    groups = chart.get("groups", [chart])
    markers = ("o", "s", "^", "D", "v", "P", "X", "h")
    handles = [
        ax.scatter(group["x"], group["y"], s=24, color=COLORS[i], marker=markers[i], alpha=0.78, linewidths=0)
        for i, group in enumerate(groups)
    ]
    ax.grid(visible=True, axis="both")
    ax.margins(x=0.06, y=0.08)
    return fig, ax, ordinary_summary(ax, groups, handles, "x")


RENDERERS = {
    "density_scatter": density_scatter,
    "time_series": time_series,
    "box_plot": box_plot,
    "error_distribution": error_distribution,
    "feature_importance": feature_importance,
    "pdp": pdp,
    "line": line,
    "bar": bar,
    "scatter": scatter,
}


def render(request_path, output):
    """Render the chart and bind the file hashes and plot summary to the exact request bytes."""
    raw = request_path.read_bytes()
    job = json.loads(raw)
    chart = job["chart"]
    files = []
    with mpl.rc_context(THEME):
        fig, ax, summary = RENDERERS[chart["type"]](chart)
        try:
            ax.set_title(fill(job["title"], 74), loc="left")
            ax.set_xlabel(fill(job["xLabel"], 75))
            ax.set_ylabel(fill(job["yLabel"], 60))
            for fmt in job["formats"]:
                path = output / f"chart.{fmt}"
                tags = {"Title": job["title"]}
                if fmt == "svg":
                    from matplotlib.backends.backend_svg import svgProlog

                    tags["Date"] = None
                elif fmt == "pdf":
                    tags["CreationDate"] = None
                fig.savefig(path, format=fmt, dpi=DPI, metadata=tags)
                if fmt == "svg":
                    # Omit Matplotlib's external DTD and RDF links. Keep the title and editable labels.
                    svg = path.read_text(encoding="utf-8").removeprefix(svgProlog)
                    path.write_text(re.sub(r"<metadata>.*?</metadata>", "", svg, count=1, flags=re.S), encoding="utf-8")
                with path.open("rb") as file:
                    digest = hashlib.file_digest(file, "sha256").hexdigest()
                files.append({"format": fmt, "sha256": digest, "sizeBytes": path.stat().st_size})
        finally:
            plt.close(fig)
    metadata = {
        "schema_id": "gis-harness/statistical-chart@1.0",
        "chartType": chart["type"],
        **{key: job[key] for key in ("title", "xLabel", "yLabel")},
        "inputSha256": hashlib.sha256(raw).hexdigest(),
        "renderer": {"matplotlib": mpl.__version__, "backend": mpl.get_backend(), "dpi": DPI},
        "summary": summary,
        "files": files,
    }
    if "sourceArtifact" in job:
        metadata["sourceArtifact"] = job["sourceArtifact"]
    (output / "chart.json").write_text(json.dumps(metadata, ensure_ascii=False, allow_nan=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("default", UserWarning)
            warnings.filterwarnings("error", message=r"Glyph .* missing from font", category=UserWarning)
            render(Path("/input/chart-request.json"), Path("/output"))
    except UserWarning:
        # Only missing glyphs are promoted to errors. The host discards the entire private stage.
        print(json.dumps({"error": "CHART_FONT_REQUIRED"}))
    except ModuleNotFoundError as error:
        if error.name != "scipy":
            raise
        print(json.dumps({"error": "CHART_SCIPY_REQUIRED"}))
