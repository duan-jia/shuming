// Offline interface smoke checks only: not model inference, C++ compilation or hardware tests.
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {spawnSync} from 'node:child_process';
import {root,profile,configured} from '../deploy/models/local-model.mjs';
test('Strata plan uses the installed model interface', () => {
    assert.deepEqual(profile(), {
        endpoint: 'http://127.0.0.1:18088/v1',
        model: 'qwen4-35b-a3b-ud-iq4_xs',
        context_window_tokens: 32768,
        api_key: 'local-no-auth',
        supports_images: false,
    });
});

test('profile switches generation while preserving application settings', () => {
    const input = {
        mysql: { database: 'fixture-db' },
        jwt: { secret: 'synthetic' },
        remote_engine: { endpoint: 'https://old.invalid', api_key: 'synthetic-old', supports_images: true },
        rag: { storage_dir: '/fixture', query_rewrite: { model: 'old', enabled: true, timeout_seconds: 7 } },
        agent: { timeout_seconds: 300, max_output_tokens: 32768 },
    };
    const before = structuredClone(input);
    const endpoint = 'http://host.docker.internal:18088/v1';
    const output = configured(input, endpoint);
    assert.deepEqual(input, before);
    assert.deepEqual(output.mysql, input.mysql);
    assert.deepEqual(output.jwt, input.jwt);
    assert.deepEqual(output.remote_engine, { ...profile(), endpoint });
    assert.deepEqual(output.rag, { storage_dir: '/fixture', query_rewrite: { enabled: false, timeout_seconds: 7 } });
    assert.deepEqual(output.agent, { timeout_seconds: 300, max_output_tokens: 2048 });
});

test('config CLI creates private output, refuses overwrite and never logs content',()=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'shuming-model-smoke-'));try{const input=path.join(d,'input.json'),output=path.join(d,'output.json'),script=path.join(root,'deploy/models/local-model.mjs');fs.writeFileSync(input,JSON.stringify({mysql:{password:'synthetic-do-not-log'}}));const invoke=()=>spawnSync(process.execPath,[script,'config',input,output],{encoding:'utf8'});const first=invoke();assert.equal(first.status,0);assert(!first.stdout.includes('synthetic-do-not-log'));assert.equal(fs.statSync(output).mode&0o777,0o600);const before=fs.readFileSync(output,'utf8');assert.notEqual(invoke().status,0);assert.equal(fs.readFileSync(output,'utf8'),before);}finally{fs.rmSync(d,{recursive:true,force:true});}});
test('README logo and new relative documentation links exist',()=>{for(const file of ['README.md','deploy/models/README.md','docs/getting-started.md','docs/reference.md']){const text=fs.readFileSync(path.join(root,file),'utf8');for(const m of text.matchAll(/\]\(([^)]+)\)/g)){const target=m[1].split('#')[0];if(!target||/^[a-z]+:\/\//i.test(target))continue;assert(fs.existsSync(path.resolve(root,path.dirname(file),target)),file+' -> '+target);}}assert(fs.existsSync(path.join(root,'web/public/shuming-icon.png')));});
