import { DatabaseRepository } from '../db/repository';
import { executeShopifyGraphQL, GraphQLClientOptions, isValidShopDomain, normalizeShopDomain } from './client';
import { getValidShopifyAccessToken } from './oauthService';
import {
  CustomDnsLookupFn,
  fetchPublicStorefrontHtml,
  normalizeAllowedStorefrontHost,
} from './storefrontFetch';
import {
  aggregatePreflightClassification,
  inspectHtmlForPreflight,
  verifyHtmlAgainstShopifyProduct,
} from '../../domain/storefront/jsonLdInspector';
import {
  ConsentBStructuredDataState,
  DEFAULT_OUTCOME_BOUNDARY_NOTICE,
  PreflightClassification,
  PreflightResult,
  ShopifyLiveProductReference,
  ShopifyLiveVariantReference,
  StorefrontExtensionLinks,
  STOREFRONT_DEACTIVATION_NOTICE,
  STOREFRONT_DISCLOSED_PUBLIC_FIELDS,
  STOREFRONT_LIMITATIONS_NOTICE,
  STOREFRONT_STRUCTURED_DATA_POLICY_VERSION,
  StorefrontStatusResponse,
  StorefrontStructuredDataMetadata,
  StorefrontUrlInspection,
  VerificationResult,
} from '../../domain/storefront/schemaTypes';
import { StoreProfile } from '../../types';

export class StorefrontSchemaError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'StorefrontSchemaError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface StorefrontServiceDependencies {
  customFetch?: typeof fetch;
  customDnsLookup?: CustomDnsLookupFn;
  graphqlOptions?: GraphQLClientOptions;
  now?: () => Date;
}

const DEFAULT_EXTENSION_HANDLE = 'product-schema';
const MAX_REPRESENTATIVE_PRODUCTS = 3;

export function sanitizeProductHandleInput(rawHandle?: unknown): string | undefined {
  if (rawHandle === undefined || rawHandle === null || rawHandle === '') {
    return undefined;
  }
  if (typeof rawHandle !== 'string') {
    throw new StorefrontSchemaError(400, 'INVALID_PRODUCT_HANDLE', 'Product handle must be a string.');
  }

  let cleaned = rawHandle.trim();
  if (!cleaned) return undefined;

  // Accept accidental "/products/my-handle" or full URL path ending cleanly in a handle
  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      cleaned = parsed.pathname;
    } catch {
      throw new StorefrontSchemaError(400, 'INVALID_PRODUCT_HANDLE', 'Invalid product handle or URL.');
    }
  }

  cleaned = cleaned.split('?')[0].split('#')[0].replace(/^\/+/, '');
  if (cleaned.toLowerCase().startsWith('products/')) {
    cleaned = cleaned.slice('products/'.length);
  }
  cleaned = cleaned.replace(/\/+$/, '').toLowerCase();

  if (!/^[a-z0-9][a-z0-9_-]*$/.test(cleaned) || cleaned.length > 150) {
    throw new StorefrontSchemaError(
      400,
      'INVALID_PRODUCT_HANDLE',
      'Product handle contains invalid characters. Expected an alphanumeric Shopify handle (e.g. classic-wool-runner).'
    );
  }

  return cleaned;
}

function createDefaultStorefrontMetadata(): StorefrontStructuredDataMetadata {
  return {
    schemaVersion: 1,
    consentB: {
      granted: false,
      grantedAt: null,
      grantedByUserId: null,
      policyVersion: STOREFRONT_STRUCTURED_DATA_POLICY_VERSION,
      preflightClassificationAtConsent: null,
      revokedAt: null,
      revokedByUserId: null,
      disclosedFields: [...STOREFRONT_DISCLOSED_PUBLIC_FIELDS],
    },
    consentC: {
      granted: false,
      activeInPhase1: false,
    },
    lastPreflight: null,
    lastVerification: null,
    updatedAt: new Date(0).toISOString(),
  };
}

