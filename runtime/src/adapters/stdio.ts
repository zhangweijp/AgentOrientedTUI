import type { AppID, CloseReport, IDesktop, RunningApp, Turn, ViewGrant } from '../index.js';
import type { StdioOptions } from '../stdio-api.js';
import { runStdioConnection, type StandardStdio } from '../stdio-bridge.js';
import { error, maxRequestBytes, only, optionalBoolean, optionalText, record, strings, text, waitOptions,
    type RecordValue } from '../transport/stdio-request.js';
import { projectDesktop, type DesktopCapability, type PresentationAdoption, type ToolEntrance,
    type ViewPresentation } from './desktop-presentation.js';
import { DESKTOP_TOOL_NAMES } from './public-tool-name.js';
import { adoptPresentation, type WindowState } from './standard-invocation.js';

function present(desktop: IDesktop, turn: Turn<RunningApp>, id: string, params: RecordValue) {
    only(params, ['turnId', 'apps', 'catalog', 'capabilities', 'entrances', 'compact', 'includeInstruction', 'excludedTools']);
    if (!Array.isArray(params.apps)) error('INVALID_REQUEST', 'Provide apps as an array.');
    const caps = strings(params.capabilities, 'capabilities').map(key => {
        if (!Object.hasOwn(DESKTOP_TOOL_NAMES, key)) error('INVALID_REQUEST', 'Unknown Desktop capability.');
        return key as DesktopCapability;
    });
    const selected = params.apps.map((value: unknown, index) => {
        const item = record(value, 'an App layout');
        only(item, ['appId', 'instanceId', 'views', 'viewGrants'], 'TURN_SELECTION_INVALID', `$.apps[${index}]`);
        const appId = text(item, 'appId') as AppID, instanceId = text(item, 'instanceId');
        const layout = new Map<string, ViewPresentation>();
        if (!Array.isArray(item.views)) error('INVALID_REQUEST', 'Provide a views layout array.');
        for (const value of item.views) {
            const view = record(value, 'a View layout');
            const id = text(view, 'viewInstanceId');
            if (layout.has(id)) error('INVALID_REQUEST', 'Choose each original opening once.');
            switch (view.kind) {
                case 'body': case 'omitted':
                    only(view, ['viewInstanceId', 'kind']);
                    layout.set(id, { kind: view.kind });
                    break;
                case 'hint': {
                    only(view, ['viewInstanceId', 'kind', 'text']);
                    const text = optionalText(view, 'text');
                    layout.set(id, { kind: 'hint', ...(text === undefined ? {} : { text }) });
                    break;
                }
                case 'collapsed': {
                    only(view, ['viewInstanceId', 'kind', 'note']);
                    const note = optionalText(view, 'note');
                    layout.set(id, { kind: 'collapsed', ...(note === undefined ? {} : { note }) });
                    break;
                }
                default: error('INVALID_REQUEST', 'Choose body, hint, collapsed or omitted.');
            }
        }
        return { appId, instanceId, layout, viewGrants: item.viewGrants as readonly ViewGrant[] | undefined };
    });
    const installed = new Map(desktop.listApps().map(app => [app.installationId, app]));
    if (!Array.isArray(params.catalog)) error('INVALID_REQUEST', 'Provide catalog as an array.');
    const catalog = params.catalog.map((value, index) => {
        const item = record(value, 'an App catalog entry');
        const path = '$.catalog[' + index + ']';
        only(item, ['installationId', 'registrationId', 'collapsed', 'note'], 'TURN_SELECTION_INVALID', path);
        const installationId = text(item, 'installationId');
        const app = installed.get(installationId);
        if (!app || app.registrationId !== item.registrationId)
            error('TURN_SELECTION_INVALID', 'Choose the original registration from the observed catalog.', path + '.registrationId');
        const collapsed = optionalBoolean(item, 'collapsed');
        return { app, expanded: collapsed === undefined ? undefined : !collapsed, note: optionalText(item, 'note') };
    });
    const result = projectDesktop({ turn, apps: selected, catalog, capabilities: caps,
        entrances: params.entrances as readonly ToolEntrance[] | undefined,
        compact: optionalBoolean(params, 'compact') === true, includeInstruction: optionalBoolean(params, 'includeInstruction'),
        excludedTools: params.excludedTools as Parameters<typeof projectDesktop>[0]['excludedTools'] });
    if (result.status === 'rejected') return { status: 'rejected', issues: result.issues, systemIssues: result.systemIssues };
    const adoption = { turnId: id, ...result.adoption };
    // Reserve the bridge fields for a subsequent adoption request before returning the candidate.
    if (Buffer.byteLength(JSON.stringify({ id: 0, method: 'adoptTurn', params: { turnId: id, presentation: adoption } })) > maxRequestBytes)
        return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID', message: 'The candidate exceeds the stdio adoption request limit.' } };
    return { status: 'ready', views: result.views, desktop: result.desktop,
        ...(result.instruction === undefined ? {} : { instruction: result.instruction }), adoption,
        ptcTools: result.ptcTools, refs: result.refs,
        tools: result.tools.map(({ name, description, inputSchema: schema, route }) => ({
            name, description, schema, ...route,
        })), issues: result.issues, systemIssues: result.systemIssues };
}

const standard: StandardStdio = {
    openToolName: DESKTOP_TOOL_NAMES.open,
    present,
    adopt(desktop, turn, id, input) {
        const { turnId, ...adoption } = record(input, 'presentation');
        if (turnId !== id) return { status: 'rejected', issue: { code: 'TURN_SELECTION_INVALID',
            message: 'The presentation belongs to another turn.', path: '$.presentation.turnId' } };
        const result = adoptPresentation(desktop, turn, { status: 'ready', turn,
            adoption: adoption as unknown as PresentationAdoption });
        if (result.status === 'rejected') return result;
        return { status: 'adopted', cleanupIssues: result.cleanupIssues, async invokeNative(params, signal) {
            const invoked = await result.invokeNative(text(params, 'name'), params.args, text(params, 'callId'), {
                ...waitOptions(params), signal, windowState: params.windowState as WindowState | undefined,
            });
            if (invoked.kind !== 'openApp') return invoked;
            const { appId, instanceId } = invoked.result;
            return { kind: 'openApp', result: { app: instanceId, appId, instanceId } };
        } };
    },
};

/** Serve a dedicated Runtime with the official Desktop presentation. */
export function runStandardStdio(options: StdioOptions): Promise<CloseReport> {
    return runStdioConnection(options, standard);
}
