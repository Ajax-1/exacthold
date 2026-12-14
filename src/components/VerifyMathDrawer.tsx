'use client';

import React from 'react';
import {
  ArrowSquareOut,
  CaretDown,
  CaretUp,
  ChartLineUp,
  Scales,
  ShieldCheck,
} from '@phosphor-icons/react';
import type { CorridorLiveQuotePayload } from '@/lib/server/coingecko';
import { formatFiatRate } from '@/lib/math/escrowMath';
import { CoinGeckoBadge } from './CoinGeckoAttribution';

function formatFiat(val: number, symbol: string, decimals: number): string {
  return `${symbol} ${val.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function VerifyMathDrawer({
  quote,
  open,
  onToggle,
}: {
  quote: CorridorLiveQuotePayload;
  open: boolean;
  onToggle: () => void;
}) {
  const { corridor, exchangeQuote, volatility, breakdown, liquidityGuard, referencePrices } =
    quote;
  const windowLabel =
    quote.horizonHours === 24 ? '24-hour' : quote.horizonHours === 72 ? '3-day' : '7-day';
  const usdcUsdtParity =
    referencePrices.usdcUsd > 0 && referencePrices.usdtUsd > 0
      ? referencePrices.usdcUsd / referencePrices.usdtUsd
      : 1;

  const pts = volatility.sparkline;
  const chartMin = Math.min(
    volatility.minRate30d,
    breakdown.protectedFloorRate * 0.995
  );
  const chartMax = Math.max(volatility.maxRate30d, breakdown.lockBidRate * 1.005);
  const span = Math.max(0.0001, chartMax - chartMin);

  const width = 560;
  const height = 132;
  const padY = 14;

  const toY = (rate: number) =>
    padY + ((chartMax - rate) / span) * (height - padY * 2);

  const polylinePoints =
    pts.length > 1
      ? pts
          .map((p, idx) => {
            const x = (idx / (pts.length - 1)) * width;
            const y = toY(p.rate);
            return `${x.toFixed(1)},${y.toFixed(1)}`;
          })
          .join(' ')
      : '';

  const floorY = Math.min(height - 6, Math.max(6, toY(breakdown.protectedFloorRate)));

  return (
    <div className="rounded-2xl border border-slate-200 bg-slate-50/80">
      <button
        type="button"
        onClick={onToggle}
        className="tactile-btn flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left"
      >
        <div className="flex items-center gap-2.5">
          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-100 text-brand-700">
            <Scales size={16} weight="bold" className="shrink-0" />
          </span>
          <div>
            <div className="text-sm font-semibold text-slate-900">
              How this rate &amp; cushion are calculated (30-day proof)
            </div>
            <div className="text-xs text-slate-500">
              {volatility.totalPoints} hourly CoinGecko points ·{' '}
              {exchangeQuote.usedReferenceFallback
                ? `CoinGecko ${corridor.fiatCode} reference mid-rate (${exchangeQuote.spreadPct.toFixed(
                    2
                  )}% buffer)`
                : `${exchangeQuote.pairLabel} spread ${exchangeQuote.spreadPct.toFixed(3)}%`}{' '}
              · Covers 19 of 20 historical swings
            </div>
          </div>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700">
          {open ? 'Hide details' : 'Inspect math'}
          {open ? (
            <CaretUp size={13} weight="bold" className="shrink-0" />
          ) : (
            <CaretDown size={13} weight="bold" className="shrink-0" />
          )}
        </span>
      </button>

      {open && (
        <div className="space-y-4 border-t border-slate-200 px-4 py-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="text-xs font-medium text-slate-500">
                {exchangeQuote.usedReferenceFallback
                  ? `CoinGecko ${corridor.fiatCode} Reference Mid-Rate (Venue Feed Stale)`
                  : `Real Cash-Out Bid (${exchangeQuote.exchangeName})`}
              </div>
              <div className="mt-1 font-mono text-base font-bold text-slate-900 tabular-nums">
                1 USDC = {corridor.fiatSymbol}{' '}
                {formatFiatRate(exchangeQuote.effectiveBidFiatPerUsdc, corridor.fiatDecimals)}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                Official mid-rate:{' '}
                <span className="font-mono text-slate-700">
                  {formatFiatRate(referencePrices.officialMidFiatPerUsdc, corridor.fiatDecimals)}
                </span>{' '}
                ({breakdown.localPremiumVsMidPct >= 0 ? '+' : ''}
                {breakdown.localPremiumVsMidPct.toFixed(2)}%{' '}
                {exchangeQuote.usedReferenceFallback ? 'conversion buffer' : 'local basis'})
              </div>
              {exchangeQuote.usedReferenceFallback ? (
                <div className="mt-1 text-[11px] text-amber-800">
                  {exchangeQuote.exchangeName} spot tickers are stale on CoinGecko; priced from live
                  CoinGecko USDC/{corridor.fiatCode} reference rate.
                </div>
              ) : (
                exchangeQuote.baseSymbol === 'USDT' && (
                  <div className="mt-1 text-[11px] text-brand-800">
                    Converted from {exchangeQuote.pairLabel} via live USDC/USDT parity (
                    <span className="font-mono">{usdcUsdtParity.toFixed(4)}</span>), settled in
                    Solana USDC.
                  </div>
                )
              )}
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="text-xs font-medium text-slate-500">
                {exchangeQuote.usedReferenceFallback
                  ? 'Reference Conversion Buffer & Cap'
                  : 'Orderbook Spread & Cash-Out Cap'}
              </div>
              <div className="mt-1 font-mono text-base font-bold text-slate-900 tabular-nums">
                {exchangeQuote.usedReferenceFallback
                  ? `${exchangeQuote.spreadPct.toFixed(2)}% reference buffer`
                  : `${exchangeQuote.spreadPct.toFixed(3)}% spread`}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {exchangeQuote.usedReferenceFallback
                  ? 'Venue book stale (depth unavailable)'
                  : exchangeQuote.depthDown2PctUsd !== null
                  ? `-2% bid depth: $${Math.round(exchangeQuote.depthDown2PctUsd).toLocaleString(
                      'en-US'
                    )}`
                  : `24h vol: $${Math.round(exchangeQuote.volume24hUsd).toLocaleString('en-US')}`}
                {' · '}Max lock: {liquidityGuard.maxAllowedUsdc.toLocaleString('en-US')} USDC
                {!exchangeQuote.usedReferenceFallback && exchangeQuote.tradeUrl && (
                  <>
                    {' · '}
                    <a
                      href={exchangeQuote.tradeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-0.5 font-medium text-brand-700 hover:underline"
                    >
                      Book <ArrowSquareOut size={11} className="shrink-0" />
                    </a>
                  </>
                )}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-3.5">
              <div className="text-xs font-medium text-slate-500">
                Without ExactHold Cushion (Typical Worst Swing)
              </div>
              <div className="mt-1 font-mono text-base font-bold text-rose-700 tabular-nums">
                −{formatFiat(breakdown.naiveShortfallFiatAtP95, corridor.fiatSymbol, corridor.fiatDecimals)}
              </div>
              <div className="mt-1 text-xs text-slate-500">
                Potential seller shortfall if paid without a cushion during a sharp {windowLabel}{' '}
                currency swing (covers 19 out of 20 historical windows)
              </div>
            </div>
          </div>

          {/* 30-day empirical hourly chart + protected floor */}
          <div className="rounded-xl border border-slate-200 bg-white p-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <ChartLineUp size={15} weight="bold" className="shrink-0 text-brand-600" />
                <span>
                  30-Day Hourly USDC/{corridor.fiatCode} Series ({volatility.totalPoints} pts) &amp;
                  Guaranteed Protection Floor
                </span>
              </div>
              <span className="rounded-full bg-brand-50 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-brand-800">
                Protected down to 1 USDC = {corridor.fiatSymbol}{' '}
                {formatFiatRate(breakdown.protectedFloorRate, corridor.fiatDecimals)}
              </span>
            </div>

            {polylinePoints ? (
              <svg
                viewBox={`0 0 ${width} ${height}`}
                className="h-32 w-full overflow-visible"
                role="img"
                aria-label={`30-day USDC to ${corridor.fiatCode} exchange rate and ExactHold protection floor`}
              >
                <line
                  x1={0}
                  y1={floorY}
                  x2={width}
                  y2={floorY}
                  stroke="#059669"
                  strokeWidth="1.5"
                  strokeDasharray="5 4"
                />
                <polyline
                  fill="none"
                  stroke="#0F172A"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={polylinePoints}
                />
              </svg>
            ) : (
              <div className="py-6 text-center text-xs text-slate-400">
                Historical series unavailable
              </div>
            )}

            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2.5 text-xs text-slate-500">
              <span>
                30d range:{' '}
                <strong className="font-mono text-slate-700">
                  {formatFiatRate(volatility.minRate30d, corridor.fiatDecimals)}
                </strong>{' '}
                –{' '}
                <strong className="font-mono text-slate-700">
                  {formatFiatRate(volatility.maxRate30d, corridor.fiatDecimals)}
                </strong>
              </span>
              <span>
                19-in-20 historical swing ({volatility.sampleCount} windows tested):{' '}
                <strong className="font-mono text-slate-800">±{volatility.p95MovePct.toFixed(2)}%</strong>{' '}
                → Cushion locked: <strong className="font-mono text-brand-700">+{breakdown.cushionPct.toFixed(2)}%</strong>
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-brand-200 bg-brand-50/60 px-3.5 py-2.5 text-xs text-slate-700">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <ShieldCheck size={16} weight="fill" className="shrink-0 text-brand-600" />
                <span>
                  Sized from both upward and downward 30-day currency swings so a one-way trend
                  never under-estimates rebound risk. Any unused cushion returns to the buyer at
                  release.
                </span>
              </div>
              <CoinGeckoBadge compact />
            </div>
            <details className="mt-2 border-t border-brand-200/60 pt-2">
              <summary className="cursor-pointer font-semibold text-brand-800">
                Technical proof: quantitative volatility formula
              </summary>
              <p className="mt-1.5 text-[11px] leading-relaxed text-slate-600">
                ExactHold computes the 95th-percentile two-sided absolute log-return{' '}
                <code className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px]">
                  |ln(P_t+H / P_t)|_95%
                </code>{' '}
                over {volatility.sampleCount} rolling {windowLabel} windows from CoinGecko&apos;s
                30-day hourly series, then maps{' '}
                <code className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px]">
                  exp(+p95) - 1 + spreadMargin
                </code>{' '}
                bounded within [0.75%, 20.00%].
              </p>
            </details>
          </div>
        </div>
      )}
    </div>
  );
}
