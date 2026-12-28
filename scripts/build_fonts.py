"""Rebuild same-origin Source Han Sans subsets. See web/fonts/README.md."""
import argparse
import hashlib
import io
import re
import tempfile
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from html.parser import HTMLParser
from itertools import groupby
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parents[1]
SOURCE_SHA256 = "68f866374d8ff04d2103c5b2907f1cab2dbec91ac0fb6ad0b801c6db0c1faa80"
LOCAL_FACES = 'local("Source Han Sans SC VF"), local("SourceHanSansSCVF-ExtraLight")'
# Common terms in a student's recent-question titles, loaded with the interface.
STUDY_TERMS = (
    "同学长宽厘米分米千米正方形矩形纸片沿对角线剪成两块各自面积平方体积棱圆锥"
    "风轻推开门树叶反复对折诗句修辞拟人比喻描写景色动植物雨滴声响"
    "解方程未知数等式一元二次函数最值速度路程时间物质能量力电压电阻化学元素质量守恒"
)


class LandingText(HTMLParser):
    """Collect page text and accessible labels by example, including nested elements."""

    void_tags = set("area base br col embed hr img input link meta param source track wbr".split())

    def __init__(self):
        super().__init__()
        self.ancestors = []
        self.characters = defaultdict(set)
        self.entry = set(map(ord, "回到解题台返回首页隐藏密码"))

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        parent = self.ancestors[-1][1] if self.ancestors else "math"
        example = values.get("data-example", parent)
        # The guest page and the initial composer share one small variable face.
        entry = (tag in ("h1", "h2", "label") or
                 values.get("id") in ("app-nav", "guest-features", "login-form", "home") or
                 values.get("class") in ("site-header", "guest-hero", "guest-login-heading") or
                 bool(self.ancestors and self.ancestors[-1][2]))
        if entry:
            self.entry.update(map(ord, values.get("placeholder") or ""))
        for key in ("alt", "aria-label", "placeholder", "title", "value"):
            self.characters[example].update(map(ord, values.get(key) or ""))
        if tag not in self.void_tags:
            self.ancestors.append((tag, example, entry))

    def handle_endtag(self, tag):
        if self.ancestors and self.ancestors[-1][0] == tag:
            self.ancestors.pop()

    def handle_data(self, data):
        if self.ancestors:
            self.characters[self.ancestors[-1][1]].update(map(ord, data))
            if self.ancestors[-1][2]:
                self.entry.update(map(ord, data.strip()))


def characters_from_files(paths):
    characters = set()
    for path in paths:
        characters.update(ord(char) for char in path.read_text(encoding="utf-8") if ord(char) > 127)
    return characters


def parse_shell():
    landing = LandingText()
    landing.feed((ROOT / "web/index.html").read_text(encoding="utf-8"))
    landing.close()
    return landing


def interface_characters(landing):
    first_pages = (ROOT / "web/entry.js", ROOT / "web/examples.js")
    first = set(range(32, 127)) | landing.characters.pop("math", set())
    first.update(map(ord, "，。、！：；？…·（）「」《》“”‘’✓•●−–—" + STUDY_TERMS))
    first.update(characters_from_files(first_pages))
    # The UI also renders local server errors, help text and dynamic controls.
    paths = [*sorted((ROOT / "web").glob("*.js")), *sorted(ROOT.glob("*.py"))]
    return first, characters_from_files(paths) - first, landing.characters


def rename_font(font):
    names = {1: "Huihui Sans", 3: "2.005;Huihui;HuihuiSans",
             4: "Huihui Sans", 6: "HuihuiSans", 16: "Huihui Sans", 25: "HuihuiSans"}
    for record in font["name"].names:
        if record.nameID in names:
            record.string = names[record.nameID].encode(record.getEncoding())
    for instance in font["fvar"].instances:
        # Optional PostScript names refer to the original product.
        instance.postscriptNameID = 0xffff


def encode(font, points, flavor):
    options = subset.Options()
    # Retain copyright, trademark, license and variation instance names.
    options.name_IDs = ["*"]
    options.name_languages = [0x409]
    options.recalc_timestamp = False
    sub = subset.Subsetter(options=options)
    sub.populate(unicodes=points)
    sub.subset(font)
    rename_font(font)
    font.flavor = flavor
    output = io.BytesIO()
    font.save(output)
    return output.getvalue()


def build_group(job):
    source, partitions, destination = job
    # Subset each larger family once before encoding its individual parts.
    # This avoids traversing the entire 65,535-glyph font for every small file.
    with TTFont(source, recalcTimestamp=False) as font:
        grouped = encode(font, set().union(*(chunk[1] for chunk in partitions)), None)
    for name, points, _ in partitions:
        with TTFont(io.BytesIO(grouped), recalcTimestamp=False) as font:
            (destination / (name + ".woff2")).write_bytes(encode(font, points, "woff2"))


def css_ranges(points, max_gap=1):
    ranges = []
    ordered = sorted(points)
    first = previous = ordered[0]
    for current in ordered[1:]:
        if current - previous > max_gap:
            ranges.append(f"U+{first:X}" if first == previous else f"U+{first:X}-{previous:X}")
            first = current
        previous = current
    ranges.append(f"U+{first:X}" if first == previous else f"U+{first:X}-{previous:X}")
    return ",".join(ranges)


