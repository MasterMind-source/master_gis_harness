"""Read authorized USDA NASS report text and bracket observed corn milestones."""

from runpy import run_path

import csv
from datetime import date, timedelta
import json
from pathlib import Path
import re
import resource
import sys

WEEK = timedelta(days=7)
STAGES = ("planted", "emerged")
MONTHS = {
    "January": 1,
    "February": 2,
    "March": 3,
    "April": 4,
    "May": 5,
    "June": 6,
    "July": 7,
    "August": 8,
    "September": 9,
    "October": 10,
    "November": 11,
    "December": 12,
}
COLUMNS = (
    "weekEnding",
    "releasedOn",
    "plantedPercent",
    "emergedPercent",
    "previousPlantedPercent",
    "previousEmergedPercent",
)


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def date_from_cells(month_day, year):
    match = re.fullmatch(r"([A-Z][a-z]+) ([0-9]{1,2}),", month_day)
    require(match is not None and match[1] in MONTHS and re.fullmatch(r"[0-9]{4}", year), "REPORT_FORMAT")
    try:
        return date(int(year), MONTHS[match[1]], int(match[2]))
    except ValueError as exc:
        raise Refusal("REPORT_FORMAT") from exc


def reported_period(lines, title_index):
    header = lines[title_index + 1 : title_index + 14]
    require(any("Week ending" in line for line in header), "REPORT_FORMAT")
    require(any(re.fullmatch(r":\s+percent", line.strip()) for line in header), "REPORT_FORMAT")
    for columns, years in zip(header[:-1], header[1:], strict=True):
        cells = [cell.strip() for cell in columns.split(":")]
        if cells[0] == "State" and len(cells) == 5:
            year_cells = [cell.strip() for cell in years.split(":")]
            require(
                len(year_cells) == 5 and year_cells[0] == "" and year_cells[-1] == "Average", "REPORT_FORMAT"
            )
            year_back, previous, current = (
                date_from_cells(value, year) for value, year in zip(cells[1:4], year_cells[1:4], strict=True)
            )
            require(
                year_back.year == current.year - 1
                and cells[-1] == f"{current.year - 5}-{current.year - 1}"
                and current.weekday() == 6
                and previous == current - WEEK,
                "REPORT_FORMAT",
            )
            return current
    raise Refusal("REPORT_FORMAT")


def percent(token, zero_documented, na_documented):
    if token == "-":
        require(zero_documented, "REPORT_FORMAT")
        return 0
    if token == "NA":
        require(na_documented, "REPORT_FORMAT")
        return None
    require(re.fullmatch(r"0|[1-9][0-9]{0,2}", token) is not None and int(token) <= 100, "PERCENT_INVALID")
    return int(token)


def read_table(lines, stage, state, zero_documented, na_documented):
    title = f"Corn {stage.capitalize()} - Selected States"
    starts = [index for index, line in enumerate(lines) if line.strip() == title]
    require(len(starts) == 1, "REPORT_FORMAT")
    start = starts[0]
    week = reported_period(lines, start)
    lower = start + 1
    while lower < min(len(lines), start + 45) and not re.match(r"^\s*18 States\s+[.]+\s*:", lines[lower]):
        lower += 1
    require(lower < min(len(lines), start + 45), "REPORT_FORMAT")
    row_pattern = re.compile(r"^\s*" + re.escape(state) + r"\s+[.]+\s*:\s*(.*?)\s*$")
    rows = [match[1].split() for line in lines[start + 1 : lower] if (match := row_pattern.fullmatch(line))]
    require(len(rows) == 1 and len(rows[0]) == 4, "STATE_ROW_INVALID")
    previous, current = (percent(value, zero_documented, na_documented) for value in rows[0][1:3])
    return week, previous, current


def read_release(path, released_on, state, season):
    try:
        text = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as exc:
        raise Refusal("REPORT_FORMAT") from exc
    head = text[:1200]
    require("\x00" not in text and re.search(r"(?m)^Crop Progress\s*$", head), "REPORT_FORMAT")
    require(re.search(r"(?m)^ISSN: 1948-3007\s*$", head), "REPORT_FORMAT")
    release = re.search(
        r"(?m)^Released ([A-Z][a-z]+ [0-9]{1,2},) ([0-9]{4}), by the National Agricultural Statistics Service",
        head,
    )
    require(release is not None, "REPORT_FORMAT")
    actual_release = date_from_cells(*release.groups())
    require(actual_release.isoformat() == released_on, "RELEASE_MISMATCH")
    lines = text.splitlines()
    zero_documented = bool(re.search(r"(?mi)^\s*-\s+Represents zero\.", text))
    na_documented = bool(re.search(r"(?mi)^\s*NA\s+(?:Represents\s+)?Not available\.", text))
    week, previous_planted, planted = read_table(lines, "planted", state, zero_documented, na_documented)
    emerged_week, previous_emerged, emerged = read_table(
        lines, "emerged", state, zero_documented, na_documented
    )
    require(
        week == emerged_week
        and week.year == season == actual_release.year
        and 1 <= (actual_release - week).days <= 3,
        "REPORT_PERIOD",
    )
    for first, second in ((previous_planted, previous_emerged), (planted, emerged)):
        require(first is None or second is None or second <= first, "STAGE_INCONSISTENT")
    return week, dict(
        zip(
            COLUMNS,
            (
                week.isoformat(),
                released_on,
                planted,
                emerged,
                previous_planted,
                previous_emerged,
            ),
            strict=True,
        )
    )


