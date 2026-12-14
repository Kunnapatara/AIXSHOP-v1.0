import React, { useState, useEffect } from 'react';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import { apiClient } from '../api/client';
import { WorkspaceBusinessProfile } from '../domain/businessProfile/types';
import {
  AiProviderRuntimeStatus,
  DomainVerificationChallengeRecord,
  DomainVerificationMethod,
  StoreKnowledgeProfile,
} from '../domain/intelligence/types';
import {
  AiProviderStatusBadge,
  ProvenanceBadge,
  VerificationStatusBadge,
} from '../components/intelligence/ProvenanceBadge';
import {
  Save,
  AlertCircle,
  CheckCircle2,
  Globe,
  ShieldCheck,
  Sparkles,
  Copy,
  RefreshCw,
} from 'lucide-react';

export const BusinessProfilePage: React.FC = () => {
  const { addToast } = useApp();
  const { isAuthenticated, openAuthModal } = useAuth();

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfile] = useState<Partial<WorkspaceBusinessProfile>>({
    legalBusinessName: '',
    publicBrandName: '',
    brandDescription: '',
    officialWebsite: '',
    primaryDomain: '',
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
    verificationStatus: 'not_verified',
    verificationSource: null,
    lastVerifiedAt: null,
  });

  // Domain Verification state
  const [domainInput, setDomainInput] = useState('');
  const [verificationMethod, setVerificationMethod] = useState<DomainVerificationMethod>('dns_txt');
  const [verificationChallenges, setVerificationChallenges] = useState<DomainVerificationChallengeRecord[]>([]);
  const [verificationLoading, setVerificationLoading] = useState(false);
  const [challengeCreating, setChallengeCreating] = useState(false);
  const [verifyingChallengeId, setVerifyingChallengeId] = useState<string | null>(null);
  const [verificationNotice, setVerificationNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Store Knowledge Profile state
  const [storeKnowledge, setStoreKnowledge] = useState<StoreKnowledgeProfile | null>(null);
  const [aiProviderStatus, setAiProviderStatus] = useState<AiProviderRuntimeStatus>('not_configured');
  const [knowledgeLoading, setKnowledgeLoading] = useState(false);
  const [analyzingKnowledge, setAnalyzingKnowledge] = useState(false);
  const [knowledgeNote, setKnowledgeNote] = useState<string | null>(null);

  const loadDomainVerification = React.useCallback(async () => {
    if (!isAuthenticated) return;
    setVerificationLoading(true);
    try {
      const res = await apiClient.getDomainVerificationStatus();
      setVerificationChallenges(res.challenges || []);
      setProfile((prev) => ({
        ...prev,
        verificationStatus: (res.verificationStatus as any) || prev.verificationStatus,
        verificationSource: (res.verificationSource as any) ?? prev.verificationSource,
        lastVerifiedAt: res.lastVerifiedAt ?? prev.lastVerifiedAt,
      }));
      if (res.primaryDomain) {
        setDomainInput((prev) => prev || res.primaryDomain || '');
      }
    } catch {
      // keep existing state if endpoint fails silently
    } finally {
      setVerificationLoading(false);
    }
  }, [isAuthenticated]);

  const loadStoreKnowledge = React.useCallback(async () => {
    if (!isAuthenticated) return;
    setKnowledgeLoading(true);
    try {
      const res = await apiClient.getStoreKnowledge();
      setStoreKnowledge(res.storeKnowledge);
      setAiProviderStatus(res.aiProviderStatus || 'not_configured');
    } catch {
      // ignore if empty
    } finally {
      setKnowledgeLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) return;
    let active = true;
    setLoading(true);
    apiClient
      .getBusinessProfile()
      .then((res) => {
        if (active && res.profile) {
          setProfile(res.profile);
          if (res.profile.primaryDomain) {
            setDomainInput((prev) => prev || res.profile.primaryDomain);
          }
        }
      })
      .catch((err) => {
        if (active) setError(err.message || 'Failed to load business profile');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    loadDomainVerification();
    loadStoreKnowledge();
    return () => {
      active = false;
    };
  }, [isAuthenticated, loadDomainVerification, loadStoreKnowledge]);

  const handleCreateChallenge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated) {
      openAuthModal('login');
      return;
    }
    const targetDomain = (domainInput || profile.primaryDomain || '').trim();
    if (!targetDomain) {
      addToast('Domain Required', 'Enter a canonical domain (e.g. example.com) first.', 'warning');
      return;
    }
    setChallengeCreating(true);
    setVerificationNotice(null);
    try {
      const res = await apiClient.createDomainVerificationChallenge({
        domain: targetDomain,
        method: verificationMethod,
      });
      setVerificationChallenges((prev) => [res.challenge, ...prev.filter((c) => c.id !== res.challenge.id)]);
      addToast('Challenge Generated', `Created ${verificationMethod === 'dns_txt' ? 'DNS TXT' : 'HTTPS .well-known'} token for ${res.challenge.domain}.`, 'success');
    } catch (err: any) {
      setVerificationNotice({ type: 'error', text: err.message || 'Failed to create verification challenge' });
      addToast('Challenge Failed', err.message || 'Could not generate verification token.', 'error');
    } finally {
      setChallengeCreating(false);
    }
  };

  const handleVerifyChallenge = async (challengeId: string) => {
    if (!isAuthenticated) {
      openAuthModal('login');
      return;
    }
    setVerifyingChallengeId(challengeId);
    setVerificationNotice(null);
    try {
      const res = await apiClient.verifyDomainChallenge(challengeId);
      setVerificationChallenges((prev) => prev.map((c) => (c.id === res.challenge.id ? res.challenge : c)));
      if (res.businessProfile) {
        setProfile(res.businessProfile);
      }
      if (res.verified) {
        setVerificationNotice({ type: 'success', text: `Domain ${res.challenge.domain} independently verified via ${res.challenge.method}.` });
        addToast('Domain Verified', `${res.challenge.domain} is now independently verified.`, 'success');
        loadStoreKnowledge();
      } else {
        setVerificationNotice({ type: 'error', text: res.error || 'Verification check did not find the expected token yet.' });
        addToast('Verification Failed', res.error || 'Token not matched yet.', 'warning');
      }
    } catch (err: any) {
      setVerificationNotice({ type: 'error', text: err.message || 'Verification request failed' });
      addToast('Verification Error', err.message || 'Could not verify domain.', 'error');
    } finally {
      setVerifyingChallengeId(null);
    }
  };

  const handleAnalyzeStoreKnowledge = async (fetchStorefront: boolean) => {
    if (!isAuthenticated) {
      openAuthModal('login');
      return;
    }
    setAnalyzingKnowledge(true);
    setKnowledgeNote(null);
    try {
      const res = await apiClient.analyzeStoreKnowledge({ fetchStorefront, useAi: true });
      setStoreKnowledge(res.storeKnowledge);
      setAiProviderStatus(res.aiProviderStatus || 'not_configured');
      setKnowledgeNote(res.storefrontFetchNote || (res.storefrontFetchApplied ? 'Storefront HTML & JSON-LD parsed and merged with provenance tracking.' : 'Catalog & profile signals analyzed deterministically.'));
      addToast('Store Knowledge Updated', 'Store understanding profile refreshed with strict source provenance.', 'success');
    } catch (err: any) {
      addToast('Analysis Failed', err.message || 'Could not analyze store context.', 'error');
    } finally {
      setAnalyzingKnowledge(false);
    }
  };

  const copyText = (text: string, label: string) => {
    navigator.clipboard?.writeText(text);
    addToast('Copied', `${label} copied to clipboard.`, 'info');
  };

  const handleChange = (field: keyof WorkspaceBusinessProfile, value: string) => {
    setProfile((prev) => ({ ...prev, [field]: value }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated) {
      openAuthModal('login');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const {
        verificationStatus: _vs,
        verificationSource: _vsrc,
        verificationEvidence: _vev,
        lastVerifiedAt: _lva,
        ...editableFields
      } = profile;
      const res = await apiClient.updateBusinessProfile(editableFields);
      setProfile(res.profile);
      addToast('Business Profile Saved', 'Merchant brand and policy metadata persisted as merchant self-declared.', 'success');
    } catch (err: any) {
      setError(err.message || 'Failed to save business profile');
      addToast('Save Failed', err.message || 'Could not update business profile.', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-stone-200">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-stone-950">
            Brand & Business Profile
          </h1>
          <p className="text-xs text-stone-500 mt-1">
            Authoritative merchant identity, customer service contacts, and public policy URLs required for AI Commerce Business Hubs.
          </p>
        </div>
      </div>

      {!isAuthenticated && (
        <div className="p-5 bg-amber-50 border border-amber-200 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-amber-950">Workspace Sign-In Required</h2>
            <p className="text-xs text-amber-800">
              Sign in to persist your legal business entity details and verification URLs to PostgreSQL.
            </p>
          </div>
          <button
            onClick={() => openAuthModal('login')}
            className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
          >
            Sign In to Edit
          </button>
        </div>
      )}

      {error && (
        <div className="p-4 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="h-96 bg-white border border-stone-200 rounded-xl animate-pulse" />
      ) : (
        <form onSubmit={handleSubmit} className="bg-white border border-stone-200 rounded-xl p-6 space-y-8">
          {/* Identity */}
          <section className="space-y-4">
            <h2 className="text-sm font-bold text-stone-900 pb-2 border-b border-stone-100">
              01. Legal & Public Brand Identity
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Legal Business Entity Name</label>
                <input
                  type="text"
                  value={profile.legalBusinessName || ''}
                  onChange={(e) => handleChange('legalBusinessName', e.target.value)}
                  placeholder="e.g. Solstice Mercantile LLC"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Public Brand Name</label>
                <input
                  type="text"
                  value={profile.publicBrandName || ''}
                  onChange={(e) => handleChange('publicBrandName', e.target.value)}
                  placeholder="e.g. Solstice Mercantile"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Official Website (HTTPS)</label>
                <input
                  type="url"
                  value={profile.officialWebsite || ''}
                  onChange={(e) => handleChange('officialWebsite', e.target.value)}
                  placeholder="https://example.com"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Primary Canonical Domain</label>
                <input
                  type="text"
                  value={profile.primaryDomain || ''}
                  onChange={(e) => handleChange('primaryDomain', e.target.value)}
                  placeholder="example.com"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-stone-800 mb-1">Brand Description</label>
              <textarea
                rows={3}
                value={profile.brandDescription || ''}
                onChange={(e) => handleChange('brandDescription', e.target.value)}
                placeholder="Factual overview of catalog focus, manufacturing standards, and merchant location..."
                className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs text-stone-900"
              />
            </div>
          </section>

          {/* Contact */}
          <section className="space-y-4">
            <h2 className="text-sm font-bold text-stone-900 pb-2 border-b border-stone-100">
              02. Merchant Support & Contact Channels
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Business Contact Email</label>
                <input
                  type="email"
                  value={profile.contactEmail || ''}
                  onChange={(e) => handleChange('contactEmail', e.target.value)}
                  placeholder="support@example.com"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Support Telephone</label>
                <input
                  type="text"
                  value={profile.contactPhone || ''}
                  onChange={(e) => handleChange('contactPhone', e.target.value)}
                  placeholder="+1 (555) 010-2000"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Registered Business Address</label>
                <input
                  type="text"
                  value={profile.businessAddress || ''}
                  onChange={(e) => handleChange('businessAddress', e.target.value)}
                  placeholder="Street, City, Postal Code, Country"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Customer Support Help Center URL</label>
                <input
                  type="url"
                  value={profile.supportUrl || ''}
                  onChange={(e) => handleChange('supportUrl', e.target.value)}
                  placeholder="https://example.com/support"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
            </div>
          </section>

          {/* Policy URLs */}
          <section className="space-y-4">
            <h2 className="text-sm font-bold text-stone-900 pb-2 border-b border-stone-100">
              03. Public Commerce Policy URLs
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Privacy Policy URL</label>
                <input
                  type="url"
                  value={profile.privacyPolicyUrl || ''}
                  onChange={(e) => handleChange('privacyPolicyUrl', e.target.value)}
                  placeholder="https://example.com/policies/privacy-policy"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Terms of Service URL</label>
                <input
                  type="url"
                  value={profile.termsOfServiceUrl || ''}
                  onChange={(e) => handleChange('termsOfServiceUrl', e.target.value)}
                  placeholder="https://example.com/policies/terms-of-service"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Shipping Policy URL</label>
                <input
                  type="url"
                  value={profile.shippingPolicyUrl || ''}
                  onChange={(e) => handleChange('shippingPolicyUrl', e.target.value)}
                  placeholder="https://example.com/policies/shipping-policy"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-stone-800 mb-1">Return & Refund Policy URL</label>
                <input
                  type="url"
                  value={profile.returnPolicyUrl || ''}
                  onChange={(e) => handleChange('returnPolicyUrl', e.target.value)}
                  placeholder="https://example.com/policies/refund-policy"
                  className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
                />
              </div>
            </div>
          </section>

          <div className="pt-4 border-t border-stone-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-xs font-semibold text-stone-700">Server Verification Status:</span>
              <span className={`px-2.5 py-1 rounded-md text-xs font-mono font-semibold border ${
                profile.verificationStatus === 'independently_verified'
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : profile.verificationStatus === 'merchant_self_declared'
                  ? 'bg-amber-50 text-amber-800 border-amber-200'
                  : profile.verificationStatus === 'verification_failed'
                  ? 'bg-red-50 text-red-800 border-red-200'
                  : 'bg-stone-100 text-stone-700 border-stone-200'
              }`}>
                {profile.verificationStatus || 'not_verified'}
              </span>
              {profile.verificationStatus === 'independently_verified' && profile.lastVerifiedAt ? (
                <span className="text-[11px] font-mono text-stone-500">
                  Source: {profile.verificationSource || 'verified'} · {new Date(profile.lastVerifiedAt).toLocaleDateString()}
                </span>
              ) : (
                <span className="text-[11px] text-stone-500">
                  Self-declared merchant metadata (requires external DNS/platform proof for independent verification)
                </span>
              )}
            </div>

            <button
              type="submit"
              disabled={saving || !isAuthenticated}
              className="px-5 py-2.5 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg transition-colors flex items-center gap-2 disabled:opacity-50 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : 'Save Business Profile'}</span>
            </button>
          </div>
        </form>
      )}

      {/* Domain Ownership Verification Section */}
      {isAuthenticated && (
        <section className="bg-white border border-stone-200 rounded-xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-stone-100">
            <div>
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-orange-600" />
                <h2 className="text-sm font-bold text-stone-900">04. Domain Ownership Verification (DNS TXT / HTTPS Well-Known)</h2>
              </div>
              <p className="text-xs text-stone-500 mt-0.5">
                Prove control of your canonical storefront domain independently. Self-declared domains remain marked as merchant_self_declared until checked.
              </p>
            </div>
            <VerificationStatusBadge status={profile.verificationStatus || 'not_verified'} />
          </div>

          <form onSubmit={handleCreateChallenge} className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-5">
              <label className="block text-xs font-semibold text-stone-800 mb-1">Domain to Verify</label>
              <input
                type="text"
                value={domainInput}
                onChange={(e) => setDomainInput(e.target.value)}
                placeholder={profile.primaryDomain || 'example.com'}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs font-mono text-stone-900"
              />
            </div>
            <div className="md:col-span-4">
              <label className="block text-xs font-semibold text-stone-800 mb-1">Verification Method</label>
              <select
                value={verificationMethod}
                onChange={(e) => setVerificationMethod(e.target.value as DomainVerificationMethod)}
                className="w-full px-3 py-2 bg-stone-50 border border-stone-300 rounded-lg text-xs text-stone-900"
              >
                <option value="dns_txt">DNS TXT Record (_aixshop-verification)</option>
                <option value="https_well_known">HTTPS Well-Known File (/.well-known/aixshop-verification.txt)</option>
              </select>
            </div>
            <div className="md:col-span-3">
              <button
                type="submit"
                disabled={challengeCreating}
                className="w-full px-4 py-2 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg transition-colors disabled:opacity-50 cursor-pointer"
              >
                {challengeCreating ? 'Generating...' : 'Generate Verification Token'}
              </button>
            </div>
          </form>

          {verificationNotice && (
            <div className={`p-3 rounded-lg border text-xs flex items-center gap-2 ${
              verificationNotice.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-900'
            }`}>
              {verificationNotice.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
              )}
              <span>{verificationNotice.text}</span>
            </div>
          )}

          {verificationLoading ? (
            <div className="h-20 bg-stone-50 rounded-lg animate-pulse" />
          ) : verificationChallenges.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-stone-500">Verification Challenges</h3>
              {verificationChallenges.slice(0, 4).map((ch) => (
                <div key={ch.id} className="p-4 bg-stone-50 border border-stone-200 rounded-xl space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-stone-900">{ch.domain}</span>
                      <span className="font-mono text-[11px] bg-white border border-stone-200 px-2 py-0.5 rounded">
                        {ch.method === 'dns_txt' ? 'DNS TXT' : 'HTTPS .well-known'}
                      </span>
                      <span className={`font-mono text-[11px] px-2 py-0.5 rounded border font-semibold ${
                        ch.status === 'verified'
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                          : ch.status === 'failed' || ch.status === 'expired'
                          ? 'bg-red-50 text-red-800 border-red-200'
                          : 'bg-amber-50 text-amber-800 border-amber-200'
                      }`}>
                        {ch.status}
                      </span>
                    </div>
                    {ch.status !== 'verified' && (
                      <button
                        type="button"
                        onClick={() => handleVerifyChallenge(ch.id)}
                        disabled={verifyingChallengeId === ch.id}
                        className="px-3 py-1.5 bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold rounded-lg disabled:opacity-50 cursor-pointer flex items-center gap-1.5"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        <span>{verifyingChallengeId === ch.id ? 'Checking...' : 'Verify Domain Now'}</span>
                      </button>
                    )}
                  </div>

                  {ch.method === 'dns_txt' ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 bg-white p-3 rounded-lg border border-stone-200/80">
                      <div>
                        <span className="text-[10px] font-semibold uppercase text-stone-500 block">TXT Host</span>
                        <div className="flex items-center justify-between gap-2 mt-0.5">
                          <code className="font-mono text-[11px] text-stone-900 break-all">{ch.txtRecordHost}</code>
                          <button type="button" onClick={() => copyText(ch.txtRecordHost, 'TXT Host')} className="text-stone-500 hover:text-stone-900 cursor-pointer">
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                      <div>
                        <span className="text-[10px] font-semibold uppercase text-stone-500 block">Expected TXT Value</span>
                        <div className="flex items-center justify-between gap-2 mt-0.5">
                          <code className="font-mono text-[11px] text-stone-900 break-all">{ch.txtRecordValue}</code>
                          <button type="button" onClick={() => copyText(ch.txtRecordValue, 'TXT Value')} className="text-stone-500 hover:text-stone-900 cursor-pointer">
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="bg-white p-3 rounded-lg border border-stone-200/80 space-y-1">
                      <span className="text-[10px] font-semibold uppercase text-stone-500 block">Well-Known URL &amp; Expected File Contents</span>
                      <div className="font-mono text-[11px] text-stone-800 break-all">{ch.wellKnownUrl}</div>
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <code className="font-mono text-[11px] text-stone-900 break-all">{ch.txtRecordValue}</code>
                        <button type="button" onClick={() => copyText(ch.txtRecordValue, 'Verification Token')} className="text-stone-500 hover:text-stone-900 cursor-pointer">
                          <Copy className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}

                  {ch.failureReason && ch.status !== 'verified' && (
                    <p className="text-[11px] text-red-700 font-mono">{ch.failureReason}</p>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Store Knowledge Profile (Phase 1 Understanding) */}
      {isAuthenticated && (
        <section className="bg-white border border-stone-200 rounded-xl p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-stone-100">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <Sparkles className="w-4 h-4 text-orange-600" />
                <h2 className="text-sm font-bold text-stone-900">05. Store Knowledge Profile (Multi-Source Understanding)</h2>
                <AiProviderStatusBadge status={aiProviderStatus} />
              </div>
              <p className="text-xs text-stone-500 mt-0.5">
                Unified merchant identity, product groups, channels, and market positioning with explicit source provenance separation.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleAnalyzeStoreKnowledge(false)}
                disabled={analyzingKnowledge}
                className="px-3 py-1.5 border border-stone-200 hover:bg-stone-50 text-stone-800 text-xs font-semibold rounded-lg flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${analyzingKnowledge ? 'animate-spin' : ''}`} />
                <span>Analyze Catalog Signals</span>
              </button>
              <button
                type="button"
                onClick={() => handleAnalyzeStoreKnowledge(true)}
                disabled={analyzingKnowledge}
                className="px-3 py-1.5 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                <Globe className="w-3.5 h-3.5" />
                <span>Analyze + Fetch Public Storefront</span>
              </button>
            </div>
          </div>

          {knowledgeNote && (
            <div className="p-3 bg-stone-50 border border-stone-200 rounded-lg text-xs text-stone-700">
              {knowledgeNote}
            </div>
          )}

          {knowledgeLoading && !storeKnowledge ? (
            <div className="h-32 bg-stone-50 rounded-lg animate-pulse" />
          ) : storeKnowledge ? (
            <div className="space-y-4">
              <div className="p-4 bg-stone-50 border border-stone-200 rounded-xl text-xs text-stone-700 space-y-1.5">
                <div className="font-semibold text-stone-900">Store Context Summary</div>
                <p>{storeKnowledge.storeContext.summary}</p>
                <div className="flex flex-wrap gap-3 font-mono text-[11px] text-stone-500 pt-1">
                  <span>Products: {storeKnowledge.storeContext.totalProducts}</span>
                  <span>Variants: {storeKnowledge.storeContext.totalVariants}</span>
                  <span>Shopify OAuth: {storeKnowledge.storeContext.hasShopifySync ? 'connected' : 'not connected'}</span>
                  <span>Org JSON-LD: {storeKnowledge.storeContext.jsonLdOrganizationFound ? 'detected' : 'not detected'}</span>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-stone-700">Business Type</span>
                    <ProvenanceBadge source={storeKnowledge.businessType.provenance.source} isSimulated={storeKnowledge.businessType.provenance.isSimulated} />
                  </div>
                  <div className="font-bold text-stone-900">{storeKnowledge.businessType.value}</div>
                </div>

                <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-stone-700">Primary Product Groups</span>
                    <ProvenanceBadge source={storeKnowledge.primaryProductGroups.provenance.source} isSimulated={storeKnowledge.primaryProductGroups.provenance.isSimulated} />
                  </div>
                  <div className="text-stone-900">
                    {storeKnowledge.primaryProductGroups.value.length > 0 ? storeKnowledge.primaryProductGroups.value.join(', ') : 'None detected yet'}
                  </div>
                </div>

                <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-stone-700">Target Customers</span>
                    <ProvenanceBadge source={storeKnowledge.targetCustomers.provenance.source} isSimulated={storeKnowledge.targetCustomers.provenance.isSimulated} />
                  </div>
                  <div className="text-stone-900">
                    {storeKnowledge.targetCustomers.value.length > 0 ? storeKnowledge.targetCustomers.value.join(', ') : 'General consumers'}
                  </div>
                </div>

                <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-stone-700">Markets, Countries &amp; Languages</span>
                    <ProvenanceBadge source={storeKnowledge.marketsAndCountries.provenance.source} isSimulated={storeKnowledge.marketsAndCountries.provenance.isSimulated} />
                  </div>
                  <div className="text-stone-900">
                    {(storeKnowledge.marketsAndCountries.value || []).join(', ') || 'Unspecified'} · Languages: {(storeKnowledge.languages.value || []).join(', ') || 'en'}
                  </div>
                </div>

                <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-stone-700">Sales Channels</span>
                    <ProvenanceBadge source={storeKnowledge.salesChannels.provenance.source} isSimulated={storeKnowledge.salesChannels.provenance.isSimulated} />
                  </div>
                  <div className="text-stone-900">
                    {storeKnowledge.salesChannels.value.length > 0 ? storeKnowledge.salesChannels.value.join(', ') : 'Direct Storefront'}
                  </div>
                </div>

                <div className="p-3.5 bg-stone-50 rounded-xl border border-stone-200/80 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-stone-700">Differentiators &amp; Brand Keywords</span>
                    <ProvenanceBadge source={storeKnowledge.differentiators.provenance.source} isSimulated={storeKnowledge.differentiators.provenance.isSimulated} />
                  </div>
                  <div className="text-stone-900">
                    {storeKnowledge.differentiators.value.length > 0
                      ? storeKnowledge.differentiators.value.join(' · ')
                      : storeKnowledge.brandKeywords.value.join(', ') || 'None extracted'}
                  </div>
                </div>
              </div>

              {storeKnowledge.sourceEvidence.length > 0 && (
                <div className="space-y-1.5 pt-2 border-t border-stone-100">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-stone-500">Observed Source Evidence</h3>
                  <div className="space-y-1">
                    {storeKnowledge.sourceEvidence.map((ev, idx) => (
                      <div key={idx} className="text-[11px] text-stone-600 flex flex-wrap items-center gap-2 font-mono">
                        <span className="px-1.5 py-0.5 rounded bg-stone-100 text-stone-700">{ev.sourceType}</span>
                        <span>{ev.summary}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <p className="text-[11px] text-stone-500 italic">{storeKnowledge.limitationsNotice}</p>
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
};
