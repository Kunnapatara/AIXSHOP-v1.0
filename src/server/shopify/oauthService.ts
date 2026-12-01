import crypto from 'node:crypto';
import { DatabaseRepository } from '../db/repository';
import { ShopifyConnectionRecord } from './types';
import { isValidShopDomain, normalizeShopDomain, verifyShopifyConnection, executeShopifyGraphQL } from './client';
import { encryptCredential, decryptCredential, verifyHmacSha256 } from '../security/encryption';
import { getTrustedShopifyUrls } from '../config/productionConfig';
import { defaultOpsAlertService } from '../services/monitoringService';
import { sendShopifyReauthRequiredEmail } from '../services/emailService';
import {
  DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
  getShopifyWebhookSubscriptionsWithStatus,
  registerShopifyWebhookSubscriptions,
  WebhookRegistrationResult,
} from './webhookService';

export const DEFAULT_SHOPIFY_SCOPES = 'read_products';

export function hasShopifyWriteScope(grantedScopes?: string | string[] | null): boolean {
  if (!grantedScopes) return false;
  const list = Array.isArray(grantedScopes)
    ? grantedScopes
    : String(grantedScopes).split(',');
  return list.map((s) => s.trim()).filter(Boolean).includes('write_products');
}

export function resolveRequestedShopifyScopes(writeAccess?: boolean): string {
  const configured = (process.env.SHOPIFY_SCOPES || DEFAULT_SHOPIFY_SCOPES)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const scopeSet = new Set<string>(configured.length > 0 ? configured : [DEFAULT_SHOPIFY_SCOPES]);
  if (writeAccess === true) {
    scopeSet.add('read_products');
    scopeSet.add('write_products');
  }
  return Array.from(scopeSet).join(',');
}

export interface ShopifyOAuthEnv {
  apiKey: string;
  apiSecret: string;
  appUrl: string;
  redirectUri: string;
  webhookUrl: string;
  scopes: string;
}

/**
 * Resolves Shopify OAuth configuration from environment.
 * Uses centralized production-safe URL resolution (SHOPIFY_APP_URL > APP_URL; fails closed in production).
 */
export function getShopifyOAuthEnv(): ShopifyOAuthEnv {
  const apiKey = process.env.SHOPIFY_API_KEY || '';
  const apiSecret = process.env.SHOPIFY_API_SECRET || '';
  const { appUrl, redirectUri, webhookUrl } = getTrustedShopifyUrls();
  const scopes = process.env.SHOPIFY_SCOPES || DEFAULT_SHOPIFY_SCOPES;

  return { apiKey, apiSecret, appUrl, redirectUri, webhookUrl, scopes };
}

/**
 * Generates authorization URL for merchant installation.
 * Uses a cryptographically secure random nonce stored with an expiration timestamp.
 */
export async function initiateShopifyConnect(
  repo: DatabaseRepository,
  workspaceId: string,
  rawShopDomain: string,
  options: { writeAccess?: boolean } = {}
): Promise<{ authUrl: string; state: string; shopDomain: string; scopes: string }> {
  const shop = normalizeShopDomain(rawShopDomain);
  if (!isValidShopDomain(shop)) {
    throw new Error(`[AIXSHOP Shopify OAuth] Invalid shop domain "${rawShopDomain}". Must be a valid *.myshopify.com hostname.`);
  }

  const { apiKey, redirectUri } = getShopifyOAuthEnv();
  const scopes = resolveRequestedShopifyScopes(options.writeAccess);
  if (!apiKey) {
    throw new Error(
      '[AIXSHOP Shopify OAuth] SHOPIFY_API_KEY is not configured in the environment. Configure app credentials in Settings or .env.'
    );
  }

  // Generate 32-byte cryptographic state nonce
  const stateNonce = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString(); // 10 minutes expiry

  // Persist state in repository to prevent CSRF
  await repo.saveShopifyOAuthState({
    id: stateNonce,
    workspaceId,
    shopDomain: shop,
    expiresAt,
  });

  const params = new URLSearchParams({
    client_id: apiKey,
    scope: scopes,
    redirect_uri: redirectUri,
    state: stateNonce,
  });

  const authUrl = `https://${shop}/admin/oauth/authorize?${params.toString()}`;

  return {
    authUrl,
    state: stateNonce,
    shopDomain: shop,
    scopes,
  };
}

