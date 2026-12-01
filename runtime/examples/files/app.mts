import pkg from './package.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, constants, existsSync, fstatSync, ftruncateSync, openSync,
  readdirSync, readFileSync, realpathSync, unwatchFile, watchFile, writeSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { createApp, createView, defineViewType, type ToolResult, type ViewHandle } from '@aotui/sdk';

type FileVersion = Readonly<{ value: string; version: string }>;
type FileContext = Readonly<{ name: string; version: string; writable: boolean }>;
type Edit = { text: string; expected: string };
const text = { type: 'string' } as const;
const done = { success: true as const };
const unavailable = { success: false, error: {
  code: 'FILE_UNAVAILABLE', message: 'Choose an existing UTF-8 regular file directly in the configured directory.',
} } as const;
const changed = { success: false, error: {
  code: 'FILE_CHANGED', message: 'The selected file has changed. Refresh this page before editing.',
} } as const;
const readOnly = { success: false, error: {
  code: 'FILE_READ_ONLY', message: 'The selected file is currently read-only.',
} } as const;
const invalidEncoding = { success: false, error: {
  code: 'FILE_TEXT_ENCODING', message: 'The replacement text must be valid Unicode.',
} } as const;
const sharedFile = { success: false, error: {
  code: 'FILE_SHARED', message: 'This file has multiple hard links and is available for reading only.',
} } as const;
const faultName = '.fail-file-view';
const journalName = 'edits.jsonl';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function rejectedPageChange({ code, message, path }: { code: string; message: string; path?: string }): ToolResult {
  return { success: false, error: { code, message, ...(path === undefined ? {} : { context: { path } }) } };
}

function fileVersion(stat: BigIntStats, bytes: Buffer): string {
  const content = createHash('sha256').update(bytes).digest('hex');
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, content].join(':');
}

