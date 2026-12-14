'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CaretDown,
  CaretUp,
  CheckCircle,
  MagnifyingGlass,
  ShieldWarning,
  WarningCircle,
} from '@phosphor-icons/react';
import type { FundingTokenSafetyReport } from '@/lib/server/coingecko';
import { SOLANA_MAINNET_USDC_MINT } from '@/lib/corridors/registry';
import { createLatestRequestGuard } from '@/lib/math/escrowMath';
import { CoinGeckoBadge } from './CoinGeckoAttribution';

const PRESET_SOLANA_TOKENS = [
  {
    symbol: 'USDC',
    label: 'USDC (Default)',
    mint: SOLANA_MAINNET_USDC_MINT,
  },
  {
    symbol: 'USDT',
    label: 'USDT (SPL)',
    mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  },
  {
    symbol: 'SOL',
    label: 'Wrapped SOL',
    mint: 'So11111111111111111111111111111111111111112',
  },
  {
    symbol: 'BONK',
    label: 'BONK',
    mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  },
  {
    symbol: 'JUP',
    label: 'Jupiter (JUP)',
    mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  },
];

export function TokenSafetyDrawer({ requiredUsd }: { requiredUsd: number }) {
  const [open, setOpen] = useState(false);
  const [mintInput, setMintInput] = useState(PRESET_SOLANA_TOKENS[0].mint);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<FundingTokenSafetyReport | null>(null);
  const checkGuardRef = useRef(createLatestRequestGuard());
  const lastCheckedUsdRef = useRef<number>(Math.round(requiredUsd));
  const presetDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportCacheRef = useRef<
    Map<string, { report: FundingTokenSafetyReport; expiresAt: number }>
  >(new Map());

  useEffect(() => {
    return () => {
      if (presetDebounceRef.current) {
        clearTimeout(presetDebounceRef.current);
      }
      checkGuardRef.current.cancelAll();
    };
  }, []);

  const runCheck = useCallback(async (targetMint: string, targetRequiredUsd: number) => {
    const clean = targetMint.trim();
    if (!clean) return;
    const roundedUsd = Math.max(1, Math.round(targetRequiredUsd));
    const cacheKey = `${clean}:${roundedUsd}`;
    const cached = reportCacheRef.current.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      checkGuardRef.current.cancelAll();
      lastCheckedUsdRef.current = roundedUsd;
      setMintInput(clean);
      setLoading(false);
      setError(null);
      setReport(cached.report);
      return;
    }

    const slot = checkGuardRef.current.begin();
    lastCheckedUsdRef.current = roundedUsd;
    setMintInput(clean);
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/token-safety?mint=${encodeURIComponent(clean)}&requiredUsd=${roundedUsd}`,
        { signal: slot.signal }
      );
      const data = await res.json();
      if (!slot.isCurrent()) {
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || 'Could not inspect token.');
      }
      const nextReport = data as FundingTokenSafetyReport;
      reportCacheRef.current.set(cacheKey, {
        report: nextReport,
        expiresAt: Date.now() + 90_000,
      });
      setReport(nextReport);
    } catch (err) {
      if (
        !slot.isCurrent() ||
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : 'Token check failed.');
      setReport(null);
    } finally {
      if (slot.isCurrent()) {
        setLoading(false);
      }
    }
  }, []);

  const schedulePresetCheck = useCallback(
    (targetMint: string, targetRequiredUsd: number) => {
      const clean = targetMint.trim();
      const roundedUsd = Math.max(1, Math.round(targetRequiredUsd));
      const cached = reportCacheRef.current.get(`${clean}:${roundedUsd}`);
      if (presetDebounceRef.current) {
        clearTimeout(presetDebounceRef.current);
        presetDebounceRef.current = null;
      }
      if (cached && cached.expiresAt > Date.now()) {
        void runCheck(clean, roundedUsd);
        return;
      }
      checkGuardRef.current.cancelAll();
      setMintInput(clean);
      setLoading(true);
      setError(null);
      presetDebounceRef.current = setTimeout(() => {
        presetDebounceRef.current = null;
        void runCheck(clean, roundedUsd);
      }, 120);
    },
    [runCheck]
  );

  const trimmedMint = mintInput.trim();
  const matchedReport =
    !loading && report && report.mint === trimmedMint ? report : null;

  useEffect(() => {
    const roundedUsd = Math.max(1, Math.round(requiredUsd));
    if (
      !open ||
      loading ||
      !report ||
      report.mint !== trimmedMint ||
      lastCheckedUsdRef.current === roundedUsd
    ) {
      return;
    }
    const timer = setTimeout(() => {
      void runCheck(trimmedMint, roundedUsd);
    }, 250);
    return () => clearTimeout(timer);
  }, [open, loading, report, trimmedMint, requiredUsd, runCheck]);

  return (
    <div className="rounded-2xl border border-slate-200 bg-white">
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && !matchedReport && !loading) {
            void runCheck(mintInput, requiredUsd);
          }
        }}
        className="tactile-btn flex w-full items-center justify-between gap-3 px-4 py-3 text-left"
      >
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-700">
            <MagnifyingGlass size={15} weight="bold" className="shrink-0" />
          </span>
          <div>
            <div className="text-sm font-semibold text-slate-800">
              Holding another Solana token? Pre-check swap liquidity &amp; freeze risk
            </div>
            <div className="text-xs text-slate-500">
              Checks GeckoTerminal trust score, swap pool depth, and token freeze risk before you
              fund
            </div>
          </div>
        </div>
        <span className="shrink-0 text-slate-400">
          {open ? (
            <CaretUp size={16} weight="bold" className="shrink-0" />
          ) : (
            <CaretDown size={16} weight="bold" className="shrink-0" />
          )}
        </span>
      </button>

      {open && (
        <div className="space-y-3 border-t border-slate-100 px-4 py-4">
          <div className="flex flex-wrap gap-1.5">
            {PRESET_SOLANA_TOKENS.map((tok) => (
              <button
                key={tok.mint}
                type="button"
                onClick={() => schedulePresetCheck(tok.mint, requiredUsd)}
                className={`tactile-btn rounded-full border px-3 py-1 text-xs font-semibold ${
                  trimmedMint === tok.mint
                    ? 'border-brand-600 bg-brand-50 text-brand-800'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:border-slate-300'
                }`}
              >
                {tok.label}
              </button>
            ))}
          </div>

          <div className="flex gap-2">
            <label htmlFor="custom-spl-mint" className="sr-only">
              Solana SPL Token Mint Address
            </label>
            <input
              id="custom-spl-mint"
              type="text"
              value={mintInput}
              onChange={(e) => {
                checkGuardRef.current.cancelAll();
                setLoading(false);
                setError(null);
                setMintInput(e.target.value);
              }}
              placeholder="Paste any Solana SPL token mint address..."
              className="flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-100"
            />
            <button
              type="button"
              disabled={loading || !trimmedMint}
              onClick={() => void runCheck(mintInput, requiredUsd)}
              className="tactile-btn rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {loading ? 'Checking…' : 'Check Token'}
            </button>
          </div>

          {error && !loading && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800">
              {error}
            </div>
          )}

          {loading && (
            <div className="animate-pulse space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3.5">
              <div className="h-4 w-48 rounded bg-slate-200" />
              <div className="h-3 w-full rounded bg-slate-200" />
            </div>
          )}

          {matchedReport && (
            <div
              className={`rounded-xl border p-3.5 ${
                matchedReport.verdict === 'safe'
                  ? 'border-emerald-200 bg-emerald-50/70'
                  : matchedReport.verdict === 'caution'
                  ? 'border-amber-200 bg-amber-50/70'
                  : 'border-rose-200 bg-rose-50/80'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  {matchedReport.verdict === 'safe' ? (
                    <CheckCircle size={18} weight="fill" className="shrink-0 text-emerald-600" />
                  ) : matchedReport.verdict === 'caution' ? (
                    <WarningCircle size={18} weight="fill" className="shrink-0 text-amber-600" />
                  ) : (
                    <ShieldWarning size={18} weight="fill" className="shrink-0 text-rose-600" />
                  )}
                  <div>
                    <div className="text-sm font-bold text-slate-900">
                      {matchedReport.plainVerdictTitle}
                    </div>
                    <div className="text-xs text-slate-600">
                      {matchedReport.name} ({matchedReport.symbol})
                      {matchedReport.priceUsd !== null && (
                        <>
                          {' · '}
                          <span className="font-mono font-semibold text-slate-800">
                            $
                            {matchedReport.priceUsd < 0.01
                              ? matchedReport.priceUsd.toFixed(7)
                              : matchedReport.priceUsd.toFixed(4)}
                          </span>
                        </>
                      )}
                      {matchedReport.priceUsd !== null && requiredUsd > 0 && (
                        <>
                          {' · '}Needs ~{' '}
                          <span className="font-mono font-semibold text-slate-800">
                            {(requiredUsd / matchedReport.priceUsd).toLocaleString('en-US', {
                              maximumFractionDigits: matchedReport.priceUsd < 0.01 ? 0 : 2,
                            })}{' '}
                            {matchedReport.symbol}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {matchedReport.gtScore !== null && (
                  <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 font-mono text-xs font-semibold text-slate-800">
                    GT Score: {matchedReport.gtScore}/100
                  </span>
                )}
              </div>

              <p className="mt-2 text-xs leading-relaxed text-slate-700">
                {matchedReport.plainVerdictReason}
              </p>

              <div className="mt-3 grid grid-cols-2 gap-2 border-t border-black/5 pt-2.5 text-[11px] text-slate-600 sm:grid-cols-4">
                <div>
                  <span className="text-slate-400">Top Pool Depth:</span>{' '}
                  <strong className="font-mono text-slate-800">
                    {matchedReport.topPoolReserveUsd !== null
                      ? `$${Math.round(matchedReport.topPoolReserveUsd).toLocaleString('en-US')}`
                      : 'Unavailable'}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400">Mint Auth:</span>{' '}
                  <strong className="font-mono text-slate-800">{matchedReport.mintAuthority}</strong>
                </div>
                <div>
                  <span className="text-slate-400">Freeze Auth:</span>{' '}
                  <strong className="font-mono text-slate-800">{matchedReport.freezeAuthority}</strong>
                </div>
                <div>
                  <span className="text-slate-400">Holders:</span>{' '}
                  <strong className="font-mono text-slate-800">
                    {matchedReport.holdersCount !== null
                      ? matchedReport.holdersCount.toLocaleString('en-US')
                      : 'Unverified'}
                  </strong>
                </div>
              </div>
            </div>
          )}

          <div className="pt-1">
            <CoinGeckoBadge compact includeGeckoTerminal />
          </div>
        </div>
      )}
    </div>
  );
}