/**
 * Verifies the Shopify OAuth callback HMAC signature according to official specification:
 * 1. Remove `hmac` and `signature` keys from query.
 * 2. Sort remaining keys alphabetically.
 * 3. Construct URL-encoded query string `key1=val1&key2=val2...`.
 * 4. Compute SHA256 HMAC using SHOPIFY_API_SECRET.
 * 5. Compare in constant time with provided `hmac`.
 */
function formatShopifyHmacParamValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(v => JSON.stringify(String(v ?? ''))).join(', ')}]`;
  }
  return String(value ?? '');
}

export function verifyShopifyCallbackHmac(
  queryParams: Record<string, any>,
  apiSecret: string
): boolean {
  if (!queryParams || !apiSecret || !queryParams.hmac) {
    return false;
  }

  const providedHmac = String(queryParams.hmac);
  const keys = Object.keys(queryParams)
    .filter(k => k !== 'hmac' && k !== 'signature')
    .sort();

  const message = keys
    .map(key => `${key}=${formatShopifyHmacParamValue(queryParams[key])}`)
    .join('&');

  return verifyHmacSha256(message, apiSecret, providedHmac);
}

export interface CallbackExchangeResult {
  connection: ShopifyConnectionRecord;
  shopDomain: string;
  grantedScopes: string;
  shopName?: string;
  webhookRegistration?: WebhookRegistrationResult[];
}

/**
 * Handles the OAuth callback:
 * - Validates HMAC signature.
 * - Validates state nonce and expiration.
 * - Exchanges code for access token.
 * - Validates required scopes.
 * - Encrypts and securely persists token.
 * - Verifies live Admin API connection.
 */
export async function handleShopifyCallback(
  repo: DatabaseRepository,
  queryParams: Record<string, any>,
  options: { customFetch?: typeof fetch; skipAutoWebhookRegistration?: boolean } = {}
): Promise<CallbackExchangeResult> {
  const { apiSecret, apiKey, webhookUrl } = getShopifyOAuthEnv();
  if (!apiSecret || !apiKey) {
    throw new Error('[AIXSHOP Shopify OAuth] SHOPIFY_API_KEY or SHOPIFY_API_SECRET is not configured.');
  }

  const rawShop = String(queryParams.shop || '');
  const shop = normalizeShopDomain(rawShop);
  if (!isValidShopDomain(shop)) {
    throw new Error(`[AIXSHOP Shopify OAuth] Invalid shop domain "${rawShop}" in callback.`);
  }

  // 1. Verify HMAC
  const isHmacValid = verifyShopifyCallbackHmac(queryParams, apiSecret);
  if (!isHmacValid) {
    throw new Error('[AIXSHOP Shopify OAuth] HMAC verification failed. Unauthorized or tampered callback request.');
  }

  // 2. Verify state nonce
  const stateNonce = String(queryParams.state || '');
  if (!stateNonce) {
    throw new Error('[AIXSHOP Shopify OAuth] Missing state parameter in callback.');
  }

  const oauthState = await repo.getAndConsumeShopifyOAuthState(stateNonce);
  if (!oauthState) {
    throw new Error('[AIXSHOP Shopify OAuth] Invalid or expired OAuth state nonce. Please restart connection.');
  }

  if (new Date(oauthState.expiresAt).getTime() < Date.now()) {
    throw new Error('[AIXSHOP Shopify OAuth] OAuth state nonce has expired. Please restart connection.');
  }

  if (oauthState.shopDomain !== shop) {
    throw new Error(`[AIXSHOP Shopify OAuth] State shop mismatch: expected ${oauthState.shopDomain}, got ${shop}.`);
  }

  const workspaceId = oauthState.workspaceId;
  const code = String(queryParams.code || '');
  if (!code) {
    throw new Error('[AIXSHOP Shopify OAuth] Missing authorization code in callback.');
  }

  // 3. Exchange authorization code for access token with expiring=1 for expiring offline token flow
  const tokenUrl = `https://${shop}/admin/oauth/access_token`;
  const fetchFn = options.customFetch || fetch;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutTimer = controller ? setTimeout(() => controller.abort(), 15000) : null;

  let tokenResponse: Response;
  try {
    tokenResponse = await fetchFn(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({
        client_id: apiKey,
        client_secret: apiSecret,
        code,
        expiring: 1,
      }),
      signal: controller ? controller.signal : undefined,
    });
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }

  if (!tokenResponse.ok) {
    const errText = await tokenResponse.text();
    throw new Error(
      `[AIXSHOP Shopify OAuth] Token exchange failed with HTTP ${tokenResponse.status}: ${errText.slice(0, 300)}`
    );
  }

  const tokenData = await tokenResponse.json();
  const rawAccessToken = tokenData.access_token;
  if (!rawAccessToken || typeof rawAccessToken !== 'string') {
    throw new Error('[AIXSHOP Shopify OAuth] Shopify access token response did not contain access_token.');
  }

  const grantedScopes = tokenData.scope || '';
  if (!grantedScopes.includes('read_products')) {
    throw new Error(
      `[AIXSHOP Shopify OAuth] Insufficient scopes granted: expected "read_products", got "${grantedScopes}".`
    );
  }

  // 4. Verify live connection before reporting connected
  const verifyResult = await verifyShopifyConnection(shop, rawAccessToken, { customFetch: fetchFn });
  if (!verifyResult.valid) {
    throw new Error(
      `[AIXSHOP Shopify OAuth] Live connection verification failed: ${verifyResult.error || 'Unable to query shop metadata'}`
    );
  }

  // 5. Encrypt credentials at rest
  const accessTokenEncrypted = encryptCredential(rawAccessToken);
  const refreshTokenEncrypted = tokenData.refresh_token
    ? encryptCredential(tokenData.refresh_token)
    : null;

  const now = new Date();
  const tokenExpiresAt = tokenData.expires_in
    ? new Date(now.getTime() + tokenData.expires_in * 1000).toISOString()
    : null;
  const refreshTokenExpiresAt = tokenData.refresh_token_expires_in
    ? new Date(now.getTime() + tokenData.refresh_token_expires_in * 1000).toISOString()
    : null;

  const connectionId = `conn_shopify_${workspaceId}`;
  const nowIso = now.toISOString();

  const connection: ShopifyConnectionRecord = {
    id: connectionId,
    workspaceId,
    shopDomain: shop,
    accessTokenEncrypted,
    refreshTokenEncrypted,
    tokenExpiresAt,
    refreshTokenExpiresAt,
    lastRefreshedAt: null,
    webhookSubscriptions: [],
    grantedScopes,
    keyVersion: 'v1',
    status: 'connected',
    installedAt: nowIso,
    lastVerifiedAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  let savedConnection = await repo.saveShopifyConnection(connection);
  let webhookRegistration: WebhookRegistrationResult[] | undefined;

  // 6. Best-effort automatic webhook subscription registration upon successful OAuth installation.
  // Never fails OAuth installation if webhook registration is partial or unavailable in an offline test mock.
  if (!options.skipAutoWebhookRegistration && webhookUrl) {
    try {
      const regResults = await registerShopifyWebhookSubscriptions(
        shop,
        rawAccessToken,
        webhookUrl,
        DEFAULT_SHOPIFY_WEBHOOK_TOPICS,
        { customFetch: fetchFn }
      );
      webhookRegistration = regResults;
      const successfulResults = regResults.filter(r => r.success);
      if (successfulResults.length > 0) {
        const regIso = new Date().toISOString();
        savedConnection = await repo.saveShopifyConnection({
          ...savedConnection,
          webhookSubscriptions: successfulResults.map(r => ({
            id: r.id || `registered_${r.topic}`,
            topic: r.topic,
            callbackUrl: webhookUrl,
            active: false,
            status: 'unverified' as const,
          })),
          webhookVerificationStatus: 'registered_unverified',
          webhookVerificationDetails: {
            registeredAt: regIso,
            registeredTopics: successfulResults.map(r => r.topic),
            expectedCallbackUrl: webhookUrl,
            verificationMode: 'cached',
            autoRegisteredOnInstall: true,
          },
          updatedAt: regIso,
        });
      }
    } catch (webhookRegErr: any) {
      console.warn(
        '[AIXSHOP Shopify OAuth] Best-effort webhook auto-registration on callback failed:',
        webhookRegErr?.message || 'Unknown error'
      );
    }
  }

  // Update store profile connector status & truthful Shopify OAuth identity
  const storeProfile = await repo.getStoreByWorkspace(workspaceId);
  if (storeProfile) {
    const connectors = storeProfile.connectors || [];
    const shopifyIdx = connectors.findIndex(
      c => c.id === 'shopify' || c.id === 'shopify_primary' || c.type === 'shopify'
    );
    const existingConnectorId = shopifyIdx >= 0 ? connectors[shopifyIdx].id : 'shopify';
    const writeBackAuthorized = hasShopifyWriteScope(grantedScopes);
    const updatedConnector = {
      id: existingConnectorId,
      name: `Shopify (${verifyResult.shopName || shop})`,
      type: 'shopify' as const,
      status: 'connected' as const,
      productCountSynced: storeProfile.skuCount || 0,
      lastSync: nowIso,
      readOnly: !writeBackAuthorized,
      writeBackAuthorized,
    };

    const nextConnectors = [...connectors];
    if (shopifyIdx >= 0) {
      nextConnectors[shopifyIdx] = updatedConnector;
    } else {
      nextConnectors.push(updatedConnector);
    }

    await repo.saveStoreProfile(workspaceId, {
      ...storeProfile,
      domain: storeProfile.domain || shop,
      websiteUrl: storeProfile.websiteUrl || storeProfile.domain || shop,
      platform: 'Shopify Admin GraphQL API (2026-10)',
      sourceClassification: 'shopify_oauth',
      sourceMetadata: {
        classification: 'shopify_oauth',
        origin: shop,
        shopDomain: shop,
        acquisitionMethod: 'shopify_admin_graphql',
        importedAt: nowIso,
      },
      shopifyConnected: true,
      shopifyShopDomain: shop,
      connectors: nextConnectors,
    });
  }

  return {
    connection: savedConnection,
    shopDomain: shop,
    grantedScopes,
    shopName: verifyResult.shopName,
    ...(webhookRegistration ? { webhookRegistration } : {}),
  };
}

