function invalidLimit(path: string, message: string): never {
    throw Object.assign(new TypeError(message), { path });
}

export function plainConfigObject(input: unknown, allowed: readonly string[], path: string): Record<string, unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(input))) invalidLimit(path, 'Expected a plain object');
    const descriptors = Object.getOwnPropertyDescriptors(input);
    for (const key of Reflect.ownKeys(descriptors)) {
        const field = `${path}.${String(key)}`;
        if (typeof key !== 'string' || !allowed.includes(key)) invalidLimit(field, 'Unknown field');
        if (!descriptors[key]!.enumerable || !('value' in descriptors[key]!)) invalidLimit(field, 'Expected an enumerable data property');
    }
    return Object.fromEntries(Object.entries(descriptors).map(([key, value]) => [key, value.value]));
}
