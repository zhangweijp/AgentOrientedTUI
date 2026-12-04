import assert from 'node:assert/strict';

export function bindAuthor({
  appId = 'app', desktopId = 'desktop', instanceId = 'run', launchConfig, requestAttention,
} = {}) {
  const identity = { appId, instanceId };
  const pending = new Map();
  let receive;
  let declarations = [];
  let sequence = 0;
  let closing;
  const packet = (type, fields) => ({ type, id: 'request-' + ++sequence, ...fields });
  const request = (type, fields) => new Promise(resolve => {
    const message = packet(type, fields);
    pending.set(message.id, resolve);
    receive(message);
  });
  const requestNow = (type, fields) => {
    const message = packet(type, fields);
    let reply;
    pending.set(message.id, response => { reply = response; });
    receive(message);
    assert.ok(reply, 'Expected a synchronous ' + type + ' reply');
    return reply;
  };

  function connect(factory) {
    if (receive) throw new Error('The test connection already has an App');
    receive = factory.connect(message => {
      if (message.type === 'attention') requestAttention?.();
      if (message.type !== 'reply') return;
      assert.equal(message.appId, appId);
      assert.equal(message.instanceId, instanceId);
      const resolve = pending.get(message.id);
      assert.ok(resolve, 'Expected a pending request');
      pending.delete(message.id);
      resolve(message);
    });
    receive({ type: 'hello', protocol: 'aotui-app', major: 8, capabilities: ['attention'], requires: [] });
    const initialized = requestNow('initialize', { ...identity, desktopId, name: factory.app_name, toolsEnabled: true,
      capabilities: ['attention'], ...(launchConfig === undefined ? {} : { config: launchConfig }) });
    expectStatus(initialized, 'ready');
  }

  return {
    connect,
    async open(factory) {
      if (factory) connect(factory);
      const reply = await request('open');
      expectStatus(reply, 'done');
      declarations = reply.viewTypes;
      return reply.frame;
    },
    stop() { if (receive) expectStatus(requestNow('stop'), 'done'); },
    close() {
      if (receive) return closing ??= request('close');
      return Promise.resolve();
    },
    viewTypes: () => declarations,
    sample() {
      const response = requestNow('observe');
      if (response.status === 'projection_failed') {
        return { failure: { appId: response.appId, instanceId: response.instanceId,
          sourceEpoch: response.sourceEpoch, issue: response.issue } };
      }
      expectStatus(response, 'done');
      const { frame } = response;
      const tools = Object.create(null), refs = Object.create(null), viewContexts = Object.create(null);
      const openings = new Map();
      for (const { id, viewInstanceId } of frame.views) openings.set(id, viewInstanceId);
      const views = frame.views.map(({ tools: names, context, ...view }) => {
        const type = declarations.find(candidate => candidate.name === view.type);
        assert.ok(type);
        if (context !== undefined) viewContexts[view.id] = context;
        if ('staticText' in type)
          return { ...view, static: true, name: view.id, body: type.staticText, canClose: false, toolIds: [] };
        const toolIds = names.map(name => {
          const id = JSON.stringify([appId, type.name, name]);
          tools[id] = { ...type.tools.find(tool => tool.name === name), id, viewType: type.name, multiplicity: type.multiplicity };
          return id;
        });
        return { ...view, toolIds };
      });
      for (const { viewId, value, ...ref } of frame.refs) {
        const opening = openings.get(viewId);
        refs[JSON.stringify([viewId, opening, ref.id])] = { ...ref, ownerViewId: viewId,
          ownerViewInstanceId: opening, value };
      }
      return { frame, draft: { ...identity, sourceEpoch: frame.sourceEpoch, views, tools, refs,
        ...(Object.keys(viewContexts).length === 0 ? {} : { viewContexts }) } };
    },
    async invokeTool(tool, receiver, input, context) {
      const reply = await request('invoke', { ...identity, ...receiver, viewType: tool.viewType,
        operation: 'tool', tool: tool.name, input, ...(context === undefined ? {} : { context }) });
      expectStatus(reply, 'tool');
      return reply.terminal;
    },
    async closeView(viewType, receiver, context) {
      const reply = await request('invoke', { ...identity, ...receiver, viewType, operation: 'closeView',
        ...(context === undefined ? {} : { context }) });
      expectStatus(reply, 'tool');
      return reply.terminal;
    },
  };
}

function expectStatus(reply, status) {
  if (reply.status === 'failed') throw Object.assign(new Error(reply.issue.message), reply.issue);
  assert.equal(reply.status, status, JSON.stringify(reply));
}

