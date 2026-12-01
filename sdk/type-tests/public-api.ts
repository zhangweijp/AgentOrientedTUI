import Type from 'typebox';
import {
    createApp, createView, defineViewType,
    type AppAuthorContext, type AppID, type AppLaunchConfig, type AppLifecycleCallbacks,
    type CreateAppConfig, type DesktopID, type FrameRef, type Issue, type JsonSchemaObject, type PublishResult,
    type StandardJSONSchemaV1, type ToolError, type ToolResult, type TUIAppFactory, type ViewHandle,
} from '@aotui/sdk';
import type { Issue as CoreIssue, JsonObject, ToolError as CoreToolError, ToolResult as CoreToolResult } from '@aotui/core';
import type { AppLifecycleCallbacks as CoreLifecycle, TUIAppFactory as CoreFactory } from '@aotui/core/producer';
// @ts-expect-error Core's structural cancellation and raw producer contracts aren't SDK author exports.
import type { RuntimeContext } from '@aotui/sdk';
// @ts-expect-error Placement is derived from staticText.
import type { ViewRegion } from '@aotui/sdk';
// @ts-expect-error The author has one commit operation.
import type { PublishMode } from '@aotui/sdk';
// @ts-expect-error Domain quotas are not an author contract.
import type { ProjectionLimits } from '@aotui/sdk';
// @ts-expect-error ViewType needs no public subtype or metadata helper.
import type { ContextualViewType } from '@aotui/sdk';
// @ts-expect-error ViewType needs no public subtype or metadata helper.
import type { PlainViewType } from '@aotui/sdk';
// @ts-expect-error ViewType needs no public subtype or metadata helper.
import type { ContextToolMetadata } from '@aotui/sdk';
// @ts-expect-error ViewHandle already expresses the identity.
import type { ViewHandleIdentity } from '@aotui/sdk';
// @ts-expect-error Register through the frame callback's ref function.
import { ref } from '@aotui/sdk';
// @ts-expect-error The scoped function also registers array values.
import { arrayRef } from '@aotui/sdk';
// @ts-expect-error Formatting belongs to the link returned by scoped registration.
import { formatRef } from '@aotui/sdk';
// @ts-expect-error Raw publication objects have left the author entry.
import type { PublishedRef } from '@aotui/sdk';
// @ts-expect-error FrameRef is the standalone Ref author type.
import type { RefOptions } from '@aotui/sdk';
// @ts-expect-error Array declarations use the same scoped function and options.
import type { ArrayRefOptions } from '@aotui/sdk';
// @ts-expect-error Frame construction owns the internal declaration read.
import { readFrameRef } from '@aotui/sdk';
// @ts-expect-error The author only needs FrameRef to type an auxiliary function.
import type { FrameCallback } from '@aotui/sdk';

