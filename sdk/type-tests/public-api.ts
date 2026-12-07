import { tuple, plainTuple } from './plain-tuple.js';
import {
    createApp, defineViewType,
    type ArgsOf, type AppAuthorContext, type AppExecutionDiagnostic, type AppID, type AppLaunchConfig, type AppLifecycleCallbacks,
    type CreateAppConfig, type DesktopID, type FrameRef, type Issue, type JsonSchemaObject, type PublishResult,
    type StandardJSONSchemaV1, type ToolError, type ToolResult, type TUIAppFactory,
} from '@aotui/sdk';
// @ts-expect-error AOTUIError belongs to Core/Runtime hosts, not App authors.
import { AOTUIError as SdkAotuiError } from '@aotui/sdk';
void (null as unknown as typeof SdkAotuiError);
import type {
    Issue as CoreIssue, JsonObject, ToolError as CoreToolError, ToolResult as CoreToolResult, TUIAppFactory as CoreFactory,
} from '@aotui/core';

type Equal<L, R> = (<T>() => T extends L ? 1 : 2) extends (<T>() => T extends R ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type PublicChecks = [
    Assert<Equal<ToolError, CoreToolError>>,
    Assert<Equal<ToolResult, CoreToolResult>>,
    Assert<Equal<Issue, CoreIssue>>,
    Assert<Equal<AppLaunchConfig, JsonObject>>,
    Assert<Equal<AppAuthorContext['launchConfig'], AppLaunchConfig | undefined>>,
    Assert<Equal<AppAuthorContext['signal'], AbortSignal>>,
    Assert<Equal<keyof AppLifecycleCallbacks, 'close' | 'onDiagnostic'>>,
    Assert<Equal<keyof AppExecutionDiagnostic, 'phase' | 'code' | 'message' | 'viewType' | 'viewId' | 'tool' | 'path' | 'cause'>>,
    Assert<Equal<keyof AppAuthorContext, 'appId' | 'desktopId' | 'launchConfig' | 'signal' | 'registerLifecycle' |
        'defineViewTypes' | 'publish' | 'readViewId' | 'requestAttention'>>,
];
void (null as unknown as PublicChecks);

const Note = defineViewType({ name: 'Note', multiplicity: 'single' });
const cleanup: AppLifecycleCallbacks = {
    async close() {},
    onDiagnostic(diagnostic) {
        const phase: 'tool' | 'closeView' | 'close' = diagnostic.phase;
        void [phase, diagnostic.code, diagnostic.message, diagnostic.viewType, diagnostic.viewId, diagnostic.tool, diagnostic.path, diagnostic.cause];
    },
};
const config: CreateAppConfig = {
    app_name: 'public_api_types',
    initialize(context) {
        const appId: AppID = context.appId;
        const desktop: DesktopID = context.desktopId;
        const launch: AppLaunchConfig | undefined = context.launchConfig;
        const request = new Request('https://example.invalid/', { signal: context.signal });
        context.signal.throwIfAborted();
        context.defineViewTypes([Note]);
        const result: PublishResult = context.publish(() => [Note.frame({ body: 'Note' })]);
        if (result.ok) result.viewId(Note);
        else void result.issue.code;
        const registered: void = context.registerLifecycle(cleanup);
        context.readViewId(Note);
        // @ts-expect-error Preparation takes complete frames.
        context.publish(() => [Note]);
        // @ts-expect-error The registered ViewType is required for a routing ID.
        context.readViewId('Note');
        void [appId, desktop, launch, request, registered];
    },
};
export const factory: TUIAppFactory = createApp(config);
const managed: CoreFactory = factory;
const receive = factory.connect(packet => { const json: JsonObject = packet; void json; });
receive({ type: 'hello', protocol: 'aotui-app', major: 9 });
// @ts-expect-error The App module exports connect rather than a Runtime lifecycle injection.
factory.initialize;
void managed;

const RecordSchema = { type: 'object', properties: { id: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } } }, required: ['id', 'labels'] } as const;
const recordOptions = { schema: RecordSchema } as const;
const recordsOptions = { schema: { type: 'array', items: RecordSchema } as const } as const;
const record = { id: 'file (draft).txt', labels: ['Ready'] } as const;
const records = [record] as const;
declare const standardTuple: StandardJSONSchemaV1<readonly [number, 'fixed']>;
declare const standardRecord: StandardJSONSchemaV1<{ id: string; note?: string | null }>;

