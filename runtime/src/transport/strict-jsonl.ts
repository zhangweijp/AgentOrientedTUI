import { isSafeJsonNumber } from '@aotui/core';

export interface StrictJsonlLimits {
    readonly maxLineBytes: number;
    readonly maxDepth: number;
    readonly maxNodes: number;
    readonly maxApproxBytes: number;
    readonly nodeBytes?: number;
}

export interface StrictJsonlOptions {
    /** Enable stdio top-level numeric id exact-integer correlation and data-domain scanning. */
    readonly stdioMode?: boolean;
    /**
     * When true (default in stdioMode), enforce C1 number range and lone-surrogate checks
     * during the pre-parse scan. When false (Command transport), still reject BOM, invalid UTF-8,
     * malformed syntax, structural allocation limits and per-object duplicate decoded keys before
     * JSON.parse, while allowing downstream Core/Receiver semantic validation to classify and
     * redact per-frame Context/Ref data errors without tearing down the transport channel.
     */
    readonly checkValueDomain?: boolean;
}

export type StrictJsonlResult =
    | Readonly<{ ok: true; value: unknown; id: string | number | null; nodes: number }>
    | Readonly<{ ok: false; kind: 'capacity' | 'syntax' | 'data' | 'request'; code: string; message: string; id: string | number | null; nodes: number }>;
type ScannedJsonLine = Extract<StrictJsonlResult, { ok: false }> | Readonly<{
    ok: true;
    id: string | number | null;
    nodes: number;
    approxBytes: number;
    method?: string;
    parse(): unknown;
}>;

const utf8Fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isHexDigit(c: number): boolean {
    return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

function hexVal(c: number): number {
    if (c <= 0x39) return c - 0x30;
    if (c <= 0x46) return c - 0x37;
    return c - 0x57;
}

function parseHex4(text: string, pos: number): number {
    if (pos + 4 > text.length) return -1;
    const a = text.charCodeAt(pos), b = text.charCodeAt(pos + 1), c = text.charCodeAt(pos + 2), d = text.charCodeAt(pos + 3);
    if (!isHexDigit(a) || !isHexDigit(b) || !isHexDigit(c) || !isHexDigit(d)) return -1;
    return (hexVal(a) << 12) | (hexVal(b) << 8) | (hexVal(c) << 4) | hexVal(d);
}

/**
 * Verify that an RFC 8259 JSON number token in text[start..end) represents an exact
 * mathematical integer within [-9007199254740991, 9007199254740991], without expanding exponents.
 */
export function parseExactSafeIntegerToken(text: string, start: number, end: number): { ok: true; value: number } | { ok: false } {
    let i = start;
    let neg = false;
    if (i < end && text.charCodeAt(i) === 0x2d) { neg = true; i++; }
    const intStart = i;
    while (i < end && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i++;
    const intEnd = i;
    let fracStart = i;
    let fracEnd = i;
    if (i < end && text.charCodeAt(i) === 0x2e) {
        i++;
        fracStart = i;
        while (i < end && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x39) i++;
        fracEnd = i;
    }
    let exp = 0;
    if (i < end && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
        i++;
        let expNeg = false;
        if (i < end && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) {
            expNeg = text.charCodeAt(i) === 0x2d;
            i++;
        }
        const CAP = 10_000_000;
        while (i < end) {
            const d = text.charCodeAt(i) - 0x30;
            if (exp < CAP) exp = Math.min(CAP, exp * 10 + d);
            i++;
        }
        if (expNeg) exp = -exp;
    }

    const intLen = intEnd - intStart;
    const fracLen = fracEnd - fracStart;
    const totalDigits = intLen + fracLen;
    const digitAt = (idx: number) => idx < intLen ? text.charCodeAt(intStart + idx) : text.charCodeAt(fracStart + (idx - intLen));

    let firstNonZero = 0;
    while (firstNonZero < totalDigits && digitAt(firstNonZero) === 0x30) firstNonZero++;
    if (firstNonZero === totalDigits) return { ok: true, value: 0 };

    let lastNonZero = totalDigits - 1;
    while (lastNonZero > firstNonZero && digitAt(lastNonZero) === 0x30) lastNonZero--;

    const sigLen = lastNonZero - firstNonZero + 1;
    const trailingZeros = (totalDigits - 1) - lastNonZero;
    const scale = exp - fracLen + trailingZeros;
    if (scale < 0) return { ok: false };
    if (sigLen + scale > 16) return { ok: false };

    let magnitude = 0;
    for (let k = firstNonZero; k <= lastNonZero; k++) {
        magnitude = magnitude * 10 + (digitAt(k) - 0x30);
    }
    for (let z = 0; z < scale; z++) magnitude *= 10;
    if (magnitude > Number.MAX_SAFE_INTEGER) return { ok: false };
    return { ok: true, value: neg ? (magnitude === 0 ? 0 : -magnitude) : magnitude };
}

function scanNumberToken(text: string, pos: number): number {
    const len = text.length;
    let i = pos;
    if (i < len && text.charCodeAt(i) === 0x2d) i++;
    if (i >= len) return -1;
    const first = text.charCodeAt(i);
    if (first === 0x30) {
        i++;
    } else if (first >= 0x31 && first <= 0x39) {
        i++;
        while (i < len) {
            const c = text.charCodeAt(i);
            if (c < 0x30 || c > 0x39) break;
            i++;
        }
    } else {
        return -1;
    }
    if (i < len && text.charCodeAt(i) === 0x2e) {
        i++;
        if (i >= len) return -1;
        const d = text.charCodeAt(i);
        if (d < 0x30 || d > 0x39) return -1;
        i++;
        while (i < len) {
            const c = text.charCodeAt(i);
            if (c < 0x30 || c > 0x39) break;
            i++;
        }
    }
    if (i < len && (text.charCodeAt(i) === 0x65 || text.charCodeAt(i) === 0x45)) {
        i++;
        if (i < len && (text.charCodeAt(i) === 0x2b || text.charCodeAt(i) === 0x2d)) i++;
        if (i >= len) return -1;
        const d = text.charCodeAt(i);
        if (d < 0x30 || d > 0x39) return -1;
        i++;
        while (i < len) {
            const c = text.charCodeAt(i);
            if (c < 0x30 || c > 0x39) break;
            i++;
        }
    }
    return i;
}

function normalizeNegativeZero(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (Object.is(item, -0)) value[i] = 0;
            else if (item && typeof item === 'object') normalizeNegativeZero(item);
        }
        return;
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        const item = record[key];
        if (Object.is(item, -0)) {
            if (key === '__proto__') {
                Object.defineProperty(record, key, { value: 0, enumerable: true, writable: true, configurable: true });
            } else {
                record[key] = 0;
            }
        } else if (item && typeof item === 'object') {
            normalizeNegativeZero(item);
        }
    }
}

