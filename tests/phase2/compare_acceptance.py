"""Compare completed Beta CEP runs with Phase 1.1 pixel, ranking and recovery evidence."""

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import sys

from PIL import Image


ROOT = Path(__file__).resolve().parents[2]
ROLES = ("sourceA", "sourceB", "copyA", "copyB", "sourceOffA", "sourceOffB", "copyOffA", "copyOffB")


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def source(path):
    return str(path.resolve().relative_to(ROOT).as_posix()) if path.resolve().is_relative_to(ROOT) else str(path)


def history_file(directory, name):
    files = list(directory.glob("*/" + name + ".json"))
    if len(files) != 1:
        raise ValueError(f"Expected one frozen {name} result in {directory}, found {len(files)}")
    return files[0]


def ranking(run):
    return [[r[key] for key in ("name", "mean", "ratioText", "peak")] for r in run["ranking"]]


def stress(before, now, old_dir, new_dir):
    rows, issues = [], []
    expected = {(n, i) for n in (10, 30, 50) for i in (1, 2, 3)}
    def cases(report):
        result = {(r["candidateCount"], r["round"]): r for r in report["cases"].values()}
        if set(result) != expected or len(report["cases"]) != 9:
            raise ValueError("Expected exactly three independent repetitions at each 4K size")
        return result
    baseline, candidate = cases(before), cases(now)
    for key in sorted(expected):
        old, new = baseline[key], candidate[key]
        a, b = old["run"]["verification"], new["run"]["verification"]
        n, repeat = key
        same_format = all(v["width"] == 3840 and v["height"] == 2160 and v["threshold"] == 8 for v in (a,b))
        paired = [(x,y) for x,y in zip(a["checks"], b["checks"])]
        match_count = int(a["baselineSHA256"] == b["baselineSHA256"])
        mismatches = []
        for x,y in paired:
            if (x["name"], x["index"], x["sha256"]) == (y["name"], y["index"], y["sha256"]):
                match_count += 1
            else:
                mismatches.append(y["name"])
        metrics_match = all({k:v for k,v in x.items() if k not in ("id", "sha256")} ==
                            {k:v for k,v in y.items() if k not in ("id", "sha256")} for x,y in paired)
        ranks_match = ranking(old["run"]) == ranking(new["run"])
        verified = (same_format and match_count == n+1 and len(a["checks"]) == len(b["checks"]) == n
                    and len(new["run"]["frames"]) == n+1 and metrics_match and ranks_match and new["sourceStateUnchanged"]
                    and new["rankingMatchesRGBA"] and new["run"]["status"] == new["status"] == "PASS")
        rows.append({"layers": n, "repetition": repeat, "expectedFrames": n+1, "matchingRGBA": match_count,
                     "changedLayers": mismatches, "metricsMatch": metrics_match, "rankingMatches": ranks_match,
                     "sourceUnchanged": new["sourceStateUnchanged"], "casePassed": verified})
        if not verified:
            issues.append(f"{n} layers, repetition {repeat}")
    archives = []
    for directory, report in [(old_dir, baseline), (new_dir, candidate)]:
        v = report[(50,1)]["run"]["verification"]
        digests = {"baseline":v["baselineSHA256"], **{r["name"]:r["sha256"] for r in v["checks"]}}
        archive = directory/"stress-frames"
        if {p.stem for p in archive.glob("*.png")} != set(digests):
            raise ValueError(f"Expected baseline and all 50 retained stress images in {archive}")
        for name, digest in digests.items():
            with Image.open(archive/(name+".png")) as png:
                if (png.format != "PNG" or png.mode != "RGBA" or png.size != (3840,2160)
                        or sha256(png.tobytes()).hexdigest() != digest):
                    raise ValueError(f"Retained 4K PNG differs from actual run hash: {archive}/{name}.png")
        archives.append({"directory":source(archive),"decodedRGBA":len(digests)})
    return {"cases": rows, "matchingFrames":sum(r["matchingRGBA"] for r in rows),
            "expectedFrames":279,"independentlyDecodedArchives":archives,
            "method":"All 279 full RGBA SHA-256 records paired by layer and repetition. Each retained 51-image archive independently decoded with Pillow.",
            "issues":issues}


