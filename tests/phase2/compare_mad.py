"""Read-only Phase 2 comparison against the four accepted Phase 1.1 MAD projects."""

import argparse
from collections import Counter
import json
from pathlib import Path
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/phase1"))
from summarize_dynamic import case_key, load, mad, ranking

HISTORY = ROOT / "evidence/phase1_1"
FINAL = ROOT / "evidence/phase2/final"
BASES = {"月一把.aep":"month", "木偶练习2.aep":"rig-checked",
         "南高静止.aep":"mad-regression", "无标题项目.aep":"mad-regression"}


def source(directory):
    return directory.relative_to(ROOT).as_posix()


def project(directory):
    rows = load(directory / "mad-progress.json")["projects"]
    if len(rows) != 1:
        raise ValueError("Expected one collected project per run")
    return rows[0]


def signature(case):
    indexes = {layer["id"]:layer["index"] for layer in case["layers"]}
    if len(indexes) != len(case["layers"]) or len(set(indexes.values())) != len(indexes):
        raise ValueError("Ambiguous source layer identity")
    frames = case["run"]["frames"]
    after = [r["layerId"] for r in frames[1:]]
    if (not frames or frames[0]["layerId"] is not None or sorted(after) != sorted(indexes)
            or set(str(i) for i in indexes) != set(case["stats"])
            or sorted(row["id"] for row in case["run"]["ranking"]) != sorted(indexes)):
        raise ValueError("Rendered, scored, ranked and selected layers differ")
    if (case["selection"]["comp"] != case["id"]
            or abs(case["selection"]["time"] - case["relativeTime"]) > 1e-6):
        raise ValueError("AE composition or playhead differs from the sample identity")
    display = ranking(case)
    return {"geometry":tuple(case[k] for k in ("width","height","relativeTime","displayStartTime","expectedQueueTime")),
            "baseline":case["baselineRGBA"], "stats":{index:case["stats"][str(id_)] for id_, index in indexes.items()},
            "numericRanking":[[row[k] for k in ("index","name","mean","percent","peak")] for row in display],
            "ranking":display}


def media_catalog(directory):
    return {m["rel"]:(m["bytes"], m["sha256"]) for m in load(directory / "mad-media-0.json")}


def expressions(checked, case):
    indexes = {layer["id"]:layer["index"] for layer in case["layers"]}
    return {indexes[row["layerId"]] if row["layerId"] is not None else "baseline": row["hashes"]
            for row in checked["expressionFrames"]}


