import type { Issue } from '@aotui/core';

export function appInteractionUnavailable(code = 'APP_INTERACTION_UNAVAILABLE'): Readonly<{ status: 'rejected'; issue: Issue }> {
    return Object.freeze({ status: 'rejected', issue: Object.freeze({ code, message: code === 'APP_INSTANCE_MISMATCH'
        ? 'The expected App instance has changed. Discover the current instance.' : 'App interaction is unavailable.' }) });
}
