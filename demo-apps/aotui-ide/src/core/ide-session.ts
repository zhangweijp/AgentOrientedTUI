import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolResult } from '@aotui/sdk';
import { readObservedFile, directoryIdentity, checkedPath, inside, type ObservedFile } from './versioned-file-write.js';
import { createFileWithParents, replaceObservedFile, deleteObservedFile, renameObservedFile } from './observed-file-actions.js';
import { applyEditReplacement } from './file-system-service.js';
import { createWorkspaceFileCreator, mapWorkspaceFileCreationResult, type WorkspaceFileCreator } from './conditional-file-create.js';
import { IDEHistory } from './ide-history.js';
import { IDESessionStore, type SessionData } from './ide-session-store.js';
import { ScopedLSP, type LSPQuery } from './scoped-lsp.js';
import { ScopedSearch } from './scoped-search.js';
import { boundedJSON, closeDirectory, IDEError, nextVersion, requireIDE } from './ide-errors.js';
import { initialLoadedDiagnostics, transitionLoadedDiagnostics, type LoadedDiagnosticsState } from '../tui/loaded-diagnostics.js';
import { mergeWorkspaceFolders } from '../tui/workspace-folders.js';

export type IDEProjectionState = Pick<IDESession, 'files' | 'search' | 'roots' | 'unavailableRoots' | 'trees' | 'warnings'>;
export interface IDEFile { key: string; observed: ObservedFile; offset: number; limit: number; page: string;
    diagnostics: LoadedDiagnosticsState; panels: Record<string, unknown> }
export type LoadedFileTarget = Readonly<{ key: string; path: string; stamp: string }>;
export function loadedFileTarget({ key, observed }: IDEFile): LoadedFileTarget {
    return { key, path: observed.path, stamp: observed.stamp };
}
export const fileViewName = (filePath: string) => 'File: ' + filePath;
type Root = { path: string; identity: string; creator: WorkspaceFileCreator };
export interface IDEOptions { sessionKey: string; sessionPath?: string; historyPath: string; projectPath?: string }
const fail = (error: IDEError): ToolResult => ({
    success: false, error: { code: error.code, message: error.message },
    ...(error.details ? { data: error.details } : {}),
});
const success = (data: NonNullable<ToolResult['data']> = {}): ToolResult => ({ success: true, data });
export const diskProjectionWarning = 'Disk effect completed; view synchronization did not complete';
const textPath = (input: unknown): string => {
    requireIDE(typeof input === 'string' && input.length > 0 && !input.includes('\0') && Buffer.byteLength(input) <= 4096 && path.isAbsolute(input), 'IDE_PATH_INVALID');
    return path.resolve(input);
};
function list(input: unknown): string[] {
    requireIDE(Array.isArray(input) && input.length <= 64, 'IDE_INPUT_CAPACITY'); return input.map(textPath);
}
export function filePage(content: string, offset = 0, limit = 2000): string {
    requireIDE(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit >= 1 && limit <= 2000, 'IDE_RANGE_INVALID');
    const lines = content.split('\n'), end = Math.min(offset + limit, lines.length);
    const body = lines.slice(offset, end).map((line, index) => `${String(offset + index + 1).padStart(5, '0')}| ${line}`).join('\n');
    const page = `${body}\n\n${end > offset ? `Showing lines ${offset + 1}-${end}` : 'No lines in requested range'} of ${lines.length}`;
    requireIDE(Buffer.byteLength(page) <= 256 * 1024, 'IDE_PAGE_TOO_LARGE'); return page;
}

