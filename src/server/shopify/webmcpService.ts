import { DatabaseRepository } from '../db/repository';
import { isValidShopDomain, normalizeShopDomain } from './client';
import { StoreProfile } from '../../types';
import {
  CheckPriceAvailabilityResponse,
  CompareProductsResponse,
  GetProductDetailsResponse,
  SearchProductsResponse,
  WEBMCP_TOOL_NAMES,
  WebMcpMerchantSettings,
  WebMcpStatusResponse,
} from '../../domain/webmcp/types';
import {
  executeCheckPriceAvailability,
  executeCompareProducts,
  executeGetProductDetails,
  executeSearchProducts,
  PublicCatalogSanitizationContext,
  SearchProductsInput,
  WebMcpToolError,
} from '../../domain/webmcp/catalogTools';

export const WEBMCP_EXTENSION_HANDLE = 'webmcp-tools';

export interface WebMcpServiceOptions {
  nowMs?: number;
  priceFreshnessMaxAgeMs?: number;
}

export interface VerifiedStorefrontContext {
  workspaceId: string;
  shopDomain: string;
  verifiedOrigin: string;
  allowedOrigins: Set<string>;
  allowedHosts: Set<string>;
  sanitizationContext: PublicCatalogSanitizationContext;
  storeProfile: StoreProfile;
  settings: WebMcpMerchantSettings;
}

function normalizeWebMcpSettings(rawSourceMeta: unknown): WebMcpMerchantSettings {
  const defaultSettings: WebMcpMerchantSettings = {
    enabled: true,
    allowSkuDisclosure: false,
    updatedAt: null,
    updatedByUserId: null,
  };

  if (!rawSourceMeta || typeof rawSourceMeta !== 'object') {
    return defaultSettings;
  }

  const webmcpRaw = (rawSourceMeta as Record<string, any>).webmcp;
  if (!webmcpRaw || typeof webmcpRaw !== 'object') {
    return defaultSettings;
  }

  return {
    enabled: webmcpRaw.enabled !== false,
    allowSkuDisclosure: webmcpRaw.allowSkuDisclosure === true,
    updatedAt: typeof webmcpRaw.updatedAt === 'string' ? webmcpRaw.updatedAt : null,
    updatedByUserId: typeof webmcpRaw.updatedByUserId === 'string' ? webmcpRaw.updatedByUserId : null,
  };
}

function normalizeStrictHttpsOrigin(rawOrigin: unknown): string | null {
  if (typeof rawOrigin !== 'string') return null;
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === 'null' || trimmed.includes(',') || /[\s\r\n\0]/.test(trimmed)) {
    return null;
  }

  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!hostname) return null;
    return `https://${hostname}`;
  } catch {
    return null;
  }
}

function normalizeVerifiedCustomHost(rawDomain: unknown): string | null {
  if (typeof rawDomain !== 'string') return null;
  const trimmed = rawDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.+$/, '');
  if (!trimmed || !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  return trimmed;
}

function buildWebMcpExtensionLinks(shopDomain: string | null): {
  themeEditorAppsUrl: string | null;
  activateAppEmbedUrl: string | null;
  extensionHandle: string;
} {
  const configuredHandle =
    process.env.SHOPIFY_WEBMCP_EXTENSION_HANDLE?.trim() || WEBMCP_EXTENSION_HANDLE;
  const normalizedHandle = /^[a-z0-9][a-z0-9_-]*$/i.test(configuredHandle)
    ? configuredHandle
    : WEBMCP_EXTENSION_HANDLE;

  if (!shopDomain || !isValidShopDomain(normalizeShopDomain(shopDomain))) {
    return {
      themeEditorAppsUrl: null,
      activateAppEmbedUrl: null,
      extensionHandle: normalizedHandle,
    };
  }

  const normalizedShop = normalizeShopDomain(shopDomain);
  const editorUrl = new URL(`https://${normalizedShop}/admin/themes/current/editor`);
  editorUrl.searchParams.set('context', 'apps');
  const themeEditorAppsUrl = editorUrl.toString();

  const rawApiKey = process.env.SHOPIFY_API_KEY?.trim() || '';
  const isApiKeyConfigured =
    Boolean(rawApiKey) &&
    !/^(replace|placeholder|todo|your_|example)/i.test(rawApiKey) &&
    /^[a-z0-9_-]{6,128}$/i.test(rawApiKey);

  let activateAppEmbedUrl: string | null = null;
  if (isApiKeyConfigured) {
    const activateUrl = new URL(themeEditorAppsUrl);
    activateUrl.searchParams.set('activateAppId', `${rawApiKey}/${normalizedHandle}`);
    activateAppEmbedUrl = activateUrl.toString();
  }

  return {
    themeEditorAppsUrl,
    activateAppEmbedUrl,
    extensionHandle: normalizedHandle,
  };
}

