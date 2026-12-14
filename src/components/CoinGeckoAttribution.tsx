'use client';

import React from 'react';
import { ArrowSquareOut } from '@phosphor-icons/react';

export function CoinGeckoBadge({
  compact = false,
  includeGeckoTerminal = false,
}: {
  compact?: boolean;
  includeGeckoTerminal?: boolean;
}) {
  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <a
        href="https://www.coingecko.com/en/api?utm_source=exacthold&utm_medium=referral"
        target="_blank"
        rel="noopener noreferrer"
        className="tactile-btn inline-flex items-center gap-2 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:border-emerald-500 hover:text-slate-900"
        title="Crypto price & exchange market data provided by CoinGecko API"
      >
        <span
          aria-hidden="true"
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#8DC63F] text-[10px] font-bold text-slate-950"
        >
          CG
        </span>
        <span>Data by CoinGecko API</span>
        <ArrowSquareOut size={13} weight="bold" className="shrink-0 text-slate-400" />
      </a>

      {includeGeckoTerminal && (
        <a
          href="https://www.geckoterminal.com?utm_source=exacthold&utm_medium=referral"
          target="_blank"
          rel="noopener noreferrer"
          className="tactile-btn inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:border-emerald-500 hover:text-slate-900"
          title="Solana on-chain pool & token security data provided by GeckoTerminal"
        >
          <span
            aria-hidden="true"
            className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-500"
          />
          <span>On-chain data provided by GeckoTerminal</span>
          <ArrowSquareOut size={13} weight="bold" className="shrink-0 text-slate-400" />
        </a>
      )}
    </div>
  );
}

export function ExactHoldMethodologyDisclaimer() {
  return (
    <p className="text-xs leading-relaxed text-slate-500">
      <strong className="font-semibold text-slate-600">Independent Computation Notice:</strong>{' '}
      Market prices, exchange orderbook spreads, and 30-day historical series are provided by{' '}
      <a
        href="https://www.coingecko.com/en/api?utm_source=exacthold&utm_medium=referral"
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-brand-700 underline decoration-brand-200 underline-offset-2 hover:text-brand-800"
      >
        CoinGecko API
      </a>
      , with Solana pool &amp; token security metrics via{' '}
      <a
        href="https://www.geckoterminal.com?utm_source=exacthold&utm_medium=referral"
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-brand-700 underline decoration-brand-200 underline-offset-2 hover:text-brand-800"
      >
        GeckoTerminal
      </a>
      . All FX cushion percentages, effective cash-out estimates, token safety verdicts, and
      exchange compliance guardrails are computed independently by ExactHold and are not CoinGecko
      fields or financial advice.
    </p>
  );
}
