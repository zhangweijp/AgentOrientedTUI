import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { format } from 'node:util';
import { HostManagerV2 } from '../../src/core/host-manager-v2.js';
import { IMSessionManager } from '../../src/im/im-session-manager.js';
import { IMDrivenSource } from '../../src/im/im-driven-source.js';
import { McpDrivenSource } from '../../src/mcp/source.js';
import type { ModelMessage } from 'ai';
import { AgentDriverV2, jsonSchema, type DrivenSourceContext, type MessageWithTimestamp, type ModelInputLimits, type ToolResult } from '@aotui/agent-driver-v2';
import { createRuntime, createDesktopId } from '@aotui/runtime';
import type { ModelRegistry } from '../../src/services/model-registry.js';
import { fixtureProvider } from '../../../tests/fixtures/batch-two-support.mjs';
import { startLoopbackLLMProvider } from '../fixtures/loopback-llm-provider.js';

type Message = ModelMessage;
const fixture = vi.hoisted(() => ({
  history: new Map<string, MessageWithTimestamp[]>(),
  quietTools: {} as DrivenSourceContext['tools'],
  quietHandlers: new Map<string, (args: unknown, id: string) => Promise<ToolResult>>(),
  mcpTools: {} as Record<string, unknown>,
  events: [] as Array<Record<string, unknown>>,
  models: [] as Array<{ at: number; messages: any[]; toolNames: string[] }>,
  toolMessages: [] as Message[],
  diagnostics: [] as Array<{ level: string; text: string }>,
  quietExecutions: 0, mcpExecutions: 0, captures: 0,
  modelOverride: undefined as string | undefined, modelInputLimits: {} as Record<string, ModelInputLimits>,
  endpoint: undefined as string | undefined,
  released: [] as number[],
  view: '',
}));
const record = (kind: string, data: Record<string, unknown> = {}) => {
  fixture.events.push({ at: Date.now(), kind, ...structuredClone(data) });
};

