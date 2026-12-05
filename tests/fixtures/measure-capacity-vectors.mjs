// Cross-language compact UTF-8 JSON metering verifier (Node / @aotui/core + @aotui/runtime strict-jsonl).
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

function pkgRootDir(pkgName) {
    return consumerDir
        ? join(consumerDir, 'node_modules', ...pkgName.split('/'))
        : join(repoRoot, pkgName.replace('@aotui/', ''));
}

async function resolvePkgExport(pkgName, subpath = '.') {
    const pkgDir = pkgRootDir(pkgName);
    const pkgJson = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8'));
    const entry = pkgJson.exports?.[subpath];
    const rel = typeof entry === 'string' ? entry : entry?.import ?? entry?.default;
    if (!rel) throw new Error(`Cannot resolve ${pkgName} export ${subpath} in ${pkgDir}`);
    return pathToFileURL(resolve(pkgDir, rel)).href;
}

const coreUrl = await resolvePkgExport('@aotui/core', '.');
const strictJsonlUrl = pathToFileURL(resolve(pkgRootDir('@aotui/runtime'), 'dist/transport/strict-jsonl.js')).href;
const core = await import(coreUrl);
const { parseStrictJsonLine } = await import(strictJsonlUrl);
const { checkWireJson, checkJsonLimits, canonicalJson, isSafeJsonNumber } = core;

const BIG = { maxDepth: 512, maxNodes: 100_000, maxCanonicalBytes: 16 * 1024 * 1024 };
const STRICT_APP_LIMITS = { maxLineBytes: 16 * 1024 * 1024, maxDepth: 164, maxNodes: 1_048_576, maxApproxBytes: 48 * 1024 * 1024 };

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

// 1. Compact UTF-8 / node / depth exact boundary verification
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

// 2. Cross-language numeric fact calibration (explicitly separated from unified exact vectors)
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
        kind: item.id.startsWith('sci-small-') ? 'non-integer-float-variance' : 'normalizable-to-exact-integer',
    });
}

// 3. Raw JSONL line vs compact canonical bytes (verified against actual installed parseStrictJsonLine)
const rawLineResults = [];
for (const item of vectors.rawLineVsCanonicalCases) {
    const buf = Buffer.from(item.rawLine, 'utf8');
    assert.equal(buf.length, item.expectedRawBytes, `${item.id}: raw bytes mismatch`);

    const accepted = parseStrictJsonLine(buf, { ...STRICT_APP_LIMITS, maxLineBytes: buf.length }, { stdioMode: false, checkValueDomain: false });
    assert.equal(accepted.ok, true, `${item.id}: expected parseStrictJsonLine to accept at exact raw byte limit`);

    const rejectedNarrow = parseStrictJsonLine(buf, { ...STRICT_APP_LIMITS, maxLineBytes: buf.length - 1 }, { stdioMode: false, checkValueDomain: false });
    assert.equal(rejectedNarrow.ok, false, `${item.id}: expected parseStrictJsonLine to reject below raw byte limit`);
    assert.equal(rejectedNarrow.code, 'APP_PROTOCOL_CAPACITY');

    const canonBytes = Buffer.byteLength(JSON.stringify(accepted.value), 'utf8');
    assert.equal(canonBytes, item.expectedCanonicalBytes, `${item.id}: canonical bytes mismatch`);
    checkWireJson(accepted.value, { maxDepth: item.expectedDepth, maxNodes: item.expectedNodes, maxCanonicalBytes: canonBytes });
    assert.throws(() => checkWireJson(accepted.value, { maxDepth: item.expectedDepth, maxNodes: item.expectedNodes, maxCanonicalBytes: canonBytes - 1 }));
    rawLineResults.push({
        id: item.id,
        rawLineBytes: buf.length,
        canonicalBytes: canonBytes,
        inflationRatio: +(buf.length / canonBytes).toFixed(2),
        narrowRawCapCode: rejectedNarrow.code,
    });
}

// 4. Invalid value rejection (actually calling Core checkWireJson AND Runtime parseStrictJsonLine)
const invalidResults = [];
for (const item of vectors.invalidCases) {
    if (item.kind === 'special_number') {
        const val = item.value === 'NaN' ? Number.NaN : item.value === 'Infinity' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
        assert.equal(isSafeJsonNumber(val), false);
        assert.throws(() => checkWireJson(val, BIG));
        invalidResults.push({ id: item.id, boundary: 'core-checkWireJson', rejected: true });
    } else if (item.kind === 'raw_json') {
        const val = Number(item.rawJson);
        assert.equal(isSafeJsonNumber(val), false);
        assert.throws(() => checkWireJson(val, BIG));
        const parsed = parseStrictJsonLine(Buffer.from(item.rawJson, 'utf8'), STRICT_APP_LIMITS, { stdioMode: false, checkValueDomain: true });
        assert.equal(parsed.ok, false);
        invalidResults.push({ id: item.id, boundary: 'core-checkWireJson+runtime-strict-jsonl(checkValueDomain)', rejected: true, strictJsonlCode: parsed.code });
    } else if (item.kind === 'lone_surrogate') {
        const val = String.fromCharCode(item.codeUnit);
        assert.throws(() => checkWireJson(val, BIG));
        invalidResults.push({ id: item.id, boundary: 'core-checkWireJson', rejected: true });
    } else if (item.kind === 'raw_jsonl') {
        const parsed = parseStrictJsonLine(Buffer.from(item.rawLine, 'utf8'), STRICT_APP_LIMITS, { stdioMode: false, checkValueDomain: false });
        assert.equal(parsed.ok, false, `${item.id}: expected runtime strict-jsonl rejection`);
        assert.equal(parsed.code, 'APP_PROTOCOL_INVALID', `${item.id}: got ${parsed.code}`);
        invalidResults.push({ id: item.id, boundary: 'runtime-strict-jsonl', rejected: true, strictJsonlCode: parsed.code, message: parsed.message });
    }
}

console.log(JSON.stringify({
    runner: 'node',
    nodeVersion: process.version,
    coreResolved: coreUrl,
    strictJsonlResolved: strictJsonlUrl,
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
