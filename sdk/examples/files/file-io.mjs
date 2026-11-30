import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';

const { O_RDONLY, O_RDWR, O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants;
const journal = 'writes.jsonl';
const unavailable = new Set(['EACCES', 'EISDIR', 'ELOOP', 'EMLINK', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR', 'ENXIO', 'EPERM', 'EROFS']);
const invalidName = process.platform === 'win32' ? /[\\/\0:]|[. ]$/ : /[\\/\0]/;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isFileName(name) {
    return name !== '' && name !== '.' && name !== '..' && name.toLowerCase() !== journal && !invalidName.test(name);
}

function useFile(folder, name, flags, operation) {
    const path = join(folder, name);
    const create = Boolean(flags & O_CREAT);
    let fd;
    try {
        if (!create && !readdirSync(folder).includes(name)) return;
        const entry = lstatSync(path, { throwIfNoEntry: false });
        if (entry ? !entry.isFile() : !create) return;
        fd = openSync(path, flags | O_NOFOLLOW | O_NONBLOCK);
    } catch (error) {
        if (unavailable.has(error.code)) return;
        throw error;
    }
    try {
        if (fstatSync(fd).isFile()) return operation(fd);
    } finally {
        closeSync(fd);
    }
}

function fileVersion(stat, bytes) {
    const content = createHash('sha256').update(bytes).digest('hex');
    return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, content].join(':');
}

export function fileIO(location) {
    const folder = realpathSync(location);
    return {
        list() {
            return readdirSync(folder, { withFileTypes: true })
                .filter(entry => entry.isFile() && isFileName(entry.name))
                .map(entry => entry.name)
                .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
        },
        read(name) {
            if (isFileName(name)) return useFile(folder, name, O_RDONLY, fd => {
                const bytes = readFileSync(fd);
                let text;
                try { text = utf8.decode(bytes); } catch { return; }
                return { text, version: fileVersion(fstatSync(fd, { bigint: true }), bytes) };
            });
        },
        write(name, expectedVersion, text) {
            if (!isFileName(name)) return;
            const bytes = Buffer.from(text);
            if (bytes.toString('utf8') !== text) return 'encoding';
            const saved = useFile(folder, name, O_RDWR, fd => {
                const previous = readFileSync(fd);
                const stat = fstatSync(fd, { bigint: true });
                if (stat.nlink !== 1n) return 'shared';
                if (fileVersion(stat, previous) !== expectedVersion) return 'changed';
                let offset = 0;
                while (offset < bytes.length) {
                    const count = writeSync(fd, bytes, offset, bytes.length - offset, offset);
                    if (count === 0) throw new Error('The file write made no progress.');
                    offset += count;
                }
                ftruncateSync(fd, bytes.length);
                return { text, version: fileVersion(fstatSync(fd, { bigint: true }), bytes) };
            });
            if (saved === undefined || typeof saved === 'string') return saved;
            try {
                const recorded = useFile(folder, journal, O_WRONLY | O_CREAT | O_APPEND, fd => {
                    if (fstatSync(fd).nlink !== 1) return false;
                    writeFileSync(fd, JSON.stringify({ name, text, threadId }) + '\n');
                    return true;
                });
                return { file: saved, journalWritten: recorded === true };
            } catch {
                return { file: saved, journalWritten: false };
            }
        },
    };
}