// Replace external storage/configuration/resources; retain the IM and MCP Sources,
// session manager, current compiled Driver, and Host callbacks.
vi.mock('../../src/core/message-service.js', () => ({
  MessageService: class { getMessages() { return []; } },
}));
vi.mock('../../src/core/llm-config-service.js', async importOriginal => {
  const { LLMConfigService } = await importOriginal<typeof import('../../src/core/llm-config-service.js')>();
  return { LLMConfigService: class extends LLMConfigService {
    override getActiveLLMConfigRecord() {
      return { id: 1, name: 'IM fixture', model: 'controlled-im-receipt', providerId: 'openai', apiKey: 'unused-no-network',
        baseUrl: fixture.endpoint ?? 'https://api.openai.com/v1', temperature: 0.7, isActive: true, createdAt: 1, updatedAt: 1 };
    }
    override getAllConfigs() { return []; }
  } };
});
vi.mock('../../src/core/session-manager-v3.js', () => ({
  SessionManagerV3: class { on() {} async cleanup() {} },
}));
vi.mock('../../src/config/config.js', () => ({
  Config: { get: async () => ({
    agents: { list: [{ id: 'probe-agent', prompt: 'Controlled IM receipt probe.', enabledApps: ['probe-app'], enabledMCPs: ['probe-server'], modelId: fixture.modelOverride }] },
    mcp: { 'probe-server': {} },
    experimental: { contextCompaction: { enabled: false } },
  }), getTuiConfig: async () => ({ modelInputLimits: fixture.modelInputLimits }) },
}));
vi.mock('../../src/im/message-store.js', () => ({
  listIMMessages: (key: string) => structuredClone(fixture.history.get(key) ?? []),
  appendIMMessage: (key: string, message: MessageWithTimestamp) => {
    record('append-store-call', { key, message });
    fixture.history.set(key, [...(fixture.history.get(key) ?? []), structuredClone(message)]);
  },
  replaceIMMessages: (key: string, messages: MessageWithTimestamp[]) => {
    record('replace-store-call', { key, messages });
    fixture.history.set(key, structuredClone(messages));
  },
}));
vi.mock('../../src/im/session-store.js', () => ({
  upsertIMSession: () => {}, deleteIMSession: () => {}, getIMSession: () => null,
}));
vi.mock('../../src/skills/skill-driven-source.js', () => ({
  SkillDrivenSource: class {
    name = 'controlled-empty-skill';
    setEnabled() {} setSkillEnabled() {}
    onUpdate() { return () => {}; }
    async getContext() { return { messages: [], tools: {} }; }
  },
}));
vi.mock('../../src/mcp/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/mcp/index.js')>(),
  MCP: { tools: async () => Object.fromEntries(Object.entries(fixture.mcpTools)
    .map(([key, tool]) => [key, { serverName: 'probe-server', tool }])) },
}));
vi.mock('@aotui/agent-driver-adapter', () => ({
  SemanticAOTUIDrivenSource: class {
    name = 'controlled-aotui';
    enabled = true;
    setAppsEnabled(enabled: boolean) { this.enabled = enabled; }
    setAppEnabled() {}
    resetStaticPresentation() { record('static-presentation-reset'); }
    dispose() {}
    onUpdate() { return () => {}; }
    async getContext(): Promise<DrivenSourceContext> {
      const capture = ++fixture.captures;
      record('context-capture', { capture });
      return {
        messages: fixture.view ? [{ role: 'user', content: fixture.view, timestamp: 2, region: 'projection' }] : [],
        tools: this.enabled ? { ...fixture.quietTools } : {},
        executeTool: async (name: string, args: unknown, id: string) => {
          const handler = fixture.quietHandlers.get(name);
          if (!handler) return undefined;
          fixture.quietExecutions++;
          record('quiet-handler-enter', { name, args, id });
          try {
            const result = await handler(args, id);
            record('quiet-handler-return', { result });
            return result;
          } finally {
            record('quiet-handler-settled', { name, id });
          }
        },
        adopt: () => { record('context-adopt', { capture }); },
        release: () => { fixture.released.push(capture); record('context-release', { capture }); },
      };
    }
  },
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const scenarios = ['threshold', 'compacted', 'success', 'failed', 'unknown', 'accepted', 'multi',
  'mcp-same-window', 'pending-mix', 'stop', 'disable'] as const;
const results: Array<Record<string, unknown>> = [];
const diagnostics: Array<Record<string, unknown>> = [];
beforeEach(() => {
  fixture.history.clear(); fixture.quietHandlers.clear();
  fixture.quietTools = {}; fixture.mcpTools = {};
  fixture.events = []; fixture.models = []; fixture.toolMessages = []; fixture.diagnostics = [];
  fixture.modelOverride = undefined; fixture.modelInputLimits = {}; fixture.view = ''; fixture.endpoint = undefined;
  fixture.quietExecutions = 0; fixture.mcpExecutions = 0; fixture.captures = 0; fixture.released = [];
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      fixture.diagnostics.push({ level, text: format(...args) });
    });
  }
});
afterAll(() => {
  // Optional complete evidence export; ordinary test runs need no output path.
  const file = process.env.AOTUI_B07_RESULT_FILE;
  if (!file) return;
  writeFileSync(file, JSON.stringify({ records: results }, null, 2) + '\n', { flag: 'wx' });
  writeFileSync(file + '.diagnostics.json', JSON.stringify(diagnostics, null, 2) + '\n', { flag: 'wx' });
});

