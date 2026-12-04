import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AOTUIError, captureAppMetadata, type AppID, type DesktopID } from '@aotui/core';
import type { AppInteractionPolicy } from '@aotui/core/host';
import type { AppDiscoveryInfo, CreateDesktopOptions, RegisterAppOptions } from '../../spi/runtime/kernel.interface.js';
import type { AppExecutionBackend } from '../../spi/runtime/execution-backend.js';
import type { UpdateSignal } from '../../spi/core/signals.js';
import { RUNTIME_DEFAULTS, type RuntimeConfig } from '../../spi/config/index.js';
import { createAppId } from '../../spi/core/id-factory.js';
import { closeError } from '../core/close-handle.js';
import { captureOptions, capturePolicy, registerAppFields } from './interaction-config.js';
import { WorkerCapacity } from './worker-capacity.js';
import { AppWorkerHost } from './worker-host.js';

interface Registration {
    readonly registrationId: string;
    readonly options: RegisterAppOptions;
    readonly backend?: AppExecutionBackend;
    run?: Run;
}

interface Run {
    readonly appId: AppID;
    readonly policy?: AppInteractionPolicy;
    opening?: Promise<AppWorkerHost>;
    owner?: AppWorkerHost;
    opened?: true;
}

interface AppManagerOptions {
    readonly runtimeConfig?: RuntimeConfig;
    readonly workerCapacity?: WorkerCapacity;
    readonly policyForApp?: CreateDesktopOptions['policyForApp'];
    readonly onRelease?: () => void;
}

interface DesktopOutput {
    readonly id: DesktopID;
    emitSignal(update: Pick<UpdateSignal, 'appId' | 'instanceId' | 'reason'>): void;
}

function invalid(path: string, reason: string): never {
    throw new AOTUIError('CONFIG_INVALID', { path: 'options.' + path, reason });
}

function resolvedModule(path: string) {
    if (!path || path.includes('\0')) invalid('modulePath', 'Provide a resolved module path');
    if (isAbsolute(path)) return;
    if (path.startsWith('file:')) {
        try { fileURLToPath(path); return; } catch { /* Normalize invalid URLs to the registration diagnostic. */ }
    }
    invalid('modulePath', 'Provide an absolute module path or file URL');
}

/** The registration and its live owner are indexed by their respective identities. */
export class AppManager {
    private readonly registrations = new Map<string, Registration>();
    private readonly runs = new Map<AppID, Run>();
    private readonly workerCapacity: WorkerCapacity;
    private readonly config: RuntimeConfig;
    private accepting = true;

    constructor(private readonly desktop: DesktopOutput, private readonly options: AppManagerOptions = {}) {
        this.config = options.runtimeConfig ?? RUNTIME_DEFAULTS;
        this.workerCapacity = options.workerCapacity ?? new WorkerCapacity(this.config.worker.maxWorkers);
    }

    private assertActive() {
        if (!this.accepting) throw closeError('APP_MANAGER_CLOSED');
    }

    registerApp(input: RegisterAppOptions): void {
        this.assertActive();
        const options = captureOptions(input, registerAppFields);
        if (!options?.installationId || options.installationId !== options.installationId.trim() || options.installationId.includes('\0'))
            invalid('installationId', 'Provide a stable installation key');

        const { installationId, name, command, modulePath, backend } = options;
        captureAppMetadata({ app_name: name });
        if (this.registrations.has(installationId)) throw closeError('APP_ALREADY_EXISTS');
        if (modulePath !== undefined) resolvedModule(modulePath);
        let execution: AppExecutionBackend | undefined;
        if (command !== undefined) {
            if (backend !== undefined || modulePath !== undefined || !command[0]?.length ||
                command.some(value => typeof value !== 'string' || value.includes('\0')))
                invalid('command', 'Provide only a fixed executable and its arguments');
        } else if (backend !== undefined) {
            const registry = this.config.executionBackends;
            execution = registry && Object.hasOwn(registry, backend) ? registry[backend] : undefined;
            if (!execution) {
                throw Object.assign(new Error('Execution backend is unavailable: ' + backend),
                    { code: 'EXECUTION_BACKEND_UNAVAILABLE', path: 'options.backend' });
            }
        } else if (modulePath === undefined) invalid('modulePath', 'Provide an executable source');

        this.assertActive();
        this.registrations.set(installationId, { registrationId: randomUUID(), options: Object.freeze(options), backend: execution });
    }

    unregisterApp(installationId: string): void {
        this.assertActive();
        const registration = this.registrations.get(installationId);
        if (!registration) throw closeError('LIFECYCLE_CONFLICT', 'The installation is no longer registered.');
        if (registration.run) throw closeError('LIFECYCLE_CONFLICT', 'Close the App and wait for resource release before unregistering.');
        this.registrations.delete(installationId);
    }

    private nextAppId(name: string): AppID {
        for (let ordinal = 0; Number.isSafeInteger(ordinal); ordinal++) {
            const appId = createAppId(ordinal === 0 ? name : name + '_' + ordinal);
            if (!this.runs.has(appId)) return appId;
        }
        throw closeError('APP_ID_UNAVAILABLE');
    }

