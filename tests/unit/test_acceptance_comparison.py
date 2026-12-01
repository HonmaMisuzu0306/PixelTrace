import copy
import importlib.util
import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("compare_acceptance", ROOT/"tests/phase2/compare_acceptance.py")
comparison = importlib.util.module_from_spec(spec)
spec.loader.exec_module(comparison)


class ComparisonTest(unittest.TestCase):
    def test_stable_native_and_mismatching_copy_are_different_classes(self):
        case = {"setup":{}}
        frame = {"source":{"enabled":True,"expressionError":"","evaluationError":""}}
        pixels = {role: role.endswith(("OffA","OffB")) for role in comparison.ROLES}
        self.assertEqual(comparison.oracle(pixels,case,frame),"render")
        pixels["copyA"] = "changed seed"
        self.assertEqual(comparison.oracle(pixels,case,frame),"uncertain")
        frame["source"]["expressionError"] = "invalid property"
        self.assertEqual(comparison.oracle(pixels,case,frame),"expression error")

    def test_identical_pixels_cannot_hide_a_failed_progress_check(self):
        src = comparison.history_file(ROOT/"evidence/phase1_1/regression","reliability")
        baseline = json.loads(src.read_bytes())
        candidate = copy.deepcopy(baseline)
        candidate["rounds"][3].update({"status":"FAIL","errors":["progress did not match"],"progressSequence":[0,2,3]})
        summary = comparison.reliability(baseline,candidate,src.parent,src.parent)
        self.assertEqual(summary["matchingFrames"],30)
        self.assertFalse(summary["rounds"][3]["casePassed"])
        self.assertTrue(summary["issues"])
