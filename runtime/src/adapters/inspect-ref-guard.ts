import type { InspectRefMode, InspectRefResult, JsonObject, JsonValue, RefPath, Turn } from '@aotui/core';
import { parseRefAddress } from '@aotui/core/host';

/** Hard ceiling for a single direct model-facing `system-inspect_ref` reply (compact UTF-8 bytes). */
export const MAX_MODEL_INSPECT_REF_BYTES = 32 * 1024;
/**
 * Strict protocol-neutral ceiling for Runtime's own `REF_INSPECT_TOO_LARGE` guidance reply
 * (double-escaped JSON string plus fixed envelope allowance), keeping typical outer envelopes `< 2 KiB`.
 * Final model-request enforcement with real `toolCallId`, `toolName`, and `window_budget` belongs to the Driver.
 */
const MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES = 1600;
const GUARD_ENVELOPE_ALLOWANCE_BYTES = 160;
const MAX_SAMPLE_KEYS = 8;
const MAX_KEY_DISPLAY_BYTES = 64;
const MAX_ADDRESS_PROSE_BYTES = 160;
const MAX_REF_ADDRESS_BYTES = 4096;
const STRING_CHUNK_UNITS = 4096;
/** Exact `dot-prop` grammar from `core/REF-ADDRESS.md`. */
const DOT_PROP_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function clipUtf8(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
    if (maxBytes <= 0) return '';
    let out = '';
    let used = 0;
    for (const ch of text) {
        const bytes = Buffer.byteLength(ch, 'utf8');
        if (used + bytes > maxBytes) break;
        out += ch;
        used += bytes;
    }
    return out;
}

function clipWithEllipsis(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
    if (maxBytes <= 3) return clipUtf8(text, maxBytes);
    return clipUtf8(text, maxBytes - 3) + '...';
}

/**
 * Protocol-neutral upper bound on the UTF-8 byte size of Runtime's `REF_INSPECT_TOO_LARGE` guard reply:
 * double-escaped JSON payload string length plus a fixed envelope allowance.
 */
export function encodedInspectRefGuardBytes(message: string): number {
    const payloadStr = JSON.stringify({ code: 'REF_INSPECT_TOO_LARGE', message });
    return Buffer.byteLength(JSON.stringify(payloadStr), 'utf8') + GUARD_ENVELOPE_ALLOWANCE_BYTES;
}

/**
 * Streaming early-stop compact UTF-8 JSON size check.
 * Returns `true` as soon as the compact UTF-8 encoding exceeds `limitBytes`,
 * without serializing giant strings, giant arrays, or full giant objects.
 */
export function exceedsCompactJsonBytes(value: unknown, limitBytes: number): boolean {
    let remaining = limitBytes;

    function charge(bytes: number): boolean {
        remaining -= bytes;
        return remaining < 0;
    }

    function chargeString(str: string): boolean {
        if (charge(2)) return true; // surrounding quotes
        // Every UTF-16 code unit encodes to at least 1 UTF-8 byte (surrogate pairs encode to 4 bytes >= 2 units).
        if (str.length > remaining) return true;
        let offset = 0;
        while (offset < str.length) {
            let end = Math.min(str.length, offset + STRING_CHUNK_UNITS);
            // Avoid splitting a surrogate pair across chunks.
            if (end < str.length) {
                const code = str.charCodeAt(end - 1);
                if (code >= 0xd800 && code <= 0xdbff) end += 1;
            }
            const chunk = str.slice(offset, end);
            const encoded = Buffer.byteLength(JSON.stringify(chunk), 'utf8') - 2;
            if (charge(encoded)) return true;
            offset = end;
        }
        return false;
    }

    function walk(node: unknown): boolean {
        if (node === null) return charge(4);
        switch (typeof node) {
            case 'string':
                return chargeString(node);
            case 'boolean':
                return charge(node ? 4 : 5);
            case 'number':
                return charge(Number.isFinite(node) ? String(node).length : 4);
            case 'object': {
                if (Array.isArray(node)) {
                    // `[` + `]` + commas + at least 1 byte per element.
                    if (charge(2 + Math.max(0, node.length - 1))) return true;
                    if (node.length > remaining) return true;
                    for (let i = 0; i < node.length; i++) {
                        if (walk(node[i])) return true;
                    }
                    return false;
                }
                if (charge(2)) return true; // `{}`
                let first = true;
                for (const key in node as Record<string, unknown>) {
                    if (!Object.hasOwn(node, key)) continue;
                    const val = (node as Record<string, unknown>)[key];
                    if (val === undefined) continue;
                    if (!first && charge(1)) return true; // `,`
                    first = false;
                    if (chargeString(key)) return true;
                    if (charge(1)) return true; // `:`
                    if (walk(val)) return true;
                }
                return false;
            }
            default:
                return charge(4);
        }
    }

    return walk(value);
}

