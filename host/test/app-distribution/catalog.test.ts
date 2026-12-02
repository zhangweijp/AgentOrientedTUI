import { describe, it, expect } from 'vitest';
import { searchCatalog } from '../../src/app-distribution/catalog.js';
import type { CatalogData } from '../../src/app-distribution/catalog.js';

const catalog: CatalogData = {
    version: 1, updatedAt: '2026-01-01', apps: [
        { id: 'notes', name: 'Notes', packageName: '@example/notes', description: 'Save quick notes.', latestVersion: '1.0.0' },
        { id: 'planner', name: 'Planner', packageName: '@example/planner', description: 'Manage long-running tasks.',
            keywords: ['todo'], latestVersion: '1.0.0' },
    ],
};

describe('searchCatalog', () => {
    it('returns all apps when query is empty', () => {
        const results = searchCatalog('', catalog);
        expect(results.length).toBe(catalog.apps.length);
    });

    it('matches by package name', () => {
        const results = searchCatalog('@example/notes', catalog);
        expect(results.length).toBeGreaterThan(0);
        expect(results[0].packageName).toBe('@example/notes');
    });

    it('matches by keyword and description', () => {
        expect(searchCatalog('todo', catalog).map(entry => entry.id)).toEqual(['planner']);
        expect(searchCatalog('long-running tasks', catalog).map(entry => entry.id)).toEqual(['planner']);
    });

    it('returns empty array when no match', () => {
        const results = searchCatalog('not-existing-app-keyword', catalog);
        expect(results).toEqual([]);
    });
});
