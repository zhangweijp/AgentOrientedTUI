import { jsonSchema, type Tool, type ToolResult } from '@aotui/agent-driver-v2';
import type { Receipt, Turn } from '@aotui/runtime';
import type { PresentedRef } from '@aotui/runtime/adapters';
import type { PendingAppReceipt } from '../semantic-aotui-driven-source.js';
import { consoleDeclarations, RUN_CODE, type ConsoleToolDeclaration } from './declarations.js';
import type { ScopedConsoleExecutor } from './node-process.js';
import { copyWireJson } from '@aotui/core';
import { parseRefAddress } from '@aotui/core/host';
import { record } from './program-wire.js';
import { consoleInputCapacity, prepareConsoleInputs, type ConsoleInputs } from './inputs.js';

export { RUN_CODE };
export interface ConsoleRoutedCall { result: ToolResult; receipt?: Receipt; pending?: PendingAppReceipt; admitted?: boolean }
type Dispatch = (name: string, args: Record<string, unknown>, slot: number, signal: AbortSignal, refSlots?: readonly string[]) => Promise<ConsoleRoutedCall>;
type ConsoleTurn = Pick<Turn, 'readRefs' | 'isCurrent'>;

const reject = (id: string, code: string, message: string): ToolResult =>
    ({ toolName: RUN_CODE, toolCallId: id, outcomeStatus: 'rejected', error: { code, message } });
const maxImports = 256;
const consoleInputLimits = { maxDepth: 24, maxNodes: 10_000, maxCanonicalBytes: 128 * 1024 };
export function consoleInputSchema() {
    return {
        type: 'object' as const, additionalProperties: false, required: ['code'],
        properties: {
            code: { type: 'string' as const, minLength: 1,
                description: 'JavaScript for the current scoped session. Top-level await is available.' },
            imports: { type: 'array' as const, items: { type: 'string' as const }, maxItems: maxImports,
                description: 'Bare addresses of selected Refs to load into refs for this run. Defaults to an empty list.' },
            reset: { type: 'boolean' as const, description: 'Use false to keep the current scope or true to start an empty scope.' },
        },
    };
}

