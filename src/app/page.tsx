import React from 'react';
import { ExactHoldApp } from '@/components/ExactHoldApp';
import { getLiveCorridorQuote } from '@/lib/server/coingecko';
import { getCorridorById } from '@/lib/corridors/registry';
import {
  isMainnetWalletEscrowEnabled,
  prewarmMainnetBpfContext,
} from '@/lib/server/solanaEscrowServer';
import {
  parseFormattedFiatInput,
  validateLocalFiatInput,
  validateQuoteLockMinimum,
} from '@/lib/math/escrowMath';

export const dynamic = 'force-dynamic';

export default async function HomePage({
  searchParams,
}: {
  searchParams?: Record<string, string | string[] | undefined>;
}) {
  const rawCorridor =
    typeof searchParams?.corridor === 'string' ? searchParams.corridor : 'foxbit-brl';
  const corridor = getCorridorById(rawCorridor);

  const rawAmountStr =
    typeof searchParams?.amount === 'string' ? searchParams.amount : undefined;
  const parsedAmountObj = rawAmountStr ? parseFormattedFiatInput(rawAmountStr) : null;
  const parsedAmount =
    parsedAmountObj && !parsedAmountObj.isMalformed && parsedAmountObj.hasNonEmptyInput
      ? parsedAmountObj.numericValue
      : undefined;
  const validAmount =
    parsedAmount !== undefined && validateLocalFiatInput(parsedAmount, corridor) === null
      ? parsedAmount
      : corridor.defaultFiatAmount;

  const rawHorizonStr =
    typeof searchParams?.horizon === 'string'
      ? searchParams.horizon
      : typeof searchParams?.horizonHours === 'string'
      ? searchParams.horizonHours
      : undefined;
  const parsedHorizon = rawHorizonStr ? Math.round(Number(rawHorizonStr)) : 168;
  const validHorizon = [24, 72, 168].includes(parsedHorizon) ? parsedHorizon : 168;

  const rawTitle =
    typeof searchParams?.title === 'string'
      ? searchParams.title.trim().slice(0, 80)
      : undefined;

  // Warm Solana Mainnet RPC TLS + simulation context in background so Step 1 -> Step 2 -> Step 3 stays sub-2s
  void prewarmMainnetBpfContext().catch(() => null);

  const candidateQuote = await getLiveCorridorQuote({
    corridorId: corridor.id,
    agreedFiatAmount: validAmount,
    horizonHours: validHorizon,
  }).catch(() => null);

  const initialQuote =
    candidateQuote &&
    validateQuoteLockMinimum({
      agreedFiatAmount: candidateQuote.agreedFiatAmount,
      baseUsdcMicro: candidateQuote.breakdown.baseUsdcMicro,
      totalLockedUsdcMicro: candidateQuote.breakdown.totalLockedUsdcMicro,
      lockBidRate: candidateQuote.exchangeQuote.effectiveBidFiatPerUsdc,
      corridor: candidateQuote.corridor,
      exchangeQuote: candidateQuote.exchangeQuote,
    }) === null
      ? candidateQuote
      : null;

  return (
    <ExactHoldApp
      initialQuote={initialQuote}
      initialCorridorId={corridor.id}
      initialAmount={validAmount}
      initialHorizonHours={validHorizon}
      initialTitle={rawTitle}
      mainnetWalletEnabled={isMainnetWalletEscrowEnabled()}
    />
  );
}
