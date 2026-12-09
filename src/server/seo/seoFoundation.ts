import { isLoopbackOrLocalHostname, validateProductionAppUrl } from '../config/productionConfig';

export interface ResolveCanonicalOriginOptions {
  nodeEnv?: string;
  rawAppUrl?: string;
  localPort?: number;
}

export interface CanonicalOriginResult {
  available: boolean;
  origin: string | null;
  source: 'app_url' | 'local_dev_default' | 'unavailable';
  isProduction: boolean;
  reason?: string;
}

export interface SitemapRouteEntry {
  path: '/landing';
  changefreq: 'weekly' | 'monthly';
  priority: string;
}

export const SITEMAP_PUBLIC_ROUTES: readonly SitemapRouteEntry[] = [
  { path: '/landing', changefreq: 'weekly', priority: '1.0' },
];

export const SITE_NAME = 'AIXSHOP v1.0';
export const OG_IMAGE_PATH = '/og-card.png';

export interface SchemaOrgWebSiteNode {
  '@type': 'WebSite';
  name: string;
  url: string;
}

export interface SchemaOrgSoftwareApplicationNode {
  '@type': 'SoftwareApplication';
  name: string;
  applicationCategory: 'BusinessApplication';
  operatingSystem: 'Web';
  description: string;
  url: string;
}

export interface LandingSchemaOrgJsonLd {
  '@context': 'https://schema.org';
  '@graph': [SchemaOrgWebSiteNode, SchemaOrgSoftwareApplicationNode];
}

export interface HtmlSeoMetadata {
  routeKey: 'home' | 'landing' | 'privacy' | 'terms' | 'settings' | 'workspace' | 'not-found';
  indexable: boolean;
  title: string;
  description: string;
  robots: 'index, follow' | 'noindex, nofollow';
  canonicalUrl: string | null;
  ogUrl: string | null;
  ogType: 'website';
  ogSiteName: string;
  ogTitle: string;
  ogDescription: string;
  ogImageUrl: string | null;
  ogImageAlt: string | null;
  twitterCard: 'summary_large_image' | 'summary';
  twitterTitle: string;
  twitterDescription: string;
  twitterImageUrl: string | null;
  jsonLd: LandingSchemaOrgJsonLd | null;
}

const KNOWN_DISALLOW_PATHS = ['/api/'];

const WORKSPACE_QUERY_PAGES = new Set([
  'home',
  'audit',
  'products',
  'product-detail',
  'actions',
  'ai-discovery',
  'feed-readiness',
  'business-profile',
  'ai-visibility',
  'settings',
]);

const WORKSPACE_PATH_PREFIXES = [
  '/audit',
  '/products',
  '/product-detail',
  '/actions',
  '/ai-discovery',
  '/feed-readiness',
  '/business-profile',
  '/ai-visibility',
] as const;

const PRIVATE_QUERY_PARAMS = [
  'shopify',
  'shopify_error',
  'shop',
  'checkout',
  'session_id',
  'tab',
  'reset_token',
  'verify_email_token',
] as const;

