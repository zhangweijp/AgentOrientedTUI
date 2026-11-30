import pkg from '../../package.json' with { type: 'json' };
import { createApp, createView, type PublishResult, type ToolResult, type ViewHandle } from '@aotui/sdk';
import { runWebFetch } from '../core/webfetch.js';
import { runWebSearch } from '../core/websearch.js';
import type { FetchFormat, PageState, SearchQuery, SearchState, SearchResultItem } from '../types.js';
import { pageBody } from './PageView.js';
import { resultListBody } from './ResultListView.js';
import { rootBody } from './RootView.js';
import { searchBody } from './SearchView.js';
import { defineBrowserViews } from './BrowserTools.js';

export default createApp({
    app_name: pkg.aotui.app_name,
    initialize(app) {
        const { RootType, SearchType, ResultListType, PageType } = defineBrowserViews({ searchWeb, fetchPage, clearResults, closePage });
        app.defineViewTypes([SearchType, ResultListType, RootType, PageType]);
        type BrowserState = { search: SearchState; results?: {view: ViewHandle<typeof ResultListType>; items: readonly SearchResultItem[]};
            page?: { state: PageState; view: ViewHandle<typeof PageType> } };
        let current: BrowserState = { search: { status: 'idle' } };
        const root = createView(RootType);
        const search = createView(SearchType);

        function frames(next: BrowserState) {
            return [
                root.frame({name: 'Root', body: rootBody}),
                search.frame({name: 'Search', body: searchBody(next.search)}),
                ...(next.results ? [next.results.view.frame({name: 'Result List', body: resultListBody(next.results.items),
                    context: { urls: next.results.items.map(item => item.url) } })] : []),
                ...(next.page ? [next.page.view.frame({name: 'Page', body: pageBody(next.page.state)})] : []),
            ];
        }

        function show(next: BrowserState): PublishResult {
            const result = app.publish(() => frames(next));
            if (result.ok) current = next;
            return result;
        }

        function update(next: BrowserState, confirmation: string): ToolResult {
            const result = show(next);
            if (result.ok) return { success: true, data: { message: confirmation } };
            const { code, message, path } = result.issue;
            return { success: false, error: { code, message, ...(path ? { context: { path } } : {}) } };
        }

        function clearResults(): ToolResult {
            return update({ ...current, search: { status: 'idle' }, results: undefined }, 'Search results cleared.');
        }

        function closePage(): ToolResult {
            return update({ ...current, page: undefined }, 'Page closed.');
        }

        async function searchWeb(query: SearchQuery): Promise<{ resultCount: number; projectionWarning?: string }> {
            let response: Awaited<ReturnType<typeof runWebSearch>>;
            try { response = await runWebSearch(query); }
            catch (error) {
                show({ ...current, search: { status: 'error', query, error: (error as Error).message }, results: undefined });
                throw error;
            }
            const { summary, results } = response;
            const view = results.length ? createView(ResultListType) : undefined;
            const published = show({ ...current, search: { status: 'success', query, summary }, results: view ? {view, items: results} : undefined });
            return { resultCount: results.length, ...(!published.ok && {
                projectionWarning: `The search completed. The results could not be displayed (${published.issue.code}). ${published.issue.message}`,
            }) };
        }

        function showPage(state: PageState) {
            const previous = current.page;
            const view = previous && previous.state.document?.url === state.document?.url ? previous.view : createView(PageType);
            return { view, published: show({ ...current, page: { state, view } }) };
        }

        async function fetchPage(params: { url: string; format?: FetchFormat; timeout?: number }): Promise<{ view_id: string } | { projectionWarning: string }> {
            let document: Awaited<ReturnType<typeof runWebFetch>>;
            try { document = await runWebFetch(params); }
            catch (error) {
                showPage({ status: 'error', error: (error as Error).message });
                throw error;
            }
            const { view, published } = showPage({ status: 'success', document });
            if (!published.ok) return {
                projectionWarning: `The fetched page could not be displayed (${published.issue.code}). ${published.issue.message}`,
            };
            const viewId = published.viewId(view);
            return viewId ? { view_id: viewId } : { projectionWarning: 'The fetched page has no routing ID.' };
        }

        const first = show(current);
        if (!first.ok) throw Object.assign(new Error(first.issue.message), { code: first.issue.code });
    },
});