function normalizePersistedMetadata(rawMeta: unknown): StorefrontStructuredDataMetadata {
  const defaults = createDefaultStorefrontMetadata();
  if (!rawMeta || typeof rawMeta !== 'object') {
    return defaults;
  }

  const record = rawMeta as Record<string, any>;
  const rawStored = record.storefrontStructuredData;
  if (!rawStored || typeof rawStored !== 'object') {
    return defaults;
  }

  const rawConsentB = rawStored.consentB && typeof rawStored.consentB === 'object' ? rawStored.consentB : {};
  const consentB: ConsentBStructuredDataState = {
    granted: rawConsentB.granted === true,
    grantedAt: typeof rawConsentB.grantedAt === 'string' ? rawConsentB.grantedAt : null,
    grantedByUserId: typeof rawConsentB.grantedByUserId === 'string' ? rawConsentB.grantedByUserId : null,
    policyVersion:
      typeof rawConsentB.policyVersion === 'string'
        ? rawConsentB.policyVersion
        : STOREFRONT_STRUCTURED_DATA_POLICY_VERSION,
    preflightClassificationAtConsent:
      typeof rawConsentB.preflightClassificationAtConsent === 'string'
        ? (rawConsentB.preflightClassificationAtConsent as PreflightClassification)
        : null,
    revokedAt: typeof rawConsentB.revokedAt === 'string' ? rawConsentB.revokedAt : null,
    revokedByUserId: typeof rawConsentB.revokedByUserId === 'string' ? rawConsentB.revokedByUserId : null,
    disclosedFields: [...STOREFRONT_DISCLOSED_PUBLIC_FIELDS],
  };

  return {
    schemaVersion: 1,
    consentB,
    // Consent C MUST always remain inactive in Phase 1
    consentC: {
      granted: false,
      activeInPhase1: false,
    },
    lastPreflight:
      rawStored.lastPreflight && typeof rawStored.lastPreflight === 'object'
        ? (rawStored.lastPreflight as PreflightResult)
        : null,
    lastVerification:
      rawStored.lastVerification && typeof rawStored.lastVerification === 'object'
        ? (rawStored.lastVerification as VerificationResult)
        : null,
    updatedAt: typeof rawStored.updatedAt === 'string' ? rawStored.updatedAt : defaults.updatedAt,
  };
}

async function persistStorefrontMetadata(
  repo: DatabaseRepository,
  workspaceId: string,
  mutate: (current: StorefrontStructuredDataMetadata, store: StoreProfile) => StorefrontStructuredDataMetadata
): Promise<StorefrontStructuredDataMetadata> {
  return repo.withWorkspaceLock(workspaceId, async () => {
    const store = await repo.getStoreByWorkspace(workspaceId);
    if (!store) {
      throw new StorefrontSchemaError(404, 'STORE_PROFILE_NOT_FOUND', 'Workspace store profile not found.');
    }

    const existingSourceMeta =
      store.sourceMetadata && typeof store.sourceMetadata === 'object'
        ? { ...(store.sourceMetadata as Record<string, any>) }
        : { classification: store.sourceClassification || 'unconfigured' };

    const currentMeta = normalizePersistedMetadata(existingSourceMeta);
    const nextMeta = mutate(currentMeta, store);
    // Guarantee Consent C cannot be mutated active in Phase 1
    nextMeta.consentC = { granted: false, activeInPhase1: false };

    const updatedStore: StoreProfile = {
      ...store,
      sourceMetadata: {
        ...existingSourceMeta,
        storefrontStructuredData: nextMeta,
      } as any,
    };

    await repo.saveStoreProfile(workspaceId, updatedStore);
    return nextMeta;
  });
}

