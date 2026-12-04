import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AOTUIError, readAppManifest, type AppID, type AppLaunchConfig, type IDesktop, type Issue, type RegisterAppOptions } from '@aotui/runtime';
import { Config, type TuiInfo } from '../config/config.js';
import { installNpmPackage } from './npm-installer.js';
import { parseInstallSource } from './sources.js';

export interface AppConfigEntry {
    source: string;
    enabled: boolean;
    autoStart?: boolean;
    installedAt?: string;
    originalSource?: string;
    catalogRevision?: string;
    distribution?: {
        type: 'local' | 'npm';
        packageName?: string;
        requested?: string;
        resolvedVersion?: string;
        installRoot?: string;
        installedPath?: string;
        installedAt?: string;
        [key: string]: unknown;
    };
}

export interface AppCatalogEntry extends AppConfigEntry {
    name: string;
}

export interface InstallAppOptions {
    force?: boolean;
    autoStart?: boolean;
    enabled?: boolean;
}

export interface InstallAppResult {
    name: string;
    source: string;
    originalSource: string;
    distributionType: 'local' | 'npm';
}

type AppSelection = {
    entries?: readonly AppCatalogEntry[];
    name?: string;
};

type AppInstallOptions = Pick<RegisterAppOptions, 'toolsEnabled'> & AppSelection & {
    dynamicConfig?: AppLaunchConfig;
    startAll?: boolean;
    expectedEntry?: AppConfigEntry;
};

export interface AppCatalogFailure {
    readonly name: string;
    readonly status: 'failed';
    readonly phase: 'discovery' | 'install' | 'register';
    readonly issue: { readonly code: string; readonly message: string; readonly path?: string };
    readonly installationId?: string;
    readonly registrationId?: string;
    readonly appId?: AppID;
}

export type AppDiscoveryResult =
    | Readonly<{ name: string; entry: AppConfigEntry; status: 'loaded' | 'disabled' }>
    | AppCatalogFailure;
export type AppInstallResult = Readonly<{ name: string; installationId: string; registrationId: string } & (
    { status: 'installed'; appId: AppID } | { status: 'registered' }
)> | AppCatalogFailure;

export type DesktopInstallResult = InstallAppResult & Readonly<{
    registration: AppInstallResult | Readonly<{ status: 'disabled' }>;
}>;

export interface RemoveAppResult {
    readonly name: string;
    readonly files: 'local-source-retained' | 'shared-cache-retained';
}

export type DesktopUninstallResult = Readonly<{ name: string; registrationId: string } & (
    | { status: 'uninstalled'; catalog: 'removed' | 'already-removed'; files: RemoveAppResult['files'] }
    | { status: 'failed'; unregistered: boolean; issue: Issue }
)>;

type CatalogRegistration = Readonly<{ registrationId: string; entry: AppConfigEntry }>;

const distributionFields = ['packageName', 'requested', 'resolvedVersion', 'installRoot', 'installedPath', 'installedAt'];

function readEntry(name: string, value: unknown): AppConfigEntry {
    const invalid = (field: string, reason: string) =>
        new AOTUIError('CONFIG_INVALID', { path: 'apps.' + name + field, reason });
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw invalid('', 'Provide an App configuration object');
    }
    const entry = value as Record<string, unknown>;
    if (typeof entry.source !== 'string' || !entry.source.trim() || typeof entry.enabled !== 'boolean') {
        throw invalid('', 'Provide a nonempty source and a boolean enabled for this App');
    }
    if (entry.autoStart !== undefined && typeof entry.autoStart !== 'boolean') {
        throw invalid('.autoStart', 'Expected a boolean');
    }
    for (const field of ['installedAt', 'originalSource', 'catalogRevision']) {
        if (entry[field] !== undefined && typeof entry[field] !== 'string') {
            throw invalid('.' + field, 'Expected a string');
        }
    }
    if (entry.distribution !== undefined) {
        const dist = entry.distribution as Record<string, unknown> | null;
        if (!dist || typeof dist !== 'object' || Array.isArray(dist)
            || (dist.type !== 'local' && dist.type !== 'npm')) {
            throw invalid('.distribution', 'Provide a local or npm distribution object');
        }
        for (const field of distributionFields) {
            if (dist[field] !== undefined && typeof dist[field] !== 'string') {
                throw invalid('.distribution.' + field, 'Expected a string');
            }
        }
    }
    return value as AppConfigEntry;
}

