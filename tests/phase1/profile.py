"""Aggregate actual CEP stress runs. Historical timings without stage samples are never substituted."""

import argparse
from collections import defaultdict
import json
import math
from pathlib import Path
from statistics import mean, median
import sys

from summarize import memory_stages, memory_summary


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def duration(value):
    require(type(value) in (float, int) and math.isfinite(value) and value >= 0, f"Missing or invalid timing: {value}")
    return value


def stats(values):
    return {"mean": round(mean(values), 3), "median": round(median(values), 3), "max": round(max(values), 3)}


def fingerprints(verification):
    require(verification["width"] == 3840 and verification["height"] == 2160, "Expected 3840 × 2160")
    return {None: verification["baselineSHA256"], **{r["name"]: r["sha256"] for r in verification["checks"]}}


def profile_case(section, memory, previous):
    n, run = section["candidateCount"], section["run"]
    require(section["status"] == run["status"] == "PASS" and section["sourceStateUnchanged"]
            and section["rankingMatchesRGBA"], "Pixel, ranking or source-state test failed")
    frames = run["frames"]
    require(len(frames) == n + 1 and frames[0]["layerId"] is None, "Incomplete frame sequence")
    require(fingerprints(run["verification"]) == previous and len(previous) == n + 1,
            "RGBA fingerprints differ from the approved Phase 1 fixture")
    recorded = defaultdict(list)
    for sample in run["profile"]:
        recorded[sample["stage"]].append(duration(sample["ms"]))
    for stage in ("pngRead", "pngDecode"):
        require(len(recorded[stage]) == len(frames), f"Incomplete {stage} measurements")
    for stage in ("region", "ranking", "display", "pixelCopy", "difference"):
        require(recorded[stage], f"Missing {stage} measurements")
    bridge = {r["method"]: r for r in run["bridge"] if r["method"] in ("begin", "finish") and r["ok"]}
    protocol = [bridge["begin"], *frames, bridge["finish"]]
    require(all(r.get("taskId") and r.get("requestId") for r in protocol)
            and len({r["taskId"] for r in protocol}) == 1 and len({r["requestId"] for r in protocol}) == len(protocol),
            "Missing task identity or repeated request identity")
    host = [duration(r["hostMs"]) for r in protocol]
    rt = [duration(r.get("hostRoundTripMs", r.get("elapsedMs"))) for r in protocol]
    rq = [duration(f["rqRenderMs"]) for f in frames]
    wall = duration(run["analysisWallMs"])
    require(wall > 0, "Empty end-to-end timing window")
    # Each bucket contributes once to wall. The RPC and worker round trips are
    # envelopes; task-specific work inside them must be removed before addition.
    stages = {
        "initialization": duration(run["firstStepSentAtMs"] - run["clickStartMs"]) - (rt[0] - host[0]),
        "baselineRenderIncludingPng": rq[0], "ablationRenderIncludingPng": sum(rq[1:]),
        "hostFramePreparationAndRemoval": sum(host[1:-1]) - sum(rq),
        "cepTransportAndDispatch": sum(rt) - sum(host),
        "cleanup": host[-1],
        **{s: sum(recorded[s]) for s in ("pngRead", "pngDecode", "pixelCopy", "difference", "region", "ranking", "display")},
        "qaHardlink": sum(duration(f["qaLinkMs"]) for f in frames),
    }
    stages["other"] = wall - sum(stages.values())
    require(min(stages.values()) >= -1, f"Clock mismatch or overlapping stages: {stages}")
    file_windows, outside = [], []
    for f in frames:
        birth = int(f["fileCreatedNs"])
        modified = int(f["fileLastWriteNs"])
        # Compare epoch clocks only for containment. Allow one tick of AE's
        # integer-millisecond timer at each end. Never coerce missing data to 0.
        span_ms = (modified - birth) / 1_000_000
        if (birth < (f["rqStartMs"]-1)*1_000_000 or modified >= (f["rqEndMs"]+1)*1_000_000
                or span_ms < 0 or span_ms > f["rqRenderMs"] + 1):
            outside.append(f["completed"])
        else:
            file_windows.append(span_ms)
    peak = memory_summary(memory, max)
    require(peak["combinedRssBytes"] is not None, "Missing paired AE and CEP working-set measurement")
    ready = [s["observedAtMs"] for s in run["profile"] if s["stage"] == "resultReady"]
    require(len(ready) == 1, "Missing result availability marker")
    # A second, disjoint partition of the same native render envelope. The
    # output window includes any encoder work after the output file is created.
    # It measures file visibility and must never be labelled a physical disk latency.
    png_partition = None
    if not outside and all(span <= native for span, native in zip(file_windows, rq)):
        png_partition = {
            "baselineOutsideOutputWindowMs": round(rq[0] - file_windows[0], 4),
            "ablationsOutsideOutputWindowsMs": round(sum(rq[1:]) - sum(file_windows[1:]), 4),
            "creationToLastWriteMs": round(sum(file_windows), 4),
        }
    return {
        "label": run["label"], "taskId": protocol[0]["taskId"], "wallMs": wall,
        "singleLayerNativeMs": mean(rq[1:]), "singleLayerHostRoundTripMs": mean(rt[2:-1]),
        "peakCombinedRssBytes": peak["combinedRssBytes"], "memorySamples": peak["validSamples"]["combinedRssBytes"],
        "eventLoop": run["eventLoop"], "exclusiveMs": {k: round(v, 4) for k, v in stages.items()},
        "nested": {
            "workerInitializationMs": round(sum(recorded["workerInitialization"]), 3),
            "resultReadyToObservedUiMs": round(run["clickStartMs"] + wall - ready[0], 3),
            "workerRoundTripMs": round(sum(recorded["workerRoundTrip"]), 3),
            "ntfsCreateToLastWriteSumMs": round(sum(file_windows), 3) if not outside else None,
            "matchedFileWindows": len(file_windows), "rejectedFileWindows": outside,
            "pngWriteUpperBoundMs": sum(rq),
        },
        "nativeRenderPartitionMs": png_partition,
    }