export function buildStorefrontExtensionLinks(shopDomain: string | null): StorefrontExtensionLinks {
  const configuredHandle =
    process.env.SHOPIFY_THEME_APP_EXTENSION_HANDLE?.trim() || DEFAULT_EXTENSION_HANDLE;

  // Per Shopify Theme App Extension deep-linking specification, `activateAppId` expects
  // `{api_key}/{handle}` (where `{api_key}` is the app Client ID / `SHOPIFY_API_KEY` and
  // `{handle}` is the Liquid block filename stem, e.g. `product-schema`). Extension `uuid`
  // is deprecated by Shopify and retained only as a secondary fallback when `SHOPIFY_API_KEY` is unset.
  const rawApiKey = process.env.SHOPIFY_API_KEY?.trim() || '';
  const rawLegacyUuid =
    process.env.SHOPIFY_THEME_APP_EXTENSION_UUID?.trim() ||
    process.env.SHOPIFY_THEME_APP_EXTENSION_UID?.trim() ||
    '';

  const isValidAppEmbedIdentifier = (raw: string): boolean =>
    Boolean(raw) &&
    !/^(replace|placeholder|todo|your_|example)/i.test(raw) &&
    /^[a-z0-9_-]{6,128}$/i.test(raw);

  const primaryApiKeyValid = isValidAppEmbedIdentifier(rawApiKey);
  const legacyUuidValid = !primaryApiKeyValid && isValidAppEmbedIdentifier(rawLegacyUuid);
  const activeIdentifier = primaryApiKeyValid ? rawApiKey : legacyUuidValid ? rawLegacyUuid : '';
  const isIdentifierConfigured = Boolean(activeIdentifier);

  const normalizedHandle = /^[a-z0-9][a-z0-9_-]*$/i.test(configuredHandle)
    ? configuredHandle
    : DEFAULT_EXTENSION_HANDLE;

  if (!shopDomain) {
    return {
      themeEditorAppsUrl: null,
      activateAppEmbedUrl: null,
      extensionHandle: normalizedHandle,
      extensionUuidConfigured: isIdentifierConfigured,
    };
  }

  const normalizedShop = normalizeShopDomain(shopDomain);
  if (!isValidShopDomain(normalizedShop)) {
    return {
      themeEditorAppsUrl: null,
      activateAppEmbedUrl: null,
      extensionHandle: normalizedHandle,
      extensionUuidConfigured: isIdentifierConfigured,
    };
  }

  const editorUrl = new URL(`https://${normalizedShop}/admin/themes/current/editor`);
  editorUrl.searchParams.set('context', 'apps');
  editorUrl.searchParams.set('template', 'product');
  const themeEditorAppsUrl = editorUrl.toString();

  let activateAppEmbedUrl: string | null = null;
  if (isIdentifierConfigured) {
    const activateUrl = new URL(themeEditorAppsUrl);
    activateUrl.searchParams.set('activateAppId', `${activeIdentifier}/${normalizedHandle}`);
    activateAppEmbedUrl = activateUrl.toString();
  }

  return {
    themeEditorAppsUrl,
    activateAppEmbedUrl,
    extensionHandle: normalizedHandle,
    extensionUuidConfigured: isIdentifierConfigured,
  };
}

interface ShopifyStorefrontContextQueryResponse {
  shop?: {
    myshopifyDomain?: string;
    currencyCode?: string;
    primaryDomain?: {
      host?: string | null;
      url?: string | null;
    } | null;
  } | null;
  products?: {
    edges?: Array<{
      node: {
        id: string;
        handle: string;
        title: string;
        vendor?: string | null;
        status?: string;
        onlineStoreUrl?: string | null;
        variants?: {
          edges?: Array<{
            node: {
              id: string;
              title: string;
              sku?: string | null;
              barcode?: string | null;
              price?: string | null;
              inventoryQuantity?: number | null;
              availableForSale?: boolean;
            };
          }>;
        };
      };
    }>;
  };
}

