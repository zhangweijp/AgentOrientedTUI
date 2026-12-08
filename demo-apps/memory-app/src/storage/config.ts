import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { invalid, parseConfig, type MemoryLaunchConfig } from '../model.js';

/**
 * An explicitly configured space can outlive a Desktop. Otherwise use the
 * public Desktop identity, not a guessed Agent identity or a shared global DB.
 */
export function resolveMemoryConfig(config: Readonly<Record<string, unknown>> | undefined, desktopId: string): MemoryLaunchConfig {
  if (config && Object.hasOwn(config, 'memory')) {
    return parseConfig(config.memory);
  }

  const root = config?.AOTUI_DATA_DIR ?? process.env.AOTUI_DATA_DIR ?? join(homedir(), '.aotui', 'data');
  if (typeof root !== 'string' || !isAbsolute(root) || root.includes('\0')) {
    invalid('Memory data directory must be an absolute path.');
  }
  if (typeof desktopId !== 'string' || !desktopId.trim()) {
    invalid('Memory requires a Desktop identity.');
  }
  const id = createHash('sha256').update(desktopId).digest('hex');
  return {
    spaceId: 'desktop:' + id,
    dbPath: join(root, 'memory', 'desktops', id, 'memory.sqlite'),
  };
}
