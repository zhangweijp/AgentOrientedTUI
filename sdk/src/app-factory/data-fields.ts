import { SnapshotDataError } from '@aotui/core';

export function invalid(path: string, message: string): never {
    throw new SnapshotDataError('SNAPSHOT_INVALID', path, message);
}

export function dataFields(input: unknown, allowed: readonly string[], path: string): Record<string, unknown> {
    if (!input || typeof input !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(input)))
        invalid(path, 'Expected a plain data object');
    const output: Record<string, unknown> = Object.create(null);
    const descriptors = Object.getOwnPropertyDescriptors(input);
    for (const key of Reflect.ownKeys(descriptors)) {
        if (typeof key !== 'string' || !allowed.includes(key))
            invalid(path, 'Unexpected field or accessor');
        const field = descriptors[key]!;
        if (!field.enumerable || !('value' in field))
            invalid(path, 'Unexpected field or accessor');
        output[key] = field.value;
    }
    return output;
}
