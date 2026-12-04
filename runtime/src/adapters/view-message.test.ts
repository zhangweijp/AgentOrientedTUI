import { describe, expect, it } from 'vitest';
import { buildViewMessageMarkup } from './view-message.js';

describe('buildViewMessageMarkup', () => {
    it('wraps the supplied body once without interpreting literal View-like body text', () => {
        const body = '<view id="literal">body from file</view>';
        const message = buildViewMessageMarkup({
            appId: 'ide', appName: 'IDE', viewId: 'file', viewType: 'File', viewName: 'File name', markup: body,
        });

        expect(message).toBe('<view view_id="file" view_type="File" view_name="File name" app_id="ide" app_name="IDE">\n' +
            `&lt;view id="literal"&gt;body from file&lt;/view&gt;\n</view>`);
        expect(message.match(/<view\b/g)).toHaveLength(1);
        expect(message.match(/<\/view>/g)).toHaveLength(1);
        expect(message).not.toContain('bar">');
    });

    it('preserves leading and trailing body whitespace around the message envelope', () => {
        const body = '  first line\nlast line  \n';
        const message = buildViewMessageMarkup({ appId: 'app', appName: 'App', viewId: 'file', viewType: 'File', viewName: 'File name', markup: body });

        expect(message).toBe('<view view_id="file" view_type="File" view_name="File name" app_id="app" app_name="App">\n' +
            `${body}\n</view>`);
    });

    it('preserves only the authored local links and similarly named Markdown', () => {
        const page: Parameters<typeof buildViewMessageMarkup>[0] = {
            appId: 'contacts', appName: 'Contacts', viewId: 'list', viewType: 'List', viewName: 'All contacts',
            markup: '# Contacts\n\nAvailable references\n- [Teams](teams)\n- [First team](teams[0])',
        };
        const markup = buildViewMessageMarkup(page);
        expect(markup).toContain(`\n${page.markup}\n</view>`);
        expect(markup.match(/Available references/g)).toHaveLength(1);
        expect(markup).not.toContain('$ref.');
    });
});


it('encodes envelope delimiters as XML text exactly once and preserves decoded body', async () => {
    const { JSDOM } = await import('jsdom');
    const window = new JSDOM().window;
    const body = '    code  \n```\n<view id="literal">&lt;x&gt;</view>\n</application>\nlast  \n';
    const message = buildViewMessageMarkup({ appId: 'app', appName: 'A & <B>', viewId: 'file', viewType: 'File', viewName: 'File name', markup: body });
    const document = new window.DOMParser().parseFromString(message, 'text/xml');
    expect(document.querySelectorAll('view')).toHaveLength(1);
    expect(document.documentElement.getAttributeNames()).toEqual(['view_id', 'view_type', 'view_name', 'app_id', 'app_name']);
    expect(document.documentElement.getAttribute('app_name')).toBe('A & <B>');
    expect(document.documentElement.textContent).toBe('\n' + body + '\n');
    expect(message).toContain('&lt;view id="literal"&gt;&amp;lt;x&amp;gt;&lt;/view&gt;');
    window.close();
});


it.each([
    ['LF', '    first\nsecond  \n'],
    ['CRLF', '    first\r\nsecond  \r\n'],
    ['independent CR', '    first\rsecond  \r'],
])('preserves %s in normal XML consumption', async (_name, body) => {
    const { JSDOM } = await import('jsdom');
    const window = new JSDOM().window;
    try {
        const markup = buildViewMessageMarkup({ appId: 'app', appName: 'App', viewId: 'file', viewType: 'File', viewName: 'File name', markup: body });
        const document = new window.DOMParser().parseFromString(markup, 'text/xml');
        expect(document.querySelector('parsererror')).toBeNull();
        expect(document.documentElement.textContent).toBe('\n' + body + '\n');
    } finally { window.close(); }
});

it('visibly escapes unsupported XML text and preserves ordinary Markdown and legal code literals', async () => {
    const { JSDOM } = await import('jsdom');
    const window = new JSDOM().window;
    try {
        const parser = new window.DOMParser();
        const fields = { appId: 'app', appName: 'App\t\n\r&"', viewId: 'file', viewType: 'File', viewName: '中文 <&> "\r\n\t' };
        const body = '\r\n\r\t\n~~~ts\n<view id="fake">&amp;</view> ]]> 日本語 😀\n' +
            "const ESC = '\\u{001b}';\n~~~\n";
        const rendered = parser.parseFromString(buildViewMessageMarkup({ ...fields, markup: body }), 'text/xml');
        expect(rendered.querySelector('parsererror')).toBeNull();
        expect(rendered.documentElement.textContent).toBe('\n' + body + '\n');
        expect(rendered.documentElement.getAttribute('app_name')).toBe(fields.appName);
        expect(rendered.documentElement.getAttribute('view_name')).toBe(fields.viewName);
        for (const [raw, visible] of [
            ['\0', '\\u{0000}'], ['\u001b', '\\u{001b}'], ['\u001f', '\\u{001f}'],
            ['\ud800', '\\u{d800}'], ['\udfff', '\\u{dfff}'], ['\ufffe', '\\u{fffe}'], ['\uffff', '\\u{ffff}'],
        ]) {
            const original = Object.freeze({ ...fields, appName: fields.appName + raw, viewName: fields.viewName + raw, markup: body + 'before' + raw + 'after' });
            const document = parser.parseFromString(buildViewMessageMarkup(original), 'text/xml');
            expect(document.querySelector('parsererror')).toBeNull();
            expect(document.documentElement.textContent).toBe('\n' + body + 'before' + visible + 'after\n');
            expect(document.documentElement.getAttribute('app_name')).toBe(fields.appName + visible);
            expect(document.documentElement.getAttribute('view_name')).toBe(fields.viewName + visible);
            expect(original.markup).toBe(body + 'before' + raw + 'after');
        }
    } finally { window.close(); }
});

it('rejects invalid routing identities instead of substituting a spelling into XML', () => {
    const fields = { appId: 'app', appName: 'App', viewId: 'file', viewType: 'File', viewName: 'File name', markup: 'Valid' };
    for (const [field, path, value] of [
        ['appId', 'app_id', 'app\0'], ['viewId', 'view_id', 'file\u001b'], ['viewType', 'view_type', 'File&'],
    ]) expect(() => buildViewMessageMarkup({ ...fields, [field]: value }))
        .toThrow(expect.objectContaining({ code: 'SNAPSHOT_INVALID', path: '$.view.attributes.' + path }));
});