def summarize(observations, stage, threshold):
    observed = [
        (week, item[stage + "Percent"]) for week, item in observations if item[stage + "Percent"] is not None
    ]
    require(
        all(before[1] <= after[1] for before, after in zip(observed[:-1], observed[1:], strict=True)),
        "PROGRESS_REGRESSION",
    )
    crossing = next((index for index, (_, progress) in enumerate(observed) if progress >= threshold), None)
    below = above = None
    interval = None
    if not observed:
        status = "UNAVAILABLE"
    elif crossing is None:
        status = "RIGHT_CENSORED"
        below = observed[-1]
    elif crossing == 0:
        status = "LEFT_CENSORED"
        above = observed[0]
    else:
        below, above = observed[crossing - 1], observed[crossing]
        interval = (above[0] - below[0]).days
        status = "BRACKETED" if interval == 7 else "GAP_BOUNDED"
    return dict(
        status=status,
        afterWeekEnding=below[0].isoformat() if below else None,
        afterPercent=below[1] if below else None,
        byWeekEnding=above[0].isoformat() if above else None,
        byPercent=above[1] if above else None,
        intervalDays=interval,
        observedWeeks=len(observed),
        unavailableWeeks=len(observations) - len(observed),
    )


def publish_observations(observations):
    path = Path("/output/observations.csv")
    with path.open("x", newline="") as stream:
        writer = csv.DictWriter(stream, COLUMNS, lineterminator="\n")
        writer.writeheader()
        writer.writerows(observations)
    with path.open(newline="") as stream:
        reader = csv.DictReader(stream)
        expected = [
            {key: "" if value is None else str(value) for key, value in item.items()} for item in observations
        ]
        require(reader.fieldnames == list(COLUMNS) and list(reader) == expected, "OUTPUT_QC_FAILED")


def compute(request):
    releases = request["releasedOn"]
    require(2 <= len(releases) <= LIMITS["maxReports"], "BUDGET_EXCEEDED")
    observations = [
        read_release(
            Path(f"/input/report-{index}.txt"),
            release,
            PROFILE["states"][request["state"]],
            request["seasonYear"],
        )
        for index, release in enumerate(releases)
    ]
    revision_checks = 0
    for (prior_week, prior), (week, item) in zip(observations[:-1], observations[1:], strict=True):
        require(prior_week < week, "REPORT_PERIOD")
        if week - prior_week == WEEK:
            for current, previous in (
                ("plantedPercent", "previousPlantedPercent"),
                ("emergedPercent", "previousEmergedPercent"),
            ):
                if prior[current] is not None and item[previous] is not None:
                    require(prior[current] == item[previous], "REVISION_CONFLICT")
                    revision_checks += 1
    milestones = {stage: summarize(observations, stage, request["thresholdPercent"]) for stage in STAGES}
    rows = [row for _, row in observations]
    publish_observations(rows)
    missing = (observations[-1][0] - observations[0][0]) // WEEK + 1 - len(observations)
    return dict(
        status="ok",
        observations=rows,
        milestones=milestones,
        missingReportWeeks=missing,
        revisionChecks=revision_checks,
    )


def main():
    probe = sys.argv[1:] == ["--probe"]
    try:
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = LIMITS["addressSpaceBytes"]
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        for kind, value in (
            (resource.RLIMIT_AS, as_limit),
            (resource.RLIMIT_CPU, LIMITS["cpuSeconds"]),
            (resource.RLIMIT_FSIZE, LIMITS["maxTableBytes"]),
            (resource.RLIMIT_CORE, 0),
        ):
            resource.setrlimit(kind, (value, value))
        require(".".join(map(str, sys.version_info[:3])) == PROFILE["python"], "BACKEND_UNAVAILABLE")
        if probe:
            result = dict(status="ready", build=f"CPython {PROFILE['python']} standard library")
        else:
            result = compute(json.loads(Path("/input/request.json").read_text()))
    except Refusal as exc:
        result = dict(status="error", code=str(exc))
    except Exception:
        result = dict(status="error", code="BACKEND_UNAVAILABLE" if probe else "BACKEND_FAILED")
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE["limits"]

    main()