export interface RefreshTokenOptions {
  customFetch?: typeof fetch;
  force?: boolean;
}

const refreshLocks = new Map<string, Promise<any>>();

/**
 * Dedicated server-side token refresh service for expiring offline tokens.
 * Handles rotated refresh tokens, encrypts both tokens before persistence,
 * serializes concurrent refresh calls with a workspace lock, and marks reauthorization_required
 * if the refresh token has expired or been revoked.
 */
async function notifyShopifyReauthRequired(
  repo: DatabaseRepository,
  workspaceId: string,
  shopDomain: string,
  reason: string
): Promise<void> {
  void defaultOpsAlertService
    .sendAlert({
      severity: 'warning',
      alertKey: `shopify_reauth_required:${workspaceId}`,
      title: 'Shopify Reauthorization Required',
      summary: `Workspace ${workspaceId} (${shopDomain}) requires Shopify OAuth reauthorization: ${reason}`,
      workspaceId,
      details: { shopDomain, reason },
    })
    .catch(() => {});

  try {
    const [recipient, workspace] = await Promise.all([
      repo.getWorkspaceBillingRecipient(workspaceId),
      repo.getWorkspaceById(workspaceId),
    ]);
    if (recipient?.email) {
      await sendShopifyReauthRequiredEmail({
        to: recipient.email,
        fullName: recipient.fullName,
        workspaceName: workspace?.name,
        shopDomain,
        reason,
      });
    }
  } catch {
    // Best-effort merchant notification; never mask underlying refresh error
  }
}

