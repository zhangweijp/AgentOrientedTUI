#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildAoappManifest } from '../sdk/bin/generate-aoapp.mjs';

const LAYER_PACKAGES = ['core', 'sdk', 'runtime', 'agent-driver', 'agent-driver-adapter'];

const DEP_BOUNDARIES = {
    core: {
        forbidDeps: ['@aotui/sdk', '@aotui/runtime', '@aotui/agent-driver', '@aotui/agent-driver-adapter', 'preact', 'linkedom', 'zod', 'better-sqlite3'],
        forbidNodeBuiltins: true,
    },
    sdk: {
        allowedDeps: ['@aotui/core'],
        forbidDeps: ['@aotui/runtime', '@aotui/agent-driver', '@aotui/agent-driver-adapter', 'preact', 'linkedom', 'zod', 'typebox'],
        forbidNodeBuiltins: true,
    },
    runtime: {
        forbidDeps: ['@aotui/sdk', '@aotui/agent-driver', '@aotui/agent-driver-adapter', 'preact', 'linkedom'],
        forbidNodeBuiltins: false,
    },
    'agent-driver': {
        forbidDeps: ['@aotui/core', '@aotui/sdk', '@aotui/runtime', '@aotui/agent-driver-adapter'],
        forbidNodeBuiltins: false,
    },
    'agent-driver-adapter': {
        allowedDeps: ['@aotui/core'],
        allowedPeers: ['@aotui/runtime', '@aotui/agent-driver'],
        forbidDeps: ['@aotui/sdk', 'preact', 'linkedom'],
        forbidNodeBuiltins: false,
    },
};

const BANNED_LEGACY_RE = /\b(isMutating|failureEffects|createTUIApp|useViewTypeTool|defineParams|x-aotui-ref-kind|persistenceSupport|toolAuthoringProtocol|appLifecycleSupport)\b|@aotui\/agent-driver-v2/;
const INSTANCE_NAME_RE = /^[0-9]*[A-Za-z_][A-Za-z0-9_]*$/;
const VIEW_TYPE_RE = /^(?=.*[A-Za-z])[A-Za-z0-9_]+$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_]+$/;
const LOCAL_PATH_RE = /\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\\\Users\\\\/;

function walkFiles(dir, predicate, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', '.git', 'dist', '.tmp', '.pnpm-store', 'coverage'].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkFiles(full, predicate, out);
        else if (entry.isFile() && predicate(full)) out.push(full);
    }
    return out;
}

function isSourceFile(file) {
    return /\.(?:ts|tsx|mts|cts)$/.test(file) && !/\.(?:test|spec)\.(?:ts|tsx|mts|cts)$/.test(file) && !file.endsWith('.d.ts');
}

function stripComments(source) {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
}

function extractImportSpecifiers(source) {
    const clean = stripComments(source);
    const specifiers = [];
    const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    for (const match of clean.matchAll(staticRe)) specifiers.push(match[1]);
    const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const match of clean.matchAll(dynamicRe)) specifiers.push(match[1]);
    return specifiers;
}

function packageSpecifierRoot(specifier) {
    if (specifier.startsWith('.') || specifier.startsWith('/')) return null;
    if (specifier.startsWith('node:')) return specifier;
    if (specifier.startsWith('@')) {
        const parts = specifier.split('/');
        return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
    }
    return specifier.split('/')[0];
}

function stripTsJsonComments(text) {
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1');
}