/**
 * Resolves the authoritative AIXSHOP tenant (`workspaceId`) from a Shopify permanent domain
 * and verifies that the incoming browser `Origin` strictly matches a server-verified storefront origin
 * owned by that tenant. Fail-closed on missing/disconnected/ambiguous stores or unverified origins.
 */
export async function resolveVerifiedStorefrontTenant(
  repo: DatabaseRepository,
  rawShop: unknown,
  rawOrigin: unknown,
  options: WebMcpServiceOptions = {}
): Promise<VerifiedStorefrontContext> {
  if (typeof rawShop !== 'string' || !rawShop.trim()) {
    throw new WebMcpToolError(400, 'INVALID_SHOP_DOMAIN', 'A valid Shopify shop domain is required.');
  }

  const shopDomain = normalizeShopDomain(rawShop);
  if (!isValidShopDomain(shopDomain)) {
    throw new WebMcpToolError(400, 'INVALID_SHOP_DOMAIN', 'Invalid Shopify store domain format.');
  }

  const matchingConnections = await repo.listShopifyConnectionsByShop(shopDomain);
  const activeConnections = matchingConnections.filter((c) => c.status === 'connected');

  if (activeConnections.length === 0) {
    throw new WebMcpToolError(404, 'SHOP_NOT_CONNECTED', 'WebMCP storefront tools are unavailable for this store.');
  }
  if (activeConnections.length > 1) {
    throw new WebMcpToolError(
      409,
      'AMBIGUOUS_SHOP_TENANT',
      'Storefront tenant mapping could not be uniquely resolved.'
    );
  }

  const connection = activeConnections[0];
  const workspaceId = connection.workspaceId;

  const [storeProfile, domainChallenges] = await Promise.all([
    repo.getStoreByWorkspace(workspaceId),
    repo.listDomainVerificationChallenges(workspaceId),
  ]);

  if (!storeProfile || storeProfile.shopifyConnected === false) {
    throw new WebMcpToolError(404, 'SHOP_NOT_CONNECTED', 'WebMCP storefront tools are unavailable for this store.');
  }

  const settings = normalizeWebMcpSettings(storeProfile.sourceMetadata);
  if (!settings.enabled) {
    throw new WebMcpToolError(403, 'WEBMCP_DISABLED', 'WebMCP storefront tools are disabled for this store.');
  }

  const allowedHosts = new Set<string>([shopDomain]);
  const allowedOrigins = new Set<string>([`https://${shopDomain}`]);
  let primaryVerifiedCustomHost: string | null = null;

  for (const challenge of domainChallenges || []) {
    if (challenge.status !== 'verified') continue;
    const verifiedHost = normalizeVerifiedCustomHost(challenge.domain);
    if (!verifiedHost) continue;
    allowedHosts.add(verifiedHost);
    allowedOrigins.add(`https://${verifiedHost}`);
    if (!primaryVerifiedCustomHost) {
      primaryVerifiedCustomHost = verifiedHost;
    }
  }

  const strictOrigin = normalizeStrictHttpsOrigin(rawOrigin);
  if (!strictOrigin) {
    throw new WebMcpToolError(
      403,
      'ORIGIN_REQUIRED',
      'A valid HTTPS storefront Origin header is required.'
    );
  }

  if (!allowedOrigins.has(strictOrigin)) {
    throw new WebMcpToolError(
      403,
      'ORIGIN_NOT_AUTHORIZED',
      'Origin is not authorized for the specified store.'
    );
  }

  const canonicalStoreHost = primaryVerifiedCustomHost || shopDomain;

  return {
    workspaceId,
    shopDomain,
    verifiedOrigin: strictOrigin,
    allowedOrigins,
    allowedHosts,
    storeProfile,
    settings,
    sanitizationContext: {
      canonicalStoreHost,
      allowedStoreHosts: allowedHosts,
      defaultCurrency: storeProfile.currency || 'USD',
      allowSkuDisclosure: settings.allowSkuDisclosure,
      nowMs: options.nowMs,
      priceFreshnessMaxAgeMs: options.priceFreshnessMaxAgeMs,
    },
  };
}

export async function runPublicSearchProducts(
  repo: DatabaseRepository,
  ctx: VerifiedStorefrontContext,
  input: SearchProductsInput
): Promise<SearchProductsResponse> {
  const catalog = await repo.loadWorkspaceCatalog(ctx.workspaceId);
  return executeSearchProducts(catalog?.products || [], input, ctx.sanitizationContext);
}

export async function runPublicGetProductDetails(
  repo: DatabaseRepository,
  ctx: VerifiedStorefrontContext,
  rawProductRef: unknown
): Promise<GetProductDetailsResponse> {
  const catalog = await repo.loadWorkspaceCatalog(ctx.workspaceId);
  return executeGetProductDetails(catalog?.products || [], rawProductRef, ctx.sanitizationContext);
}

