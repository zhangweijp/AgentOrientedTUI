import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRepoContracts } from './check-repo-contracts.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeFixture(t, setup) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aotui-contract-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    setup(dir);
    return dir;
}

function writeJson(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function writeText(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

test('passes on the current repository', async () => {
    const result = await checkRepoContracts(REPO_ROOT);
    assert.deepEqual(result.errors, []);
    assert.equal(result.ok, true);
});

test('dep-boundary rejects forbidden dependency and node builtin in sdk/core', async (t) => {
    const dir = makeFixture(t, root => {
        writeJson(path.join(root, 'sdk/package.json'), {
            name: '@aotui/sdk',
            dependencies: { '@aotui/core': '0.2.0', '@aotui/runtime': '9.0.0' },
        });
        writeJson(path.join(root, 'sdk/tsconfig.json'), { compilerOptions: { strict: true } });
        writeText(path.join(root, 'sdk/src/index.ts'), "import fs from 'node:fs';\nexport const x = fs;\n");
    });
    const result = await checkRepoContracts(dir);
    assert.equal(result.ok, false);
    const depErrors = result.errors.filter(e => e.rule === 'dep-boundary');
    assert.ok(depErrors.some(e => e.message.includes('@aotui/runtime')));
    assert.ok(depErrors.some(e => e.message.includes('node:fs')));
});

test('no-legacy-symbols rejects banned identifiers like isMutating and createTUIApp', async (t) => {
    const dir = makeFixture(t, root => {
        writeJson(path.join(root, 'core/package.json'), { name: '@aotui/core', dependencies: { typebox: '1.4.3' } });
        writeJson(path.join(root, 'core/tsconfig.json'), { compilerOptions: { strict: true } });
        writeText(path.join(root, 'core/REF-ADDRESS.md'), '# Ref\n');
        writeText(path.join(root, 'core/src/bad.ts'), 'export const isMutating = true;\n');
    });
    const result = await checkRepoContracts(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.rule === 'no-legacy-symbols' && e.message.includes('isMutating')));
});

test('app-manifest-sync and app-naming reject stale aoapp.json and >64-char native tool alias', async (t) => {
    const dir = makeFixture(t, root => {
        const app = path.join(root, 'demo-apps/sample');
        writeText(path.join(app, 'dist/app.js'), 'export default {};\n');
        writeJson(path.join(app, 'package.json'), {
            name: '@aotui/sample',
            version: '0.1.0',
            main: './dist/app.js',
            aotui: { app_name: 'sample_very_long_application_name' },
        });
        writeJson(path.join(app, 'aoapp.json'), {
            app_name: 'different_name',
            version: '0.1.0',
            entry: { main: './dist/app.js' },
        });
        writeJson(path.join(app, 'tsconfig.json'), { compilerOptions: { strict: true } });
        writeText(path.join(app, 'src/app.ts'), `
            import { defineViewType } from '@aotui/sdk';
            const V = defineViewType({
                name: 'VeryLongViewTypeName',
                multiplicity: 'single',
                tools: {
                    extremely_long_tool_operation_name_exceeding_limit: {
                        description: 'Too long',
                        execute: () => ({ success: true }),
                    },
                },
            });
        `);
    });
    const result = await checkRepoContracts(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.rule === 'app-manifest-sync'));
    assert.ok(result.errors.some(e => e.rule === 'app-naming' && e.message.includes('> 64 limit')));
});

test('no-package-docs and package-files reject core/docs and missing files entries', async (t) => {
    const dir = makeFixture(t, root => {
        writeJson(path.join(root, 'core/package.json'), {
            name: '@aotui/core',
            files: ['dist', 'missing-asset.json'],
            dependencies: { typebox: '1.4.3' },
        });
        writeJson(path.join(root, 'core/tsconfig.json'), { compilerOptions: { strict: true } });
        writeText(path.join(root, 'core/REF-ADDRESS.md'), '# Ref\n');
        writeText(path.join(root, 'core/docs/extra.md'), '# Forbidden\n');
    });
    const result = await checkRepoContracts(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.rule === 'no-package-docs'));
    assert.ok(result.errors.some(e => e.rule === 'package-files' && e.message.includes('missing-asset.json')));
});

