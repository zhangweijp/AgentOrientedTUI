import { describe, expect, it } from 'vitest';
import * as runtime from './index.js';
import { AOTUIError } from '@aotui/core';

describe('Runtime public entry points', () => {
    it('exposes the host factory and supported host registration surface', () => {
        expect(runtime.createRuntime).toBeTypeOf('function');
        expect(runtime.readAppManifest).toBeTypeOf('function');
    });

    it('uses the Core error', () => {
        expect(runtime.AOTUIError).toBe(AOTUIError);
    });
});
