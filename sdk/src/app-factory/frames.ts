import { SnapshotDataError, type JsonValue } from '@aotui/core';
import { createFrameCopier, type AppFrameRef } from '@aotui/core/producer';
import type { ViewType } from '../tools/view-type-tool.js';
import { dataFields, invalid } from './data-fields.js';
import { collectFrameRefs, type FrameCallback } from './refs.js';

type FrameBody = { readonly body: string; readonly name?: string };
type ContextFields<C> = [C] extends [undefined] ? { readonly context?: never } : { readonly context: C };
export type SingleFrame<C> = FrameBody & { readonly key?: string | undefined } & ContextFields<C>;
export type MultipleFrame<C> = FrameBody & { readonly key: string } & ContextFields<C>;

/** Local data for one page in a complete publication. */
export type ViewFrame = Readonly<{ viewType: ViewType }> & (
    | Readonly<{ key?: never; body?: never; name?: never; context?: never; refs?: never }>
    | (FrameBody & Readonly<{ key?: string; context?: object; refs: readonly AppFrameRef[] }>)
);

type UnionKeys<Value> = Value extends unknown ? keyof Value : never;
type FrameOutputKeys<Input> = Input extends FrameCallback<infer Output> ? UnionKeys<Output> : keyof Input;
export type BuildFrame<Options> = <const Input extends Options | FrameCallback<Options>>(
    input: Input & Record<Exclude<FrameOutputKeys<Input>, keyof Options>, never>,
) => ViewFrame;

const asyncFunction = Object.getPrototypeOf(async function () {});
const noRefs: readonly AppFrameRef[] = Object.freeze([]);
export type FrameCopier = (value: unknown, path: string) => JsonValue;
let scopedCopy: FrameCopier | undefined;

// The original frame function carries its SDK copy's scope across installations.
export const frameCaptureKey = Symbol.for('aotui.sdk.frame-capture');

export function enterFrameCapture(copy: FrameCopier): () => void {
    const previous = scopedCopy;
    scopedCopy = copy;
    return () => { scopedCopy = previous; };
}

export function capturePublication<Result>(scopes: ReadonlySet<typeof enterFrameCapture>, build: () => Result, copy: FrameCopier): Result {
    let current: FrameCopier | undefined = copy;
    const capture: FrameCopier = (value, path) => {
        if (current === undefined) invalid(path, 'Current Frame capture has ended');
        return current(value, path);
    };
    const leaveScopes: (() => void)[] = [];
    let built = false;
    try {
        for (const enter of scopes) leaveScopes.push(enter(capture));
        const result = build();
        built = true;
        return result;
    } finally {
        current = undefined;
        let failure: { cause: unknown } | undefined;
        for (const leave of leaveScopes.reverse()) {
            try { leave(); }
            catch (cause) { failure ??= { cause }; }
        }
        if (built && failure) throw failure.cause;
    }
}

function withFrameCapture<Result>(build: (copy: FrameCopier) => Result): Result {
    if (scopedCopy) return build(scopedCopy);
    const copy = createFrameCopier();
    const leave = enterFrameCapture(copy);
    try { return build(copy); }
    finally { leave(); }
}

export function isAsyncFunction(value: Function): boolean {
    const prototype = Object.getPrototypeOf(value);
    return prototype === asyncFunction ||
        (prototype && Object.getOwnPropertyDescriptor(prototype, Symbol.toStringTag)?.value === 'AsyncFunction');
}

export function ignoreNativePromiseRejection(input: unknown): boolean {
    if (!input || typeof input !== 'object') return false;
    const ignore = () => {};
    try {
        // The Promise brand check does not read a thenable's .then.
        void Promise.prototype.then.call(input, ignore, ignore);
        return true;
    } catch {
        return false;
    }
}

export function checkKey(key: unknown, multiple: boolean, path: string): string | undefined {
    if (key === undefined && !multiple) return;
    if (typeof key !== 'string' || key.length === 0) invalid(path, 'Expected a non-empty View key');
    return key;
}

export function buildViewFrame(viewType: ViewType, args: readonly unknown[]): ViewFrame {
    if ('staticText' in viewType) {
        if (args.length !== 0) invalid('$.frame', 'Call frame() without arguments for a static View');
        return Object.freeze({ viewType });
    }
    return withFrameCapture(copy => {
        if (args.length !== 1) invalid('$.frame', 'Pass one value or synchronous callback to frame');
        let [input] = args;
        let refs = noRefs;
        if (typeof input === 'function') {
            if (isAsyncFunction(input)) invalid('$.frame', 'Frame callback must be synchronous');
            const captured = collectFrameRefs(input as FrameCallback<unknown>, copy);
            if (ignoreNativePromiseRejection(captured.output))
                invalid('$.frame', 'Frame callback must be synchronous');
            input = captured.output;
            refs = captured.refs;
        }
        const data = dataFields(input, ['key', 'body', 'name', 'context'], '$.frame');
        const key = checkKey(data.key, viewType.multiplicity === 'multiple', '$.frame.key');
        if (Object.hasOwn(data, 'context') !== viewType.contextual) {
            const label = viewType.multiplicity === 'single' ? viewType.id : viewType.idPrefix;
            throw new SnapshotDataError('TOOL_BINDING_INVALID', 'View ' + label + '.context',
                viewType.contextual ? 'Supply the instance context object for this ViewType' : 'This ViewType does not accept context');
        }
        const context = viewType.contextual ? copy(data.context, '$.frame.context') : undefined;
        if (viewType.contextual && (!context || typeof context !== 'object' || Array.isArray(context)))
            invalid('$.frame.context', 'Expected a JSON object');
        return Object.freeze({
            viewType, refs, body: data.body as string,
            ...(key === undefined ? {} : { key }),
            ...(data.name === undefined ? {} : { name: data.name as string }),
            ...(context === undefined ? {} : { context: context as object }),
        });
    });
}