type Equal<L, R> = (<T>() => T extends L ? 1 : 2) extends (<T>() => T extends R ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type PublicChecks = [
    Assert<Equal<ToolError, CoreToolError>>,
    Assert<Equal<ToolResult, CoreToolResult>>,
    Assert<Equal<Issue, CoreIssue>>,
    Assert<Equal<AppLaunchConfig, JsonObject>>,
    Assert<Equal<AppAuthorContext['launchConfig'], AppLaunchConfig | undefined>>,
    Assert<Equal<AppLifecycleCallbacks, CoreLifecycle>>,
    Assert<Equal<AppAuthorContext['signal'], AbortSignal>>,
    Assert<Equal<Parameters<AppAuthorContext['readViewId']>, [handle: ViewHandle]>>,
    Assert<Equal<Parameters<Extract<PublishResult, { ok: true }>['viewId']>, [handle: ViewHandle]>>,
];
void (null as unknown as PublicChecks);

const Note = defineViewType({ name: 'Note', multiplicity: 'single' });
const cleanup: AppLifecycleCallbacks = { async close() {} };
// @ts-expect-error Subscribe to app.signal for stop notification.
const legacyCleanup: AppLifecycleCallbacks = { stop() {} };
void legacyCleanup;
const config: CreateAppConfig = {
    app_name: 'public_api_types',
    initialize(context) {
        const appId: AppID = context.appId;
        const desktop: DesktopID = context.desktopId;
        const launch: AppLaunchConfig | undefined = context.launchConfig;
        const request = new Request('https://example.invalid/', { signal: context.signal });
        context.signal.throwIfAborted();
        const note = createView(Note);
        context.defineViewTypes([Note]);
        const result: PublishResult = context.publish(() => [note.frame({ body: 'Note' })]);
        if (result.ok) result.viewId(note);
        else void result.issue.code;
        const registered: void = context.registerLifecycle(cleanup);
        // @ts-expect-error No author-controlled lifecycle starter.
        context.registerCleanup(cleanup);
        context.readViewId(note);
        // @ts-expect-error Preparation takes complete frames.
        context.publish(() => [note]);
        // @ts-expect-error The author handle is required for a routing ID.
        context.readViewId('Note');
        // @ts-expect-error Projection limit settings are not an author input.
        context.projectionLimits;
        // @ts-expect-error Producer operations belong to the Runtime.
        context.publishFrame;
        // @ts-expect-error Lifecycle orchestration belongs to the Runtime.
        context.appLifecycle;
        void [appId, desktop, launch, request, registered];
    },
};
export const factory: TUIAppFactory = createApp(config);
const managed: CoreFactory = factory;
const lifecycleProtocol: 'app-lifecycle-v4' = factory.appLifecycleSupport;
const authoringProtocol: 'view-type-tools-v11' = factory.toolAuthoringProtocol;
void [managed, lifecycleProtocol, authoringProtocol];

const RecordSchema = Type.Object({ id: Type.String(), labels: Type.Array(Type.String()) });
const recordOptions = { scope: 'protected', refType: 'Record', schema: RecordSchema } as const;
const recordsOptions = { scope: 'protected', itemType: 'Record', schema: Type.Array(RecordSchema) } as const;
const record = { id: 'file (draft).txt', labels: ['Ready'] } as const;
const records = [record] as const;
const tuple = [2, 'fixed'] as const;
const plainTuple = { type: 'array', prefixItems: [{ type: 'integer' }, { const: 'fixed' }], items: false } as const;
declare const standardTuple: StandardJSONSchemaV1<readonly [number, 'fixed']>;
declare const standardRecord: StandardJSONSchemaV1<{ id: string; note?: string | null }>;

export function checkFrameUnion(
    mixed: { body: string } | { body: string; refs: string[] },
    valid: { body: string } | ((scope: { readonly ref: FrameRef }) => { body: string }),
): void {
    const note = createView(Note);
    note.frame(valid);
    // @ts-expect-error Every possible direct frame must use the supported fields.
    note.frame(mixed);
    // @ts-expect-error Every possible callback result must use the supported fields.
    note.frame(() => mixed);
}

export function checkRefSourceTypes(ref: FrameRef, unknownValue: unknown, mixed: string | readonly number[]): string {
    const single = ref('current', record, recordOptions);
    const list = ref('records', records, recordsOptions);
    const plain = ref('plain', tuple, { scope: 'private', schema: plainTuple });
    const standard = ref('standard', tuple, { scope: 'public', schema: standardTuple });
    const typeBoxTuple = ref('tuple', tuple, { scope: 'private', schema: Type.Tuple([Type.Number(), Type.Literal('fixed')]) });
    const optional = ref('optional', { id: 'a', note: null }, { scope: 'public', schema: standardRecord });
    const broadSchema: JsonSchemaObject = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'number' } }] };
    const ambiguous = ref('ambiguous', mixed, { scope: 'public', schema: broadSchema });
    const knownArray = ref('known', [1, 2], { scope: 'public', schema: broadSchema });
    ref('no_note', { id: 'a' }, { scope: 'public', schema: standardRecord });
    // @ts-expect-error Indexing requires a statically known array value.
    single.link('First', 0);
    // @ts-expect-error A union with a scalar cannot be indexed.
    ambiguous.link('First', 0);
    // @ts-expect-error Indexes are numeric.
    list.link('First', '0');
    // @ts-expect-error Every published Ref requires a schema.
    ref('untyped', unknownValue, { scope: 'protected' });
    // @ts-expect-error Every published ArrayRef requires a schema.
    ref('untyped_list', [unknownValue], { scope: 'protected', itemType: 'Data' });
    // @ts-expect-error Schema is mandatory and must have a supported declaration shape.
    ref('schema_not_object', 'a', { scope: 'protected', schema: 'string' });
    // @ts-expect-error The value must match the concrete source schema.
    ref('wrong', { id: 3, labels: [] }, recordOptions);
    // @ts-expect-error The whole-array schema infers the type of its items.
    ref('wrong', [{ id: 'x', labels: [false] }], recordsOptions);
    // @ts-expect-error The Schema for an ArrayRef describes the whole array.
    ref('wrong', records, { scope: 'protected', schema: RecordSchema });
    // @ts-expect-error Plain tuple positions retain their individual constraints.
    ref('wrong', ['2', 'fixed'], { scope: 'private', schema: plainTuple });
    // @ts-expect-error Standard input retains its tuple positions.
    ref('wrong', [2, 'other'], { scope: 'public', schema: standardTuple });
    // @ts-expect-error Standard input preserves required fields.
    ref('wrong', { note: 'a' }, { scope: 'public', schema: standardRecord });
    return [
        single.link('Current'), list.link('All'), list.link('First', 0), plain.link('Second', 1),
        standard.link('First', 0), typeBoxTuple.link('Second', 1), optional.link('Optional'),
        ambiguous.link('May be a list'), knownArray.link('First', 0),
    ].join('\n');
}

export function frameWithRef(unknownValue: unknown, mixed: string | readonly number[]) {
    return createView(Note).frame(({ ref }) => ({ body: checkRefSourceTypes(ref, unknownValue, mixed) }));
}
