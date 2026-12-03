/// <reference lib="es2024.string" />
import { checkWireJson, type Issue } from '@aotui/core';

// Only Runtime validation branches can establish this provenance. App issues
// with an identical code are ordinary startup failures.
const protocolIssues = new WeakMap<object, Issue>();
export function runtimeProtocolError(issue: Issue): Error & Issue {
    const value = Object.freeze({ code: issue.code, message: issue.message,
        ...(issue.path === undefined ? {} : { path: issue.path }) });
    const error = Object.assign(new Error(value.message), value);
    protocolIssues.set(error, value);
    return error;
}

export function readRuntimeProtocolIssue(error: unknown): Issue | undefined {
    try { for (let depth = 0; depth < 8 && error !== null && typeof error === 'object'; depth++) {
        const issue = protocolIssues.get(error);
        if (issue) return issue;
        // Only the Runtime-owned INSTALL_FAILED wrapper is traversed. In
        // particular, never elevate an arbitrary diagnostic cause.code.
        const code = Object.getOwnPropertyDescriptor(error, 'code');
        if (!code || !('value' in code) || code.value !== 'INSTALL_FAILED') return;
        const cause = Object.getOwnPropertyDescriptor(error, 'cause');
        if (!cause || !('value' in cause)) return;
        error = cause.value;
    } } catch { /* Untrusted properties do not establish provenance. */ }
}

type Phase = 'INIT' | 'OPEN';
const limits = { name: 128, message: 2048, code: 128, path: 512, stack: 8192 } as const;
const maxDiagnosticBytes = 64 * 1024;

/** The request fixes the phase and identity. Details in cause stay local to the Host. */
export function executionStartupError(thrown: unknown, appId: string, phase: Phase): Error & { readonly code: string } {
    const trusted = readRuntimeProtocolIssue(thrown);
    const defaultCode = phase === 'INIT' ? 'E_INIT_FAILED' : 'E_OPEN_FAILED';
    const defaultMessage = phase === 'INIT' ? 'App initialization failed' : 'App initial commit failed';
    let truncated = false;
    let malformed = false;
    const read = (key: keyof typeof limits, fallback?: string): string | undefined => {
        try {
            let value: unknown;
            if (key === 'message' && typeof thrown === 'string') value = thrown;
            else if (thrown !== null && typeof thrown === 'object') {
                const field = Object.getOwnPropertyDescriptor(thrown, key);
                if (field && 'value' in field) value = field.value;
                // Native Error stacks are lazy and the name is commonly inherited.
                else if ((key === 'stack' || key === 'name' && !field) && thrown instanceof Error) value = thrown[key];
            }
            if (typeof value !== 'string') return fallback;
            let captured = value;
            if (value.length > limits[key]) {
                truncated = true;
                if (key === 'path' || key === 'code') return;
                const end = limits[key];
                const last = value.charCodeAt(end - 1);
                captured = value.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
            }
            if (captured.isWellFormed()) return captured;
            malformed = true;
        } catch { /* Accessing a local diagnostic must preserve the startup failure. */ }
        return fallback;
    };

    const name = read('name', 'Error')!;
    const message = read('message', 'Non-Error value thrown')!;
    const stack = read('stack');
    const code = read('code');
    const path = read('path');
    const diagnostic = Object.freeze({ phase, name, message,
        ...(code === undefined ? {} : { code }), ...(path === undefined ? {} : { path }),
        ...(stack === undefined ? {} : { stack }), ...(truncated ? { truncated: true as const } : {}) });
    // Check the exact byte bound only if even the worst-case JSON escaping might exceed it.
    const textUnits = name.length + 2 * message.length + (stack?.length ?? 0) + (path?.length ?? 0) +
        2 * (code?.length ?? defaultCode.length);
    if (!malformed && textUnits * 6 + 512 > maxDiagnosticBytes) {
        try { checkWireJson({ code: code ?? defaultCode, message, diagnostic }, {
            maxDepth: 2, maxNodes: 16, maxApproxBytes: maxDiagnosticBytes, maxCanonicalBytes: maxDiagnosticBytes,
        }); } catch { malformed = true; }
    }
    const usable = !malformed && code !== '';
    const errorCode = usable ? code ?? defaultCode : defaultCode;
    const error = new Error(errorCode + ': ' + (usable ? message : defaultMessage));
    Object.defineProperties(error, {
        code: { value: errorCode, enumerable: true }, appId: { value: appId, enumerable: true }, phase: { value: phase, enumerable: true },
    });
    if (usable) {
        Object.defineProperty(error, 'cause', { value: diagnostic });
        if (path !== undefined) Object.defineProperty(error, 'path', { value: path, enumerable: true });
    }
    if (trusted) protocolIssues.set(error, trusted);
    return error as Error & { readonly code: string };
}