export function checkFrameUnion(
    mixed: { body: string } | { body: string; refs: string[] },
    valid: { body: string } | ((scope: { readonly ref: FrameRef }) => { body: string }),
): void {
    Note.frame(valid);
    // @ts-expect-error Every possible direct frame must use the supported fields.
    Note.frame(mixed);
    // @ts-expect-error Every possible callback result must use the supported fields.
    Note.frame(() => mixed);
}

export function checkRefSourceTypes(ref: FrameRef, unknownValue: unknown, mixed: string | readonly number[]): string {
    const single = ref('current', record, recordOptions);
    const list = ref('records', records, recordsOptions);
    const plain = ref('plain', tuple, { schema: plainTuple });
    const standard = ref('standard', tuple, { schema: standardTuple });
    const fixedTuple = ref('tuple', tuple, { schema: { type: 'array', prefixItems: [{ type: 'number' }, { type: 'string', const: 'fixed' }], items: false, minItems: 2 } as const });
    const optional = ref('optional', { id: 'a', note: null }, { schema: standardRecord });
    const broadSchema: JsonSchemaObject = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'number' } }] };
    const ambiguous = ref('ambiguous', mixed, { schema: broadSchema });
    const knownArray = ref('known', [1, 2], { schema: broadSchema });
    ref('no_note', { id: 'a' }, { schema: standardRecord });
    // @ts-expect-error Indexing requires a statically known array value.
    single.link('First', 0);
    // @ts-expect-error A union with a scalar cannot be indexed.
    ambiguous.link('First', 0);
    // @ts-expect-error Indexes are numeric.
    list.link('First', '0');
    // @ts-expect-error Every published Ref requires a schema.
    ref('untyped', unknownValue, { scope: 'protected' });
    // @ts-expect-error Every published ArrayRef requires a schema.
    ref('untyped_list', [unknownValue], { itemType: 'Data' });
    // @ts-expect-error Schema is mandatory and must have a supported declaration shape.
    ref('schema_not_object', 'a', { schema: 'string' });
    // @ts-expect-error The value must match the concrete source schema.
    ref('wrong', { id: 3, labels: [] }, recordOptions);
    // @ts-expect-error The whole-array schema infers the type of its items.
    ref('wrong', [{ id: 'x', labels: [false] }], recordsOptions);
    // @ts-expect-error The Schema for an ArrayRef describes the whole array.
    ref('wrong', records, { schema: RecordSchema });
    // @ts-expect-error Plain tuple positions retain their individual constraints.
    ref('wrong', ['2', 'fixed'], { schema: plainTuple });
    // @ts-expect-error Standard input retains its tuple positions.
    ref('wrong', [2, 'other'], { schema: standardTuple });
    // @ts-expect-error Standard input preserves required fields.
    ref('wrong', { note: 'a' }, { schema: standardRecord });
    return [
        single.link('Current'), list.link('All'), list.link('First', 0), plain.link('Second', 1),
        standard.link('First', 0), fixedTuple.link('Second', 1), optional.link('Optional'),
        ambiguous.link('May be a list'), knownArray.link('First', 0),
    ].join('\n');
}

export function frameWithRef(unknownValue: unknown, mixed: string | readonly number[]) {
    return Note.frame(({ ref }) => ({ body: checkRefSourceTypes(ref, unknownValue, mixed) }));
}

