export const USDC_DECIMALS = 6;
export const MICRO_USDC = 1_000_000;

export const MIN_LOCK_USDC_MICRO = 50_000; // 0.05 USDC minimum escrow size
export const MAX_FIAT_AMOUNT = 50_000_000_000;
export const MAX_SINGLE_ESCROW_USDC = 50_000; // $50,000 USDC single consumer escrow safety ceiling
export const MIN_DEPTH_CAP_USDC = 5_000; // $5,000 USDC minimum cap floor even on thin regional orderbooks

export const MIN_CUSHION_RATIO = 0.0075; // 0.75% floor
export const MAX_CUSHION_RATIO = 0.20; // 20.00% hard cap
export const STEP1_QUOTE_REUSE_WINDOW_MS = 30_000; // 30-second Step 1 quote reuse window on Lock

export interface RawCoinGeckoTicker {
  base?: string;
  target?: string;
  coin_id?: string;
  target_coin_id?: string;
  last?: number | null;
  volume?: number | null;
  bid_ask_spread_percentage?: number | null;
  cost_to_move_up_usd?: number | null;
  cost_to_move_down_usd?: number | null;
  converted_volume?: {
    usd?: number | null;
  };
  is_anomaly?: boolean;
  is_stale?: boolean;
  trade_url?: string | null;
  market?: {
    name?: string;
    identifier?: string;
  };
}

export interface CleanExchangeQuote {
  pairLabel: string;
  baseSymbol: 'USDC' | 'USDT';
  targetSymbol: string;
  exchangeName: string;
  exchangeId: string;
  lastMidFiat: number;
  effectiveBidFiatPerUsdc: number;
  spreadPct: number;
  depthDown2PctUsd: number | null;
  volume24hUsd: number;
  tradeUrl: string | null;
  lowVolumeFallback: boolean;
  usedReferenceFallback: boolean;
}

export interface VolatilityCushionStats {
  horizonHours: number;
  sampleCount: number;
  totalPoints: number;
  p95AbsLogReturn: number;
  p95MovePct: number;
  medianMovePct: number;
  maxAbsMovePct: number;
  minRate30d: number;
  maxRate30d: number;
  recommendedCushionRatio: number;
  recommendedCushionPct: number;
  sparkline: Array<{ ts: number; rate: number }>;
}

export interface EscrowLockBreakdown {
  agreedFiatAmount: number;
  lockBidRate: number;
  officialMidRate: number;
  localPremiumVsMidPct: number;
  cushionRatio: number;
  cushionPct: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
  totalLockedUsdcMicro: number;
  baseUsdc: number;
  cushionUsdc: number;
  totalLockedUsdc: number;
  protectedFloorRate: number;
  naiveUnbufferedSellerFiatAtP95: number;
  naiveShortfallFiatAtP95: number;
}

export interface EscrowSettlementSplit {
  agreedFiatAmount: number;
  lockBidRate: number;
  settlementBidRate: number;
  fxChangePct: number;
  totalLockedUsdcMicro: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
  sellerPayoutUsdcMicro: number;
  buyerRefundUsdcMicro: number;
  sellerPayoutUsdc: number;
  buyerRefundUsdc: number;
  sellerRealizedFiat: number;
  sellerFiatShortfall: number;
  cushionUsedUsdcMicro: number;
  cushionSavedPct: number;
  capTriggered: boolean;
}

export function microToUsdc(micro: number): number {
  return Number((micro / MICRO_USDC).toFixed(USDC_DECIMALS));
}

export function usdcToMicro(usdc: number): number {
  if (!Number.isFinite(usdc) || usdc < 0) {
    throw new Error('USDC amount must be a non-negative finite number');
  }
  return Math.round(usdc * MICRO_USDC);
}

/**
 * Formats an exchange rate (local currency units per 1 USDC) with US thousand separators
 * and unified decimal precision (0 decimals for 0-decimal currencies like IDR/NGN, 4 decimals otherwise).
 */
export function formatFiatRate(rate: number, fiatDecimals: number): string {
  if (!Number.isFinite(rate)) return '0';
  const fractionDigits = fiatDecimals === 0 ? 0 : 4;
  return rate.toLocaleString('en-US', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });
}

/**
 * Formats a conserved micro-USDC two-way split (e.g. Base + Cushion or Seller + Buyer Refund)
 * using largest-remainder reconciliation so `partA + partB === total` at display precision,
 * automatically stepping from 2 decimals to 4 decimals when a positive leg is sub-cent (< 0.01 USDC).
 */