async function fetchLiveStorefrontProductsFromShopify(
  repo: DatabaseRepository,
  workspaceId: string,
  storeProfile: StoreProfile | null,
  options: {
    productHandle?: string;
    limit?: number;
    deps?: StorefrontServiceDependencies;
  }
): Promise<{
  shopDomain: string;
  primaryHost: string | null;
  shopCurrency: string;
  allowedHosts: Set<string>;
  products: ShopifyLiveProductReference[];
}> {
  const connection = await repo.getShopifyConnection(workspaceId);
  if (!connection || connection.status === 'disconnected') {
    throw new StorefrontSchemaError(
      400,
      'SHOPIFY_NOT_CONNECTED',
      'Connect your Shopify store via OAuth before inspecting or verifying live storefront schema.'
    );
  }

  if (connection.status === 'reauthorization_required' || connection.status === 'reauth_required') {
    throw new StorefrontSchemaError(
      401,
      'SHOPIFY_REAUTH_REQUIRED',
      'Shopify OAuth connection requires reauthorization before fetching live product data.'
    );
  }

  let accessToken: string;
  try {
    accessToken = await getValidShopifyAccessToken(repo, workspaceId, {
      customFetch: options.deps?.customFetch,
    });
  } catch (err: any) {
    throw new StorefrontSchemaError(
      401,
      'SHOPIFY_TOKEN_UNAVAILABLE',
      err?.message || 'Unable to obtain valid Shopify OAuth access token.'
    );
  }

  const query = `
    query getStorefrontSchemaContext($first: Int!, $queryFilter: String) {
      shop {
        myshopifyDomain
        currencyCode
        primaryDomain {
          host
          url
        }
      }
      products(first: $first, query: $queryFilter) {
        edges {
          node {
            id
            handle
            title
            vendor
            status
            onlineStoreUrl
            variants(first: 100) {
              edges {
                node {
                  id
                  title
                  sku
                  barcode
                  price
                  inventoryQuantity
                  availableForSale
                }
              }
            }
          }
        }
      }
    }
  `;

  const sanitizedHandle = sanitizeProductHandleInput(options.productHandle);
  const queryFilter = sanitizedHandle ? `handle:${sanitizedHandle}` : 'status:active';
  const first = sanitizedHandle ? 5 : Math.min(Math.max(options.limit ?? 10, 1), 20);

  let res;
  try {
    res = await executeShopifyGraphQL<ShopifyStorefrontContextQueryResponse>(
      connection.shopDomain,
      accessToken,
      query,
      { first, queryFilter },
      {
        ...(options.deps?.graphqlOptions || {}),
        customFetch: options.deps?.customFetch || options.deps?.graphqlOptions?.customFetch,
      }
    );
  } catch (err: any) {
    const msg = err?.message || 'Failed to query Shopify Admin API.';
    const statusCode = /401|403|authorization error/i.test(msg) ? 401 : 502;
    throw new StorefrontSchemaError(statusCode, 'SHOPIFY_ADMIN_API_ERROR', msg);
  }

  const shopDomain = normalizeShopDomain(res.data?.shop?.myshopifyDomain || connection.shopDomain);
  const shopCurrency = (res.data?.shop?.currencyCode || storeProfile?.currency || 'USD').toUpperCase();

  const allowedHosts = new Set<string>();
  const myshopifyHost = normalizeAllowedStorefrontHost(shopDomain);
  if (myshopifyHost) allowedHosts.add(myshopifyHost);

  const primaryHost =
    normalizeAllowedStorefrontHost(res.data?.shop?.primaryDomain?.host) ||
    normalizeAllowedStorefrontHost(res.data?.shop?.primaryDomain?.url);
  if (primaryHost) allowedHosts.add(primaryHost);

  const connHost = normalizeAllowedStorefrontHost(connection.shopDomain);
  if (connHost) allowedHosts.add(connHost);

  const storeProfileHost = normalizeAllowedStorefrontHost(storeProfile?.domain);
  if (storeProfileHost && storeProfileHost.endsWith('.myshopify.com')) {
    allowedHosts.add(storeProfileHost);
  } else if (storeProfile?.websiteUrl) {
    const wsHost = normalizeAllowedStorefrontHost(storeProfile.websiteUrl);
    if (wsHost && primaryHost && wsHost === primaryHost) {
      allowedHosts.add(wsHost);
    }
  }

  const canonicalHost = primaryHost || myshopifyHost || connection.shopDomain;
  const rawEdges = res.data?.products?.edges || [];

  const filteredNodes = rawEdges
    .map(e => e.node)
    .filter(n => n && typeof n.handle === 'string' && n.handle.trim() !== '')
    .filter(n => (sanitizedHandle ? n.handle.toLowerCase() === sanitizedHandle : true));

  const products: ShopifyLiveProductReference[] = filteredNodes.map(node => {
    const cleanHandle = node.handle.trim();
    let productUrl = `https://${canonicalHost}/products/${encodeURIComponent(cleanHandle)}`;

    if (node.onlineStoreUrl) {
      try {
        const parsedOnline = new URL(node.onlineStoreUrl);
        const onlineHost = parsedOnline.hostname.toLowerCase().replace(/\.+$/, '');
        if (parsedOnline.protocol === 'https:' && allowedHosts.has(onlineHost)) {
          productUrl = parsedOnline.toString();
        }
      } catch {
        // Fallback to constructed canonical product URL
      }
    }

    const variants: ShopifyLiveVariantReference[] = (node.variants?.edges || []).map(({ node: v }) => ({
      id: v.id,
      title: v.title || 'Default Title',
      sku: v.sku?.trim() || null,
      barcode: v.barcode?.trim() || null,
      price: v.price !== undefined && v.price !== null ? String(v.price) : null,
      currencyCode: shopCurrency,
      availableForSale:
        typeof v.availableForSale === 'boolean'
          ? v.availableForSale
          : typeof v.inventoryQuantity === 'number'
          ? v.inventoryQuantity > 0
          : true,
      inventoryQuantity: typeof v.inventoryQuantity === 'number' ? v.inventoryQuantity : null,
    }));

    return {
      id: node.id,
      handle: cleanHandle,
      title: node.title || cleanHandle,
      vendor: node.vendor || null,
      productUrl,
      onlineStoreUrl: node.onlineStoreUrl || null,
      currencyCode: shopCurrency,
      variants,
    };
  });

  if (sanitizedHandle && products.length === 0) {
    throw new StorefrontSchemaError(
      404,
      'PRODUCT_NOT_FOUND',
      `Shopify product handle "${sanitizedHandle}" was not found in the connected store.`
    );
  }

  return {
    shopDomain,
    primaryHost: canonicalHost,
    shopCurrency,
    allowedHosts,
    products,
  };
}

