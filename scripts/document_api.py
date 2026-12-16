"""Opt-in document providers. Only the caller opens and authorizes local PDFs."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import time
from urllib.request import build_opener, HTTPRedirectHandler, Request

LIMIT = 4 * 1024 * 1024


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class DeepSeek:
    name = 'deepseek-v1'

    def __init__(self, key):
        if not key:
            raise ValueError('Missing API key')
        self.key = key
        self.account = hashlib.sha256(key.encode()).hexdigest()

    def request(self, path, method='GET', body=None, content_type=None):
        headers = {'Authorization': 'Bearer ' + self.key}
        if content_type:
            headers['Content-Type'] = content_type
        req = Request('https://api.deepseek.com/v1/' + path, body, headers, method=method)
        with build_opener(NoRedirect()).open(req, timeout=90) as response:
            data = response.read(2 * LIMIT + 1)
        if len(data) > 2 * LIMIT:
            raise ValueError('Oversized response')
        return json.loads(data)

    def upload(self, path, data, mime, fields):
        boundary = secrets.token_hex(24)
        ext = {'application/pdf': 'pdf', 'image/png': 'png'}[mime]
        # Document purpose must precede the binary part.
        parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'
                 for k, v in fields.items()]
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; '
                     f'filename="document.{ext}"\r\nContent-Type: {mime}\r\n\r\n')
        body = ''.join(parts).encode() + data + f'\r\n--{boundary}--\r\n'.encode()
        return self.request(path, 'POST', body, 'multipart/form-data; boundary=' + boundary)

    def ocr(self, data, mime='application/pdf'):
        return self.upload('tools/ocr', data, mime, {'purpose': 'rich_layout_recognition'})

    def create(self, data):
        result = self.upload('files', data, 'application/pdf', {
            'purpose': 'rich_layout_recognition',
            'expires_after[anchor]': 'created_at',
            'expires_after[seconds]': 3600})
        return self.file_id(result['id'])

    @staticmethod
    def file_id(value):
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,200}', value):
            raise ValueError('Invalid file ID')
        return value

    def retrieve(self, file_id):
        return self.request('files/' + self.file_id(file_id))

    def delete(self, file_id):
        return self.request('files/' + self.file_id(file_id), 'DELETE')


def ocr_pages(result):
    pages = result['pages']
    if not pages or result['page_count'] != len(pages):
        raise ValueError('Incomplete OCR')
    texts = []
    for index, page in enumerate(pages):
        if page['index'] != index or not isinstance(page['text'], str):
            raise ValueError('Invalid OCR page')
        text = re.sub(r'<｜ref｜>[^\n]*?<｜/ref｜><｜box｜>[^\n]*?<｜/box｜>', '', page['text'])
        texts.append(text.strip())
    if not any(texts):
        raise ValueError('No text detected')
    return texts


def ocr_text(result):
    texts = ocr_pages(result)
    return '\n\n'.join(f'[PDF page {i}]\n{text}' for i, text in enumerate(texts, 1))


def configured_provider(mode):
    if mode not in ('files', 'ocr'):
        raise ValueError('Invalid document mode')
    name = os.getenv('SHUMING_' + mode.upper() + '_PROVIDER')
    if name == 'deepseek':
        return DeepSeek(os.environ['DEEPSEEK_API_KEY'])
    raise ValueError('Document provider disabled')


def attachment(source, args):
    # Older readers reject this mode instead of uploading on a cache miss.
    cache_only = args['mode'] == 'ocr_cached'
    mode = 'ocr' if cache_only else args['mode']
    provider = configured_provider(mode)
    data = Path(source).read_bytes()
    sha = hashlib.sha256(data).hexdigest()
    if args.get('expected_sha') not in (None, '', sha):
        raise ValueError('PDF changed')
    version = provider.name + '-' + mode
    scope = [args['tenant'], args['user'], sha, version, provider.account]
    directory = Path(args['cache_directory']) / 'providers'
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = directory / (hashlib.sha256(json.dumps(scope).encode()).hexdigest() + '.json')
    with target.with_suffix('.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if target.exists():
            cached = json.loads(target.read_text())
            if mode == 'ocr' or cached['reuse_until'] > time.time():
                return cached
        if cache_only:
            return {'cache_miss': True}
        result = dict(source_sha256=sha, extractor_version=version)
        if mode == 'files':
            # Give in-flight chat turns a five-minute margin before server expiry.
            result['reuse_until'] = time.time() + 3300
            result['file_id'] = provider.create(data)
        else:
            text = ocr_text(provider.ocr(data))
            if len(text.encode()) > LIMIT:
                raise ValueError('OCR text too large')
            result.update(content=text, text_chars=len(text))
        with tempfile.NamedTemporaryFile(dir=directory, mode='w', delete=False) as tmp:
            json.dump(result, tmp, ensure_ascii=False)
        os.replace(tmp.name, target)
        return result
