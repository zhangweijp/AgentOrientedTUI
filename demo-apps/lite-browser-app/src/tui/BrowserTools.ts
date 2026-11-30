import { defineViewType, type ToolResult } from '@aotui/sdk';
import Type from 'typebox';
import type { FetchFormat, SearchQuery } from '../types.js';

type PageReceipt = { view_id: string } | { projectionWarning: string };

interface BrowserActions {
    searchWeb: (params: SearchQuery) => Promise<{ resultCount: number; projectionWarning?: string }>;
    fetchPage: (params: { url: string; format?: FetchFormat; timeout?: number }) => Promise<PageReceipt>;
    clearResults: () => ToolResult;
    closePage: () => ToolResult;
}

function failure(code: string, error: unknown): ToolResult {
    return { success: false, error: { code, message: error instanceof Error ? error.message : String(error) } };
}

const searchWebInput = Type.Object({
    query: Type.String({ description: 'Web search query' }),
    numResults: Type.Optional(Type.Number({ description: 'Number of results (default 8)' })),
    livecrawl: Type.Optional(Type.String({ description: 'fallback or preferred' })),
    type: Type.Optional(Type.String({ description: 'auto, fast or deep' })),
    contextMaxCharacters: Type.Optional(Type.Number({ description: 'Maximum context characters' })),
}, { additionalProperties: false });

const openResultInput = Type.Object({
    url: Type.String({ description: 'A URL shown in the current result list' }),
}, { additionalProperties: false });

const fetchUrlInput = Type.Object({
    url: Type.String({ description: 'URL to fetch' }),
    format: Type.Optional(Type.String({ description: 'text, markdown or html' })),
    timeout: Type.Optional(Type.Number({ description: 'Timeout in seconds (maximum 120)' })),
}, { additionalProperties: false });

export function defineBrowserViews({ searchWeb, fetchPage, clearResults, closePage }: BrowserActions) {
    const SearchType = defineViewType({ name: 'Search', multiplicity: 'single', id: 'search', tools: {
        search_web: { description: 'Run a web search. Read the results from Search and ResultList Views.',
            inputSchema: searchWebInput,
            async execute({ input: args }) {
                try {
                    const { resultCount, projectionWarning } = await searchWeb({
                        query: args.query,
                        numResults: args.numResults,
                        contextMaxCharacters: args.contextMaxCharacters,
                        livecrawl: args.livecrawl === 'preferred' || args.livecrawl === 'fallback' ? args.livecrawl : undefined,
                        type: args.type === 'fast' || args.type === 'deep' || args.type === 'auto' ? args.type : undefined,
                    });
                    return { success: true, data: { message: 'Search completed.', result_count: resultCount,
                        ...(projectionWarning ? { projectionWarning } : {}) } };
                } catch (error) {
                    return failure('SEARCH_FAILED', error);
                }
            },
        },
    } });

    const ResultListType = defineViewType<{ urls: string[] }>()({ name: 'ResultList', multiplicity: 'single', id: 'results', tools: {
        open_result: { description: 'Fetch a URL from the observed result list and show it in Page.',
            inputSchema: openResultInput,
            async execute({ input: { url }, context: { urls } }) {
                if (!urls.includes(url)) {
                    return { success: false, error: { code: 'RESULT_UNAVAILABLE', message: 'That URL is no longer in the current results. Observe the result list again.' } };
                }
                try {
                    const page = await fetchPage({ url, format: 'markdown' });
                    return { success: true, data: { message: 'view_id' in page ? 'Result opened.' : 'Result fetched.', ...page } };
                } catch (error) {
                    return failure('OPEN_RESULT_FAILED', error);
                }
            },
        },
        clear_results: { description: 'Remove the current result list and its tools.',
            execute: clearResults,
        },
    } });

    const RootType = defineViewType({ name: 'Root', multiplicity: 'single', id: 'root', tools: {
        fetch_url: { description: 'Fetch a URL and show its content in Page.',
            inputSchema: fetchUrlInput,
            async execute({ input: args }) {
                try {
                    const page = await fetchPage({
                        url: args.url,
                        timeout: args.timeout,
                        format: args.format === 'text' || args.format === 'markdown' || args.format === 'html' ? args.format : undefined,
                    });
                    return { success: true, data: { message: 'Page fetched.', ...page } };
                } catch (error) {
                    return failure('FETCH_FAILED', error);
                }
            },
        },
    } });

    const PageType = defineViewType({ name: 'Page', multiplicity: 'single', id: 'page',
        onClose: { execute: closePage },
    });
    return { RootType, SearchType, ResultListType, PageType };
}