export async function refreshShopifyToken(
  repo: DatabaseRepository,
  workspaceId: string,
  options: RefreshTokenOptions = {}
): Promise<{ accessToken: string; expiresAt: string | null }> {
  // Prevent concurrent refresh calls within this process
  const activeLock = refreshLocks.get(workspaceId);
  if (activeLock) {
    return activeLock;
  }

  const refreshPromise = (async () => {
    return repo.withShopifyRefreshLock(workspaceId, async (connection, saveConnection) => {
      // Distributed re-check under the database/repository lock:
      // If another instance/worker refreshed the token while we were waiting for the lock,
      // return the freshly rotated token without performing a duplicate HTTP request.
      const tokenExpiresAt = connection.tokenExpiresAt ? new Date(connection.tokenExpiresAt).getTime() : null;
      const isStillExpiring = !tokenExpiresAt || (tokenExpiresAt - Date.now() < 5 * 60 * 1000);
      if (!options.force && !isStillExpiring) {
        return {
          accessToken: decryptCredential(connection.accessTokenEncrypted),
          expiresAt: connection.tokenExpiresAt || null,
        };
      }

      if (!connection.refreshTokenEncrypted) {
        const wasAlreadyReauthRequired =
          connection.status === 'reauthorization_required' || connection.status === 'reauth_required';
        connection.status = 'reauthorization_required';
        await saveConnection(connection);
        if (!wasAlreadyReauthRequired) {
          await notifyShopifyReauthRequired(
            repo,
            workspaceId,
            connection.shopDomain,
            'No Shopify OAuth refresh token was available.'
          );
        }
        throw new Error(
          `[AIXSHOP Shopify Refresh] No refresh token available for store ${connection.shopDomain}. Reauthorization required.`
        );
      }

      const { apiKey, apiSecret } = getShopifyOAuthEnv();
      if (!apiKey || !apiSecret) {
        throw new Error('[AIXSHOP Shopify Refresh] Missing SHOPIFY_API_KEY or SHOPIFY_API_SECRET in environment.');
      }

      const refreshToken = decryptCredential(connection.refreshTokenEncrypted);
      const tokenUrl = `https://${connection.shopDomain}/admin/oauth/access_token`;
      const fetchFn = options.customFetch || fetch;
      const refreshController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const refreshTimer = refreshController ? setTimeout(() => refreshController.abort(), 15000) : null;

      let response: Response;
      try {
        response = await fetchFn(tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
          },
          body: JSON.stringify({
            client_id: apiKey,
            client_secret: apiSecret,
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
          }),
          signal: refreshController ? refreshController.signal : undefined,
        });
      } finally {
        if (refreshTimer) clearTimeout(refreshTimer);
      }

      if (!response.ok) {
        const errText = typeof response.text === 'function' ? await response.text() : '';
        if (response.status === 400 || response.status === 401) {
          const wasAlreadyReauthRequired =
            connection.status === 'reauthorization_required' || connection.status === 'reauth_required';
          connection.status = 'reauthorization_required';
          await saveConnection(connection);
          if (!wasAlreadyReauthRequired) {
            await notifyShopifyReauthRequired(
              repo,
              workspaceId,
              connection.shopDomain,
              `Shopify rejected token refresh with HTTP ${response.status}.`
            );
          }
          throw new Error(
            `[AIXSHOP Shopify Refresh] Merchant reauthorization required: refresh token expired or revoked for ${connection.shopDomain}.`
          );
        }
        throw new Error(`[AIXSHOP Shopify Refresh] Token refresh failed with HTTP ${response.status}: ${errText.slice(0, 300)}`);
      }

      const tokenData = await response.json();
      const newAccessToken = tokenData.access_token;
      if (!newAccessToken || typeof newAccessToken !== 'string') {
        throw new Error('[AIXSHOP Shopify Refresh] Invalid refresh response: missing access_token.');
      }

      // Refresh-token rotation: Shopify issues a new refresh token on refresh
      const newRefreshToken = tokenData.refresh_token || refreshToken;
      const now = Date.now();
      const newExpiresAt = tokenData.expires_in
        ? new Date(now + tokenData.expires_in * 1000).toISOString()
        : null;
      const newRefreshExpiresAt = tokenData.refresh_token_expires_in
        ? new Date(now + tokenData.refresh_token_expires_in * 1000).toISOString()
        : connection.refreshTokenExpiresAt || null;

      const updatedConn: ShopifyConnectionRecord = {
        ...connection,
        accessTokenEncrypted: encryptCredential(newAccessToken),
        refreshTokenEncrypted: encryptCredential(newRefreshToken),
        tokenExpiresAt: newExpiresAt,
        refreshTokenExpiresAt: newRefreshExpiresAt,
        lastRefreshedAt: new Date(now).toISOString(),
        lastVerifiedAt: new Date(now).toISOString(),
        status: 'connected',
        updatedAt: new Date(now).toISOString(),
      };

      await saveConnection(updatedConn);

      return {
        accessToken: newAccessToken,
        expiresAt: newExpiresAt,
      };
    });
  })();

  refreshLocks.set(workspaceId, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    refreshLocks.delete(workspaceId);
  }
}