def aggregate(folders, reference_file):
    baseline = json.loads(reference_file.read_bytes())["cases"]
    sizes = {n: [] for n in (10, 30, 50)}
    result = {"status": "INCOMPLETE", "sizes": {}, "issues": []}
    seen = set()
    for folder in folders:
        try:
            runner = json.loads((folder / "runner.json").read_bytes())
            require(runner.get("status") == "PASS" and runner.get("processExit") == "normal"
                    and runner.get("remainingAeProcesses") == [] and runner.get("qaRemoved") is True,
                    "Stress runner did not confirm a clean exit")
            stages = memory_stages(folder / "memory.jsonl", result["issues"])
            stress = json.loads((folder / "stress.json").read_bytes())
            if stress["status"] != "PASS":
                result["issues"].append(f"{folder.name}: stress suite did not pass: {stress.get('errors')}")
            for key, section in stress["cases"].items():
                try:
                    n = section["candidateCount"]
                    prev = baseline[f"stress-{n}"]["run"]
                    row = profile_case(section, stages[key + ".analysis"], fingerprints(prev["verification"]))
                    require(row["taskId"] not in seen, "Duplicate analysis in input")
                    seen.add(row["taskId"])
                    sizes[n].append({**row, "session": folder.name})
                except (KeyError, TypeError, ValueError) as exc:
                    result["issues"].append(f"{folder.name}/{key}: {exc}")
        except (OSError, KeyError, TypeError, ValueError) as exc:
            result["issues"].append(f"{folder.name}: {exc}")
    for n, rows in sizes.items():
        if len(rows) < 3:
            result["issues"].append(f"{n} layers: {len(rows)} valid real repetitions, at least 3 required")
        summary = {"repetitions": len(rows), "runs": rows}
        result["sizes"][str(n)] = summary
        if rows:
            for quantity in ("wallMs", "singleLayerNativeMs", "singleLayerHostRoundTripMs", "peakCombinedRssBytes"):
                summary[quantity] = stats([r[quantity] for r in rows])
            summary["stages"] = {
                k: {**stats([r["exclusiveMs"][k] for r in rows]),
                    "pctOfTotalWall": round(100*sum(r["exclusiveMs"][k] for r in rows)/sum(r["wallMs"] for r in rows), 4)}
                for k in rows[0]["exclusiveMs"]
            }
            for metric in ("ntfsCreateToLastWriteSumMs", "pngWriteUpperBoundMs", "workerRoundTripMs"):
                values = [r["nested"][metric] for r in rows]
                summary[metric] = stats(values) if None not in values else None
            if all(r["nativeRenderPartitionMs"] is not None for r in rows):
                summary["nativeRenderPartition"] = {
                    metric: {**stats([r["nativeRenderPartitionMs"][metric] for r in rows]),
                             "pctOfTotalWall": round(100*sum(r["nativeRenderPartitionMs"][metric] for r in rows)
                                                     / sum(r["wallMs"] for r in rows), 4)}
                    for metric in rows[0]["nativeRenderPartitionMs"]
                }
            previous_wall = baseline[f"stress-{n}"]["run"]["analysisWallMs"]
            summary["phase1WallMs"] = previous_wall
            summary["meanWallChangePct"] = round(100*(mean(r["wallMs"] for r in rows) / previous_wall - 1), 2)
    if not result["issues"]:
        result["status"] = "PASS"
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directories", type=Path, nargs="+", help="Session folders containing stress.json and memory.jsonl")
    parser.add_argument("--reference", type=Path, default=Path(__file__).resolve().parents[2] / "evidence/phase1/accepted/stress.json")
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    report = aggregate(args.directories, args.reference)
    content = json.dumps(report, indent=2, ensure_ascii=False, allow_nan=False)
    if args.out:
        args.out.write_text(content + "\n", encoding="utf-8")
    else:
        print(content)
    sys.exit(0 if report["status"] == "PASS" else 1)
