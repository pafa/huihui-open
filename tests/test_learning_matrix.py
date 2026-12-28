import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scripts import learning_matrix as matrix


class LearningMatrixTest(unittest.TestCase):
    def setUp(self):
        self.cases = matrix.inventory()

    def receipt(self,name,elapsed=100,version="a"):
        return {"case":name,"inputHash":self.cases[name]["inputHash"],"model":"test","version":version,
                "modelCalls":1,"elapsedMs":elapsed,"result":{"verdict":"correct"}}

    def test_group_split_and_nontext_coverage(self):
        self.assertEqual(len(self.cases),1001)
        self.assertEqual(len({c["prompt"]["question"] for c in self.cases.values() if c["type"]=="solve"}),200)
        plan = matrix.report(self.cases,[])["inventory"]
        self.assertEqual((plan["dev"]["checks"],plan["holdout"]["checks"]),(801,200))
        self.assertEqual(plan["dev"]["missingImageTypes"],["cross-page","handwriting"])
        packet = dict(family="packet",stage="小学",subject="数学",split="holdout",type="cross-page",
                      pageHashes=["a"*64,"b"*64])
        self.assertEqual(matrix.inventory([packet])["packet.cross-page"]["pages"],2)
        # A page of a holdout paper must never appear in a training exercise.
        with self.assertRaises(ValueError):
            matrix.inventory([packet,{**packet,"family":"other","split":"dev","type":"handwriting","pageHashes":["b"*64]}])
        with self.assertRaises(ValueError):
            matrix.inventory([{**packet,"pageHashes":["a"*64]}])

    def test_independent_labels_bound_to_receipts_and_measured_errors(self):
        one,two = self.receipt("walk.accepted"),self.receipt("clock.accepted",500)
        newer = self.receipt("walk.accepted",200,version="b")
        bad = self.receipt("perimeter.accepted")
        del bad["result"]
        bad["errorStatus"] = 503
        label = dict(receiptHash=matrix.digest(one),decision="pass",reviewer="r1",evidence="60 × 5 = 300")
        stats = matrix.report(self.cases,[one,two,bad,newer],[label])
        first,second = stats["results"]
        self.assertEqual((first["p50Ms"],first["p95Ms"],first["modelCalls"]),(300,500,3))
        self.assertEqual((first["completed"],first["errors"],first["pending"],first["reviewed"]),(2,1,1,1))
        self.assertEqual((first["passed"],first["verdictMatches"],second["reviewed"]),(1,2,0))
        for invalid in ([one,one],[{**one,"result":{"verdict":"wrong"}}],[{**one,"inputHash":"stale"}]):
            with self.assertRaises(ValueError):
                matrix.report(self.cases,invalid,[label])

    def test_collection_uses_no_answer_key_or_api_and_rejects_external_data(self):
        with patch.dict(os.environ,HUIHUI_OPEN_PROVIDER="openai"), \
                patch.object(matrix.quality.tutor,"grade_practice",return_value=({"verdict":"wrong"},None)) as grade:
            c = self.cases["walk.rejected"]
            receipt = matrix.collect(c,"test")
            self.assertEqual(os.environ["HUIHUI_OPEN_PROVIDER"],"openai")
            grade.assert_called_once_with(c["prompt"]["question"],c["prompt"]["message"])
            self.assertNotIn("key",receipt)
            with self.assertRaises(ValueError):
                matrix.collect({"prompt":None},"test")

    def test_blind_exercise_hides_the_answer_and_model(self):
        receipt = self.receipt("walk.practice")
        receipt["result"] = {"question":"求速度。","referenceAnswer":"隐藏答案","gradingCriteria":"隐藏标准"}
        with tempfile.TemporaryDirectory() as folder, patch("sys.argv",["matrix","blind",folder]):
            root = Path(folder)
            matrix.quality.write(root/"walk.receipt.json",receipt)
            matrix.main()
            task, = json.loads((root/"blind.json").read_text())
            self.assertEqual(task["result"],{"question":"求速度。"})
            self.assertNotIn("model",task)
            self.assertNotIn("case",task)
            self.assertEqual(task["receiptHash"],matrix.digest(receipt))