function collectDefineViewTypeCalls(source) {
    const clean = stripComments(source);
    const results = [];
    const marker = /\bdefineViewType\b/g;
    for (const match of clean.matchAll(marker)) {
        let idx = match.index + match[0].length;
        while (idx < clean.length && /\s/.test(clean[idx])) idx++;
        // Skip optional <...> type args and () call: defineViewType<Ctx>()({ ... })
        if (clean[idx] === '<') {
            let depth = 1;
            idx++;
            while (idx < clean.length && depth > 0) {
                if (clean[idx] === '<') depth++;
                else if (clean[idx] === '>') depth--;
                idx++;
            }
            while (idx < clean.length && /\s/.test(clean[idx])) idx++;
            if (clean.slice(idx, idx + 2) === '()') idx += 2;
        }
        while (idx < clean.length && /\s/.test(clean[idx])) idx++;
        if (clean[idx] !== '(') continue;
        idx++;
        while (idx < clean.length && /\s/.test(clean[idx])) idx++;
        if (clean[idx] !== '{') continue;
        const start = idx;
        let depth = 0;
        let quote = null;
        for (; idx < clean.length; idx++) {
            const ch = clean[idx];
            if (quote) {
                if (ch === '\\') { idx++; continue; }
                if (ch === quote) quote = null;
                continue;
            }
            if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
            if (ch === '{') depth++;
            else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    results.push(clean.slice(start, idx + 1));
                    break;
                }
            }
        }
    }
    return results;
}

function extractTopLevelKeys(objectLiteralText) {
    const keys = [];
    let i = 0;
    while (i < objectLiteralText.length && objectLiteralText[i] !== '{') i++;
    if (i >= objectLiteralText.length) return keys;
    i++;
    let depth = 1;
    let quote = null;
    let expectKey = true;
    while (i < objectLiteralText.length && depth > 0) {
        const ch = objectLiteralText[i];
        if (quote) {
            if (ch === '\\') { i += 2; continue; }
            if (ch === quote) quote = null;
            i++;
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            if (depth === 1 && expectKey && ch !== '`') {
                const end = objectLiteralText.indexOf(ch, i + 1);
                if (end !== -1) {
                    let after = end + 1;
                    while (after < objectLiteralText.length && /\s/.test(objectLiteralText[after])) after++;
                    if (objectLiteralText[after] === ':') keys.push(objectLiteralText.slice(i + 1, end));
                }
            }
            quote = ch;
            i++;
            continue;
        }
        if (ch === '{' || ch === '(' || ch === '[') { depth++; expectKey = false; i++; continue; }
        if (ch === '}' || ch === ')' || ch === ']') { depth--; i++; continue; }
        if (depth === 1 && ch === ',') { expectKey = true; i++; continue; }
        if (depth === 1 && expectKey && /[A-Za-z_$]/.test(ch)) {
            const m = objectLiteralText.slice(i).match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*(:|\()/);
            if (m) {
                keys.push(m[1]);
                i += m[0].length;
                expectKey = false;
                continue;
            }
        }
        if (depth === 1 && !/\s/.test(ch)) expectKey = false;
        i++;
    }
    return keys;
}

