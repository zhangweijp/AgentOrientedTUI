import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileToolParameters, type JsonValue } from '@aotui/core';
import { expect, it } from 'vitest';
import { consoleDeclarations } from './declarations.js';

type Schema = Readonly<Record<string, JsonValue>>;
const text = { type: 'string' };
const result = compileToolParameters({
    type: 'object', additionalProperties: false,
    required: ['choices', 'item', 'parts', 'ordinary'],
    properties: {
        choices: { type: 'array', items: { type: 'string' }, enum: [['fast']] },
        item: text,
        parts: { type: 'array', items: { type: 'object', properties: { name: text }, required: ['name'], additionalProperties: false } },
        ordinary: { type: 'string', description: 'Literal filename or selected name.' },
        optional: { type: 'string', default: '$ref.x' },
    },
});
if (!result.ok) throw Error(JSON.stringify(result.issue));
const business = result.contract.schema;
const name = 'workspace-Editor-save';
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const declaration = (businessSchema: Schema) => consoleDeclarations([{ name, businessSchema, multiplicity: 'multiple' }], []);

it('derives nested Ref-capable inputs and ordinary values from a JSON business contract', () => {
    const original = declaration(business);
    expect(declaration(json(business))).toEqual(original);
    expect(original.names).toEqual([name]);
    expect(original.issues).toEqual([]);
    expect(original.declaration).toContain('readonly item: Argument<string>');
    expect(original.declaration).toContain('readonly parts: Argument<ReadonlyArray<{ readonly name: string }>>');
    expect(original.declaration).toContain('readonly ordinary: Argument<string>');
    const schema = { ...business, properties: { ...business.properties as Schema, ordinary: {type:'string',pattern:'^x'} } };
    expect(declaration(schema).issues).toMatchObject([{ tool: name, path: '$.properties.ordinary.pattern' }]);
});
it('strictly compiles actual generated declarations and rejects each illegal input independently', () => {
    const generated = declaration(json(business)).declaration;
    const folder = mkdtempSync(join(tmpdir(), 'aotui-b-types-'));
    const config = join(folder, 'tsconfig.json');
    const options = { target: 'ES2022', module: 'ESNext', lib: ['ES2022'], types: [],
        strict: true, exactOptionalPropertyTypes: true, skipLibCheck: false, noEmit: true };
    const positive = [
        'tools["workspace-Editor-save"]({ view_id: "editor_1", args: { choices: [ref("workspace.editor_1.fast")], item: ref("workspace.editor_1.fast"), parts: [{ name: ref("workspace.editor_1.fast") }, { name: "literal" }], ordinary: "$HOME" } });',
        'tools["workspace-Editor-save"]({ view_id: "editor_1", args: { choices: ref("workspace.editor_1.all"), item: "literal", parts: [], ordinary: "plain" } });',
    ];
    const negative = [
        'tools["workspace-Editor-save"]({ args: { choices: ["fast"], item: ref("workspace.editor_1.x"), parts: [], ordinary: "plain" } });',
        'tools["workspace-Editor-save"]({ view_id: ref("workspace.editor_1.x"), args: { choices: ["fast"], item: ref("workspace.editor_1.x"), parts: [], ordinary: "plain" } });',
        'tools["workspace-Editor-save"]({ view_id: "editor_1", choices: ["fast"], item: ref("workspace.editor_1.x"), parts: [], ordinary: "plain" });',
        'tools["workspace-Editor-save"]({ view_id: "editor_1", args: { choices: [true], item: ref("workspace.editor_1.x"), parts: [], ordinary: "plain" } });',
        'tools["workspace-Editor-save"]({ view_id: "editor_1", args: { choices: ["fast"], item: 4, parts: [], ordinary: "plain" } });',
        'tools["workspace-Editor-save"]({ view_id: "editor_1", args: { choices: ["fast"], item: ref("workspace.editor_1.x"), parts: "$ref.x", ordinary: "plain" } });',
        'tools["workspace-Editor-save"]({ view_id: "editor_1", args: { choices: ["fast"], item: ref("workspace.editor_1.x"), parts: [], ordinary: "plain", optional: undefined } });',
    ];
    try {
        writeFileSync(config, JSON.stringify({ compilerOptions: options, files: ['case.ts'] }));
        const compile = (body: string) => {
            writeFileSync(join(folder, 'case.ts'), generated + '\n' + body + '\n');
            const actual = spawnSync(resolve('node_modules/.bin/tsc'), ['-p', config, '--pretty', 'false'], { encoding: 'utf8' });
            expect(actual.error).toBeUndefined();
            return { status: actual.status, output: actual.stdout + actual.stderr };
        };
        expect(compile(positive.join('\n'))).toEqual({ status: 0, output: '' });
        for (const invalid of negative) {
            const outcome = compile(invalid);
            expect(outcome.status).not.toBe(0);
            expect(outcome.output).toMatch(/error TS\d+:/);
        }
        expect(compile([...positive, ...negative.flatMap(line => ['// @ts-expect-error invalid input', line])].join('\n')))
            .toEqual({ status: 0, output: '' });
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
}, 30_000);

it('separates outer routing from business view_id, args, and refSlots in both single and multiple Console declarations', () => {
    const compiled = compileToolParameters({
        type: 'object', additionalProperties: false,
        required: ['view_id', 'args', 'refSlots'],
        properties: {
            view_id: { type: 'string' },
            args: { type: 'string' },
            refSlots: { type: 'array', items: { type: 'string' } },
        },
    });
    if (!compiled.ok) throw Error(JSON.stringify(compiled.issue));
    const generated = consoleDeclarations([
        { name: 'app-Page-edit', businessSchema: compiled.contract.schema, multiplicity: 'multiple' },
        { name: 'app-Root-save', businessSchema: compiled.contract.schema, multiplicity: 'single' },
        { name: 'system-inspect_ref', businessSchema: {
            type: 'object', additionalProperties: false, required: ['address', 'mode'],
            properties: { address: { type: 'string' }, mode: { type: 'string', enum: ['schema', 'value'] } },
        }, multiplicity: 'single', system: true },
    ], []).declaration;

    const folder = mkdtempSync(join(tmpdir(), 'aotui-b1-types-'));
    const config = join(folder, 'tsconfig.json');
    const options = { target: 'ES2022', module: 'ESNext', lib: ['ES2022'], types: [],
        strict: true, exactOptionalPropertyTypes: true, skipLibCheck: false, noEmit: true };
    const positive = [
        'tools["app-Page-edit"]({ view_id: "page_1", args: { view_id: ref("app.page_1.id"), args: "payload", refSlots: [ref("app.page_1.slot")] } });',
        'tools["app-Root-save"]({ args: { view_id: "business-id", args: ref("app.root.arg"), refSlots: ["a"] } });',
        'tools["system-inspect_ref"]({ address: "app.page_1.id", mode: "schema" });',
    ];
    const negative = [
        'tools["app-Page-edit"]({ view_id: "page_1", args: { view_id: "b", args: "a", refSlots: [] }, refSlots: [] });',
        'tools["app-Page-edit"]({ view_id: ref("app.page_1.id"), args: { view_id: "b", args: "a", refSlots: [] } });',
        'tools["app-Root-save"]({ view_id: "root", args: { view_id: "b", args: "a", refSlots: [] } });',
        'tools["system-inspect_ref"]({ args: { address: "app.page_1.id", mode: "schema" } });',
    ];
    try {
        writeFileSync(config, JSON.stringify({ compilerOptions: options, files: ['case.ts'] }));
        const compile = (body: string) => {
            writeFileSync(join(folder, 'case.ts'), generated + '\n' + body + '\n');
            const actual = spawnSync(resolve('node_modules/.bin/tsc'), ['-p', config, '--pretty', 'false'], { encoding: 'utf8' });
            expect(actual.error).toBeUndefined();
            return { status: actual.status, output: actual.stdout + actual.stderr };
        };
        expect(compile(positive.join('\n'))).toEqual({ status: 0, output: '' });
        for (const invalid of negative) {
            expect(compile(invalid).status).not.toBe(0);
        }
    } finally {
        rmSync(folder, { recursive: true, force: true });
    }
}, 30_000);
