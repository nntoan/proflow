export function createMockHost(options = {}) {
  const {
    cwd = process.cwd(),
    flags = {},
    capabilities = { status: true, surface: true },
    sessionEntries = [],
    stateInitial = {},
    throwOnStateSet = false,
    uiOverrides = {},
  } = options;

  const hooks = new Map();
  const eventHandlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const agents = [];
  const flagDefs = new Map();
  const stateMap = new Map(Object.entries(stateInitial));
  const stateSubs = new Map();
  const storeMap = new Map();
  const entries = sessionEntries.map(entry => ({ ...entry }));
  const statusCalls = [];
  const notifications = [];
  const widgets = [];
  let refreshCount = 0;

  const ui = {
    capabilities: { ...capabilities },
    status: null,
    statusCalls,
    notifications,
    widgets,
    setStatus(text) {
      this.status = text;
      statusCalls.push(text);
      return { dispose() { this.status = null; } };
    },
    notify(message, level = 'notice') {
      notifications.push({ message, level });
      return { dispose() {} };
    },
    widget(definition) {
      widgets.push(definition);
      return { dispose() {} };
    },
    refreshWidgets() {
      refreshCount += 1;
    },
    pane() {
      return { write() {}, clear() {}, close() {} };
    },
    ...uiOverrides,
  };

  const session = {
    appendCustomEntry(entry) {
      entries.push({ ...entry });
      return { entryId: `e${entries.length}` };
    },
    getCustomEntries(query = {}) {
      return entries.filter(entry => !query.customType || entry.customType === query.customType);
    },
  };

  function addDisposable(map, key, value) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
    const list = map.get(key);
    return {
      dispose() {
        const i = list.indexOf(value);
        if (i >= 0) list.splice(i, 1);
      },
    };
  }

  const cmd = {
    name: 'deepstack',
    cwd,
    hooks(defs) {
      const disposables = [];
      for (const [name, fn] of Object.entries(defs || {})) {
        disposables.push(addDisposable(hooks, name, fn));
      }
      return { dispose() { for (const d of disposables) d.dispose(); } };
    },
    on(event, handler) {
      return addDisposable(eventHandlers, event, handler);
    },
    addFlag(name, def) {
      flagDefs.set(name, def);
      return { dispose() { flagDefs.delete(name); } };
    },
    getFlag(name) {
      if (Object.prototype.hasOwnProperty.call(flags, name)) return flags[name];
      return flagDefs.get(name)?.default;
    },
    addTool(tool) {
      const name = tool?.schema?.name ?? tool?.name ?? `tool-${tools.size}`;
      tools.set(name, tool);
      return { dispose() { tools.delete(name); } };
    },
    addCommand(command) {
      commands.set(command.name, command);
      return { dispose() { commands.delete(command.name); } };
    },
    addAgent(definition) {
      agents.push(definition);
      const index = agents.length - 1;
      return { dispose() { agents.splice(index, 1); } };
    },
    state: {
      get(key) {
        return stateMap.get(key);
      },
      set(key, value) {
        if (throwOnStateSet) throw new Error('state set failed');
        stateMap.set(key, value);
        for (const listener of stateSubs.get(key) ?? []) listener(value);
      },
      subscribe(key, listener) {
        if (!stateSubs.has(key)) stateSubs.set(key, []);
        const list = stateSubs.get(key);
        list.push(listener);
        return { dispose() { const i = list.indexOf(listener); if (i >= 0) list.splice(i, 1); } };
      },
    },
    store: {
      get(key) { return storeMap.get(key); },
      async set(key, value) { storeMap.set(key, value); },
      async delete(key) { storeMap.delete(key); },
    },
    session,
    ui,
  };

  function emit(event, payload) {
    for (const handler of eventHandlers.get(event) ?? []) handler(payload);
  }

  async function invokeHook(name, payload = {}) {
    const handlers = hooks.get(name) ?? [];
    let result;
    for (const handler of handlers) {
      const r = await handler(payload, { session, state: payload?.state });
      if (r !== undefined) result = r;
    }
    return result;
  }

  async function invokeAppendSystemPrompt(stateArg = {}) {
    const handlers = hooks.get('appendSystemPrompt') ?? [];
    const out = [];
    for (const handler of handlers) {
      const r = await handler({ state: stateArg }, { session });
      if (typeof r === 'string' && r.length > 0) out.push(r);
    }
    return out.length > 0 ? out.join('\n\n') : undefined;
  }

  async function callTool(name, input = {}) {
    const tool = tools.get(name);
    if (!tool) throw new Error(`tool not registered: ${name}`);
    return await tool.run({ input, runtime: {}, signal: undefined });
  }

  async function sessionStart(source = 'startup') {
    return invokeHook('onSessionStart', { source });
  }

  async function sessionEnd(reason = 'shutdown') {
    return invokeHook('onSessionEnd', { reason });
  }

  return {
    cmd,
    ui,
    state: stateMap,
    store: storeMap,
    entries,
    agents,
    tools,
    commands,
    flagDefs,
    hooks,
    eventHandlers,
    emit,
    invokeHook,
    invokeAppendSystemPrompt,
    callTool,
    sessionStart,
    sessionEnd,
    get refreshCount() { return refreshCount; },
  };
}
