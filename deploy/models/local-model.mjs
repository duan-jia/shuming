import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function exampleConfig() {
    return JSON.parse(fs.readFileSync(path.join(root, 'config.example.json'), 'utf8'));
}

export function profile() {
    return exampleConfig().remote_engine;
}

export function configured(base, endpoint) {
    const defaults = exampleConfig();
    const remote = defaults.remote_engine;
    const rewrite = { ...base.rag?.query_rewrite, enabled: false };
    delete rewrite.model;
    return {
        ...base,
        remote_engine: { ...base.remote_engine, ...remote, endpoint: endpoint ?? remote.endpoint },
        rag: { ...base.rag, query_rewrite: rewrite },
        agent: { ...base.agent, max_output_tokens: defaults.agent.max_output_tokens },
    };
}

function main(args) {
    if (args.length === 0 || args[0] === '--help') {
        console.log('Usage: node deploy/models/local-model.mjs plan | config <input.json> <new-output.json> [endpoint]');
        return;
    }
    if (args[0] === 'plan' && args.length === 1) {
        console.log(JSON.stringify(profile(), null, 2));
        return;
    }
    if (args[0] !== 'config' || args.length < 3 || args.length > 4) {
        throw Error('Expected plan or config <input.json> <new-output.json> [endpoint]');
    }
    const value = configured(JSON.parse(fs.readFileSync(args[1], 'utf8')), args[3]);
    fs.writeFileSync(args[2], JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    console.log('Created local Strata config.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
