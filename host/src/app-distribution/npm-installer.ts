import path from 'path';
import os from 'os';
import fs from 'fs';
import fsp from 'fs/promises';
import { execFile as nodeExecFile } from 'child_process';
import { promisify } from 'util';
import { parseNpmSpecifier } from './sources.js';

const execFile = promisify(nodeExecFile);

export interface NpmInstallOptions {
    cacheRoot?: string;
    npmBinary?: string;
    commandRunner?: (command: string, args: string[], cwd: string) => Promise<void>;
}

export interface NpmInstallResult {
    packageName: string;
    packageSpec: string;
    resolvedVersion: string | null;
    installRoot: string;
    installedPath: string;
    localSource: string;
    discardUnpublishedWorkspace(): Promise<void>;
}

export async function installNpmPackage(packageInput: string, options?: NpmInstallOptions): Promise<NpmInstallResult> {
    const parsed = parseNpmSpecifier(packageInput);
    const cacheRoot = options?.cacheRoot ?? getDefaultAppCacheRoot();
    const npmBinary = options?.npmBinary ?? 'npm';
    await fsp.mkdir(cacheRoot, { recursive: true });
    // npm may replace packages in its working directory. Only this attempt owns this workspace.
    const installRoot = await fsp.mkdtemp(path.join(await fsp.realpath(cacheRoot), 'install-'));
    const original = await fsp.lstat(installRoot, { bigint: true });
    async function discardUnpublishedWorkspace(): Promise<void> {
        const current = await fsp.lstat(installRoot, { bigint: true }).catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
        });
        if (current?.isDirectory() && current.dev === original.dev && current.ino === original.ino)
            await fsp.rm(installRoot, { recursive: true, force: true });
    }
    try {
        await fsp.writeFile(path.join(installRoot, 'package.json'), JSON.stringify({ name: 'agentina-app-cache', private: true }));
        await runInstallCommand(
            npmBinary,
            ['install', '--no-save', '--omit=dev', '--ignore-scripts', parsed.packageSpec],
            installRoot,
            options?.commandRunner
        );
        const installedPath = path.join(installRoot, 'node_modules', parsed.packageName);
        if (!fs.existsSync(installedPath)) {
            throw new Error(`Package install succeeded but app path was not found: ${installedPath}`);
        }
        return {
            packageName: parsed.packageName, packageSpec: parsed.packageSpec,
            resolvedVersion: await readPackageVersion(installedPath), installRoot, installedPath,
            localSource: `local:${installedPath}`,
            discardUnpublishedWorkspace,
        };
    } catch (error) {
        await discardUnpublishedWorkspace().catch(cause => console.warn(`Could not remove failed npm workspace ${installRoot}`, cause));
        throw error;
    }
}

function getDefaultAppCacheRoot(): string {
    return path.join(os.homedir(), '.agentina', 'apps', 'npm');
}

async function runInstallCommand(
    command: string,
    args: string[],
    cwd: string,
    commandRunner?: (command: string, args: string[], cwd: string) => Promise<void>
): Promise<void> {
    if (commandRunner) {
        await commandRunner(command, args, cwd);
        return;
    }

    try {
        await execFile(command, args, { cwd });
    } catch (error: any) {
        const stderr = error?.stderr ? String(error.stderr).trim() : '';
        const reason = stderr ? `: ${stderr}` : '';
        throw new Error(`Failed to install npm package with "${command} ${args.join(' ')}"${reason}`);
    }
}

async function readPackageVersion(installedPath: string): Promise<string | null> {
    const packageJsonPath = path.join(installedPath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
        return null;
    }
    try {
        const raw = await fsp.readFile(packageJsonPath, 'utf-8');
        const json = JSON.parse(raw) as { version?: unknown };
        return typeof json.version === 'string' ? json.version : null;
    } catch {
        return null;
    }
}