function summarizePreflightResult(
  classification: PreflightClassification,
  inspections: StorefrontUrlInspection[],
  duplicateBlocksDetected: boolean
): { summary: string; recommendation: string } {
  switch (classification) {
    case 'VALID_EXISTING_SCHEMA':
      return {
        summary: `Valid existing Product/ProductGroup JSON-LD already exists on ${inspections.length} inspected storefront product page(s) and aligns with Shopify Admin data.`,
        recommendation:
          'We recommend keeping the AIXSHOP App Embed disabled so you do not introduce duplicate Product JSON-LD alongside your working theme markup.',
      };
    case 'NO_EXISTING_SCHEMA':
      return {
        summary: `No existing third-party Product/ProductGroup JSON-LD was detected across ${inspections.length} inspected storefront product page(s).`,
        recommendation:
          'Safe to proceed: review the public field disclosure, approve Consent B, and activate the AIXSHOP App Embed inside Shopify Theme Editor.',
      };
    case 'INVALID_EXISTING_SCHEMA':
      return {
        summary: `Existing storefront JSON-LD failed structural validation or JSON parsing on ${inspections.filter(i => i.existingClassification === 'INVALID_EXISTING_SCHEMA').length} inspected product page(s).`,
        recommendation:
          'Your theme or an existing app renders broken schema. Fix or disable the broken theme schema before or after enabling AIXSHOP App Embed (AIXSHOP cannot overwrite theme files).',
      };
    case 'CONFLICTING_SCHEMA':
      return {
        summary: duplicateBlocksDetected
          ? 'Multiple competing Product/ProductGroup JSON-LD blocks were detected on the same product page.'
          : 'Existing storefront JSON-LD conflicts with current Shopify Admin product pricing, variants, availability, or identifiers.',
        recommendation:
          'Resolve conflicting theme or app schema markup carefully. Enabling AIXSHOP adds an additional #aixshop-product-schema block and will not suppress conflicting third-party blocks.',
      };
    case 'UNABLE_TO_VERIFY':
    default:
      return {
        summary:
          'Storefront HTML could not be inspected cleanly (for example, storefront password gate, bot/CAPTCHA block, timeout, or no active products found).',
        recommendation:
          'Remove temporary storefront password protection or resolve storefront access restrictions, then re-run Preflight before enabling.',
      };
  }
}

