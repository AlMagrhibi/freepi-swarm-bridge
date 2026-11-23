// runtime-doubles.mjs — Faithful test doubles for the PROVEN FreePi extension surface.
//
// Sources of truth (verified this release):
//   - dist/core/extensions/types.d.ts  → ExtensionAPI + ExtensionContext members
//   - dist/core/extensions/loader.js   → registerCommand(name, {description, handler}) validation
//   - live p0.2.0 bridge + lead-model-observer (ctx capture pattern, modelRegistry.find usage)
//
// Strictness contract: accessing ANY property outside the documented surface THROWS, so a code
// path that assumes a non-existent API (the p0.3.1 bug) fails loudly instead of silently working
// against a lie. No mock may expose properties the real runtime does not have.

export const PI_SURFACE = [
  "on",
  "registerCommand",
  "sendUserMessage",
  "setModel", // (model) => Promise<boolean> — false when auth is missing
  "getThinkingLevel", // () => ThinkingLevel
  "setThinkingLevel", // (level) => void — clamped to model capabilities
];

export const CTX_SURFACE = [
  "mode",
  "hasUI",
  "cwd",
  "sessionManager", // .getSessionId()
  "modelRegistry", // .find(provider, id) | .getAvailable() | .hasConfiguredAuth(model)
  "model", // Model<any> | undefined
  "getModel", // () => Model<any> | undefined
  "thinkingLevel", // ThinkingLevel | undefined (optional on the real ctx)
  "isIdle", // () => boolean
  "ui", // .notify(message, type?)
];

function strict(obj, allowed, name) {
  const set = new Set(allowed);
  return new Proxy(obj, {
    get(target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (!set.has(prop)) {
        throw new Error(`STRICT-DOUBLE: ${name}.${String(prop)} does not exist on the real FreePi surface`);
      }
      const v = target[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * Build a strict pi + ctx pair.
 *   state = { model, thinking, idle, registry: { "provider/id": modelView } }
 * Every mutation goes through the same state object the tests manipulate directly.
 */
export function makeStrictRuntime(sessionId, state) {
  const handlers = new Map();
  const sent = [];
  const notifyLog = [];

  const piImpl = {
    on: (ev, h) => handlers.set(ev, h),
    registerCommand: (name, def) => handlers.set(`cmd:${name}`, def),
    sendUserMessage: (txt) => sent.push(txt),
    setModel: async (m) => {
      const found = state.registry[`${m.provider}/${m.id}`];
      if (!found) return false;
      state.model = { ...found };
      state.setModelCalls = (state.setModelCalls ?? 0) + 1;
      return true;
    },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (l) => {
      state.thinking = l;
      state.setThinkingCalls = (state.setThinkingCalls ?? 0) + 1;
    },
  };

  const ctxImpl = {
    mode: "tui",
    hasUI: true,
    cwd: state.cwd ?? process.cwd(),
    sessionManager: { getSessionId: () => sessionId },
    modelRegistry: {
      find: (provider, id) => state.registry[`${provider}/${id}`],
      getAvailable: () => Object.values(state.registry),
      hasConfiguredAuth: () => true,
    },
    get model() {
      return state.model;
    },
    getModel: () => state.model,
    thinkingLevel: undefined,
    isIdle: () => state.idle !== false,
    ui: {
      notify: (message, type) => notifyLog.push({ message, type: type ?? "info" }),
    },
  };

  const pi = strict(piImpl, PI_SURFACE, "pi");
  const ctx = strict(ctxImpl, CTX_SURFACE, "ctx");
  const cmdCtx = strict(
    { ui: { notify: (message, type) => notifyLog.push({ message, type: type ?? "info" }) } },
    ["ui"],
    "cmdCtx",
  );

  const fireSessionStart = () => handlers.get("session_start")?.({}, ctx);
  const fireSessionShutdown = () => handlers.get("session_shutdown")?.({}, ctx);
  const callCommand = (name, args = "") => {
    const def = handlers.get(`cmd:${name}`);
    if (!def) return undefined;
    return def.handler(args, cmdCtx);
  };

  /**
   * WorkerSyncCtx view built EXACTLY the way extension-unified builds it in production:
   * model/registry reads go through the strict ctx (modelRegistry.find), thinking through pi.
   * Capability probe mirrors pi-ai's getSupportedThinkingLevels (defaultSupported logic).
   */
  const buildSyncCtx = () => ({
    workerId: state.workerId ?? "w-test",
    sessionId,
    getModel: () => (ctx.model ? { ...ctx.model } : undefined),
    setModel: async (m) => !!(await pi.setModel(m)),
    getThinkingLevel: () => pi.getThinkingLevel(),
    setThinkingLevel: (l) => pi.setThinkingLevel(l),
    isIdle: () => ctx.isIdle(),
    findModel: (key) => {
      const [provider, id] = key.split("/");
      const found = ctx.modelRegistry.find(provider, id);
      return found ? { ...found } : undefined;
    },
    supportedThinkingLevels: (m) => {
      const all = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
      if (!m.reasoning) return ["off"];
      return all.filter((level) => {
        const mapped = m.thinkingLevelMap?.[level];
        if (mapped === null) return false;
        if (level === "xhigh" || level === "max") return mapped !== undefined;
        return true;
      });
    },
  });

  return { pi, ctx, handlers, sent, notifyLog, state, fireSessionStart, fireSessionShutdown, callCommand, buildSyncCtx };
}