function localAppPath(source: string): string {
    if (!source.startsWith('local:') || !source.slice(6).trim()) {
        throw new AOTUIError('CONFIG_NOT_SUPPORTED', { feature: 'Configured sources must resolve to a local installed package' });
    }
    return path.resolve(source.slice(6));
}

function sameInstallation(current: AppConfigEntry, expected: AppConfigEntry): boolean {
    return current.catalogRevision === expected.catalogRevision && current.source === expected.source &&
        current.originalSource === expected.originalSource && current.installedAt === expected.installedAt &&
        current.distribution?.installRoot === expected.distribution?.installRoot;
}

function changedInstallation(name: string, filename: string) {
    return Object.assign(new Error(`Installation "${name}" changed in ${filename}. Refresh the catalog and retry.`),
        { code: 'CONFIG_CONFLICT', path: filename });
}

function retainedFiles(entry: Partial<AppConfigEntry> | null): RemoveAppResult['files'] {
    return entry?.distribution?.type === 'npm' ? 'shared-cache-retained' : 'local-source-retained';
}

function failedApp(name: string, phase: AppCatalogFailure['phase'], error: unknown, fallbackPath?: string): AppCatalogFailure {
    const own = (value: unknown, key: string): unknown => {
        if (typeof value !== 'object' || value === null) return;
        try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return; }
    };
    const text = (value: unknown, max: number) => typeof value === 'string' && value.length
        ? value.slice(0, max).replace(/[\u0000-\u001f\u007f]/g, ' ') : undefined;
    let code = 'APP_INSTALL_FAILED', message = 'Check the App package and rebuild with the matching SDK.';
    let path = text(fallbackPath, 512);
    for (let depth = 0; error && depth < 8; depth++, error = own(error, 'cause')) {
        const context = own(error, 'context');
        code = text(own(error, 'code'), 128) ?? code;
        message = text(own(context, 'reason'), 2048) ?? text(own(error, 'message'), 2048) ?? message;
        path = text(own(error, 'path'), 512) ?? text(own(context, 'path'), 512) ?? path;
    }
    return { name, phase, status: 'failed', issue: { code, message, ...(path === undefined ? {} : { path }) } };
}

/** Agentina's installed applications and their launch policy. Reads always use the product file. */
export class AppCatalog {
    private readonly registrations = new WeakMap<IDesktop, Map<string, CatalogRegistration>>();

    constructor(private readonly options?: { configPath?: string }) {}

    getConfig() {
        return Config.getTuiConfig(this.options?.configPath);
    }

    async getEntries(configured?: readonly AppCatalogEntry[]): Promise<Record<string, AppConfigEntry>> {
        const entries: [string, AppConfigEntry][] = [];
        for await (const item of this.entries({ entries: configured })) {
            if ('status' in item) console.warn(`[AppCatalog] Invalid entry ${item.name}`, item.issue);
            else entries.push([item.name, item.entry]);
        }
        return Object.fromEntries(entries);
    }

    async getEntry(name: string): Promise<AppConfigEntry> {
        const { apps = {} } = await this.getConfig();
        if (!Object.hasOwn(apps, name)) throw new AOTUIError('APP_NOT_FOUND', { appId: name });
        return readEntry(name, apps[name]);
    }

