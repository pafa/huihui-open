"""Remove printed exercise labels at transcription boundaries. Never normalize the body."""
import re
import unicodedata


DIGITS = r"[0-9０-９]{1,4}"
NUMBER = rf"(?:{DIGITS}|[一二三四五六七八九十百]{{1,4}})"
STARS = r"(?:[★☆⭐＊*]\ufe0f?)+"
LABELED = rf"(?:[【（(\[]\s*难度(?:等级|系数)?\s*[:：]?\s*{STARS}\s*[】）)\]]|难度(?:等级|系数)?\s*[:：]\s*{STARS})"
BRACKETED = rf"[【（(\[]\s*{STARS}\s*[】）)\]]"
# A dot immediately followed by a digit can be a decimal; a numbered list
# spanning multiple lines may be part of the actual task.
ORDINAL = rf"(?:第({NUMBER})题(?:\s*[:：、.．]\s*|\s+)|({NUMBER})(?:[.．](?![0-9０-９])|、(?![0-9０-９一二三四五六七八九十百]))\s*)"
# Bare stars beside a printed number can also be an operand or the subject of
# the next sentence. Only strip them before recognizable task wording.
TASK_START = r"(?:计算|求|解|若|设|已知|将|把|请|阅读|根据|判断|填|选|如图|下列|化简|比较|证明|在|用|写出|画出)"

# Only strip printed scoring metadata at a task boundary, never points in the question itself.
POINTS = r"[0-9０-９]{1,3}(?:[.．][0-9０-９]{1,2})?\s*分"
SCORE_TAG = rf"(?:[（(【\[]\s*(?:(?:本(?:小)?题|满分|共|分值)\s*[:：]?\s*){{0,2}}{POINTS}\s*[）)】\]]|(?:本(?:小)?题(?:共|满分)?|满分|分值)\s*[:：]?\s*{POINTS}(?=\s|[:：]))"
SCORE = rf"(?:\*\*[ \t]*{SCORE_TAG}[ \t]*\*\*|{SCORE_TAG})"
PATTERNS = {
    "score": rf"^\s*(?:{SCORE}|{POINTS}(?=\s+{TASK_START}))[\s:：]*(?=[^\s:：])(?![+*/=<>^×÷−－＋＝＜＞]|钟|秒|之|表示|代表)",
    "scoreHeading": rf"^(\s*(?:阅读理解|完形填空|听力理解|单项选择|书面表达|解答题|选择题|填空题|解答下列各题)[。.:：]?[ \t]*){SCORE}[ \t]*",
    "scoreRating": rf"^\s*(?:{BRACKETED}|(?:[★☆⭐]\ufe0f?)+)\s*(?={SCORE})",
    "scoreNumber": rf"^\s*第\s*({NUMBER})\s*题\s*(?={SCORE})",

    "headings": r"^(?:(?:【图[0-9０-９]+】[^\n]{0,80}|[^\n]{1,80}(?:试卷|测试卷|练习卷|作业单))[ \t]*\r?\n){1,3}",
    "outer": rf"^\s*(?:(?:{LABELED}|{BRACKETED}|(?:[★☆⭐]\ufe0f?)+)\s*)?{ORDINAL}",
    "nextNumber": rf"\n[ \t]*{ORDINAL}",
    "rating": rf"^\s*{LABELED}\s*",
    "bareRating": rf"^\s*(?:{BRACKETED}|(?:[★☆⭐]\ufe0f?)+)\s*(?={TASK_START})",
    "asciiRating": rf"^[＊*]{{1,5}}\s+(?={TASK_START})",
    "bold": r"^\*\*[^*\s][^*\n]*\*\*",
    "endRating": rf"{LABELED}\s*$",
    "section": r"^\s*(?:[IVX]{1,6}|[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩ]+)[.．、]\s*(?=(?:阅读理解|完形填空|单项选择|听力理解|书面表达|语法填空|Reading Comprehension|Listening Comprehension))",
    "sourceSub": r"[（(]([0-9０-９]+)[）)]\s*$",
    "sub": rf"^(\s*(?:{TASK_START}[^：:\n]{{0,6}}[：:]\s*)?)[（(]({DIGITS})[）)](\s*)",
    "otherSub": rf"[（(]{DIGITS}[）)]",
    "operand": r"^\s*(?:[+\-*/=<>^,!.…×÷−－＋＝＜＞，、]|\\(?:times|div|cdot|le|ge))",
}
_PATTERNS = {name: re.compile(pattern) for name, pattern in PATTERNS.items()}


def question_body(text, number=None):
    """Strip one outer label and explicit ratings, preserving inner question structure."""
    headings = _PATTERNS["headings"].match(text)
    prefix = headings.group() if headings else ""
    body = text[len(prefix):]
    body = _PATTERNS["score"].sub("", body, count=1)
    outer = _PATTERNS["outer"].match(body) or _PATTERNS["scoreNumber"].match(body)
    if outer:
        remainder = body[outer.end():]
        if _PATTERNS["outer"].match(remainder) or (_PATTERNS["operand"].match(remainder)
                and not _PATTERNS["bold"].match(remainder) and not _PATTERNS["asciiRating"].match(remainder)):
            return text
        label = unicodedata.normalize("NFKC", outer.group(1) or outer.group(2))
        # Without source metadata, a second numbered line signals an intentional list.
        if number is None and _PATTERNS["nextNumber"].search(body):
            return text
        if number is None or label in re.findall(r"[0-9]+|[一二三四五六七八九十百]+", unicodedata.normalize("NFKC", number)):
            body = _PATTERNS["asciiRating"].sub("", remainder, count=1)
    elif section := _PATTERNS["section"].match(body):
        body = body[section.end():]
    body = _PATTERNS["scoreRating"].sub("", body, count=1)
    body = _PATTERNS["score"].sub("", body, count=1)
    body = _PATTERNS["scoreHeading"].sub(r"\1", body, count=1)
    rating = _PATTERNS["rating"].match(body)
    if rating and not _PATTERNS["operand"].match(body[rating.end():]):
        body = body[rating.end():]
    elif (bare := _PATTERNS["bareRating"].match(body)):
        body = body[bare.end():]
    body = _PATTERNS["score"].sub("", body, count=1)
    trailing = _PATTERNS["endRating"].search(body) if "难度" in body else None
    if trailing and trailing.start() and body[trailing.start()-1].isspace():
        body = body[:trailing.start()].rstrip()
    source = _PATTERNS["sourceSub"].search(number or "")
    sub = _PATTERNS["sub"].match(body) if source else None
    if sub and unicodedata.normalize("NFKC", sub.group(2)) == unicodedata.normalize("NFKC", source.group(1)):
        rest = body[sub.end():]
        adjacent_operand = not sub.group(3) and re.match(r"[a-zA-Z0-9０-９(（]", rest)
        if rest and not adjacent_operand and not _PATTERNS["operand"].match(rest) and not _PATTERNS["otherSub"].search(rest):
            body = sub.group(1) + rest
    return prefix + body