export async function getStorefrontIntegrationStatus(
  repo: DatabaseRepository,
  workspaceId: string
): Promise<StorefrontStatusResponse> {
  const [connection, store] = await Promise.all([
    repo.getShopifyConnection(workspaceId),
    repo.getStoreByWorkspace(workspaceId),
  ]);

  const meta = normalizePersistedMetadata(store?.sourceMetadata);
  const scopes = connection?.grantedScopes
    ? connection.grantedScopes.split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const isReauthRequired = Boolean(
    connection &&
      (connection.status === 'reauthorization_required' || connection.status === 'reauth_required')
  );
  const isConnected = Boolean(connection && connection.status === 'connected');
  const shopDomain = connection && connection.status !== 'disconnected' ? connection.shopDomain : null;

  const reauthorizationNotice = isReauthRequired
    ? 'Your Shopify OAuth token requires reauthorization. Note that a full fresh OAuth grant resets store metadata, requiring renewed Consent B confirmation afterward.'
    : null;

  return {
    shopConnected: isConnected,
    shopDomain,
    primaryDomainHost: store?.domain || shopDomain || null,
    consentA: {
      granted: isConnected,
      connected: isConnected,
      shopDomain,
      scopes,
      reauthorizationRequired: isReauthRequired,
    },
    consentB: meta.consentB,
    consentC: {
      granted: false,
      activeInPhase1: false,
      note: 'Product Feed Distribution (Consent C) is locked inactive in Phase 1.',
    },
    lastPreflight: meta.lastPreflight,
    lastVerification: meta.lastVerification,
    extensionLinks: buildStorefrontExtensionLinks(isConnected ? shopDomain : null),
    limitationsNotice: STOREFRONT_LIMITATIONS_NOTICE,
    deactivationNotice: STOREFRONT_DEACTIVATION_NOTICE,
    reauthorizationNotice,
  };
}

export async function runSchemaConflictPreflight(
  repo: DatabaseRepository,
  workspaceId: string,
  options: { productHandle?: string; maxProducts?: number } = {},
  deps: StorefrontServiceDependencies = {}
): Promise<{ preflight: PreflightResult; status: StorefrontStatusResponse }> {
  const store = await repo.getStoreByWorkspace(workspaceId);
  if (!store) {
    throw new StorefrontSchemaError(404, 'STORE_PROFILE_NOT_FOUND', 'Workspace store profile not found.');
  }

  const maxProducts = Math.min(Math.max(options.maxProducts ?? MAX_REPRESENTATIVE_PRODUCTS, 1), 5);
  const liveCtx = await fetchLiveStorefrontProductsFromShopify(repo, workspaceId, store, {
    productHandle: options.productHandle,
    limit: 10,
    deps,
  });

  const targetProducts = liveCtx.products.slice(0, maxProducts);
  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();

  if (targetProducts.length === 0) {
    const emptyPreflight: PreflightResult = {
      executedAt: nowIso,
      classification: 'UNABLE_TO_VERIFY',
      summary: 'No active Shopify products with public product handles were found to inspect.',
      recommendation: 'Publish at least one active product in Shopify Admin, then re-run Preflight.',
      inspectedUrls: [],
      representativeCount: 0,
      duplicateBlocksDetected: false,
      conflictingSchemasDetected: false,
      limitationsNote: STOREFRONT_LIMITATIONS_NOTICE,
    };

    await persistStorefrontMetadata(repo, workspaceId, current => ({
      ...current,
      lastPreflight: emptyPreflight,
      updatedAt: nowIso,
    }));

    return {
      preflight: emptyPreflight,
      status: await getStorefrontIntegrationStatus(repo, workspaceId),
    };
  }

  const inspectedUrls: StorefrontUrlInspection[] = [];

  for (const product of targetProducts) {
    const fetchRes = await fetchPublicStorefrontHtml(product.productUrl, {
      allowedHosts: liveCtx.allowedHosts,
      customFetch: deps.customFetch,
      customDnsLookup: deps.customDnsLookup,
    });

    if (!fetchRes.ok || !fetchRes.html) {
      inspectedUrls.push({
        url: product.productUrl,
        productHandle: product.handle,
        productTitle: product.title,
        fetchStatus: fetchRes.fetchStatus,
        httpStatus: fetchRes.httpStatus,
        finalUrl: fetchRes.finalUrl,
        errorMessage: fetchRes.errorMessage,
        totalJsonLdScripts: 0,
        parseErrors: 0,
        aixshopBlockCount: 0,
        thirdPartyProductBlockCount: 0,
        existingClassification: 'UNABLE_TO_VERIFY',
        blocks: [],
        diffs: [],
        issues: fetchRes.errorMessage ? [fetchRes.errorMessage] : ['Unable to retrieve public product HTML.'],
        warnings: [],
        marketsCurrencyDifferenceDetected: false,
      });
      continue;
    }

    const inspection = inspectHtmlForPreflight(fetchRes.html, product);
    inspectedUrls.push({
      url: product.productUrl,
      productHandle: product.handle,
      productTitle: product.title,
      fetchStatus: 'ok',
      httpStatus: fetchRes.httpStatus,
      finalUrl: fetchRes.finalUrl,
      ...inspection,
    });
  }

  const aggregated = aggregatePreflightClassification(inspectedUrls);
  const { summary, recommendation } = summarizePreflightResult(
    aggregated.classification,
    inspectedUrls,
    aggregated.duplicateBlocksDetected
  );

  const preflight: PreflightResult = {
    executedAt: nowIso,
    classification: aggregated.classification,
    summary,
    recommendation,
    inspectedUrls,
    representativeCount: targetProducts.length,
    duplicateBlocksDetected: aggregated.duplicateBlocksDetected,
    conflictingSchemasDetected: aggregated.conflictingSchemasDetected,
    limitationsNote: STOREFRONT_LIMITATIONS_NOTICE,
  };

  await persistStorefrontMetadata(repo, workspaceId, current => ({
    ...current,
    lastPreflight: preflight,
    updatedAt: nowIso,
  }));

  return {
    preflight,
    status: await getStorefrontIntegrationStatus(repo, workspaceId),
  };
}