export function formatConservedUsdcPair(
  partAMicro: number,
  partBMicro: number,
  referenceLegMicro?: number
): {
  partA: string;
  partB: string;
  total: string;
  decimals: 2 | 4;
} {
  const safeA = Number.isFinite(partAMicro) && partAMicro > 0 ? Math.round(partAMicro) : 0;
  const safeB = Number.isFinite(partBMicro) && partBMicro > 0 ? Math.round(partBMicro) : 0;
  const safeRef =
    typeof referenceLegMicro === 'number' &&
    Number.isFinite(referenceLegMicro) &&
    referenceLegMicro > 0
      ? Math.round(referenceLegMicro)
      : 0;
  const totalMicro = safeA + safeB;

  const needsFourDecimals =
    (safeA > 0 && safeA < 10_000) ||
    (safeB > 0 && safeB < 10_000) ||
    (safeRef > 0 && safeRef < 10_000) ||
    (totalMicro > 0 && totalMicro < 100_000);
  const decimals: 2 | 4 = needsFourDecimals ? 4 : 2;
  const unitMicro = decimals === 4 ? 100 : 10_000;
  const scale = 10 ** decimals;

  const totalUnits = Math.round(totalMicro / unitMicro);
  let unitsA = 0;
  let unitsB = 0;

  if (safeB === 0) {
    unitsA = totalUnits;
    unitsB = 0;
  } else if (safeA === 0) {
    unitsA = 0;
    unitsB = totalUnits;
  } else {
    const exactA = safeA / unitMicro;
    const exactB = safeB / unitMicro;
    const floorA = Math.floor(exactA);
    const floorB = Math.floor(exactB);
    const rem = totalUnits - (floorA + floorB);

    if (rem <= 0) {
      unitsA = floorA;
      unitsB = floorB;
    } else if (rem >= 2) {
      unitsA = floorA + 1;
      unitsB = floorB + 1;
    } else if (exactA - floorA >= exactB - floorB) {
      unitsA = floorA + 1;
      unitsB = floorB;
    } else {
      unitsA = floorA;
      unitsB = floorB + 1;
    }

    if (safeB > 0 && unitsB === 0 && totalUnits > 1) {
      unitsB = 1;
      unitsA = totalUnits - 1;
    } else if (safeA > 0 && unitsA === 0 && totalUnits > 1) {
      unitsA = 1;
      unitsB = totalUnits - 1;
    }
  }

  const fmt = (units: number) =>
    (units / scale).toLocaleString('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });

  return {
    partA: fmt(unitsA),
    partB: fmt(unitsB),
    total: fmt(totalUnits),
    decimals,
  };
}

export function computeShiftedSettlementBidRate(
  spotBidRate: number,
  scenarioRateShiftPct: number
): {
  settlementBidRate: number;
  isStressReplay: boolean;
  clampedShiftPct: number;
} {
  const clampedShiftPct =
    typeof scenarioRateShiftPct === 'number' && Number.isFinite(scenarioRateShiftPct)
      ? Math.min(25, Math.max(-25, scenarioRateShiftPct))
      : 0;
  const isStressReplay = Math.abs(clampedShiftPct) > 0.0001;
  const settlementBidRate = isStressReplay
    ? spotBidRate / (1 + clampedShiftPct / 100)
    : spotBidRate;
  return {
    settlementBidRate,
    isStressReplay,
    clampedShiftPct,
  };
}

export interface Step2ScenarioShifts {
  liveShiftPct: number;
  strongerShiftPct: number;
  weakerShiftPct: number;
  extremeCapShiftPct: number;
}

/**
 * Computes scenario replay shifts scaled proportionally to the locked FX cushion
 * so "Stronger (~half cushion)" never accidentally exceeds low-volatility (e.g. 0.75%–1.1% IDR/24h) cushions.
 */
export function getStep2ScenarioShifts(cushionPct: number): Step2ScenarioShifts {
  const safeCushion = Number.isFinite(cushionPct) && cushionPct > 0 ? cushionPct : 3.0;
  const rawHalf = safeCushion * 0.52;
  const strongerShiftPct =
    safeCushion >= 2.4
      ? Number(rawHalf.toFixed(1))
      : Number(Math.max(0.1, rawHalf).toFixed(2));
  const extremeCapShiftPct = Number((safeCushion + 3.0).toFixed(1));
  return {
    liveShiftPct: 0,
    strongerShiftPct,
    weakerShiftPct: -2.4,
    extremeCapShiftPct,
  };
}

export interface Step2SettlementPreview {
  spotBidRate: number;
  settlementBidRate: number;
  scenarioRateShiftPct: number;
  isStressReplay: boolean;
  split: EscrowSettlementSplit;
  sellerSharePct: number;
  buyerSharePct: number;
  sellerDisplayUsdc: string;
  buyerDisplayUsdc: string;
  totalDisplayUsdc: string;
}

/**
 * Computes real-time Step 2 settlement split preview across Live, Stronger, Weaker, and Extreme Tail Swing modes.
 */
export function computeStep2SettlementPreview(params: {
  agreedFiatAmount: number;
  lockBidRate: number;
  spotBidRate: number;
  scenarioRateShiftPct: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
}): Step2SettlementPreview {
  const safeSpot =
    Number.isFinite(params.spotBidRate) && params.spotBidRate > 0
      ? params.spotBidRate
      : params.lockBidRate;
  const { settlementBidRate, isStressReplay, clampedShiftPct } =
    computeShiftedSettlementBidRate(safeSpot, params.scenarioRateShiftPct);
  const split = computeSettlementSplit({
    agreedFiatAmount: params.agreedFiatAmount,
    lockBidRate: params.lockBidRate,
    settlementBidRate,
    baseUsdcMicro: params.baseUsdcMicro,
    cushionUsdcMicro: params.cushionUsdcMicro,
  });
  const rawSellerPct =
    split.totalLockedUsdcMicro > 0
      ? (split.sellerPayoutUsdcMicro / split.totalLockedUsdcMicro) * 100
      : 100;
  const sellerSharePct = Number(Math.min(100, Math.max(0, rawSellerPct)).toFixed(2));
  const buyerSharePct = Number((100 - sellerSharePct).toFixed(2));
  const conservedDisplay = formatConservedUsdcPair(
    split.sellerPayoutUsdcMicro,
    split.buyerRefundUsdcMicro,
    params.cushionUsdcMicro
  );

  return {
    spotBidRate: safeSpot,
    settlementBidRate,
    scenarioRateShiftPct: clampedShiftPct,
    isStressReplay,
    split,
    sellerSharePct,
    buyerSharePct,
    sellerDisplayUsdc: conservedDisplay.partA,
    buyerDisplayUsdc: conservedDisplay.partB,
    totalDisplayUsdc: conservedDisplay.total,
  };
}

/**
 * Linear-interpolated quantile on a sorted numeric array.
 */
export function computeQuantile(sortedValues: number[], q: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0];
  const clampedQ = Math.min(1, Math.max(0, q));
  const pos = (sortedValues.length - 1) * clampedQ;
  const lower = Math.floor(pos);
  const upper = Math.ceil(pos);
  if (lower === upper) return sortedValues[lower];
  const weight = pos - lower;
  return sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight;
}

/**
 * Selects the cleanest live local-exchange orderbook ticker from CoinGecko `/exchanges/{id}/tickers`,
 * filtering out stale, anomalous, negative-spread (e.g. -800%), or >5% wide broken pairs.
 */
