"""Compare the output of two complete CEP scale runs by composition and target layer."""

import argparse
import json
from pathlib import Path

from summarize import summarize


def fingerprint(case):
    layers = {layer["id"]: layer["role"] for layer in case["fixture"]["layers"]}
    pixels = {}
    for frame in case["frames"]:
        role = "baseline" if frame["layerId"] is None else layers[frame["layerId"]]
        if role in pixels or not frame.get("rgbaSHA256"):
            raise ValueError(f"Missing or duplicate RGBA digest for {role}")
        pixels[role] = frame["rgbaSHA256"]
    return pixels


def pixel_statistics(case):
    fields = ("changed", "outside", "insideUnchanged", "wrongColorPixels",
              "bounds", "mean", "percentOver8", "peak", "sample")
    return {role: {key: values[key] for key in fields} for role, values in case["pixels"].items()}


def technical_error(case):
    # 0.1's alert included the dismiss button in the captured text.
    return case.get("technicalError") or (case.get("panelError") or "").removesuffix("×")


def compare(before, after):
    runs = [json.loads((path / "scale.json").read_text(encoding="utf-8")) for path in (before, after)]
    summaries = [summarize(path) for path in (before, after)]
    if any(s["scaleStatus"] != "PASS" or s["runnerStatus"] != "PASS" for s in summaries):
        raise ValueError("Both the panel and the launcher must have passed in each run.")
    cases = [r["cases"] for r in runs]
    if set(cases[0]) != set(cases[1]):
        raise ValueError("The runs exercised different scenarios.")
    result = {}
    passed = True
    for label, original in cases[0].items():
        candidate = cases[1][label]
        if original["status"] == candidate["status"] == "SKIP":
            result[label] = {"status": "SKIP"}
            continue
        if original["status"] != "PASS" or candidate["status"] != "PASS":
            raise ValueError(f"Missing successful case in one run: {label}")
        left, right = fingerprint(original), fingerprint(candidate)
        same = {
            "identicalRGBA": left == right,
            "identicalGlobalRanking": original.get("globalRanking") == candidate.get("globalRanking"),
            "identicalLocalRanking": original.get("localProbes") == candidate.get("localProbes"),
            "identicalPixelStatistics": pixel_statistics(original) == pixel_statistics(candidate),
        } if left or right else {"samePreRenderRejection": bool(technical_error(original)) and
                                technical_error(original) == technical_error(candidate)}
        passed &= all(same.values())
        result[label] = {"framesCompared": len(left), **same}
    return {"status": "PASS" if passed else "FAIL", "cases": result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("before", type=Path)
    parser.add_argument("after", type=Path)
    args = parser.parse_args()
    report = compare(args.before, args.after)
    print(json.dumps(report, indent=2))
    raise SystemExit(report["status"] != "PASS")