    private async *entries(selection?: AppSelection): AsyncGenerator<
        { name: string; entry: AppConfigEntry } | AppCatalogFailure
    > {
        const explicit = selection?.entries;
        const entries = explicit ? Array.from(explicit, (entry, index) => ({
            name: entry && Object.getOwnPropertyDescriptor(entry, 'name')?.value,
            path: `apps[${index}].name`, value: entry,
        })) : Object.entries((await this.getConfig()).apps ?? {}).map(([name, value]) => ({ name, path: 'apps.' + name, value }));
        const seen = new Set<string>();
        for (const item of entries) {
            const { name, path: entryPath, value } = item;
            if (selection?.name !== undefined && selection.name !== name) continue;
            try {
                if (typeof name !== 'string' || !name.trim() || name !== name.trim()) {
                    throw new AOTUIError('CONFIG_INVALID', { path: entryPath, reason: 'Provide a nonempty installation ID without surrounding whitespace' });
                }
                if (seen.has(name)) throw new AOTUIError('APP_ALREADY_REGISTERED', { appName: name, path: entryPath });
                seen.add(name);
                yield { name, entry: readEntry(name, value) };
            } catch (error) {
                yield failedApp(typeof name === 'string' ? name : entryPath, 'discovery', error, entryPath);
            }
        }
        if (selection?.name !== undefined && !seen.has(selection.name)) {
            const name = selection.name;
            yield failedApp(name, 'discovery', new AOTUIError('APP_NOT_FOUND', { appId: name }), 'apps.' + name);
        }
    }

    async discover(entries?: readonly AppCatalogEntry[]): Promise<AppDiscoveryResult[]> {
        const results: AppDiscoveryResult[] = [];
        for await (const item of this.entries({ entries })) {
            if ('status' in item) {
                results.push(item);
                continue;
            }
            const { name, entry } = item;
            if (!entry.enabled) {
                results.push({ name, entry, status: 'disabled' });
                continue;
            }
            try {
                await readAppManifest(localAppPath(entry.source));
                results.push({ name, entry, status: 'loaded' });
            } catch (error) {
                results.push(failedApp(name, 'discovery', error, 'apps.' + name + '.source'));
            }
        }
        return results;
    }

    async installAll(desktop: IDesktop, options?: AppInstallOptions): Promise<AppInstallResult[]> {
        const config = { ...options?.dynamicConfig };
        if (config.AOTUI_DATA_DIR === undefined) {
            config.AOTUI_DATA_DIR = process.env.AOTUI_DATA_DIR || path.join(os.homedir(), '.aotui', 'data');
        }
        const prepared: (AppCatalogFailure | { name: string; entry: AppConfigEntry; registration: RegisterAppOptions })[] = [];
        for await (const item of this.entries(options)) {
            if ('status' in item) {
                prepared.push(item);
                continue;
            }
            const { name, entry } = item;
            try {
                if (options?.expectedEntry && !sameInstallation(entry, options.expectedEntry))
                    throw changedInstallation(name, 'apps.' + name);
                if (!entry.enabled) continue;
                const { metadata: { app_name, ...metadata }, modulePath } = await readAppManifest(localAppPath(entry.source));
                prepared.push({ name, entry, registration: { installationId: name, name: app_name, ...metadata, modulePath, config,
                    ...(options?.toolsEnabled === undefined ? {} : { toolsEnabled: options.toolsEnabled }) } });
            } catch (error) {
                prepared.push(failedApp(name, 'discovery', error, 'apps.' + name + '.source'));
            }
        }

        const register = (current?: TuiInfo, filename = 'apps') => {
            const registered = prepared.map(item => {
                if ('status' in item) return item;
                const { name, entry, registration } = item;
                try {
                    if (current) {
                        const apps = current.apps ?? {};
                        const latest = Object.hasOwn(apps, name) ? readEntry(name, apps[name]) : undefined;
                        if (!latest || !sameInstallation(latest, entry) || !latest.enabled || latest.autoStart !== entry.autoStart)
                            throw changedInstallation(name, filename);
                    }
                    desktop.registerApp(registration);
                    return { name, entry };
                } catch (error) {
                    return failedApp(name, 'register', error);
                }
            });
            const catalog = new Map(desktop.listApps().map(app => [app.installationId, app.registrationId]));
            return registered.map(item => {
                if ('status' in item) return item;
                const registrationId = catalog.get(item.name);
                if (!registrationId) return failedApp(item.name, 'register', changedInstallation(item.name, filename));
                if (current) {
                    let owned = this.registrations.get(desktop);
                    if (!owned) this.registrations.set(desktop, owned = new Map());
                    owned.set(item.name, { registrationId, entry: item.entry });
                }
                return { ...item, registrationId };
            });
        };
        const registered = options?.entries || !prepared.some(item => !('status' in item))
            ? register() : await Config.withCurrentTuiConfig(register, this.options?.configPath);
        const results: AppInstallResult[] = [];
        for (const item of registered) {
            if ('status' in item) {
                results.push(item);
                continue;
            }
            const { name, entry, registrationId } = item;
            const identity = { name, installationId: name, registrationId };
            try {
                if (options?.startAll || (entry.autoStart ?? true)) {
                    const { appId } = await desktop.openApp(name, { registrationId });
                    results.push({ ...identity, status: 'installed', appId });
                } else {
                    results.push({ ...identity, status: 'registered' });
                }
            } catch (error) {
                const app = desktop.listApps().find(app => app.registrationId === registrationId);
                results.push({ ...failedApp(name, 'install', error), ...identity, ...(app?.appId ? { appId: app.appId } : {}) });
            }
        }
        return results;
    }

