import { SnapshotDataError, type AppID, type AppLaunchConfig, type DesktopID, type Issue } from '@aotui/core';
import {
    commitAppFrame, createViewOwnedTools, SemanticProjectionCoordinator,
    type RuntimeContext, type TUIAppFactory, type ViewToolInvocationTerminal,
} from '@aotui/core/producer';
import type { AppExecutionCleanup, AppExecutionRequest } from '../../spi/runtime/execution-backend.js';
import { captureLaunchConfig } from '../../engine/app/launch-config.js';
import { createAppLifecycle } from '../app-lifecycle.js';

type Operation = Extract<AppExecutionRequest, { kind: 'invoke' }>;

const stoppedIssue = { code: 'APP_STOPPED', message: 'The App is stopping' };
const unknownOutcome = { status: 'unknown', issue: {
    code: 'ACTION_OUTCOME_UNKNOWN', message: 'The final business outcome could not be established',
} } as const;

/** Owns an App's local commits, callable bindings and actual callbacks in the Worker. */
export class AppKernel {
    readonly projection: SemanticProjectionCoordinator;
    private readonly viewOwnedTools: ReturnType<typeof createViewOwnedTools>;
    private readonly lifecycle = createAppLifecycle();
    private readonly owner = new AbortController();
    private openPromise?: Promise<void>;
    private closePromise?: Promise<AppExecutionCleanup>;
    private activeBusiness?: Promise<void>;

    constructor(private readonly config: {
        appId: AppID;
        desktopId: DesktopID;
        instanceId: string;
        factory: Pick<TUIAppFactory, 'initialize'>;
        launchConfig?: AppLaunchConfig;
        toolsEnabled: boolean;
        requestAttention: () => void;
    }) {
        const { appId, instanceId } = config;
        this.viewOwnedTools = createViewOwnedTools(appId, instanceId);
        this.projection = new SemanticProjectionCoordinator({
            identity: () => ({ appId, instanceId }),
            isStopped: () => this.owner.signal.aborted,
        });
    }

    stopApplication(): void { this.owner.abort(); }

    getViewTypes() { return this.viewOwnedTools.viewTypes(); }

    onOpen(): Promise<void> {
        return this.openPromise ??= Promise.resolve().then(async () => {
            this.assertActive();
            const { appId, desktopId, factory } = this.config;
            const launchConfig = captureLaunchConfig(this.config.launchConfig, 'launchConfig');
            const context: RuntimeContext = {
                appId, desktopId, ...(launchConfig === undefined ? {} : { launchConfig }),
                signal: this.owner.signal, appLifecycle: this.lifecycle.port,
                requestAttention: () => { if (!this.owner.signal.aborted) this.config.requestAttention(); },
                defineViewTypes: definitions => {
                    this.assertActive();
                    this.projection.assertWritable();
                    this.viewOwnedTools.defineViewTypes(definitions);
                },
                publishFrame: build => commitAppFrame(this.projection, this.viewOwnedTools, build),
                readViewId: view => this.projection.readViewId(view, this.viewOwnedTools),
            };
            const result = await factory.initialize(Object.freeze(context));
            if (result !== undefined) throw new Error('App initialize must return void');
            this.assertActive();
            if (!this.projection.healthy) {
                const issue = this.projection.failure;
                throw new SnapshotDataError(issue?.code ?? 'SNAPSHOT_UNREADY', issue?.path ?? '$',
                    issue?.message ?? 'App initialization did not commit a healthy Frame');
            }
        });
    }

    onClose(): Promise<AppExecutionCleanup> {
        if (this.closePromise) return this.closePromise;
        this.closePromise = Promise.resolve().then(async () => {
            await this.openPromise?.catch(() => {});
            await this.activeBusiness;
            try { return await this.lifecycle.close(); }
            finally {
                this.viewOwnedTools.dispose();
                this.projection.close();
            }
        });
        this.stopApplication();
        return this.closePromise;
    }

    async invoke(request: Operation, report: (terminal: ViewToolInvocationTerminal) => void): Promise<void> {
        const refuse = (issue: Issue) => report({ status: 'rejected', issue });
        if (this.owner.signal.aborted || !this.config.toolsEnabled) {
            return refuse({ code: 'TOOL_EXECUTION_UNAVAILABLE', message: 'Tool execution is unavailable for this App' });
        }
        if (this.activeBusiness) {
            return refuse({ code: 'INVOCATION_BUSY', message: 'Another business callback is still completing' });
        }

        let complete!: () => void;
        this.activeBusiness = new Promise<void>(resolve => { complete = resolve; });
        try {
            const { viewId, viewInstanceId, viewType, context } = request;
            let terminal: ViewToolInvocationTerminal;
            try {
                if (request.operation === 'tool') {
                    const name = request.tool;
                    terminal = await this.viewOwnedTools.invokeTypeTool({
                        id: JSON.stringify([this.config.appId, viewType, name]), viewType, name,
                    }, { viewId, viewInstanceId }, request.input, context);
                } else {
                    terminal = await this.viewOwnedTools.closeView(viewType, { viewId, viewInstanceId }, context);
                }
            } catch { terminal = unknownOutcome; }
            // The terminal must reach the channel before cleanup can drain it.
            report(terminal);
        } finally {
            this.activeBusiness = undefined;
            complete();
        }
    }

    private assertActive(): void {
        if (this.owner.signal.aborted) throw Object.assign(new Error(stoppedIssue.message), stoppedIssue);
    }
}