def compare(directory, originals):
    current = project(directory)
    title = current["title"]
    prev = sorted(p.parent for p in (HISTORY / BASES[title]).glob("*/mad-progress.json") if project(p.parent)["title"] == title)
    if not prev:
        raise ValueError("Historical project missing")
    base = project(prev[0])
    if current["sourceSHA256"] != base["sourceSHA256"]:
        raise ValueError("AEP identity differs from historical fixture")
    historic = {case_key(base,c):c for c in base["cases"]}
    if len(historic) != len(base["cases"]):
        raise ValueError("Duplicate historical sample key")
    for other in prev[1:]:
        repeat = project(other)
        records = {case_key(repeat,c):c for c in repeat["cases"]}
        if set(records) != set(historic) or any(signature(historic[k]) != signature(records[k]) for k in historic):
            raise ValueError("Historical repeated runs disagree")

    runner = load(directory / "runner.json")
    failures, rows, seen = [], [], set()
    # Rehash each original on disk and use Pillow on retained direct, repeat,
    # baseline and expression evidence. The original ablation PNG hard links
    # were deliberately cleaned; compare their measured RGBA digests below.
    verified = mad(directory, originals)[0]
    prior = mad(prev[0], originals)[0]
    old_checked = {case_key(base,c):s for c,s in zip(base["cases"], prior["samples"], strict=True)}
    for case, checked in zip(current["cases"], verified["samples"], strict=True):
        key = case_key(current, case)
        row = {"comp":case["comp"], "frame":case["frame"], "layerIndexes":[i for i,name in key[-1]],
               "sampleStatus":case["status"]}
        rows.append(row)
        if key in seen:
            failures.append("duplicateCurrentSample")
        seen.add(key)
        old = historic.get(key)
        if case["status"] != "PASS" or case.get("sourceStateUnchanged") is not True:
            row["comparison"] = "FAILED_SAMPLE"
            row["detail"] = (case.get("run") or {}).get("panelError") or case.get("error") or "sourceStateUnchanged failed"
            failures.append("failedSample")
            continue
        if not checked.get("independentBaselineMatchesBothDirectRenders"):
            failures.append("retainedSourceEvidence")
        cleanup = case["run"].get("cleanup") or {}
        if "pending" not in cleanup or cleanup["pending"] is not None or cleanup.get("residualPaths") != []:
            failures.append("sampleCleanup")
        actual = signature(case)
        if old is None:
            row["comparison"] = "NO_DESIGNATED_BASELINE"
            continue
        before = signature(old)
        layer_stats = [i for i,s in before["stats"].items() if s == actual["stats"][i]]
        rgba = [i for i,s in before["stats"].items() if s["rgbaSHA256"] == actual["stats"][i]["rgbaSHA256"]]
        old_expr = expressions(old_checked[key], old)
        new_expr = expressions(checked, case)
        checks = {"sameGeometryAndTime":before["geometry"] == actual["geometry"],
                  "sameBaselineRGBA":before["baseline"] == actual["baseline"],
                  "sameMappedRanking":before["numericRanking"] == actual["numericRanking"],
                  "sameExpressionEvidence":old_expr == new_expr if old_expr or new_expr else None}
        row.update(checks, ablationRGBAMatches=len(rgba), fullLayerStatsMatches=len(layer_stats),
                   sameRankingDisplay=before["ranking"] == actual["ranking"],
                   retainedExpressionPNGs=sum(len(roles) for roles in new_expr.values()))
        row["comparison"] = "IDENTICAL" if (all(v is not False for v in checks.values()) and
            len(rgba) == len(layer_stats) == len(case["layers"])) else "MISMATCH"
        if row["comparison"] == "MISMATCH":
            row["mismatchingIndices"] = sorted(set(before["stats"]) - set(layer_stats))
            failures.append("pixelStatsOrRanking")
    missing = [{"comp":k[1],"frame":k[2],"layerIndexes":[i for i,_ in k[3]]} for k in sorted(set(historic)-seen)]
    if current.get("errors"):
        failures.append("projectErrors")
    cleanup = current.get("cleanup") or {}
    copies = runner.get("madCopyCleanup") or {}
    links = runner.get("frameLinksCleanup") or {}
    protection = {"sourceHashMatchesHistorical":current["sourceSHA256"] == base["sourceSHA256"],
                  "originalsRehashedMatch":not verified["originalHashMismatches"] and not prior["originalHashMismatches"],
                  "mediaCatalogMatchesHistorical":media_catalog(prev[0]) == media_catalog(directory),
                  "hostVerifiedOriginalsAndCopy":all(current.get("protection",{}).get(k) is True
                      for k in ("aepOriginal","copyUnchanged","allMediaOriginals")) and runner.get("sourceAepHashesUnchanged") is True,
                  "ownedSessionClean":cleanup.get("remainingItems") == [] and (cleanup.get("queueCount") == 0
                      or cleanup.get("originalQueueUnchanged") is True),
                  "frameLinksRemoved":links.get("status") == "PASS",
                  "privateCopiesRemoved":copies.get("status") == "PASS" and copies.get("copiesDirectoryAbsent") is True,
                  "qaPanelRemoved":runner.get("qaRemoved") is True,
                  "normalExit":runner.get("exitCode") == 0 and runner.get("processExit") == "normal"
                      and runner.get("remainingAeProcesses") == []}
    failures += [k for k,v in protection.items() if not v]
    coverage = current.get("coverage",{})
    gaps = {k:v for k,v in coverage.items() if v != "PASS"}
    lost = [k for k,v in base["coverage"].items() if v == "PASS" and coverage.get(k) != "PASS"]
    expected_partial = (current["status"] == "PARTIAL" and runner.get("errors") == ["CEP: mad: PARTIAL"]
                        and runner.get("status") == "FAIL" and bool(gaps))
    if not (expected_partial or (runner["status"] == "PASS" and current["status"] == "PASS" and not runner.get("errors"))):
        failures.append("runnerFailure")
    limited = bool(missing or lost or any(r["comparison"] == "NO_DESIGNATED_BASELINE" for r in rows))
    return {"project":title, "source":source(directory), "historicalSources":[source(p) for p in prev],
            "comparisonStatus":"FAIL" if failures else "INCOMPLETE" if limited else "MATCH",
            "runnerStatus":runner["status"], "projectStatus":current["status"], "coverageGaps":gaps,
            "coveredFeatures":sorted(k for k,v in coverage.items() if v == "PASS"),
            "coverageLossVsPrior":lost, "expectedCoverageOnlyRunnerFailure":expected_partial and not failures,
            "historicalSamples":len(historic), "samples":rows, "missingHistoricalSamples":missing,
            "independentlyDecodedBaselineDirectRepeatPNGs":sum(3 for s in verified["samples"]
                if s.get("independentBaselineMatchesBothDirectRenders")),
            "mediaOriginals":verified["mediaFiles"], "protectionAndCleanup":protection,
            "issues":sorted(set(failures))}


