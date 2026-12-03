import { describe, expect, it } from 'vitest';
import { createFrameJsonCopiers, createJsonCopier } from './json.js';

const limits = { maxDepth: 8, maxNodes: 100, maxApproxBytes: 1024 };

describe('Frame JSON capture accounting', () => {
    it('reuses the captured root and charges each occurrence while capturing other values normally', () => {
        const { capture, assemble } = createFrameJsonCopiers(limits);
        const captured = capture({ rows: ['one', 'two'] });
        const prebuilt = createFrameJsonCopiers(limits).capture(['earlier']);
        const input = [captured, captured, prebuilt];
        const result = assemble(input) as readonly unknown[];
        const ordinary = createJsonCopier(limits);
        expect(result).toEqual(ordinary(input));
        expect(result[0]).toBe(captured);
        expect(result[1]).toBe(captured);
        expect(result[2]).not.toBe(prebuilt);
        expect(assemble.bytes()).toBe(ordinary.bytes());
    });

    it.each([
        { limit: 'bytes', limits: { ...limits, maxApproxBytes: 48 } },
        { limit: 'depth', limits: { ...limits, maxDepth: 2 } },
        { limit: 'nodes', limits: { ...limits, maxNodes: 6 } },
    ])('reports the same $limit rejection as a full walk', ({ limit, limits }) => {
        const { capture, assemble } = createFrameJsonCopiers(limits);
        const captured = capture(['ab', ['c']]);
        const input = { first: captured, second: captured };
        const ordinary = createJsonCopier(limits);
        let expected: unknown;
        try { ordinary(input); } catch (error) { expected = error; }
        expect(expected).toMatchObject({ limit });
        expect(() => assemble(input)).toThrow(expect.objectContaining(expected as object));
        expect(assemble.bytes()).toBe(ordinary.bytes());
    });

    it('does not charge a reentrant copy to the root that triggered it', () => {
        const { capture, assemble } = createFrameJsonCopiers(limits);
        const source = new Proxy(['outer'], { ownKeys(value) {
            capture(['inner', 'inner']);
            return Reflect.ownKeys(value);
        } });
        const captured = capture(source);
        const ordinary = createJsonCopier(limits);
        expect(assemble(captured)).toBe(captured);
        expect(captured).toEqual(ordinary(['outer']));
        expect(assemble.bytes()).toBe(ordinary.bytes());
    });
});