    async install(source: string, options?: InstallAppOptions): Promise<InstallAppResult> {
        return (await this.installSource(source, options)).result;
    }

    async installOnDesktop(desktop: IDesktop, source: string, dynamicConfig?: AppLaunchConfig,
        options?: InstallAppOptions): Promise<DesktopInstallResult> {
        const { entry, result } = await this.installSource(source, options);
        try {
            const [registration] = await this.installAll(desktop, { name: result.name, expectedEntry: entry, dynamicConfig });
            return { ...result, registration: registration ?? { status: 'disabled' } };
        } catch (error) {
            return { ...result, registration: failedApp(result.name, 'register', error) };
        }
    }

    async update(name: string): Promise<InstallAppResult> {
        const entry = await this.getEntry(name);
        if (!entry.originalSource?.startsWith('npm:')) {
            throw new Error(`App "${name}" is not installed from npm and cannot be updated yet`);
        }
        return (await this.installSource(entry.originalSource, { force: true }, { name, entry })).result;
    }

    private async installSource(input: string, options?: InstallAppOptions, update?: { name: string; entry: AppConfigEntry }): Promise<{ result: InstallAppResult; entry: AppConfigEntry }> {
        const source = parseInstallSource(input);
        const startingApps = update ? {} : (await this.getConfig()).apps ?? {};
        const npm = source.kind === 'npm' ? await installNpmPackage(source.packageSpec) : undefined;
        try {
            const localSource = npm?.localSource ?? source.source;
            const localPath = localAppPath(localSource);
            const manifest = await readAppManifest(localPath);
            const name = update?.name ?? manifest.metadata.app_name;
            const existed = update !== undefined || Object.hasOwn(startingApps, name);
            const expected = update?.entry ?? (existed ? startingApps[name] as Partial<AppConfigEntry> | null : undefined);
            return await Config.updateTuiConfig((config, filename) => {
                const apps = config.apps ?? {};
                const exists = Object.hasOwn(apps, name);
                const previous = exists ? apps[name] as Partial<AppConfigEntry> | null : undefined;
                if (exists && !options?.force) {
                    throw new AOTUIError('APP_ALREADY_REGISTERED', { appName: name, reason: 'Use --force to replace the installation' });
                }
                if (options?.force && (existed !== exists || previous?.source !== expected?.source ||
                    previous?.originalSource !== expected?.originalSource || previous?.installedAt !== expected?.installedAt ||
                    previous?.catalogRevision !== expected?.catalogRevision)) {
                    throw changedInstallation(name, filename);
                }
                const installedAt = new Date().toISOString();
                const distribution: AppConfigEntry['distribution'] = npm ? {
                    ...previous?.distribution, type: 'npm', packageName: npm.packageName, requested: npm.packageSpec,
                    resolvedVersion: npm.resolvedVersion ?? undefined, installRoot: npm.installRoot,
                    installedPath: npm.installedPath, installedAt,
                } : { type: 'local', installedPath: localPath, installedAt };
                const entry: AppConfigEntry = {
                    ...previous, source: localSource, originalSource: source.source, distribution, installedAt,
                    catalogRevision: randomUUID(),
                    enabled: options?.enabled ?? (typeof previous?.enabled === 'boolean' ? previous.enabled : true),
                    autoStart: options?.autoStart ?? (typeof previous?.autoStart === 'boolean' ? previous.autoStart : true),
                };
                config.apps = { ...apps, [name]: entry };
                return { result: { name, source: localSource, originalSource: source.source, distributionType: source.kind }, entry };
            }, this.options?.configPath);
        } catch (error) {
            if (npm) await npm.discardUnpublishedWorkspace().catch(cause => console.warn(`Could not remove unpublished npm workspace ${npm.installRoot}`, cause));
            throw error;
        }
    }

