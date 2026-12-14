import { Router, Response } from 'express';
import { DatabaseRepository } from '../db/repository';
import { createAuthMiddleware, requireRole } from '../middleware/auth';
import { AuthRequest } from '../types';
import { WorkspaceBusinessProfile } from '../../domain/businessProfile/types';
import {
  createDomainVerificationChallenge,
  verifyDomainChallenge,
  VerifyDomainChallengeOptions,
} from '../services/domainVerificationService';
import { DomainVerificationMethod } from '../../domain/intelligence/types';

/**
 * Trusted server-side helper for recording independent external verification
 * (e.g. DNS TXT record proof, Shopify shop domain verification, or signed API attestation).
 * Must never be exposed directly to arbitrary merchant PUT payloads.
 */
export async function recordIndependentBusinessVerification(
  repo: DatabaseRepository,
  workspaceId: string,
  source: string,
  evidence: Record<string, any>
): Promise<WorkspaceBusinessProfile> {
  if (!source || !source.trim()) {
    throw new Error('Verification source is required for independent verification.');
  }
  const existing = await repo.getWorkspaceBusinessProfile(workspaceId);
  if (!existing) {
    throw new Error(`Business profile not found for workspace ${workspaceId}.`);
  }

  const nowIso = new Date().toISOString();
  return repo.saveWorkspaceBusinessProfile({
    ...existing,
    verificationStatus: 'independently_verified',
    verificationSource: source.trim(),
    verificationEvidence: evidence,
    lastVerifiedAt: nowIso,
    updatedAt: nowIso,
  });
}

