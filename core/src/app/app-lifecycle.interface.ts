export const APP_LIFECYCLE_PROTOCOL = 'app-lifecycle-v4' as const;

export interface AppLifecycleCallbacks {
    close?(): void | Promise<void>;
}

export interface AppLifecyclePort {
    readonly protocol: typeof APP_LIFECYCLE_PROTOCOL;
    register(callbacks: AppLifecycleCallbacks): void;
}