export function selectCleanExchangeTicker(params: {
  tickers: RawCoinGeckoTicker[];
  fiatCode: string;
  preferredBase: 'USDC' | 'USDT';
  exchangeId: string;
  exchangeName: string;
  officialMidFiatPerUsdc: number;
  usdcUsdPrice?: number;
  usdtUsdPrice?: number;
}): CleanExchangeQuote {
  const {
    tickers,
    fiatCode,
    preferredBase,
    exchangeId,
    exchangeName,
    officialMidFiatPerUsdc,
    usdcUsdPrice = 1,
    usdtUsdPrice = 1,
  } = params;

  const targetUpper = fiatCode.toUpperCase();
  const rawParity =
    Number.isFinite(usdcUsdPrice) &&
    Number.isFinite(usdtUsdPrice) &&
    usdcUsdPrice > 0 &&
    usdtUsdPrice > 0
      ? usdcUsdPrice / usdtUsdPrice
      : 1;
  // Guard against corrupted upstream USD pegs while preserving genuine ~1-20 bps stablecoin basis
  const usdcPerUsdtParity = Math.min(1.02, Math.max(0.98, rawParity));

  const cleanCandidates = tickers.filter((t) => {
    const base = (t.base ?? '').toUpperCase();
    const target = (t.target ?? '').toUpperCase();
    if (target !== targetUpper) return false;
    if (base !== 'USDC' && base !== 'USDT') return false;
    if (t.is_stale || t.is_anomaly) return false;
    if (typeof t.last !== 'number' || !Number.isFinite(t.last) || t.last <= 0) return false;
    const spread = t.bid_ask_spread_percentage;
    if (typeof spread !== 'number' || !Number.isFinite(spread) || spread < 0 || spread > 5) {
      return false;
    }
    return true;
  });

  const scoreCandidate = (t: RawCoinGeckoTicker) => {
    const base = (t.base ?? '').toUpperCase();
    const vol = t.converted_volume?.usd ?? 0;
    const baseBonus = base === preferredBase ? 1_000_000_000 : 0;
    return baseBonus + vol;
  };

  const liquidCandidates = cleanCandidates.filter(
    (t) => (t.converted_volume?.usd ?? 0) >= 10_000
  );

  const chosenPool = liquidCandidates.length > 0 ? liquidCandidates : cleanCandidates;

  if (chosenPool.length > 0) {
    const sorted = [...chosenPool].sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    const best = sorted[0];
    const baseSymbol = ((best.base ?? 'USDC').toUpperCase() === 'USDT' ? 'USDT' : 'USDC') as
      | 'USDC'
      | 'USDT';
    const spreadPct = Math.max(0, best.bid_ask_spread_percentage ?? 0);
    const lastMidFiat = best.last as number;
    const halfSpreadFactor = 1 - spreadPct / 200;
    const parityFactor = baseSymbol === 'USDT' ? usdcPerUsdtParity : 1;
    const effectiveBidFiatPerUsdc = lastMidFiat * halfSpreadFactor * parityFactor;

    return {
      pairLabel: `${baseSymbol}/${targetUpper}`,
      baseSymbol,
      targetSymbol: targetUpper,
      exchangeName: best.market?.name || exchangeName,
      exchangeId: best.market?.identifier || exchangeId,
      lastMidFiat,
      effectiveBidFiatPerUsdc,
      spreadPct,
      depthDown2PctUsd:
        typeof best.cost_to_move_down_usd === 'number' &&
        Number.isFinite(best.cost_to_move_down_usd)
          ? best.cost_to_move_down_usd
          : null,
      volume24hUsd: Math.max(0, best.converted_volume?.usd ?? 0),
      tradeUrl: best.trade_url ?? null,
      lowVolumeFallback: liquidCandidates.length === 0,
      usedReferenceFallback: false,
    };
  }

  // Graceful reference fallback when a regional venue is blocked or has no active spot pair
  const fallbackSpreadPct = 0.35;
  const safeMid =
    Number.isFinite(officialMidFiatPerUsdc) && officialMidFiatPerUsdc > 0
      ? officialMidFiatPerUsdc
      : 1;
  const effectiveBidFiatPerUsdc = safeMid * (1 - fallbackSpreadPct / 200);

  return {
    pairLabel: `USDC/${targetUpper}`,
    baseSymbol: 'USDC',
    targetSymbol: targetUpper,
    exchangeName,
    exchangeId,
    lastMidFiat: safeMid,
    effectiveBidFiatPerUsdc,
    spreadPct: fallbackSpreadPct,
    depthDown2PctUsd: null,
    volume24hUsd: 0,
    tradeUrl: null,
    lowVolumeFallback: true,
    usedReferenceFallback: true,
  };
}

/**
 * Computes two-sided empirical 95th-percentile log-volatility cushion from 30-day hourly CoinGecko series (~721 pts).
 * Two-sided |ln(P_{t+H} / P_t)| prevents a one-directional 30-day USD trend from under-estimating rebound risk as 0%.
 */
export function computeTwoSidedFxCushion(params: {
  hourlyPrices: Array<[number, number]>;
  horizonHours: number;
  spreadPct?: number;
}): VolatilityCushionStats {
  const { hourlyPrices, horizonHours, spreadPct = 0.05 } = params;
  const safeHorizon = Math.max(1, Math.round(horizonHours));

  const valid = hourlyPrices
    .filter(
      (pt): pt is [number, number] =>
        Array.isArray(pt) &&
        pt.length >= 2 &&
        Number.isFinite(pt[0]) &&
        Number.isFinite(pt[1]) &&
        pt[1] > 0
    )
    .sort((a, b) => a[0] - b[0]);

  if (valid.length < 2) {
    const singleRate = valid[0]?.[1] ?? 1;
    const defaultRatio = 0.03;
    return {
      horizonHours: safeHorizon,
      sampleCount: 0,
      totalPoints: valid.length,
      p95AbsLogReturn: Math.log(1 + defaultRatio),
      p95MovePct: defaultRatio * 100,
      medianMovePct: 1.0,
      maxAbsMovePct: defaultRatio * 100,
      minRate30d: singleRate,
      maxRate30d: singleRate,
      recommendedCushionRatio: defaultRatio,
      recommendedCushionPct: defaultRatio * 100,
      sparkline: valid.map(([ts, rate]) => ({ ts, rate })),
    };
  }

  const targetDeltaMs = safeHorizon * 3600 * 1000;
  const maxDriftToleranceMs = 4 * 3600 * 1000;
  const absLogReturns: number[] = [];

  let rightIdx = 1;
  for (let i = 0; i < valid.length - 1; i++) {
    const targetTs = valid[i][0] + targetDeltaMs;
    while (
      rightIdx < valid.length - 1 &&
      Math.abs(valid[rightIdx + 1][0] - targetTs) <= Math.abs(valid[rightIdx][0] - targetTs)
    ) {
      rightIdx++;
    }
    if (rightIdx > i && Math.abs(valid[rightIdx][0] - targetTs) <= maxDriftToleranceMs) {
      const pStart = valid[i][1];
      const pEnd = valid[rightIdx][1];
      absLogReturns.push(Math.abs(Math.log(pEnd / pStart)));
    }
  }

  // If series has fewer hours than horizonHours, fall back to full-span log changes
  if (absLogReturns.length === 0) {
    for (let i = 1; i < valid.length; i++) {
      absLogReturns.push(Math.abs(Math.log(valid[i][1] / valid[0][1])));
    }
  }

  const sortedLogs = [...absLogReturns].sort((a, b) => a - b);
  const p95AbsLogReturn = computeQuantile(sortedLogs, 0.95);
  const medianAbsLogReturn = computeQuantile(sortedLogs, 0.5);
  const maxAbsLogReturn = sortedLogs[sortedLogs.length - 1] ?? p95AbsLogReturn;

  // Upside USDC needed when fiat strengthens by p95AbsLogReturn: exp(+p95) - 1 + execution buffer
  const fxUpsideRatio = Math.exp(p95AbsLogReturn) - 1;
  const executionMargin = Math.min(0.005, Math.max(0.0005, spreadPct / 100));
  const recommendedCushionRatio = Math.min(
    MAX_CUSHION_RATIO,
    Math.max(MIN_CUSHION_RATIO, fxUpsideRatio + executionMargin)
  );

  let minRate30d = Infinity;
  let maxRate30d = -Infinity;
  for (const [, rate] of valid) {
    if (rate < minRate30d) minRate30d = rate;
    if (rate > maxRate30d) maxRate30d = rate;
  }

  // Downsample sparkline cleanly to ~60 points for crisp UI chart rendering
  const step = Math.max(1, Math.floor(valid.length / 60));
  const sparkline: Array<{ ts: number; rate: number }> = [];
  for (let i = 0; i < valid.length; i += step) {
    sparkline.push({ ts: valid[i][0], rate: valid[i][1] });
  }
  const lastPt = valid[valid.length - 1];
  if (sparkline[sparkline.length - 1]?.ts !== lastPt[0]) {
    sparkline.push({ ts: lastPt[0], rate: lastPt[1] });
  }

  return {
    horizonHours: safeHorizon,
    sampleCount: sortedLogs.length,
    totalPoints: valid.length,
    p95AbsLogReturn,
    p95MovePct: Number(((Math.exp(p95AbsLogReturn) - 1) * 100).toFixed(2)),
    medianMovePct: Number(((Math.exp(medianAbsLogReturn) - 1) * 100).toFixed(2)),
    maxAbsMovePct: Number(((Math.exp(maxAbsLogReturn) - 1) * 100).toFixed(2)),
    minRate30d,
    maxRate30d,
    recommendedCushionRatio,
    recommendedCushionPct: Number((recommendedCushionRatio * 100).toFixed(2)),
    sparkline,
  };
}