interface ScanFailure {
    readonly kind: 'capacity' | 'syntax' | 'data' | 'request';
    readonly code: string;
    readonly message: string;
}

/**
 * Bounded iterative strict UTF-8 JSONL validator + native JSON.parse (Strategy A).
 * Rejects invalid UTF-8, leading BOM, malformed syntax, structural allocation limits,
 * and duplicate decoded object keys before JSON.parse ever allocates an object tree.
 */
export function parseStrictJsonLine(line: Buffer, limits: StrictJsonlLimits, options: StrictJsonlOptions = {}): StrictJsonlResult {
    const scan = scanStrictJsonLine(line, limits, options);
    return scan.ok ? { ok: true, value: scan.parse(), id: scan.id, nodes: scan.nodes } : scan;
}

/** Allow a connection to reserve work before creating the parsed object tree. */
export function scanStrictJsonLine(line: Buffer, limits: StrictJsonlLimits, options: StrictJsonlOptions = {}): ScannedJsonLine {
    const stdioMode = options.stdioMode === true;
    const checkValueDomain = options.checkValueDomain ?? stdioMode;
    const capacityCode = stdioMode ? 'REQUEST_CAPACITY' : 'APP_PROTOCOL_CAPACITY';
    const syntaxCode = stdioMode ? 'INVALID_JSON' : 'APP_PROTOCOL_INVALID';
    const dataCode = stdioMode ? 'INVALID_DATA' : 'APP_PROTOCOL_INVALID';

    if (line.length > limits.maxLineBytes) {
        return {
            ok: false, kind: 'capacity', code: capacityCode,
            message: stdioMode
                ? `A request may use at most ${limits.maxLineBytes} bytes of UTF-8 JSON (received ${line.length} bytes). Shrink or split the request.`
                : `App command packet exceeds ${limits.maxLineBytes} bytes UTF-8 raw line limit (received ${line.length} bytes). Reduce payload size or raise worker.commandMaxLineBytes.`,
            id: null, nodes: 0,
        };
    }
    if (line.length >= 3 && line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) {
        return {
            ok: false, kind: 'syntax', code: syntaxCode,
            message: stdioMode ? 'UTF-8 BOM is not allowed in JSON Lines requests.' : 'Invalid App command JSON-Lines packet.',
            id: null, nodes: 0,
        };
    }
    let text: string;
    try {
        text = utf8Fatal.decode(line);
    } catch {
        return {
            ok: false, kind: 'syntax', code: syntaxCode,
            message: stdioMode ? 'Supply one UTF-8 JSON request per line.' : 'Invalid App command JSON-Lines packet.',
            id: null, nodes: 0,
        };
    }

    const len = text.length;
    const maxDepth = limits.maxDepth;
    const maxNodes = limits.maxNodes;
    const maxApproxBytes = limits.maxApproxBytes;
    const nodeBytes = limits.nodeBytes ?? 48;

    let pos = 0;
    let nodes = 0;
    let approxBytes = 0;
    let hasNegativeZero = false;
    let firstError: ScanFailure | undefined;

    let topIdSeen = 0;
    let topIdValue: string | number | null = null;
    let topIdValid = false;
    let method: string | undefined;

    function syntaxError(message = stdioMode ? 'Supply one UTF-8 JSON request per line.' : 'Invalid App command JSON-Lines packet.'): never {
        throw { kind: 'syntax', code: syntaxCode, message } satisfies ScanFailure;
    }
    function capacityError(message: string): never {
        throw { kind: 'capacity', code: capacityCode, message } satisfies ScanFailure;
    }
    const recordError = (failure: ScanFailure): void => {
        firstError ??= failure;
        if (!stdioMode) throw failure;
    };

    const skipWs = (): void => {
        while (pos < len) {
            const c = text.charCodeAt(pos);
            if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) pos++;
            else break;
        }
    };

    const chargeNode = (extraBytes: number): void => {
        nodes++;
        approxBytes += nodeBytes + extraBytes;
        if (nodes > maxNodes) capacityError(`JSON node budget exceeded (limit ${maxNodes} nodes; stopped at ${nodes}). Reduce JSON element count.`);
        if (approxBytes > maxApproxBytes) capacityError(`JSON allocation byte budget exceeded (limit ${maxApproxBytes} approx bytes; stopped at >= ${approxBytes} bytes). Reduce payload size or node density.`);
    };

    const scanString = (needDecoded: boolean, baseOverhead: number): { value: string | null; rawLen: number; loneSurrogate: boolean } => {
        pos++; // skip opening '"'
        const contentStart = pos;
        const remainingBytes = maxApproxBytes - approxBytes - baseOverhead;
        if (remainingBytes < 0) {
            capacityError(`JSON allocation byte budget exceeded (limit ${maxApproxBytes} approx bytes; stopped at >= ${approxBytes + baseOverhead} bytes). Reduce payload size or node density.`);
        }
        const maxRawUnits = Math.floor(remainingBytes / 2);
        let out: string | null = null;
        let segStart = pos;
        let loneSurrogate = false;
        while (pos < len) {
            const c = text.charCodeAt(pos);
            if (c === 0x22) {
                const rawLen = pos - contentStart;
                pos++;
                if (!needDecoded) return { value: null, rawLen, loneSurrogate };
                if (out === null) return { value: text.slice(contentStart, pos - 1), rawLen, loneSurrogate };
                if (segStart < pos - 1) out += text.slice(segStart, pos - 1);
                return { value: out, rawLen, loneSurrogate };
            }
            const usedUnits = pos - contentStart;
            if (usedUnits >= maxRawUnits) {
                capacityError(`JSON allocation byte budget exceeded (limit ${maxApproxBytes} approx bytes; stopped at >= ${approxBytes + baseOverhead + (usedUnits + 1) * 2} bytes). Reduce payload size or node density.`);
            }
            if (c < 0x20) syntaxError();
            if (c === 0x5c) {
                if (needDecoded) {
                    if (out === null) out = text.slice(contentStart, pos);
                    else if (segStart < pos) out += text.slice(segStart, pos);
                }
                pos++;
                if (pos >= len) syntaxError();
                const esc = text.charCodeAt(pos);
                let decodedChar = '';
                if (esc === 0x22) { decodedChar = '"'; pos++; }
                else if (esc === 0x5c) { decodedChar = '\\'; pos++; }
                else if (esc === 0x2f) { decodedChar = '/'; pos++; }
                else if (esc === 0x62) { decodedChar = '\b'; pos++; }
                else if (esc === 0x66) { decodedChar = '\f'; pos++; }
                else if (esc === 0x6e) { decodedChar = '\n'; pos++; }
                else if (esc === 0x72) { decodedChar = '\r'; pos++; }
                else if (esc === 0x74) { decodedChar = '\t'; pos++; }
                else if (esc === 0x75) {
                    const u1 = parseHex4(text, pos + 1);
                    if (u1 < 0) syntaxError();
                    pos += 5;
                    if (u1 >= 0xd800 && u1 <= 0xdbff) {
                        if (pos + 6 <= len && text.charCodeAt(pos) === 0x5c && text.charCodeAt(pos + 1) === 0x75) {
                            const u2 = parseHex4(text, pos + 2);
                            if (u2 >= 0xdc00 && u2 <= 0xdfff) {
                                pos += 6;
                                if (needDecoded) decodedChar = String.fromCharCode(u1, u2);
                            } else {
                                loneSurrogate = true;
                                if (needDecoded) decodedChar = String.fromCharCode(u1);
                            }
                        } else {
                            loneSurrogate = true;
                            if (needDecoded) decodedChar = String.fromCharCode(u1);
                        }
                    } else if (u1 >= 0xdc00 && u1 <= 0xdfff) {
                        loneSurrogate = true;
                        if (needDecoded) decodedChar = String.fromCharCode(u1);
                    } else if (needDecoded) {
                        decodedChar = String.fromCharCode(u1);
                    }
                } else {
                    syntaxError();
                }
                if (needDecoded) {
                    out += decodedChar;
                    segStart = pos;
                }
                continue;
            }
            if (c >= 0xd800 && c <= 0xdbff) {
                const next = text.charCodeAt(pos + 1);
                if (next >= 0xdc00 && next <= 0xdfff) { pos += 2; continue; }
                loneSurrogate = true;
                pos++;
                continue;
            }
            if (c >= 0xdc00 && c <= 0xdfff) {
                loneSurrogate = true;
                pos++;
                continue;
            }
            pos++;
        }
        syntaxError();
    };

    type Frame = { readonly type: 'obj'; readonly keys: Set<string>; readonly isTop: boolean } | { readonly type: 'arr' };
    const stack: Frame[] = [];
    let expectingValue = true;
    let currentKeyIsTopId = false;
    let currentKeyIsTopMethod = false;

    const readObjectKey = (frame: Extract<Frame, { type: 'obj' }>): void => {
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x22) syntaxError();
        const k = scanString(true, 4);
        approxBytes += k.rawLen * 2 + 4;
        if (approxBytes > maxApproxBytes) capacityError(`JSON allocation byte budget exceeded (limit ${maxApproxBytes} approx bytes; stopped at >= ${approxBytes} bytes). Reduce payload size or node density.`);
        if (k.loneSurrogate && checkValueDomain) {
            recordError({ kind: 'data', code: dataCode, message: 'JSON object keys must be well-formed Unicode.' });
        }
        const key = k.value!;
        if (frame.isTop && stdioMode && key === 'id') {
            topIdSeen++;
            currentKeyIsTopId = true;
        }
        currentKeyIsTopMethod = frame.isTop && stdioMode && key === 'method';
        if (frame.keys.has(key)) {
            recordError(frame.isTop && stdioMode && key === 'id'
                ? { kind: 'request', code: 'INVALID_REQUEST', message: 'Duplicate top-level request id.' }
                : { kind: 'data', code: dataCode, message: 'Duplicate object keys are not allowed in JSON.' });
        } else {
            frame.keys.add(key);
        }
        skipWs();
        if (pos >= len || text.charCodeAt(pos) !== 0x3a) syntaxError();
        pos++;
    };

    try {
        skipWs();
        if (pos >= len) syntaxError();

        while (true) {
            if (expectingValue) {
                skipWs();
                if (pos >= len) syntaxError();
                const c = text.charCodeAt(pos);
                const isTopId = currentKeyIsTopId;
                const isTopMethod = currentKeyIsTopMethod;
                currentKeyIsTopId = false;
                currentKeyIsTopMethod = false;

                if (c === 0x7b) {
                    if (stack.length + 1 > maxDepth) capacityError(`JSON nesting depth budget exceeded (limit ${maxDepth} levels; stopped at depth ${stack.length + 1}). Flatten nested JSON structures.`);
                    chargeNode(0);
                    if (isTopId) topIdValid = false;
                    pos++;
                    skipWs();
                    if (pos < len && text.charCodeAt(pos) === 0x7d) {
                        pos++;
                        expectingValue = false;
                    } else {
                        const frame: Extract<Frame, { type: 'obj' }> = { type: 'obj', keys: new Set(), isTop: stack.length === 0 };
                        stack.push(frame);
                        readObjectKey(frame);
                        expectingValue = true;
                    }
                    continue;
                } else if (c === 0x5b) {
                    if (stack.length + 1 > maxDepth) capacityError(`JSON nesting depth budget exceeded (limit ${maxDepth} levels; stopped at depth ${stack.length + 1}). Flatten nested JSON structures.`);
                    chargeNode(0);
                    if (isTopId) topIdValid = false;
                    pos++;
                    skipWs();
                    if (pos < len && text.charCodeAt(pos) === 0x5d) {
                        pos++;
                        expectingValue = false;
                    } else {
                        stack.push({ type: 'arr' });
                        expectingValue = true;
                    }
                    continue;
                } else if (c === 0x22) {
                    const s = scanString(isTopId || isTopMethod, nodeBytes);
                    chargeNode(s.rawLen * 2);
                    if (s.loneSurrogate) {
                        if (isTopId) topIdValid = false;
                        if (checkValueDomain) {
                            recordError({ kind: 'data', code: dataCode, message: 'JSON strings must be well-formed Unicode.' });
                        }
                    } else if (isTopId) {
                        topIdValue = s.value;
                        topIdValid = true;
                    } else if (isTopMethod) method = s.value ?? undefined;
                    expectingValue = false;
                } else if (c === 0x74) {
                    if (text.startsWith('true', pos)) { pos += 4; chargeNode(0); if (isTopId) topIdValid = false; expectingValue = false; }
                    else syntaxError();
                } else if (c === 0x66) {
                    if (text.startsWith('false', pos)) { pos += 5; chargeNode(0); if (isTopId) topIdValid = false; expectingValue = false; }
                    else syntaxError();
                } else if (c === 0x6e) {
                    if (text.startsWith('null', pos)) { pos += 4; chargeNode(0); if (isTopId) topIdValid = false; expectingValue = false; }
                    else syntaxError();
                } else if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
                    const numStart = pos;
                    const numEnd = scanNumberToken(text, pos);
                    if (numEnd < 0) syntaxError();
                    pos = numEnd;
                    chargeNode(24);
                    if (isTopId) {
                        const exact = parseExactSafeIntegerToken(text, numStart, numEnd);
                        if (exact.ok) {
                            topIdValue = exact.value;
                            topIdValid = true;
                            if (exact.value === 0 && text.charCodeAt(numStart) === 0x2d) hasNegativeZero = true;
                        } else {
                            topIdValid = false;
                            recordError({
                                kind: 'request', code: 'INVALID_REQUEST',
                                message: 'Provide a string or exact safe integer request id.',
                            });
                        }
                    } else if (checkValueDomain) {
                        const num = Number(text.slice(numStart, numEnd));
                        if (!isSafeJsonNumber(num)) {
                            recordError({
                                kind: 'data', code: dataCode,
                                message: 'JSON numbers must be finite binary64 values within ±9007199254740991.',
                            });
                        } else if (Object.is(num, -0)) {
                            hasNegativeZero = true;
                        }
                    } else if (text.charCodeAt(numStart) === 0x2d && Object.is(Number(text.slice(numStart, numEnd)), -0)) {
                        hasNegativeZero = true;
                    }
                    expectingValue = false;
                } else {
                    syntaxError();
                }
            }

            while (stack.length > 0) {
                skipWs();
                if (pos >= len) syntaxError();
                const top = stack[stack.length - 1]!;
                const c = text.charCodeAt(pos);
                if (top.type === 'obj') {
                    if (c === 0x7d) { pos++; stack.pop(); continue; }
                    if (c === 0x2c) {
                        pos++;
                        readObjectKey(top);
                        expectingValue = true;
                        break;
                    }
                    syntaxError();
                } else {
                    if (c === 0x5d) { pos++; stack.pop(); continue; }
                    if (c === 0x2c) { pos++; expectingValue = true; break; }
                    syntaxError();
                }
            }
            if (stack.length === 0 && !expectingValue) break;
        }
        skipWs();
        if (pos !== len) syntaxError();
    } catch (caught) {
        const failure = caught as ScanFailure;
        return {
            ok: false,
            kind: failure.kind ?? 'syntax',
            code: failure.code ?? syntaxCode,
            message: failure.message ?? 'Invalid JSON Lines packet.',
            id: null,
            nodes,
        };
    }

    const correlatedId = stdioMode && topIdSeen === 1 && topIdValid ? topIdValue : null;
    if (firstError) {
        return {
            ok: false,
            kind: firstError.kind,
            code: firstError.code,
            message: firstError.message,
            id: correlatedId,
            nodes,
        };
    }
    return { ok: true, id: correlatedId, nodes, approxBytes, ...(method === undefined ? {} : { method }),
        parse() {
            const value: unknown = JSON.parse(text);
            if (hasNegativeZero) normalizeNegativeZero(value);
            return value;
        } };
}
