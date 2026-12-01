"""Accounting checks only. The data here never enter an AE performance report."""
import importlib.util
import sys
from pathlib import Path
import unittest

SUITE = Path(__file__).resolve().parents[1] / "phase1"
sys.path.insert(0, str(SUITE))
try:
    spec = importlib.util.spec_from_file_location("pixeltrace_profile", SUITE / "profile.py")
    profiler = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(profiler)
finally:
    sys.path.remove(str(SUITE))


class ProfileAccountingTests(unittest.TestCase):
    def make_case(self):
        frames = [
            {"completed": i+1, "layerId": layer, "hostMs": 51, "rqRenderMs": 46,
             "rqStartMs": 1000, "rqEndMs": 1046, "hostRoundTripMs": 55, "qaLinkMs": 1,
             "fileCreatedNs": "1020000000", "fileLastWriteNs": "1030000000",
             "requestId": str(i), "taskId": "t"} for i, layer in enumerate((None, 1))
        ]
        stages = ["pngRead", "pngRead", "pngDecode", "pngDecode", "region", "ranking",
                  "display", "pixelCopy", "difference", "workerRoundTrip", "resultReady"]
        verification = {"width": 3840, "height": 2160, "baselineSHA256": "base",
                        "checks": [{"name": "layer", "sha256": "layer"}]}
        run = {"label": "one", "status": "PASS", "frames": frames, "analysisWallMs": 200,
               "clickStartMs": 50, "firstStepSentAtMs": 90, "eventLoop": {}, "verification": verification,
               "bridge": [{"method": m, "ok": True, "elapsedMs": 4, "hostMs": 2,
                           "requestId": m, "taskId": "t"} for m in ("begin", "finish")],
               "profile": [{"stage": s, "ms": 1, "observedAtMs": 245} for s in stages]}
        return {"status": "PASS", "candidateCount": 1, "sourceStateUnchanged": True,
                "rankingMatchesRGBA": True, "run": run}

    def summarize_case(self, case):
        return profiler.profile_case(case, [{"aeRssBytes": 4, "cepRssBytes": 6, "cep": [{}]}],
                                     {None: "base", "layer": "layer"})

    def test_nested_clocks_are_not_added_to_wall(self):
        result = self.summarize_case(self.make_case())
        self.assertEqual(result["exclusiveMs"]["initialization"], 38)
        self.assertEqual(result["exclusiveMs"]["cepTransportAndDispatch"], 12)
        self.assertEqual(sum(result["exclusiveMs"].values()), 200)
        self.assertEqual(result["nested"]["ntfsCreateToLastWriteSumMs"], 20)
        self.assertEqual(result["nested"]["pngWriteUpperBoundMs"], 92)
        self.assertEqual(sum(result["nativeRenderPartitionMs"].values()), 92)

    def test_filesystem_stamp_outside_render_never_counts_as_measured_write(self):
        case = self.make_case()
        case["run"]["frames"][1]["fileCreatedNs"] = "500000000"
        output = self.summarize_case(case)["nested"]
        self.assertIsNone(output["ntfsCreateToLastWriteSumMs"])
        self.assertEqual(output["rejectedFileWindows"], [2])

    def test_duplicate_request_and_missing_samples_do_not_pass(self):
        case = self.make_case()
        case["run"]["frames"][0]["requestId"] = "begin"
        with self.assertRaisesRegex(ValueError, "identity"):
            self.summarize_case(case)
        case = self.make_case()
        case["run"]["profile"].pop(0)
        with self.assertRaisesRegex(ValueError, "pngRead"):
            self.summarize_case(case)


if __name__ == "__main__":
    unittest.main()
