(function (root) {
  'use strict';

  var REQUEST_TIMEOUT_MS = 10000;
  var MAX_SEARCH_LIMIT = 20;
  var MIN_COMPARE_PRODUCTS = 2;
  var MAX_COMPARE_PRODUCTS = 4;
  var PRODUCT_REF_RE = /^[a-zA-Z0-9_-]{1,128}$/;

  var activeController = null;
  var activeInitPromise = null;
  var activeInitKey = null;
  var activeModelContext = null;
  var activeToolNames = [];
  var activeState = 'idle';
  var activeResult = null;
  var currentGeneration = 0;
  var boundWindows = typeof WeakSet === 'function' ? new WeakSet() : [];

  function isWebMcpSupported(doc) {
    return Boolean(
      doc &&
        typeof doc === 'object' &&
        'modelContext' in doc &&
        doc.modelContext &&
        typeof doc.modelContext.registerTool === 'function'
    );
  }

  function validateHttpsApiBase(rawBase) {
    if (typeof rawBase !== 'string') return null;
    var trimmed = rawBase.trim();
    if (!trimmed) return null;
    try {
      var parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        return null;
      }
      return parsed.origin;
    } catch (_err) {
      return null;
    }
  }

  function normalizeShopDomain(rawShop) {
    if (typeof rawShop !== 'string') return null;
    var cleaned = rawShop.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(cleaned)) {
      return null;
    }
    return cleaned;
  }

  function cleanString(value, maxLen) {
    if (typeof value !== 'string') return '';
    return value.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }

  function isValidProductRef(ref) {
    return typeof ref === 'string' && PRODUCT_REF_RE.test(ref.trim());
  }

  function buildCombinedAbortSignal(registrationSignal, invocationSignal, timeoutMs) {
    if (typeof AbortController !== 'function') {
      return { signal: undefined, cleanup: function () {} };
    }
    var controller = new AbortController();
    var timerId = null;

    function abortWithReason(sourceSignal) {
      if (!controller.signal.aborted) {
        controller.abort(sourceSignal ? sourceSignal.reason : undefined);
      }
    }

    function onRegistrationAbort() {
      abortWithReason(registrationSignal);
    }

    function onInvocationAbort() {
      abortWithReason(invocationSignal);
    }

    if (registrationSignal) {
      if (registrationSignal.aborted) {
        abortWithReason(registrationSignal);
      } else if (typeof registrationSignal.addEventListener === 'function') {
        registrationSignal.addEventListener('abort', onRegistrationAbort, { once: true });
      }
    }

    if (invocationSignal) {
      if (invocationSignal.aborted) {
        abortWithReason(invocationSignal);
      } else if (typeof invocationSignal.addEventListener === 'function') {
        invocationSignal.addEventListener('abort', onInvocationAbort, { once: true });
      }
    }

    if (typeof setTimeout === 'function' && timeoutMs > 0) {
      timerId = setTimeout(function () {
        if (!controller.signal.aborted) {
          controller.abort(new Error('WebMCP request timed out'));
        }
      }, timeoutMs);
    }

    return {
      signal: controller.signal,
      cleanup: function () {
        if (timerId !== null && typeof clearTimeout === 'function') {
          clearTimeout(timerId);
          timerId = null;
        }
        if (registrationSignal && typeof registrationSignal.removeEventListener === 'function') {
          registrationSignal.removeEventListener('abort', onRegistrationAbort);
        }
        if (invocationSignal && typeof invocationSignal.removeEventListener === 'function') {
          invocationSignal.removeEventListener('abort', onInvocationAbort);
        }
      },
    };
  }

  async function fetchReadOnlyJson(fetchFn, url, registrationSignal, invocationSignal) {
    var combined = buildCombinedAbortSignal(registrationSignal, invocationSignal, REQUEST_TIMEOUT_MS);
    try {
      if (combined.signal && combined.signal.aborted) {
        return {
          status: 'ABORTED',
          error: 'Tool invocation was cancelled before sending request.',
        };
      }

      var response = await fetchFn(url, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        headers: {
          Accept: 'application/json',
        },
        signal: combined.signal,
      });

      var payload = null;
      try {
        payload = await response.json();
      } catch (_parseErr) {
        payload = null;
      }

      if (!response.ok) {
        return {
          status: 'ERROR',
          httpStatus: response.status,
          code: (payload && payload.code) || 'REQUEST_FAILED',
          error: (payload && payload.error) || 'Failed to read public catalog data.',
        };
      }

      return payload || { status: 'ERROR', error: 'Empty response received from catalog endpoint.' };
    } catch (err) {
      if (combined.signal && combined.signal.aborted) {
        return {
          status: 'ABORTED',
          code: 'REQUEST_ABORTED',
          error: 'WebMCP request was cancelled or timed out.',
        };
      }
      return {
        status: 'ERROR',
        code: 'NETWORK_ERROR',
        error: err && err.message ? err.message : 'Unable to reach public catalog endpoint.',
      };
    } finally {
      combined.cleanup();
    }
  }

  function createWebMcpToolDefinitions(config, deps) {
    var apiBase = validateHttpsApiBase(config && config.apiBase);
    var shopDomain = normalizeShopDomain(config && config.shopDomain);
    if (!apiBase || !shopDomain) {
      return [];
    }

    var fetchFn = (deps && deps.fetchFn) || (typeof root.fetch === 'function' ? root.fetch.bind(root) : null);
    if (!fetchFn) {
      return [];
    }

    var registrationSignal = deps && deps.registrationSignal;

    return [
      {
        name: 'search_products',
        title: 'Search Store Products',
        description:
          'Search public active products in this store catalog by keyword query and optional category or brand filters. Read-only.',
        inputSchema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Search keywords matching product name, brand, category, or description.',
              maxLength: 120,
            },
            category: {
              type: 'string',
              description: 'Optional product category filter.',
              maxLength: 80,
            },
            brand: {
              type: 'string',
              description: 'Optional brand/vendor filter.',
              maxLength: 80,
            },
            limit: {
              type: 'integer',
              description: 'Maximum number of products to return (1-20, default 10).',
              minimum: 1,
              maximum: MAX_SEARCH_LIMIT,
            },
          },
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            query: { type: 'string' },
            limit_applied: { type: 'integer' },
            total_matched: { type: 'integer' },
            products: { type: 'array' },
          },
        },
        annotations: {
          readOnlyHint: true,
        },
        execute: async function (input, client) {
          var raw = input && typeof input === 'object' ? input : {};
          var query = cleanString(raw.query, 120);
          var category = cleanString(raw.category, 80);
          var brand = cleanString(raw.brand, 80);
          if (!query && !category && !brand) {
            return {
              status: 'INVALID_INPUT',
              code: 'SEARCH_CRITERIA_REQUIRED',
              error: 'Provide a search query or a category/brand filter.',
            };
          }

          var params = new URLSearchParams();
          params.set('shop', shopDomain);
          if (query) params.set('query', query);
          if (category) params.set('category', category);
          if (brand) params.set('brand', brand);
          if (raw.limit !== undefined && raw.limit !== null && raw.limit !== '') {
            var parsedLimit = Number(raw.limit);
            if (!Number.isInteger(parsedLimit) || parsedLimit < 1) {
              return {
                status: 'INVALID_INPUT',
                code: 'INVALID_LIMIT',
                error: 'limit must be a positive integer up to ' + MAX_SEARCH_LIMIT + '.',
              };
            }
            params.set('limit', String(Math.min(parsedLimit, MAX_SEARCH_LIMIT)));
          }

          var endpoint = apiBase + '/api/webmcp/public/products/search?' + params.toString();
          return fetchReadOnlyJson(fetchFn, endpoint, registrationSignal, client && client.signal);
        },
      },
      {
        name: 'get_product_details',
        title: 'Get Public Product Details',
        description:
          'Retrieve detailed public product information, variants, options, images, and canonical URL for a specific product. Read-only.',
        inputSchema: {
          type: 'object',
          properties: {
            product_id: {
              type: 'string',
              description: 'Public product ID or Shopify product handle.',
              minLength: 1,
              maxLength: 128,
            },
          },
          required: ['product_id'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            product: { type: 'object' },
          },
        },
        annotations: {
          readOnlyHint: true,
        },
        execute: async function (input, client) {
          var raw = input && typeof input === 'object' ? input : {};
          var productId = typeof raw.product_id === 'string' ? raw.product_id.trim() : '';
          if (!isValidProductRef(productId)) {
            return {
              status: 'INVALID_INPUT',
              code: 'INVALID_PRODUCT_REF',
              error: 'product_id must be a valid alphanumeric product identifier or handle.',
            };
          }

          var params = new URLSearchParams();
          params.set('shop', shopDomain);
          var endpoint =
            apiBase +
            '/api/webmcp/public/products/' +
            encodeURIComponent(productId) +
            '?' +
            params.toString();
          return fetchReadOnlyJson(fetchFn, endpoint, registrationSignal, client && client.signal);
        },
      },
      {
        name: 'check_price_availability',
        title: 'Check Verified Price & Availability',
        description:
          'Verify current public price, currency, availability status, timestamp, and provenance for a product or variant. Returns NOT_VERIFIED if unverified. Read-only.',
        inputSchema: {
          type: 'object',
          properties: {
            product_id: {
              type: 'string',
              description: 'Public product ID or Shopify product handle.',
              minLength: 1,
              maxLength: 128,
            },
            variant_id: {
              type: 'string',
              description: 'Optional public variant ID.',
              minLength: 1,
              maxLength: 128,
            },
          },
          required: ['product_id'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            product_id: { type: 'string' },
            verification_status: { type: 'string' },
            price: { type: ['number', 'null'] },
            currency: { type: ['string', 'null'] },
            availability: { type: 'string' },
            last_updated_at: { type: ['string', 'null'] },
            data_source: { type: 'string' },
            reliability_note: { type: 'string' },
            freshness: { type: 'object' },
          },
        },
        annotations: {
          readOnlyHint: true,
        },
        execute: async function (input, client) {
          var raw = input && typeof input === 'object' ? input : {};
          var productId = typeof raw.product_id === 'string' ? raw.product_id.trim() : '';
          if (!isValidProductRef(productId)) {
            return {
              status: 'INVALID_INPUT',
              code: 'INVALID_PRODUCT_REF',
              error: 'product_id must be a valid alphanumeric product identifier or handle.',
            };
          }

          var params = new URLSearchParams();
          params.set('shop', shopDomain);

          if (raw.variant_id !== undefined && raw.variant_id !== null && raw.variant_id !== '') {
            var variantId = typeof raw.variant_id === 'string' ? raw.variant_id.trim() : '';
            if (!isValidProductRef(variantId)) {
              return {
                status: 'INVALID_INPUT',
                code: 'INVALID_VARIANT_REF',
                error: 'variant_id must be a valid alphanumeric variant identifier.',
              };
            }
            params.set('variant_id', variantId);
          }

          var endpoint =
            apiBase +
            '/api/webmcp/public/products/' +
            encodeURIComponent(productId) +
            '/availability?' +
            params.toString();
          return fetchReadOnlyJson(fetchFn, endpoint, registrationSignal, client && client.signal);
        },
      },
      {
        name: 'compare_products',
        title: 'Compare Store Products',
        description:
          'Compare 2 to 4 public products from the same store using verified catalog metadata and public specifications, explicitly reporting unit or currency differences. Read-only.',
        inputSchema: {
          type: 'object',
          properties: {
            product_ids: {
              type: 'array',
              description: 'List of 2 to 4 distinct product IDs or handles from this store.',
              items: { type: 'string', minLength: 1, maxLength: 128 },
              minItems: MIN_COMPARE_PRODUCTS,
              maxItems: MAX_COMPARE_PRODUCTS,
            },
          },
          required: ['product_ids'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            products_compared: { type: 'integer' },
            products: { type: 'array' },
            comparable_spec_keys: { type: 'array' },
            comparison_limitations: { type: 'array' },
          },
        },
        annotations: {
          readOnlyHint: true,
        },
        execute: async function (input, client) {
          var raw = input && typeof input === 'object' ? input : {};
          var rawList = Array.isArray(raw.product_ids) ? raw.product_ids : [];
          var deduped = [];
          var seen = {};
          for (var i = 0; i < rawList.length; i++) {
            var ref = typeof rawList[i] === 'string' ? rawList[i].trim() : '';
            if (!isValidProductRef(ref)) {
              return {
                status: 'INVALID_INPUT',
                code: 'INVALID_PRODUCT_REF',
                error: 'All product_ids entries must be valid product identifiers.',
              };
            }
            if (!seen[ref]) {
              seen[ref] = true;
              deduped.push(ref);
            }
          }

          if (deduped.length < MIN_COMPARE_PRODUCTS || deduped.length > MAX_COMPARE_PRODUCTS) {
            return {
              status: 'INVALID_INPUT',
              code: 'INVALID_COMPARE_COUNT',
              error:
                'Comparison requires between ' +
                MIN_COMPARE_PRODUCTS +
                ' and ' +
                MAX_COMPARE_PRODUCTS +
                ' distinct product IDs.',
            };
          }

          var params = new URLSearchParams();
          params.set('shop', shopDomain);
          params.set('product_ids', deduped.join(','));

          var endpoint = apiBase + '/api/webmcp/public/products/compare?' + params.toString();
          return fetchReadOnlyJson(fetchFn, endpoint, registrationSignal, client && client.signal);
        },
      },
    ];
  }

  function isWindowBound(win) {
    if (!win) return true;
    if (typeof WeakSet === 'function' && boundWindows instanceof WeakSet) {
      return boundWindows.has(win);
    }
    return Array.isArray(boundWindows) && boundWindows.indexOf(win) !== -1;
  }

  function markWindowBound(win) {
    if (!win) return;
    if (typeof WeakSet === 'function' && boundWindows instanceof WeakSet) {
      boundWindows.add(win);
    } else if (Array.isArray(boundWindows) && boundWindows.indexOf(win) === -1) {
      boundWindows.push(win);
    }
  }

  function formatRegistrationError(err) {
    if (err && typeof err === 'object' && typeof err.message === 'string' && err.message) {
      return err.message;
    }
    if (typeof err === 'string' && err) {
      return err;
    }
    return 'Tool registration failed';
  }

  function readDomConfig(doc) {
    if (!doc || typeof doc.getElementById !== 'function') return null;
    var el = doc.getElementById('aixshop-webmcp-config');
    if (!el || typeof el.getAttribute !== 'function') return null;
    return {
      shopDomain: el.getAttribute('data-shop-domain') || '',
      apiBase: el.getAttribute('data-api-base') || '',
      currency: el.getAttribute('data-currency') || '',
      locale: el.getAttribute('data-locale') || '',
    };
  }

  function unregisterRegisteredTools(modelContext, toolNames) {
    if (!modelContext || typeof modelContext.unregisterTool !== 'function' || !Array.isArray(toolNames)) {
      return;
    }
    for (var i = 0; i < toolNames.length; i++) {
      try {
        var unregRes = modelContext.unregisterTool(toolNames[i]);
        if (unregRes && typeof unregRes.catch === 'function') {
          unregRes.catch(function () {});
        }
      } catch (_unregErr) {
        // Ignore teardown errors when browser modelContext already unregistered or tore down
      }
    }
  }

  function destroyAixshopWebMcp() {
    currentGeneration += 1;
    var controllerToAbort = activeController;
    var modelContextToClean = activeModelContext;
    var namesToClean = activeToolNames.slice();
    activeController = null;
    activeInitPromise = null;
    activeInitKey = null;
    activeModelContext = null;
    activeToolNames = [];
    activeState = 'idle';
    activeResult = null;
    if (controllerToAbort) {
      try {
        controllerToAbort.abort();
      } catch (_err) {
        // Ignore teardown errors
      }
    }
    unregisterRegisteredTools(modelContextToClean, namesToClean);
  }

  function getRegistrationState() {
    return {
      state: activeState,
      generation: currentGeneration,
      tools: activeResult && Array.isArray(activeResult.tools) ? activeResult.tools.slice() : [],
    };
  }

  async function initAixshopWebMcp(options) {
    var doc = (options && options.document) || (typeof document !== 'undefined' ? document : null);
    var win = (options && options.window) || root;
    var fetchFn = (options && options.fetch) || (win && typeof win.fetch === 'function' ? win.fetch.bind(win) : null);

    if (!isWebMcpSupported(doc)) {
      return {
        registered: false,
        reason: 'WEBMCP_UNSUPPORTED',
        tools: [],
        failedTools: [],
        errors: [],
      };
    }

    var config = (options && options.config) || readDomConfig(doc);
    var shopDomain = normalizeShopDomain(config && config.shopDomain);
    var apiBase = validateHttpsApiBase(config && config.apiBase);
    if (!shopDomain || !apiBase) {
      return {
        registered: false,
        reason: 'MISSING_OR_INVALID_CONFIG',
        tools: [],
        failedTools: [],
        errors: [],
      };
    }

    var initKey = shopDomain + '|' + apiBase;
    var isControllerAlive = Boolean(activeController && !activeController.signal.aborted);

    if (
      activeInitKey === initKey &&
      activeModelContext === doc.modelContext &&
      isControllerAlive
    ) {
      if (activeState === 'pending' && activeInitPromise) {
        return activeInitPromise;
      }
      if (activeState === 'registered' && activeResult) {
        return {
          registered: true,
          reason: 'REGISTERED',
          tools: activeResult.tools.slice(),
          failedTools: [],
          errors: [],
          deduplicated: true,
          abortController: activeController,
        };
      }
    }

    destroyAixshopWebMcp();

    var myGeneration = currentGeneration;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeController = controller;
    activeInitKey = initKey;
    activeModelContext = doc.modelContext;
    activeState = 'pending';
    activeResult = null;

    if (!isWindowBound(win) && win && typeof win.addEventListener === 'function') {
      markWindowBound(win);
      win.addEventListener('pagehide', destroyAixshopWebMcp);
      win.addEventListener('beforeunload', destroyAixshopWebMcp);
    }

    var registrationSignal = controller ? controller.signal : undefined;
    var tools = createWebMcpToolDefinitions(
      { shopDomain: shopDomain, apiBase: apiBase },
      { fetchFn: fetchFn, registrationSignal: registrationSignal }
    );

    if (tools.length === 0) {
      if (myGeneration === currentGeneration) {
        activeState = 'failed';
        activeInitPromise = null;
      }
      return {
        registered: false,
        reason: 'REGISTRATION_FAILED',
        tools: [],
        failedTools: [],
        errors: [{ tool: null, message: 'No valid WebMCP tools could be prepared.' }],
      };
    }

    activeToolNames = tools.map(function (t) {
      return t.name;
    });

    var runPromise = (async function () {
      var perToolPromises = tools.map(function (toolDef) {
        try {
          var regResult = doc.modelContext.registerTool(
            toolDef,
            registrationSignal ? { signal: registrationSignal } : undefined
          );
          return Promise.resolve(regResult).then(
            function () {
              return { status: 'fulfilled', tool: toolDef.name };
            },
            function (err) {
              return {
                status: 'rejected',
                tool: toolDef.name,
                error: formatRegistrationError(err),
              };
            }
          );
        } catch (syncErr) {
          return Promise.resolve({
            status: 'rejected',
            tool: toolDef.name,
            error: formatRegistrationError(syncErr),
          });
        }
      });

      var batchPromise = Promise.all(perToolPromises);

      if (typeof doc.modelContext.waitForToolsUntil === 'function') {
        try {
          var waitResult = doc.modelContext.waitForToolsUntil(batchPromise);
          if (waitResult && typeof waitResult.catch === 'function') {
            waitResult.catch(function () {});
          }
        } catch (_waitErr) {
          // Do not fail registration if host waitForToolsUntil throws synchronously
        }
      }

      var outcomes = await batchPromise;
      var registeredNames = [];
      var failedTools = [];
      var errors = [];

      for (var i = 0; i < outcomes.length; i++) {
        var outcome = outcomes[i];
        if (outcome.status === 'fulfilled') {
          registeredNames.push(outcome.tool);
        } else {
          failedTools.push(outcome.tool);
          errors.push({ tool: outcome.tool, message: outcome.error });
        }
      }

      var isSuperseded = myGeneration !== currentGeneration;
      var isAborted = Boolean(controller && controller.signal.aborted);

      if (isSuperseded || isAborted) {
        if (controller && !controller.signal.aborted) {
          try {
            controller.abort();
          } catch (_abortErr) {}
        }
        unregisterRegisteredTools(doc.modelContext, registeredNames);
        return {
          registered: false,
          reason: 'ABORTED',
          tools: [],
          failedTools: failedTools,
          errors: errors,
          superseded: isSuperseded,
        };
      }

      if (failedTools.length > 0 || registeredNames.length !== tools.length) {
        if (controller && !controller.signal.aborted) {
          try {
            controller.abort();
          } catch (_rollbackErr) {}
        }
        unregisterRegisteredTools(doc.modelContext, registeredNames);
        activeState = 'failed';
        activeInitPromise = null;
        activeResult = null;
        if (activeController === controller) {
          activeController = null;
          activeToolNames = [];
        }
        return {
          registered: false,
          reason: registeredNames.length > 0 ? 'PARTIAL_REGISTRATION_FAILED' : 'REGISTRATION_FAILED',
          partialFailure: registeredNames.length > 0,
          tools: [],
          failedTools: failedTools,
          errors: errors,
          abortController: controller,
        };
      }

      var successResult = {
        registered: true,
        reason: 'REGISTERED',
        tools: registeredNames,
        failedTools: [],
        errors: [],
        abortController: controller,
      };
      activeState = 'registered';
      activeInitPromise = null;
      activeResult = successResult;
      return successResult;
    })();

    activeInitPromise = runPromise;
    return runPromise;
  }

  var api = {
    isWebMcpSupported: isWebMcpSupported,
    validateHttpsApiBase: validateHttpsApiBase,
    normalizeShopDomain: normalizeShopDomain,
    createWebMcpToolDefinitions: createWebMcpToolDefinitions,
    initAixshopWebMcp: initAixshopWebMcp,
    destroyAixshopWebMcp: destroyAixshopWebMcp,
    getRegistrationState: getRegistrationState,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', function () {
        initAixshopWebMcp().catch(function () {});
      });
    } else {
      initAixshopWebMcp().catch(function () {});
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