def read_dynamic_frame(folder, case, frame):
    n = frame["frame"]
    files = frame["files"]
    if set(files) != set(ROLES):
        raise ValueError(f"Missing native render role in {case}:{n}")
    hashes = {}
    for role in ROLES:
        recorded = Path(files[role])
        # Look in the chosen run, even when it has moved since capture.
        path = folder / f"dynamic-{case}-{n}" / recorded.name
        with Image.open(path) as png:
            if png.format != "PNG" or png.mode != "RGBA" or png.size != (128,80):
                raise ValueError(f"Invalid native RGBA fixture: {path}")
            hashes[role] = sha256(png.tobytes()).hexdigest()
    if hashes != frame["rgba"]:
        raise ValueError(f"Decoded native PNGs disagree with recorded full-frame hashes at {folder.name}/{case}:{n}")
    return hashes


def oracle(hashes, case, frame):
    state = frame["source"]
    if case["setup"].get("assignmentError") or not state["enabled"] or state["expressionError"] or state["evaluationError"]:
        return "expression error"
    on = [hashes[k] for k in ROLES[:4]]
    off = [hashes[k] for k in ROLES[4:]]
    return "render" if len(set(on)) == len(set(off)) == 1 else "uncertain"


def panel_class(frame):
    p = frame["panel"]
    if p["status"] != "PASS" or p["cleanup"] != {"pending":None,"residualPaths":[]}:
        return "failed verification"
    if p["ranking"] and not p["panelError"]:
        v = p["verification"]
        if [v["baselineRGBA"], v["ablatedRGBA"]] == [frame["rgba"]["sourceA"], frame["rgba"]["sourceOffA"]]:
            return "render"
    if not p["ranking"] and p["panelError"]:
        if "结果不确定" in p["panelError"]:
            return "uncertain"
        if "表达式报错" in p["panelError"]:
            return "expression error"
    return "unexpected panel result"


def dynamic(before, now, old_dir, new_dir):
    history, current = before["cases"], now["cases"]
    if set(history) != set(current) or len(current) != 15:
        raise ValueError("Expected the complete fifteen-case expression matrix")
    counts, rows, issues = Counter(), [], []
    role_matches = Counter()
    for name, case in current.items():
        old = {f["frame"]:f for f in history[name]["frames"]}
        fresh = {f["frame"]:f for f in case["frames"]}
        if set(old) != {0,6} or set(fresh) != {0,6}:
            raise ValueError(f"Expected native frame 0 and 6 for {name}")
        for n in (0,6):
            a, b = old[n], fresh[n]
            a_hash, b_hash = read_dynamic_frame(old_dir,name,a), read_dynamic_frame(new_dir,name,b)
            changed = [role for role in ROLES if a_hash[role] != b_hash[role]]
            role_matches.update(role for role in ROLES if role not in changed)
            old_class, new_class = oracle(a_hash,history[name],a), oracle(b_hash,case,b)
            actual = panel_class(b)
            counts[actual] += 1
            verified = actual == new_class == old_class == a["expectedResult"] == b["expectedResult"] == panel_class(a)
            rows.append({"case":name,"frame":n,"historicalClass":old_class,"nativeClass":new_class,"panelClass":actual,
                         "sourceRGBAMatchesHistory":a_hash["sourceA"] == b_hash["sourceA"],
                         "ablatedSourceRGBAMatchesHistory":a_hash["sourceOffA"] == b_hash["sourceOffA"],
                         "differentRolesAcrossRuns":changed,"matchesOracleAndClassHistory":verified})
            if not verified:
                issues.append(f"{name} frame {n}: {old_class} / {new_class} / {actual}")
            if changed and name in ("time", "valueAtTime", "dependency"):
                issues.append(f"Deterministic fixture {name} frame {n}: native RGBA changed across runs for {changed}")
    return {"cases":rows,"classCounts":dict(counts),"points":len(rows),"decodedPNGsPerRun":len(rows)*len(ROLES),
            "matchingRGBAPairs":sum(role_matches.values()), "matchingPairsByRole":dict(role_matches),
            "allHistoricalNativeFramesIdentical":sum(role_matches.values()) == len(rows)*len(ROLES),
            "allPanelClassificationsMatchCurrentOracle":all(r["panelClass"] == r["nativeClass"] for r in rows),
            "issues":issues}