export async function updateStorefrontConsent(
  repo: DatabaseRepository,
  workspaceId: string,
  userId: string,
  input: {
    granted: boolean;
    consentC?: boolean;
    activateConsentC?: boolean;
  },
  deps: StorefrontServiceDependencies = {}
): Promise<StorefrontStatusResponse> {
  if (input.consentC === true || input.activateConsentC === true) {
    throw new StorefrontSchemaError(
      400,
      'CONSENT_C_NOT_SUPPORTED',
      'Product Feed Distribution consent (Consent C) is not available in Phase 1 and must remain inactive.'
    );
  }

  if (typeof input.granted !== 'boolean') {
    throw new StorefrontSchemaError(400, 'INVALID_CONSENT_PAYLOAD', 'Field "granted" must be a boolean.');
  }

  const connection = await repo.getShopifyConnection(workspaceId);
  if (input.granted && (!connection || connection.status !== 'connected')) {
    throw new StorefrontSchemaError(
      400,
      'CONSENT_A_REQUIRED',
      'Active Shopify OAuth connection (Consent A) is required before approving structured data activation (Consent B).'
    );
  }

  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();

  await persistStorefrontMetadata(repo, workspaceId, current => {
    if (input.granted) {
      return {
        ...current,
        consentB: {
          granted: true,
          grantedAt: nowIso,
          grantedByUserId: userId,
          policyVersion: STOREFRONT_STRUCTURED_DATA_POLICY_VERSION,
          // Strictly source preflight classification from server-persisted state, never client payload
          preflightClassificationAtConsent: current.lastPreflight?.classification ?? null,
          revokedAt: null,
          revokedByUserId: null,
          disclosedFields: [...STOREFRONT_DISCLOSED_PUBLIC_FIELDS],
        },
        consentC: {
          granted: false,
          activeInPhase1: false,
        },
        updatedAt: nowIso,
      };
    }

    return {
      ...current,
      consentB: {
        ...current.consentB,
        granted: false,
        revokedAt: nowIso,
        revokedByUserId: userId,
        disclosedFields: [...STOREFRONT_DISCLOSED_PUBLIC_FIELDS],
      },
      consentC: {
        granted: false,
        activeInPhase1: false,
      },
      updatedAt: nowIso,
    };
  });

  return getStorefrontIntegrationStatus(repo, workspaceId);
}

