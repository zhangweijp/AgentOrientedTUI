
import { describe, it, expect } from 'vitest';
import { defineRuntimeConfig, RUNTIME_DEFAULTS } from './define-config.js';
import { AOTUIError } from '@aotui/core';

function captureError(run: () => unknown): unknown {
    try {
        run();
    } catch (error) {
        return error;
    }
    return undefined;
}

function expectConfigError(error: unknown, path: string): AOTUIError {
    expect(error).toBeInstanceOf(AOTUIError);
    const configError = error as AOTUIError;
    expect(configError.code).toBe('CONFIG_INVALID');
    expect(configError.message).toContain(`[${path}]`);
    expect(configError.context.reason).toContain(`[${path}]`);
    expect(configError.context).not.toHaveProperty('errors');
    return configError;
}

describe('Configuration Architecture', () => {

    describe('defineRuntimeConfig (Builder)', () => {
        it('should return complete default config when input is empty', () => {
            const config = defineRuntimeConfig();

            expect(config.worker.timeoutMs).toBe(30_000);
            expect(config.worker.maxWorkers).toBe(Number.POSITIVE_INFINITY);
        });

        it('should return a frozen immutable object', () => {
            const config = defineRuntimeConfig();
            expect(Object.isFrozen(config)).toBe(true);
            expect(Object.isFrozen(config.worker)).toBe(true);
        });

        it('keeps defaults immutable and overridden instances detached from inputs', () => {
            const first = defineRuntimeConfig();
            const input = { worker: { maxWorkers: 12 } };
            const overridden = defineRuntimeConfig(input);
            const later = defineRuntimeConfig();

            expect(overridden.worker).not.toBe(input.worker);
            expect(first.worker.maxWorkers).toBe(Number.POSITIVE_INFINITY);
            expect(later.worker.maxWorkers).toBe(Number.POSITIVE_INFINITY);
            expect(overridden.worker.maxWorkers).toBe(12);
            expect(Object.isFrozen(RUNTIME_DEFAULTS.worker)).toBe(true);

            input.worker.maxWorkers = 20;
            expect(overridden.worker.maxWorkers).toBe(12);
            expect(Object.isFrozen(input)).toBe(false);
        });

        it('should merge Worker fields with their defaults', () => {
            const config = defineRuntimeConfig({
                worker: {
                    maxWorkers: 20
                }
            });

            expect(config.worker.maxWorkers).toBe(20);
            expect(config.worker.timeoutMs).toBe(30_000);  // Sibling prop in parent
        });

        it('rejects root, nested, and leaf accessors without evaluating getters', () => {
            const cases: Array<[string, (onRead: () => void) => unknown]> = [
                ['worker', onRead => {
                    const input = {};
                    Object.defineProperty(input, 'worker', { enumerable: true, get() { onRead(); return {}; } });
                    return input;
                }],
                ['worker.maxWorkers', onRead => ({ worker: Object.defineProperty({}, 'maxWorkers', {
                    enumerable: true, get() { onRead(); return 12; },
                }) })],
            ];

            for (const [path, createInput] of cases) {
                let getterCalls = 0;
                const error = captureError(() => defineRuntimeConfig(createInput(() => { getterCalls++; }) as any));
                const configError = expectConfigError(error, path);
                expect(configError.message).toContain('accessor');
                expect(getterCalls).toBe(0);
            }
        });

        it('rejects non-enumerable configuration fields without evaluating accessors', () => {
            let getterCalls = 0;
            const accessorInput = {};
            Object.defineProperty(accessorInput, 'worker', {
                get() { getterCalls++; return {}; },
            });
            const accessorError = expectConfigError(captureError(() => defineRuntimeConfig(accessorInput as any)), 'worker');
            expect(accessorError.message).toContain('accessor');
            expect(getterCalls).toBe(0);

            const dataInput = {};
            Object.defineProperty(dataInput, 'worker', { value: {}, enumerable: false });
            const dataError = expectConfigError(captureError(() => defineRuntimeConfig(dataInput as any)), 'worker');
            expect(dataError.message).toContain('enumerable');
        });

        it('rejects symbol configuration keys with their key path', () => {
            const input = { worker: { timeoutMs: 60_000 } } as any;
            input.worker[Symbol('hidden')] = 1;

            expectConfigError(captureError(() => defineRuntimeConfig(input)), 'worker.Symbol(hidden)');
        });

        it('accepts ordinary and null-prototype partial data without mutating inputs', () => {
            const ordinary = { worker: { maxWorkers: 12 } };
            const nullWorker = Object.assign(Object.create(null), { maxWorkers: 13 });
            const nullInput = Object.assign(Object.create(null), { worker: nullWorker });

            for (const [input, maxSize] of [
                [ordinary, 12],
                [nullInput, 13],
            ] as const) {
                const config = defineRuntimeConfig(input as any);
                expect(config.worker.maxWorkers).toBe(maxSize);
                expect(Object.isFrozen(input)).toBe(false);
            }

            expect(ordinary).toEqual({ worker: { maxWorkers: 12 } });
            expect(Object.getPrototypeOf(nullInput)).toBeNull();
            expect(Object.getPrototypeOf(nullWorker)).toBeNull();
            expect(Reflect.ownKeys(nullInput)).toEqual(['worker']);
        });

        it('uses defaults for explicitly undefined partial fields', () => {
            expect(defineRuntimeConfig({ worker: { timeoutMs: undefined, maxWorkers: undefined } })).toMatchObject({
                worker: { timeoutMs: 30_000, maxWorkers: Number.POSITIVE_INFINITY },
            });
        });

        it('rejects non-plain root and nested object shapes with their paths', () => {
            class ConfigInput { worker = { timeoutMs: 60_000 }; }
            class WorkerInput { timeoutMs = 60_000; }
            const cases: Array<[unknown, string]> = [
                [null, 'configuration'],
                [[], 'configuration'],
                [new ConfigInput(), 'configuration'],
                [{ worker: null }, 'worker'],
                [{ worker: [] }, 'worker'],
                [{ worker: new WorkerInput() }, 'worker'],
            ];

            for (const [input, path] of cases) {
                expectConfigError(captureError(() => defineRuntimeConfig(input as any)), path);
            }
        });
    });

    describe('Validation Logic', () => {
        it('should pass with valid custom configuration', () => {
            expect(() => defineRuntimeConfig({
                worker: { timeoutMs: 50_000 }
            })).not.toThrow();
        });

        it('should throw CONFIG_INVALID when worker timeout is too small', () => {
            try {
                defineRuntimeConfig({
                    worker: { timeoutMs: 100 } // Below 1000
                });
                throw new Error('Should have thrown');
            } catch (error: any) {
                expect(error).toBeInstanceOf(AOTUIError);
                expect(error.code).toBe('CONFIG_INVALID');
                expect(error.message).toContain('[worker.timeoutMs]');
                expect(error.context.reason).toContain('[worker.timeoutMs]');
            }
        });

        it('rejects a non-positive Worker capacity', () => {
            const error = captureError(() => defineRuntimeConfig({
                worker: { maxWorkers: 0 },
            }));
            expectConfigError(error, 'worker.maxWorkers');
        });

        it('should validate multiple rules simultaneously', () => {
            const error = captureError(() => defineRuntimeConfig({
                worker: { timeoutMs: 0, maxWorkers: 0 },
            }));
            expectConfigError(error, 'worker.timeoutMs');
            expect((error as AOTUIError).message).toContain('[worker.maxWorkers]');
        });

        it.each([
            ['worker.timeoutMs', (value: number) => ({ worker: { timeoutMs: value } }), 1_000, 300_000],
            ['worker.commandMaxLineBytes', (value: number) => ({ worker: { commandMaxLineBytes: value } }), 1, 64 * 1024 * 1024],
        ] as const)('rejects NaN at %s and accepts both bounds', (path, createInput, minimum, maximum) => {
            expectConfigError(captureError(() => defineRuntimeConfig(createInput(Number.NaN) as any)), path);
            expect(() => defineRuntimeConfig(createInput(minimum) as any)).not.toThrow();
            expect(() => defineRuntimeConfig(createInput(maximum) as any)).not.toThrow();
        });

        it('rejects non-numeric leaf values without invoking coercion hooks', () => {
            let valueOfCalls = 0;
            const value = { valueOf() { valueOfCalls++; return 60_000; } };
            const error = captureError(() => defineRuntimeConfig({ worker: { timeoutMs: value as any } }));
            expectConfigError(error, 'worker.timeoutMs');
            expect(valueOfCalls).toBe(0);
        });

        it.each([
            ['worker.timeoutMs', (value: unknown) => ({ worker: { timeoutMs: value } })],
            ['worker.maxWorkers', (value: unknown) => ({ worker: { maxWorkers: value } })],
            ['worker.commandMaxLineBytes', (value: unknown) => ({ worker: { commandMaxLineBytes: value } })],
        ] as const)('rejects non-numeric %s values without reading coercion properties', (path, createInput) => {
            let coercionReads = 0;
            const value = Object.defineProperty({}, 'valueOf', {
                get() {
                    coercionReads++;
                    return () => 2;
                },
            });
            const error = captureError(() => defineRuntimeConfig(createInput(value) as any));
            expectConfigError(error, path);
            expect(coercionReads).toBe(0);
        });

        it('rejects unknown configuration keys while preserving supported Worker settings', () => {
            expectConfigError(captureError(() => defineRuntimeConfig({ unknown: true } as any)), 'unknown');
            expectConfigError(captureError(() => defineRuntimeConfig({ worker: { pool: { maxSize: 1 } } } as any)), 'worker.pool');
            expect(defineRuntimeConfig({ worker: { maxWorkers: 12, timeoutMs: 50_000 } })).toMatchObject({
                worker: { maxWorkers: 12, timeoutMs: 50_000 },
            });
        });
    });
});