/**
 * Computes exact micro-USDC lock breakdown for an agreed local-currency payout.
 */
export function computeLockBreakdown(params: {
  agreedFiatAmount: number;
  lockBidRate: number;
  officialMidRate: number;
  cushionRatio: number;
}): EscrowLockBreakdown {
  const { agreedFiatAmount, lockBidRate, officialMidRate, cushionRatio } = params;

  if (!Number.isFinite(agreedFiatAmount) || agreedFiatAmount <= 0) {
    throw new Error('Agreed local currency amount must be greater than zero.');
  }
  if (!Number.isFinite(lockBidRate) || lockBidRate <= 0) {
    throw new Error('Exchange cash-out bid rate must be greater than zero.');
  }

  const safeMid =
    Number.isFinite(officialMidRate) && officialMidRate > 0 ? officialMidRate : lockBidRate;
  const clampedCushion = Math.min(MAX_CUSHION_RATIO, Math.max(0, cushionRatio));

  const baseUsdcMicro = Math.max(1, Math.ceil((agreedFiatAmount / lockBidRate) * MICRO_USDC));
  const cushionUsdcMicro = Math.ceil(baseUsdcMicro * clampedCushion);
  const totalLockedUsdcMicro = baseUsdcMicro + cushionUsdcMicro;

  const baseUsdc = microToUsdc(baseUsdcMicro);
  const cushionUsdc = microToUsdc(cushionUsdcMicro);
  const totalLockedUsdc = microToUsdc(totalLockedUsdcMicro);

  const protectedFloorRate = agreedFiatAmount / (totalLockedUsdcMicro / MICRO_USDC);
  const localPremiumVsMidPct = ((lockBidRate - safeMid) / safeMid) * 100;

  // How much local currency a seller would actually cash out if buyer sent naive Google mid-rate USDC with zero FX buffer and currency moved to protectedFloorRate
  const naiveMidUsdc = agreedFiatAmount / safeMid;
  const naiveUnbufferedSellerFiatAtP95 = naiveMidUsdc * protectedFloorRate;
  const naiveShortfallFiatAtP95 = Math.max(0, agreedFiatAmount - naiveUnbufferedSellerFiatAtP95);

  return {
    agreedFiatAmount,
    lockBidRate,
    officialMidRate: safeMid,
    localPremiumVsMidPct: Number(localPremiumVsMidPct.toFixed(2)),
    cushionRatio: clampedCushion,
    cushionPct: Number((clampedCushion * 100).toFixed(2)),
    baseUsdcMicro,
    cushionUsdcMicro,
    totalLockedUsdcMicro,
    baseUsdc,
    cushionUsdc,
    totalLockedUsdc,
    protectedFloorRate,
    naiveUnbufferedSellerFiatAtP95,
    naiveShortfallFiatAtP95,
  };
}

/**
 * Computes penny-exact (10^-6 micro-USDC) atomic release split between Seller and Buyer at delivery time.
 * Strict conservation law: sellerPayoutUsdcMicro + buyerRefundUsdcMicro === totalLockedUsdcMicro.
 */
export function computeSettlementSplit(params: {
  agreedFiatAmount: number;
  lockBidRate: number;
  settlementBidRate: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
}): EscrowSettlementSplit {
  const {
    agreedFiatAmount,
    lockBidRate,
    settlementBidRate,
    baseUsdcMicro,
    cushionUsdcMicro,
  } = params;

  if (!Number.isFinite(agreedFiatAmount) || agreedFiatAmount <= 0) {
    throw new Error('Agreed local currency amount must be positive.');
  }
  if (!Number.isFinite(lockBidRate) || lockBidRate <= 0) {
    throw new Error('Lock bid rate must be positive.');
  }
  if (!Number.isFinite(settlementBidRate) || settlementBidRate <= 0) {
    throw new Error('Settlement bid rate must be positive.');
  }
  if (
    !Number.isInteger(baseUsdcMicro) ||
    baseUsdcMicro <= 0 ||
    !Number.isInteger(cushionUsdcMicro) ||
    cushionUsdcMicro < 0
  ) {
    throw new Error('Locked micro-USDC amounts must be valid non-negative integers.');
  }

  const totalLockedUsdcMicro = baseUsdcMicro + cushionUsdcMicro;
  const rawRequiredSellerMicro = Math.max(
    1,
    Math.ceil((agreedFiatAmount / settlementBidRate) * MICRO_USDC)
  );

  const capTriggered = rawRequiredSellerMicro > totalLockedUsdcMicro;
  const sellerPayoutUsdcMicro = capTriggered ? totalLockedUsdcMicro : rawRequiredSellerMicro;
  const buyerRefundUsdcMicro = totalLockedUsdcMicro - sellerPayoutUsdcMicro;

  const sellerPayoutUsdc = microToUsdc(sellerPayoutUsdcMicro);
  const buyerRefundUsdc = microToUsdc(buyerRefundUsdcMicro);

  const rawRealizedFiat = (sellerPayoutUsdcMicro / MICRO_USDC) * settlementBidRate;
  const sellerRealizedFiat = capTriggered ? rawRealizedFiat : agreedFiatAmount;
  const sellerFiatShortfall = capTriggered
    ? Math.max(0, agreedFiatAmount - rawRealizedFiat)
    : 0;

  const cushionUsedUsdcMicro = Math.max(0, sellerPayoutUsdcMicro - baseUsdcMicro);
  const rawCushionSavedPct =
    cushionUsdcMicro > 0
      ? Math.min(
          100,
          Math.max(0, ((cushionUsdcMicro - cushionUsedUsdcMicro) / cushionUsdcMicro) * 100)
        )
      : 100;
  const cushionSavedPct =
    buyerRefundUsdcMicro === 0
      ? 0
      : cushionUsedUsdcMicro > 0 && cushionUsdcMicro > 0
      ? Math.min(99.9, Math.max(0.1, Math.floor(rawCushionSavedPct * 10) / 10))
      : Number(rawCushionSavedPct.toFixed(1));

  // Positive fxChangePct means local currency strengthened against USD (fewer fiat units per USDC -> more USDC needed)
  const fxChangePct = ((lockBidRate - settlementBidRate) / lockBidRate) * 100;

  return {
    agreedFiatAmount,
    lockBidRate,
    settlementBidRate,
    fxChangePct: Number(fxChangePct.toFixed(3)),
    totalLockedUsdcMicro,
    baseUsdcMicro,
    cushionUsdcMicro,
    sellerPayoutUsdcMicro,
    buyerRefundUsdcMicro,
    sellerPayoutUsdc,
    buyerRefundUsdc,
    sellerRealizedFiat,
    sellerFiatShortfall,
    cushionUsedUsdcMicro,
    cushionSavedPct,
    capTriggered,
  };
}

