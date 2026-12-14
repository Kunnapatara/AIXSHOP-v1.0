import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { DatabaseRepository } from '../db/repository';
import {
  DomainVerificationChallengeRecord,
  DomainVerificationMethod,
} from '../../domain/intelligence/types';
import { normalizeVerifiedDomainHostname } from '../../domain/aiDiscovery/discoveryEngine';
import { fetchPublicStorefrontHtml, CustomDnsLookupFn } from '../shopify/storefrontFetch';
import { recordIndependentBusinessVerification } from '../routes/businessProfileRoutes';

const CHALLENGE_TTL_MS = 24 * 60 * 60 * 1000;

export type CustomTxtResolveFn = (hostname: string) => Promise<string[][]>;

export interface VerifyDomainChallengeOptions {
  customResolveTxt?: CustomTxtResolveFn;
  customFetch?: typeof fetch;
  customDnsLookup?: CustomDnsLookupFn;
}

export function normalizeVerificationDomain(rawDomain: string): {
  valid: boolean;
  domain?: string;
  reason?: string;
} {
  const normalized = normalizeVerifiedDomainHostname(rawDomain);
  if (!normalized) {
    return {
      valid: false,
      reason:
        'Invalid or disallowed domain. Provide a public domain hostname (e.g. store.example.com) without localhost, IP addresses, paths, or placeholder domains.',
    };
  }
  const bare = normalized.replace(/^\[|\]$/g, '');
  if (
    net.isIP(bare) !== 0 ||
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare.endsWith('.local') ||
    bare.endsWith('.internal') ||
    bare.endsWith('.arpa')
  ) {
    return {
      valid: false,
      reason: 'IP addresses, localhost, and internal network hostnames cannot be used for domain ownership verification.',
    };
  }
  return { valid: true, domain: normalized };
}

