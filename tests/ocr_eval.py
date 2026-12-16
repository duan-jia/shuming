"""RDMACell smoke checks. Only --live-output sends data to DeepSeek."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unicodedata

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'scripts'))
from document_api import DeepSeek, ocr_text
from pdf_text import extract_pages


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


CHECKS = rows(HERE / 'datasets/ocr-v1/checks.jsonl')
PAGES = sorted({check['page'] for check in CHECKS})


def normalize(text):
    text = unicodedata.normalize('NFKC', text).casefold().replace('−', '-')
    text = re.sub(r'\\(?:mathrm|text|left|right|lvert|rvert|times|beta)\b',
                  lambda m: {r'\times': '×', r'\beta': 'β', r'\lvert': '|',
                             r'\rvert': '|'}.get(m[0], ''), text)
    text = re.sub(r'(?<=[a-z])-\s*\n\s*(?=[a-z])', '', text)
    return re.sub(r'[\s_{}]', '', text).replace('rd-macell', 'rdmacell')


def score(pages):
    results = {}
    for check in CHECKS:
        page = pages[check['page']]
        # For value checks also read the left column across a hyphenated wrap.
        # Never repair reading order for the abstract test.
        text = normalize(page)
        if check['id'] == 'tail-values':
            left = '\n'.join(re.split(r' {5,}', line.strip())[0] for line in page.splitlines())
            text += '\n' + normalize(left)
        results[check['id']] = all(normalize(value) in text for value in check['contains'])
    return results


def evaluate(pdf, predictions=None, live_output=None):
    saved = predictions or live_output
    if pdf:
        manifest = rows(HERE / 'datasets/recent-papers-v1/corpus/manifest.jsonl')
        expected = next(row['pdf_sha256'] for row in manifest if row['id'] == 'rdmacell')
        if hashlib.sha256(pdf.read_bytes()).hexdigest() != expected:
            raise ValueError('Expected the pinned RDMACell PDF')
    with tempfile.TemporaryDirectory() as tmp:
        if not saved:
            local = extract_pages(pdf, tmp)
            return score({p['page']: p['text'] for p in local['pages']})
        if live_output:
            api = DeepSeek(os.environ['DEEPSEEK_API_KEY'])
            saved.mkdir(mode=0o700, parents=True, exist_ok=False)
        pages = {}
        for n in PAGES:
            path = saved / f'page-{n}.json'
            if live_output:
                stem = str(Path(tmp) / str(n))
                subprocess.run(['pdftoppm', '-singlefile', '-png', '-r', '200',
                                '-f', str(n), '-l', str(n), str(pdf.resolve()), stem], check=True)
                data = Path(stem + '.png').read_bytes()
                start = time.monotonic()
                result = api.ocr(data, 'image/png')
                path.write_text(json.dumps(dict(seconds=time.monotonic()-start, result=result)))
            if path.exists():
                result = json.loads(path.read_text())['result']
                if result['page_count'] != 1:
                    raise ValueError('Expected one page per response')
                pages[n] = ocr_text(result)
            else:
                pages[n] = (saved / f'page-{n}.txt').read_text()
        return score(pages)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--pdf', type=Path)
    source.add_argument('--predictions', type=Path)
    parser.add_argument('--live-output', type=Path, help='Upload three PNGs and save responses in a new directory')
    args = parser.parse_args()
    if args.live_output and not args.pdf:
        parser.error('--live-output requires --pdf')
    checks = evaluate(args.pdf, args.predictions, args.live_output)
    print(json.dumps(dict(passed=sum(checks.values()), total=len(checks), checks=checks), indent=2))
