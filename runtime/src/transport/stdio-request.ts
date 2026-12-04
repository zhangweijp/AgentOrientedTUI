export type RecordValue = Record<string, unknown>;
export const maxRequestBytes = 1024 * 1024;

export function error(code: string, message: string, path?: string): never {
    throw Object.assign(new Error(message), { code, ...(path === undefined ? {} : { path }) });
}
export function record(value: unknown, label: string): RecordValue {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) error('INVALID_REQUEST', `Provide ${label} as a JSON object.`);
    return value as RecordValue;
}
export function only(params: RecordValue, fields: readonly string[], code = 'INVALID_REQUEST', path = '$') {
    const unknown = Object.keys(params).find(key => !fields.includes(key));
    if (unknown !== undefined) error(code, 'Unexpected request field.', path + '.' + unknown);
}
export function text(params: RecordValue, key: string): string {
    const value = params[key];
    if (typeof value !== 'string' || !value.length) error('INVALID_REQUEST', `Provide a non-empty ${key}.`);
    return value;
}
export function strings(value: unknown, label: string): string[] {
    if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string' || !entry.length))
        error('INVALID_REQUEST', `Provide ${label} as an array of non-empty strings.`);
    return value;
}
export function optionalText(params: RecordValue, key: string): string | undefined {
    const value = params[key];
    if (value === undefined || typeof value === 'string') return value;
    return error('INVALID_REQUEST', `Provide ${key} as a string.`);
}
export function optionalBoolean(params: RecordValue, key: string): boolean | undefined {
    const value = params[key];
    if (value === undefined || typeof value === 'boolean') return value;
    return error('INVALID_REQUEST', `Provide ${key} as a boolean.`);
}
export function waitOptions(params: RecordValue) {
    const timeoutMs = params.timeoutMs;
    if (timeoutMs === undefined) return undefined;
    if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 2_147_483_647)
        error('INVALID_REQUEST', 'timeoutMs must be a safe non-negative platform timer value.', '$.timeoutMs');
    return { timeoutMs };
}