export default createApp({
  app_name: pkg.aotui.app_name,
  initialize(app) {
    const { launchConfig, signal, registerLifecycle } = app;
    if (typeof launchConfig?.folder !== 'string' || !launchConfig.folder) throw new Error('Set config.folder to an existing directory.');
    const folder = realpathSync(launchConfig.folder);
    const testTrace = launchConfig.traceProjection === true;
    const fault = join(folder, faultName);
    const faultError = new Error('The file View could not render while the fixture marker exists.');

    const Directory = defineViewType({
      name: 'Directory', id: 'directory', multiplicity: 'single', tools: {
        open_file: {
          description: 'Open a regular file by its name in the configured directory or refresh its current page from disk.',
          inputSchema: { type: 'object', properties: { name: text }, required: ['name'] },
          execute: ({ input }) => open(input.name),
        },
        set_writable: {
          description: 'Allow or disallow edits to an open file.',
          inputSchema: { type: 'object', properties: { name: text, writable: { type: 'boolean' } }, required: ['name', 'writable'] },
          execute: ({ input }) => setWritable(input.name, input.writable),
        },
      },
    });
    const File = defineViewType<FileContext>()({
      name: 'File', multiplicity: 'multiple',
      onClose: { execute: ({ context }) => close(context.name) }, tools: {
        edit: {
          description: 'Write text to the receiving page. Select the text Ref shown on that page for expected.',
          inputSchema: { type: 'object', properties: { text, expected: text }, required: ['text', 'expected'] },
          enabled: ({ writable }) => writable,
          execute: ({ input, context }) => edit(context, input),
        },
      },
    });

    app.defineViewTypes([Directory, File]);
    const directory = createView(Directory);
    type OpenFile = FileVersion & { readonly writable: boolean; readonly view: ViewHandle<typeof File> };
    let files = new Map<string, OpenFile>();

    function directoryFiles() {
      return readdirSync(folder, { withFileTypes: true })
        .filter(item => item.isFile() && (!testTrace || ![faultName, journalName].includes(item.name.toLowerCase())))
        .map(item => item.name);
    }

    function withFile<T>(name: string, flags: number, run: (fd: number) => T): T | undefined {
      let fd: number;
      try {
        if (!directoryFiles().includes(name)) return;
        fd = openSync(join(folder, name), flags | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code && ['ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR', 'EACCES', 'EPERM', 'EROFS', 'ENAMETOOLONG'].includes(code)) return;
        throw error;
      }
      try {
        if (fstatSync(fd).isFile()) return run(fd);
      } finally { closeSync(fd); }
    }

    function frames(open: ReadonlyMap<string, OpenFile>) {
      return [directory.frame({
        body: 'Files: ' + (directoryFiles().sort().map(name => JSON.stringify(name)).join(', ') || 'none') +
          '\n\nOpen: ' + ([...open.keys()].join(', ') || 'none'),
      }), ...Array.from(open, ([name, entry]) => {
        if (testTrace && existsSync(fault)) throw faultError;
        return entry.view.frame(({ ref }) => {
          const current = ref('text', entry.value, { scope: 'public', schema: text });
          return {
            name, body: '# ' + name + '\n\n' + entry.value + '\n\n' + current.link('Current text'),
            context: { name, version: entry.version, writable: entry.writable },
          };
        });
      })];
    }
    function publish() { return app.publish(() => frames(files)); }
    function repairAfterFault() {
      if (signal.aborted || existsSync(fault)) return;
      unwatchFile(fault, repairAfterFault);
      publish();
    }
    function publishChange(data?: { saved: true; journal?: 'failed' }): ToolResult {
      const result = publish();
      if (!result.ok) {
        if (result.cause === faultError) {
          // The fixture watches only the failing marker until it is removed.
          unwatchFile(fault, repairAfterFault);
          watchFile(fault, { interval: 50 }, repairAfterFault);
        }
        return { success: true, data: { ...data, projection: result.issue.code } };
      }
      return data?.journal ? { success: true, data } : done;
    }

    function open(name: string): ToolResult {
      const content = withFile(name, constants.O_RDONLY, fd => {
        const bytes = readFileSync(fd);
        let value: string;
        try { value = utf8.decode(bytes); } catch { return; }
        return { value, version: fileVersion(fstatSync(fd, { bigint: true }), bytes) };
      });
      if (content === undefined) return unavailable;
      const existing = files.get(name);
      if (existing) {
        files.set(name, { ...existing, ...content });
        return publishChange();
      }
      const next = new Map(files).set(name, { ...content, writable: true, view: createView(File) });
      const result = app.publish(() => frames(next));
      if (!result.ok) return rejectedPageChange(result.issue);
      files = next;
      return done;
    }
    function setWritable(name: string, writable: boolean): ToolResult {
      const entry = files.get(name);
      if (!entry) return { success: false, error: { code: 'FILE_NOT_OPEN', message: 'Open the file first.' } };
      files.set(name, { ...entry, writable });
      return publishChange();
    }
    function close(name: string): ToolResult {
      const next = new Map(files);
      next.delete(name);
      const result = app.publish(() => frames(next));
      if (!result.ok) return rejectedPageChange(result.issue);
      files = next;
      return done;
    }
    function edit(observed: FileContext, input: Edit): ToolResult {
      const { name, version } = observed;
      const live = files.get(name);
      if (!live) return unavailable;
      if (!live.writable) return readOnly;
      if (live.version !== version || input.expected !== live.value) return changed;
      const bytes = Buffer.from(input.text);
      if (bytes.toString('utf8') !== input.text) return invalidEncoding;
      const saved = withFile(name, constants.O_RDWR, fd => {
        const previous = readFileSync(fd);
        const stat = fstatSync(fd, { bigint: true });
        if (stat.nlink !== 1n) return 'shared' as const;
        if (fileVersion(stat, previous) !== version) return 'changed' as const;
        let offset = 0;
        while (offset < bytes.length) {
          const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
          if (written === 0) throw new Error('The file write made no progress.');
          offset += written;
        }
        ftruncateSync(fd, bytes.length);
        return { value: input.text, version: fileVersion(fstatSync(fd, { bigint: true }), bytes) };
      });
      if (saved === undefined) return unavailable;
      if (saved === 'shared') return sharedFile;
      if (saved === 'changed') return changed;
      files.set(name, { ...live, ...saved });
      return publishChange({ saved: true, ...(testTrace && !recordEdit(name, input.text) ? { journal: 'failed' } : {}) });
    }

    function recordEdit(name: string, text: string): boolean {
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      try {
        const fd = openSync(join(folder, journalName), flags);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1) return false;
          appendFileSync(fd, JSON.stringify({ name, text }) + '\n');
          return true;
        } finally { closeSync(fd); }
      } catch { return false; }
    }

    if (testTrace) registerLifecycle({ close: () => unwatchFile(fault, repairAfterFault) });
    const first = publish();
    if (!first.ok) throw first.cause ?? new Error(first.issue.message);
  },
});
