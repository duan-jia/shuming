"""Offline attachment replay. Measures attachment bytes only, never calls a provider."""
import argparse
import json
import os
from pathlib import Path
import tempfile
from unittest.mock import patch

from ocr_eval import PAGES
from document_api import DeepSeek, attachment, ocr_pages


def compare(pdf, predictions):
    pages = []
    for number in PAGES:
        result = json.loads((predictions / f'page-{number}.json').read_text())['result']
        if result['page_count'] != 1:
            raise ValueError('Expected one OCR page per response')
        pages.extend(ocr_pages(result))
    replay = {'page_count': len(pages), 'pages': [
        {'index': index, 'text': text} for index, text in enumerate(pages)]}
    settings = {'SHUMING_FILES_PROVIDER': 'deepseek', 'SHUMING_OCR_PROVIDER': 'deepseek',
                'DEEPSEEK_API_KEY': 'offline-fixture'}
    uploads = []

    def capture(path, data, mime, fields):
        uploads.append({'path': path, 'mime': mime, 'purpose': fields['purpose'], 'bytes': len(data)})
        if path == 'tools/ocr':
            return replay
        return {'id': 'file-api-0000000000000000'}

    report = {}
    with tempfile.TemporaryDirectory() as cache, patch.dict(os.environ, settings), \
            patch.object(DeepSeek, 'upload', side_effect=capture), \
            patch.object(DeepSeek, 'request', side_effect=AssertionError('Offline only')):
        for mode in ('ocr', 'files'):
            args = dict(cache_directory=cache, tenant=1, user=1, mode=mode)
            uploads.clear()
            item = attachment(pdf, args)
            first = uploads.copy()
            uploads.clear()
            follow_up = attachment(pdf, args)
            if item != follow_up or uploads:
                raise AssertionError('Immediate follow-up did not reuse its attachment')
            report[mode] = dict(first_uploads=first, follow_up_uploads=len(uploads),
                                inline_utf8_bytes=len(item.get('content', '').encode()),
                                file_references=int('file_id' in item))
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pdf', required=True, type=Path, help='PDF containing just the three pilot pages')
    parser.add_argument('--predictions', required=True, type=Path, help='Saved OCR responses for pages 1, 4, 6')
    args = parser.parse_args()
    print(json.dumps(compare(args.pdf, args.predictions), indent=2))
