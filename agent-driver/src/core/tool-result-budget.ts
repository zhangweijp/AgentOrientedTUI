import { isDeepStrictEqual } from 'node:util';
import type { ModelMessage } from 'ai';
import type { ToolConsoleScope, ToolOutcomeStatus, ToolResult, ToolSubcallFact } from './interfaces.js';
import { ModelInputError } from './model-input-error.js';
import { boundAnthropicSearchError, type AnthropicSearchError } from './anthropic-tool-history.js';

/** Fixed independent single-tool-result ceiling (32 KiB compact UTF-8), active even without model budget config. */
export const MAX_MODEL_TOOL_RESULT_BYTES = 32 * 1024;
/** Hard ceiling for a `REF_INSPECT_TOO_LARGE` guard reply including any attached `window_budget` reference (`< 2 KiB`). */
export const MAX_INSPECT_REF_GUARD_TOOL_RESULT_BYTES = 2000;
export const NEUTRAL_TOOL_RESULT_OMITTED = '[Old tool result payload omitted for context budget]';

const VALID_OUTCOMES = new Set<ToolOutcomeStatus>(['succeeded', 'rejected', 'failed', 'accepted', 'unknown']);
const VALID_SCOPES = new Set<ToolConsoleScope>(['retained', 'reset', 'lost']);
const AOTUI_PROVIDER_OPTION_KEY = 'aotui';

const OPENAI_EMPTY_SHELL_BYTES = Buffer.byteLength(
    JSON.stringify({ role: 'tool', tool_call_id: '', name: '', content: '' }),
    'utf8',
);
const ANTHROPIC_EMPTY_SHELL_BYTES = Buffer.byteLength(
    JSON.stringify({ type: 'tool_result', tool_use_id: '', content: '' }),
    'utf8',
);
const ANTHROPIC_ERROR_EMPTY_SHELL_BYTES = Buffer.byteLength(
    JSON.stringify({ type: 'tool_result', tool_use_id: '', is_error: true, content: '' }),
    'utf8',
);

export interface TrustedToolOutcome {
    readonly outcomeStatus: ToolOutcomeStatus;
    readonly errorCode?: string;
    readonly retryable?: false;
    readonly scope?: ToolConsoleScope;
    readonly subcalls?: readonly ToolSubcallFact[];
}