function matchesPathPrefix(normalizedPath: string, prefix: string): boolean {
  return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`);
}

function normalizeOriginString(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Serializes JSON-LD safely for embedding inside an HTML `<script type="application/ld+json">`
 * element, escaping characters that could terminate the script element or trigger HTML parsing quirks.
 */
export function serializeJsonLdForHtml(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error('Cannot serialize undefined JSON-LD payload.');
  }
  return serialized
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildLandingSchemaOrgJsonLd(params: {
  name?: string;
  description: string;
  canonicalUrl: string;
}): LandingSchemaOrgJsonLd {
  const name = params.name ?? SITE_NAME;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name,
        url: params.canonicalUrl,
      },
      {
        '@type': 'SoftwareApplication',
        name,
        applicationCategory: 'BusinessApplication',
        operatingSystem: 'Web',
        description: params.description,
        url: params.canonicalUrl,
      },
    ],
  };
}

function resolveFallbackLocalPort(explicitPort?: number): number {
  if (typeof explicitPort === 'number' && Number.isInteger(explicitPort) && explicitPort >= 1 && explicitPort <= 65535) {
    return explicitPort;
  }
  const envPort = Number.parseInt(process.env.PORT || '', 10);
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) {
    return envPort;
  }
  return 3000;
}

/**
 * Resolves the trusted canonical origin for SEO outputs (sitemap, robots, canonical/OG tags).
 *
 * Security invariants:
 * - Never derives the origin from untrusted `Host` or `X-Forwarded-Host` request headers.
 * - In production (`NODE_ENV=production`), strictly delegates to `validateProductionAppUrl()`
 *   so missing, placeholder (`MY_APP_URL`, `example.com`), HTTP, or localhost/loopback values
 *   fail safely (`available: false`).
 * - In development/test, supports explicit valid `APP_URL` (including loopback dev origins) or
 *   falls back to the local process port (`http://localhost:<port>`), while rejecting malformed
 *   or placeholder external overrides such as `https://example.com`.
 */
export function resolveCanonicalOrigin(options: ResolveCanonicalOriginOptions = {}): CanonicalOriginResult {
  const env = 'nodeEnv' in options ? options.nodeEnv : process.env.NODE_ENV;
  const isProduction = env === 'production';
  const rawInput = 'rawAppUrl' in options ? options.rawAppUrl : process.env.APP_URL;
  const raw = (rawInput || '').trim();

  if (isProduction) {
    const check = validateProductionAppUrl(raw, { allowHttpLocal: false, varName: 'APP_URL' });
    if (!check.valid || !check.normalizedUrl) {
      return {
        available: false,
        origin: null,
        source: 'unavailable',
        isProduction: true,
        reason: check.error || 'APP_URL is not configured for production.',
      };
    }
    return {
      available: true,
      origin: normalizeOriginString(check.normalizedUrl),
      source: 'app_url',
      isProduction: true,
    };
  }

  if (!raw || raw === 'MY_APP_URL') {
    const port = resolveFallbackLocalPort(options.localPort);
    return {
      available: true,
      origin: `http://localhost:${port}`,
      source: 'local_dev_default',
      isProduction: false,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      available: false,
      origin: null,
      source: 'unavailable',
      isProduction: false,
      reason: 'APP_URL is not a valid URL.',
    };
  }

  if (parsed.username || parsed.password) {
    return {
      available: false,
      origin: null,
      source: 'unavailable',
      isProduction: false,
      reason: 'APP_URL must not contain credentials.',
    };
  }

  if (parsed.search || parsed.hash) {
    return {
      available: false,
      origin: null,
      source: 'unavailable',
      isProduction: false,
      reason: 'APP_URL must not contain query parameters or fragments.',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      available: false,
      origin: null,
      source: 'unavailable',
      isProduction: false,
      reason: 'APP_URL must use http:// or https://.',
    };
  }

  if (isLoopbackOrLocalHostname(parsed.hostname)) {
    const normalizedPath = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return {
      available: true,
      origin: normalizeOriginString(`${parsed.origin}${normalizedPath}`),
      source: 'app_url',
      isProduction: false,
    };
  }

  const check = validateProductionAppUrl(raw, { allowHttpLocal: true, varName: 'APP_URL' });
  if (!check.valid || !check.normalizedUrl) {
    return {
      available: false,
      origin: null,
      source: 'unavailable',
      isProduction: false,
      reason: check.error || 'APP_URL is invalid.',
    };
  }

  return {
    available: true,
    origin: normalizeOriginString(check.normalizedUrl),
    source: 'app_url',
    isProduction: false,
  };
}

/**
 * Normalizes public URL paths and maps legacy aliases (`/privacy-policy`, `/terms-of-service`)
 * to their canonical equivalents without trailing slashes on subpaths.
 */
export function normalizeCanonicalRoutePath(rawPath: string): string {
  const pathOnly = String(rawPath || '/').split('#')[0].split('?')[0].trim();
  const collapsed = pathOnly.replace(/\/{2,}/g, '/');
  const lowered =
    collapsed.length > 1 ? collapsed.replace(/\/+$/, '').toLowerCase() : collapsed.toLowerCase();

  if (!lowered || lowered === '') return '/';
  if (lowered === '/privacy-policy') return '/privacy';
  if (lowered === '/terms-of-service') return '/terms';
  return lowered;
}

export function buildCanonicalUrl(origin: string, routePath: string): string {
  const cleanOrigin = normalizeOriginString(origin);
  if (!cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) {
    throw new Error('Cannot construct canonical URL without a valid absolute origin.');
  }
  const normalizedPath = normalizeCanonicalRoutePath(routePath);
  return normalizedPath === '/' ? `${cleanOrigin}/` : `${cleanOrigin}${normalizedPath}`;
}

export function buildSitemapXml(origin: string): string {
  const cleanOrigin = normalizeOriginString(origin);
  if (!cleanOrigin || !/^https?:\/\//i.test(cleanOrigin)) {
    throw new Error('Cannot generate XML sitemap without an absolute origin URL.');
  }

  const entries = SITEMAP_PUBLIC_ROUTES.map((entry) => {
    const loc = buildCanonicalUrl(cleanOrigin, entry.path);
    return [
      '  <url>',
      `    <loc>${escapeXml(loc)}</loc>`,
      `    <changefreq>${entry.changefreq}</changefreq>`,
      `    <priority>${entry.priority}</priority>`,
      '  </url>',
    ].join('\n');
  });

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>\n`;
}

export function buildUnavailableSitemapXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    '  <!-- Sitemap unavailable: APP_URL must be configured as a valid canonical origin. -->',
    '</urlset>',
    '',
  ].join('\n');
}

export function buildRobotsTxt(options: {
  origin: string | null;
  additionalDisallowPaths?: readonly string[];
}): string {
  const disallowLines = Array.from(
    new Set(
      [...KNOWN_DISALLOW_PATHS, ...(options.additionalDisallowPaths || [])]
        .map((p) => p.trim())
        .filter((p) => p.startsWith('/'))
    )
  );

  const lines: string[] = [
    'User-agent: *',
    'Allow: /',
    'Allow: /landing',
    'Allow: /privacy',
    'Allow: /terms',
    ...disallowLines.map((p) => `Disallow: ${p}`),
  ];

  if (options.origin && /^https?:\/\//i.test(options.origin)) {
    lines.push(`Sitemap: ${normalizeOriginString(options.origin)}/sitemap.xml`);
  }

  return `${lines.join('\n')}\n`;
}

export function resolveHtmlSeoMetadata(params: {
  rawPath: string;
  rawSearch?: string;
  isKnownRoute?: boolean;
  canonicalOrigin: string | null;
}): HtmlSeoMetadata {
  const normalizedPath = normalizeCanonicalRoutePath(params.rawPath);
  const searchParams = new URLSearchParams((params.rawSearch || '').replace(/^\?/, ''));
  const hasPrivateQueryParam = PRIVATE_QUERY_PARAMS.some((key) => searchParams.has(key));
  const cleanOrigin =
    params.canonicalOrigin && /^https?:\/\//i.test(params.canonicalOrigin)
      ? normalizeOriginString(params.canonicalOrigin)
      : null;

  const isKnownRoute = params.isKnownRoute ?? true;
  let routeKey: HtmlSeoMetadata['routeKey'] = 'not-found';
  let canonicalPath: string | null = null;

  if (isKnownRoute) {
    if (normalizedPath === '/landing') {
      routeKey = 'landing';
      canonicalPath = hasPrivateQueryParam ? null : '/landing';
    } else if (normalizedPath === '/privacy') {
      routeKey = 'privacy';
    } else if (normalizedPath === '/terms') {
      routeKey = 'terms';
    } else if (matchesPathPrefix(normalizedPath, '/settings')) {
      routeKey = 'settings';
    } else if (normalizedPath === '/home') {
      routeKey = 'home';
    } else if (WORKSPACE_PATH_PREFIXES.some((prefix) => matchesPathPrefix(normalizedPath, prefix))) {
      routeKey = 'workspace';
    } else if (normalizedPath === '/') {
      const pageParam = searchParams.get('page');
      if (pageParam !== null) {
        if (pageParam === 'landing') {
          routeKey = 'landing';
          canonicalPath = hasPrivateQueryParam ? null : '/landing';
        } else if (pageParam === 'privacy') {
          routeKey = 'privacy';
        } else if (pageParam === 'terms') {
          routeKey = 'terms';
        } else if (pageParam === 'settings') {
          routeKey = 'settings';
        } else if (pageParam === 'home') {
          routeKey = 'home';
        } else if (WORKSPACE_QUERY_PAGES.has(pageParam)) {
          routeKey = 'workspace';
        } else {
          routeKey = 'not-found';
        }
      } else if (
        searchParams.has('shopify') ||
        searchParams.has('shopify_error') ||
        searchParams.has('shop') ||
        searchParams.has('tab')
      ) {
        routeKey = 'settings';
      } else {
        routeKey = 'home';
      }
    }
  }

  let title: string;
  let description: string;
  let indexable = false;

  switch (routeKey) {
    case 'home':
      indexable = false;
      title = 'Merchant Workspace — AIXSHOP v1.0';
      description =
        'AIXSHOP v1.0 merchant workspace for catalog audits, issue remediation, and product feed diagnostics.';
      break;
    case 'landing':
      indexable = !hasPrivateQueryParam;
      title = 'AIXSHOP v1.0 — Product Catalog Intelligence for Online Merchants';
      description =
        'Audit Shopify and merchant product catalogs for GTIN validity, variant completeness, evidence-backed attributes, and Google Merchant feed readiness.';
      break;
    case 'privacy':
      indexable = false;
      title = 'Privacy Policy (Draft) — AIXSHOP v1.0';
      description =
        'Draft Privacy Policy for AIXSHOP v1.0 covering workspace catalog data, merchant integrations, billing records, and operational security.';
      break;
    case 'terms':
      indexable = false;
      title = 'Terms of Service (Draft) — AIXSHOP v1.0';
      description =
        'Draft Terms of Service for AIXSHOP v1.0 outlining service scope, merchant data responsibilities, and subscription terms.';
      break;
    case 'settings':
      indexable = false;
      title = 'Workspace Settings — AIXSHOP v1.0';
      description =
        'Manage store profile, Shopify connection, workspace access, and subscription billing settings in AIXSHOP v1.0.';
      break;
    case 'workspace':
      indexable = false;
      title = 'Merchant Workspace — AIXSHOP v1.0';
      description =
        'AIXSHOP v1.0 merchant workspace for catalog audits, issue remediation, and product feed diagnostics.';
      break;
    case 'not-found':
    default:
      indexable = false;
      title = 'Page Not Found (404) — AIXSHOP v1.0';
      description = 'The requested page could not be found on AIXSHOP v1.0.';
      break;
  }

  const canonicalUrl =
    indexable && canonicalPath && cleanOrigin ? buildCanonicalUrl(cleanOrigin, canonicalPath) : null;
  const ogImageUrl = cleanOrigin ? `${cleanOrigin}${OG_IMAGE_PATH}` : null;
  const ogImageAlt = ogImageUrl
    ? 'AIXSHOP v1.0 — AI Commerce Visibility & Product Catalog Intelligence'
    : null;

  const jsonLd =
    routeKey === 'landing' && indexable && canonicalUrl
      ? buildLandingSchemaOrgJsonLd({
          name: SITE_NAME,
          description,
          canonicalUrl,
        })
      : null;

  return {
    routeKey,
    indexable,
    title,
    description,
    robots: indexable ? 'index, follow' : 'noindex, nofollow',
    canonicalUrl,
    ogUrl: canonicalUrl,
    ogType: 'website',
    ogSiteName: SITE_NAME,
    ogTitle: title,
    ogDescription: description,
    ogImageUrl,
    ogImageAlt,
    twitterCard: ogImageUrl ? 'summary_large_image' : 'summary',
    twitterTitle: title,
    twitterDescription: description,
    twitterImageUrl: ogImageUrl,
    jsonLd,
  };
}

const MANAGED_SEO_TAG_PATTERNS: readonly RegExp[] = [
  /[ \t]*<title>[\s\S]*?<\/title>\s*/gi,
  /[ \t]*<meta\b[^>]*\bname=["']description["'][^>]*>\s*/gi,
  /[ \t]*<meta\b[^>]*\bname=["']robots["'][^>]*>\s*/gi,
  /[ \t]*<link\b[^>]*\brel=["']canonical["'][^>]*>\s*/gi,
  /[ \t]*<meta\b[^>]*\bproperty=["']og:[^"']+["'][^>]*>\s*/gi,
  /[ \t]*<meta\b[^>]*\bname=["']twitter:[^"']+["'][^>]*>\s*/gi,
  /[ \t]*<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>[\s\S]*?<\/script>\s*/gi,
];

/**
 * Replaces managed SEO head tags cleanly with zero duplicates while preserving
 * security meta tags (`referrer`), icons, fonts, and SPA bundle scripts.
 */
export function injectSeoMetadataIntoHtml(rawHtml: string, metadata: HtmlSeoMetadata): string {
  let cleaned = rawHtml;
  for (const pattern of MANAGED_SEO_TAG_PATTERNS) {
    cleaned = cleaned.replace(pattern, '');
  }

  const tagLines: string[] = [
    `    <title>${escapeHtmlText(metadata.title)}</title>`,
    `    <meta name="description" content="${escapeHtmlAttr(metadata.description)}" />`,
    `    <meta name="robots" content="${escapeHtmlAttr(metadata.robots)}" />`,
  ];

  if (metadata.canonicalUrl) {
    tagLines.push(`    <link rel="canonical" href="${escapeHtmlAttr(metadata.canonicalUrl)}" />`);
  }

  tagLines.push(
    `    <meta property="og:type" content="${escapeHtmlAttr(metadata.ogType)}" />`,
    `    <meta property="og:site_name" content="${escapeHtmlAttr(metadata.ogSiteName)}" />`,
    `    <meta property="og:title" content="${escapeHtmlAttr(metadata.ogTitle)}" />`,
    `    <meta property="og:description" content="${escapeHtmlAttr(metadata.ogDescription)}" />`
  );

  if (metadata.ogUrl) {
    tagLines.push(`    <meta property="og:url" content="${escapeHtmlAttr(metadata.ogUrl)}" />`);
  }
  if (metadata.ogImageUrl) {
    tagLines.push(`    <meta property="og:image" content="${escapeHtmlAttr(metadata.ogImageUrl)}" />`);
    if (metadata.ogImageAlt) {
      tagLines.push(
        `    <meta property="og:image:alt" content="${escapeHtmlAttr(metadata.ogImageAlt)}" />`
      );
    }
  }

  tagLines.push(
    `    <meta name="twitter:card" content="${escapeHtmlAttr(metadata.twitterCard)}" />`,
    `    <meta name="twitter:title" content="${escapeHtmlAttr(metadata.twitterTitle)}" />`,
    `    <meta name="twitter:description" content="${escapeHtmlAttr(metadata.twitterDescription)}" />`
  );

  if (metadata.twitterImageUrl) {
    tagLines.push(
      `    <meta name="twitter:image" content="${escapeHtmlAttr(metadata.twitterImageUrl)}" />`
    );
  }

  if (
    metadata.routeKey === 'landing' &&
    metadata.indexable &&
    metadata.canonicalUrl &&
    metadata.jsonLd
  ) {
    tagLines.push(
      `    <script type="application/ld+json">${serializeJsonLdForHtml(metadata.jsonLd)}</script>`
    );
  }

  const block = `${tagLines.join('\n')}\n`;

  const referrerMatch = cleaned.match(/([ \t]*<meta\b[^>]*\bname=["']referrer["'][^>]*>\s*)/i);
  if (referrerMatch && referrerMatch.index !== undefined) {
    const insertAt = referrerMatch.index + referrerMatch[0].length;
    return `${cleaned.slice(0, insertAt)}${block}${cleaned.slice(insertAt)}`;
  }

  if (/<\/head>/i.test(cleaned)) {
    return cleaned.replace(/<\/head>/i, () => `${block}  </head>`);
  }

  return `${block}${cleaned}`;
}