/**
 * Formats cushion return status honestly so any non-zero cushion usage (`cushionUsedUsdcMicro > 0`)
 * never rounds up to a misleading "100% returned" label.
 */
export function formatCushionReturnSummary(
  split: Pick<
    EscrowSettlementSplit,
    | 'capTriggered'
    | 'buyerRefundUsdcMicro'
    | 'cushionUsdcMicro'
    | 'cushionUsedUsdcMicro'
  >,
  lockedCushionMicro?: number
): {
  shortLabel: string;
  detailLabel: string;
  displayPct: number;
} {
  const cushionMicro = lockedCushionMicro ?? split.cushionUsdcMicro;
  if (split.capTriggered || split.buyerRefundUsdcMicro <= 0) {
    return {
      shortLabel: '(0% left · max cap protected you)',
      detailLabel: '0% of rate cushion left (your max payment cap prevented extra charges)',
      displayPct: 0,
    };
  }
  if (cushionMicro > 0 && split.buyerRefundUsdcMicro > cushionMicro) {
    return {
      shortLabel: '(100% cushion + rate savings)',
      detailLabel: '100% of rate cushion + extra exchange-rate savings',
      displayPct: 100,
    };
  }
  if (split.cushionUsedUsdcMicro <= 0) {
    return {
      shortLabel: '(100% of cushion unused)',
      detailLabel: '100% of rate cushion unused',
      displayPct: 100,
    };
  }

  const rawRemainingPct =
    cushionMicro > 0
      ? Math.max(0, ((cushionMicro - split.cushionUsedUsdcMicro) / cushionMicro) * 100)
      : 0;
  const displayPct = Math.min(99.9, Math.max(0.1, Math.floor(rawRemainingPct * 10) / 10));
  return {
    shortLabel: `(${displayPct.toFixed(1)}% of cushion left)`,
    detailLabel: `${displayPct.toFixed(1)}% of rate cushion unused (rate drift absorbed)`,
    displayPct,
  };
}

/**
 * Computes exact 100% buyer refund split when Seller fails to deliver within the protection window.
 */
export function computeFullRefundSplit(params: {
  agreedFiatAmount: number;
  lockBidRate: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
}): EscrowSettlementSplit {
  const { agreedFiatAmount, lockBidRate, baseUsdcMicro, cushionUsdcMicro } = params;
  if (
    !Number.isInteger(baseUsdcMicro) ||
    baseUsdcMicro <= 0 ||
    !Number.isInteger(cushionUsdcMicro) ||
    cushionUsdcMicro < 0
  ) {
    throw new Error('Locked micro-USDC amounts must be valid non-negative integers.');
  }
  const totalLockedUsdcMicro = baseUsdcMicro + cushionUsdcMicro;
  return {
    agreedFiatAmount,
    lockBidRate,
    settlementBidRate: lockBidRate,
    fxChangePct: 0,
    totalLockedUsdcMicro,
    baseUsdcMicro,
    cushionUsdcMicro,
    sellerPayoutUsdcMicro: 0,
    buyerRefundUsdcMicro: totalLockedUsdcMicro,
    sellerPayoutUsdc: 0,
    buyerRefundUsdc: microToUsdc(totalLockedUsdcMicro),
    sellerRealizedFiat: 0,
    sellerFiatShortfall: 0,
    cushionUsedUsdcMicro: 0,
    cushionSavedPct: 100,
    capTriggered: false,
  };
}

export interface RefundWindowEvaluation {
  lockedAtMs: number;
  horizonHours: number;
  expiresAtMs: number;
  nowMs: number;
  remainingMs: number;
  isExpired: boolean;
  remainingLabel: string;
}

export function evaluateRefundWindow(params: {
  lockedAt: number;
  horizonHours: number;
  nowMs?: number;
}): RefundWindowEvaluation {
  const safeLockedAt = Number.isFinite(params.lockedAt) ? params.lockedAt : 0;
  const safeHorizonHours =
    Number.isFinite(params.horizonHours) && params.horizonHours > 0
      ? params.horizonHours
      : 168;
  const nowMs = params.nowMs ?? Date.now();
  const expiresAtMs = safeLockedAt + safeHorizonHours * 3_600_000;
  const remainingMs = Math.max(0, expiresAtMs - nowMs);
  const isExpired = nowMs >= expiresAtMs;

  let remainingLabel = 'Expired';
  if (!isExpired) {
    const totalMinutes = Math.ceil(remainingMs / 60_000);
    const days = Math.floor(totalMinutes / (24 * 60));
    const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
    const mins = totalMinutes % 60;
    if (days > 0) {
      remainingLabel = `${days}d ${hours}h`;
    } else if (hours > 0) {
      remainingLabel = `${hours}h ${mins}m`;
    } else {
      remainingLabel = `${Math.max(1, mins)}m`;
    }
  }

  return {
    lockedAtMs: safeLockedAt,
    horizonHours: safeHorizonHours,
    expiresAtMs,
    nowMs,
    remainingMs,
    isExpired,
    remainingLabel,
  };
}

export interface OrderbookLiquidityAssessment {
  maxAllowedUsdc: number;
  maxAllowedFiat: number;
  depthReferenceUsd: number | null;
  depthSource: 'orderbook_2pct_depth' | 'volume_10pct' | 'single_escrow_cap';
  exceedsHardCap: boolean;
  hasSlippageWarning: boolean;
  warningMessage: string | null;
  blockingErrorMessage: string | null;
}

