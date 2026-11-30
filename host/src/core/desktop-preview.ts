import type { AppDiscoveryInfo, IDesktop } from '@aotui/runtime';

export interface DesktopPreviewView {
    readonly id: string;
    readonly name: string;
    readonly content: string;
}

export interface DesktopPreviewApp {
    readonly installationId: string;
    readonly name: string;
    readonly status: AppDiscoveryInfo['status'];
    readonly views: readonly DesktopPreviewView[];
}

export interface DesktopPreview {
    readonly applications: readonly DesktopPreviewApp[];
    readonly diagnostics: readonly string[];
}

export async function readDesktopPreview(desktop: IDesktop): Promise<DesktopPreview> {
    const applications: DesktopPreviewApp[] = [];
    const diagnostics: string[] = [];
    for (const { installationId, appId, instanceId, name, status, issue } of desktop.listApps()) {
        const views: DesktopPreviewView[] = [];
        if (status === 'running') {
            try {
                const access = desktop.getRunningApp(appId, instanceId);
                const preview = access.status === 'ready' ? await access.app.preview() : access;
                if (preview.status === 'previewed') {
                    for (const { id, name, body } of preview.views) views.push({ id, name, content: body });
                } else {
                    const { code, message, path } = preview.issue;
                    diagnostics.push(`${name}: ${code}: ${message}${path ? ` (at ${path})` : ''}`);
                }
            } catch {
                diagnostics.push(`${name}: App projection unavailable.`);
            }
        } else if (issue) {
            diagnostics.push(`${name}: ${issue.code}: ${issue.message}${issue.path ? ` (at ${issue.path})` : ''}`);
        }
        applications.push({ installationId, name, status, views });
    }
    return { applications, diagnostics };
}
