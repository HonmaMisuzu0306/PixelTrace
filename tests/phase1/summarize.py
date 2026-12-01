"""Recompute stress timings and per-round process memory from one or more independent AE runs."""

import argparse
from collections import defaultdict
from datetime import datetime
import json
import math
from pathlib import Path
import statistics


MEMORY_FIELDS = (
    "aeRssBytes", "cepRssBytes", "combinedRssBytes",
    "aePrivateBytes", "cepPrivateBytes", "combinedPrivateBytes",
)


def number(v):
    return v if type(v) in (int, float) and math.isfinite(v) else None


def read_object(path, issues):
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError("expected an object")
        return data
    except (OSError, ValueError) as exc:
        issues.append(f"{path.name}: {exc}")
        return {}


def memory_stages(path, issues):
    stages = defaultdict(list)
    if not path.exists():
        issues.append("memory.jsonl is missing")
        return stages
    try:
        with path.open(encoding="utf-8-sig") as f:
            for lineno, line in enumerate(f, 1):
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                    if not isinstance(row, dict):
                        raise ValueError("expected an object")
                except ValueError as exc:
                    issues.append(f"{path.name}:{lineno}: {exc}")
                    continue
                if isinstance(row.get("stage"), str):
                    stages[row["stage"]].append(row)
    except (OSError, UnicodeError) as exc:
        issues.append(f"{path.name}: {exc}")
    return stages


def measurements(row):
    values = {k: number(row.get(k)) for k in MEMORY_FIELDS}
    for suffix in ("RssBytes", "PrivateBytes"):
        if row.get("cep") == []:
            values["cep" + suffix] = None
        ae, cep = values["ae" + suffix], values["cep" + suffix]
        values["combined" + suffix] = ae + cep if None not in (ae, cep) else None
    return values


def memory_summary(rows, operation):
    values = [measurements(row) for row in rows]
    fields = {key: [r[key] for r in values if r[key] is not None] for key in MEMORY_FIELDS}
    return {
        "samples": len(rows), "validSamples": {k: len(v) for k, v in fields.items()},
        **{k: operation(v) if v else None for k, v in fields.items()},
    }


def stress_case(section, run, samples, count):
    frames = run.get("frames") or []
    baseline = [f for f in frames if "layerId" in f and f["layerId"] is None]
    times = [number(f.get("hostRoundTripMs")) for f in frames if f.get("layerId") is not None]
    complete = len(times) == count and all(t is not None for t in times)
    heart = run.get("eventLoop") or {}
    checked = (run.get("verification") or {}).get("checks")
    return {
        "status": section.get("status"), "error": section.get("error") or run.get("error"),
        "observedFrames": len(frames) if "frames" in run else None,
        "baselineHostMs": number(baseline[0].get("hostRoundTripMs")) if len(baseline) == 1 else None,
        "ablationHostMeanMs": round(statistics.mean(times), 3) if complete else None,
        "ablationHostRangeMs": [min(times), max(times)] if complete else None,
        "analysisWallMs": number(run.get("analysisWallMs")),
        "timerMaxExcessMs": number(heart.get("maxExcessMs")),
        "timerGapsOver50Ms": number(heart.get("gapsOver50Ms")), "timerSamples": number(heart.get("samples")),
        "analysisPeak": memory_summary(samples, max),
        "verifiedAblations": len(checked) if isinstance(checked, list) else None,
        "rankingMatchesRGBA": section.get("rankingMatchesRGBA"),
        "sourceStateUnchanged": section.get("sourceStateUnchanged"),
    }


def idle_start_times(events, issues):
    starts = {}
    if not events.exists():
        return starts
    try:
        for line in events.read_text(encoding="utf-8-sig").splitlines():
            stamp, _, name = line.partition(" ")
            if name.startswith("reliability.") and name.endswith(".idle"):
                # qa.analyze ends on the same label. The later, explicit stage
                # immediately before sleep(1400) starts the comparable window.
                starts[name] = round(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp() * 1000)
    except (OSError, ValueError) as exc:
        issues.append(f"{events.name}: {exc}")
    return starts


def reliability_summary(report, stages, starts=None):
    def idle(label):
        rows = stages[label]
        start = (starts or {}).get(label)
        samples = rows if start is None else [r for r in rows if number(r.get("epochMs")) is not None
                                               and start <= r["epochMs"] < start + 1400]
        return {**memory_summary(samples, statistics.median), "labelledSamples": len(rows),
                "dwellStartEpochMs": start, "dwellMs": 1400 if start is not None else None}

    by_label = {row.get("label"): row for row in report.get("rounds", [])}
    rounds = []
    for i in range(1, 11):
        label = f"reliability.round{i:02d}"
        recorded = by_label.get(label, {})
        rounds.append({
            "round": i, "status": recorded.get("status"),
            "sourceAndQueueMatch": recorded.get("sourceAndQueueMatch"),
            "idleMedian": idle(label + ".idle"),
        })
    trend = {}
    for key in MEMORY_FIELDS:
        medians = [row["idleMedian"][key] for row in rounds]
        late = medians[-5:]
        trend[key] = {
            "round10MinusRound1Bytes": medians[-1] - medians[0] if None not in (medians[-1], medians[0]) else None,
            "lastFiveMedianRangeBytes": [min(late), max(late)] if None not in late else None,
            "strictlyIncreasingAcrossTenRounds": all(a < b for a, b in zip(medians, medians[1:])) if None not in medians else None,
        }
    return {
        "status": report.get("status"), "baselineIdleMedian": idle("reliability.baseline.idle"),
        "rounds": rounds, "trendOfIdleMedians": trend,
    }


def summarize(folder):
    issues = []
    runner = read_object(folder / "runner.json", issues)
    stress = read_object(folder / "stress.json", issues)
    reliability = read_object(folder / "reliability.json", issues)
    stages = memory_stages(folder / "memory.jsonl", issues)
    suites = runner.get("phase1Suites") or []
    result = {
        "run": folder.name, "pid": runner.get("pid"), "runnerStatus": runner.get("status"), "processExit": runner.get("processExit"),
        "exitCode": runner.get("exitCode"), "remainingAeProcesses": runner.get("remainingAeProcesses"),
        "qaRemoved": runner.get("qaRemoved"), "stress": None, "reliability": None,
    }
    if stress or "stress" in suites or any(s.startswith("stress-") for s in stages):
        result["stress"] = {}
        for count in (10, 30, 50):
            label = f"stress-{count}"
            section = (stress.get("cases") or {}).get(label, {})
            run = section.get("run") or read_object(folder / f"analysis-{label}.json", issues)
            result["stress"][label] = stress_case(section, run, stages[label + ".analysis"], count)
    if reliability or "reliability" in suites or any(s.startswith("reliability.") for s in stages):
        result["reliability"] = reliability_summary(reliability, stages, idle_start_times(folder / "events.txt", issues))
    if not runner:
        issues.append("runner.json is unavailable or incomplete")
    if issues:
        result["issues"] = issues
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directories", type=Path, nargs="+", help="AE run directories, kept separate by PID/session")
    args = parser.parse_args()
    if any(not folder.is_dir() for folder in args.directories):
        parser.error("Every input must be an existing run directory.")
    reports = [summarize(folder) for folder in args.directories]
    print(json.dumps(reports[0] if len(reports) == 1 else {"sessions": reports}, indent=2, allow_nan=False))