export function createBusinessProfileRoutes(
  repo: DatabaseRepository,
  verificationOptions: VerifyDomainChallengeOptions = {}
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(repo);

  // GET /api/business-profile — Get workspace business & brand profile
  router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const workspaceId = req.workspace!.id;
      const profile = await repo.getWorkspaceBusinessProfile(workspaceId);
      const store = await repo.getStoreByWorkspace(workspaceId);

      const defaultProfile: WorkspaceBusinessProfile = {
        id: `bp_${workspaceId}`,
        workspaceId,
        legalBusinessName: '',
        publicBrandName: store?.name || '',
        brandDescription: '',
        officialWebsite: store?.domain ? (store.domain.startsWith('http') ? store.domain : `https://${store.domain}`) : '',
        primaryDomain: store?.domain || '',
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
        verificationStatus: 'not_verified',
        verificationSource: null,
        verificationEvidence: null,
        lastVerifiedAt: null,
        updatedAt: new Date().toISOString(),
      };

      return res.json({
        success: true,
        profile: profile || defaultProfile,
      });
    } catch (err: any) {
      console.error('[Business Profile API] Error retrieving profile:', err);
      return res.status(500).json({ error: 'Failed to retrieve business profile' });
    }
  });

  // PUT /api/business-profile — Update workspace business profile (merchants cannot self-declare independent verification)
  router.put('/', requireAuth, requireRole(['owner', 'admin']), async (req: AuthRequest, res: Response) => {
    try {
      const workspaceId = req.workspace!.id;
      const existing = await repo.getWorkspaceBusinessProfile(workspaceId);
      const body = req.body || {};

      // Reject explicit client attempts to spoof protected verification fields or timestamps
      const requestedStatus = typeof body.verificationStatus === 'string' ? body.verificationStatus.trim() : '';
      const hasProtectedStatusTampering = requestedStatus === 'independently_verified';
      const hasProtectedSourceTampering =
        body.verificationSource !== undefined &&
        body.verificationSource !== null &&
        body.verificationSource !== (existing?.verificationSource ?? null) &&
        String(body.verificationSource).trim() !== '';
      const hasProtectedEvidenceTampering =
        body.verificationEvidence !== undefined &&
        body.verificationEvidence !== null &&
        JSON.stringify(body.verificationEvidence) !== JSON.stringify(existing?.verificationEvidence ?? null);
      const hasProtectedTimestampTampering =
        body.lastVerifiedAt !== undefined &&
        body.lastVerifiedAt !== null &&
        body.lastVerifiedAt !== (existing?.lastVerifiedAt ?? null);

      if (
        hasProtectedStatusTampering ||
        hasProtectedSourceTampering ||
        hasProtectedEvidenceTampering ||
        hasProtectedTimestampTampering
      ) {
        return res.status(403).json({
          error:
            'Forbidden: verificationStatus="independently_verified", verificationSource, verificationEvidence, and lastVerifiedAt are server-controlled fields.',
          code: 'PROTECTED_VERIFICATION_FIELD',
        });
      }

      const str = (val: any, fallback = '') => (typeof val === 'string' ? val.trim() : fallback);

      const legalBusinessName = str(body.legalBusinessName, existing?.legalBusinessName || '');
      const publicBrandName = str(body.publicBrandName ?? body.brandName, existing?.publicBrandName || '');
      const brandDescription = str(body.brandDescription, existing?.brandDescription || '');
      const officialWebsite = str(body.officialWebsite ?? body.websiteUrl, existing?.officialWebsite || '');
      const primaryDomain = str(body.primaryDomain, existing?.primaryDomain || '');
      const contactEmail = str(body.contactEmail ?? body.supportEmail, existing?.contactEmail || '');
      const contactPhone = str(body.contactPhone ?? body.supportPhone, existing?.contactPhone || '');
      const businessAddress = str(body.businessAddress ?? body.registeredAddress, existing?.businessAddress || '');
      const supportUrl = str(body.supportUrl, existing?.supportUrl || '');
      const shippingPolicyUrl = str(body.shippingPolicyUrl, existing?.shippingPolicyUrl || '');
      const returnPolicyUrl = str(body.returnPolicyUrl ?? body.returnRefundPolicyUrl, existing?.returnPolicyUrl || '');
      const refundPolicyUrl = str(body.refundPolicyUrl ?? body.returnRefundPolicyUrl, existing?.refundPolicyUrl || '');
      const privacyPolicyUrl = str(body.privacyPolicyUrl, existing?.privacyPolicyUrl || '');
      const termsOfServiceUrl = str(body.termsOfServiceUrl, existing?.termsOfServiceUrl || '');
      const logoUrl = str(body.logoUrl, existing?.logoUrl || '');

      const hasAnyMerchantDeclaration = Boolean(
        legalBusinessName ||
          publicBrandName ||
          officialWebsite ||
          primaryDomain ||
          contactEmail ||
          businessAddress
      );

      // Preserve existing independently_verified status ONLY if already verified by server and domain/legal name didn't change
      const existingWasVerified = existing?.verificationStatus === 'independently_verified';
      const identityChanged =
        existingWasVerified &&
        (legalBusinessName !== (existing?.legalBusinessName || '') ||
          primaryDomain !== (existing?.primaryDomain || '') ||
          officialWebsite !== (existing?.officialWebsite || ''));

      const nextStatus: WorkspaceBusinessProfile['verificationStatus'] =
        existingWasVerified && !identityChanged
          ? 'independently_verified'
          : hasAnyMerchantDeclaration
          ? 'merchant_self_declared'
          : 'not_verified';

      const profile: WorkspaceBusinessProfile = {
        id: existing?.id || `bp_${workspaceId}`,
        workspaceId,
        legalBusinessName,
        publicBrandName,
        brandDescription,
        officialWebsite,
        primaryDomain,
        contactEmail,
        contactPhone,
        businessAddress,
        supportUrl,
        shippingPolicyUrl,
        returnPolicyUrl,
        refundPolicyUrl,
        privacyPolicyUrl,
        termsOfServiceUrl,
        logoUrl,
        socialProfiles: Array.isArray(body.socialProfiles)
          ? body.socialProfiles.filter((s: any) => s && typeof s.platform === 'string' && typeof s.url === 'string')
          : existing?.socialProfiles || [],
        verificationStatus: nextStatus,
        verificationSource: nextStatus === 'independently_verified' ? (existing?.verificationSource ?? null) : null,
        verificationEvidence: nextStatus === 'independently_verified' ? (existing?.verificationEvidence ?? null) : null,
        lastVerifiedAt: nextStatus === 'independently_verified' ? (existing?.lastVerifiedAt ?? null) : null,
        createdAt: existing?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const saved = await repo.saveWorkspaceBusinessProfile(profile);

      return res.json({
        success: true,
        profile: saved,
      });
    } catch (err: any) {
      console.error('[Business Profile API] Error saving profile:', err);
      return res.status(500).json({ error: 'Failed to save business profile' });
    }
  });

  // GET /api/business-profile/domain-verification — List workspace domain verification challenges & status
  router.get('/domain-verification', requireAuth, async (req: AuthRequest, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const workspaceId = req.workspace!.id;
      const [profile, challenges] = await Promise.all([
        repo.getWorkspaceBusinessProfile(workspaceId),
        repo.listDomainVerificationChallenges(workspaceId),
      ]);
      return res.json({
        success: true,
        verificationStatus: profile?.verificationStatus || 'not_verified',
        verificationSource: profile?.verificationSource || null,
        verificationEvidence: profile?.verificationEvidence || null,
        lastVerifiedAt: profile?.lastVerifiedAt || null,
        primaryDomain: profile?.primaryDomain || null,
        challenges,
      });
    } catch (err: any) {
      console.error('[Domain Verification API] Error listing challenges:', err);
      return res.status(500).json({ error: 'Failed to load domain verification status' });
    }
  });

  // POST /api/business-profile/domain-verification/challenge — Create DNS TXT or HTTPS .well-known challenge
  router.post(
    '/domain-verification/challenge',
    requireAuth,
    requireRole(['owner', 'admin']),
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const workspaceId = req.workspace!.id;
        const domain = typeof req.body?.domain === 'string' ? req.body.domain.trim() : '';
        const method = (typeof req.body?.method === 'string' ? req.body.method.trim() : 'dns_txt') as DomainVerificationMethod;

        const created = await createDomainVerificationChallenge(repo, workspaceId, domain, method);
        if (!created.challenge) {
          return res.status(400).json({
            error: created.error || 'Failed to create domain verification challenge',
            code: created.code || 'INVALID_VERIFICATION_CHALLENGE',
          });
        }

        // Move unverified profile into explicit verification_pending state without ever marking verified
        const existingProfile = await repo.getWorkspaceBusinessProfile(workspaceId);
        if (existingProfile && existingProfile.verificationStatus !== 'independently_verified') {
          await repo.saveWorkspaceBusinessProfile({
            ...existingProfile,
            primaryDomain: created.challenge.domain,
            officialWebsite: existingProfile.officialWebsite || `https://${created.challenge.domain}`,
            verificationStatus: 'verification_pending',
            updatedAt: new Date().toISOString(),
          });
        }

        return res.json({
          success: true,
          challenge: created.challenge,
        });
      } catch (err: any) {
        console.error('[Domain Verification API] Error creating challenge:', err);
        return res.status(500).json({ error: 'Failed to generate domain verification challenge' });
      }
    }
  );

  // POST /api/business-profile/domain-verification/verify — Execute real DNS TXT or HTTPS .well-known verification
  router.post(
    '/domain-verification/verify',
    requireAuth,
    requireRole(['owner', 'admin']),
    async (req: AuthRequest, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const workspaceId = req.workspace!.id;
        const challengeId = typeof req.body?.challengeId === 'string' ? req.body.challengeId.trim() : '';
        if (!challengeId) {
          return res.status(400).json({ error: 'challengeId is required', code: 'MISSING_CHALLENGE_ID' });
        }

        const result = await verifyDomainChallenge(repo, workspaceId, challengeId, verificationOptions);
        if (result.code === 'CHALLENGE_NOT_FOUND') {
          return res.status(404).json({ error: result.error, code: result.code });
        }
        if (result.code === 'FORBIDDEN_WORKSPACE') {
          return res.status(403).json({ error: result.error, code: result.code });
        }

        if (!result.verified) {
          const existingProfile = await repo.getWorkspaceBusinessProfile(workspaceId);
          if (existingProfile && existingProfile.verificationStatus !== 'independently_verified') {
            await repo.saveWorkspaceBusinessProfile({
              ...existingProfile,
              verificationStatus: 'verification_failed',
              updatedAt: new Date().toISOString(),
            });
          }
        }

        return res.json({
          success: result.verified,
          verified: result.verified,
          challenge: result.challenge,
          businessProfile: result.businessProfile || null,
          error: result.error || null,
          code: result.code || null,
        });
      } catch (err: any) {
        console.error('[Domain Verification API] Error verifying challenge:', err);
        return res.status(500).json({ error: 'Failed to execute domain verification' });
      }
    }
  );

  return router;
}
