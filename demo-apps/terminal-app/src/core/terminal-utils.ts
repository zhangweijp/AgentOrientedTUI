import path from 'path';
import os from 'os';

export const DEFAULT_TAIL_LINES = 50;

export type CdParseResult = {
    isCd: boolean;
    target?: string;
};

export function parseCdCommand(command: string): CdParseResult {
    const match = command.trim().match(/^cd(?:\s+(.+))?$/);
    if (!match) {
        return { isCd: false };
    }
    const target = match[1]?.trim();
    return { isCd: true, target: target === '' ? undefined : target };
}

export function hasChainedCd(command: string): boolean {
    const trimmed = command.trim();
    const parsed = parseCdCommand(trimmed);
    if (parsed.isCd) {
        const target = parsed.target ?? '';
        return /(&&|\|\||;|\|)/.test(target);
    }
    return /\bcd\b/.test(trimmed);
}

export function isPathWithinProject(projectPath: string, candidatePath: string): boolean {
    const project = path.resolve(projectPath);
    const candidate = path.resolve(candidatePath);
    if (candidate === project) {
        return true;
    }
    return candidate.startsWith(project + path.sep);
}

export function resolveNextCwd(currentCwd: string, projectPath: string, target?: string): string {
    if (!target) {
        return path.resolve(projectPath);
    }
    if (target === '~') {
        return path.resolve(os.homedir());
    }
    if (target.startsWith('~/')) {
        return path.resolve(path.join(os.homedir(), target.slice(2)));
    }
    return path.resolve(currentCwd, target);
}

export function splitLines(chunk: string): string[] {
    return chunk.replace(/\r\n/g, '\n').split('\n').filter(line => line.length > 0);
}