export interface ToolResultPartLike {
    readonly type: 'tool-result';
    readonly toolCallId: string;
    readonly toolName: string;
    readonly output: unknown;
    readonly providerOptions?: Record<string, unknown>;
    readonly [key: string]: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clipUtf8(text: string, maxBytes: number): string {
    if (maxBytes <= 0) return '';
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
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
    if (maxBytes <= 0) return '';
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
    if (maxBytes <= 3) return clipUtf8(text, maxBytes);
    return clipUtf8(text, maxBytes - 3) + '...';
}

function normalizeScope(value: unknown): ToolConsoleScope | undefined {
    return typeof value === 'string' && VALID_SCOPES.has(value as ToolConsoleScope)
        ? value as ToolConsoleScope
        : undefined;
}

function normalizeSubcalls(value: unknown): readonly ToolSubcallFact[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const normalized: ToolSubcallFact[] = [];
    for (const entry of value) {
        if (!isPlainObject(entry)) return undefined;
        if (
            typeof entry.invocationId !== 'string' || entry.invocationId.length === 0 ||
            typeof entry.toolName !== 'string' || entry.toolName.length === 0 ||
            typeof entry.status !== 'string' || entry.status.length === 0
        ) {
            return undefined;
        }
        if (entry.admitted !== undefined && typeof entry.admitted !== 'boolean') return undefined;
        if (entry.code !== undefined && typeof entry.code !== 'string') return undefined;
        normalized.push(Object.freeze({
            invocationId: entry.invocationId,
            toolName: entry.toolName,
            status: entry.status,
            ...(entry.admitted !== undefined ? { admitted: entry.admitted } : {}),
            ...(typeof entry.code === 'string' && entry.code.length > 0 ? { code: entry.code } : {}),
        }));
    }
    return Object.freeze(normalized);
}

function deriveTrustedOutcome(result: ToolResult): TrustedToolOutcome {
    const outcomeStatus: ToolOutcomeStatus = result.outcomeStatus ?? (result.error ? 'failed' : 'succeeded');
    const uncertain = outcomeStatus === 'accepted' || outcomeStatus === 'unknown';
    const errorCode = typeof result.error?.code === 'string' && result.error.code.length > 0
        ? result.error.code
        : undefined;
    const scope = normalizeScope(result.scope);
    const subcalls = normalizeSubcalls(result.subcalls);
    return Object.freeze({
        outcomeStatus,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(uncertain ? { retryable: false as const } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(subcalls !== undefined ? { subcalls } : {}),
    });
}

/**
 * Attaches trusted execution outcome metadata from the same batch to matching tool-result parts.
 * SDK/Provider-executed tool messages (where `results` is empty) are left untouched so no status is fabricated.
 */
export function attachTrustedToolOutcomes(
    message: ModelMessage,
    results: readonly ToolResult[],
): ModelMessage {
    if (message.role !== 'tool' || !Array.isArray(message.content) || results.length === 0) {
        return message;
    }
    const byId = new Map<string, TrustedToolOutcome>();
    for (const result of results) {
        if (typeof result?.toolCallId === 'string' && result.toolCallId.length > 0) {
            byId.set(result.toolCallId, deriveTrustedOutcome(result));
        }
    }
    if (byId.size === 0) return message;

    let changed = false;
    const nextContent = (message.content as readonly unknown[]).map(part => {
        if (!isPlainObject(part) || part.type !== 'tool-result' || typeof part.toolCallId !== 'string') {
            return part;
        }
        const trusted = byId.get(part.toolCallId);
        if (!trusted) return part;
        changed = true;
        const existingProviderOptions = isPlainObject(part.providerOptions) ? part.providerOptions : undefined;
        const existingAotui = existingProviderOptions && isPlainObject(existingProviderOptions[AOTUI_PROVIDER_OPTION_KEY])
            ? existingProviderOptions[AOTUI_PROVIDER_OPTION_KEY] as Record<string, unknown>
            : undefined;
        return {
            ...part,
            providerOptions: {
                ...(existingProviderOptions ?? {}),
                [AOTUI_PROVIDER_OPTION_KEY]: {
                    ...(existingAotui ?? {}),
                    trustedOutcome: trusted,
                },
            },
        };
    });

    if (!changed) return message;
    return {
        ...message,
        content: nextContent,
    } as ModelMessage;
}

export function readTrustedToolOutcome(part: unknown): TrustedToolOutcome | undefined {
    if (!isPlainObject(part) || part.type !== 'tool-result') return undefined;
    if (!isPlainObject(part.providerOptions)) return undefined;
    const aotui = part.providerOptions[AOTUI_PROVIDER_OPTION_KEY];
    if (!isPlainObject(aotui)) return undefined;
    const raw = aotui.trustedOutcome;
    if (!isPlainObject(raw)) return undefined;
    const status = raw.outcomeStatus;
    if (typeof status !== 'string' || !VALID_OUTCOMES.has(status as ToolOutcomeStatus)) return undefined;
    const errorCode = typeof raw.errorCode === 'string' && raw.errorCode.length > 0 ? raw.errorCode : undefined;
    const retryable = raw.retryable === false ? false as const : undefined;
    const scope = normalizeScope(raw.scope);
    const subcalls = normalizeSubcalls(raw.subcalls);
    return Object.freeze({
        outcomeStatus: status as ToolOutcomeStatus,
        ...(errorCode !== undefined ? { errorCode } : {}),
        ...(retryable === false ? { retryable: false as const } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(subcalls !== undefined ? { subcalls } : {}),
    });
}

function stripTrustedOutcomeFromProviderOptions(providerOptions: unknown): Record<string, unknown> | undefined {
    if (!isPlainObject(providerOptions) || !Object.hasOwn(providerOptions, AOTUI_PROVIDER_OPTION_KEY)) {
        return providerOptions as Record<string, unknown> | undefined;
    }
    const aotui = providerOptions[AOTUI_PROVIDER_OPTION_KEY];
    if (!isPlainObject(aotui) || (!Object.hasOwn(aotui, 'trustedOutcome') && !Object.hasOwn(aotui, 'compactionPreservedIds'))) {
        return providerOptions;
    }
    const { trustedOutcome: _removedOutcome, compactionPreservedIds: _removedPreserved, ...restAotui } = aotui;
    const { [AOTUI_PROVIDER_OPTION_KEY]: _oldAotui, ...restOpts } = providerOptions;
    if (Object.keys(restAotui).length > 0) {
        return { ...restOpts, [AOTUI_PROVIDER_OPTION_KEY]: restAotui };
    }
    return Object.keys(restOpts).length > 0 ? restOpts : undefined;
}

/** Strips internal `providerOptions.aotui.trustedOutcome` metadata before handing messages to AI SDK Providers. */
export function stripInternalProviderOptions(messages: readonly ModelMessage[]): ModelMessage[] {
    let anyChanged = false;
    const next = messages.map(message => {
        let msgChanged = false;
        const msgRecord = message as unknown as Record<string, unknown>;
        const nextMsgProviderOptions = stripTrustedOutcomeFromProviderOptions(msgRecord.providerOptions);
        if (nextMsgProviderOptions !== msgRecord.providerOptions) msgChanged = true;

        let nextContent = message.content;
        if (Array.isArray(message.content)) {
            let contentChanged = false;
            const mapped = (message.content as readonly unknown[]).map(part => {
                if (!isPlainObject(part) || !Object.hasOwn(part, 'providerOptions')) return part;
                const stripped = stripTrustedOutcomeFromProviderOptions(part.providerOptions);
                if (stripped === part.providerOptions) return part;
                contentChanged = true;
                const { providerOptions: _old, ...restPart } = part;
                return stripped ? { ...restPart, providerOptions: stripped } : restPart;
            });
            if (contentChanged) {
                nextContent = mapped as ModelMessage['content'];
                msgChanged = true;
            }
        }

        if (!msgChanged) return message;
        anyChanged = true;
        const { providerOptions: _oldMsgOpts, ...restMsg } = msgRecord;
        return {
            ...restMsg,
            content: nextContent,
            ...(nextMsgProviderOptions ? { providerOptions: nextMsgProviderOptions } : {}),
        } as ModelMessage;
    });
    return anyChanged ? next : [...messages];
}

function outputPayloadString(output: unknown): string {
    if (!isPlainObject(output)) return JSON.stringify(output ?? null);
    if (output.type === 'text' || output.type === 'error-text') {
        return typeof output.value === 'string' ? output.value : JSON.stringify(output.value ?? '');
    }
    if (output.type === 'json' || output.type === 'error-json') {
        return JSON.stringify(output.value ?? null);
    }
    return JSON.stringify(output);
}

/**
 * Conservative worst-case single tool-result encoded UTF-8 byte count across Provider formats
 * (OpenAI Chat/Responses double-escaped string content + Anthropic tool_result block).
 * Serializes `outputPayloadString` only once and adds exact empty-shell overhead (minus 2 bytes per empty `""`).
 */
export function measureSingleToolResultBytes(part: Pick<ToolResultPartLike, 'toolCallId' | 'toolName' | 'output'>): number {
    const payloadStr = outputPayloadString(part.output);
    const isError = isPlainObject(part.output) && (part.output.type === 'error-json' || part.output.type === 'error-text');
    const payloadBytes = Buffer.byteLength(JSON.stringify(payloadStr), 'utf8');
    const callIdBytes = Buffer.byteLength(JSON.stringify(part.toolCallId), 'utf8');
    const toolNameBytes = Buffer.byteLength(JSON.stringify(part.toolName), 'utf8');
    const openaiBytes = OPENAI_EMPTY_SHELL_BYTES + (callIdBytes - 2) + (toolNameBytes - 2) + (payloadBytes - 2);
    const anthropicBytes = (isError ? ANTHROPIC_ERROR_EMPTY_SHELL_BYTES : ANTHROPIC_EMPTY_SHELL_BYTES)
        + (callIdBytes - 2) + (payloadBytes - 2);
    return Math.max(openaiBytes, anthropicBytes);
}

function extractWindowBudget(output: unknown): unknown {
    if (!isPlainObject(output) || (output.type !== 'json' && output.type !== 'error-json')) return undefined;
    if (!isPlainObject(output.value)) return undefined;
    return output.value.window_budget;
}

function extractCompactWindowBudget(budget: unknown): unknown {
    if (!isPlainObject(budget)) return undefined;
    if (typeof budget.report_id === 'string') return { report_id: budget.report_id };
    return undefined;
}

function isAlreadyCompactWindowBudget(budget: unknown): boolean {
    return isPlainObject(budget) && typeof budget.report_id === 'string' && Object.keys(budget).length === 1;
}

function extractStructuredErrorFields(output: unknown): { code?: string; message?: string } {
    if (!isPlainObject(output) || output.type !== 'error-json' || !isPlainObject(output.value)) return {};
    return {
        ...(typeof output.value.code === 'string' && output.value.code.length > 0 ? { code: output.value.code } : {}),
        ...(typeof output.value.message === 'string' ? { message: output.value.message } : {}),
    };
}

function trustedConsoleFacts(trusted: TrustedToolOutcome): {
    scope?: ToolConsoleScope;
    subcalls?: ToolSubcallFact[];
} {
    return {
        ...(trusted.scope !== undefined ? { scope: trusted.scope } : {}),
        ...(trusted.subcalls !== undefined
            ? { subcalls: trusted.subcalls.map(call => ({ ...call })) }
            : {}),
    };
}

function hasTrustedConsoleFacts(trusted: TrustedToolOutcome): boolean {
    return trusted.scope !== undefined || trusted.subcalls !== undefined;
}

function buildTrustedSucceededValue(
    trusted: TrustedToolOutcome,
    options?: {
        readonly note?: string;
        readonly windowBudget?: unknown;
    },
): Record<string, unknown> {
    return {
        status: 'succeeded',
        payload_omitted: true,
        ...trustedConsoleFacts(trusted),
        ...(options?.note !== undefined ? { note: options.note } : {}),
        ...(options?.windowBudget !== undefined ? { window_budget: options.windowBudget } : {}),
    };
}

function buildTrustedErrorValue(
    trusted: TrustedToolOutcome,
    originalCode: string | undefined,
    options: {
        readonly message: string;
        readonly payloadOmitted?: boolean;
        readonly note?: string;
        readonly windowBudget?: unknown;
    },
): Record<string, unknown> {
    const uncertain = trusted.outcomeStatus === 'accepted' || trusted.outcomeStatus === 'unknown';
    return {
        status: trusted.outcomeStatus,
        ...(originalCode !== undefined ? { code: originalCode } : {}),
        message: options.message,
        ...(options.payloadOmitted ? { payload_omitted: true } : {}),
        ...(uncertain ? { retryable: false } : {}),
        ...trustedConsoleFacts(trusted),
        ...(options.note !== undefined ? { note: options.note } : {}),
        ...(options.windowBudget !== undefined ? { window_budget: options.windowBudget } : {}),
    };
}

function makePart(base: ToolResultPartLike, output: unknown): ToolResultPartLike {
    return { ...base, output };
}

function budgetExceededForTool(part: ToolResultPartLike, limitBytes: number, requiredBytes: number, reason: string): ModelInputError {
    return new ModelInputError(
        'MODEL_INPUT_BUDGET_EXCEEDED',
        reason,
        {
            toolCallId: part.toolCallId,
            toolName: part.toolName,
            limitBytes,
            requiredBytes,
        },
    );
}

/**
 * Faithfully trims a single `tool-result` part to fit `limitBytes` (or forcibly omits large payload when requested).
 * - Never truncates an original `error.code` or drops/truncates trusted Console `scope`/`subcalls`;
 *   throws `MODEL_INPUT_BUDGET_EXCEEDED` if the minimal faithful envelope cannot fit.
 * - Preserves the absence of a status for unattributed and provider-executed results.
 */
export function trimToolResultPart(
    part: ToolResultPartLike,
    limitBytes: number,
    options?: {
        readonly forceOmitPayload?: boolean;
        readonly neutralPlaceholder?: string;
    },
): ToolResultPartLike {
    const forceOmit = options?.forceOmitPayload === true;
    if (!forceOmit && (!Number.isFinite(limitBytes) || measureSingleToolResultBytes(part) <= limitBytes)) {
        return part;
    }

    const fits = (candidate: ToolResultPartLike) =>
        !Number.isFinite(limitBytes) || measureSingleToolResultBytes(candidate) <= limitBytes;

    const trusted = readTrustedToolOutcome(part);
    const windowBudget = extractWindowBudget(part.output);
    const compactBudget = extractCompactWindowBudget(windowBudget);
    const hasShrinkableWindowBudget = compactBudget !== undefined && !isAlreadyCompactWindowBudget(windowBudget);

    // When not forcibly omitting payloads, first try shrinking a `REF_INSPECT_TOO_LARGE` guard's
    // `window_budget` to `{ report_id }` so the bounded direct-read guidance message stays intact.
    if (
        !forceOmit &&
        isInspectRefTooLargePart(part, trusted ?? null) &&
        hasShrinkableWindowBudget &&
        isPlainObject(part.output) &&
        part.output.type === 'error-json' &&
        isPlainObject(part.output.value)
    ) {
        const compacted = makePart(part, {
            type: 'error-json',
            value: { ...part.output.value, window_budget: compactBudget },
        });
        if (fits(compacted)) {
            return compacted;
        }
    }

    const structuredError = extractStructuredErrorFields(part.output);
    const neutralNote = options?.neutralPlaceholder ?? NEUTRAL_TOOL_RESULT_OMITTED;

    if (trusted) {
        const consoleFacts = hasTrustedConsoleFacts(trusted);
        if (trusted.outcomeStatus === 'succeeded') {
            const note = forceOmit
                ? 'Tool succeeded; result payload omitted for context budget.'
                : 'Tool succeeded; large result payload was omitted to fit the model input budget.';
            const candidates: ToolResultPartLike[] = [];
            if (windowBudget !== undefined) {
                candidates.push(makePart(part, {
                    type: 'json',
                    value: buildTrustedSucceededValue(trusted, { note, windowBudget }),
                }));
            }
            if (hasShrinkableWindowBudget) {
                candidates.push(makePart(part, {
                    type: 'json',
                    value: buildTrustedSucceededValue(trusted, { note, windowBudget: compactBudget }),
                }));
            }
            candidates.push(makePart(part, {
                type: 'json',
                value: buildTrustedSucceededValue(trusted, { note }),
            }));
            candidates.push(makePart(part, {
                type: 'json',
                value: buildTrustedSucceededValue(trusted),
            }));
            for (const candidate of candidates) {
                if (fits(candidate)) return candidate;
            }
            const minimal = candidates.at(-1)!;
            throw budgetExceededForTool(
                part,
                limitBytes,
                measureSingleToolResultBytes(minimal),
                consoleFacts
                    ? `Minimal faithful succeeded tool result for ${part.toolName} (${part.toolCallId}) cannot fit within the ${limitBytes} B model input budget without dropping or truncating Console scope/subcalls.`
                    : `Minimal faithful succeeded tool result for ${part.toolName} (${part.toolCallId}) exceeds the ${limitBytes} B model budget.`,
            );
        }

        // Trusted failed / rejected / accepted / unknown
        const uncertain = trusted.outcomeStatus === 'accepted' || trusted.outcomeStatus === 'unknown';
        const originalCode = trusted.errorCode ?? structuredError.code;
        const rawMessage = structuredError.message ?? '';
        const uncertaintyGuidance = uncertain
            ? 'The Tool call may have had effects. Inspect current application state or business records; do not retry blindly.'
            : 'Large failure details were omitted for model input budget; original error.code is preserved verbatim.';

        // Try preserving full code + console facts + bounded message + omission note + window_budget,
        // degrading only message/note/budget — NEVER error.code, scope, or subcalls.
        const buildErrorCandidate = (message: string, includeNote: boolean, budget?: unknown): ToolResultPartLike =>
            makePart(part, {
                type: 'error-json',
                value: buildTrustedErrorValue(trusted, originalCode, {
                    message,
                    payloadOmitted: true,
                    ...(includeNote ? { note: uncertaintyGuidance } : {}),
                    ...(budget !== undefined ? { windowBudget: budget } : {}),
                }),
            });

        const absoluteMinimal = makePart(part, {
            type: 'error-json',
            value: buildTrustedErrorValue(trusted, originalCode, {
                message: uncertain ? 'Outcome unconfirmed; do not retry blindly.' : '',
                ...(consoleFacts ? { payloadOmitted: true } : {}),
            }),
        });
        if (!fits(absoluteMinimal)) {
            const required = measureSingleToolResultBytes(absoluteMinimal);
            throw budgetExceededForTool(
                part,
                limitBytes,
                required,
                consoleFacts
                    ? `Tool ${trusted.outcomeStatus} result for ${part.toolName} (${part.toolCallId}) cannot fit within the ${limitBytes} B model input budget without truncating or dropping required execution facts (error.code / scope / subcalls).`
                    : `Tool ${trusted.outcomeStatus} result for ${part.toolName} (${part.toolCallId}) cannot fit within the ${limitBytes} B model input budget without truncating its original error.code.`,
            );
        }

        // Clip error message conservatively so full candidate fits comfortably within limitBytes.
        const boundedMsg = clipWithEllipsis(rawMessage, Number.isFinite(limitBytes) ? Math.min(1024, Math.floor(limitBytes / 4)) : 1024);
        const shortMsg = clipWithEllipsis(rawMessage, 256);
        const candidates: ToolResultPartLike[] = [];
        if (windowBudget !== undefined) candidates.push(buildErrorCandidate(boundedMsg, true, windowBudget));
        if (hasShrinkableWindowBudget) candidates.push(buildErrorCandidate(boundedMsg, true, compactBudget));
        candidates.push(buildErrorCandidate(boundedMsg, true));
        if (shortMsg !== boundedMsg) candidates.push(buildErrorCandidate(shortMsg, true));
        if (shortMsg !== '') candidates.push(buildErrorCandidate('', true));
        candidates.push(absoluteMinimal);
        for (const candidate of candidates) {
            if (fits(candidate)) return candidate;
        }
        return absoluteMinimal;
    }

    // Unattributed results can still carry an error code in their payload.
    if (structuredError.code !== undefined) {
        const minimalError = makePart(part, {
            type: 'error-json',
            value: { code: structuredError.code, message: '' },
        });
        if (!fits(minimalError)) {
            const required = measureSingleToolResultBytes(minimalError);
            throw budgetExceededForTool(
                part,
                limitBytes,
                required,
                `Tool error result for ${part.toolName} (${part.toolCallId}) cannot fit within the ${limitBytes} B model input budget without truncating its existing error.code.`,
            );
        }
        const annotatedError = makePart(part, {
            type: 'error-json',
            value: { code: structuredError.code, message: neutralNote },
        });
        return fits(annotatedError) ? annotatedError : minimalError;
    }

    const neutralCandidate = makePart(part, { type: 'text', value: neutralNote });
    if (!fits(neutralCandidate)) {
        throw budgetExceededForTool(
            part,
            limitBytes,
            measureSingleToolResultBytes(neutralCandidate),
            `Minimal omitted tool result for ${part.toolName} (${part.toolCallId}) exceeds the ${limitBytes} B model input budget.`,
        );
    }
    return neutralCandidate;
}

/**
 * Faithfully compacts a persisted tool-result part during Host history compaction (Topic & IM).
 * Preserves trusted `outcomeStatus`, full `error.code`, and Console `scope`/`subcalls`
 * (never throws on large codes during storage compaction), drops stale `window_budget`,
 * keeps the Host placeholder, and is strictly idempotent (`changed: false` on repeat calls).
 */
export function compactToolResultPartForHistory(
    part: ToolResultPartLike,
    neutralPlaceholder = NEUTRAL_TOOL_RESULT_OMITTED,
): { changed: boolean; part: ToolResultPartLike } {
    const trusted = readTrustedToolOutcome(part);
    if (!trusted) {
        const structuredError = extractStructuredErrorFields(part.output);
        if (structuredError.code !== undefined) {
            const nextOutput = {
                type: 'error-json' as const,
                value: { code: structuredError.code, message: neutralPlaceholder },
            };
            if (isDeepStrictEqual(part.output, nextOutput)) return { changed: false, part };
            return { changed: true, part: makePart(part, nextOutput) };
        }
        const nextOutput = { type: 'text' as const, value: neutralPlaceholder };
        if (isDeepStrictEqual(part.output, nextOutput)) return { changed: false, part };
        return { changed: true, part: makePart(part, nextOutput) };
    }

    // Trusted outcome: share essential-fact builders with model trimming while dropping stale window_budget.
    if (trusted.outcomeStatus === 'succeeded') {
        const nextOutput = {
            type: 'json' as const,
            value: buildTrustedSucceededValue(trusted, { note: neutralPlaceholder }),
        };
        if (isDeepStrictEqual(part.output, nextOutput)) return { changed: false, part };
        return { changed: true, part: makePart(part, nextOutput) };
    }

    const uncertain = trusted.outcomeStatus === 'accepted' || trusted.outcomeStatus === 'unknown';
    const originalCode = trusted.errorCode ?? extractStructuredErrorFields(part.output).code;
    const nextOutput = {
        type: 'error-json' as const,
        value: buildTrustedErrorValue(trusted, originalCode, {
            message: uncertain
                ? 'The Tool call may have had effects. Inspect current application state or business records; do not retry blindly.'
                : neutralPlaceholder,
            payloadOmitted: true,
            ...(uncertain ? { note: neutralPlaceholder } : {}),
        }),
    };
    if (isDeepStrictEqual(part.output, nextOutput)) return { changed: false, part };
    return { changed: true, part: makePart(part, nextOutput) };
}

function isAnthropicSearchErrorValue(value: unknown): value is AnthropicSearchError {
    return isPlainObject(value) && value.type === 'tool_search_tool_result_error' && typeof value.error_code === 'string';
}

function trimAssistantToolResultPart(
    part: ToolResultPartLike,
    singleResultLimitBytes: number,
    omitAllPayloads: boolean,
): ToolResultPartLike {
    const providerOptions = isPlainObject(part.providerOptions) ? part.providerOptions : undefined;
    const aotui = providerOptions && isPlainObject(providerOptions[AOTUI_PROVIDER_OPTION_KEY])
        ? providerOptions[AOTUI_PROVIDER_OPTION_KEY] as Record<string, unknown>
        : undefined;
    const searchError = aotui && isAnthropicSearchErrorValue(aotui.anthropicSearchError)
        ? aotui.anthropicSearchError
        : undefined;
    if (searchError) {
        const boundedError = boundAnthropicSearchError(part.toolCallId, searchError, singleResultLimitBytes, {
            omitDetails: omitAllPayloads,
        });
        const nextOutput = (omitAllPayloads || measureSingleToolResultBytes(part) > singleResultLimitBytes)
            ? { type: 'json' as const, value: [] }
            : part.output;
        if (boundedError === searchError && nextOutput === part.output) return part;
        return {
            ...part,
            output: nextOutput,
            providerOptions: {
                ...providerOptions,
                [AOTUI_PROVIDER_OPTION_KEY]: {
                    ...aotui,
                    anthropicSearchError: boundedError,
                },
            },
        };
    }

    const isAnthropicSearchResult = Array.isArray(aotui?.anthropicSearchTools);
    if (isAnthropicSearchResult) {
        if (!omitAllPayloads && (!Number.isFinite(singleResultLimitBytes) || measureSingleToolResultBytes(part) <= singleResultLimitBytes)) {
            return part;
        }
        if (isPlainObject(part.output) && part.output.type === 'json' && Array.isArray(part.output.value)) {
            const emptyRefs = makePart(part, { type: 'json', value: [] });
            if (Number.isFinite(singleResultLimitBytes) && measureSingleToolResultBytes(emptyRefs) > singleResultLimitBytes) {
                throw budgetExceededForTool(
                    part,
                    singleResultLimitBytes,
                    measureSingleToolResultBytes(emptyRefs),
                    `Minimal provider tool_search_tool_result for ${part.toolName} (${part.toolCallId}) exceeds the ${singleResultLimitBytes} B model input budget.`,
                );
            }
            if (omitAllPayloads) return emptyRefs;
            const kept: unknown[] = [];
            for (const item of part.output.value) {
                const candidate = makePart(part, { type: 'json', value: [...kept, item] });
                if (measureSingleToolResultBytes(candidate) > singleResultLimitBytes) break;
                kept.push(item);
            }
            return makePart(part, { type: 'json', value: kept });
        }
    }

    return trimToolResultPart(part, singleResultLimitBytes, {
        forceOmitPayload: omitAllPayloads,
    });
}

const INSPECT_REF_TOOL_NAME = 'system-inspect_ref';

function isInspectRefTooLargePart(
    part: ToolResultPartLike,
    trusted?: TrustedToolOutcome | null,
): boolean {
    if (part.toolName !== INSPECT_REF_TOOL_NAME) return false;
    const outcome = trusted === undefined ? readTrustedToolOutcome(part) : trusted;
    if (outcome && outcome.outcomeStatus !== 'rejected') return false;
    if (outcome?.errorCode === 'REF_INSPECT_TOO_LARGE') return true;
    return extractStructuredErrorFields(part.output).code === 'REF_INSPECT_TOO_LARGE';
}

/**
 * Enforces single-result budget across all tool-result parts (both `role: 'tool'` and
 * provider-executed `tool-result` parts inside `role: 'assistant'`) while preserving 1:1 pairing.
 */
export function applyToolResultBudget(
    messages: readonly ModelMessage[],
    singleResultLimitBytes = MAX_MODEL_TOOL_RESULT_BYTES,
    options?: {
        readonly omitAllPayloads?: boolean;
    },
): ModelMessage[] {
    let anyChanged = false;
    const omitAllPayloads = options?.omitAllPayloads === true;
    const mapped = messages.map(message => {
        if ((message.role !== 'tool' && message.role !== 'assistant') || !Array.isArray(message.content)) return message;
        let msgChanged = false;
        const nextContent = (message.content as readonly unknown[]).map(part => {
            if (!isPlainObject(part) || part.type !== 'tool-result' || typeof part.toolCallId !== 'string') {
                return part;
            }
            let trimmed: ToolResultPartLike;
            if (message.role === 'assistant') {
                trimmed = trimAssistantToolResultPart(part as ToolResultPartLike, singleResultLimitBytes, omitAllPayloads);
            } else {
                const candidate = part as ToolResultPartLike;
                const effectiveLimit = isInspectRefTooLargePart(candidate)
                    ? Math.min(singleResultLimitBytes, MAX_INSPECT_REF_GUARD_TOOL_RESULT_BYTES)
                    : singleResultLimitBytes;
                trimmed = trimToolResultPart(candidate, effectiveLimit, { forceOmitPayload: omitAllPayloads });
            }
            if (trimmed !== part) msgChanged = true;
            return trimmed;
        });
        if (!msgChanged) return message;
        anyChanged = true;
        return { ...message, content: nextContent } as ModelMessage;
    });
    return anyChanged ? mapped : [...messages];
}
