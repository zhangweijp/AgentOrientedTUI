import { describe, expect, it } from 'vitest';
import { executionStartupError } from './initialization-error.js';

describe('bounded local installation diagnostics', () => {
    it.each(['INIT', 'OPEN'] as const)('preserves native Error details locally for %s', phase => {
        const original = new TypeError('private-installation-sentinel');
        const expected = { name: original.name, message: original.message, stack: original.stack };
        const error = executionStartupError(original, 'app', phase);
        original.message = 'changed after capture';
        expect(error).toMatchObject({ code: phase === 'INIT' ? 'E_INIT_FAILED' : 'E_OPEN_FAILED',
            appId: 'app', phase, cause: expected });
        expect(Object.getOwnPropertyDescriptor(error, 'cause')?.enumerable).toBe(false);
        expect(JSON.stringify(error)).not.toContain('private-installation-sentinel');
        expect(Object.isFrozen(error.cause)).toBe(true);
    });

    it('clips diagnostic strings at their own limits and retains complete surrogate pairs', () => {
        const error = executionStartupError({ name: 'N'.repeat(127) + '😀', message: 'M'.repeat(3000),
            stack: 'S'.repeat(9000), code: 'X'.repeat(129), path: 'p'.repeat(513) }, 'app', 'OPEN');
        expect(error).toMatchObject({ code: 'E_OPEN_FAILED', phase: 'OPEN',
            cause: { name: 'N'.repeat(127), message: 'M'.repeat(2048), stack: 'S'.repeat(8192), truncated: true } });
        expect(error.cause).not.toHaveProperty('code');
        expect(error).not.toHaveProperty('path');
    });

    it.each(['code', 'message', 'path', 'name', 'stack'])('falls back on a lone UTF-16 surrogate in %s', field => {
        const input = { code: 'SOURCE_ERROR', message: 'private', [field]: '\uD800' };
        const error = executionStartupError(input, 'app', 'INIT');
        expect(error).toMatchObject({ code: 'E_INIT_FAILED', appId: 'app', phase: 'INIT',
            message: 'E_INIT_FAILED: App initialization failed' });
        expect(error.cause).toBeUndefined();
    });

    it('keeps the byte bound for heavily escaped diagnostics', () => {
        const error = executionStartupError({ message: '\0'.repeat(2048), stack: '\0'.repeat(8192) }, 'app', 'OPEN');
        expect(error.message).toBe('E_OPEN_FAILED: App initial commit failed');
        expect(error.cause).toBeUndefined();
    });

    it('uses the pending request phase without evaluating unrelated getters or toJSON', () => {
        let reads = 0;
        const thrown = { phase: 'OPEN', name: 'AppError', get message() { reads++; return 'private'; },
            toJSON() { reads++; return {}; } };
        const error = executionStartupError(thrown, 'bound_app', 'INIT');
        expect(reads).toBe(0);
        expect(error).toMatchObject({ phase: 'INIT', appId: 'bound_app',
            cause: { phase: 'INIT', name: 'AppError', message: 'Non-Error value thrown' } });
        expect(executionStartupError('thrown text', 'app', 'INIT').cause).toMatchObject({ message: 'thrown text' });
    });
});
