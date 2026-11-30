import Type from 'typebox';
import {
    arrayRef, createApp, createView, defineViewType, formatRef, ref,
    type AppAuthorContext, type AppID, type AppLaunchConfig, type AppLifecycleCallbacks, type ArrayRefOptions,
    type CreateAppConfig, type DesktopID, type Issue, type PublishResult,
    type RefOptions, type ToolError, type ToolResult, type TUIAppFactory, type ViewHandle,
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
const authoringProtocol: 'view-type-tools-v10' = factory.toolAuthoringProtocol;
void [managed, lifecycleProtocol, authoringProtocol];

const RecordSchema = Type.Object({ id: Type.String(), labels: Type.Array(Type.String()) });
const recordOptions = { scope: 'protected', refType: 'Record', schema: RecordSchema } satisfies RefOptions;
const recordsOptions = { scope: 'protected', itemType: 'Record', schema: Type.Array(RecordSchema) } satisfies ArrayRefOptions;
const record = { id: 'file (draft).txt', labels: ['Ready'] } as const;
const records = [record] as const;

export function checkRefSourceTypes(unknownValue: unknown): void {
    const single = ref('current', record, recordOptions);
    const list = arrayRef('records', records, recordsOptions);
    const arrayValuedRef = ref('records', records, recordsOptions);
    formatRef('Current', single);
    formatRef('All', list);
    formatRef('First', list, 0);
    formatRef('First', arrayValuedRef, 0);
    // @ts-expect-error Every published Ref requires a schema.
    ref('untyped', unknownValue, { scope: 'protected' });
    // @ts-expect-error Every published ArrayRef requires a schema.
    arrayRef('untyped_list', [unknownValue], { scope: 'protected', itemType: 'Data' });
    // @ts-expect-error The value must match the concrete source schema.
    ref('wrong', { id: 3, labels: [] }, recordOptions);
    // @ts-expect-error The whole-array schema infers the type of its items.
    arrayRef('wrong', [{ id: 'x', labels: [false] }], recordsOptions);
    // @ts-expect-error The Schema for an ArrayRef describes the whole array.
    arrayRef('wrong', records, { scope: 'protected', schema: RecordSchema });
    // @ts-expect-error The formatter uses a Ref descriptor.
    formatRef('Wrong', 'current');
}