export async function verifyStorefrontStructuredData(
  repo: DatabaseRepository,
  workspaceId: string,
  options: {
    mode?: 'activation' | 'removal';
    productHandle?: string;
  } = {},
  deps: StorefrontServiceDependencies = {}
): Promise<{ verification: VerificationResult; status: StorefrontStatusResponse }> {
  const mode = options.mode === 'removal' ? 'removal' : 'activation';
  const store = await repo.getStoreByWorkspace(workspaceId);
  if (!store) {
    throw new StorefrontSchemaError(404, 'STORE_PROFILE_NOT_FOUND', 'Workspace store profile not found.');
  }

  const currentMeta = normalizePersistedMetadata(store.sourceMetadata);
  if (mode === 'activation' && !currentMeta.consentB.granted) {
    throw new StorefrontSchemaError(
      403,
      'CONSENT_B_REQUIRED',
      'Explicit merchant approval for Storefront Structured Data (Consent B) is required before verifying activation.'
    );
  }

  const liveCtx = await fetchLiveStorefrontProductsFromShopify(repo, workspaceId, store, {
    productHandle: options.productHandle,
    limit: 5,
    deps,
  });

  const targetProduct = liveCtx.products[0];
  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();

  if (!targetProduct) {
    const noProductResult: VerificationResult = {
      executedAt: nowIso,
      mode,
      outcome: 'unverified',
      summary: 'No active Shopify product was available to verify on the live storefront.',
      targetUrl: null,
      productHandle: options.productHandle ?? null,
      aixshopScriptFound: false,
      aixshopBlockCount: 0,
      thirdPartySchemaPresent: false,
      jsonLdValid: false,
      matchesShopifyAdminData: false,
      marketsCurrencyDifferenceDetected: false,
      diffs: [],
      issues: ['No active product handle returned by Shopify Admin GraphQL.'],
      warnings: [],
      outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
    };

    await persistStorefrontMetadata(repo, workspaceId, current => ({
      ...current,
      lastVerification: noProductResult,
      updatedAt: nowIso,
    }));

    return {
      verification: noProductResult,
      status: await getStorefrontIntegrationStatus(repo, workspaceId),
    };
  }

  const fetchRes = await fetchPublicStorefrontHtml(targetProduct.productUrl, {
    allowedHosts: liveCtx.allowedHosts,
    customFetch: deps.customFetch,
    customDnsLookup: deps.customDnsLookup,
  });

  let verification: VerificationResult;
  if (!fetchRes.ok || !fetchRes.html) {
    verification = {
      executedAt: nowIso,
      mode,
      outcome: 'unverified',
      summary:
        fetchRes.errorMessage ||
        `Unable to fetch live storefront HTML for ${targetProduct.productUrl}.`,
      targetUrl: targetProduct.productUrl,
      productHandle: targetProduct.handle,
      aixshopScriptFound: false,
      aixshopBlockCount: 0,
      thirdPartySchemaPresent: false,
      jsonLdValid: false,
      matchesShopifyAdminData: false,
      marketsCurrencyDifferenceDetected: false,
      diffs: [],
      issues: [
        fetchRes.errorMessage || 'Storefront HTML verification could not reach the public product page.',
      ],
      warnings: [],
      outcomeBoundaryNotice: DEFAULT_OUTCOME_BOUNDARY_NOTICE,
    };
  } else {
    verification = verifyHtmlAgainstShopifyProduct({
      html: fetchRes.html,
      targetUrl: targetProduct.productUrl,
      reference: targetProduct,
      mode,
      executedAt: nowIso,
    });
  }

  await persistStorefrontMetadata(repo, workspaceId, current => ({
    ...current,
    lastVerification: verification,
    updatedAt: nowIso,
  }));

  return {
    verification,
    status: await getStorefrontIntegrationStatus(repo, workspaceId),
  };
}
