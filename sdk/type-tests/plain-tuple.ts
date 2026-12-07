// Shared positive author example: checked statically and opened by a real Runtime.
export const tuple = [2, 'fixed'] as const;
export const plainTuple = { type: 'array', prefixItems: [{ type: 'integer' }, { const: 'fixed' }], items: false, minItems: 2 } as const;