export function evaluateOrderbookLiquidityGuard(params: {
  agreedFiatAmount: number;
  baseUsdcMicro: number;
  totalLockedUsdcMicro: number;
  lockBidRate: number;
  corridor: {
    fiatSymbol: string;
    fiatCode: string;
    fiatDecimals: number;
    maxFiatAmount?: number;
  };
  exchangeQuote: Pick<
    CleanExchangeQuote,
    'exchangeName' | 'depthDown2PctUsd' | 'volume24hUsd'
  >;
}): OrderbookLiquidityAssessment {
  const {
    baseUsdcMicro,
    totalLockedUsdcMicro,
    lockBidRate,
    corridor,
    exchangeQuote,
  } = params;

  const safeRate = Number.isFinite(lockBidRate) && lockBidRate > 0 ? lockBidRate : 1;
  const hardCeilingUsdc = MAX_SINGLE_ESCROW_USDC;

  let maxAllowedUsdc = Math.min(hardCeilingUsdc, 25_000);
  let depthReferenceUsd: number | null = null;
  let depthSource: OrderbookLiquidityAssessment['depthSource'] = 'single_escrow_cap';

  if (
    exchangeQuote.depthDown2PctUsd !== null &&
    Number.isFinite(exchangeQuote.depthDown2PctUsd) &&
    exchangeQuote.depthDown2PctUsd > 0
  ) {
    depthReferenceUsd = exchangeQuote.depthDown2PctUsd;
    const depthBasedCap = Math.max(
      MIN_DEPTH_CAP_USDC,
      Math.round(exchangeQuote.depthDown2PctUsd)
    );
    if (depthBasedCap <= hardCeilingUsdc) {
      depthSource = 'orderbook_2pct_depth';
      maxAllowedUsdc = depthBasedCap;
    } else {
      depthSource = 'single_escrow_cap';
      maxAllowedUsdc = hardCeilingUsdc;
    }
  } else if (
    Number.isFinite(exchangeQuote.volume24hUsd) &&
    exchangeQuote.volume24hUsd > 0
  ) {
    depthReferenceUsd = exchangeQuote.volume24hUsd;
    const volumeBasedCap = Math.max(
      MIN_DEPTH_CAP_USDC,
      Math.round(exchangeQuote.volume24hUsd * 0.1)
    );
    if (volumeBasedCap <= hardCeilingUsdc) {
      depthSource = 'volume_10pct';
      maxAllowedUsdc = volumeBasedCap;
    } else {
      depthSource = 'single_escrow_cap';
      maxAllowedUsdc = hardCeilingUsdc;
    }
  }

  const lockMultiplier =
    baseUsdcMicro > 0 && totalLockedUsdcMicro >= baseUsdcMicro
      ? totalLockedUsdcMicro / baseUsdcMicro
      : 1;
  const rawMaxFiat = (maxAllowedUsdc * safeRate) / lockMultiplier;
  const fiatFactor = corridor.fiatDecimals === 0 ? 1 : 10 ** corridor.fiatDecimals;
  const maxAllowedFiat =
    corridor.fiatDecimals === 0
      ? Math.floor(rawMaxFiat)
      : Math.floor(rawMaxFiat * fiatFactor) / fiatFactor;

  const totalLockedUsdc = totalLockedUsdcMicro / MICRO_USDC;
  const baseUsdc = baseUsdcMicro / MICRO_USDC;

  if (totalLockedUsdc > maxAllowedUsdc) {
    const formattedMaxFiat = maxAllowedFiat.toLocaleString('en-US', {
      minimumFractionDigits: 0,
      maximumFractionDigits: corridor.fiatDecimals,
    });
    const basisDetail =
      depthSource === 'orderbook_2pct_depth' && depthReferenceUsd !== null
        ? `based on ${exchangeQuote.exchangeName}'s live $${Math.round(
            depthReferenceUsd
          ).toLocaleString('en-US')} -2% bid depth`
        : depthSource === 'volume_10pct' && depthReferenceUsd !== null
        ? `based on ${exchangeQuote.exchangeName}'s $${Math.round(
            depthReferenceUsd
          ).toLocaleString('en-US')} 24h volume`
        : 'single-escrow liquidity safety cap';

    return {
      maxAllowedUsdc,
      maxAllowedFiat,
      depthReferenceUsd,
      depthSource,
      exceedsHardCap: true,
      hasSlippageWarning: false,
      warningMessage: null,
      blockingErrorMessage: `Amount locks ${Math.round(totalLockedUsdc).toLocaleString(
        'en-US'
      )} USDC, which exceeds the ${maxAllowedUsdc.toLocaleString(
        'en-US'
      )} USDC (~${corridor.fiatSymbol} ${formattedMaxFiat} ${
        corridor.fiatCode
      }) cash-out limit (${basisDetail}). Split into smaller milestone payments so the seller does not suffer heavy slippage.`,
    };
  }

  let hasSlippageWarning = false;
  let warningMessage: string | null = null;
  if (
    exchangeQuote.depthDown2PctUsd !== null &&
    Number.isFinite(exchangeQuote.depthDown2PctUsd) &&
    exchangeQuote.depthDown2PctUsd > 0 &&
    baseUsdc > exchangeQuote.depthDown2PctUsd * 0.25
  ) {
    hasSlippageWarning = true;
    const pctOfDepth = Math.max(
      25,
      Math.round((baseUsdc / exchangeQuote.depthDown2PctUsd) * 100)
    );
    warningMessage = `Large cash-out notice: ~${Math.round(baseUsdc).toLocaleString(
      'en-US'
    )} USDC is ~${pctOfDepth}% of ${exchangeQuote.exchangeName}'s live -2% orderbook depth ($${Math.round(
      exchangeQuote.depthDown2PctUsd
    ).toLocaleString(
      'en-US'
    )}). Cashing out all at once may add slippage—consider splitting into milestones.`;
  } else if (
    (exchangeQuote.depthDown2PctUsd === null || exchangeQuote.depthDown2PctUsd <= 0) &&
    Number.isFinite(exchangeQuote.volume24hUsd) &&
    exchangeQuote.volume24hUsd > 0 &&
    baseUsdc > exchangeQuote.volume24hUsd * 0.03
  ) {
    hasSlippageWarning = true;
    warningMessage = `Large cash-out notice: ~${Math.round(baseUsdc).toLocaleString(
      'en-US'
    )} USDC is sizable relative to ${exchangeQuote.exchangeName}'s 24h trading volume ($${Math.round(
      exchangeQuote.volume24hUsd
    ).toLocaleString('en-US')}). Consider splitting into smaller milestones.`;
  }

  return {
    maxAllowedUsdc,
    maxAllowedFiat,
    depthReferenceUsd,
    depthSource,
    exceedsHardCap: false,
    hasSlippageWarning,
    warningMessage,
    blockingErrorMessage: null,
  };
}

export function getMinFiatUnit(fiatDecimals: number): number {
  return fiatDecimals === 0 ? 1 : 0.01;
}

export const SOLANA_SYSTEM_ACCOUNT_RENT_EXEMPT_LAMPORTS = 890_880;
export const DEFAULT_BUYER_TX_FEE_BUFFER_LAMPORTS = 50_000;

