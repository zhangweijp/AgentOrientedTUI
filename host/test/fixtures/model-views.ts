import assert from 'node:assert/strict';

const envelope = /^<view view_id="([A-Za-z0-9_]+)" view_type="([A-Za-z0-9_]+)" view_name="[^"]*" app_id="([A-Za-z0-9_]+)" app_name="([A-Za-z0-9_]+)"(?: tools="(?:[A-Za-z0-9_]+(?:,[A-Za-z0-9_]+)*)?")?>\n/;
const viewBlocks = /<view\b[^>]*>[\s\S]*?<\/view>/g;

export function modelViews<Message extends { role: string; content: unknown }>(messages: readonly Message[]) {
    return messages.flatMap(message => {
        if (typeof message.content !== 'string') return [];
        const blocks = message.content.startsWith('<view ')
            ? [message.content]
            : message.content.startsWith('<aotui_projection>\n') && message.content.endsWith('\n</aotui_projection>')
                ? [...message.content.matchAll(viewBlocks)].map(match => match[0])
                : [];
        if (blocks.length === 0) return [];
        assert.equal(message.role, 'user');
        return blocks.map(markup => {
            const identity = envelope.exec(markup);
            assert.ok(identity && markup.endsWith('\n</view>'), 'Expected a View envelope with its public identity');
            assert.equal(markup.match(/<view\b/g)?.length, 1);
            const [, id, type, appId, appName] = identity;
            return { id, type, appId, appName, markup, message };
        });
    });
}
