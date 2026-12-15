(function (root) {
  'use strict';

  var REQUEST_TIMEOUT_MS = 10000;
  var MAX_SEARCH_LIMIT = 20;
  var MIN_COMPARE_PRODUCTS = 2;
  var MAX_COMPARE_PRODUCTS = 4;
  var PRODUCT_REF_RE = /^[a-zA-Z0-9_-]{1,128}$/;

  var activeController = null;
  var lifecycleBound = false;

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

  function destroyAixshopWebMcp() {
    if (activeController) {
      try {
        activeController.abort();
      } catch (_err) {
        // Ignore teardown errors
      }
      activeController = null;
    }
  }

  function initAixshopWebMcp(options) {
    var doc = (options && options.document) || (typeof document !== 'undefined' ? document : null);
    var win = (options && options.window) || root;
    var fetchFn = (options && options.fetch) || (win && typeof win.fetch === 'function' ? win.fetch.bind(win) : null);

    if (!isWebMcpSupported(doc)) {
      return { registered: false, reason: 'WEBMCP_UNSUPPORTED', tools: [] };
    }

    var config = (options && options.config) || readDomConfig(doc);
    var shopDomain = normalizeShopDomain(config && config.shopDomain);
    var apiBase = validateHttpsApiBase(config && config.apiBase);
    if (!shopDomain || !apiBase) {
      return { registered: false, reason: 'MISSING_OR_INVALID_CONFIG', tools: [] };
    }

    destroyAixshopWebMcp();

    activeController = typeof AbortController === 'function' ? new AbortController() : null;
    var registrationSignal = activeController ? activeController.signal : undefined;

    var tools = createWebMcpToolDefinitions(
      { shopDomain: shopDomain, apiBase: apiBase },
      { fetchFn: fetchFn, registrationSignal: registrationSignal }
    );

    var registeredNames = [];
    for (var i = 0; i < tools.length; i++) {
      var toolDef = tools[i];
      try {
        var result = doc.modelContext.registerTool(
          toolDef,
          registrationSignal ? { signal: registrationSignal } : undefined
        );
        if (result && typeof result.catch === 'function') {
          result.catch(function () {});
        }
        registeredNames.push(toolDef.name);
      } catch (_err) {
        // Graceful degradation if browser rejects individual tool registration
      }
    }

    if (!lifecycleBound && win && typeof win.addEventListener === 'function') {
      lifecycleBound = true;
      win.addEventListener('pagehide', destroyAixshopWebMcp);
      win.addEventListener('beforeunload', destroyAixshopWebMcp);
    }

    return {
      registered: registeredNames.length > 0,
      reason: registeredNames.length > 0 ? 'REGISTERED' : 'REGISTRATION_FAILED',
      tools: registeredNames,
      abortController: activeController,
    };
  }

  var api = {
    isWebMcpSupported: isWebMcpSupported,
    validateHttpsApiBase: validateHttpsApiBase,
    normalizeShopDomain: normalizeShopDomain,
    createWebMcpToolDefinitions: createWebMcpToolDefinitions,
    initAixshopWebMcp: initAixshopWebMcp,
    destroyAixshopWebMcp: destroyAixshopWebMcp,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', function () {
        initAixshopWebMcp();
      });
    } else {
      initAixshopWebMcp();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
