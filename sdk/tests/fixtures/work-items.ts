import Type from 'typebox';
import { defineViewType, refParam, type JsonValue, type ToolResult } from '@aotui/sdk';

const jsonList = Type.Array(Type.Unknown(), { maxItems: 8 });
const itemValue = Type.Union([
    Type.String(), Type.Integer(), Type.Boolean(), Type.Null(), jsonList,
    Type.Object({ nested: jsonList }, { additionalProperties: false }),
]);
export const itemRefOptions = { scope: 'protected' as const, refType: 'Data', schema: itemValue };
export const listRefOptions = { scope: 'protected' as const, refType: 'Data', itemType: 'Data', schema: Type.Array(itemValue) };
type ItemValue = string | number | boolean | null | readonly JsonValue[] | { readonly nested: readonly JsonValue[] };
const operation = Type.Enum(['null', 'reset', 'reverse', 'empty', 'close', 'open', 'invalid', 'oversized', 'wait']);

type Change = (update: (state: State) => State) => ToolResult | void;

export function defineWorkViewTypes(change: Change, options: WorkItemOptions) {
    const WorkspaceType = defineViewType({ multiplicity: 'single', name: 'Workspace', id: 'workspace_1',
        tools: {
            update: {
                description: 'Change which work items and values are shown.',
                inputSchema: Type.Object({
                    operation,
                    options: Type.Optional(Type.Object({
                        numbers: Type.Array(Type.Union([Type.Integer({ minimum: 0, maximum: 5 }), Type.Null()]), { maxItems: 2 }),
                        mode: Type.Literal('keep'),
                        'x-aotui-ref-kind': Type.Optional(Type.Literal('business')),
                    }, { additionalProperties: false })),
                }, { additionalProperties: false }),
                async execute({ input: { operation } }) {
                    if (operation === 'wait') await options.prepare?.();
                    const receipt = change(state => {
                        switch (operation) {
                            case 'null': return { ...state, value: null };
                            case 'reset': return { ...state, value: 0, items: initialItems };
                            case 'reverse': return { ...state, items: [...state.items].reverse().slice(0, 3) };
                            case 'empty': return { ...state, items: [] };
                            case 'close': return { ...state, open: false };
                            case 'open': return { ...state, open: true };
                            // Exercise publication failure for data from an untyped source.
                            case 'invalid': return { ...state, value: JSON.parse('{"invalid":true}') };
                            case 'oversized': return { ...state, oversized: true };
                            case 'wait': return { ...state, value: 2, note: 'Prepared' };
                        }
                    });
                    if (operation === 'invalid' || operation === 'oversized') {
                        void options.recover?.(operation).then(() => change(state => operation === 'invalid'
                            ? { ...state, value: 0 } : { ...state, oversized: undefined }));
                    }
                    return receipt ?? { success: true };
                },
            },
        },
    });

    const ItemType = defineViewType({ multiplicity: 'multiple',
        name: 'Item',
        tools: {
            inspect: {
                description: 'Record a selection in the Workspace View.',
                inputSchema: Type.Object({
                    selected: refParam('Data', itemValue),
                    elements: Type.Optional(Type.Array(refParam('Data', itemValue), { maxItems: 3 })),
                    text: Type.Optional(Type.String({ default: 'example' })),
                    'x-aotui-ref-value': Type.Optional(Type.Object({
                        'x-aotui-parameter-contract': Type.Literal('business'),
                    }, { default: { 'x-aotui-parameter-contract': 'business' }, additionalProperties: false })),
                }, { additionalProperties: false }),
                execute({ input }) {
                    return change(state => ({ ...state, inspections: state.inspections + 1,
                        note: JSON.stringify({ selected: input.selected, elements: input.elements, text: input.text,
                            readonly: Object.isFrozen(input) && (input.elements === undefined || Object.isFrozen(input.elements)) }) }))
                        ?? { success: true };
                },
            },
            count: {
                description: 'Confirm the selected value is a non-negative integer.',
                inputSchema: Type.Object({ selected: refParam('Data', Type.Integer({ minimum: 0 })) }, { additionalProperties: false }),
                execute() { return { success: true }; },
            },
        },
    });

    return { WorkspaceType, ItemType };
}

export const label = 'Selected [work] \\ item';
export const selectedViewPrefix = 'billing_export_2026_11';
export const otherViewPrefix = 'b';
export const selectedViewId = 'billing_export_2026_11_3';
export const otherViewId = 'b_2';
const initialItems = [0, false, '', null, { nested: [1, [false]] }] as const;

export interface State {
    readonly open: boolean;
    readonly value: ItemValue;
    readonly items: readonly ItemValue[];
    readonly inspections: number;
    readonly note: string;
    readonly oversized?: true | undefined;
}

export function initialState(): State {
    return { open: true, value: null, items: initialItems, inspections: 0, note: 'Ready' };
}

export interface WorkItemOptions {
    prepare?(): Promise<void>;
    recover?(fault: 'invalid' | 'oversized'): Promise<void>;
    onPublicationError?(error: unknown): void;
    onStop?(): void;
    onClose?(): void | Promise<void>;
}

export function workspaceText(state: State): string {
    if (state.oversized) return 'x'.repeat(513 * 1024);
    return `Inspections: ${state.inspections}\n${state.note}`;
}
