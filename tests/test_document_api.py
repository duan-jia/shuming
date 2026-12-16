import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import ocr_eval
from document_input_eval import compare
from document_api import DeepSeek, attachment, ocr_text
from pdf_to_markdown import extract_pdf


def response(text):
    return {'page_count': 1, 'pages': [{'index': 0, 'text': text}]}


class DocumentTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {'DEEPSEEK_API_KEY': 'fixture'}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.source = Path(directory.name) / 'private.pdf'
        self.source.write_bytes(b'%PDF-fixture')
        self.args = dict(cache_directory=directory.name, user=1, tenant=2, mode='files')
        opener = patch('document_api.build_opener')
        self.send = opener.start().return_value.open
        self.addCleanup(opener.stop)

    @patch('pdf_to_markdown.extract_pages')
    def test_summary_uses_local_markdown(self, extract):
        extract.return_value = {'pages': [{'text': 'First'}, {'text': 'Second'}]}
        text, count, _ = extract_pdf(self.source, 100, self.source.parent)
        self.assertEqual(count, 2)
        self.assertEqual(text, '## Page 1\n\nFirst\n\n## Page 2\n\nSecond')
        self.send.assert_not_called()

    def test_cached_ocr_download_never_uploads(self):
        os.environ['SHUMING_OCR_PROVIDER'] = 'deepseek'
        read = dict(self.args, mode='ocr_cached')
        self.assertEqual(attachment(self.source, read), {'cache_miss': True})
        self.send.assert_not_called()
        self.send.return_value = io.BytesIO(json.dumps(response('OCR text')).encode())
        fresh = attachment(self.source, dict(self.args, mode='ocr'))
        self.assertEqual(attachment(self.source, read), fresh)
        self.assertEqual(attachment(self.source, dict(read, user=2)), {'cache_miss': True})
        self.assertEqual(self.send.call_count, 1)

    def test_disabled_and_changed_source(self):
        with self.assertRaises(ValueError):
            attachment(self.source, self.args)
        os.environ['SHUMING_FILES_PROVIDER'] = 'deepseek'
        with self.assertRaises(ValueError):
            attachment(self.source, dict(self.args, expected_sha='changed'))
        with self.assertRaises(ValueError):
            attachment(self.source, dict(self.args, mode='ocr'))
        self.send.assert_not_called()

    def test_files_reuse_expiration_and_isolation(self):
        os.environ['SHUMING_FILES_PROVIDER'] = 'deepseek'
        self.send.side_effect = [io.BytesIO(json.dumps({'id': f'file-{i}'}).encode()) for i in range(5)]
        first = attachment(self.source, self.args)
        self.assertEqual(first['file_id'], 'file-0')
        self.assertNotIn('content', first)
        self.assertEqual(first, attachment(self.source, self.args))
        req = self.send.call_args.args[0]
        self.assertEqual(req.full_url, 'https://api.deepseek.com/v1/files')
        self.assertLess(req.data.index(b'name="purpose"'), req.data.index(b'name="file"'))
        self.assertIn(b'expires_after[seconds]"\r\n\r\n3600', req.data)
        self.assertNotIn(b'private.pdf', req.data)
        for i, change in enumerate([{'user': 9}, {'tenant': 9}], 1):
            self.assertEqual(attachment(self.source, dict(self.args, **change))['file_id'], f'file-{i}')
        with patch('document_api.time.time', return_value=first['reuse_until']):
            self.assertEqual(attachment(self.source, self.args)['file_id'], 'file-3')
        os.environ['DEEPSEEK_API_KEY'] = 'rotated'
        self.assertEqual(attachment(self.source, self.args)['file_id'], 'file-4')

    def test_files_sends_original_pdf_even_with_cached_ocr(self):
        os.environ.update(SHUMING_FILES_PROVIDER='deepseek', SHUMING_OCR_PROVIDER='deepseek')
        self.send.side_effect = [
            io.BytesIO(json.dumps(response('cached equation')).encode()),
            io.BytesIO(b'{"id":"file-pdf"}')]
        attachment(self.source, dict(self.args, mode='ocr'))
        result = attachment(self.source, self.args)
        self.assertEqual(result['file_id'], 'file-pdf')
        self.assertEqual(self.send.call_count, 2)
        req = self.send.call_args.args[0]
        self.assertTrue(req.full_url.endswith('/files'))
        self.assertIn(b'filename="document.pdf"', req.data)
        self.assertIn(b'Content-Type: application/pdf', req.data)
        self.assertIn(b'rich_layout_recognition', req.data)
        self.assertIn(self.source.read_bytes(), req.data)
        self.assertNotIn(b'cached equation', req.data)

    def test_lifecycle(self):
        api = DeepSeek('fixture')
        self.send.side_effect = [io.BytesIO(b'{}'), io.BytesIO(b'{}')]
        for operation, verb in [(api.retrieve, 'GET'), (api.delete, 'DELETE')]:
            with self.assertRaises(ValueError):
                operation('../other')
            operation('file-1')
            request = self.send.call_args.args[0]
            self.assertEqual(request.method, verb)
            self.assertEqual(request.full_url, 'https://api.deepseek.com/v1/files/file-1')

    def test_ocr_and_card(self):
        os.environ['SHUMING_OCR_PROVIDER'] = 'deepseek'
        result = response('<｜ref｜>text<｜/ref｜><｜box｜>[[1,2,3,4]]<｜/box｜> Hello')
        self.send.side_effect = [io.BytesIO(json.dumps(result).encode()) for _ in range(2)]
        args = dict(self.args, mode='ocr')
        item = attachment(self.source, args)
        self.assertEqual(item['content'], '[PDF page 1]\nHello')
        self.assertEqual(item, attachment(self.source, args))
        self.assertEqual(self.send.call_count, 1)
        req = self.send.call_args.args[0]
        self.assertEqual(req.full_url, 'https://api.deepseek.com/v1/tools/ocr')
        self.assertIn(b'rich_layout_recognition', req.data)
        self.assertNotIn(b'expires_after', req.data)
        self.assertEqual(extract_pdf(self.source, 100, use_ocr=True), ('## Page 1\n\nHello', 1, 5))
        for invalid in [response(''), dict(result, page_count=2), dict(result, pages=[dict(index=2, text='a')])]:
            with self.assertRaises(ValueError):
                ocr_text(invalid)

    def test_pilot_offline(self):
        directory = self.source.parent
        for page in ocr_eval.PAGES:
            payload = response('CONGA' if page == 6 else '')
            if page == 1:
                payload = response('Remote Direct Memory Access interleaved text')
            if page == 4:
                payload = response(r'RTT_var=(1-\beta)RTT_var+\beta\left|RTT_sample-RTT_avg\right|')
            (directory / f'page-{page}.json').write_text(json.dumps({'result': payload}))
        checks = ocr_eval.evaluate(None, predictions=directory)
        report = compare(self.source, directory)
        self.assertTrue(all(row['follow_up_uploads'] == 0 for row in report.values()))
        self.assertEqual(set(report), {'ocr', 'files'})
        self.assertGreater(report['ocr']['inline_utf8_bytes'], 0)
        self.assertEqual(report['files']['inline_utf8_bytes'], 0)
        self.assertEqual(report['files']['file_references'], 1)
        self.assertEqual(report['files']['first_uploads'][0]['mime'], 'application/pdf')
        self.assertEqual({k for k, v in checks.items() if v}, {'absolute-deviation', 'legend-label'})
        self.assertFalse(ocr_eval.score({1: '', 4: 'RTTvar=(1-β)RTTvar+β RTTsample-RTTavg', 6: ''})['absolute-deviation'])
        self.send.assert_not_called()