export function createConsoleTool(tools: readonly ConsoleToolDeclaration[], refs: readonly PresentedRef[], executor: ScopedConsoleExecutor,
    identifyInvocation: (callId: string, slot: number) => string): {
    names: ReadonlySet<string>;
    issues: readonly Readonly<{ tool: string; path: string }>[];
    tool: Tool;
    bindingsMessage: string;
    execute(args: unknown, id: string, turn: ConsoleTurn, signal: AbortSignal, dispatch: Dispatch,
        remember: (locator: PendingAppReceipt, result: ToolResult) => void): Promise<ToolResult>;
} {
    const sdk = consoleDeclarations(tools, refs);
    const bindings = new Set(sdk.names);
    const systemNames = tools.filter(tool => tool.system && bindings.has(tool.name)).map(tool => tool.name);
    const schema = consoleInputSchema();
    const description = [
        'Run JavaScript in this live Agent’s isolated scoped Console. Top-level await, variables and functions are supported. Each call runs only its new code. A declaration shadows an old name while existing closures retain their bindings.',
        'Read the Console bindings in this request for its refs and tools.',
        'Get tools again each run; saved tool handles expire. Set reset: true to start empty. A lost scope requires recreating local values.',
        'Use inspect(value) or console.log(value) for bounded output. Use only the declared App tools through tools[name](input). Business tools take { args } for single-view tools or { view_id, args } for multi-view tools.',
        'Use imports to load frozen JSON into refs for this run. Importing "contacts.list.people" makes it available as refs.contacts.list.people. To pass a selected value directly, put ref("contacts.list.people[0]") at its position inside args. Ref markers expire at the end of the run.',
        'Only the tools already published in this request are callable. Check child receipts before retrying.',
        'A tool failure rejects with ToolCallError. Catch it to read toolName, code and message and continue.',
    ].join('\n');
    const bindingsMessage = [
        '## Console bindings for this request', '',
        ...sdk.issues.map(issue => 'Program binding omitted for ' + JSON.stringify(issue.tool) + ' at ' + issue.path + '.'),
        '```ts', sdk.declaration, '```',
    ].join('\n');
    const calls = new Set<string>();

    async function run(code: string, imports: readonly string[], reset: boolean, callId: string, turn: ConsoleTurn,
        inputs: Extract<ConsoleInputs, { status: 'ready' }>, signal: AbortSignal, dispatch: Dispatch,
        remember: (locator: PendingAppReceipt, result: ToolResult) => void): Promise<ToolResult> {
        const subcalls: Array<{ invocationId: string; toolName: string; status: string; admitted?: boolean; code?: string }> = [];
        const pending: PendingAppReceipt[] = [];
        const result = await executor({
            code, ...(reset ? { reset: true } : {}), names: sdk.names, ...(systemNames.length ? { systemNames } : {}), inputs, signal,
            recheck() {
                const current = turn.readRefs(imports);
                if (current.status === 'rejected' && current.issue.code === 'REF_READ_CAPACITY')
                    return consoleInputCapacity;
                if (current.status === 'rejected') return current.issue;
            },
            async invoke(name, args, slot, cancellation, refSlots) {
                const id = identifyInvocation(callId, slot);
                if (!bindings.has(name)) return reject(id, 'TOOL_NOT_AVAILABLE', 'Choose a Tool declared for this program.');
                const called = await dispatch(name, args, slot, cancellation, refSlots);
                const { result, receipt } = called;
                if (called.pending) pending.push(called.pending);
                subcalls.push({ invocationId: id, toolName: name, status: receipt?.status ?? (called.pending ? 'pending' : result.outcomeStatus ?? 'unknown'),
                    ...(called.admitted === undefined ? {} : { admitted: called.admitted }),
                    ...(result.error ? { code: result.error.code } : {}) });
                return result;
            },
        });
        const recovery = result.scope === 'lost'
            ? ' All Console local variables and closures were lost. Recreate them in a fresh run and check original child receipts before repeating writes.' : '';
        const output: ToolResult = { toolName: RUN_CODE, toolCallId: callId, outcomeStatus: result.error ? 'failed' : 'succeeded',
            result: { output: result.output, ...(result.truncated ? { truncated: true } : {}),
                ...(result.scope ? { scope: result.scope } : {}), subcalls },
            ...(result.error ? { error: { code: result.error.code, message: result.error.message + recovery } } : {}) };
        for (const locator of pending) remember(locator, output);
        return output;
    }

    return {
        bindingsMessage, names: bindings, issues: sdk.issues, tool: { description, inputSchema: jsonSchema(schema) },
        async execute(args: unknown, id: string, turn: ConsoleTurn, signal: AbortSignal, dispatch: Dispatch,
            remember: (locator: PendingAppReceipt, result: ToolResult) => void): Promise<ToolResult> {
            let input: Record<string, unknown>;
            try {
                const captured = copyWireJson(args, consoleInputLimits);
                if (!record(captured)) throw new Error();
                input = captured;
            } catch { return reject(id, 'CONSOLE_INVALID_INPUT', 'Supply a bounded closed JSON object.'); }
            const { code, imports, reset } = input;
            if (typeof id !== 'string' || !id || Buffer.byteLength(id) > consoleInputLimits.maxCanonicalBytes ||
                typeof code !== 'string' || !code.trim() || Buffer.byteLength(code) > 24 * 1024 ||
                Object.keys(input).some(key => key !== 'code' && key !== 'imports' && key !== 'reset') ||
                (reset !== undefined && typeof reset !== 'boolean') ||
                (imports !== undefined && (!Array.isArray(imports) || imports.length > maxImports ||
                    imports.some(path => typeof path !== 'string' || !parseRefAddress(path))))) {
                return reject(id, 'CONSOLE_INVALID_INPUT',
                    'Supply a call ID, JavaScript up to 24 KiB, an optional bounded imports list, and an optional boolean reset.');
            }
            const selected = imports === undefined ? [] : [...imports as string[]];
            function admissionIssue() {
                if (!turn.isCurrent) return reject(id, 'TURN_NOT_ACTIVE', 'Use the currently adopted Desktop turn.');
                if (calls.has(id)) return reject(id, 'CONSOLE_ALREADY_EXECUTED',
                    'This Console call has already entered execution. Check its child receipts and App state.');
                if (signal.aborted) return reject(id, 'CONSOLE_CANCELLED', 'Console execution was cancelled.');
                if (calls.size >= 16) return reject(id, 'CONSOLE_CALL_CAPACITY', 'Prepare a new turn before running more programs.');
            }
            try {
                const blocked = admissionIssue();
                if (blocked) return blocked;
                const inputs = prepareConsoleInputs(turn, selected);
                if (inputs.status === 'rejected') return reject(id, inputs.issue.code, inputs.issue.message);
                const changed = admissionIssue();
                if (changed) return changed;
                calls.add(id);
                return await run(code, selected, reset === true, id, turn, inputs, signal, dispatch, remember);
            } catch { return reject(id, 'CONSOLE_UNAVAILABLE', 'The program environment could not be prepared.'); }
        },
    };
}
