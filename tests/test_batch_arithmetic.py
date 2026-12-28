import json
from pathlib import Path
import subprocess
import unittest

from batch_arithmetic import verify_arithmetic

ROOT = Path(__file__).resolve().parents[1]


class ExactCalculations(unittest.TestCase):
    def test_supported_boundary_and_identical_worker_results(self):
        cases = [
            ("计算：0.1+0.2","0.3","correct"),
            (r"计算：\(\frac{1}{3}+\frac{1}{6}\)","1/2","correct"),
            ("计算：(3−4)×2÷3","-2/3","correct"),
            (" 9−7 ＝？","3","wrong"),
            ("计算：9007199254740993+1","9007199254740994","correct"),
            ("解方程：2x+1=7","2x=6\nx=3","correct"),
            ("解方程：2x+1=7","2x=4\nx=3","wrong"),
            ("解方程：(x-1)/(x-1)=0","x=1","wrong"),
            ("解方程：(x-1)/(x-1)=0","无解","correct"),
            ("解方程：(x-1)/(x-1)=0","x-1=0\nx=1\n检验后舍去\n无解","calculate"),
            ("解方程：(x-1)/(x-1)=0","x-1=0\nx=1\n无解","calculate"),
            ("解方程：3/(x+1)=2","x=1/2","correct"),
            ("解方程：x+1/2=3","x=5/2","calculate"),
            ("解方程：3/x+1=2","x=3","calculate"),
            ("解方程：(x+1)/2=3","x=5","correct"),
            ("解方程：x*x=4","x=2","calculate"),
            ("计算：1/0","0","calculate"),
            ("计算：1 2+3","15","calculate"),
            ("计算：2²+1","5","calculate"),
            ("计算：1/2+1/3","5/6","correct"),
            (r"解方程：\frac{3}{x+1}=2","x=1/2","correct"),
            ("计算：3÷1/2","6","calculate"),
            ("计算：2+4，写出过程。","6","calculate"),
            ("计算：3+4","答案是7米","calculate"),
            ("计算：3+4","3+4=7","calculate"),
            ("计算：0.1+0.2","0.30000000000000001","wrong"),
            ("估算：0.8+3.9","5","calculate"),
            ("证明：x=1","x=1","calculate"),
            ("解方程：x=x","x=1","calculate"),
            ("计算：3+__","8","calculate"),
        ]
        rows = [dict(status="calculate",question=q,studentAnswer=a,feedback="验算") for q,a,_ in cases]
        rows.extend([dict(rows[3],status="correct"),dict(rows[0],status="wrong")])
        actual = [verify_arithmetic(row) for row in rows]
        self.assertEqual([row["status"] for row in actual],[s for _,_,s in cases]+["uncertain","wrong"])
        for before,after in zip(rows,actual):
            self.assertEqual((before["question"],before["studentAnswer"]),(after["question"],after["studentAnswer"]))
        script = """
import {readFileSync} from 'node:fs';
import {verifyArithmetic} from './cloudflare/src/batch-arithmetic.js';
console.log(JSON.stringify(JSON.parse(readFileSync(0,'utf8')).map(verifyArithmetic)));
"""
        out = subprocess.run(["node","--input-type=module","-e",script],input=json.dumps(rows),text=True,
                             cwd=ROOT,check=True,capture_output=True)
        self.assertEqual(json.loads(out.stdout),actual)