export async function createDomainVerificationChallenge(
  repo: DatabaseRepository,
  workspaceId: string,
  rawDomain: string,
  method: DomainVerificationMethod
): Promise<{
  challenge?: DomainVerificationChallengeRecord;
  error?: string;
  code?: string;
}> {
  if (method !== 'dns_txt' && method !== 'https_well_known') {
    return {
      error: 'Unsupported domain verification method. Expected "dns_txt" or "https_well_known".',
      code: 'INVALID_VERIFICATION_METHOD',
    };
  }

  const domainCheck = normalizeVerificationDomain(rawDomain);
  if (!domainCheck.valid || !domainCheck.domain) {
    return {
      error: domainCheck.reason || 'Invalid domain',
      code: 'INVALID_VERIFICATION_DOMAIN',
    };
  }

  const domain = domainCheck.domain;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const expiresAt = new Date(now + CHALLENGE_TTL_MS).toISOString();
  const randomHex = crypto.randomBytes(24).toString('hex');
  const token = `aixshop-site-verification=${randomHex}`;
  const txtRecordHost = `_aixshop-verification.${domain}`;

  const challenge: DomainVerificationChallengeRecord = {
    id: `dvc_${now}_${crypto.randomBytes(6).toString('hex')}`,
    workspaceId,
    domain,
    method,
    token,
    txtRecordHost,
    txtRecordValue: token,
    wellKnownUrl: `https://${domain}/.well-known/aixshop-verification.txt`,
    status: 'pending',
    failureReason: null,
    evidence: null,
    expiresAt,
    verifiedAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const saved = await repo.saveDomainVerificationChallenge(challenge);
  return { challenge: saved };
}

export async function verifyDomainChallenge(
  repo: DatabaseRepository,
  workspaceId: string,
  challengeId: string,
  options: VerifyDomainChallengeOptions = {}
): Promise<{
  verified: boolean;
  challenge?: DomainVerificationChallengeRecord;
  businessProfile?: any;
  error?: string;
  code?: string;
}> {
  const existing = await repo.getDomainVerificationChallengeById(workspaceId, challengeId);
  if (!existing) {
    return {
      verified: false,
      error: 'Domain verification challenge not found for this workspace.',
      code: 'CHALLENGE_NOT_FOUND',
    };
  }

  if (existing.workspaceId !== workspaceId) {
    return {
      verified: false,
      error: 'Forbidden: challenge does not belong to active workspace.',
      code: 'FORBIDDEN_WORKSPACE',
    };
  }

  if (new Date(existing.expiresAt).getTime() <= Date.now()) {
    const expired = await repo.saveDomainVerificationChallenge({
      ...existing,
      status: 'expired',
      failureReason: 'Verification challenge expired before confirmation. Generate a new challenge.',
      updatedAt: new Date().toISOString(),
    });
    return {
      verified: false,
      challenge: expired,
      error: expired.failureReason || 'Challenge expired.',
      code: 'CHALLENGE_EXPIRED',
    };
  }

  const nowIso = new Date().toISOString();

  // Execute real external check according to method
  if (existing.method === 'dns_txt') {
    const resolveTxtFn: CustomTxtResolveFn =
      options.customResolveTxt || ((host) => dns.promises.resolveTxt(host));

    const candidateHosts = [existing.txtRecordHost, existing.domain];
    let matchedHost: string | null = null;
    const observedRecords: string[] = [];
    const lookupErrors: string[] = [];

    for (const host of candidateHosts) {
      try {
        const records = await resolveTxtFn(host);
        for (const chunks of records) {
          const joined = chunks.join('').trim();
          observedRecords.push(`${host}: ${joined}`);
          if (joined === existing.token) {
            matchedHost = host;
            break;
          }
        }
        if (matchedHost) break;
      } catch (err: any) {
        lookupErrors.push(`${host}: ${err?.code || err?.message || 'TXT lookup failed'}`);
      }
    }

    if (!matchedHost) {
      const failed = await repo.saveDomainVerificationChallenge({
        ...existing,
        status: 'failed',
        failureReason: `DNS TXT verification failed: expected "${existing.token}" on "${existing.txtRecordHost}" (or "${existing.domain}"), but no matching TXT record was observed.`,
        evidence: {
          method: 'dns_txt',
          checkedAt: nowIso,
          checkedHosts: candidateHosts,
          observedRecordsCount: observedRecords.length,
          lookupErrors,
        },
        updatedAt: nowIso,
      });
      return {
        verified: false,
        challenge: failed,
        error: failed.failureReason || 'DNS TXT verification failed.',
        code: 'DOMAIN_VERIFICATION_FAILED',
      };
    }

    // Ensure business profile exists before recording server-controlled verification
    await ensureBusinessProfileExistsForVerification(repo, workspaceId, existing.domain);
    const evidence = {
      method: 'dns_txt',
      challengeId: existing.id,
      domain: existing.domain,
      matchedHost,
      verifiedAt: nowIso,
      tokenFingerprint: crypto.createHash('sha256').update(existing.token).digest('hex').slice(0, 16),
    };

    const updatedProfile = await recordIndependentBusinessVerification(
      repo,
      workspaceId,
      `dns_txt:${existing.domain}`,
      evidence
    );
    const verifiedChallenge = await repo.saveDomainVerificationChallenge({
      ...existing,
      status: 'verified',
      failureReason: null,
      evidence,
      verifiedAt: nowIso,
      updatedAt: nowIso,
    });

    return {
      verified: true,
      challenge: verifiedChallenge,
      businessProfile: updatedProfile,
    };
  }

  // Method: https_well_known (SSRF-hardened via storefrontFetch.ts)
  const fetchResult = await fetchPublicStorefrontHtml(existing.wellKnownUrl, {
    allowedHosts: new Set([existing.domain]),
    customFetch: options.customFetch,
    customDnsLookup: options.customDnsLookup,
    acceptTextPlain: true,
    maxRedirects: 2,
    timeoutMs: 8000,
    maxBytes: 64 * 1024,
  });

  if (!fetchResult.ok || !fetchResult.html) {
    const failed = await repo.saveDomainVerificationChallenge({
      ...existing,
      status: 'failed',
      failureReason: `HTTPS .well-known verification failed (${fetchResult.fetchStatus}): ${fetchResult.errorMessage || 'Unable to fetch verification token.'}`,
      evidence: {
        method: 'https_well_known',
        checkedAt: nowIso,
        url: existing.wellKnownUrl,
        fetchStatus: fetchResult.fetchStatus,
        httpStatus: fetchResult.httpStatus ?? null,
      },
      updatedAt: nowIso,
    });
    return {
      verified: false,
      challenge: failed,
      error: failed.failureReason || 'HTTPS .well-known verification failed.',
      code: 'DOMAIN_VERIFICATION_FAILED',
    };
  }

  const lines = fetchResult.html
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const exactTokenFound = lines.includes(existing.token);

  if (!exactTokenFound) {
    const failed = await repo.saveDomainVerificationChallenge({
      ...existing,
      status: 'failed',
      failureReason: `HTTPS .well-known file fetched from ${fetchResult.finalUrl}, but exact challenge token "${existing.token}" was not found.`,
      evidence: {
        method: 'https_well_known',
        checkedAt: nowIso,
        finalUrl: fetchResult.finalUrl,
        httpStatus: fetchResult.httpStatus ?? null,
      },
      updatedAt: nowIso,
    });
    return {
      verified: false,
      challenge: failed,
      error: failed.failureReason || 'Verification token mismatch.',
      code: 'DOMAIN_VERIFICATION_FAILED',
    };
  }

  await ensureBusinessProfileExistsForVerification(repo, workspaceId, existing.domain);
  const evidence = {
    method: 'https_well_known',
    challengeId: existing.id,
    domain: existing.domain,
    finalUrl: fetchResult.finalUrl,
    httpStatus: fetchResult.httpStatus ?? 200,
    verifiedAt: nowIso,
    tokenFingerprint: crypto.createHash('sha256').update(existing.token).digest('hex').slice(0, 16),
  };

  const updatedProfile = await recordIndependentBusinessVerification(
    repo,
    workspaceId,
    `well_known_https:${existing.domain}`,
    evidence
  );
  const verifiedChallenge = await repo.saveDomainVerificationChallenge({
    ...existing,
    status: 'verified',
    failureReason: null,
    evidence,
    verifiedAt: nowIso,
    updatedAt: nowIso,
  });

  return {
    verified: true,
    challenge: verifiedChallenge,
    businessProfile: updatedProfile,
  };
}

async function ensureBusinessProfileExistsForVerification(
  repo: DatabaseRepository,
  workspaceId: string,
  domain: string
): Promise<void> {
  const existing = await repo.getWorkspaceBusinessProfile(workspaceId);
  if (existing) {
    if (!existing.primaryDomain || existing.primaryDomain !== domain) {
      await repo.saveWorkspaceBusinessProfile({
        ...existing,
        primaryDomain: domain,
        officialWebsite: existing.officialWebsite || `https://${domain}`,
        updatedAt: new Date().toISOString(),
      });
    }
    return;
  }

  const store = await repo.getStoreByWorkspace(workspaceId);
  await repo.saveWorkspaceBusinessProfile({
    id: `bp_${workspaceId}`,
    workspaceId,
    legalBusinessName: '',
    publicBrandName: store?.name || domain,
    brandDescription: '',
    officialWebsite: `https://${domain}`,
    primaryDomain: domain,
    contactEmail: '',
    contactPhone: '',
    businessAddress: '',
    supportUrl: '',
    shippingPolicyUrl: '',
    returnPolicyUrl: '',
    refundPolicyUrl: '',
    privacyPolicyUrl: '',
    termsOfServiceUrl: '',
    logoUrl: '',
    socialProfiles: [],
    verificationStatus: 'merchant_self_declared',
    verificationSource: null,
    verificationEvidence: null,
    lastVerifiedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
}
