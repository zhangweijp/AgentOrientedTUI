import { expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { resolveMemoryConfig } from '../src/storage/config.js';

const root = resolve('test-data-root');

it('uses the public Desktop identity and generic data root for a deterministic, isolated default', () => {
  const config = { AOTUI_DATA_DIR: root, projectPath: '/unrelated' };
  const first = resolveMemoryConfig(config, 'topic-a');
  expect(first).toEqual(resolveMemoryConfig(config, 'topic-a'));
  expect(first.spaceId).toMatch(/^desktop:[0-9a-f]{64}$/);
  expect(first.dbPath).toBe(join(root, 'memory', 'desktops', first.spaceId.slice(8), 'memory.sqlite'));
  expect(resolveMemoryConfig(config, 'topic-b').dbPath).not.toBe(first.dbPath);
  const suspicious = resolveMemoryConfig(config, '../../other');
  expect(suspicious.dbPath).toMatch(/memory\.sqlite$/);
  expect(suspicious.dbPath.startsWith(join(root,'memory','desktops') + '/')).toBe(true);
});

it('retains explicit trusted memory scope across Desktop identities', () => {
  const memory = { spaceId: 'agent-scope', dbPath: join(root, 'explicit.sqlite') };
  expect(resolveMemoryConfig({memory, AOTUI_DATA_DIR: root}, 'topic-a')).toEqual(memory);
  expect(resolveMemoryConfig({memory}, 'topic-b')).toEqual(memory);
});

it('rejects malformed explicit scopes and invalid default data paths rather than silently sharing or falling back', () => {
  expect(() => resolveMemoryConfig({memory: null, AOTUI_DATA_DIR:root}, 'topic-a')).toThrow();
  expect(() => resolveMemoryConfig({memory: {spaceId:'agent-scope'}}, 'topic-a')).toThrow();
  expect(() => resolveMemoryConfig({AOTUI_DATA_DIR:'relative/path'}, 'topic-a')).toThrow();
  expect(() => resolveMemoryConfig({AOTUI_DATA_DIR:root}, '')).toThrow();
});
