import { FeedLifecycleStatus, FeedPlatform } from '../../domain/feed/feedValidationEngine';

export interface ExternalFeedConnectorState {
  platform: FeedPlatform;
  adapterName: string;
  connected: boolean;
  status: FeedLifecycleStatus;
  credentialsConfigured: boolean;
  externalPlatformAccepted: false | boolean;
  lastValidatedAt?: string | null;
  lastExportedAt?: string | null;
  lastSubmittedAt?: string | null;
  lastPlatformResponse?: string | null;
  missingRequirements: string[];
}

export interface FeedSubmissionAttemptResult {
  submitted: boolean;
  status: FeedLifecycleStatus;
  externalPlatformAccepted: boolean;
  message: string;
  platformResponseRef?: string | null;
}

export interface ExternalFeedPlatformAdapter {
  readonly platform: FeedPlatform;
  readonly adapterName: string;
  getConnectorStatus(): ExternalFeedConnectorState;
  submitFeed(params: {
    workspaceId: string;
    rowCount: number;
    payloadDigest: string;
  }): Promise<FeedSubmissionAttemptResult>;
}

export class GoogleMerchantFeedAdapter implements ExternalFeedPlatformAdapter {
  public readonly platform: FeedPlatform = 'google_merchant_center';
  public readonly adapterName = 'Google Content API for Shopping / Merchant API';

  getConnectorStatus(): ExternalFeedConnectorState {
    const merchantId = (process.env.GOOGLE_MERCHANT_CENTER_ID || '').trim();
    const creds = (process.env.GOOGLE_MERCHANT_SERVICE_ACCOUNT_JSON || '').trim();
    const configured = Boolean(merchantId && creds);

    return {
      platform: this.platform,
      adapterName: this.adapterName,
      connected: false,
      status: 'not_connected',
      credentialsConfigured: configured,
      externalPlatformAccepted: false,
      missingRequirements: configured
        ? ['Live Merchant API OAuth submission is disabled unless explicitly executed']
        : ['GOOGLE_MERCHANT_CENTER_ID', 'GOOGLE_MERCHANT_SERVICE_ACCOUNT_JSON'],
    };
  }

  async submitFeed(): Promise<FeedSubmissionAttemptResult> {
    return {
      submitted: false,
      status: 'not_connected',
      externalPlatformAccepted: false,
      message:
        'Google Merchant Center external submission adapter is not connected (requires GOOGLE_MERCHANT_CENTER_ID and live OAuth/service account credentials). Export CSV locally for manual upload.',
      platformResponseRef: null,
    };
  }
}

export class MetaCatalogFeedAdapter implements ExternalFeedPlatformAdapter {
  public readonly platform: FeedPlatform = 'meta_commerce';
  public readonly adapterName = 'Meta Commerce Catalog Batch API';

  getConnectorStatus(): ExternalFeedConnectorState {
    const catalogId = (process.env.META_COMMERCE_CATALOG_ID || '').trim();
    const token = (process.env.META_COMMERCE_ACCESS_TOKEN || '').trim();
    const configured = Boolean(catalogId && token);

    return {
      platform: this.platform,
      adapterName: this.adapterName,
      connected: false,
      status: 'not_connected',
      credentialsConfigured: configured,
      externalPlatformAccepted: false,
      missingRequirements: configured
        ? ['Live Meta Graph Batch submission requires explicit merchant authorization']
        : ['META_COMMERCE_CATALOG_ID', 'META_COMMERCE_ACCESS_TOKEN'],
    };
  }

  async submitFeed(): Promise<FeedSubmissionAttemptResult> {
    return {
      submitted: false,
      status: 'not_connected',
      externalPlatformAccepted: false,
      message:
        'Meta Commerce external submission adapter is not connected (requires META_COMMERCE_CATALOG_ID and META_COMMERCE_ACCESS_TOKEN). Export CSV locally for Meta Commerce Manager upload.',
      platformResponseRef: null,
    };
  }
}

export class SchemaOrgFeedAdapter implements ExternalFeedPlatformAdapter {
  public readonly platform: FeedPlatform = 'schema_org';
  public readonly adapterName = 'Storefront JSON-LD Structured Data';

  getConnectorStatus(): ExternalFeedConnectorState {
    return {
      platform: this.platform,
      adapterName: this.adapterName,
      connected: false,
      status: 'locally_validated',
      credentialsConfigured: true,
      externalPlatformAccepted: false,
      missingRequirements: [
        'Use Shopify Theme App Extension verification or Google Rich Results Test to verify live storefront JSON-LD rendering',
      ],
    };
  }

  async submitFeed(): Promise<FeedSubmissionAttemptResult> {
    return {
      submitted: false,
      status: 'generated',
      externalPlatformAccepted: false,
      message:
        'Schema.org JSON-LD is generated locally for storefront embedding or Shopify Theme App Extension verification; it does not push to an external feed inbox.',
      platformResponseRef: null,
    };
  }
}

export function getExternalFeedAdapter(platform: FeedPlatform): ExternalFeedPlatformAdapter {
  if (platform === 'meta_commerce') return new MetaCatalogFeedAdapter();
  if (platform === 'schema_org') return new SchemaOrgFeedAdapter();
  return new GoogleMerchantFeedAdapter();
}