const NullableToolView = defineViewType({
    name: 'NullableToolView',
    multiplicity: 'single',
    tools: {
        update: {
            description: 'Update nullable fields',
            inputSchema: {
                type: 'object',
                title: 'UpdateInput',
                properties: {
                    label: { type: ['string', 'null'], minLength: 1 },
                    reverse: { type: ['null', 'integer'], minimum: 0 },
                    onlyNull: { type: ['string', 'null'], const: null },
                    onlyAbc: { type: ['string', 'null'], const: 'abc' },
                    impossible: { type: ['string', 'null'], const: 3 },
                    strictEnum: { type: ['string', 'null'], enum: ['ab'] },
                    nullableEnum: { type: ['string', 'null'], enum: ['ab', null] },
                    nested: {
                        type: ['object', 'null'],
                        properties: { flag: { type: ['boolean', 'null'] } },
                        required: ['flag'],
                        additionalProperties: false,
                    },
                    pair: {
                        type: ['array', 'null'],
                        prefixItems: [{ type: 'number' }, { type: 'string', const: 'fixed' }],
                        items: false,
                        minItems: 2,
                    },
                },
                required: ['label', 'reverse', 'onlyNull', 'onlyAbc', 'strictEnum', 'nullableEnum', 'nested', 'pair'],
                additionalProperties: false,
            } as const,
            execute({ input }) {
                const label: string | null = input.label;
                const reverse: number | null = input.reverse;
                const onlyNull: null = input.onlyNull;
                const onlyAbc: 'abc' = input.onlyAbc;
                const strictEnum: 'ab' = input.strictEnum;
                const nullableEnum: 'ab' | null = input.nullableEnum;
                const nested: { readonly flag: boolean | null } | null = input.nested;
                const pair: readonly [number, 'fixed'] | null = input.pair;
                void [label, reverse, onlyNull, onlyAbc, strictEnum, nullableEnum, nested, pair];
                return { success: true };
            },
        },
    },
});

type NullableUpdateArgs = ArgsOf<typeof NullableToolView.tools.update>;
type NullableChecks = [
    Assert<Equal<NullableUpdateArgs['label'], string | null>>,
    Assert<Equal<NullableUpdateArgs['reverse'], number | null>>,
    Assert<Equal<NullableUpdateArgs['onlyNull'], null>>,
    Assert<Equal<NullableUpdateArgs['onlyAbc'], 'abc'>>,
    Assert<Equal<NonNullable<NullableUpdateArgs['impossible']>, never>>,
    Assert<Equal<NullableUpdateArgs['strictEnum'], 'ab'>>,
    Assert<Equal<NullableUpdateArgs['nullableEnum'], 'ab' | null>>,
    Assert<Equal<NullableUpdateArgs['nested'], { readonly flag: boolean | null } | null>>,
    Assert<Equal<NullableUpdateArgs['pair'], readonly [number, 'fixed'] | null>>,
];
void (null as unknown as NullableChecks);

export function checkNullableRefs(ref: FrameRef): void {
    const strNull = { type: ['string', 'null'] } as const;
    const constNull = { type: ['string', 'null'], const: null } as const;
    const constStr = { type: ['string', 'null'], const: 'abc' } as const;
    const constImpossible = { type: ['string', 'null'], const: 3 } as const;
    const enumNoNull = { type: ['string', 'null'], enum: ['ab'] } as const;
    ref('s1', 'hello', { schema: strNull });
    ref('s2', null, { schema: strNull });
    ref('c1', null, { schema: constNull });
    ref('c2', 'abc', { schema: constStr });
    ref('e1', 'ab', { schema: enumNoNull });
    // @ts-expect-error const: null rejects string
    ref('bad_c1', 'abc', { schema: constNull });
    // @ts-expect-error const: 'abc' rejects null
    ref('bad_c2', null, { schema: constStr });
    // @ts-expect-error const: 3 with ['string', 'null'] resolves to never
    ref('bad_c3', 3, { schema: constImpossible });
    // @ts-expect-error const: 3 with ['string', 'null'] rejects null too
    ref('bad_c4', null, { schema: constImpossible });
    // @ts-expect-error enum: ['ab'] excludes null even when type includes 'null'
    ref('bad_e1', null, { schema: enumNoNull });
}