    openApp(installationId: string, policy?: AppInteractionPolicy, registrationId?: string): Promise<AppWorkerHost> {
        try {
            this.assertActive();
            const registration = this.registrations.get(installationId);
            if (registrationId !== undefined && registration?.registrationId !== registrationId)
                throw closeError('APP_STATE_CHANGED');
            if (!registration) throw closeError('LIFECYCLE_CONFLICT');
            const current = registration.run;
            if (current?.opening && !current.owner?.isClosing) {
                if (current.policy === policy) return current.opening;
                throw closeError('APP_ALREADY_EXISTS');
            }
            if (current) throw closeError('LIFECYCLE_CONFLICT');
            const captured = capturePolicy(policy);
            this.assertActive();
            if (this.registrations.get(installationId) !== registration) throw closeError('APP_STATE_CHANGED');
            if (registration.run) throw closeError('LIFECYCLE_CONFLICT');

            const appId = this.nextAppId(registration.options.name);
            let resolve!: (app: AppWorkerHost) => void;
            let reject!: (reason: unknown) => void;
            const opening = new Promise<AppWorkerHost>((yes, no) => { resolve = yes; reject = no; });
            const run: Run = { appId, policy, opening };
            registration.run = run;
            this.runs.set(appId, run);
            void this.start(registration, run, captured).then(resolve, reject);
            return opening;
        } catch (error) { return Promise.reject(error); }
    }

    private async start(registration: Registration, run: Run, policy?: AppInteractionPolicy): Promise<AppWorkerHost> {
        const { appId } = run;
        const { installationId, name, modulePath, command, config, toolsEnabled } = registration.options;
        const desktopId = this.desktop.id;
        const instanceId = randomUUID();
        const emit = (reason: UpdateSignal['reason']) => {
            if (this.runs.get(appId) === run) this.desktop.emitSignal({ appId, instanceId, reason });
        };
        try {
            const makePolicy = this.options.policyForApp;
            if (!policy && makePolicy) {
                try {
                    policy = capturePolicy(makePolicy(Object.freeze({ desktopId, appId, installationId, name })));
                    if (!policy) throw new TypeError('Provide an App interaction policy.');
                } catch (cause) {
                    throw Object.assign(new Error('The Host could not create the App interaction policy.', { cause }),
                        { code: 'APP_INTERACTION_POLICY_CREATION_FAILED' });
                }
            }
            this.assertActive();
            if (this.registrations.get(installationId) !== registration || registration.run !== run || this.runs.get(appId) !== run)
                throw closeError('APP_STATE_CHANGED');
            const owner = new AppWorkerHost({
                appId, desktopId, instanceId, installationId, name,
                appModulePath: modulePath, command, config, toolsEnabled: toolsEnabled !== false,
                backend: registration.backend, workerCapacity: this.workerCapacity, runtimeConfig: this.config, policy,
                emitUpdate: signal => emit(signal.reason),
                onRelease: () => this.release(registration, run),
            });
            run.owner = owner;
            emit('app_runtime_changed');
            this.assertActive();
            if (owner.isClosing) throw closeError('APP_MANAGER_CLOSED');
            await owner.start();
            this.assertActive();
            if (this.runs.get(appId) !== run || owner.isClosing) throw closeError('APP_MANAGER_CLOSED');
            run.opened = true;
            run.opening = undefined;
            emit('app_opened');
            return owner;
        } catch (cause) {
            const owner = run.owner;
            if (!owner) {
                this.release(registration, run);
                throw cause;
            }
            const failure = Object.assign(new Error('The App could not start.', { cause }), { code: 'INSTALL_FAILED' });
            try {
                const { report } = await owner.beginClose().wait({ timeoutMs: this.config.worker.timeoutMs });
                Object.defineProperty(failure, 'closeReport', { value: report });
            } catch (cleanupError) { Object.defineProperty(failure, 'cleanupError', { value: cleanupError }); }
            throw failure;
        } finally {
            run.opening = undefined;
        }
    }

    private release(registration: Registration, run: Run): void {
        if (this.runs.get(run.appId) !== run || registration.run !== run) return;
        this.runs.delete(run.appId);
        registration.run = undefined;
        if (run.owner) this.desktop.emitSignal({
            appId: run.appId, instanceId: run.owner.appInstanceId, reason: run.opened ? 'app_closed' : 'app_runtime_changed',
        });
        this.options.onRelease?.();
    }

    listApps(): readonly AppDiscoveryInfo[] {
        return Object.freeze([...this.registrations.values()].map(({ registrationId, options, run }): AppDiscoveryInfo => {
            const { installationId, name, description, whatItIs, whenToUse } = options;
            const common = { installationId, registrationId, name, ...(description === undefined ? {} : { description }),
                ...(whatItIs === undefined ? {} : { whatItIs }), ...(whenToUse === undefined ? {} : { whenToUse }) };
            const owner = run?.owner;
            if (!owner) return Object.freeze({ ...common, status: 'registered' });
            const issue = owner.issue;
            return Object.freeze({ ...common, appId: owner.appId, instanceId: owner.appInstanceId,
                status: owner.isClosing ? 'closing' : run.opened ? 'running' : 'starting',
                ...(issue === undefined ? {} : { issue }) });
        }));
    }

    getOwner(appId: AppID): AppWorkerHost | undefined {
        return this.runs.get(appId)?.owner;
    }

    isRunning(appId: AppID, instanceId: string): boolean {
        const run = this.runs.get(appId);
        const owner = run?.owner;
        return this.accepting && run?.opened === true && owner?.appInstanceId === instanceId && !owner.isClosing;
    }

    stopAdmission(): readonly AppWorkerHost[] {
        this.accepting = false;
        return [...this.runs.values()].flatMap(({ owner }) => owner ? [owner] : []);
    }

    get resourcesReleased(): boolean {
        return this.runs.size === 0;
    }

    clearInactiveRegistrations(): void {
        for (const [id, registration] of this.registrations) {
            if (!registration.run) this.registrations.delete(id);
        }
    }
}
