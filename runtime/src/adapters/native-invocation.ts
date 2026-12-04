import { copyJson, isSnapshotDataError, type AppID, type Invocation, type Issue, type JsonObject } from '@aotui/core';
import { INVOCATION_INPUT_LIMITS } from '@aotui/core/host';

export interface BusinessToolRoute {
    readonly appId: AppID;
    readonly instanceId: string;
    readonly toolId: string;
    readonly multiplicity: 'single' | 'multiple';
}

export interface BusinessReceivers extends BusinessToolRoute {
    readonly views: ReadonlySet<string>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value));

export function routeBusinessInvocation(route: BusinessReceivers | undefined, input: unknown, invocationId: string,
    encoding: { kind: 'native' } | { kind: 'ptc'; refSlots?: readonly string[] }):
    { status: 'ready'; invocation: Extract<Invocation, { kind: 'tool' }> } | { status: 'rejected'; issue: Issue } {
    const reject = (code: string, message: string, path?: string) =>
        ({ status: 'rejected' as const, issue: { code, message, ...(path === undefined ? {} : { path }) } });
    if (!route) return reject('TOOL_UNAVAILABLE', 'This Tool was not published through this entrance in the original request.');
    try {
        if (!isPlainObject(input))
            return reject('INVOCATION_INVALID', 'Tool input must be a plain object.');
        const fields = Object.getOwnPropertyDescriptors(input);
        const keys = Reflect.ownKeys(fields);
        if (keys.some(key => typeof key !== 'string'))
            return reject('INVOCATION_INVALID', 'Symbol properties are forbidden.');
        const multiple = route.multiplicity === 'multiple';
        const receiver = Object.hasOwn(fields, 'view_id') ? fields.view_id : undefined;
        let viewId: string;
        if (multiple) {
            const rawViewId = receiver?.enumerable && Object.hasOwn(receiver, 'value') ? receiver.value : undefined;
            if (typeof rawViewId !== 'string' || !rawViewId)
                return reject('TOOL_INVALID_ARGS', 'Choose the receiving page with its string view_id.', '$.view_id');
            if (!route.views.has(rawViewId))
                return reject('TOOL_UNAVAILABLE', 'This receiving View did not publish the Tool through this entrance.', '$.view_id');
            viewId = rawViewId;
        } else {
            if (receiver !== undefined)
                return reject('TOOL_INVALID_ARGS', 'This single-instance tool takes no view_id.', '$.view_id');
            const unique = route.views.size === 1 ? route.views.values().next().value : undefined;
            if (typeof unique !== 'string')
                return reject('TOOL_UNAVAILABLE', 'This receiving View did not publish the Tool through this entrance.', '$.view_id');
            viewId = unique;
        }

        const expectedKeys = multiple ? ['view_id', 'args'] : ['args'];
        if (encoding.kind === 'native') expectedKeys.push('refSlots');
        const extra = (keys as string[]).find(key => !expectedKeys.includes(key));
        if (extra !== undefined)
            return reject('TOOL_INVALID_ARGS', 'Supply business parameters inside the args object.', '$.' + extra);
        const business = Object.hasOwn(fields, 'args') ? fields.args : undefined;
        if (!business?.enumerable || !Object.hasOwn(business, 'value') || !isPlainObject(business.value))
            return reject('TOOL_INVALID_ARGS', 'Supply business parameters as a plain JSON object in args.', '$.args');

        const slotField = Object.hasOwn(fields, 'refSlots') ? fields.refSlots : undefined;
        let slots = encoding.kind === 'ptc' ? encoding.refSlots : undefined;
        if (slotField) {
            if (!slotField.enumerable || !Object.hasOwn(slotField, 'value') || !Array.isArray(slotField.value))
                return reject('TOOL_INVALID_ARGS', 'Supply relative paths as an array of strings.', '$.refSlots');
            slots = slotField.value as readonly string[];
        }
        const captured = copyJson({ args: business.value, ...(slots === undefined ? {} : { refSlots: slots }) },
            INVOCATION_INPUT_LIMITS) as { args: JsonObject; refSlots?: readonly string[] };
        for (const [index, slot] of (captured.refSlots ?? []).entries()) {
            if (typeof slot !== 'string')
                return reject('TOOL_INVALID_ARGS', 'Supply a string path relative to args.', '$.refSlots[' + index + ']');
        }
        const { appId, toolId } = route;
        return { status: 'ready', invocation: { kind: 'tool', appId, toolId, viewId, invocationId, args: captured.args,
            ...(captured.refSlots?.length ? { refSlots: captured.refSlots } : {}) } };
    } catch (error) {
        return isSnapshotDataError(error) ? reject('INVOCATION_INVALID', error.message, error.path)
            : reject('INVOCATION_INVALID', 'Expected bounded JSON Tool input.');
    }
}
