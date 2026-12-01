"""Summarize one PixelTrace scale run using its recorded timings and RSS samples."""

import argparse
import json
import math
from pathlib import Path
import sys


def number(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        return value
    return None


def read_object(path, issues):
    try:
        obj = json.loads(path.read_text(encoding="utf-8-sig"))
        if not isinstance(obj, dict):
            raise ValueError("expected a JSON object")
        return obj
    except (OSError, ValueError) as exc:
        issues.append(f"{path.name}: {exc}")
        return {}


def analysis_samples(path, issues):
    by_case = {}
    invalid = []
    try:
        with path.open(encoding="utf-8-sig") as source:
            for line_no, line in enumerate(source, 1):
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                    if not isinstance(row, dict):
                        raise ValueError("invalid sample")
                except ValueError:
                    invalid.append(line_no)
                    continue
                stage = row.get("stage")
                if isinstance(stage, str) and stage.endswith(".analysis"):
                    by_case.setdefault(stage[:-len(".analysis")], []).append(row)
    except (OSError, UnicodeError) as exc:
        issues.append(f"{path.name}: {exc}")
    if invalid:
        issues.append(f"{path.name}: {len(invalid)} invalid rows; first at line {invalid[0]}")
    return by_case


def memory_peaks(rows):
    ae, cep, combined = [], [], []
    for row in rows:
        a, c = number(row.get("aeRssBytes")), number(row.get("cepRssBytes"))
        # The collector records zero for an empty set of CEP processes. There
        # was no CEP working set to measure in that sample.
        if row.get("cep") == []:
            c = None
        if a is not None:
            ae.append(a)
        if c is not None:
            cep.append(c)
        if a is not None and c is not None:
            combined.append(a + c)
    return {
        "samples": len(rows), "aeSamples": len(ae), "cepSamples": len(cep), "pairedSamples": len(combined),
        "aePeakRssBytes": max(ae, default=None), "cepPeakRssBytes": max(cep, default=None),
        "simultaneousPeakRssBytes": max(combined, default=None),
    }


def timing_summary(values):
    values = [v for v in values if v is not None]
    return {"samples": len(values), "mean": round(sum(values) / len(values), 3) if values else None,
            "range": [min(values), max(values)] if values else None}


def summarize_case(case, samples):
    fixture = case.get("fixture") or {}
    roles = {layer["id"]: layer.get("role") for layer in fixture.get("layers", []) if "id" in layer}
    layers = []
    baseline = None
    for frame in case.get("frames") or []:
        if "layerId" not in frame:
            continue
        step = number(frame.get("hostRoundTripMs"))
        if frame["layerId"] is None:
            baseline = step
            continue
        decode = number(frame.get("mainThreadDecodeMs"))
        after = number(frame.get("afterDecodeUntilYieldMs"))
        layers.append({"layerId": frame["layerId"], "role": roles.get(frame["layerId"]), "stepMs": step,
                       "decodeMs": decode, "afterDecodeUntilYieldMs": after,
                       "workerDecodeMs": number(frame.get("workerDecodeMs")),
                       "workerComputeMs": number(frame.get("workerComputeMs")),
                       "decodeAndContinuationMs": round(decode + after, 2) if None not in (decode, after) else None})
    summary = {
        "status": case.get("status"), "width": fixture.get("width"), "height": fixture.get("height"),
        "cpuPath": case.get("cpuPath"), "timingTotalsMs": case.get("timingTotalsMs"),
        "analysisWallMs": number(case.get("analysisWallMs")), "baselineStepMs": baseline,
        "layerStepMs": timing_summary(row["stepMs"] for row in layers),
        "layerDecodeAndContinuationMs": timing_summary(row["decodeAndContinuationMs"] for row in layers),
        "layers": layers, "maxTimerExcessMs": number((case.get("eventLoop") or {}).get("maxExcessMs")),
        "analysisMemory": memory_peaks(samples),
    }
    for field in ("reason", "error", "protectionError"):
        if case.get(field):
            summary[field] = case[field]
    return summary


def summarize(folder):
    issues = []
    scale = read_object(folder / "scale.json", issues)
    runner = read_object(folder / "runner.json", issues)
    samples = analysis_samples(folder / "memory.jsonl", issues)
    cases = scale.get("cases") or {}
    expected = ["hd", "uhd", "par", "proxy"]
    if (scale.get("thirdParty") or {}).get("installed") is True:
        expected += ["sapphire-1", "sapphire-2"]
    labels = dict.fromkeys([*expected, *cases, *samples])
    result = {
        "scaleStatus": scale.get("status"), "runnerStatus": runner.get("status"),
        "cases": {key: summarize_case(cases.get(key) or {}, samples.get(key, [])) for key in labels},
    }
    if scale.get("errors"):
        result["scaleErrors"] = scale["errors"]
    if runner.get("errors"):
        result["runnerErrors"] = runner["errors"]
    if issues:
        result["inputIssues"] = issues
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_directory", type=Path)
    args = parser.parse_args()
    if not args.run_directory.is_dir():
        parser.error("run_directory must be an existing directory")
    # ASCII JSON remains portable when PowerShell redirects stdout on Windows.
    json.dump(summarize(args.run_directory), sys.stdout, indent=2, allow_nan=False)
    sys.stdout.write("\n")
