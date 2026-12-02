import { isInstanceName, isToolName, isViewTypeName, SnapshotDataError } from '@aotui/core';

const unavailableInXml = /[^\t\n\r -\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu;

/** Preserve legal spellings and display otherwise unrepresentable characters. */
export function diagnosticXmlText(value: string): string {
    return value.replace(unavailableInXml, char => '\\u{' + char.charCodeAt(0).toString(16).padStart(4, '0') + '}');
}
const xmlEntities: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\r': '&#13;' };

export function escapeXmlText(value: string): string {
    return diagnosticXmlText(value).replace(/[&<>\r]/g, char => xmlEntities[char]!);
}

export function collapsedWindowText(note: string): string {
    return note ? 'Collapsed · Agent note\n\n' + note : 'Collapsed';
}

/** Wrap the App's raw Markdown body once. */
export function buildViewMessageMarkup(view: {
    appId: string;
    appName: string;
    viewId: string;
    viewType: string;
    markup: string;
    tools?: readonly string[];
}): string {
    const { appId, viewId, viewType } = view;
    for (const [field, valid] of [
        ['view_id', isInstanceName(viewId)], ['view_type', isViewTypeName(viewType)], ['app_id', isInstanceName(appId)],
    ]) {
        if (!valid) throw new SnapshotDataError('SNAPSHOT_INVALID', '$.view.attributes.' + field, 'Invalid View routing identity.');
    }
    if (view.tools?.some(name => !isToolName(name)))
        throw new SnapshotDataError('SNAPSHOT_INVALID', '$.view.attributes.tools', 'Invalid View Tool name.');
    const appName = escapeXmlText(view.appName).replace(/"/g, '&quot;').replace(/[\n\t]/g, char => `&#${char.charCodeAt(0)};`);
    const tools = view.tools === undefined ? '' : ` tools="${view.tools.join(',')}"`;
    return `<view view_id="${viewId}" view_type="${viewType}" app_id="${appId}" app_name="${appName}"${tools}>\n${escapeXmlText(view.markup)}\n</view>`;
}
