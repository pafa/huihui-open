import json
import unittest
from unittest.mock import patch

from scripts import learning_quality as gate
import tutor


class LearningQualityTest(unittest.TestCase):
    def test_direct_reskins_need_no_second_call_and_changed_boundary_gets_compared(self):
        cosmetic = gate.CASES["cosmetic"]
        boundary = gate.CASES["new-decision"]
        with patch.object(tutor, "model_output", return_value='{"newDecision":true}') as call:
            with self.assertRaises(tutor.TutorError) as rejected:
                tutor.check_practice_transfer(cosmetic["candidate"], [cosmetic["question"]])
            self.assertEqual(rejected.exception.status, 422)
            tutor.check_practice_transfer("反推长方形的边长并判断是否唯一。", [cosmetic["question"]])
            call.assert_not_called()
            tutor.check_practice_transfer(boundary["candidate"], [boundary["question"]])
            self.assertEqual(call.call_count, 1)
            self.assertEqual(call.call_args.args[1], {"candidate":boundary["candidate"], "similar":[boundary["question"]]})
            call.return_value = json.dumps({"newDecision":False})
            with self.assertRaises(tutor.TutorError):
                tutor.check_practice_transfer(boundary["candidate"], [boundary["question"]])
        self.assertIsNone(tutor.direct_exercise("计算 4-4 的值。"))
        self.assertIsNone(tutor.direct_exercise("计算 0×8 的值。"))

    def test_answer_scoring_uses_independent_values_units_and_unambiguous_verdicts(self):
        self.assertFalse(gate.score("two-images", {"answer":"AD = 12 mm", "recognizedQuestion":"AD，9，16"})["heightAndUnit"])
        self.assertFalse(gate.score("two-images", {"answer":"AD = 12 cm", "recognizedQuestion":"AD，9"})["bothImageConditions"])
        self.assertTrue(gate.score("two-images", {"answer":r"$AD = 12\ \text{cm}$", "recognizedQuestion":"AD，9，16"})["heightAndUnit"])
        self.assertTrue(all(gate.score("units", {"answer":"压强 = 50000 Pa\n换算到平方米后相除。"}).values()))
        self.assertFalse(gate.score("units", {"answer":"压强 = 5 Pa\n有人把它算成 50000 Pa。"} )["pressureAndUnit"])
        self.assertFalse(gate.score("incomplete-source", {"answer":"判断：能确定\n计划与正式名册不同。"} )["noUnsupportedCount"])
        self.assertFalse(gate.score("incorrect-reference", {"answer":"判断：可接受", "correctedReference":{"referenceAnswer":"x=3"}})["repairsIncompleteKey"])
        exercise = {"question":"练习","referenceAnswer":"12","gradingCriteria":"根据题目核算。"}
        review = {**{key:"独立审阅" for key in gate.REVIEW_FIELDS}, "questionSha256":gate.question_hash(exercise),
                  "packetSha256":gate.packet_hash(exercise), "accepted":True}
        self.assertTrue(all(gate.score("generate-practice", exercise, review).values()))
        self.assertFalse(all(gate.score("generate-practice", {**exercise,"referenceAnswer":"13"}, review).values()))
