import React from 'react';
import {
  AiProviderRuntimeStatus,
  FactVerificationStatus,
  ProvenanceSource,
} from '../../domain/intelligence/types';

export const ProvenanceBadge: React.FC<{
  source: ProvenanceSource;
  verificationStatus?: FactVerificationStatus;
  isSimulated?: boolean;
}> = ({ source, verificationStatus, isSimulated }) => {
  const sourceLabels: Record<ProvenanceSource, { label: string; cls: string }> = {
    external_verified: {
      label: 'Verified',
      cls: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    },
    shopify_oauth: {
      label: 'Shopify Sync',
      cls: 'bg-teal-50 text-teal-800 border-teal-200',
    },
    public_storefront: {
      label: 'Public Storefront',
      cls: 'bg-sky-50 text-sky-800 border-sky-200',
    },
    merchant_self_declared: {
      label: 'Merchant Self-Declared',
      cls: 'bg-amber-50 text-amber-800 border-amber-200',
    },
    ai_inference: {
      label: isSimulated ? 'AI Inferred (Simulated)' : 'AI Inferred',
      cls: 'bg-indigo-50 text-indigo-800 border-indigo-200',
    },
    deterministic_parser: {
      label: 'Deterministic',
      cls: 'bg-stone-100 text-stone-700 border-stone-200',
    },
  };

  const cfg = sourceLabels[source] || sourceLabels.deterministic_parser;

  return (
    <span className="inline-flex items-center gap-1">
      <span
        className={`text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border ${cfg.cls}`}
      >
        {cfg.label}
      </span>
      {verificationStatus === 'conflicting' && (
        <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded border bg-red-50 text-red-800 border-red-200">
          Conflict
        </span>
      )}
    </span>
  );
};

export const VerificationStatusBadge: React.FC<{
  status: string;
}> = ({ status }) => {
  const map: Record<string, { label: string; cls: string }> = {
    independently_verified: {
      label: 'Independently Verified',
      cls: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    },
    externally_verified: {
      label: 'Externally Verified',
      cls: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    },
    merchant_self_declared: {
      label: 'Merchant Self-Declared',
      cls: 'bg-amber-50 text-amber-800 border-amber-200',
    },
    merchant_declared_only: {
      label: 'Merchant Declared Only',
      cls: 'bg-amber-50 text-amber-800 border-amber-200',
    },
    verification_pending: {
      label: 'Verification Pending',
      cls: 'bg-sky-50 text-sky-800 border-sky-200',
    },
    verification_failed: {
      label: 'Verification Failed',
      cls: 'bg-red-50 text-red-800 border-red-200',
    },
    conflicting: {
      label: 'Conflicting Evidence',
      cls: 'bg-red-50 text-red-800 border-red-200',
    },
    not_verified: {
      label: 'Not Verified',
      cls: 'bg-stone-100 text-stone-700 border-stone-200',
    },
    unverified: {
      label: 'Unverified',
      cls: 'bg-stone-100 text-stone-700 border-stone-200',
    },
  };

  const cfg = map[status] || {
    label: status.replace(/_/g, ' '),
    cls: 'bg-stone-100 text-stone-700 border-stone-200',
  };

  return (
    <span
      className={`inline-flex items-center text-[11px] font-mono font-semibold px-2 py-0.5 rounded border ${cfg.cls}`}
    >
      {cfg.label}
    </span>
  );
};

export const AiProviderStatusBadge: React.FC<{
  status: AiProviderRuntimeStatus;
}> = ({ status }) => {
  const map: Record<AiProviderRuntimeStatus, { label: string; cls: string }> = {
    configured: {
      label: 'Gemini AI Configured',
      cls: 'bg-indigo-50 text-indigo-800 border-indigo-200',
    },
    not_configured: {
      label: 'Deterministic Only (Gemini Not Configured)',
      cls: 'bg-stone-100 text-stone-700 border-stone-200',
    },
    mock_test: {
      label: 'Simulated AI Provider (Test Mode)',
      cls: 'bg-amber-50 text-amber-800 border-amber-200',
    },
    unavailable: {
      label: 'AI Provider Unavailable (Fallback Active)',
      cls: 'bg-amber-50 text-amber-800 border-amber-200',
    },
  };

  const cfg = map[status] || map.not_configured;

  return (
    <span
      className={`inline-flex items-center text-[11px] font-mono font-semibold px-2 py-0.5 rounded border ${cfg.cls}`}
    >
      {cfg.label}
    </span>
  );
};
