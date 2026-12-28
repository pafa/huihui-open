"""Exact checks for bounded, unambiguous calculations and single-variable equations."""
import re
from fractions import Fraction

NUMBER = r"(?:[0-9]{1,18}(?:\.[0-9]{1,18})?(?![.0-9])|\\(?:d?frac)\{[+-]?[0-9]{1,18}\}\{[0-9]{1,18}\})"
TOKEN = re.compile(rf"{NUMBER}|[-+*÷×/()]")
LATEX_FRACTION = re.compile(r"\\d?frac\{([+-]?[0-9]+)\}\{([0-9]+)\}")


def _clean(text):
    if not isinstance(text, str) or len(text) > 384:
        raise ValueError
    text = text.strip()
    if text.startswith(r"\(") and text.endswith(r"\)"):
        text = text[2:-2].strip()
    elif text.startswith("$") and text.endswith("$"):
        text = text[1:-1].strip()
    return (text.replace(r"\times", "×").replace(r"\div", "÷")
            .translate(str.maketrans("−（）：＝", "-():=")))


def _number(token):
    fraction = LATEX_FRACTION.fullmatch(token)
    if fraction:
        return Fraction(int(fraction[1]), int(fraction[2]))
    if not re.fullmatch(NUMBER, token):
        raise ValueError
    return Fraction(token)


def _value(text):
    tokens = []
    for match in re.finditer(rf"\s+|{TOKEN.pattern}|.", text):
        if not match[0].isspace():
            tokens.append(match[0])
    if not tokens or len(tokens) > 80:
        raise ValueError
    position = 0

    def peek():
        return tokens[position] if position < len(tokens) else None

    def atom():
        nonlocal position
        sign = peek()
        if sign in ("+", "-"):
            position += 1
        token = peek()
        position += 1
        if token == "(":
            value = expression()
            if peek() != ")":
                raise ValueError
            position += 1
        else:
            if token is None:
                raise ValueError
            value = _number(token)
        return -value if sign == "-" else value

    def term():
        nonlocal position
        value = atom()
        while peek() in ("*", "×", "÷", "/"):
            op = peek()
            position += 1
            other = atom()
            value = value * other if op in ("*", "×") else value / other
        return value

    def expression():
        nonlocal position
        value = term()
        while peek() in ("+", "-"):
            op = peek()
            position += 1
            other = term()
            value = value + other if op == "+" else value - other
        return value

    result = expression()
    if peek() is not None:
        raise ValueError
    return result


def _affine(text, *, fraction_part=False):
    text = text.strip()
    if text.startswith("(") and text.endswith(")"):
        text = text[1:-1].strip()
    elif fraction_part and re.search(r"[+-]", text.lstrip("+-")):
        # x+1/2 cannot be interpreted as (x+1)/2.
        raise ValueError
    # Deliberately narrow: integer coefficients, addition and a single variable.
    # Keep inner whitespace so two separated digits never become a new number.
    term = re.compile(r"([+-]?)\s*([0-9]{1,12}\s*(?:[×*]\s*)?x|x|[0-9]{1,12})\s*")
    a = b = pos = 0
    while pos < len(text):
        match = term.match(text, pos)
        if not match or (pos and not match[1]):
            raise ValueError
        sign = -1 if match[1] == "-" else 1
        value = match[2]
        if value.endswith("x"):
            coeff = re.match(r"[0-9]+", value)
            a += sign * (int(coeff[0]) if coeff else 1)
        else:
            b += sign * int(value)
        pos = match.end()
    if not pos:
        raise ValueError
    return a, b


def _ratio(side):
    parts = side.split("/")
    if len(parts) > 2:
        raise ValueError
    divided = len(parts) == 2
    numerator = _affine(parts[0], fraction_part=divided)
    denominator = _affine(parts[1], fraction_part=True) if divided else (0, 1)
    if denominator == (0, 0):
        raise ValueError
    return numerator, denominator


def _single_solution(equation):
    equation = re.sub(r"\\d?frac\{([^{}]+)\}\{([^{}]+)\}", r"(\1)/(\2)", equation)
    left,right = equation.split("=")
    (a,b),(c,d) = _ratio(left)
    (e,f),(g,h) = _ratio(right)
    if a*g != e*c:
        raise ValueError
    linear = a*h+b*g-e*d-f*c
    constant = b*h-f*d
    if not linear:
        if constant:
            return "无解"
        raise ValueError  # An identity can carry domain exclusions.
    root = Fraction(-constant, linear)
    if not (c*root+d) or not (g*root+h):
        return "无解"
    return str(root)


def _verify_equation(row, question):
    equation = _clean(re.sub(r"^解方程\s*[:：]?\s*", "", question).rstrip("。；;"))
    expected = _single_solution(equation)
    answer = _clean(row["studentAnswer"])
    lines = [v.strip() for v in re.split(r"[\n;；]", answer) if v.strip()]
    if not lines or len(lines)>12 or (lines[-1]!="无解" and not re.fullmatch(r"x\s*=\s*[+-]?[0-9]{1,12}(?:/[0-9]{1,12})?",lines[-1])):
        return row
    # Read every step first: a later domain check can justify an intermediate candidate.
    steps = [line if line == "无解" else _single_solution(line) for line in lines]
    for index, solution in enumerate(steps, 1):
        if solution != expected:
            if len(lines) > 1 and ("/" in equation or "frac" in equation):
                return row
            if row["status"]=="correct":
                return {**row,"status":"uncertain","feedback":"作答转录与方程验算结果不一致，请核对原图。"}
            return {**row,"status":"wrong","feedback":f"第 {index} 行与原方程的解集不同，请核对这一步的变形和分母取值限制。"}
    if row["status"]=="correct":
        return row
    return {**row,"status":"correct","feedback":"代回原方程成立，所给解集正确。" if expected!="无解" else "原方程无解，判断正确。"}


def verify_arithmetic(row):
    if row.get("status") not in ("calculate", "correct") or row.get("transcriptionStatus") == "image_only":
        return row
    try:
        raw = row["question"].strip()
        if len(raw) > 384:
            return row
        if raw.startswith("解方程"):
            return _verify_equation(row,raw)
        prefix = re.match(r"^计算\s*[:：]?\s*", raw)
        if not prefix and not re.search(r"[=＝]\s*(?:[?？]|_+)?\s*$", raw):
            return row
        body = raw[prefix.end():] if prefix else raw
        body = re.sub(r"(?:[=＝]\s*(?:[?？]|_+)?|[。；;])\s*$", "", body).strip()
        expr = _clean(body)
        # A slash following another multiplication or division can denote a fraction bar.
        if "/" in expr and any(op in expr for op in ("×", "*", "÷")):
            return row
        if any(part.count("/") > 1 for part in re.split(r"[+-]",expr)) or not re.search(r"[+*×÷/\-]|\\d?frac", expr):
            return row
        answer = _clean(row["studentAnswer"])
        if not re.fullmatch(rf"[+-]?(?:{NUMBER}|[0-9]{{1,18}}/[0-9]{{1,18}})", answer):
            return row
        expected, actual = _value(expr), _value(answer)
    except (AttributeError, KeyError, ValueError, ZeroDivisionError):
        return row
    if row["status"] == "correct":
        if actual == expected:
            return row
        return {**row, "status":"uncertain", "feedback":"作答转录与精确验算结果不一致，请核对原图上的数字与符号。"}
    if actual == expected:
        return {**row, "status":"correct", "feedback":"计算结果正确。"}
    return {**row, "status":"wrong", "feedback":f"所写结果与原式不相等。按原式精确计算，结果为 {expected}。"}
