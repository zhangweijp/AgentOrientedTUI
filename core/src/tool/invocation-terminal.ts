import type { Issue } from '../errors.js';
import type { ToolResult } from './tool-result.js';

/** The execution port reports facts about handler entry and its actual result. */
export type ViewToolInvocationTerminal =
    | Readonly<{ status: 'completed'; result: ToolResult }>
    | Readonly<{ status: 'rejected'; issue: Issue }>
    | Readonly<{ status: 'unknown'; issue: Issue }>;