test('doc-links and no-local-paths reject broken links, package escapes, and /Users/ paths', async (t) => {
    const dir = makeFixture(t, root => {
        writeJson(path.join(root, 'sdk/package.json'), { name: '@aotui/sdk', dependencies: { '@aotui/core': '0.2.0' } });
        writeJson(path.join(root, 'sdk/tsconfig.json'), { compilerOptions: { strict: true } });
        writeText(path.join(root, 'GUIDE.md'), 'See [missing](no-such-file.md) and /Users/alice/secret.\n');
        writeText(path.join(root, 'sdk/README.md'), 'Escape: [root](../GUIDE.md)\n');
    });
    const result = await checkRepoContracts(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.rule === 'doc-links' && e.message.includes('Broken relative link')));
    assert.ok(result.errors.some(e => e.rule === 'doc-links' && e.message.includes('escapes package directory')));
    assert.ok(result.errors.some(e => e.rule === 'no-local-paths'));
});

test('strict-tsconfig and consumer-readme-contract enforce strict: true and consumer README anchors', async (t) => {
    const dir = makeFixture(t, root => {
        writeJson(path.join(root, 'core/package.json'), { name: '@aotui/core', dependencies: { typebox: '1.4.3' } });
        writeJson(path.join(root, 'core/tsconfig.json'), { compilerOptions: { strict: false } });
        writeText(path.join(root, 'sdk/README.md'), '# SDK\nOnly one heading.\n');
        writeText(path.join(root, 'runtime/README.md'), '# Runtime\nMissing install block.\n');
    });
    const result = await checkRepoContracts(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.rule === 'strict-tsconfig'));
    assert.ok(result.errors.some(e => e.rule === 'consumer-readme-contract' && e.file.includes('REF-ADDRESS.md')));
    assert.ok(result.errors.some(e => e.rule === 'consumer-readme-contract' && e.file.includes('sdk/README.md')));
    assert.ok(result.errors.some(e => e.rule === 'consumer-readme-contract' && e.file.includes('runtime/README.md')));
});

test('ablation recurring-failure rules reject parseRefAddress!, adapter cycles, viewId!, and unsafe casts', async (t) => {
    const dir = makeFixture(t, root => {
        writeJson(path.join(root, 'runtime/package.json'), { name: '@aotui/runtime', dependencies: { '@aotui/core': '0.2.0' } });
        writeJson(path.join(root, 'runtime/tsconfig.json'), { compilerOptions: { strict: true } });
        writeText(path.join(root, 'runtime/src/adapters/a.ts'), "import { b } from './b.js';\nexport const a = () => b() + parseRefAddress('x.y.z')!.appId;\n");
        writeText(path.join(root, 'runtime/src/adapters/b.ts'), "import { a } from './a.js';\nexport const b = () => a;\n");

        const app = path.join(root, 'demo-apps/sample');
        writeText(path.join(app, 'dist/app.js'), 'export default {};\n');
        writeJson(path.join(app, 'package.json'), { name: '@aotui/sample', version: '0.1.0', main: './dist/app.js', aotui: { app_name: 'sample' } });
        writeJson(path.join(app, 'tsconfig.json'), { compilerOptions: { strict: true } });
        writeText(path.join(app, 'src/app.ts'), "const x = result.viewId(Detail, id)!;\nconst y = raw as Partial<{ id: string }>;\nexport { x, y };\n");
    });
    const result = await checkRepoContracts(dir);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some(e => e.rule === 'no-non-null-parse-ref'));
    assert.ok(result.errors.some(e => e.rule === 'no-adapter-cycles'));
    assert.ok(result.errors.some(e => e.rule === 'no-unsafe-viewid-bang'));
    assert.ok(result.errors.some(e => e.rule === 'no-unsafe-app-casts'));
});