/**
 * Computes exact Buyer SOL balance (in lamports) required to fund an ExactHold 2-of-3 lock transaction
 * without hitting `InsufficientFundsForRent` on the Buyer fee-payer account:
 * - 355-byte SPL Multisig rent (`3,361,680` lamports)
 * - 165-byte Vault Token Account rent (`2,039,280` lamports — reclaimed on settlement/refund!)
 * - 165-byte Seller ATA rent (`2,039,280` lamports ONLY when `sellerAtaExists === false`)
 * - 0-byte SystemAccount rent-exempt minimum (`890,880` lamports) + signature fee buffer (`50,000` lamports)
 */
export function computeRequiredBuyerLockLamports(params: {
  sellerAtaExists: boolean;
  multisigRentLamports?: number;
  vaultRentLamports?: number;
  ataRentLamports?: number;
  feeBufferLamports?: number;
}): number {
  const multisigRent = params.multisigRentLamports ?? 3_361_680;
  const vaultRent = params.vaultRentLamports ?? 2_039_280;
  const ataRent = params.ataRentLamports ?? 2_039_280;
  const feeBuffer = params.feeBufferLamports ?? DEFAULT_BUYER_TX_FEE_BUFFER_LAMPORTS;
  return (
    multisigRent +
    vaultRent +
    (params.sellerAtaExists ? 0 : ataRent) +
    SOLANA_SYSTEM_ACCOUNT_RENT_EXEMPT_LAMPORTS +
    feeBuffer
  );
}

/**
 * Parses human-typed or clipboard-pasted local currency input (e.g. `"5,000"`, `"R$ 1,500.50"`, `"₱18,000"`, `"1e4"`)
 * cleanly for `<input type="text" inputMode="decimal">` without browser `<input type="number">` comma-wiping bugs.
 */
export function parseFormattedFiatInput(raw: string): {
  numericValue: number;
  hasNonEmptyInput: boolean;
  isMalformed: boolean;
} {
  const trimmed = (raw ?? '').trim().replace(/[\u2212\uFE63\uFF0D]/g, '-');
  if (!trimmed) {
    return { numericValue: 0, hasNonEmptyInput: false, isMalformed: false };
  }
  // Support both leading sign before currency prefix (e.g. "-R$ 250", "-$100", "-₱500", "-R 50")
  // and currency prefix before optional sign (e.g. "R$ 1,500.50", "R$ -250", "R -50"), while rejecting double signs ("-R$ -250").
  const leadingSignBeforePrefix = /^([+-])\s*(?:MX\$|R\$|Rp|₱|₦|\$|R(?=\s*(?:\d|\.\d)))(.*)$/i.exec(
    trimmed
  );
  let withoutPrefix: string;
  if (leadingSignBeforePrefix) {
    const unsignedRest = leadingSignBeforePrefix[2].replace(/[,\s_]/g, '');
    if (!unsignedRest || !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(unsignedRest)) {
      return { numericValue: 0, hasNonEmptyInput: true, isMalformed: true };
    }
    withoutPrefix = `${leadingSignBeforePrefix[1]}${unsignedRest}`;
  } else {
    withoutPrefix = trimmed
      .replace(/^(?:MX\$|R\$|Rp|₱|₦|\$|R(?=\s*(?:[+-]?\s*)?(?:\d|\.\d)))/i, '')
      .replace(/[,\s_]/g, '');
  }
  if (!withoutPrefix) {
    return { numericValue: 0, hasNonEmptyInput: true, isMalformed: true };
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(withoutPrefix)) {
    return { numericValue: 0, hasNonEmptyInput: true, isMalformed: true };
  }
  const num = Number(withoutPrefix);
  if (!Number.isFinite(num)) {
    return { numericValue: 0, hasNonEmptyInput: true, isMalformed: true };
  }
  return {
    numericValue: num,
    hasNonEmptyInput: true,
    isMalformed: false,
  };
}

export function validateLocalFiatInput(
  amount: number,
  corridor: {
    fiatSymbol: string;
    fiatCode: string;
    fiatDecimals: number;
    maxFiatAmount?: number;
  }
): string | null {
  if (!Number.isFinite(amount) || amount <= 0) {
    return `Please enter a positive ${corridor.fiatCode} amount.`;
  }
  const minFiatUnit = getMinFiatUnit(corridor.fiatDecimals);
  if (amount < minFiatUnit) {
    return `Amount is below minimum ${corridor.fiatSymbol} ${minFiatUnit.toFixed(
      corridor.fiatDecimals
    )} ${corridor.fiatCode} (and at least 0.05 USDC equivalent).`;
  }
  const maxFiatLimit =
    typeof corridor.maxFiatAmount === 'number' && corridor.maxFiatAmount > 0
      ? corridor.maxFiatAmount
      : MAX_FIAT_AMOUNT;
  if (amount > maxFiatLimit) {
    return `Amount exceeds the single-escrow liquidity cap (up to ${MAX_SINGLE_ESCROW_USDC.toLocaleString(
      'en-US'
    )} USDC per payment, bounded by live orderbook depth). Split large deals into smaller milestone payments.`;
  }
  return null;
}

export function assertTransactionConfirmation(
  confirmation: { value?: { err?: unknown } | null } | null | undefined,
  actionLabel = 'Solana escrow transaction'
): void {
  const err = confirmation?.value?.err;
  if (err !== null && err !== undefined) {
    const detail = typeof err === 'string' ? err : JSON.stringify(err);
    throw new Error(`${actionLabel} failed on-chain (${detail}). No escrow state was cleared.`);
  }
}

/**
 * Resolves a reason-matched disabled CTA label for Step 1 Lock buttons
 * so zero/negative/malformed/sub-minimum/upstream-error states never falsely mention liquidity caps.
 */
export function resolveStep1LockDisabledLabel(params: {
  fiatCode: string;
  parsedFiatInput: {
    numericValue: number;
    hasNonEmptyInput: boolean;
    isMalformed: boolean;
  };
  effectiveQuoteError: string | null;
  hasLocalAmountError: boolean;
  quoteErrorIsValidation: boolean;
}): string {
  const {
    fiatCode,
    parsedFiatInput,
    effectiveQuoteError,
    hasLocalAmountError,
    quoteErrorIsValidation,
  } = params;

  if (!parsedFiatInput.hasNonEmptyInput) {
    return 'Enter Amount Above to Calculate Lock';
  }
  if (parsedFiatInput.isMalformed) {
    return `Enter a Valid Numeric ${fiatCode} Amount Above`;
  }
  if (!Number.isFinite(parsedFiatInput.numericValue) || parsedFiatInput.numericValue <= 0) {
    return `Enter a Positive ${fiatCode} Amount Greater Than Zero`;
  }
  if (effectiveQuoteError) {
    if (!hasLocalAmountError && !quoteErrorIsValidation) {
      return 'Live Exchange Quote Unavailable — Retry Above';
    }
    if (/below minimum|too small|minimum 0\.05 USDC/i.test(effectiveQuoteError)) {
      return `Amount Below Minimum Escrow Size — Increase ${fiatCode} Above`;
    }
    if (/exceeds|liquidity cap|cash-out limit/i.test(effectiveQuoteError)) {
      return 'Amount Exceeds Cash-Out Liquidity Cap — Reduce Above';
    }
    return `Enter a Valid ${fiatCode} Amount Above`;
  }
  return 'Enter Amount Above to Calculate Lock';
}