function sampleObjectKeys(obj: Record<string, unknown>, limit = MAX_SAMPLE_KEYS): { keys: string[]; hasMore: boolean } {
    const keys: string[] = [];
    let hasMore = false;
    for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue;
        if (keys.length >= limit) {
            hasMore = true;
            break;
        }
        keys.push(key);
    }
    return { keys, hasMore };
}

/**
 * Formats an exact, untruncated, syntactically valid child Ref address per `core/REF-ADDRESS.md`.
 * Returns `undefined` if the exact child address would violate syntax, byte limit, or segment limit.
 */
function tryExactChildAddress(address: string, key: string): string | undefined {
    const segment = DOT_PROP_RE.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
    const candidate = address + segment;
    if (Buffer.byteLength(candidate, 'utf8') > MAX_REF_ADDRESS_BYTES) return undefined;
    if (!parseRefAddress(candidate)) return undefined;
    return candidate;
}

function tryExactArrayZeroAddress(address: string): string | undefined {
    const candidate = `${address}[0]`;
    if (Buffer.byteLength(candidate, 'utf8') > MAX_REF_ADDRESS_BYTES) return undefined;
    if (!parseRefAddress(candidate)) return undefined;
    return candidate;
}

function formatProseAddress(address: string): string | undefined {
    if (Buffer.byteLength(address, 'utf8') <= MAX_ADDRESS_PROSE_BYTES && encodedInspectRefGuardBytes(address) <= 700) {
        return address;
    }
    return undefined;
}