    setEnabled(name: string, enabled: boolean): Promise<void> {
        return this.setFlag(name, 'enabled', enabled);
    }

    setAutoStart(name: string, autoStart: boolean): Promise<void> {
        return this.setFlag(name, 'autoStart', autoStart);
    }

    private setFlag(name: string, flag: 'enabled' | 'autoStart', value: boolean): Promise<void> {
        return Config.updateTuiConfig(config => {
            const apps = config.apps ?? {};
            if (!Object.hasOwn(apps, name)) throw new AOTUIError('APP_NOT_FOUND', { appId: name });
            config.apps = { ...apps, [name]: { ...readEntry(name, apps[name]), [flag]: value } };
        }, this.options?.configPath);
    }

    remove(name: string): Promise<RemoveAppResult> {
        return Config.updateTuiConfig(config => {
            const apps = config.apps ?? {};
            if (!Object.hasOwn(apps, name)) throw new AOTUIError('APP_NOT_FOUND', { appId: name });
            const files = retainedFiles(apps[name] as Partial<AppConfigEntry> | null);
            delete apps[name];
            return { name, files };
        }, this.options?.configPath);
    }

    async uninstallFromDesktop(desktop: IDesktop, name: string, registrationId: string): Promise<DesktopUninstallResult> {
        const owned = this.registrations.get(desktop);
        const original = owned?.get(name);
        const identity = { name, registrationId };
        let unregistered = false;
        try {
            const result = await Config.updateTuiConfig((config, filename) => {
                if (!original || original.registrationId !== registrationId || owned?.get(name) !== original)
                    throw changedInstallation(name, filename);
                if (desktop.isClosing) throw new AOTUIError('DESKTOP_DISPOSED', { desktopId: desktop.id });
                const apps = config.apps ?? {};
                const current = Object.hasOwn(apps, name) ? readEntry(name, apps[name]) : undefined;
                const registered = desktop.listApps().find(app => app.installationId === name);
                if (registered && registered.registrationId !== registrationId)
                    throw changedInstallation(name, filename);
                if (registered) desktop.unregisterApp(name);
                unregistered = true;
                if (current && !sameInstallation(current, original.entry)) throw changedInstallation(name, filename);
                delete apps[name];
                return { ...identity, status: 'uninstalled' as const, catalog: current ? 'removed' as const : 'already-removed' as const,
                    files: retainedFiles(original.entry) };
            }, this.options?.configPath);
            if (owned?.get(name) === original) owned?.delete(name);
            return result;
        } catch (error) {
            const issue = failedApp(name, 'register', error).issue;
            const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : issue.code;
            return { ...identity, status: 'failed', unregistered, issue: { ...issue, code } };
        }
    }
}