/** Owns workspace choices and decides when to store them. */
export class IDESession {
    live = true;
    ready = false;
    error: string | null = null;
    workspaceVersion = 1;
    roots: Root[] = [];
    unavailableRoots: string[] = [];
    files = new Map<string, IDEFile>();
    expanded: string[] = [];
    trees = new Map<string, string>();
    search: { incarnation: number; query: string; paths: string[] } | null = null;
    lastBatch: unknown = null;
    warnings: string[] = [];
    readonly lsp = new ScopedLSP();
    readonly searchWorker = new ScopedSearch();
    readonly history: IDEHistory;
    readonly sessionStore: IDESessionStore;
    private sequence = 0;
    private searchSequence = 0;
    private lastQueuedSerialized?: string;
    private lastSavedSerialized?: string;
    private latestDesiredSerialized?: string;
    private sessionSaveFailed = false;
    private sessionUncertain = false;
    private pending = new Set<Promise<unknown>>();
    private startup?: Promise<void>;
    private completion?: Promise<void>;
    private cleanupFailed = false;
    constructor(readonly options: IDEOptions, private changed: (next?: Partial<IDEProjectionState>) => void,
        private readonly readFileViewId?: (key: string) => string | undefined) {
        requireIDE(/^[a-zA-Z0-9_.-]{1,128}$/.test(options.sessionKey), 'IDE_SESSION_KEY_REQUIRED');
        this.history = new IDEHistory(options.historyPath);
        const sessionPath = options.sessionPath ?? path.join(path.dirname(options.historyPath), 'session.json');
        this.sessionStore = new IDESessionStore(sessionPath);
    }
    private current(): void { requireIDE(this.live, 'IDE_STOPPED'); }
    private track<T>(promise: Promise<T>): Promise<T> {
        this.pending.add(promise); void promise.finally(() => this.pending.delete(promise)).catch(() => {}); return promise;
    }
    private warn(code: string): void { if (!this.warnings.includes(code)) { this.warnings.push(code); if (this.warnings.length > 8) this.warnings.shift(); } }
    private publish(): boolean {
        if (!this.live) return false;
        try { this.changed(); return true; }
        catch { return false; }
    }
    private draw(next?: Partial<IDEProjectionState>): void {
        this.current();
        try { this.changed(next); }
        catch (error) {
            if (error instanceof IDEError) throw error;
            throw Object.defineProperty(new IDEError('IDE_PROJECTION_FAILED'), 'cause', { value: error });
        }
    }
    private async present(change: () => void): Promise<void> {
        this.current(); change(); this.draw();
    }
    private async openRecords(records: readonly IDEFile[], guard: () => void): Promise<void> {
        const files = new Map(this.files);
        let sequence = this.sequence;
        for (const record of records) {
            const key = files.get(record.observed.path)?.key ?? 'slot_' + (sequence = nextVersion(sequence));
            files.set(record.observed.path, key === record.key ? record : { ...record, key });
        }
        guard();
        this.draw({ files });
        this.files = files;
        this.sequence = sequence;
    }
    private workspaceFolders(): string[] { return [...new Set([...this.roots.map(root => root.path), ...this.unavailableRoots])]; }
    private unavailableWarnings(roots: string[]): string[] {
        const code = 'RESTORED_WORKSPACE_UNAVAILABLE';
        if (!roots.length) return this.warnings.filter(warning => warning !== code);
        return this.warnings.includes(code) ? this.warnings : [...this.warnings, code].slice(-8);
    }
    private setUnavailableRoots(roots: string[]): void {
        this.unavailableRoots = roots;
        this.warnings = this.unavailableWarnings(roots);
    }
    private persist(): void {
        const data: SessionData = {
            version: 1,
            workspaceFolders: this.workspaceFolders(),
            activeFiles: [...this.files.keys()],
            expandedDirs: this.expanded,
        };
        const serialized = JSON.stringify(data);
        this.latestDesiredSerialized = serialized;
        if (this.lastQueuedSerialized === serialized && !this.sessionSaveFailed) return;
        this.lastQueuedSerialized = serialized;
        const saved = this.sessionStore.save(data).then(
            () => {
                this.lastSavedSerialized = serialized;
                if (this.latestDesiredSerialized === serialized) this.sessionSaveFailed = false;
            },
            error => {
                if (error instanceof IDEError && error.effects === 'unknown') this.sessionUncertain = true;
                this.sessionSaveFailed = true;
                this.warn('SESSION_UPDATE_FAILED');
                this.publish();
            },
        );
        void this.track(saved);
    }
    private commitWorkspace(): void {
        this.current(); this.workspaceVersion = nextVersion(this.workspaceVersion); this.persist();
    }
    private async root(input: string): Promise<Root> {
        const candidate = textPath(input), canonical = await fs.realpath(candidate); this.current();
        const identity = await directoryIdentity(canonical); this.current();
        const handle = await fs.opendir(canonical); await closeDirectory(handle); this.current();
        let record: Root;
        const guard = () => { this.current(); requireIDE(this.roots.includes(record), 'WORKSPACE_REMOVED'); };
        const creator = await createWorkspaceFileCreator(canonical, guard); this.current();
        requireIDE(await directoryIdentity(canonical) === identity, 'WORKSPACE_ROOT_CHANGED'); this.current();
        record = { path: canonical, identity, creator: input => this.track((async () => {
            try { guard(); } catch { return { status: 'failed' as const, effects: 'none' as const, code: 'RESOURCE_SOURCE_STALE', message: 'Workspace source is no longer current' }; }
            const result = await creator(input);
            if (result.status === 'unknown') this.cleanupFailed = true;
            return result;
        })()) };
        return record;
    }
    private rootFor(file: string): Root {
        const root = this.roots.filter(root => inside(root.path, file)).sort((a, b) => b.path.length - a.path.length)[0];
        requireIDE(root, 'IDE_OUTSIDE_WORKSPACE'); return root;
    }
    private async observe(file: string, guard: () => void): Promise<ObservedFile> {
        const root = this.rootFor(file), result = await readObservedFile(root.path, file); guard();
        requireIDE(result.rootIdentity === root.identity, 'WORKSPACE_ROOT_CHANGED'); return result;
    }
    private record(observed: ObservedFile, offset: number, limit: number, previous?: IDEFile): IDEFile {
        const page = filePage(observed.content, offset, limit);
        return { key: previous?.key ?? '',
            observed, offset, limit, page, diagnostics: previous ? transitionLoadedDiagnostics(previous.diagnostics, observed.path, 'idle') : initialLoadedDiagnostics(observed.path), panels: {} };
    }
    private async readTree(roots: readonly Root[], expanded: readonly string[], guard: () => void): Promise<Map<string, string>> {
        const trees = new Map<string, string>(); let count = 0, bytes = 0, buffered = 0;
        const add = (lines: string[], line: string) => { requireIDE(++count <= 10000 && (bytes += Buffer.byteLength(line) + 1) <= 200 * 1024, 'IDE_TREE_CAPACITY'); lines.push(line); };
        const walk = async (root: Root, directory: string, prefix: string, lines: string[]): Promise<void> => {
            requireIDE(await directoryIdentity(root.path) === root.identity, 'WORKSPACE_ROOT_CHANGED'); guard();
            if (directory !== root.path) await checkedPath(root.path, path.join(directory, '__tree_probe__'));
            const handle = await fs.opendir(directory);
            const entries = [];
            try {
                guard();
                for (let entry; (entry = await handle.read()) !== null;) {
                    guard();
                    if (['node_modules', '.git', 'dist', 'build', '.next', '.turbo', 'coverage'].includes(entry.name)) continue;
                    requireIDE(count + ++buffered <= 10000, 'IDE_TREE_CAPACITY'); entries.push(entry);
                }
            } finally { await closeDirectory(handle); }
            entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
            for (const [index, entry] of entries.entries()) {
                guard(); buffered--; const last = index === entries.length - 1;
                add(lines, `${prefix}${last ? '└── ' : '├── '}${entry.name}${entry.isDirectory() ? '/' : entry.isSymbolicLink() ? ' [symlink]' : ''}`);
                const full = path.join(directory, entry.name);
                if (entry.isDirectory() && expanded.includes(full)) await walk(root, full, prefix + (last ? '    ' : '│   '), lines);
            }
        };
        for (const root of roots) {
            requireIDE(await directoryIdentity(root.path) === root.identity, 'WORKSPACE_ROOT_CHANGED'); guard();
            const lines: string[] = []; bytes += Buffer.byteLength(root.path); add(lines, '.');
            if (expanded.includes(root.path)) await walk(root, root.path, '', lines);
            trees.set(root.path, lines.join('\n'));
        }
        guard(); return trees;
    }
    start(): Promise<void> {
        if (this.startup) return this.startup;
        this.startup = this.track((async () => {
            this.current();
            const recovered = await this.sessionStore.read();
            this.current();
            const savedFolders = recovered?.workspaceFolders ?? [];
            const savedFiles = recovered?.activeFiles ?? [];
            const savedExpansion = recovered?.expandedDirs ?? [];
            if (recovered) {
                const baseline = JSON.stringify(recovered);
                this.lastSavedSerialized = baseline;
                this.lastQueuedSerialized = baseline;
                this.latestDesiredSerialized = baseline;
            }
            const projectPath = this.options.projectPath ? textPath(this.options.projectPath) : undefined;
            const folders = [...new Set(mergeWorkspaceFolders(savedFolders, projectPath).map(textPath))];
            const roots: Root[] = [], unavailable: string[] = [];
            for (const folder of folders) {
                try {
                    const root = await this.root(folder); this.current();
                    if (!roots.some(existing => existing.path === root.path)) roots.push(root);
                } catch (error: any) {
                    this.current();
                    // A missing restored folder remains a session record. Explicit
                    // launch paths, permission failures and uncertain cleanup still fail.
                    if (folder === projectPath || !['ENOENT', 'ENOTDIR'].includes(error?.code)) throw error;
                    unavailable.push(folder);
                }
            }
            requireIDE(new Set([...roots.map(root => root.path), ...unavailable]).size <= 16, 'IDE_ROOT_CAPACITY');
            this.roots = roots; this.setUnavailableRoots(unavailable);
            this.lsp.setRoots(this.roots);
            this.expanded = recovered === undefined ? this.roots.map(root => root.path) :
                savedExpansion.filter(directory => this.roots.some(root => inside(root.path, directory)));
            const restored: IDEFile[] = [];
            for (const file of savedFiles) {
                this.current();
                try { const observed = await this.observe(file, () => this.current()); restored.push(this.record(observed, 0, 2000)); }
                catch (error: any) { this.current(); if (/CLEANUP|CLOSE_UNCERTAIN/.test(error?.code ?? '')) throw error; this.warn('RESTORED_FILE_UNAVAILABLE'); }
            }
            this.trees = await this.readTree(this.roots, this.expanded, () => this.current()); this.current();
            await this.present(() => { this.ready = true; });
            if (restored.length) {
                const guard = this.workspaceGuard();
                try { await this.openRecords(restored, guard); }
                catch (error) {
                    if (!(error instanceof IDEError) || error.code !== 'SNAPSHOT_CAPACITY') throw error;
                    await this.present(() => { this.warn('RESTORED_FILE_CAPACITY'); });
                    for (const record of restored) {
                        try { await this.openRecords([record], guard); }
                        catch (failure) {
                            if (!(failure instanceof IDEError) || failure.code !== 'SNAPSHOT_CAPACITY') throw failure;
                        }
                    }
                }
            }
            if (projectPath) this.persist();
            this.publish();
        })());
        void this.startup.catch(error => {
            if (/CLEANUP|CLOSE_UNCERTAIN/.test(error?.code ?? '')) this.cleanupFailed = true;
            if (this.live) {
                this.error = error instanceof IDEError ? error.code
                    : ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EIO', 'ELOOP'].includes(error?.code)
                        ? 'IDE_IO_' + error.code : 'IDE_INITIALIZATION_FAILED';
                this.ready = false; this.publish();
            }
        });
        return this.startup;
    }
    private workspaceGuard(): () => void {
        const version = this.workspaceVersion;
        const guard = () => { this.current(); requireIDE(this.ready && version < Number.MAX_SAFE_INTEGER && this.workspaceVersion === version, 'IDE_WORKSPACE_STALE'); };
        guard(); return guard;
    }
    private fileGuard({ path: file, key, stamp }: LoadedFileTarget): { record: IDEFile; guard: () => void } {
        const record = this.files.get(file);
        requireIDE(record?.key === key, 'IDE_FILE_VIEW_CLOSED');
        requireIDE(record.observed.stamp === stamp, 'IDE_FILE_VIEW_STALE');
        const root = this.roots.find(root => root.path === record.observed.root && root.identity === record.observed.rootIdentity);
        requireIDE(root, 'WORKSPACE_REMOVED');
        const guard = () => {
            this.current();
            requireIDE(this.files.get(file) === record, 'IDE_FILE_VIEW_STALE');
            requireIDE(this.roots.includes(root), 'WORKSPACE_REMOVED');
        };
        guard(); return { record, guard };
    }
    private runTool(operation: () => Promise<ToolResult>, requiresReady = true): Promise<ToolResult> {
        if (!this.live || requiresReady && !this.ready) return Promise.resolve(fail(new IDEError('IDE_NOT_READY')));
        return this.track(operation().catch(error => {
            if (/CLEANUP|CLOSE_UNCERTAIN/.test(error?.code ?? '')) this.cleanupFailed = true;
            return fail(error instanceof IDEError ? error : ['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR', 'ELOOP'].includes(error?.code)
                ? new IDEError('IDE_IO_' + error.code) : /^(RESOURCE_UNSUPPORTED|RESOURCE_SCOPE_DENIED|RESOURCE_SCOPE_CHANGED|RESOURCE_PARENT_INVALID|RESOURCE_CHANGED_DURING_READ)(:|$)/.test(error?.message ?? '')
                    ? new IDEError(error.message.split(':')[0]) : new IDEError('IDE_TOOL_UNKNOWN', 'unknown'));
        }));
    }
    invoke(name: string, args: Readonly<Record<string, any>>, observedFiles: readonly LoadedFileTarget[] = []): Promise<ToolResult> {
        return this.runTool(() => this.execute(name, args, observedFiles));
    }
    invokeFile(name: string, args: Readonly<Record<string, any>>, target: LoadedFileTarget): Promise<ToolResult> {
        return this.runTool(() => this.executeFile(name, args, target));
    }
    closeFile(key: string): Promise<ToolResult> {
        return this.runTool(async () => {
            const file = [...this.files.values()].find(file => file.key === key);
            requireIDE(file, 'IDE_FILE_VIEW_CLOSED');
            return success(await this.closeFiles([file.observed.path]));
        }, false);
    }
    closeSearch(incarnation: number): Promise<ToolResult> {
        return this.runTool(async () => {
            requireIDE(this.search?.incarnation === incarnation, 'IDE_SEARCH_STALE');
            this.draw({ search: null });
            this.search = null;
            if (this.ready) this.commitWorkspace();
            return success({ closed: 1 });
        }, false);
    }
    private async closeFiles(closing: readonly string[]) {
        const files = new Map(this.files);
        for (const file of closing) files.delete(file);
        this.draw({ files });
        this.files = files;
        if (this.ready) this.commitWorkspace();
        const cleanup = await Promise.allSettled(closing.map(file => this.lsp.closeDocument(file)));
        return { closed: closing.length, warnings: cleanup.some(result => result.status === 'rejected') ? ['LSP_DOCUMENT_CLOSE_FAILED'] : [] };
    }
    /** Read the committed FileDetail ID for a loaded file. */
    getLoadedFileViewId(filePath: string, key: string): string | undefined {
        if (!this.live || !this.ready) return undefined;
        try {
            const file = this.files.get(textPath(filePath));
            return file?.key === key ? this.readFileViewId?.(key) : undefined;
        }
        catch { return undefined; }
    }
    /** Return only the receipt metadata; diagnostics themselves stay in the committed FileDetail View. */
    readLoadedDiagnostics(target: LoadedFileTarget): ToolResult {
        if (!this.live || !this.ready) return fail(new IDEError('IDE_NOT_READY'));
        try {
            const { record: file } = this.fileGuard(target);
            return success({
                message: 'Read the loaded diagnostics from this FileDetail View.',
                filePath: file.observed.path,
                status: file.diagnostics.status,
                updatedAt: file.diagnostics.updatedAt,
            });
        } catch (error) {
            return fail(error instanceof IDEError ? error : new IDEError('IDE_TOOL_UNKNOWN'));
        }
    }
    /** Resolve the observed workspace to this App's current authorized creator. */
    createWorkspaceFile(workspace: Pick<Root, 'path' | 'identity'>, relativePath: string, content: string): Promise<ToolResult> {
        return this.track((async () => {
            if (!this.live || !this.ready) return fail(new IDEError('IDE_NOT_READY'));
            try {
                const root = this.roots.find(root => root.path === workspace.path && root.identity === workspace.identity);
                requireIDE(root, 'IDE_WORKSPACE_NOT_OPEN');
                const outcome = await root.creator({ relativePath, content });
                const result = mapWorkspaceFileCreationResult(outcome);
                let refreshFailed = false;
                try {
                    const version = this.workspaceVersion;
                    const guard = () => {
                        this.current();
                        requireIDE(this.workspaceVersion === version && this.roots.includes(root), 'IDE_WORKSPACE_STALE');
                    };
                    const trees = await this.readTree(this.roots, this.expanded, guard);
                    guard();
                    await this.present(() => { guard(); this.trees = trees; });
                } catch {
                    refreshFailed = true;
                    this.warn('WORKSPACE_TREE_REFRESH_FAILED');
                    this.publish();
                }
                if (!refreshFailed) return result;
                return {
                    ...result,
                    data: {
                        ...(result.data ?? {}),
                        workspaceRefreshWarning: 'WORKSPACE_TREE_REFRESH_FAILED',
                    },
                };
            } catch (error) {
                return fail(error instanceof IDEError ? error : new IDEError('IDE_TOOL_UNKNOWN'));
            }
        })());
    }
    private async finishDisk(record: IDEFile | undefined, file: string, expected: string | undefined, guard: () => void, action: string, effect: { cleanupWarning?: string }) {
        const warnings: string[] = effect.cleanupWarning ? [effect.cleanupWarning] : [];
        let viewOpened = action === 'create' ? false : undefined;
        let committedWorkspaceVersion: number | undefined;
        if (effect.cleanupWarning) this.cleanupFailed = true;
        try {
            guard();
            let observed: ObservedFile | undefined;
            if (action === 'delete') {
                this.files.delete(file);
            } else {
                observed = await this.observe(file, guard);
                requireIDE(expected === undefined || observed.content === expected, 'RESOURCE_CHANGED_AFTER_WRITE');
                const next = this.record(observed, record?.offset ?? 0, record?.limit ?? 2000, record);
                guard();
                if (record) {
                    if (record.observed.path !== file) this.files.delete(record.observed.path);
                    this.files.set(file, next);
                } else {
                    requireIDE(this.files.size < 64, 'IDE_FILE_CAPACITY');
                    await this.openRecords([next], guard);
                    viewOpened = true;
                }
            }
            this.commitWorkspace(); committedWorkspaceVersion = this.workspaceVersion;
            if (record || action === 'delete') {
                const [projection, cleanup] = await Promise.allSettled([
                    this.present(() => {}), this.lsp.closeDocument(record?.observed.path ?? file),
                ]);
                if (projection.status === 'rejected') warnings.push(diskProjectionWarning);
                if (cleanup.status === 'rejected') {
                    if (/CLEANUP|CLOSE_UNCERTAIN/.test(cleanup.reason?.code ?? '')) this.cleanupFailed = true;
                    warnings.push('LSP_DOCUMENT_CLOSE_FAILED');
                }
            }
            if (observed && this.live) {
                try { await this.history.add(observed.root, observed.path); }
                catch { warnings.push('HISTORY_UPDATE_FAILED'); }
            }
        } catch (error: any) {
            if (/CLEANUP|CLOSE_UNCERTAIN/.test(error?.code ?? '')) this.cleanupFailed = true;
            if (viewOpened === false && (error?.code === 'SNAPSHOT_CAPACITY' || error?.code === 'IDE_FILE_CAPACITY')) {
                warnings.push('File created. Close an open View before opening this file.');
            }
            if (!warnings.includes(diskProjectionWarning)) warnings.push(diskProjectionWarning);
        }
        return { result: success({ action, filePath: file, diskCommitted: true,
            ...(viewOpened === undefined ? {} : { viewOpened }), warnings }), committedWorkspaceVersion };
    }
    private async execute(name: string, args: Readonly<Record<string, any>>, observedFiles: readonly LoadedFileTarget[]): Promise<ToolResult> {
        const guard = this.workspaceGuard();
        if (name === 'create_file') {
            const file = textPath(args.filePath), root = this.rootFor(file);
            requireIDE(typeof args.content === 'string', 'IDE_CONTENT_INVALID');
            const effect = await createFileWithParents(root.path, root.identity, file, args.content, guard);
            return (await this.finishDisk(undefined, file, args.content, guard, 'create', effect)).result;
        }
        if (name === 'multi_open_file') {
            const files = list(args.filePaths), offset = args.offset ?? 0, limit = args.limit ?? 2000;
            filePage('', offset, limit);
            requireIDE(new Set([...this.files.keys(), ...files]).size <= 64, 'IDE_FILE_CAPACITY');
            const records: IDEFile[] = [];
            for (const file of [...new Set(files)]) { const observed = await this.observe(file, guard); records.push(this.record(observed, offset, limit, this.files.get(file))); }
            guard(); const opened = records.filter(record => !this.files.has(record.observed.path)).length;
            await this.openRecords(records, guard);
            this.commitWorkspace();
            for (const record of records) {
                try { await this.history.add(record.observed.root, record.observed.path); }
                catch { this.warn('HISTORY_UPDATE_FAILED'); this.publish(); }
            }
            return success({ opened, reloaded: records.length - opened, duplicateInputs: files.length - records.length, warnings: [...this.warnings] });
        }
        if (name === 'multi_close_file') {
            const files = list(args.filePaths), closing = [...new Set(files)].filter(file => this.files.has(file)); guard();
            return success({ ...await this.closeFiles(closing), unchanged: files.length - closing.length });
        }
        if (name.startsWith('search_files_by_')) {
            requireIDE(typeof args.pattern === 'string' && args.pattern.length > 0 && (!('include' in args) || typeof args.include === 'string' && args.include.length > 0), 'SEARCH_PATTERN_INVALID');
            const directories = args.cwd === undefined ? this.roots.map(root => root.path) : [textPath(args.cwd)];
            const roots = [];
            for (const directory of directories) {
                const workspace = this.rootFor(directory); await checkedPath(workspace.path, path.join(directory, '__search_probe__')); guard();
                requireIDE(await directoryIdentity(workspace.path) === workspace.identity, 'WORKSPACE_ROOT_CHANGED'); guard();
                roots.push({ path: directory, identity: await directoryIdentity(directory), workspace: workspace.path, workspaceIdentity: workspace.identity }); guard();
            }
            const result = await this.searchWorker.run({ roots, kind: name === 'search_files_by_pattern' ? 'pattern' : 'content', pattern: args.pattern, include: args.include }); guard();
            for (const root of roots) {
                requireIDE(await directoryIdentity(root.workspace) === root.workspaceIdentity && await directoryIdentity(root.path) === root.identity, 'WORKSPACE_ROOT_CHANGED'); guard();
            }
            const incarnation = nextVersion(this.searchSequence);
            const search = { incarnation, query: args.pattern, paths: result.paths };
            this.draw({ search });
            this.search = search;
            this.searchSequence = incarnation;
            guard(); this.commitWorkspace(); return success(result);
        }
        if (name === 'batch_edit') return this.batch(args.edits, observedFiles, guard);
        if (name === 'add_folder_to_workspace') {
            const requested = textPath(args.folderPath), root = await this.root(requested); guard();
            const existing = this.roots.some(item => item.path === root.path);
            const unavailable = this.unavailableRoots.filter(folder => folder !== requested && folder !== root.path);
            const restored = this.unavailableRoots.length - unavailable.length;
            if (existing && !restored) return success({ added: 0, unchanged: 1 });
            const roots = existing ? this.roots : [...this.roots, root];
            requireIDE(new Set([...roots.map(item => item.path), ...unavailable]).size <= 16, 'IDE_ROOT_CAPACITY');
            const expanded = existing ? this.expanded : [...new Set([...this.expanded, root.path])];
            requireIDE(expanded.length <= 512, 'IDE_DIRECTORY_CAPACITY');
            const tree = await this.readTree(roots, expanded, guard); guard();
            const warnings = this.unavailableWarnings(unavailable);
            this.draw({ roots, unavailableRoots: unavailable, trees: tree, warnings });
            this.roots = roots; this.unavailableRoots = unavailable; this.expanded = expanded;
            this.trees = tree; this.warnings = warnings;
            guard(); this.lsp.setRoots(roots); this.commitWorkspace(); return success({ added: existing ? 0 : 1, ...(restored ? { restored } : {}) });
        }
        if (name === 'remove_folder_from_workspace') {
            const folder = textPath(args.folderPath), root = this.roots.find(root => root.path === folder);
            if (!root && !this.unavailableRoots.includes(folder)) return success({ removed: 0, unchanged: 1 });
            const unavailableRoots = this.unavailableRoots.filter(item => item !== folder);
            const warnings = this.unavailableWarnings(unavailableRoots);
            if (!root) {
                guard();
                this.draw({ unavailableRoots, warnings });
                this.unavailableRoots = unavailableRoots; this.warnings = warnings;
                this.commitWorkspace(); return success({ removed: 1, closedFiles: 0, warnings: [...warnings] });
            }
            const roots = this.roots.filter(item => item !== root);
            const closed = [...this.files.keys()].filter(file => inside(folder, file) && !roots.some(item => inside(item.path, file)));
            const files = new Map(this.files);
            for (const file of closed) files.delete(file);
            const trees = new Map(this.trees);
            trees.delete(folder);
            guard();
            this.draw({ roots, files, trees, unavailableRoots, warnings });
            this.roots = roots; this.files = files; this.trees = trees; this.unavailableRoots = unavailableRoots; this.warnings = warnings;
            this.expanded = this.expanded.filter(directory => !inside(folder, directory));
            const retiring = this.lsp.removeRoot(folder); this.commitWorkspace();
            try { await retiring; } catch { this.warn('LSP_ROOT_CLEANUP_FAILED'); }
            if (!this.live) return success({ removed: 1, closedFiles: closed.length, warnings: ['IDE_STOPPED_AFTER_COMMIT'] });
            try {
                const version = this.workspaceVersion, tree = await this.readTree(this.roots, this.expanded, () => { this.current(); requireIDE(this.workspaceVersion === version, 'IDE_WORKSPACE_STALE'); });
                this.draw({ trees: tree });
                this.trees = tree;
            } catch (error: any) { if (/CLEANUP|CLOSE_UNCERTAIN/.test(error?.code ?? '')) this.cleanupFailed = true; this.warn('WORKSPACE_TREE_REFRESH_FAILED'); }
            return success({ removed: 1, closedFiles: closed.length, warnings: [...this.warnings] });
        }
        if (['multi_open_dirs', 'multi_close_dirs', 'refresh_workspace'].includes(name)) {
            const directories = name === 'refresh_workspace' ? this.roots.map(root => root.path) : list(args.dirPaths);
            for (const directory of directories) {
                const root = this.rootFor(directory); await checkedPath(root.path, path.join(directory, '__directory_probe__')); guard();
                const handle = await fs.opendir(directory); await closeDirectory(handle); guard();
            }
            const expanded = name === 'refresh_workspace' ? directories : name === 'multi_open_dirs' ? [...new Set([...this.expanded, ...directories])] : this.expanded.filter(directory => !directories.includes(directory));
            requireIDE(expanded.length <= 512, 'IDE_DIRECTORY_CAPACITY');
            const tree = await this.readTree(this.roots, expanded, guard); guard();
            const changed = new Set([...this.expanded.filter(value => !expanded.includes(value)), ...expanded.filter(value => !this.expanded.includes(value))]).size;
            this.draw({ trees: tree });
            this.expanded = expanded; this.trees = tree; this.commitWorkspace();
            return success({ changed, unchanged: Math.max(0, directories.length - changed) });
        }
        throw new IDEError('IDE_TOOL_UNKNOWN');
    }
    private async batch(input: unknown, observedFiles: readonly LoadedFileTarget[], initialGuard: () => void): Promise<ToolResult> {
        requireIDE(Array.isArray(input) && input.length <= 64, 'IDE_BATCH_INVALID');
        const observed = new Map(observedFiles.map(file => [file.path, file]));
        const edits = input.map(item => {
            requireIDE(item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 3 && ['filePath', 'oldString', 'newString'].every(key => typeof item[key] === 'string'), 'IDE_BATCH_INVALID');
            const file = textPath(item.filePath), target = observed.get(file); requireIDE(target, 'IDE_FILE_NOT_LOADED');
            const { record } = this.fileGuard(target);
            return { file, oldString: item.oldString, newString: item.newString, record };
        });
        initialGuard();
        const known = new Map(edits.map(edit => [edit.file, edit.record])), results: any[] = [];
        let workspaceVersion = this.workspaceVersion;
        for (const [index, edit] of edits.entries()) {
            const record = known.get(edit.file)!;
            try {
                const loadedGuard = this.fileGuard(loadedFileTarget(record)).guard;
                const guard = () => { requireIDE(this.workspaceVersion === workspaceVersion, 'IDE_BATCH_STALE'); loadedGuard(); };
                guard(); const content = applyEditReplacement(record.observed.content, edit.oldString, edit.newString, false);
                const effect = await replaceObservedFile(record.observed, content, guard);
                const update = await this.finishDisk(record, edit.file, content, guard, 'write', effect);
                results.push({ index, status: 'succeeded', ...update.result.data as object });
                const next = this.files.get(edit.file); requireIDE(next && next !== record && next.observed.content === content && update.committedWorkspaceVersion !== undefined, 'IDE_BATCH_REFRESH_FAILED');
                known.set(edit.file, next); workspaceVersion = update.committedWorkspaceVersion;
            } catch (error) {
                const issue = error instanceof IDEError ? error : new IDEError('IDE_EDIT_NOT_MATCHED');
                if (results[results.length - 1]?.index === index) results[results.length - 1].followupError = issue.code;
                else results.push({ index, status: issue.effects === 'unknown' ? 'unknown' : 'failed', code: issue.code });
                for (let rest = index + 1; rest < edits.length; rest++) results.push({ index: rest, status: 'not-run' });
                if (this.live) { this.lastBatch = boundedJSON(results); this.publish(); }
                return fail(new IDEError(issue.code, issue.effects, { results }));
            }
        }
        this.lastBatch = boundedJSON(results);
        if (this.publish()) return success({ results });
        return results.length ? success({ results, warnings: [diskProjectionWarning] }) : fail(new IDEError('IDE_PROJECTION_FAILED'));
    }
    private async executeFile(name: string, args: Readonly<Record<string, any>>, target: LoadedFileTarget): Promise<ToolResult> {
        const { record, guard } = this.fileGuard(target);
        const file = target.path;
        if (name === 'delete_file') return (await this.finishDisk(record, file, undefined, guard, 'delete', await deleteObservedFile(record.observed, guard))).result;
        if (name === 'rename_file') {
            const destination = textPath(args.newPath), root = this.rootFor(destination);
            const current = () => { guard(); requireIDE(this.roots.includes(root), 'WORKSPACE_REMOVED'); };
            const effect = await renameObservedFile(record.observed, destination, current, root.path, root.identity);
            return (await this.finishDisk(record, destination, record.observed.content, current, 'rename', effect)).result;
        }
        if (name === 'write_file' || name === 'edit_file') {
            let next: string;
            try { next = name === 'edit_file' ? applyEditReplacement(record.observed.content, args.oldString, args.newString, args.replaceAll ?? false) : args.content; }
            catch { throw new IDEError('IDE_EDIT_NOT_MATCHED'); }
            requireIDE(typeof next === 'string', 'IDE_CONTENT_INVALID');
            const effect = await replaceObservedFile(record.observed, next, guard);
            return (await this.finishDisk(record, file, next, guard, 'write', effect)).result;
        }
        const kind = ({ lsp_hover: 'hover', lsp_goto_definition: 'definition', lsp_find_references: 'references', lsp_get_diagnostics: 'diagnostics', lsp_document_symbol: 'symbols', lsp_incoming_calls: 'incoming', lsp_outgoing_calls: 'outgoing' } as Record<string, LSPQuery>)[name];
        requireIDE(kind, 'IDE_TOOL_UNKNOWN');
        let result: any;
        try { result = await this.lsp.query(kind, record.observed.path, record.observed.content, args.line, args.character); }
        catch (error) { throw error instanceof IDEError ? error : new IDEError('LSP_QUERY_FAILED'); }
        guard();
        const panels = { ...record.panels, [kind]: result };
        requireIDE(Buffer.byteLength(JSON.stringify(panels, null, 2)) + Buffer.byteLength(record.page) + Buffer.byteLength(record.observed.path) + 32768 <= 512 * 1024, 'IDE_VIEW_TOO_LARGE');
        let diagnostics = record.diagnostics;
        if (kind === 'diagnostics') {
            try { diagnostics = transitionLoadedDiagnostics(record.diagnostics, record.observed.path, 'success', result.value); }
            catch { throw new IDEError('LSP_DIAGNOSTICS_INVALID'); }
        }
        const files = new Map(this.files);
        files.set(file, { ...record, panels, diagnostics });
        this.draw({ files });
        record.panels = panels; record.diagnostics = diagnostics;
        return success(result);
    }
    stop(): void {
        if (!this.live) return;
        this.live = false; this.lsp.stop(); this.searchWorker.stop(); this.history.stop();
    }
    close(): Promise<void> {
        if (this.completion) return this.completion; this.stop();
        this.completion = (async () => {
            const resources = await Promise.allSettled([this.lsp.close(), this.searchWorker.close(), this.history.close(), this.sessionStore.flush()]);
            await Promise.allSettled([...this.pending]);
            const sessionUnsaved = this.sessionSaveFailed || this.sessionUncertain ||
                this.lastSavedSerialized !== this.latestDesiredSerialized;
            if (this.cleanupFailed || sessionUnsaved || resources.some(result => result.status === 'rejected')) {
                console.error('IDE_CLOSE_FAILURE', JSON.stringify({
                    priorCleanupFailure: this.cleanupFailed,
                    sessionSaveFailed: this.sessionSaveFailed,
                    sessionUncertain: this.sessionUncertain,
                    sessionUnsaved,
                    resources: resources.map((result, index) => ({ resource: ['lsp', 'search', 'history', 'session'][index], status: result.status,
                        ...(result.status === 'rejected' ? { code: result.reason instanceof IDEError ? result.reason.code : 'UNKNOWN' } : {}) })),
                }));
            }
            requireIDE(!this.cleanupFailed && !sessionUnsaved && resources.every(result => result.status === 'fulfilled'), 'IDE_RESOURCE_CLEANUP_FAILED');
        })();
        void this.completion.catch(() => {}); return this.completion;
    }
    inspect() { return { live: this.live, ready: this.ready, pending: this.pending.size, lsp: this.lsp.inspect(), search: this.searchWorker.inspect() }; }
}
