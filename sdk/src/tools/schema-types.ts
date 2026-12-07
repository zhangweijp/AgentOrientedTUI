import type { JsonValue } from '@aotui/core';

export type JsonSchemaObject = Readonly<Record<string, JsonValue>>;

/** The Standard JSON Schema v1 contract for exporting an input in AOTUI's dialect. */
export interface StandardJSONSchemaV1<Input = unknown, Output = Input> {
    readonly '~standard': {
        readonly version: 1;
        readonly vendor: string;
        readonly types?: { readonly input: Input; readonly output: Output } | undefined;
        readonly jsonSchema: {
            readonly input: (options: { readonly target: 'draft-2020-12' }) => Record<string, unknown>;
            readonly output: (options: { readonly target: 'draft-2020-12' }) => Record<string, unknown>;
        };
    };
}

export type AuthorSchema = JsonSchemaObject | StandardJSONSchemaV1;

type RequiredKeys<Schema, Properties> =
    Schema extends { readonly required: readonly (infer Name)[] } ? Extract<Name, keyof Properties> : never;

type ObjectInput<Properties, Required extends keyof Properties> = {
    readonly [Key in Required]: SchemaInput<Properties[Key]>;
} & {
    readonly [Key in Exclude<keyof Properties, Required>]?: SchemaInput<Properties[Key]>;
};

type SchemaObjectInput<Schema, Properties = {}> = Schema extends { readonly additionalProperties: false }
    ? keyof Properties extends never ? Readonly<Record<string, never>> : ObjectInput<Properties, RequiredKeys<Schema, Properties>>
    : ObjectInput<Properties, RequiredKeys<Schema, Properties>> & JsonSchemaObject;

type TupleInput<Items extends readonly unknown[]> = { readonly [Index in keyof Items]: SchemaInput<Items[Index]> };

type NonNullSchemaType = 'string' | 'number' | 'integer' | 'object' | 'array' | 'boolean';

type SingleTypeInput<Schema, Type> =
    Type extends 'object'
        ? Schema extends { readonly properties: infer Properties }
            ? SchemaObjectInput<Schema, Properties>
            : SchemaObjectInput<Schema>
    : Type extends 'array'
        ? Schema extends { readonly prefixItems: infer Items extends readonly unknown[] }
            ? TupleInput<Items>
        : Schema extends { readonly items: false }
            ? readonly []
        : Schema extends { readonly items: infer Items }
            ? ReadonlyArray<SchemaInput<Items>>
        : ReadonlyArray<JsonValue>
    : Type extends 'string' ? string
    : Type extends 'number' | 'integer' ? number
    : Type extends 'boolean' ? boolean
    : Type extends 'null' ? null
    : never;

type NullableBinaryType<Type> =
    Type extends readonly [infer First extends NonNullSchemaType, 'null'] ? First
    : Type extends readonly ['null', infer Second extends NonNullSchemaType] ? Second
    : never;

type SchemaTypeInput<Schema, Fallback = JsonValue> =
    Schema extends { readonly type: infer Type }
        ? Type extends NonNullSchemaType | 'null'
            ? SingleTypeInput<Schema, Type>
        : [NullableBinaryType<Type>] extends [never]
            ? Fallback
            : SingleTypeInput<Schema, NullableBinaryType<Type>> | null
        : Fallback;

type HasValueConstraint<Schema> =
    Schema extends { readonly const: unknown } ? true
    : Schema extends { readonly enum: readonly unknown[] } ? true
    : false;

type ValueConstraint<Schema> =
    (Schema extends { readonly const: infer Value } ? Value : unknown) &
    (Schema extends { readonly enum: readonly (infer Value)[] } ? Value : unknown);

type JsonInput<Schema, Fallback = JsonValue> =
    HasValueConstraint<Schema> extends true
        ? SchemaTypeInput<Schema, unknown> & ValueConstraint<Schema>
        : SchemaTypeInput<Schema, Fallback>;

export type SchemaInput<Schema> =
    Schema extends StandardJSONSchemaV1<infer Input, unknown> ? unknown extends Input ? JsonValue : Input :
    Schema extends { readonly anyOf: readonly (infer Branch)[] } ? JsonInput<Schema, unknown> & SchemaInput<Branch> : JsonInput<Schema>;
