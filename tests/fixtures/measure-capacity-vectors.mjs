// Cross-language compact UTF-8 JSON metering verifier (Node / @aotui/core public API).
// Usage: node tests/fixtures/measure-capacity-vectors.mjs [--consumer <dir>]
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const consumerIdx = args.indexOf('--consumer');
const consumerDir = consumerIdx >= 0 ? resolve(args[consumerIdx + 1]) : process.env.AOTUI_PACKAGE_CONSUMER_DIR;

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const vectorsPath = fileURLToPath(new URL('./measure-capacity-vectors.json', import.meta.url));
const vectors = JSON.parse(await readFile(vectorsPath, 'utf8'));

async function resolvePkgExport(pkgName, subpath = '.') {
    const pkgDir = consumerDir
        ? join(consumerDir, 'node_modules', ...pkgName.split('/'))
        : join(repoRoot, pkgName.replace('@aotui/', ''));
    const pkgJson = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
    const entry = pkgJson.exports?.[subpath];
    const rel = typeof entry === 'string' ? entry : entry?.import ?? entry?.default;
    if (!rel) throw new Error(`Cannot resolve ${pkgName} export ${subpath} in ${pkgDir}`);
    return pathToFileURL(resolve(pkgDir, rel)).href;
}

const coreUrl = await resolvePkgExport('@aotui/core', '.');
const core = await import(coreUrl);
const { checkWireJson, checkJsonLimits, canonicalJson, isSafeJsonNumber } = core;

const BIG = { maxDepth: 512, maxNodes: 100_000, maxCanonicalBytes: 16 * 1024 * 1024 };

function measureApproxBytesExact(value, depth, nodes, nodeBytes = 48) {
    let lo = 0;
    let hi = 16 * 1024 * 1024;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        let ok = true;
        try {
            checkJsonLimits(value, { maxDepth: depth, maxNodes: nodes, maxApproxBytes: mid, nodeBytes });
        } catch {
            ok = false;
        }
        if (ok) hi = mid;
        else lo = mid + 1;
    }
    return lo;
}

const compactResults = [];
for (const item of vectors.compactVectors) {
    const { id, category, value, expectedBytes, expectedNodes, expectedDepth } = item;

    checkWireJson(value, { maxDepth: expectedDepth, maxNodes: expectedNodes, maxCanonicalBytes: expectedBytes });
    if (expectedBytes > 0) {
        assert.throws(
            () => checkWireJson(value, { maxDepth: expectedDepth, maxNodes: expectedNodes, maxCanonicalBytes: expectedBytes - 1 }),
            /byte limit|byte budget/i,
            `${id}: expected byte limit failure at ${expectedBytes - 1}`,
        );
    }

    assert.throws(
        () => checkWireJson(value, { maxDepth: expectedDepth, maxNodes: expectedNodes - 1, maxCanonicalBytes: expectedBytes }),
        /Node budget/i,
        `${id}: expected node limit failure at ${expectedNodes - 1}`,
    );

    if (expectedDepth > 0) {
        assert.throws(
            () => checkWireJson(value, { maxDepth: expectedDepth - 1, maxNodes: expectedNodes, maxCanonicalBytes: expectedBytes }),
            /Depth budget/i,
            `${id}: expected depth limit failure at ${expectedDepth - 1}`,
        );
    }

    const jsBytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    assert.equal(jsBytes, expectedBytes, `${id}: JSON.stringify byte mismatch`);

    const approxBytes = measureApproxBytesExact(value, expectedDepth, expectedNodes, 48);
    compactResults.push({
        id, category,
        compactUtf8Bytes: expectedBytes,
        nodes: expectedNodes,
        depth: expectedDepth,
        approxBytes48: approxBytes,
        approxToWireRatio: +(approxBytes / expectedBytes).toFixed(3),
    });
}

const numberResults = [];
for (const item of vectors.crossLanguageNumberCases) {
    const parsed = JSON.parse(item.rawJson);
    const serialized = canonicalJson(parsed);
    const actualBytes = Buffer.byteLength(serialized, 'utf8');
    assert.equal(serialized, item.jsNormalized, `${item.id}: expected ${item.jsNormalized}, got ${serialized}`);
    assert.equal(actualBytes, item.jsBytes, `${item.id}: expected ${item.jsBytes} bytes`);
    checkWireJson(parsed, { maxDepth: 0, maxNodes: 1, maxCanonicalBytes: actualBytes });
    assert.throws(() => checkWireJson(parsed, { maxDepth: 0, maxNodes: 1, maxCanonicalBytes: actualBytes - 1 }));
    numberResults.push({
        id: item.id,
        rawJson: item.rawJson,
        jsCanonical: serialized,
        jsBytes: actualBytes,
        pythonRawDumps: item.pythonRawDumps,
    });
}

const rawLineResults = [];
for (const item of vectors.rawLineVsCanonicalCases) {
    const rawBytes = Buffer.byteLength(item.rawLine, 'utf8');
    assert.equal(rawBytes, item.expectedRawBytes, `${item.id}: raw bytes mismatch`);
    const parsed = JSON.parse(item.rawLine);
    const canonBytes = Buffer.byteLength(JSON.stringify(parsed), 'utf8');
    assert.equal(canonBytes, item.expectedCanonicalBytes, `${item.id}: canonical bytes mismatch`);
    checkWireJson(parsed, { maxDepth: item.expectedDepth, maxNodes: item.expectedNodes, maxCanonicalBytes: canonBytes });
    assert.throws(() => checkWireJson(parsed, { maxDepth: item.expectedDepth, maxNodes: item.expectedNodes, maxCanonicalBytes: canonBytes - 1 }));
    rawLineResults.push({
        id: item.id,
        rawLineBytes: rawBytes,
        canonicalBytes: canonBytes,
        inflationRatio: +(rawBytes / canonBytes).toFixed(2),
    });
}

const invalidResults = [];
for (const item of vectors.invalidCases) {
    if (item.kind === 'special_number') {
        const val = item.value === 'NaN' ? Number.NaN : item.value === 'Infinity' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
        assert.equal(isSafeJsonNumber(val), false);
        assert.throws(() => checkWireJson(val, BIG));
        invalidResults.push({ id: item.id, rejected: true });
    } else if (item.kind === 'raw_json') {
        const val = Number(item.rawJson);
        assert.equal(isSafeJsonNumber(val), false);
        assert.throws(() => checkWireJson(val, BIG));
        invalidResults.push({ id: item.id, rejected: true });
    } else if (item.kind === 'lone_surrogate') {
        const val = String.fromCharCode(item.codeUnit);
        assert.throws(() => checkWireJson(val, BIG));
        invalidResults.push({ id: item.id, rejected: true });
    } else if (item.kind === 'raw_jsonl') {
        invalidResults.push({ id: item.id, rejected: 'transport-jsonl-boundary' });
    }
}

console.log(JSON.stringify({
    runner: 'node',
    nodeVersion: process.version,
    coreResolved: coreUrl,
    status: 'ALL_PASSED',
    counts: {
        compactVectors: compactResults.length,
        crossLanguageNumberCases: numberResults.length,
        rawLineVsCanonicalCases: rawLineResults.length,
        invalidCases: invalidResults.length,
    },
    compactResults,
    numberResults,
    rawLineResults,
    invalidResults,
}, null, 2));