def run(watch):
    reports, originals, aeps = {}, {}, set()
    while True:
        # The queue writer can be in the middle of replacing its progress JSON.
        for read_attempt in range(5):
            try:
                exits = {r["suite"]:r["code"] for r in load(FINAL / "suite-exits.json") if r["suite"].startswith("mad-")}
                break
            except (OSError, ValueError):
                if read_attempt == 4:
                    raise
                time.sleep(.2)
        for suite, code in exits.items():
            if suite in reports:
                continue
            try:
                completed = sorted((FINAL / suite).glob("*/runner.json"))
                if len(completed) != 1:
                    raise ValueError("Expected exactly one completed runner in this suite")
                record = compare(completed[0].parent, originals)
                aeps.update(Path(row["original"]).resolve() for row in load(completed[0].parent / "mad-inputs.json"))
                if code != (0 if record["runnerStatus"] == "PASS" else 1):
                    record["issues"].append("suiteExitCode")
                    record["comparisonStatus"] = "FAIL"
            except (OSError, ValueError, KeyError, IndexError) as exc:
                record = {"comparisonStatus":"FAIL", "issues":[str(exc)]}
            reports[suite] = dict(record, suiteExitCode=code)
            print(suite, reports[suite]["comparisonStatus"], flush=True)
        ready = len(reports) == len(BASES)
        if ready or not watch:
            break
        time.sleep(10)
    checked = [s for row in reports.values() for s in row.get("samples",[])]
    statuses = {row["comparisonStatus"] for row in reports.values()}
    all_titles = {r.get("project") for r in reports.values()} == set(BASES)
    status = "FAIL" if "FAIL" in statuses else "MATCH" if ready and all_titles and statuses == {"MATCH"} else "INCOMPLETE"
    summary = {"comparisonStatus":status, "scope":"Phase 1.1 designated samples against final Beta",
               "layerMapping":"Same project SHA-256, composition, source frame, sorted source-layer index and exact name; host IDs are local to each import",
               "originalFilesRehashed":len(originals), "originalAepsRehashed":len(aeps & set(originals)),
               "uniqueOriginalMediaRehashed":len(set(originals)-aeps), "projects":len(reports), "samples":len(checked),
               "coveredFeaturesAcrossProjects":sorted({k for r in reports.values() for k in r.get("coveredFeatures",[])}),
               "sampleComparisons":dict(Counter(s["comparison"] for s in checked)),
               "ablationRGBAMatches":sum(s.get("ablationRGBAMatches",0) for s in checked),
               "retainedBaselineDirectRepeatPNGsDecoded":sum(r.get("independentlyDecodedBaselineDirectRepeatPNGs",0)
                    for r in reports.values()), "results":reports}
    output = FINAL / "mad-comparison.json"
    temp = output.with_suffix(".tmp")
    temp.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    temp.replace(output)
    return status


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wait", action="store_true", help="Read each MAD batch after its runner and exit record are complete.")
    raise SystemExit(0 if run(parser.parse_args().wait) == "MATCH" else 1)
