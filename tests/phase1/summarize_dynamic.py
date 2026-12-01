"""Independently decode retained AE/CEP evidence with Pillow and recheck original-file hashes."""

import argparse
import hashlib
import json
from pathlib import Path

from PIL import Image


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def rgba(path):
    with Image.open(path) as image:
        if image.format != "PNG" or image.mode != "RGBA":
            raise ValueError(f"Expected native RGBA PNG: {path}")
        return hashlib.sha256(image.tobytes()).hexdigest()


def dynamic(directory):
    report = load(directory / "dynamic.json")
    result = {"scope": report["scope"], "suiteStatus": report["status"], "cases": {}, "pngsVerified": 0}
    for name, case in report["cases"].items():
        rows = result["cases"][name] = []
        by_time = {}
        for frame in case["frames"]:
            hashes = {role: rgba(Path(file)) for role, file in frame["files"].items()}
            if hashes != frame["rgba"] or len(hashes) != 8:
                raise ValueError(f"RGBA digest or PNG count differs in {name} frame {frame['frame']}")
            by_time[frame["frame"]] = hashes["sourceA"]
            with Image.open(frame["files"]["copyA"]) as baseline, Image.open(frame["files"]["copyOffA"]) as removed:
                right_half = (baseline.width // 2, 0, baseline.width, baseline.height)
                before, after = baseline.crop(right_half).getdata(), removed.crop(right_half).getdata()
                changed = sum(a != b for a, b in zip(before, after))
            if changed != frame["dependentPixelsChanged"]:
                raise ValueError(f"Dependent-layer pixel count differs in {name} frame {frame['frame']}")
            result["pngsVerified"] += len(hashes)
            rows.append({
                "frame": frame["frame"], "evaluates": frame["evaluates"], "nativeError": frame["source"]["expressionError"],
                "sourceRepeat": hashes["sourceA"] == hashes["sourceB"], "copyRepeat": hashes["copyA"] == hashes["copyB"],
                "sourceMatchesCopy": hashes["sourceA"] == hashes["copyA"],
                "sourceOffMatchesCopyOff": hashes["sourceOffA"] == hashes["copyOffA"],
                "ablatedRepeat": hashes["sourceOffA"] == hashes["sourceOffB"] and hashes["copyOffA"] == hashes["copyOffB"],
                "dependentPixelsChanged": changed,
                "panelMatchedNativeOracle": frame.get("panel", {}).get("status"), "panelError": frame.get("panel", {}).get("panelError"),
            })
        if 0 in by_time and 6 in by_time:
            changed_with_time = by_time[0] != by_time[6]
            if changed_with_time != case.get("sourceChangesAcrossTime"):
                raise ValueError(f"Independent time comparison differs for {name}")
            for row in rows:
                row["sourceChangedWithTime"] = changed_with_time
    return result


def mad(directory, source_hashes=None):
    report = load(directory / "mad-progress.json")
    inputs = load(directory / "mad-inputs.json")
    if source_hashes is None:
        source_hashes = {}
    projects = []
    for index, project in enumerate(report["projects"]):
        media = load(directory / f"mad-media-{index}.json")
        originals = [inputs[index], *media]
        mismatches = []
        for item in originals:
            path = Path(item["original"]).resolve()
            if path not in source_hashes:
                with path.open("rb") as stream:
                    source_hashes[path] = hashlib.file_digest(stream, "sha256").hexdigest()
            if source_hashes[path] != item["sha256"]:
                mismatches.append(item["original"])
        checks = []
        for ordinal, case in enumerate(project["cases"]):
            run = case.get("run") or {}
            entry = {"comp": case["comp"], "frame": case["frame"], "status": case["status"],
                     "panelError": run.get("panelError"), "sourceStateUnchanged": case.get("sourceStateUnchanged"),
                     "expressionFrames": []}
            for frame in run.get("frames", []):
                if not frame.get("expressionEvidence"):
                    continue
                hashes = {role: rgba(directory / filename) for role, filename in frame["expressionEvidence"].items()}
                row = {"layerId": frame["layerId"], "hashes": hashes, "copyRepeat": hashes["copy"] == hashes["copy-repeat"],
                       "expressionMismatch": frame.get("expressionMismatch")}
                if "source" in hashes:
                    row.update(sourceRepeat=hashes["source"] == hashes["source-repeat"], sourceMatchesCopy=hashes["source"] == hashes["copy"])
                entry["expressionFrames"].append(row)
            if case["status"] == "PASS":
                separate = [rgba(directory / f"mad-case-{ordinal}-{role}.png") for role in ("baseline", "direct", "repeat")]
                if separate != [case["baselineRGBA"], case["directSourceRGBA"], case["repeatRGBA"]] or len(set(separate)) != 1:
                    raise ValueError(f"Retained baseline / direct / repeat mismatch: {entry['comp']} frame {entry['frame']}")
                entry["independentBaselineMatchesBothDirectRenders"] = True
            checks.append(entry)
        projects.append({"project": Path(inputs[index]["original"]).name, "mediaFiles": len(media), "originalHashMismatches": mismatches,
                         "runnerProtection": project.get("protection"), "samples": checks})
    return projects


def closeout(directories):
    hashes, runs, originals, failures = {}, [], set(), []
    for directory in directories:
        inputs = load(directory / "mad-inputs.json")
        originals.update(Path(row["original"]).resolve() for row in inputs)
        projects = mad(directory, hashes)
        runner = load(directory / "runner.json")
        for project in projects:
            failures.extend(project["originalHashMismatches"])
        runs.append({"run": str(directory), "runnerStatus": runner["status"], "runnerErrors": runner.get("errors", []),
                     "processExit": runner.get("processExit"), "qaRemoved": runner.get("qaRemoved"),
                     "temporaryLinks": runner.get("frameLinksCleanup", {}).get("status"),
                     "privateCopies": runner.get("madCopyCleanup", {}).get("status"), "projects": projects})
    return {"originalAeps": len(originals), "uniqueOriginalMedia": len(set(hashes) - originals),
            "originalHashMismatches": sorted(set(failures)), "sha256": {str(p): digest for p, digest in hashes.items()},
            "runs": runs}


def case_key(project, case):
    selection = tuple(sorted((layer["index"], layer["name"]) for layer in case["layers"]))
    return project["sourceSHA256"], case["comp"], case["frame"], selection


def ranking(case):
    by_id = {layer["id"]: layer["index"] for layer in case["layers"]}
    return [{"index": by_id[row["id"]], **{k: v for k, v in row.items() if k != "id"}}
            for row in case["run"]["ranking"]]


def history(directories):
    current = {}
    for directory in directories:
        for project in load(directory / "mad-progress.json")["projects"]:
            for case in project["cases"]:
                current[case_key(project, case)] = (directory, case)
    old_dir = Path(__file__).resolve().parents[2] / "evidence/phase1/accepted"
    rows = []
    for report in sorted(old_dir.glob("mad-*.json")):
        for project in load(report)["suite"]["projects"]:
            for old in project["cases"]:
                key = case_key(project, old)
                row = {"project": project["title"], "comp": old["comp"], "frame": old["frame"],
                       "layers": list(key[-1]), "phase1Status": old["status"], "status": "NOT_RETESTED"}
                rows.append(row)
                if key not in current:
                    continue
                directory, new = current[key]
                row.update(run=str(directory), phase11Status=new["status"])
                if new["status"] != "PASS":
                    row.update(status="FAILED", error=new.get("error"))
                    continue
                row["currentBaselineRGBA"] = new["baselineRGBA"]
                row["currentDirectAndRepeatMatch"] = new["baselineRGBA"] == new["directSourceRGBA"] == new["repeatRGBA"]
                if old["status"] != "PASS":
                    row["status"] = "RECOVERED" if row["currentDirectAndRepeatMatch"] else "MISMATCH"
                    continue
                row["oldBaselineRGBA"] = old["baselineRGBA"]
                row["baselineIdentical"] = old["baselineRGBA"] == new["baselineRGBA"]
                row["oldRanking"], row["currentRanking"] = ranking(old), ranking(new)
                row["rankingIdentical"] = row["oldRanking"] == row["currentRanking"]
                current_layers = {layer["index"]: layer["id"] for layer in new["layers"]}
                details = []
                for layer in old["layers"]:
                    previous = old["stats"][str(layer["id"])]
                    now = new["stats"][str(current_layers[layer["index"]])]
                    details.append({"index": layer["index"], "name": layer["name"], "oldStats": previous, "newStats": now,
                                    "ablatedRGBAIdentical": previous["rgbaSHA256"] == now["rgbaSHA256"], "statsIdentical": previous == now})
                row["ablation"] = details
                row["status"] = "IDENTICAL" if row["baselineIdentical"] and row["currentDirectAndRepeatMatch"] and row["rankingIdentical"] and all(
                    x["statsIdentical"] for x in details) else "MISMATCH"
    return {"counts": {status: sum(row["status"] == status for row in rows)
                       for status in ("IDENTICAL", "RECOVERED", "MISMATCH", "FAILED", "NOT_RETESTED")},
            "identicalAblations": sum(layer["ablatedRGBAIdentical"] for row in rows for layer in row.get("ablation", [])), "samples": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=("dynamic", "mad", "closeout", "history"))
    parser.add_argument("directory", type=Path, nargs="+")
    args = parser.parse_args()
    directories = [path.resolve() for path in args.directory]
    if args.suite == "closeout":
        value = closeout(directories)
    elif args.suite == "history":
        value = history(directories)
    else:
        if len(directories) != 1:
            parser.error("dynamic and mad accept one run directory each")
        value = (dynamic if args.suite == "dynamic" else mad)(directories[0])
    print(json.dumps(value, ensure_ascii=False, indent=2))