export async function runPublicCheckPriceAvailability(
  repo: DatabaseRepository,
  ctx: VerifiedStorefrontContext,
  rawProductRef: unknown,
  rawVariantRef: unknown
): Promise<CheckPriceAvailabilityResponse> {
  const catalog = await repo.loadWorkspaceCatalog(ctx.workspaceId);
  return executeCheckPriceAvailability(
    catalog?.products || [],
    rawProductRef,
    rawVariantRef,
    ctx.sanitizationContext
  );
}

export async function runPublicCompareProducts(
  repo: DatabaseRepository,
  ctx: VerifiedStorefrontContext,
  rawProductIds: unknown
): Promise<CompareProductsResponse> {
  const catalog = await repo.loadWorkspaceCatalog(ctx.workspaceId);
  return executeCompareProducts(catalog?.products || [], rawProductIds, ctx.sanitizationContext);
}

export async function getMerchantWebMcpStatus(
  repo: DatabaseRepository,
  workspaceId: string
): Promise<WebMcpStatusResponse> {
  const [connection, storeProfile, challenges] = await Promise.all([
    repo.getShopifyConnection(workspaceId),
    repo.getStoreByWorkspace(workspaceId),
    repo.listDomainVerificationChallenges(workspaceId),
  ]);

  const isConnected = Boolean(connection && connection.status === 'connected');
  const shopDomain =
    connection && connection.status !== 'disconnected'
      ? normalizeShopDomain(connection.shopDomain)
      : null;

  const verifiedOrigins: string[] = [];
  if (shopDomain && isValidShopDomain(shopDomain)) {
    verifiedOrigins.push(`https://${shopDomain}`);
  }
  for (const ch of challenges || []) {
    if (ch.status !== 'verified') continue;
    const host = normalizeVerifiedCustomHost(ch.domain);
    if (host) {
      const origin = `https://${host}`;
      if (!verifiedOrigins.includes(origin)) {
        verifiedOrigins.push(origin);
      }
    }
  }

  const settings = normalizeWebMcpSettings(storeProfile?.sourceMetadata);
  const links = buildWebMcpExtensionLinks(isConnected ? shopDomain : null);

  return {
    shopConnected: isConnected,
    shopDomain,
    verifiedOrigins,
    settings,
    extensionHandle: links.extensionHandle,
    themeEditorAppsUrl: links.themeEditorAppsUrl,
    activateAppEmbedUrl: links.activateAppEmbedUrl,
    tools: [...WEBMCP_TOOL_NAMES],
  };
}

export async function updateMerchantWebMcpSettings(
  repo: DatabaseRepository,
  workspaceId: string,
  userId: string,
  input: {
    enabled?: unknown;
    allowSkuDisclosure?: unknown;
  }
): Promise<WebMcpStatusResponse> {
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new WebMcpToolError(400, 'INVALID_WEBMCP_SETTINGS', 'Field "enabled" must be a boolean.');
  }
  if (input.allowSkuDisclosure !== undefined && typeof input.allowSkuDisclosure !== 'boolean') {
    throw new WebMcpToolError(
      400,
      'INVALID_WEBMCP_SETTINGS',
      'Field "allowSkuDisclosure" must be a boolean.'
    );
  }
  if (input.enabled === undefined && input.allowSkuDisclosure === undefined) {
    throw new WebMcpToolError(
      400,
      'INVALID_WEBMCP_SETTINGS',
      'Provide at least one setting ("enabled" or "allowSkuDisclosure") to update.'
    );
  }

  const nowIso = new Date().toISOString();

  await repo.withWorkspaceLock(workspaceId, async () => {
    const store = await repo.getStoreByWorkspace(workspaceId);
    if (!store) {
      throw new WebMcpToolError(404, 'STORE_PROFILE_NOT_FOUND', 'Workspace store profile not found.');
    }

    const existingMeta =
      store.sourceMetadata && typeof store.sourceMetadata === 'object'
        ? { ...(store.sourceMetadata as Record<string, any>) }
        : { classification: store.sourceClassification || 'unconfigured' };

    const currentSettings = normalizeWebMcpSettings(existingMeta);
    const nextSettings: WebMcpMerchantSettings = {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : currentSettings.enabled,
      allowSkuDisclosure:
        typeof input.allowSkuDisclosure === 'boolean'
          ? input.allowSkuDisclosure
          : currentSettings.allowSkuDisclosure,
      updatedAt: nowIso,
      updatedByUserId: userId,
    };

    const updatedStore: StoreProfile = {
      ...store,
      sourceMetadata: {
        ...existingMeta,
        webmcp: nextSettings,
      } as any,
    };

    await repo.saveStoreProfile(workspaceId, updatedStore);
  });

  return getMerchantWebMcpStatus(repo, workspaceId);
}