function extractToolsObjectSlice(viewConfigText) {
    const m = /\btools\s*:\s*\{/.exec(viewConfigText);
    if (!m) return null;
    let idx = m.index + m[0].length - 1;
    let depth = 0;
    let quote = null;
    const start = idx;
    for (; idx < viewConfigText.length; idx++) {
        const ch = viewConfigText[idx];
        if (quote) {
            if (ch === '\\') { idx++; continue; }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return viewConfigText.slice(start, idx + 1);
        }
    }
    return null;
}

const EXCLUDED_MD_ROOTS = new Set(['docs', '.trae', '.kiro', '.claude', '.vscode', '.agents']);

function listMarkdownFiles(rootDir) {
    if (fs.existsSync(path.join(rootDir, '.git'))) {
        try {
            const out = execFileSync('git', ['ls-files', '*.md'], { cwd: rootDir, encoding: 'utf8' });
            return out
                .split(/\r?\n/)
                .filter(Boolean)
                .filter(rel => !EXCLUDED_MD_ROOTS.has(rel.split('/')[0]))
                .map(rel => path.join(rootDir, rel))
                .filter(f => fs.existsSync(f));
        } catch {
            // Fall through to directory walk
        }
    }
    return walkFiles(rootDir, file => {
        if (!file.endsWith('.md')) return false;
        const rel = path.relative(rootDir, file).split(path.sep);
        return !EXCLUDED_MD_ROOTS.has(rel[0]);
    });
}

function extractHeadingSlugs(markdown) {
    const clean = markdown.replace(/^```[\s\S]*?^```[ \t]*$/gm, '');
    return [...clean.matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) =>
        heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-'));
}

function findBlock(markdown, heading, language) {
    const section = markdown.split(`\n${heading}\n`)[1]?.split(/\n#{1,6} /)[0];
    return section?.split('```' + language + '\n')[1]?.split('\n```')[0];
}

function findRelativeImportCycles(rootDir, packageRelDir) {
    const baseDir = path.join(rootDir, packageRelDir);
    if (!fs.existsSync(baseDir)) return [];
    const files = walkFiles(baseDir, isSourceFile).map(f => path.resolve(f));
    const graph = new Map();
    for (const file of files) {
        const clean = stripComments(fs.readFileSync(file, 'utf8'));
        const deps = [];
        const re = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
        for (const match of clean.matchAll(re)) {
            let spec = match[1];
            if (spec.endsWith('.js')) spec = spec.slice(0, -3) + '.ts';
            else if (spec.endsWith('.mjs')) spec = spec.slice(0, -4) + '.mts';
            else if (!/\.(?:ts|mts)$/.test(spec)) spec += '.ts';
            const target = path.resolve(path.dirname(file), spec);
            if (fs.existsSync(target)) deps.push(target);
        }
        graph.set(file, deps);
    }
    const visited = new Set();
    const onStack = new Set();
    const stack = [];
    const cycles = [];
    function dfs(node) {
        visited.add(node);
        onStack.add(node);
        stack.push(node);
        for (const next of graph.get(node) ?? []) {
            if (!visited.has(next)) dfs(next);
            else if (onStack.has(next)) {
                const start = stack.indexOf(next);
                cycles.push(stack.slice(start).concat(next).map(p => path.relative(rootDir, p)));
            }
        }
        stack.pop();
        onStack.delete(node);
    }
    for (const file of graph.keys()) {
        if (!visited.has(file)) dfs(file);
    }
    return cycles;
}

export async function checkRepoContracts(rootDir) {
    const root = path.resolve(rootDir);
    const errors = [];
    const fail = (rule, file, message) => {
        errors.push({ rule, file: path.relative(root, file) || '.', message });
    };

    const existingPackages = LAYER_PACKAGES.filter(pkg => fs.existsSync(path.join(root, pkg, 'package.json')));
    const demoAppsDir = path.join(root, 'demo-apps');
    const demoApps = fs.existsSync(demoAppsDir)
        ? fs.readdirSync(demoAppsDir, { withFileTypes: true })
            .filter(d => d.isDirectory() && fs.existsSync(path.join(demoAppsDir, d.name, 'package.json')))
            .map(d => path.join('demo-apps', d.name))
        : [];

    // 1. dep-boundary & 4. no-package-docs / package-files & 6. strict-tsconfig
    for (const pkg of existingPackages) {
        const pkgDir = path.join(root, pkg);
        const pkgJsonPath = path.join(pkgDir, 'package.json');
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        const policy = DEP_BOUNDARIES[pkg];
        const declaredDeps = Object.keys(pkgJson.dependencies ?? {});
        const declaredPeers = Object.keys(pkgJson.peerDependencies ?? {});

        if (policy.allowedDeps) {
            for (const dep of declaredDeps) {
                if (!policy.allowedDeps.includes(dep)) {
                    fail('dep-boundary', pkgJsonPath, `${pkg} dependency "${dep}" is outside allowed dependencies [${policy.allowedDeps.join(', ')}]`);
                }
            }
        }
        if (policy.allowedPeers) {
            for (const peer of declaredPeers) {
                if (!policy.allowedPeers.includes(peer)) {
                    fail('dep-boundary', pkgJsonPath, `${pkg} peerDependency "${peer}" is outside allowed peers [${policy.allowedPeers.join(', ')}]`);
                }
            }
        }
        for (const dep of [...declaredDeps, ...declaredPeers]) {
            if (policy.forbidDeps.includes(dep)) {
                fail('dep-boundary', pkgJsonPath, `${pkg} must not depend on "${dep}"`);
            }
        }

        const srcFiles = walkFiles(path.join(pkgDir, 'src'), isSourceFile);
        for (const file of srcFiles) {
            const text = fs.readFileSync(file, 'utf8');
            for (const spec of extractImportSpecifiers(text)) {
                const specRoot = packageSpecifierRoot(spec);
                if (!specRoot) continue;
                if (policy.forbidNodeBuiltins && specRoot.startsWith('node:')) {
                    fail('dep-boundary', file, `${pkg} source must remain platform-neutral (forbidden import "${spec}")`);
                }
                if (policy.forbidDeps.includes(specRoot)) {
                    fail('dep-boundary', file, `${pkg} source must not import "${specRoot}"`);
                }
            }
            if (BANNED_LEGACY_RE.test(text)) {
                const match = text.match(BANNED_LEGACY_RE);
                fail('no-legacy-symbols', file, `Banned legacy identifier or package reference "${match[0]}"`);
            }
            if (LOCAL_PATH_RE.test(text)) {
                fail('no-local-paths', file, 'Hardcoded machine-local filesystem path in source');
            }
        }

        if (fs.existsSync(path.join(pkgDir, 'docs'))) {
            fail('no-package-docs', path.join(pkgDir, 'docs'), `${pkg}/docs directory is forbidden; keep only concise package README`);
        }
    }

    // 2b. Recurring failure guards from ablation (no-non-null-parse-ref, no-adapter-cycles)
    for (const srcRoot of ['runtime/src', 'agent-driver-adapter/src']) {
        for (const file of walkFiles(path.join(root, srcRoot), isSourceFile)) {
            const text = stripComments(fs.readFileSync(file, 'utf8'));
            if (/parseRefAddress\s*\([^)]*\)\s*!/.test(text)) {
                fail('no-non-null-parse-ref', file, 'Do not use non-null assertion on parseRefAddress(...); narrow the nullable result explicitly');
            }
        }
    }
    for (const cycleDir of ['runtime/src/adapters', 'agent-driver/src', 'agent-driver-adapter/src']) {
        for (const cycle of findRelativeImportCycles(root, cycleDir)) {
            fail('no-adapter-cycles', path.join(root, cycle[0]), `Circular module dependency detected: ${cycle.join(' -> ')}`);
        }
    }

    // package-files & strict-tsconfig across layers + demo-apps
    for (const pkg of [...existingPackages, ...demoApps]) {
        const pkgDir = path.join(root, pkg);
        const pkgJsonPath = path.join(pkgDir, 'package.json');
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        for (const entry of pkgJson.files ?? []) {
            if (!fs.existsSync(path.join(pkgDir, entry))) {
                fail('package-files', pkgJsonPath, `Declared package "files" entry "${entry}" does not exist on disk`);
            }
        }
        const tsconfigPath = path.join(pkgDir, 'tsconfig.json');
        if (fs.existsSync(tsconfigPath)) {
            const tsConfig = JSON.parse(stripTsJsonComments(fs.readFileSync(tsconfigPath, 'utf8')));
            if (tsConfig?.compilerOptions?.strict !== true) {
                fail('strict-tsconfig', tsconfigPath, 'compilerOptions.strict must be true');
            }
        }
    }

    // 2 & 3. Demo apps: legacy symbols, local paths, manifest sync, app/ViewType/Tool naming & 64-char limit
    for (const appRel of demoApps) {
        const appDir = path.join(root, appRel);
        const pkgJsonPath = path.join(appDir, 'package.json');
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
        const appName = pkgJson?.aotui?.app_name;

        const srcFiles = walkFiles(path.join(appDir, 'src'), isSourceFile);
        for (const file of srcFiles) {
            const text = fs.readFileSync(file, 'utf8');
            const clean = stripComments(text);
            if (BANNED_LEGACY_RE.test(text)) {
                const match = text.match(BANNED_LEGACY_RE);
                fail('no-legacy-symbols', file, `Banned legacy identifier "${match[0]}"`);
            }
            if (LOCAL_PATH_RE.test(text)) {
                fail('no-local-paths', file, 'Hardcoded machine-local filesystem path in source');
            }
            if (/\bviewId\s*\([^)]*\)\s*!/.test(clean)) {
                fail('no-unsafe-viewid-bang', file, 'Do not use non-null assertion on viewId(...); check for undefined explicitly');
            }
            if (/\bas\s+Partial</.test(clean) || (!appRel.endsWith('aotui-ide') && /\bas\s+any\b/.test(clean))) {
                fail('no-unsafe-app-casts', file, 'Avoid unsafe `as Partial<...>` / `as any` casts in App source; use runtime type guards');
            }
            for (const cfg of collectDefineViewTypeCalls(text)) {
                const nameMatch = cfg.match(/(?:^|[,{\s])name\s*:\s*['"]([A-Za-z0-9_-]+)['"]/);
                const viewTypeName = nameMatch?.[1];
                if (viewTypeName && !VIEW_TYPE_RE.test(viewTypeName)) {
                    fail('app-naming', file, `ViewType name "${viewTypeName}" must match ${VIEW_TYPE_RE}`);
                }
                const toolsSlice = extractToolsObjectSlice(cfg);
                if (toolsSlice) {
                    for (const toolKey of extractTopLevelKeys(toolsSlice)) {
                        if (!TOOL_NAME_RE.test(toolKey)) {
                            fail('app-naming', file, `Tool name "${toolKey}" must match ${TOOL_NAME_RE}`);
                        }
                        if (typeof appName === 'string' && viewTypeName) {
                            const alias = `${appName}-${viewTypeName}-${toolKey}`;
                            if (alias.length > 64) {
                                fail('app-naming', file, `Native tool alias "${alias}" is ${alias.length} chars (> 64 limit)`);
                            }
                        }
                    }
                }
            }
        }

        if (pkgJson?.aotui) {
            if (typeof appName !== 'string' || !INSTANCE_NAME_RE.test(appName)) {
                fail('app-naming', pkgJsonPath, `aotui.app_name "${appName}" must match ${INSTANCE_NAME_RE}`);
            }
            const aoappPath = path.join(appDir, 'aoapp.json');
            if (!fs.existsSync(aoappPath)) {
                fail('app-manifest-sync', aoappPath, 'Missing aoapp.json; run generate-aoapp');
            } else {
                try {
                    const expected = await buildAoappManifest(appDir);
                    const actual = JSON.parse(fs.readFileSync(aoappPath, 'utf8'));
                    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
                        fail('app-manifest-sync', aoappPath, 'aoapp.json is out of sync with package.json; run generate-aoapp');
                    }
                } catch (error) {
                    fail('app-manifest-sync', aoappPath, error instanceof Error ? error.message : String(error));
                }
            }
        }
    }

    // 5. Markdown doc links & no hardcoded local paths
    const packageRoots = [...existingPackages, ...demoApps].map(p => path.resolve(root, p));
    for (const mdFile of listMarkdownFiles(root)) {
        const text = fs.readFileSync(mdFile, 'utf8');
        if (LOCAL_PATH_RE.test(text)) {
            fail('no-local-paths', mdFile, 'Hardcoded machine-local filesystem path in markdown');
        }
        const prose = text.replace(/^```[\s\S]*?^```[ \t]*$/gm, '').replace(/`[^`\n]+`/g, '');
        const ownerPkg = packageRoots.find(pkgRoot => mdFile.startsWith(pkgRoot + path.sep));
        for (const match of prose.matchAll(/\[[^\]\n]+\]\(([^()\s]+)\)/g)) {
            const href = match[1];
            if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
            const [rawFile, rawAnchor] = href.split('#');
            const filePart = decodeURIComponent(rawFile);
            const anchor = rawAnchor !== undefined ? decodeURIComponent(rawAnchor) : undefined;
            const target = filePart ? path.resolve(path.dirname(mdFile), filePart) : path.resolve(mdFile);
            if (ownerPkg && !target.startsWith(ownerPkg + path.sep) && target !== ownerPkg) {
                fail('doc-links', mdFile, `Package markdown link "${href}" escapes package directory`);
                continue;
            }
            if (!fs.existsSync(target)) {
                fail('doc-links', mdFile, `Broken relative link "${href}"`);
                continue;
            }
            if (anchor && target.endsWith('.md')) {
                const slugs = extractHeadingSlugs(fs.readFileSync(target, 'utf8'));
                if (!slugs.includes(anchor)) {
                    fail('doc-links', mdFile, `Broken markdown heading anchor "${href}"`);
                }
            }
        }
    }

    // Also check sdk/examples for unsafe viewId! or casts
    for (const file of walkFiles(path.join(root, 'sdk/examples'), isSourceFile)) {
        const clean = stripComments(fs.readFileSync(file, 'utf8'));
        if (/\bviewId\s*\([^)]*\)\s*!/.test(clean)) {
            fail('no-unsafe-viewid-bang', file, 'Do not use non-null assertion on viewId(...); check for undefined explicitly');
        }
        if (/\bas\s+(?:Partial<|any\b)/.test(clean)) {
            fail('no-unsafe-app-casts', file, 'Avoid unsafe casts in SDK examples');
        }
    }

    // 7. Consumer README contracts required by sdk/tests/package-consumer & scripts/release-local.mjs
    if (fs.existsSync(path.join(root, 'core'))) {
        const refAddressPath = path.join(root, 'core/REF-ADDRESS.md');
        if (!fs.existsSync(refAddressPath)) {
            fail('consumer-readme-contract', refAddressPath, 'core/REF-ADDRESS.md is required by core package files and release-local');
        }
    }
    const sdkReadme = path.join(root, 'sdk/README.md');
    if (fs.existsSync(sdkReadme)) {
        const text = fs.readFileSync(sdkReadme, 'utf8');
        if (!findBlock(text, '## 声明页面与工具', 'ts')) {
            fail('consumer-readme-contract', sdkReadme, 'Missing "## 声明页面与工具" heading with a ```ts example (required by verify-author-readme.mjs)');
        }
        if (!findBlock(text, '## 声明业务参数和 Ref 值', 'ts')) {
            fail('consumer-readme-contract', sdkReadme, 'Missing "## 声明业务参数和 Ref 值" heading with a ```ts example (required by verify-author-readme.mjs)');
        }
        const tsBlocks = text.split('```ts\n').length - 1;
        if (tsBlocks < 3) {
            fail('consumer-readme-contract', sdkReadme, `Expected at least 3 \`\`\`ts fenced blocks (required by verify-package-consumer.mjs), found ${tsBlocks}`);
        }
    }
    const runtimeReadme = path.join(root, 'runtime/README.md');
    if (fs.existsSync(runtimeReadme)) {
        const text = fs.readFileSync(runtimeReadme, 'utf8');
        if (!findBlock(text, '## Install an App and make a call', 'js')) {
            fail('consumer-readme-contract', runtimeReadme, 'Missing "## Install an App and make a call" heading with a ```js example');
        }
    }

    return { ok: errors.length === 0, errors };
}

function parseRootArg(argv) {
    const idx = argv.indexOf('--root');
    if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
    return process.cwd();
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
    const rootDir = parseRootArg(process.argv.slice(2));
    const result = await checkRepoContracts(rootDir);
    if (!result.ok) {
        for (const err of result.errors) {
            console.error(`${err.rule} | ${err.file} | ${err.message}`);
        }
        process.exit(1);
    }
    console.log(`[check-repo-contracts] All contract checks passed (${path.resolve(rootDir)}).`);
}