function formatDisplayKey(key: string, maxRawBytes = MAX_KEY_DISPLAY_BYTES): string {
    return JSON.stringify(clipWithEllipsis(key, maxRawBytes));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boundedSchemaNodeAtPath(rootSchema: JsonObject, path: RefPath): Record<string, unknown> | undefined {
    let cursor: unknown = rootSchema;
    const maxSteps = Math.min(path.length, 32);
    for (let i = 0; i < maxSteps; i++) {
        if (!isPlainObject(cursor)) return undefined;
        const segment = path[i]!;
        if (typeof segment === 'string') {
            const props = cursor.properties;
            if (isPlainObject(props) && Object.hasOwn(props, segment)) {
                cursor = props[segment];
                continue;
            }
            return undefined;
        }
        if (Array.isArray(cursor.prefixItems) && segment >= 0 && segment < cursor.prefixItems.length) {
            cursor = cursor.prefixItems[segment];
            continue;
        }
        if (isPlainObject(cursor.items)) {
            cursor = cursor.items;
            continue;
        }
        return undefined;
    }
    return isPlainObject(cursor) ? cursor : undefined;
}

function selectExactExampleAddress(
    address: string,
    keys: readonly string[],
    buildMessageWithExample: (exampleAddress: string | undefined) => string,
): string | undefined {
    for (const key of keys) {
        const exact = tryExactChildAddress(address, key);
        if (!exact) continue;
        if (encodedInspectRefGuardBytes(buildMessageWithExample(exact)) <= MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES) {
            return exact;
        }
    }
    return undefined;
}

function fitBoundedKeyedHint(
    keys: readonly string[],
    hasMore: boolean,
    address: string,
    build: (sampleFragment: string | undefined, exampleAddress: string | undefined) => string,
): string {
    // First pick an exact, valid, untruncated example address (if any sampled key fits cleanly without blowing the 2 KiB wire cap).
    const exampleAddress = selectExactExampleAddress(address, keys, candidate => build(undefined, candidate));

    // Next pack as many sample key previews as fit strictly within `MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES`.
    if (keys.length > 0) {
        const rendered: string[] = [];
        for (let i = 0; i < keys.length; i++) {
            const display = formatDisplayKey(keys[i]!);
            const nextList = [...rendered, display];
            const more = hasMore || i + 1 < keys.length;
            const fragment = more ? `[${nextList.join(', ')}] (more keys exist)` : `[${nextList.join(', ')}]`;
            if (encodedInspectRefGuardBytes(build(fragment, exampleAddress)) <= MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES) {
                rendered.push(display);
                continue;
            }
            // If even the first key's normal preview is too heavily escaped, try a tighter display-only preview.
            if (rendered.length === 0) {
                const compact = formatDisplayKey(keys[i]!, 24);
                const compactMore = hasMore || keys.length > 1;
                const compactFragment = compactMore ? `[${compact}] (more keys exist)` : `[${compact}]`;
                if (encodedInspectRefGuardBytes(build(compactFragment, exampleAddress)) <= MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES) {
                    rendered.push(compact);
                }
            }
            break;
        }
        if (rendered.length > 0) {
            const more = hasMore || rendered.length < keys.length;
            const fragment = more ? `[${rendered.join(', ')}] (more keys exist)` : `[${rendered.join(', ')}]`;
            const candidate = build(fragment, exampleAddress);
            if (encodedInspectRefGuardBytes(candidate) <= MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES) {
                return candidate;
            }
        }
    }

    const withExample = build(undefined, exampleAddress);
    if (encodedInspectRefGuardBytes(withExample) <= MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES) {
        return withExample;
    }
    return build(undefined, undefined);
}

function buildValueOverflowHint(
    address: string,
    value: JsonValue,
    rootSchemaFits: boolean,
    consoleAvailable: boolean,
): string {
    const proseAddr = formatProseAddress(address);
    const intro = proseAddr
        ? `Direct system-inspect_ref(mode="value") reply for ${proseAddr} exceeds the ${MAX_MODEL_INSPECT_REF_BYTES} B (32 KiB) model direct-read limit.`
        : `Direct system-inspect_ref(mode="value") reply exceeds the ${MAX_MODEL_INSPECT_REF_BYTES} B (32 KiB) model direct-read limit.`;

    if (Array.isArray(value)) {
        const typeText = `Type: array (length: ${value.length}).`;
        const buildArray = (exampleAddress: string | undefined) => {
            const nextSteps: string[] = [];
            if (value.length > 0) {
                nextSteps.push(
                    exampleAddress
                        ? `read a smaller element such as ${exampleAddress} with mode="value"`
                        : 'read a smaller array element using [0] with mode="value"',
                );
            }
            if (rootSchemaFits) nextSteps.push('inspect the root schema with mode="schema"');
            if (consoleAvailable) nextSteps.push('use run_code to aggregate or filter the full Ref');
            const next = nextSteps.length ? `Next step: ${nextSteps.join(', or ')}.` : undefined;
            return [intro, typeText, next].filter(Boolean).join(' ');
        };
        const exactZero = value.length > 0 ? tryExactArrayZeroAddress(address) : undefined;
        const withExample = buildArray(exactZero);
        return encodedInspectRefGuardBytes(withExample) <= MAX_MODEL_INSPECT_REF_HINT_WIRE_BYTES
            ? withExample
            : buildArray(undefined);
    }

    if (typeof value === 'string') {
        const next = consoleAvailable
            ? 'Next step: strings cannot be sliced via system-inspect_ref; use run_code (imports or tools["system-inspect_ref"]) to compute a compact result, or rely on the current page content.'
            : 'Next step: strings cannot be sliced via system-inspect_ref; rely on the current page content or available application tools.';
        return `${intro} Type: string (length: ${value.length} UTF-16 code units; exceeds 32 KiB). ${next}`;
    }

    if (isPlainObject(value)) {
        const { keys, hasMore } = sampleObjectKeys(value);
        return fitBoundedKeyedHint(keys, hasMore, address, (sampleFragment, exampleAddress) => {
            const parts: string[] = [intro];
            parts.push(sampleFragment ? `Type: object. Sample keys: ${sampleFragment}.` : 'Type: object.');
            const nextSteps: string[] = [];
            if (keys.length > 0) {
                nextSteps.push(
                    exampleAddress
                        ? `read a smaller subfield such as ${exampleAddress} with mode="value"`
                        : 'read a smaller subfield by key with mode="value"',
                );
            }
            if (rootSchemaFits) nextSteps.push('inspect the root schema with mode="schema"');
            if (consoleAvailable) nextSteps.push('use run_code to compute a compact summary from the full Ref');
            if (nextSteps.length) parts.push(`Next step: ${nextSteps.join(', or ')}.`);
            return parts.join(' ');
        });
    }

    const fallbackNext = consoleAvailable
        ? 'Next step: use run_code to inspect this Ref or rely on the current page content.'
        : 'Next step: rely on the current page content or available application tools.';
    return `${intro} Type: ${typeof value}. ${fallbackNext}`;
}

function buildSchemaOverflowHint(
    address: string,
    schema: JsonObject,
    path: RefPath,
    consoleAvailable: boolean,
): string {
    const proseAddr = formatProseAddress(address);
    const intro = proseAddr
        ? `Direct system-inspect_ref(mode="schema") reply for ${proseAddr} exceeds the ${MAX_MODEL_INSPECT_REF_BYTES} B (32 KiB) model direct-read limit because the root valueSchema is too large (schema mode always returns the full root schema, not a partial sub-schema).`
        : `Direct system-inspect_ref(mode="schema") reply exceeds the ${MAX_MODEL_INSPECT_REF_BYTES} B (32 KiB) model direct-read limit because the root valueSchema is too large (schema mode always returns the full root schema, not a partial sub-schema).`;

    const targetNode = boundedSchemaNodeAtPath(schema, path);
    const props = targetNode && isPlainObject(targetNode.properties) ? targetNode.properties : undefined;
    if (props) {
        const { keys, hasMore } = sampleObjectKeys(props);
        if (keys.length > 0) {
            return fitBoundedKeyedHint(keys, hasMore, address, (sampleFragment, exampleAddress) => {
                const parts: string[] = [intro];
                if (sampleFragment) parts.push(`Known properties at path: ${sampleFragment}.`);
                const readField = exampleAddress
                    ? `read a concrete subfield such as ${exampleAddress} with mode="value"`
                    : 'read a concrete subfield by key with mode="value"';
                parts.push(
                    consoleAvailable
                        ? `Next step: ${readField}, consult the current page, or use run_code.`
                        : `Next step: ${readField} or consult the current page.`,
                );
                return parts.join(' ');
            });
        }
    }

    const next = consoleAvailable
        ? 'Next step: rely on the current page description, read a known concrete subfield with mode="value", or inspect it inside run_code.'
        : 'Next step: rely on the current page description or read a known concrete subfield with mode="value".';
    return `${intro} ${next}`;
}

/**
 * Guards model-facing direct `system-inspect_ref` replies against exceeding 32 KiB compact UTF-8.
 * Program readers (`turn.inspectRef`, `turn.readRefs`, PTC `imports` and `tools["system-inspect_ref"]`)
 * bypass this guard and receive exact frozen values.
 */
export function guardModelInspectRef(
    turn: Pick<Turn<never>, 'inspectRef'>,
    address: string,
    mode: InspectRefMode,
    result: InspectRefResult,
    options: { readonly consoleAvailable: boolean },
): InspectRefResult {
    if (result.status !== 'ready') return result;

    if ('schema' in result) {
        if (!exceedsCompactJsonBytes({ schema: result.schema, path: result.path }, MAX_MODEL_INSPECT_REF_BYTES)) {
            return result;
        }
        const message = buildSchemaOverflowHint(address, result.schema, result.path, options.consoleAvailable);
        return Object.freeze({
            status: 'rejected' as const,
            issue: Object.freeze({ code: 'REF_INSPECT_TOO_LARGE', message }),
        });
    }

    if (!exceedsCompactJsonBytes({ value: result.value }, MAX_MODEL_INSPECT_REF_BYTES)) {
        return result;
    }

    let rootSchemaFits = false;
    const schemaCheck = turn.inspectRef(address, 'schema');
    if (schemaCheck.status === 'ready' && 'schema' in schemaCheck) {
        rootSchemaFits = !exceedsCompactJsonBytes({ schema: schemaCheck.schema, path: schemaCheck.path }, MAX_MODEL_INSPECT_REF_BYTES);
    }
    const message = buildValueOverflowHint(address, result.value, rootSchemaFits, options.consoleAvailable);
    return Object.freeze({
        status: 'rejected' as const,
        issue: Object.freeze({ code: 'REF_INSPECT_TOO_LARGE', message }),
    });
}