describe('IM tool receipts continue through the real Host and Driver', () => {
  it('recovers the same pending IM input after a View shrinks without adopting or sending the rejected request', async () => {
    vi.useRealTimers();
    const provider = await fixtureProvider();
    fixture.endpoint = provider.url;
    fixture.modelOverride = 'openai:small-im-model';
    const inputLimit = 2_600, userInput = '请读取当前页面。';
    fixture.modelInputLimits['openai:small-im-model@' + provider.url] = { contextWindow: 5_000, maxInputTokens: inputLimit, maxOutputTokens: 100 };
    fixture.view = 'Visible content ' + 'x'.repeat(2_800);
    const host = new HostManagerV2({} as ModelRegistry);
    const kernel = createRuntime();
    const desktop = await kernel.createDesktop({ id: createDesktopId('probe-desktop') });
    const desktops = { createDesktop: async () => desktop, getAppsConfig: async () => ({}) };
    type Init = Parameters<HostManagerV2['initAgentDriver']>;
    const gui = vi.fn(), off = host.onGuiUpdate(gui);
    try {
      await host.initAgentDriver(desktops as unknown as Init[0]);
      const sessionKey = 'agent:probe-agent:controlled:direct:budget-peer';
      await host.sendIMMessage({ sessionKey, agentId: 'probe-agent', channel: 'controlled', chatType: 'direct',
        peerId: 'budget-peer', body: userInput, messageId: 'budget-1', senderId: 'budget-peer',
        chatId: 'budget-chat', timestamp: 9_990, triggerAgent: false });
      const driver = host['imSessionManager']?.getSession(sessionKey)?.agentDriver;
      if (!driver) throw Error('IM Driver was not initialized');
      await driver.trigger();
      await driver['runInFlight'];
      expect(gui).toHaveBeenCalledWith(expect.objectContaining({ type: 'assistant', message: expect.objectContaining({
        metadata: expect.objectContaining({ errorCode: 'MODEL_INPUT_BUDGET_EXCEEDED',
          errorDetails: expect.objectContaining({ inputLimit, outputReserved: 100 }) }),
      }) }));
      expect(provider.requests).toHaveLength(0);
      expect(fixture.events.some(event => event.kind === 'context-adopt')).toBe(false);
      expect(fixture.released).toEqual([1]);
      const diagnostic = gui.mock.calls.map(([event]) => event.message)
        .find(message => message?.metadata?.errorCode === 'MODEL_INPUT_BUDGET_EXCEEDED');
      const { inputBytes, safety } = diagnostic.metadata.errorDetails;
      const removed = inputBytes + safety - inputLimit + 16;
      expect(removed).toBeGreaterThan(0);
      expect(removed).toBeLessThan(fixture.view.length - 'Visible content '.length);
      fixture.view = fixture.view.slice(0, -removed);

      provider.replyNext({ calls: [], text: '' });
      await driver.trigger();
      await driver['runInFlight'];
      expect(provider.requests).toHaveLength(1);
      const prompt = JSON.stringify(provider.requests[0]!.body.messages);
      expect(prompt).toContain(userInput);
      expect(prompt).toContain(fixture.view);
      expect(prompt).not.toContain(diagnostic.content);
      expect(fixture.history.get(sessionKey)).toMatchObject([{ role: 'user', content: userInput }]);

      await driver.trigger();
      await driver['runInFlight'];
      expect(provider.requests).toHaveLength(1);
      expect(fixture.events.filter(event => event.kind === 'context-adopt')).toHaveLength(1);
      expect(fixture.released).toEqual([1, 2, 3]);
    } finally {
      off(); await host.dispose(); await provider.close(); vi.restoreAllMocks(); vi.useRealTimers();
    }
  });

  it.each(scenarios)('%s', async scenario => {
    vi.useRealTimers();
    const gate = deferred(), entered = deferred();
    let driver: AgentDriverV2 | undefined;
    let host: HostManagerV2 | undefined;
    let offGui: (() => void) | undefined, offIM: (() => void) | undefined, offMcp: (() => void) | undefined;
    let pendingBeforeReceipt: boolean | undefined;
    let quietWindowStartedAt: number | undefined;
    let testPassed = false;
    let failure: string | undefined;
    const compaction = scenario === 'threshold' || scenario === 'compacted';
    const schema = jsonSchema({ type: 'object', properties: {}, additionalProperties: false });
    const quietNames = scenario === 'multi' ? ['quiet_a', 'quiet_b']
      : ['mcp-same-window', 'pending-mix', 'stop'].includes(scenario) ? ['quiet_b']
      : compaction ? [] : ['quiet_a'];
    for (const name of quietNames) {
      fixture.quietTools[name] = { description: 'Controlled tool with no Source update', inputSchema: schema };
      fixture.quietHandlers.set(name, async (_args, id) => {
        if (scenario === 'pending-mix' || scenario === 'stop' || (scenario === 'multi' && name === 'quiet_a')) {
          entered.resolve();
          await gate.promise;
        }
        if (scenario === 'disable') {
          if (!driver) throw new Error('Driver missing');
          driver.setSourceEnabled('mcp-driven-source', false);
          record('disable-mcp');
        }
        if (scenario === 'unknown') throw new Error('controlled effect may have happened');
        if (scenario === 'failed') return { toolName: name, toolCallId: id, outcomeStatus: 'failed', error: { code: 'CONTROLLED_FAILURE', message: 'Controlled read failure' } };
        if (scenario === 'accepted') return { toolName: name, toolCallId: id, outcomeStatus: 'accepted', result: { job: 'controlled-job', state: 'pending' } };
        return { toolName: name, toolCallId: id, outcomeStatus: 'succeeded', result: { value: name + '-result' } };
      });
    }
    if (['mcp-same-window', 'pending-mix', 'disable'].includes(scenario)) {
      fixture.mcpTools = {
        mcp_read: {
          description: 'Actual McpDrivenSource controlled tool', inputSchema: schema,
          execute: async () => { fixture.mcpExecutions++; record('mcp-handler'); return 'mcp-result'; },
        },
      };
    }
    const toolNames = compaction ? ['context_compact']
      : ['mcp-same-window', 'pending-mix'].includes(scenario) ? ['mcp_read', 'quiet_b']
      : scenario === 'disable' ? ['quiet_a', 'mcp_read'] : quietNames;
    const calls = toolNames.map((name, i) => ({
      toolName: name, toolCallId: 'call-' + (i + 1),
      args: name === 'context_compact' ? { summary: 'Continue the task after this receipt.', minMessages: 20, keepRecentMessages: 2,
        ...(scenario === 'compacted' ? { force: true } : {}) } : {},
    }));
    const finalAssistant: Message = { role: 'assistant', content: 'Observed the receipt.' };
    const loopback = await startLoopbackLLMProvider(async (req) => {
      fixture.models.push({ at: Date.now(), messages: structuredClone(req.messages), toolNames: [...req.toolNames] });
      record('model-call', { number: fixture.models.length });
      if (fixture.models.length > 4) throw new Error('Unexpected assistant self-wake');
      if (fixture.models.length === 1) return { toolCalls: calls };
      return { text: 'Observed the receipt.' };
    });
    fixture.endpoint = loopback.url;
    fixture.modelInputLimits['openai:controlled-im-receipt@' + loopback.url] = {
      contextWindow: 32_000,
      maxOutputTokens: 1_000,
      capabilities: { toolCall: true },
    };
    const realFetch = globalThis.fetch;
    const externalNetwork = vi.fn();
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(`${loopback.origin}/`)) {
        externalNetwork(url);
        return Promise.reject(new Error(`Real network forbidden by IM receipt regression: ${url}`));
      }
      return realFetch(input, init);
    });
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    try {
      host = new HostManagerV2({} as ModelRegistry);
      const kernel = createRuntime();
      const desktop = await kernel.createDesktop({ id: createDesktopId('probe-desktop') });
      const desktops = { createDesktop: async () => desktop, getAppsConfig: async () => ({ 'probe-app': {} }) };
      type Init = Parameters<HostManagerV2['initAgentDriver']>;
      await host.initAgentDriver(desktops as unknown as Init[0]);
      const sessionKey = 'agent:probe-agent:controlled:direct:probe-peer';
      if (scenario === 'compacted') fixture.history.set(sessionKey, [
        { role: 'user', content: 'Earlier task history', timestamp: 9_900 },
        { role: 'assistant', content: 'Earlier work followed.', timestamp: 9_950 },
      ]);
      await host.sendIMMessage({
        sessionKey, agentId: 'probe-agent', channel: 'controlled', chatType: 'direct', peerId: 'probe-peer',
        body: 'Execute the controlled tool and observe its receipt.', messageId: 'incoming-1', senderId: 'probe-peer',
        chatId: 'probe-chat', timestamp: 9_990, triggerAgent: false,
      });
      const sessions = host['imSessionManager'];
      if (!(sessions instanceof IMSessionManager)) throw new Error('Expected real IMSessionManager');
      const session = sessions.getSession(sessionKey);
      if (!session || !(session.agentDriver instanceof AgentDriverV2) || !(session.source instanceof IMDrivenSource)) {
        throw new Error('Expected real current Driver and IM Source instances');
      }
      driver = session.agentDriver;
      const source = session.source;
      const sources: readonly unknown[] = driver['sources'];
      const actualMcp = sources.find(item => item instanceof McpDrivenSource);
      if (!(actualMcp instanceof McpDrivenSource)) throw new Error('Expected real MCP Source');
      offMcp = actualMcp.onUpdate(() => record('mcp-source-update'));
      offIM = source.onUpdate(() => record('im-source-update'));
      const executeIM = vi.spyOn(source as unknown as { executeCompaction: NonNullable<DrivenSourceContext['executeTool']> }, 'executeCompaction');
      offGui = host.onGuiUpdate(event => {
        if (event.type === 'tool') {
          fixture.toolMessages.push(structuredClone(event.message as Message));
          record('gui-tool-receipt', { message: event.message });
        } else if (event.type === 'assistant') {
          record('gui-assistant', { message: event.message });
        }
      });

      // The only explicit trigger starts round one. Production owns continuation.
      await driver.trigger();
      const firstRun = driver['runInFlight'];
      expect(firstRun).not.toBeNull();
      if (scenario === 'pending-mix') {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(300);
        expect(driver.hasPendingUpdate()).toBe(true);
        expect(fixture.models).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(50);
        pendingBeforeReceipt = driver.hasPendingUpdate();
        expect(pendingBeforeReceipt).toBe(true);
        record('pending-before-receipt', { pending: pendingBeforeReceipt });
        gate.resolve();
      } else if (scenario === 'stop' || scenario === 'multi') {
        await entered.promise;
        expect(fixture.events.filter(event => event.kind === 'quiet-handler-enter').map(event => event.name))
          .toEqual([scenario === 'multi' ? 'quiet_a' : 'quiet_b']);
        expect(fixture.toolMessages).toHaveLength(0);
        if (scenario === 'stop') { driver.stop(); record('stop-during-handler'); }
        gate.resolve();
      }
      await firstRun;
      record('after-first-drain', { models: fixture.models.length, pending: driver.hasPendingUpdate() });
      if (scenario !== 'pending-mix') await vi.advanceTimersByTimeAsync(300);
      await driver['runInFlight'];
      const expectedModels = scenario === 'stop' ? 1 : 2;
      expect(fixture.models, 'The model must observe the receipt without a test notification').toHaveLength(expectedModels);
      expect(driver['runInFlight']).toBeNull();
      if (scenario !== 'stop') {
        expect(fixture.events.filter(event => event.kind === 'gui-assistant').at(-1)?.message).toEqual(finalAssistant);
      }

      // In particular the pending case has already completed its second assistant
      // and all work before this full quiet window can expose an extra timer.
      quietWindowStartedAt = Date.now();
      record('quiet-window-start', { models: fixture.models.length, workSettled: true });
      await vi.advanceTimersByTimeAsync(600);
      await driver['runInFlight'];
      record('quiet-window-end', { models: fixture.models.length });
      expect(fixture.models).toHaveLength(expectedModels);
      expect(loopback.requests).toHaveLength(expectedModels);
      expect(externalNetwork).not.toHaveBeenCalled();
      expect(fixture.toolMessages).toHaveLength(1);
      const receipt = fixture.toolMessages[0];
      if (receipt.role !== 'tool') throw new Error('Expected tool receipt');
      expect(receipt.content).toHaveLength(toolNames.length);
      expect(receipt.content.map(part => 'toolCallId' in part ? part.toolCallId : undefined)).toEqual(calls.map(call => call.toolCallId));
      expect(receipt.content.map(part => 'toolName' in part ? part.toolName : undefined)).toEqual(toolNames);
      if (expectedModels === 2) {
        const modelReceipts = fixture.models[1].messages.filter(message => message.role === 'tool');
        expect(modelReceipts).toHaveLength(receipt.content.length);
        for (const part of receipt.content) {
          if (part.type !== 'tool-result') continue;
          const wireReceipt = modelReceipts.find(message => message.tool_call_id === part.toolCallId);
          expect(wireReceipt).toBeDefined();
          expect(JSON.parse(wireReceipt.content)).toEqual(part.output.value);
        }
        const modelCall = fixture.models[1].messages.find(message => message.role === 'assistant' && Array.isArray(message.tool_calls) &&
          message.tool_calls.some((call: any) => call.id === calls[0].toolCallId));
        expect(modelCall?.tool_calls?.map((call: any) => ({
          toolCallId: call.id,
          toolName: call.function.name,
          args: JSON.parse(call.function.arguments),
        }))).toEqual(calls);
      }
      if (scenario === 'pending-mix') {
        expect(fixture.events.filter(event => event.kind === 'im-source-update')).toHaveLength(0);
      }
      if (scenario === 'threshold') {
        expect(executeIM).toHaveBeenCalledExactlyOnceWith('context_compact', calls[0].args, 'call-1');
        expect(receipt).toMatchObject({ content: [{ output: { type: 'json', value: { success: false, note: expect.stringContaining('did not meet minMessages threshold') } } }] });
      }
      if (scenario === 'compacted') {
        expect(receipt).toMatchObject({ content: [{ output: { type: 'json', value: { success: true, compactedMessageCount: 2 } } }] });
        const resetAt = fixture.events.findIndex(event => event.kind === 'static-presentation-reset');
        const firstNextCapture = fixture.events.findIndex(event => event.kind === 'context-capture' && event.capture === 2);
        expect(resetAt).toBeGreaterThan(-1);
        expect(resetAt).toBeLessThan(firstNextCapture);
      }
      expect(fixture.events.filter(event => event.kind === 'static-presentation-reset')).toHaveLength(scenario === 'compacted' ? 1 : 0);
      if (scenario === 'unknown') expect(receipt).toMatchObject({ content: [{ output: { type: 'error-json', value: {
        code: 'E_EXECUTION_ERROR', retryable: false, message: expect.stringContaining('The Tool call may have had effects. Inspect the current application state or business records; if you cannot confirm whether it took effect, do not retry blindly and ask the user if needed.'),
      } } }] });
      if (scenario === 'accepted') expect(receipt).toMatchObject({ content: [{ output: { type: 'error-json', value: {
        code: 'TOOL_RESULT_UNCONFIRMED', retryable: false, result: { job: 'controlled-job', state: 'pending' },
        message: expect.stringContaining('The Tool call may have had effects. Inspect the current application state or business records; if you cannot confirm whether it took effect, do not retry blindly and ask the user if needed.'),
      } } }] });
      if (scenario === 'failed') expect(receipt).toMatchObject({ content: [{ output: { type: 'error-json', value: { code: 'CONTROLLED_FAILURE', message: 'Controlled read failure' } } }] });
      if (scenario === 'success' || scenario === 'multi') {
        expect(receipt.content).toEqual(quietNames.map((name, i) => ({
          type: 'tool-result', toolCallId: calls[i].toolCallId, toolName: name,
          output: { type: 'json', value: { value: name + '-result' } },
          providerOptions: { aotui: { trustedOutcome: { outcomeStatus: 'succeeded' } } },
        })));
      }
      expect(fixture.quietExecutions).toBe(compaction ? 0 : scenario === 'multi' ? 2 : 1);
      expect(fixture.mcpExecutions).toBe(['mcp-same-window', 'pending-mix'].includes(scenario) ? 1 : 0);
      if (scenario === 'disable') {
        expect(receipt).toMatchObject({ content: [{ toolName: 'quiet_a' }, { toolName: 'mcp_read', output: { value: { code: 'E_SOURCE_UNAVAILABLE' } } }] });
        expect(fixture.models[1].toolNames).not.toContain('mcp_read');
      }
      expect(fixture.captures).toBe(expectedModels);
      expect(fixture.released).toEqual(Array.from({ length: expectedModels }, (_, i) => i + 1));
      testPassed = true;
    } catch (error) {
      failure = error instanceof Error ? error.stack : String(error);
      throw error;
    } finally {
      gate.resolve();
      if (driver) { driver.stop(); await driver['runInFlight']; driver.dispose(); }
      offGui?.(); offIM?.(); offMcp?.();
      await host?.dispose();
      await vi.runOnlyPendingTimersAsync();
      results.push({
        scenario, testPassed, failure, pendingBeforeReceipt, quietWindowStartedAt,
        modelCalls: fixture.models.length, quietExecutions: fixture.quietExecutions, mcpExecutions: fixture.mcpExecutions,
        imNotifications: fixture.events.filter(event => event.kind === 'im-source-update').length,
        sourceNotifications: fixture.events.filter(event => event.kind === 'mcp-source-update').length,
        captures: fixture.captures, released: [...fixture.released], networkCalls: externalNetwork.mock.calls.length,
        models: structuredClone(fixture.models), toolMessages: structuredClone(fixture.toolMessages),
        history: structuredClone([...fixture.history]), events: structuredClone(fixture.events),
      });
      diagnostics.push({ scenario, failure, console: fixture.diagnostics });
      vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
      await loopback.close();
    }
  });
});
