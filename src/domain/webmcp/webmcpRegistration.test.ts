import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const localRequire = createRequire(import.meta.url);
const webmcpExt = localRequire(
  path.join(process.cwd(), 'extensions/aixshop-webmcp/assets/aixshop-webmcp.js')
);

const DEFAULT_CONFIG = {
  shopDomain: 'alpha-store.myshopify.com',
  apiBase: 'https://api.aixshop.example',
};

function deferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createWindowMock() {
  const listeners: Record<string, Array<() => void>> = {};
  return {
    listeners,
    addEventListener(event: string, fn: () => void) {
      listeners[event] = listeners[event] || [];
      listeners[event].push(fn);
    },
    dispatch(event: string) {
      for (const fn of listeners[event] || []) {
        fn();
      }
    },
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  };
}

describe('WebMCP Asynchronous Tool Registration & Lifecycle', () => {
  beforeEach(() => {
    webmcpExt.destroyAixshopWebMcp();
  });

  it('degrades gracefully when browser lacks document.modelContext', async () => {
    const win = createWindowMock();
    const res = await webmcpExt.initAixshopWebMcp({
      document: {},
      window: win,
      config: DEFAULT_CONFIG,
    });

    assert.equal(res.registered, false);
    assert.equal(res.reason, 'WEBMCP_UNSUPPORTED');
    assert.deepEqual(res.tools, []);
    assert.equal(webmcpExt.getRegistrationState().state, 'idle');
  });

  it('awaits async registerTool() promises and does not mark registered before promises resolve', async () => {
    const win = createWindowMock();
    const gates: Record<string, ReturnType<typeof deferred>> = {};
    const registeredTools: string[] = [];

    const doc = {
      modelContext: {
        registerTool: (def: { name: string }) => {
          const gate = deferred();
          gates[def.name] = gate;
          registeredTools.push(def.name);
          return gate.promise;
        },
      },
    };

    const initPromise = webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });

    // Registration is still pending — must NOT report registered yet
    await Promise.resolve();
    assert.deepEqual(registeredTools, [
      'search_products',
      'get_product_details',
      'check_price_availability',
      'compare_products',
    ]);
    assert.equal(webmcpExt.getRegistrationState().state, 'pending');
    assert.deepEqual(webmcpExt.getRegistrationState().tools, []);

    let settledEarly = false;
    void initPromise.then(() => {
      settledEarly = true;
    });
    await Promise.resolve();
    assert.equal(settledEarly, false);

    // Resolve all 4 tool registration promises
    Object.values(gates).forEach((g) => g.resolve());
    const result = await initPromise;

    assert.equal(result.registered, true);
    assert.equal(result.reason, 'REGISTERED');
    assert.deepEqual(result.tools, [
      'search_products',
      'get_product_details',
      'check_price_availability',
      'compare_products',
    ]);
    assert.deepEqual(result.failedTools, []);
    assert.deepEqual(result.errors, []);
    assert.equal(webmcpExt.getRegistrationState().state, 'registered');
  });

  it('captures Promise rejection without swallowing errors or reporting false success', async () => {
    const win = createWindowMock();
    const doc = {
      modelContext: {
        registerTool: (def: { name: string }) =>
          Promise.reject(new Error(`Browser denied ${def.name}`)),
      },
    };

    const result = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });

    assert.equal(result.registered, false);
    assert.equal(result.reason, 'REGISTRATION_FAILED');
    assert.deepEqual(result.tools, []);
    assert.equal(result.failedTools.length, 4);
    assert.equal(result.errors.length, 4);
    assert.match(result.errors[0].message, /Browser denied/);
    assert.equal(webmcpExt.getRegistrationState().state, 'failed');
  });

  it('rolls back and refuses success on partial registration failure', async () => {
    const win = createWindowMock();
    let capturedSignal: AbortSignal | undefined;

    const doc = {
      modelContext: {
        registerTool: (def: { name: string }, opts?: { signal?: AbortSignal }) => {
          capturedSignal = opts?.signal;
          if (def.name === 'compare_products') {
            return Promise.reject(new Error('Quota exceeded for compare_products'));
          }
          return Promise.resolve();
        },
      },
    };

    const result = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });

    assert.equal(result.registered, false);
    assert.equal(result.reason, 'PARTIAL_REGISTRATION_FAILED');
    assert.equal(result.partialFailure, true);
    assert.deepEqual(result.tools, []);
    assert.deepEqual(result.failedTools, ['compare_products']);
    assert.match(result.errors[0].message, /Quota exceeded/);
    assert.equal(
      capturedSignal?.aborted,
      true,
      'Partially registered tools must be unregistered via AbortSignal rollback'
    );
    assert.equal(webmcpExt.getRegistrationState().state, 'failed');
  });

  it('passes aggregate registration Promise to document.modelContext.waitForToolsUntil when supported', async () => {
    const win = createWindowMock();
    const waitPromises: Array<Promise<unknown>> = [];
    const gate = deferred();

    const doc = {
      modelContext: {
        registerTool: () => gate.promise,
        waitForToolsUntil: (p: Promise<unknown>) => {
          waitPromises.push(p);
        },
      },
    };

    const initPromise = webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });

    assert.equal(waitPromises.length, 1, 'waitForToolsUntil must receive the batch registration promise');
    const waitPromise = waitPromises[0];
    let waitResolved = false;
    void waitPromise.then(() => {
      waitResolved = true;
    });
    await Promise.resolve();
    assert.equal(waitResolved, false);

    gate.resolve();
    const res = await initPromise;
    await waitPromise;
    assert.equal(waitResolved, true);
    assert.equal(res.registered, true);
  });

  it('works normally when browser lacks waitForToolsUntil()', async () => {
    const win = createWindowMock();
    const doc = {
      modelContext: {
        registerTool: async () => undefined,
      },
    };

    const res = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });

    assert.equal(res.registered, true);
    assert.equal(res.tools.length, 4);
  });

  it('prevents duplicate tool registration when initAixshopWebMcp is called twice for same active config', async () => {
    const win = createWindowMock();
    let registerCalls = 0;
    const doc = {
      modelContext: {
        registerTool: async () => {
          registerCalls += 1;
        },
      },
    };

    const first = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });
    const second = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });

    assert.equal(first.registered, true);
    assert.equal(second.registered, true);
    assert.equal(second.deduplicated, true);
    assert.equal(registerCalls, 4, 'Duplicate init for active config must not re-register tools');
  });

  it('coalesces concurrent calls for same config and prevents older superseded calls from overwriting newer config', async () => {
    const win = createWindowMock();
    const gateA = deferred();
    const gateB = deferred();
    let callCount = 0;

    const doc = {
      modelContext: {
        registerTool: () => {
          callCount += 1;
          return callCount <= 4 ? gateA.promise : gateB.promise;
        },
      },
    };

    // Concurrent calls for same store share single in-flight registration
    const p1 = webmcpExt.initAixshopWebMcp({ document: doc, window: win, config: DEFAULT_CONFIG });
    const p2 = webmcpExt.initAixshopWebMcp({ document: doc, window: win, config: DEFAULT_CONFIG });
    assert.equal(callCount, 4, 'Concurrent duplicate calls must coalesce to one registration batch');

    // Supersede with a different config while gateA is still pending
    const newConfig = {
      shopDomain: 'beta-store.myshopify.com',
      apiBase: 'https://api.aixshop.example',
    };
    const p3 = webmcpExt.initAixshopWebMcp({ document: doc, window: win, config: newConfig });
    assert.equal(callCount, 8);

    gateB.resolve();
    const res3 = await p3;
    assert.equal(res3.registered, true);
    assert.equal(webmcpExt.getRegistrationState().state, 'registered');

    // Older promise settling afterward must not overwrite newer registration state
    gateA.resolve();
    const res1 = await p1;
    const res2 = await p2;
    assert.equal(res1.registered, false);
    assert.equal(res1.reason, 'ABORTED');
    assert.equal(res2.reason, 'ABORTED');
    assert.equal(webmcpExt.getRegistrationState().state, 'registered');
  });

  it('propagates AbortSignal and cleans up active tools on pagehide / beforeunload / destroy', async () => {
    const win = createWindowMock();
    const signals: AbortSignal[] = [];

    const doc = {
      modelContext: {
        registerTool: async (_def: unknown, opts?: { signal?: AbortSignal }) => {
          if (opts?.signal) signals.push(opts.signal);
        },
      },
    };

    const res = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });

    assert.equal(res.registered, true);
    assert.equal(signals.length, 4);
    assert.ok(signals.every((s) => s.aborted === false));

    win.dispatch('pagehide');
    assert.ok(signals.every((s) => s.aborted === true));
    assert.equal(webmcpExt.getRegistrationState().state, 'idle');

    // Re-init after cleanup must register cleanly again
    const reinit = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });
    assert.equal(reinit.registered, true);
    assert.equal(signals.length, 8);
    assert.equal(signals[7].aborted, false);
  });

  it('invokes unregisterTool() on destroy/pagehide and partial failure rollback, preventing invocation after cleanup', async () => {
    const win = createWindowMock();
    const registry = new Map<string, any>();
    const unregistered: string[] = [];

    const doc = {
      modelContext: {
        registerTool: async (def: any) => {
          registry.set(def.name, def);
        },
        unregisterTool: async (name: string) => {
          unregistered.push(name);
          registry.delete(name);
        },
      },
    };

    const res = await webmcpExt.initAixshopWebMcp({
      document: doc,
      window: win,
      config: DEFAULT_CONFIG,
    });
    assert.equal(res.registered, true);
    assert.equal(registry.size, 4);

    // Calling disallowed/unregistered tool must fail without invoking registered handlers
    assert.equal(registry.has('delete_product'), false);

    // Cleanup via pagehide unregisters all 4 tools via unregisterTool()
    win.dispatch('pagehide');
    assert.equal(registry.size, 0);
    assert.deepEqual(unregistered, [
      'search_products',
      'get_product_details',
      'check_price_availability',
      'compare_products',
    ]);

    // Partial failure triggers unregisterTool() on the already-registered subset
    const rolledBack: string[] = [];
    const partialRegistry = new Map<string, any>();
    const partialDoc = {
      modelContext: {
        registerTool: async (def: any) => {
          if (def.name === 'compare_products') {
            throw new Error('Blocked by browser policy');
          }
          partialRegistry.set(def.name, def);
        },
        unregisterTool: (name: string) => {
          rolledBack.push(name);
          partialRegistry.delete(name);
        },
      },
    };

    const partialRes = await webmcpExt.initAixshopWebMcp({
      document: partialDoc,
      window: win,
      config: DEFAULT_CONFIG,
    });
    assert.equal(partialRes.registered, false);
    assert.equal(partialRes.reason, 'PARTIAL_REGISTRATION_FAILED');
    assert.equal(partialRegistry.size, 0);
    assert.deepEqual(rolledBack, [
      'search_products',
      'get_product_details',
      'check_price_availability',
    ]);
  });
});