export function staticCases(api) {
  const string = { type: 'string' };
  const inputSchema = { type: 'object', properties: { path: string }, required: ['path'] };
  const execute = () => ({ success: true });
  const declaration = () => ({ description: 'Inspect a working object.', inputSchema, execute });
  const define = declaration => api.defineViewType({ multiplicity: 'multiple', ...declaration });
  const make = (name = 'File', names = ['read']) => define({
    name, tools: Object.fromEntries(names.map(tool => [tool, declaration()])),
  });
  async function register(viewTypes) {
    const run = bindAuthor();
    try {
      await run.open(api.createApp({ app_name: 'files', initialize(app) {
        app.defineViewTypes(viewTypes);
        assert.equal(app.publish(() => []).ok, true);
      } }));
    } finally { await run.close(); }
  }
  const code = expected => error => error?.code === expected;
  const frozen = value => {
    if (value !== null && typeof value === 'object') {
      assert.equal(Object.isFrozen(value), true);
      for (const child of Object.values(value)) frozen(child);
    }
  };
  return [
    ['captures detached, normalized and deeply frozen static metadata', () => {
      const schema = { type: 'object', properties: {zeta: { type: 'string' }, alpha: { type: 'array', items: string }},
        required: ['zeta', 'alpha'] };
      const input = { description: 'Original.', inputSchema: schema, execute };
      const descriptor = define({ name: 'File', tools: { read: input } });
      const definition = descriptor.tools.read;
      assert.deepEqual(Object.keys(definition).sort(), ['description', 'execute', 'inputSchema']);
      assert.equal(definition.execute, execute);
      assert.equal(definition.inputSchema.additionalProperties, false);
      assert.equal(define({
        name: 'Open',
        tools: { read: { description: 'Read.', inputSchema: { ...inputSchema, additionalProperties: true }, execute } },
      }).tools.read.inputSchema.additionalProperties, true);
      assert.deepEqual(definition.inputSchema.required, ['alpha', 'zeta']);
      frozen(descriptor);
      input.description = 'Changed.';
      schema.properties.zeta.description = 'Changed schema.';
      assert.equal(definition.description, 'Original.');
      assert.equal(definition.inputSchema.properties.zeta.description, undefined);
      assert.equal(Object.isFrozen(input), false);
      assert.equal(Object.isFrozen(schema), false);
    }],
    ['rejects retired fields and invalid metadata before construction', () => {
      for (const extra of [{ execute: undefined }, { enabled: true }, { owner: {} }, { isMutating: true }]) {
        assert.throws(() => define({ name: 'File', tools: { read: { ...declaration(), ...extra } } }),
          code('TOOL_DEFINITION_INVALID'));
      }
      for (const invalid of [
        { name: '', tools: { read: declaration() } },
        { name: 'File', tools: { '': declaration() } },
        { name: 'File', tools: { 'A-B': declaration() } },
        { name: 'File', tools: { read: { ...declaration(), description: ' ' } } },
      ]) assert.throws(() => define(invalid), code('TOOL_DEFINITION_INVALID'));
    }],
    ['does not execute Tool, schema or collection accessors', () => {
      let reads = 0;
      const getter = { enumerable: true, get() { reads++; return 'unexpected'; } };
      const input = Object.defineProperty(declaration(), 'description', getter);
      const schema = { ...inputSchema, properties: { path: { type: 'string' } } };
      Object.defineProperty(schema.properties.path, 'description', getter);
      const tools = Object.defineProperty({}, 'read', getter);
      assert.throws(() => define({ name: 'File', tools: { read: input } }), code('TOOL_DEFINITION_INVALID'));
      assert.throws(() => define({ name: 'File', tools: { read: { ...declaration(), inputSchema: schema } } }), code('TOOL_SCHEMA_INVALID'));
      assert.throws(() => define({ name: 'File', tools }), code('TOOL_DEFINITION_INVALID'));
      assert.equal(reads, 0);
    }],
    ['captures Tool metadata with ordinary string property keys', async () => {
      const tools = Object.assign(Object.create(null), { constructor: declaration() });
      tools.__proto__ = { ...declaration(), description: 'Prototype-shaped name' };
      const descriptor = define({ name: 'File', tools });
      delete tools.__proto__;
      tools.constructor.description = 'Changed';
      assert.equal(descriptor.tools.constructor.description, 'Inspect a working object.');
      assert.equal(descriptor.tools.__proto__.description, 'Prototype-shaped name');
      assert.equal(Object.getPrototypeOf(descriptor.tools), null);
      await register([descriptor]);
    }],
    ['validates structural definitions and rejects duplicates', async () => {
      const page = make();
      await register([{ ...page }]);
      for (const value of [JSON.parse(JSON.stringify(page)), Object.create(page), {}, null,
        { ...page, tools: { read: { ...page.tools.read, execute: 1 } } }]) {
        await assert.rejects(register([value]), code('VIEW_TYPE_INVALID'));
      }
      await assert.rejects(register([page, make()]), code('VIEW_TYPE_DUPLICATE'));
      await assert.rejects(register([{ ...page, tools: { read: { ...page.tools.read, inputSchema: {} } } }]));
      await register([make('A'), make('B'), make('A_B', ['c']), make('C', ['A_B'])]);
    }],
    ['supports empty types and the business parameter pattern, and rejects unsupported schema', async () => {
      const empty = api.defineViewType({ multiplicity: 'multiple', name: 'Empty' });
      await register([empty]);
      const search = properties => define({ name: 'Search', tools: {
        search: { ...declaration(), inputSchema: { type: 'object', properties } },
      } });
      assert.throws(() => search({ path: { ...string, format: 'email' } }), code('TOOL_SCHEMA_UNSUPPORTED'));
      assert.throws(() => search({ path: { ...string, pattern: '^file$' } }),
        { code: 'TOOL_SCHEMA_UNSUPPORTED', path: '$.properties.path.pattern' });
      assert.equal(search({ pattern: string }).tools.search.inputSchema.properties.pattern.type, 'string');
    }],
  ];
}