def plan(coverage):
    landing = parse_shell()
    first, other_ui, examples = interface_characters(landing)
    first &= coverage
    other_ui &= coverage
    example_points = {name: (points & coverage) - first for name, points in examples.items()}
    uses = Counter(point for points in example_points.values() for point in points)
    # Shared glyphs should not pull in each individual subject or several
    # unrelated UI shards when a student opens just one example.
    shared = {point for point, count in uses.items() if count > 1 or point in other_ui}
    study = characters_from_files([ROOT / "web/main.js", ROOT / "web/study.js"])
    study &= other_ui - set(uses)
    ui = first | other_ui | set(uses)
    # GB 2312 level-one characters are frequent in simplified Chinese.
    # Split them more finely than less commonly encountered scripts.
    common = set()
    for lead in range(0xb0, 0xd8):
        for tail in range(0xa1, 0xff):
            decoded = bytes([lead, tail]).decode("gb2312", errors="ignore")
            common.update(map(ord, decoded))
    common = sorted(common & coverage)
    uncommon = sorted(coverage - ui - set(common))
    chunks = []
    points = []
    for _, chars in groupby(uncommon, key=lambda c: c // 384):
        following = list(chars)
        if points and (len(points) + len(following) > 500 or following[0] - points[-1] > 768):
            chunks.append((f"range-{points[0]:05x}", set(points), css_ranges(points, max_gap=16)))
            points = []
        points.extend(following)
    if points:
        chunks.append((f"range-{points[0]:05x}", set(points), css_ranges(points, max_gap=16)))
    for offset in range(0, len(common), 48):
        # Fixed source buckets keep unrelated common-character files unchanged
        # when a future edition moves one character into a new example.
        points = set(common[offset:offset + 48]) - ui
        if points:
            chunks.append((f"common-{offset // 48:02d}", points, css_ranges(points)))
    if shared:
        chunks.append(("ui-shared", shared, css_ranges(shared)))
    for name, points in sorted(example_points.items()):
        unique = points - shared
        if unique:
            chunks.append((f"example-{name}", unique, css_ranges(unique)))
    if study:
        chunks.append(("study-ui", study, css_ranges(study)))
    additional = sorted(other_ui - set(uses) - study)
    for offset in range(0, len(additional), 48):
        points = set(additional[offset:offset + 48])
        chunks.append((f"ui-{offset // 48:02d}", points, css_ranges(points)))
    chunks.append(("interface", first, css_ranges(first)))
    entry = landing.entry & coverage
    chunks.append(("entry", entry, css_ranges(entry)))
    return chunks


def stylesheet(chunks):
    css = []
    for name, _, ranges in chunks:
        family = "Huihui Entry" if name == "entry" else "Huihui Sans"
        css.append(
            '@font-face {\n'
            f'  font-family: "{family}";\n'
            f'  src: {LOCAL_FACES}, url("./{name}.woff2") format("woff2");\n'
            '  font-style: normal; font-weight: 250 900; font-display: swap;\n'
            f'  unicode-range: {ranges};\n'
            '}\n'
        )
    return "".join(css)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Adobe 2.005R SourceHanSansSC-VF.ttf")
    parser.add_argument("--output", type=Path, default=ROOT / "web/fonts")
    parser.add_argument("--jobs", type=int, default=3)
    args = parser.parse_args()
    if hashlib.sha256(args.source.read_bytes()).hexdigest() != SOURCE_SHA256:
        parser.error("the source font does not match Adobe Source Han Sans SC VF 2.005R")
    if args.jobs < 1:
        parser.error("--jobs must be positive")
    with TTFont(args.source, lazy=True) as font:
        chunks = plan(set(font.getBestCmap()))
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as directory:
        staging = Path(directory)
        # Keep the per-worker intermediate small for both dense Han blocks and
        # sparsely encoded supplementary-plane Han characters.
        batches, batch, size = [], [], 0
        for chunk in chunks:
            if size + len(chunk[1]) > 4608:
                batches.append(batch)
                batch, size = [], 0
            batch.append(chunk)
            size += len(chunk[1])
        batches.append(batch)
        with ProcessPoolExecutor(max_workers=args.jobs) as pool:
            list(pool.map(build_group, [(args.source, part, staging) for part in batches]))
        (staging / "fonts.css").write_text(stylesheet(chunks), encoding="utf-8")
        for artifact in staging.iterdir():
            artifact.replace(args.output / artifact.name)
    # Only old generated shard names can be removed on rebuild.
    current = {name + ".woff2" for name, _, _ in chunks}
    for artifact in args.output.glob("*.woff2"):
        if artifact.name not in current and re.fullmatch(r"(range-[0-9a-f]+|common-\d+|ui-\d+|study-ui|ui-shared|example-[a-z]+)\.woff2", artifact.name):
            artifact.unlink()
    print(f"{len(chunks)} subsets, {sum(len(points) for _, points, _ in chunks)} encoded characters")


if __name__ == "__main__":
    main()