/**
 * Returns a valid, non-expired decrypted Shopify access token for a workspace.
 * Automatically refreshes expiring tokens (within 5 minutes of expiry) or on-demand when expired.
 */
export async function getValidShopifyAccessToken(
  repo: DatabaseRepository,
  workspaceId: string,
  options: RefreshTokenOptions = {}
): Promise<string> {
  const connection = await repo.getShopifyConnection(workspaceId);
  if (!connection || connection.status === 'disconnected') {
    throw new Error(`[AIXSHOP Shopify] Workspace ${workspaceId} is not connected to Shopify.`);
  }

  if (connection.status === 'reauthorization_required' || connection.status === 'reauth_required') {
    throw new Error(`[AIXSHOP Shopify] Connection for ${connection.shopDomain} requires merchant reauthorization.`);
  }

  const tokenExpiresAt = connection.tokenExpiresAt ? new Date(connection.tokenExpiresAt).getTime() : null;
  const isExpiringSoon = tokenExpiresAt && (tokenExpiresAt - Date.now() < 5 * 60 * 1000);

  if (options.force || isExpiringSoon) {
    const refreshed = await refreshShopifyToken(repo, workspaceId, options);
    return refreshed.accessToken;
  }

  return decryptCredential(connection.accessTokenEncrypted);
}