def reliability(before, now, old_dir, new_dir):
    old, new = before["rounds"], now["rounds"]
    if len(old) != 10 or len(new) != 10:
        raise ValueError("Expected ten reliability rounds")
    rows, issues = [], []
    for i,(a,b) in enumerate(zip(old,new),1):
        eq_hashes = sum(x == y for x,y in zip(a["pixels"]["hashes"],b["pixels"]["hashes"]))
        exact = eq_hashes == len(a["pixels"]["hashes"]) == len(b["pixels"]["hashes"]) == 3
        clean = (b["sourceAndQueueMatch"] and all(b[k] == [] for k in
                 ("queueAfter","tempItemsAfter","newTempDirs","sourcePathResidue")) and b["pending"] is None)
        verified = (a["label"] == b["label"] == f"reliability.round{i:02d}" and exact and b["pixels"] == a["pixels"]
                    and ranking(b["analysis"]) == ranking(a["analysis"]) and clean and b["progressSequence"] == [0,1,2,3]
                    and b["status"] == "PASS" and b["analysis"]["status"] == "PASS")
        rows.append({"round":i,"matchingRGBA":eq_hashes,"progress":b["progressSequence"],
                     "sourceQueueAndCleanup":clean,"casePassed":verified})
        if not verified:
            issues.extend([f"Round {i}: {detail}" for detail in b["errors"]] or [f"Round {i}: regression"])
    cases = {name:c.get("status") for name,c in now["cases"].items()}
    scratch_ok = now["scratchHashBefore"] == now["scratchHashAfter"] and now["fixtureRemoved"] and not now["residualDirs"]
    # Some historical cases return nested checks without a top-level status. Suite status covers those.
    if set(cases) != set(before["cases"]) or "FAIL" in cases.values() or not scratch_ok:
        issues.append("Additional recovery cases, scratch hash or fixture/temporary cleanup")
    return {"rounds":rows,"matchingFrames":sum(r["matchingRGBA"] for r in rows),
            "caseStatuses":cases,"scratchHashAndCleanup":scratch_ok,"issues":issues}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("stress","dynamic","reliability"):
        parser.add_argument("--"+name, type=Path, required=True, help="CEP run directory containing the suite report")
    parser.add_argument("--history", type=Path, default=ROOT/"evidence/phase1_1")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    result = {"status":"PASS", "suites":{}}
    for name, subdir, audit in (("stress","stress",stress),("dynamic","final-dynamic",dynamic),
                                ("reliability","regression",reliability)):
        current = getattr(args,name) / (name+".json")
        old = history_file(args.history/subdir,name)
        a, b = load(old), load(current)
        row = audit(a,b,old.parent,current.parent)
        if a.get("status") != "PASS" or b.get("status") != "PASS":
            row["issues"].append("Input suite status: "+str(a.get("status"))+" / "+str(b.get("status")))
        receipt = load(current.parent/"runner.json")
        row["hostCloseout"] = {k: receipt.get(k) for k in ("status","exitCode","processExit","remainingAeProcesses","qaRemoved")}
        if (receipt.get("exitCode") != 0 or receipt.get("processExit") != "normal"
                or receipt.get("remainingAeProcesses") != [] or not receipt.get("qaRemoved")):
            row["issues"].append("Host process or QA extension did not close cleanly")
        row.update({"historical":source(old), "beta":source(current),"status":"FAIL" if row["issues"] else "PASS"})
        result["suites"][name] = row
        if row["issues"]:
            result["status"] = "FAIL"
    args.output.write_text(json.dumps(result,ensure_ascii=False,indent=2)+"\n",encoding="utf-8")
    print(result["status"], source(args.output))
    return result["status"] != "PASS"


if __name__ == "__main__":
    sys.exit(main())
