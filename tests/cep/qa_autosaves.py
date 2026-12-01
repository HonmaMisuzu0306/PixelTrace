"""Inventory or remove AE's fixture autosaves from exited Phase 1.1 QA sessions."""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat
import tempfile

import psutil

from run import check_plain_path, file_sha256, frame_birth_ns


ROOT = Path(__file__).resolve().parents[2] / "evidence" / "phase1_1"
RECEIPT = ROOT / "qa-autosaves-cleanup.json"
SESSION = re.compile(r"__PIXELTRACE_TMP__(phase1|scale)-[a-z0-9_]+")
AUTODIRS = ("Adobe After Effects 自动保存", "Adobe After Effects Auto-Save", "Auto-Save")
FILENAME = re.compile(r"fixture(?:自动保存| auto-save) [1-9][0-9]*\.aep", re.IGNORECASE | re.ASCII)


def plain_file(path):
    check_plain_path(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not info.st_ino:
        raise ValueError(f"Not a single regular file: {path}")
    return info


def read_json(path):
    plain_file(path)
    return json.loads(path.read_text(encoding="utf-8-sig"))


def owned_session(session):
    check_plain_path(session)
    if session.resolve(strict=True).parent.parent != ROOT or not SESSION.fullmatch(session.name):
        raise ValueError(f"Not a Phase 1.1 scratch session: {session}")
    run = read_json(session / "runner.json")
    pid = run.get("pid")
    bundle = re.fullmatch(r"local\.pixeltrace\.qa\.([0-9a-f]{32})", run.get("bundleId", ""))
    if (not bundle or type(pid) is not int or pid <= 0 or psutil.pid_exists(pid)
            or run.get("processExit") != "normal" or run.get("exitCode") != 0
            or run.get("remainingAeProcesses") != [] or not run.get("fixtureClosed")
            or not run.get("qaRemoved") or os.path.lexists(session / "launch.marker")):
        raise ValueError("Runner did not certify normal child exit and retired launch ownership, or PID is in use")
    fixture = session / "fixture.aep"
    if os.path.lexists(fixture):
        plain_file(fixture)
    else:
        retired = read_json(ROOT / "private-native-aep-cleanup.json")
        validation = read_json(session / "validation.json")
        if not any(r["path"] == str(fixture) and r["pid"] == pid
                   and r["sha256"] == validation.get("fixtureBefore") == validation.get("fixtureAfter")
                   for r in retired):
            raise ValueError("Unverified missing fixture")
    plain_file(session / "closed")
    if (session / "closed").read_text(encoding="utf-8-sig").strip() != "fixture closed":
        raise ValueError("Missing private fixture-close acknowledgement")
    if read_json(session / "memory-summary.json").get("aePid") != pid:
        raise ValueError("Memory sampler belongs to another process")
    if session.name.startswith("__PIXELTRACE_TMP__phase1-"):
        owner = read_json(session / "frame-links.json")
        if owner.get("pid") != pid or owner.get("token") != bundle[1] or Path(owner.get("session", "")) != session:
            raise ValueError("Frame-link launch identity mismatch")
    else:
        plain_file(session / "scale")
        if (not run.get("scale") or read_json(session / "menu.json") != run.get("menu")
                or read_json(session / "cep.json").get("report") != "scale.json"):
            raise ValueError("Scale launch identity mismatch")
    return {"pid":pid, "bundleId":bundle[0], "processExit":run["processExit"], "exitCode":run["exitCode"],
            "fixtureClosed":True, "pidAbsent":True, "runnerSHA256":file_sha256(session / "runner.json")}


def file_entry(path, earliest, latest):
    info = plain_file(path)
    if (not FILENAME.fullmatch(path.name) or path.resolve(strict=True).parent != path.parent
            or not earliest <= int(frame_birth_ns(info)) <= latest or info.st_mtime_ns > latest):
        raise ValueError(f"Unrecognized or newer autosave retained: {path}")
    with path.open("rb") as stream:
        header = stream.read(12)
    if header[:4] != b"RIFX" or header[8:] != b"Egg!":
        raise ValueError(f"Invalid binary AEP header: {path}")
    return {"name":path.name, "bytes":info.st_size, "sha256":file_sha256(path), "inode":str(info.st_ino),
            "creationNs":frame_birth_ns(info), "modifiedNs":str(info.st_mtime_ns)}


def manifest(directory):
    session = directory.parent
    owner = owned_session(session)
    check_plain_path(directory)
    info = directory.lstat()
    if (directory.name not in AUTODIRS or not stat.S_ISDIR(info.st_mode) or not info.st_ino
            or directory.resolve(strict=True).parent != session):
        raise ValueError("Unsafe autosave directory")
    first = int(frame_birth_ns(session.stat()))
    last = (session / "runner.json").stat().st_mtime_ns
    if not first <= int(frame_birth_ns(info)) <= last:
        raise ValueError("Autosave directory predates launch or postdates exit")
    files = [file_entry(p, first, last) for p in sorted(directory.iterdir())]
    return {"directory":str(directory.relative_to(ROOT)), "owner":owner, "inode":str(info.st_ino),
            "creationNs":frame_birth_ns(info), "files":files}


def save(report):
    if os.path.lexists(RECEIPT):
        plain_file(RECEIPT)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=ROOT, delete=False) as out:
        json.dump(report, out, ensure_ascii=False, indent=2)
        out.flush()
        os.fsync(out.fileno())
    Path(out.name).replace(RECEIPT)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Persist each manifest and remove only its verified files")
    apply = parser.parse_args().apply
    check_plain_path(ROOT)
    report = read_json(RECEIPT) if os.path.lexists(RECEIPT) else {"root":str(ROOT), "runs":[]}
    if report.get("root") != str(ROOT) or not isinstance(report.get("runs"), list):
        raise ValueError("Existing receipt does not belong to this evidence root")
    batch = {"started":datetime.now(timezone.utc).isoformat(), "sessions":[], "retained":[], "removedFiles":0, "removedBytes":0}
    report["runs"].append(batch)
    for suite in sorted(ROOT.iterdir()):
        check_plain_path(suite)
        if not suite.is_dir():
            continue
        for session in sorted(suite.iterdir()):
            if not SESSION.fullmatch(session.name):
                continue
            check_plain_path(session)
            for name in AUTODIRS:
                directory = session / name
                if not os.path.lexists(directory):
                    continue
                try:
                    planned = manifest(directory)
                    row = {**planned, "status":"planned", "removed":[]}
                    batch["sessions"].append(row)
                    if not apply:
                        continue
                    save(report)  # a full pre-deletion manifest survives partial failure
                    if manifest(directory) != planned:
                        raise ValueError("Autosave identities changed after inventory")
                    for item in planned["files"]:
                        path = directory / item["name"]
                        check_plain_path(directory)
                        if (str(directory.stat().st_ino) != planned["inode"]
                                or file_entry(path, int(planned["creationNs"]), (session / "runner.json").stat().st_mtime_ns) != item):
                            raise ValueError(f"Changed entry retained: {path}")
                        path.unlink()
                        row["removed"].append(item["name"])
                        batch["removedFiles"] += 1
                        batch["removedBytes"] += item["bytes"]
                    check_plain_path(directory)
                    if str(directory.stat().st_ino) != planned["inode"]:
                        raise ValueError("Directory identity changed before final removal")
                    directory.rmdir()  # only an empty, identified directory
                    row["status"] = "removed"
                except (OSError, ValueError) as exc:
                    batch["retained"].append({"directory":str(directory.relative_to(ROOT)), "reason":str(exc)})
                if apply:
                    save(report)
    batch["finished"] = datetime.now(timezone.utc).isoformat()
    batch["status"] = "PARTIAL" if batch["retained"] else ("PASS" if apply else "PREVIEW")
    if apply:
        save(report)
    print(json.dumps({"status":batch["status"], "directories":len(batch["sessions"]),
          "manifestFiles":sum(len(r["files"]) for r in batch["sessions"]), "removedFiles":batch["removedFiles"],
          "removedBytes":batch["removedBytes"], "retained":batch["retained"]}, ensure_ascii=False))
    return int(bool(batch["retained"]))


if __name__ == "__main__":
    raise SystemExit(main())