/**
 * Disconnects the workspace's Shopify connection:
 * - Deletes encrypted tokens locally.
 * - Marks connection status as 'disconnected'.
 * - Preserves previously imported catalog products and audit history.
 * - Truthfully reports that credentials were removed locally without claiming Shopify-side app deletion.
 */
export async function disconnectShopify(
  repo: DatabaseRepository,
  workspaceId: string,
  options: { customFetch?: typeof fetch; revokeRemote?: boolean } = {}
): Promise<{
  success: boolean;
  message: string;
  remoteWebhooksRemoved?: number;
  remoteRevoked?: boolean;
  warning?: string;
}> {
  const connection = await repo.getShopifyConnection(workspaceId);
  if (!connection) {
    return { success: true, message: 'No Shopify connection existed for workspace.' };
  }

  let remoteWebhooksRemoved = 0;
  let remoteRevoked = false;
  let remoteWarning: string | undefined;

  const shouldAttemptRemoteCleanup =
    Boolean(connection.accessTokenEncrypted) &&
    options.revokeRemote !== false &&
    (Boolean(options.customFetch) ||
      options.revokeRemote === true ||
      process.env.NODE_ENV === 'production');

  if (shouldAttemptRemoteCleanup) {
    try {
      const accessToken = decryptCredential(connection.accessTokenEncrypted);
      const fetchFn = options.customFetch || fetch;
      const { webhookUrl } = getShopifyOAuthEnv();

      // Best-effort remote webhook subscription deletion
      try {
        const liveSubs = await getShopifyWebhookSubscriptionsWithStatus(
          connection.shopDomain,
          accessToken,
          { customFetch: fetchFn, maxPages: 5 }
        );
        const idsToDelete = liveSubs.subscriptions
          .filter(s => !webhookUrl || !s.callbackUrl || s.callbackUrl === webhookUrl)
          .map(s => s.id);

        const deleteMutation = `
          mutation webhookSubscriptionDelete($id: ID!) {
            webhookSubscriptionDelete(id: $id) {
              deletedWebhookSubscriptionId
              userErrors { field message }
            }
          }
        `;
        for (const subId of idsToDelete) {
          try {
            const delRes = await executeShopifyGraphQL<{
              webhookSubscriptionDelete: { deletedWebhookSubscriptionId: string | null };
            }>(connection.shopDomain, accessToken, deleteMutation, { id: subId }, { customFetch: fetchFn, maxRetries: 0, timeoutMs: 5000 });
            if (delRes.data?.webhookSubscriptionDelete?.deletedWebhookSubscriptionId) {
              remoteWebhooksRemoved++;
            }
          } catch {
            // Continue revoking access token even if individual webhook delete fails
          }
        }
      } catch {
        // Proceed with remote token revocation
      }

      // Best-effort Shopify Admin API permission revocation (REST api_permissions/current.json)
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
      try {
        const revokeRes = await fetchFn(
          `https://${connection.shopDomain}/admin/api_permissions/current.json`,
          {
            method: 'DELETE',
            headers: {
              'X-Shopify-Access-Token': accessToken,
              'Accept': 'application/json',
            },
            signal: controller ? controller.signal : undefined,
          }
        );
        remoteRevoked = revokeRes.ok || revokeRes.status === 200 || revokeRes.status === 204;
      } finally {
        if (timer) clearTimeout(timer);
      }
    } catch (err: any) {
      remoteWarning = `Local credentials were deleted, though remote Shopify cleanup encountered an error: ${err?.message || 'network unavailable'}`;
    }
  }

  await repo.deleteShopifyConnection(workspaceId);

  // Update store profile connector & disconnect Shopify OAuth flag honestly while preserving domain & catalog
  const storeProfile = await repo.getStoreByWorkspace(workspaceId);
  if (storeProfile) {
    const connectors = (storeProfile.connectors || []).map(c =>
      c.id === 'shopify' || c.id === 'shopify_primary' || c.type === 'shopify'
        ? { ...c, status: 'disconnected' as const }
        : c
    );
    const hasRemainingProducts = (storeProfile.skuCount || 0) > 0;
    const nextClassification =
      storeProfile.sourceClassification === 'shopify_oauth'
        ? (hasRemainingProducts ? 'manual_import' : 'unconfigured')
        : storeProfile.sourceClassification;
    await repo.saveStoreProfile(workspaceId, {
      ...storeProfile,
      shopifyConnected: false,
      shopifyShopDomain: undefined,
      sourceClassification: nextClassification,
      connectors,
    });
  }

  return {
    success: true,
    remoteWebhooksRemoved,
    remoteRevoked,
    ...(remoteWarning ? { warning: remoteWarning } : {}),
    message: remoteRevoked
      ? `Successfully revoked Shopify access token, removed ${remoteWebhooksRemoved} remote webhook(s), and disconnected ${connection.shopDomain}. Catalog data and audit history preserved.`
      : `Successfully removed stored credentials and disconnected Shopify store ${connection.shopDomain} locally. Catalog data and audit history preserved. To completely remove AIXSHOP permissions, uninstall the app from Shopify Admin > Apps settings.`,
  };
}
