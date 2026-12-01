import { describe, it, expect } from 'vitest';
import { searchCatalog } from '../../src/app-distribution/catalog.js';
import { DEFAULT_APP_CATALOG } from '../../src/app-distribution/default-catalog.js';

describe('searchCatalog', () => {
    it('returns all apps when query is empty', () => {
        const results = searchCatalog('');
        expect(results.length).toBe(DEFAULT_APP_CATALOG.apps.length);
    });

    it('matches by package name', () => {
        const results = searchCatalog('@aotui/system-terminal');
        expect(results.length).toBeGreaterThan(0);
        expect(results[0].packageName).toBe('@aotui/system-terminal');
    });

    it('matches by keyword and description', () => {
        expect(searchCatalog('todo').map(entry => entry.id)).toEqual(['system-planning']);
        expect(searchCatalog('long-running tasks').map(entry => entry.id)).toEqual(['system-planning']);
    });

    it('returns empty array when no match', () => {
        const results = searchCatalog('not-existing-app-keyword');
        expect(results).toEqual([]);
    });
});
