import { describe, expect, it, vi } from 'vitest';
import * as producer from '../../../core/dist/producer.js';
import { bindAuthor } from '../../../sdk/tests/fixtures/static-tool-cases.mjs';
import app from '../src/tui/LiteBrowserApp.js';
import { resultListBody } from '../src/tui/ResultListView.js';
import type { SearchResultItem } from '../src/types.js';
import { runWebSearch } from '../src/core/websearch.js';
import { runWebFetch } from '../src/core/webfetch.js';

vi.mock('../src/core/websearch.js', () => ({ runWebSearch: vi.fn() }));
vi.mock('../src/core/webfetch.js', () => ({ runWebFetch: vi.fn() }));

const result = (url: string): SearchResultItem => ({
    title: url,
    url,
    snippet: '',
});

async function browser() {
    const run = bindAuthor(producer, { appId: app.app_name });
    await app.initialize(run.context);
    function capture() {
        const publication = run.projection.nextPublication();
        if (!('draft' in publication)) throw new Error(publication.failure.issue.message);
        const { views, tools, viewContexts } = publication.draft;
        return {
            call(viewId: string, name: string, input: Readonly<Record<string, unknown>>) {
                const view = views.find(view => view.id === viewId)!;
                const tool = Object.values(tools).find(tool => tool.name === name)!;
                return run.registry.invokeTypeTool(tool, { viewId, viewInstanceId: view.viewInstanceId }, input, viewContexts?.[viewId]);
            },
            close(viewId: string) {
                const view = views.find(view => view.id === viewId)!;
                return run.registry.closeView(view.type, { viewId, viewInstanceId: view.viewInstanceId }, viewContexts?.[viewId]);
            },
        };
    }
    return { capture, pages: run.registry, dispose: run.close };
}

describe('open_result app handler', () => {
    it('shows the URL value the Agent must pass to open_result', () => {
        const url = 'https://example.test/current';
        expect(resultListBody([result(url)])).toContain(url);
    });

    it('opens the sampled result and leaves a newly opened page unaffected by an old close', async () => {
        const a = 'https://example.test/a', b = 'https://example.test/b';
        vi.mocked(runWebSearch).mockResolvedValueOnce({ summary: 'Results', results: [result(a), result(b)] });
        vi.mocked(runWebFetch).mockImplementation(async ({ url }) =>
            ({ url, content: url, contentType: 'text/plain', format: 'markdown' }));
        const app = await browser();
        const first = app.capture();
        try {
            expect(await first.call('search', 'search_web', { query: 'select a result' }))
                .toMatchObject({ status: 'completed', result: { success: true } });
            const listed = app.capture();
            expect(await listed.call('results', 'open_result', { url: b }))
                .toMatchObject({ status: 'completed', result: { success: true, data: { view_id: 'page' } } });
            expect(runWebFetch).toHaveBeenCalledTimes(1);
            expect(runWebFetch).toHaveBeenLastCalledWith({ url: b, format: 'markdown' });

            const opened = app.capture();
            expect(await first.call('root', 'fetch_url', { url: a }))
                .toMatchObject({ status: 'completed', result: { success: true, data: { view_id: 'page' } } });
            expect(await opened.close('page')).toMatchObject({ status: 'rejected', issue: { code: 'VIEW_INSTANCE_REVOKED' } });
            expect(await app.capture().close('page')).toMatchObject({ status: 'completed', result: { success: true } });
            expect(app.pages.getView('page')).toBeUndefined();
        } finally { await app.dispose(); }
    });

    it('rejects a URL that is no longer part of the current results', async () => {
        vi.mocked(runWebFetch).mockClear();
        vi.mocked(runWebSearch).mockResolvedValueOnce({ summary: 'Results', results: [result('https://example.test/current')] });
        const app = await browser();
        const first = app.capture();
        try {
            await first.call('search', 'search_web', { query: 'current' });
            const listed = app.capture();
            expect(await listed.call('results', 'open_result', { url: 'https://example.test/old' }))
                .toMatchObject({ status: 'completed', result: { success: false, error: { code: 'RESULT_UNAVAILABLE' } } });
            expect(runWebFetch).not.toHaveBeenCalled();
        } finally { await app.dispose(); }
    });
});
