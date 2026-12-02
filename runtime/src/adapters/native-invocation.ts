import { copyJson, SnapshotDataError, type AppID, type Invocation, type Issue, type JsonObject, type JsonValue, type RefSlot } from '@aotui/core';
import { INVOCATION_INPUT_LIMITS } from '@aotui/core/host';

export const REF_ADDRESS_PREFIX = '$ref.';
const nativeRefPattern = /^\$+ref\./;

export function encodeRefLiteral(value: string): string {
    return nativeRefPattern.test(value) ? '$' + value : value;
}

export interface BusinessToolRoute {
    readonly appId: AppID;
    readonly instanceId: string;
    readonly toolId: string;
    readonly multiplicity: 'single' | 'multiple';
}

export interface BusinessReceivers extends BusinessToolRoute {
    readonly views: ReadonlySet<string>;
}

export function routeBusinessInvocation(route: BusinessReceivers | undefined, input: unknown, invocationId: string,
    encoding: { kind: 'native' } | { kind: 'ptc'; refSlots?: readonly RefSlot[] }):
    { status: 'ready'; invocation: Extract<Invocation, { kind: 'tool' }> } | { status: 'rejected'; issue: Issue } {
    const reject = (code: string, message: string, path?: string) =>
        ({ status: 'rejected' as const, issue: { code, message, ...(path === undefined ? {} : { path }) } });
    if (!route) return reject('TOOL_UNAVAILABLE', 'This Tool was not published through this entrance in the original request.');
    try {
        if (input === null || typeof input !== 'object' || Array.isArray(input) ||
            ![null, Object.prototype].includes(Object.getPrototypeOf(input)))
            return reject('INVOCATION_INVALID', 'Tool input must be a plain object.');
        const fields = Object.getOwnPropertyDescriptors(input);
        const receiver = Object.hasOwn(fields, 'view_id') ? fields.view_id : undefined;
        const viewId = receiver?.enumerable && Object.hasOwn(receiver, 'value') ? receiver.value : undefined;
        if (route.multiplicity === 'multiple' && (typeof viewId !== 'string' || !viewId) ||
            route.multiplicity === 'single' && receiver !== undefined)
            return reject('TOOL_INVALID_ARGS', route.multiplicity === 'multiple'
                ? 'Choose the receiving page with its string view_id.' : 'This single-instance tool takes no view_id.', '$.view_id');
        if (typeof viewId === 'string' && !route.views.has(viewId))
            return reject('TOOL_UNAVAILABLE', 'This receiving View did not publish the Tool through this entrance.', '$.view_id');

        delete fields.view_id;
        const { appId, toolId } = route;
        const captured = copyJson(Object.defineProperties(Object.create(null), fields), INVOCATION_INPUT_LIMITS) as JsonObject;
        const decoded = encoding.kind === 'native' ? decodeNativeArgs(captured) : { args: captured, refSlots: encoding.refSlots };
        return { status: 'ready', invocation: { kind: 'tool', appId, toolId, invocationId,
            ...(typeof viewId === 'string' ? { viewId } : {}), args: decoded.args,
            ...(decoded.refSlots === undefined ? {} : { refSlots: decoded.refSlots }) } };
    } catch (error) {
        return error instanceof SnapshotDataError ? reject('INVOCATION_INVALID', error.message, error.path)
            : reject('INVOCATION_INVALID', 'Expected bounded JSON Tool input.');
    }
}

function decodeNativeArgs(captured: JsonObject) {
    const refSlots: RefSlot[] = [];
    const args = Object.fromEntries(Object.entries(captured).map(([param, field]) => {
        const decode = (value: JsonValue, index?: number): JsonValue => {
            if (typeof value !== 'string' || !nativeRefPattern.test(value)) return value;
            if (!value.startsWith(REF_ADDRESS_PREFIX)) return value.slice(1);
            refSlots.push(index === undefined ? { param } : { param, index });
            return value.slice(REF_ADDRESS_PREFIX.length);
        };
        return [param, Array.isArray(field) ? Object.freeze(field.map(decode)) : decode(field)];
    }));
    return { args: Object.freeze(args), refSlots: refSlots.length ? Object.freeze(refSlots) : undefined };
}
