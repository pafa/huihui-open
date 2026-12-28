"""Explicit public files shared by the Python server and the Worker build."""
import hashlib
from pathlib import Path
import re

STATIC = """
account.js apple-touch-icon.png batch-pdf.js batches.css batches.js book.svg
changelog.css changelog.js changelog.json entry.js examples.js favicon-32.png favicon.ico
guest.css index.html loading.js main.js operation-feedback.js photo-drafts.js
photo-geometry.js photo-studio.css photo-studio.js pictures.js profile-form.js
profile.css profile.js question-body.js question-source.js question-title.js
record-saves.js render.js review-insights.js review-picker.js review.css review.js
session-data.js study-cat.webp study.css study.js style.css ui-controls.js voice.js
fonts/fonts.css fonts/OFL.txt fonts/README.md
vendor/KaTeX-LICENSE.txt vendor/katex-0.16.47.min.js vendor/marked-18.0.9.js vendor/marked-LICENSE.txt
""".split()
PDF_MANIFEST = Path(__file__).resolve().parent / "scripts/pdfjs-5.6.205.sha256"


def public_assets(web):
    """Ignore unlisted files, including any accidental exports in the web directory."""
    def checked(name):
        path = web / name
        if not path.is_file() or path.resolve() != path.absolute():
            raise ValueError(f"Missing or linked public asset: {name}")
        return path

    paths = [checked(name) for name in STATIC]
    css = (web / "fonts/fonts.css").read_text(encoding="utf-8")
    fonts = set(re.findall(r'url\("\./([a-zA-Z0-9_-]+\.woff2)"\)', css))
    if not fonts:
        raise ValueError("No bundled fonts found in fonts.css")
    paths.extend(checked("fonts/" + name) for name in fonts)

    for line in PDF_MANIFEST.read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ", 1)
        if not name.startswith("vendor/pdfjs-5.6.205/") or ".." in Path(name).parts or "\\" in name:
            raise ValueError("Invalid PDF.js asset path")
        path = checked(name)
        if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
            raise ValueError(f"PDF.js asset does not match its manifest: {name}")
        paths.append(path)
    return sorted(paths)