export function validateQuoteLockMinimum(params: {
  agreedFiatAmount: number;
  baseUsdcMicro?: number;
  totalLockedUsdcMicro: number;
  lockBidRate: number;
  corridor: {
    fiatSymbol: string;
    fiatCode: string;
    fiatDecimals: number;
    maxFiatAmount?: number;
  };
  exchangeQuote?: Pick<
    CleanExchangeQuote,
    'exchangeName' | 'depthDown2PctUsd' | 'volume24hUsd'
  >;
}): string | null {
  const {
    agreedFiatAmount,
    baseUsdcMicro,
    totalLockedUsdcMicro,
    lockBidRate,
    corridor,
    exchangeQuote,
  } = params;
  const boundsErr = validateLocalFiatInput(agreedFiatAmount, corridor);
  if (boundsErr) return boundsErr;

  if (totalLockedUsdcMicro < MIN_LOCK_USDC_MICRO) {
    const minFiatUnit = getMinFiatUnit(corridor.fiatDecimals);
    const rawMinFiat =
      Number.isFinite(lockBidRate) && lockBidRate > 0 ? 0.05 * lockBidRate : minFiatUnit;
    const factor = corridor.fiatDecimals === 0 ? 1 : 10 ** corridor.fiatDecimals;
    const roundedMinFiat = Math.max(minFiatUnit, Math.ceil(rawMinFiat * factor) / factor);
    const formattedMinFiat = roundedMinFiat.toLocaleString('en-US', {
      minimumFractionDigits: corridor.fiatDecimals,
      maximumFractionDigits: corridor.fiatDecimals,
    });
    return `Amount is too small to escrow (minimum 0.05 USDC, ~${corridor.fiatSymbol} ${formattedMinFiat} ${corridor.fiatCode}).`;
  }

  if (exchangeQuote) {
    const liquidityCheck = evaluateOrderbookLiquidityGuard({
      agreedFiatAmount,
      baseUsdcMicro: baseUsdcMicro ?? totalLockedUsdcMicro,
      totalLockedUsdcMicro,
      lockBidRate,
      corridor,
      exchangeQuote,
    });
    if (liquidityCheck.exceedsHardCap && liquidityCheck.blockingErrorMessage) {
      return liquidityCheck.blockingErrorMessage;
    }
  }

  return null;
}

export interface QuoteIdentityLike {
  corridor: { id: string };
  agreedFiatAmount: number;
  horizonHours: number;
}

export interface Step1QuoteViewState<T extends QuoteIdentityLike> {
  /** Quote matching activeCorridorId (strictly null when corridor differs or amount <= 0) */
  corridorQuote: T | null;
  /** Quote matching activeCorridorId, parsedAmount, AND horizonHours (null when quoteError is set) */
  exactQuote: T | null;
  /** True while a quote fetch is in-flight or debouncing for a positive amount */
  isQuoteRefreshing: boolean;
  /** True only when an exact validated quote is ready to be locked */
  canLockQuote: boolean;
}

/**
 * Computes monotonic client-side quote age in milliseconds so Step 1 24s refresh
 * and 30s hard-expiry cutoffs remain accurate even when client and server clocks differ.
 */
export function computeClientQuoteAgeMs(params: {
  nowMs: number;
  clientReceivedAtMs?: number | null;
  serverFetchedAtMs?: number | null;
}): number {
  const { nowMs, clientReceivedAtMs, serverFetchedAtMs } = params;
  if (typeof clientReceivedAtMs === 'number' && Number.isFinite(clientReceivedAtMs)) {
    return Math.max(0, nowMs - clientReceivedAtMs);
  }
  if (typeof serverFetchedAtMs === 'number' && Number.isFinite(serverFetchedAtMs)) {
    return Math.max(0, nowMs - serverFetchedAtMs);
  }
  return 0;
}

/**
 * Resolves coherent Step 1 quote state so cross-corridor, stale-amount, or >30s expired quotes
 * never leak across currency symbols, drawers, or Lock CTA labels.
 */
export function resolveStep1QuoteState<T extends QuoteIdentityLike>(params: {
  quote: T | null;
  activeCorridorId: string;
  parsedAmount: number;
  horizonHours: number;
  quoteLoading: boolean;
  quoteError: string | null;
  isQuoteExpired?: boolean;
}): Step1QuoteViewState<T> {
  const {
    quote,
    activeCorridorId,
    parsedAmount,
    horizonHours,
    quoteLoading,
    quoteError,
    isQuoteExpired = false,
  } = params;

  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return {
      corridorQuote: null,
      exactQuote: null,
      isQuoteRefreshing: false,
      canLockQuote: false,
    };
  }

  const corridorQuote =
    quote !== null && quote.corridor.id === activeCorridorId ? quote : null;

  const isExactMatch =
    corridorQuote !== null &&
    Math.abs(corridorQuote.agreedFiatAmount - parsedAmount) < 1e-6 &&
    corridorQuote.horizonHours === horizonHours;

  const exactQuote =
    isExactMatch && !quoteError && !isQuoteExpired ? corridorQuote : null;
  const isQuoteRefreshing =
    quoteLoading || ((!isExactMatch || isQuoteExpired) && !quoteError);
  const canLockQuote = exactQuote !== null && !isQuoteRefreshing && !quoteError;

  return {
    corridorQuote,
    exactQuote,
    isQuoteRefreshing,
    canLockQuote,
  };
}

export interface LatestRequestSlot {
  reqId: number;
  signal: AbortSignal;
  isCurrent: () => boolean;
}

export interface LatestRequestGuard {
  /** Aborts any prior in-flight request, increments sequence counter, and returns a fresh slot */
  begin: () => LatestRequestSlot;
  /** Aborts any in-flight request and invalidates all prior slots */
  cancelAll: () => void;
  /** Latest issued request sequence ID */
  currentId: () => number;
}

/**
 * Combines AbortController cancellation with a monotonic sequence ID guard
 * so rapid corridor/token clicks can never apply out-of-order responses.
 */
export function createLatestRequestGuard(): LatestRequestGuard {
  let seq = 0;
  let controller: AbortController | null = null;

  return {
    begin(): LatestRequestSlot {
      controller?.abort();
      const nextController = new AbortController();
      controller = nextController;
      const reqId = ++seq;
      return {
        reqId,
        signal: nextController.signal,
        isCurrent: () => reqId === seq && !nextController.signal.aborted,
      };
    },
    cancelAll(): void {
      controller?.abort();
      controller = null;
      seq += 1;
    },
    currentId(): number {
      return seq;
    },
  };
}
