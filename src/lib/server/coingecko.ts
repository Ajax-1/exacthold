if (typeof window !== 'undefined') {
  throw new Error('SECURITY VIOLATION: CoinGecko proxy module must never execute in client bundle.');
}
import { swrFetch } from './cache';
import { resilientServerFetch } from './httpTransport';
import {
  CleanExchangeQuote,
  computeLockBreakdown,
  computeTwoSidedFxCushion,
  EscrowLockBreakdown,
  evaluateOrderbookLiquidityGuard,
  OrderbookLiquidityAssessment,
  RawCoinGeckoTicker,
  selectCleanExchangeTicker,
  STEP1_QUOTE_REUSE_WINDOW_MS,
  VolatilityCushionStats,
} from '../math/escrowMath';
import {
  ExchangeCorridor,
  getCorridorById,
  isValidCorridorId,
  SOLANA_MAINNET_USDC_MINT,
  SupportedFiatCode,
} from '../corridors/registry';
import {
  CanonicalQuoteHmacInput,
  signCorridorQuoteHmac,
  verifyCorridorQuoteHmac,
} from './solanaEscrowServer';

const PUBLIC_CG_BASE = 'https://api.coingecko.com/api/v3';
const GECKOTERMINAL_PUBLIC_BASE = 'https://api.geckoterminal.com/api/v2';

const REGULATED_ISSUER_MINTS = new Set<string>([
  SOLANA_MAINNET_USDC_MINT, // Circle Official Solana USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // Tether Official Solana USDT
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PayPal USD (PYUSD) on Solana
]);

export type AuthorityFlag = 'disabled' | 'enabled' | 'unknown';

export class UpstreamMarketDataError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 502) {
    super(message);
    this.name = 'UpstreamMarketDataError';
    this.statusCode = statusCode;
  }
}

export interface FundingTokenSafetyReport {
  mint: string;
  symbol: string;
  name: string;
  imageUrl: string | null;
  priceUsd: number | null;
  gtScore: number | null;
  holdersCount: number | null;
  topPoolReserveUsd: number | null;
  volume24hUsd: number | null;
  mintAuthority: AuthorityFlag;
  freezeAuthority: AuthorityFlag;
  isRegulatedFiatStablecoin: boolean;
  verdict: 'safe' | 'caution' | 'high_risk';
  plainVerdictTitle: string;
  plainVerdictReason: string;
  dataSource: 'coingecko_pro_onchain' | 'geckoterminal_public_v2';
  fetchedAt: number;
}

export interface CorridorLiveQuotePayload {
  corridor: ExchangeCorridor;
  agreedFiatAmount: number;
  horizonHours: number;
  exchangeQuote: CleanExchangeQuote;
  volatility: VolatilityCushionStats;
  breakdown: EscrowLockBreakdown;
  liquidityGuard: OrderbookLiquidityAssessment;
  referencePrices: {
    usdcUsd: number;
    usdtUsd: number;
    solUsd: number | null;
    officialMidFiatPerUsdc: number;
    fiat24hChangePct: number | null;
  };
  apiTierUsed: 'coingecko_pro' | 'coingecko_public_fallback';
  cacheStatus: string;
  fetchedAt: number;
  quoteHmacHex?: string;
}

function toCanonicalQuoteHmacInput(
  payload: Omit<CorridorLiveQuotePayload, 'quoteHmacHex'>
): CanonicalQuoteHmacInput {
  return {
    corridorId: payload.corridor.id,
    agreedFiatAmount: payload.agreedFiatAmount,
    horizonHours: payload.horizonHours,
    exchangeId: payload.exchangeQuote.exchangeId,
    exchangeName: payload.exchangeQuote.exchangeName,
    pairLabel: payload.exchangeQuote.pairLabel,
    baseSymbol: payload.exchangeQuote.baseSymbol,
    lastMidFiat: payload.exchangeQuote.lastMidFiat,
    effectiveBidFiatPerUsdc: payload.exchangeQuote.effectiveBidFiatPerUsdc,
    spreadPct: payload.exchangeQuote.spreadPct,
    depthDown2PctUsd: payload.exchangeQuote.depthDown2PctUsd,
    volume24hUsd: payload.exchangeQuote.volume24hUsd,
    usedReferenceFallback: payload.exchangeQuote.usedReferenceFallback,
    officialMidFiatPerUsdc: payload.referencePrices.officialMidFiatPerUsdc,
    usdcUsd: payload.referencePrices.usdcUsd,
    usdtUsd: payload.referencePrices.usdtUsd,
    cushionRatio: payload.breakdown.cushionRatio,
    cushionPct: payload.breakdown.cushionPct,
    baseUsdcMicro: payload.breakdown.baseUsdcMicro,
    cushionUsdcMicro: payload.breakdown.cushionUsdcMicro,
    totalLockedUsdcMicro: payload.breakdown.totalLockedUsdcMicro,
    protectedFloorRate: payload.breakdown.protectedFloorRate,
    exceedsHardCap: payload.liquidityGuard.exceedsHardCap,
    fetchedAt: payload.fetchedAt,
  };
}

/**
 * Verifies and returns a Step 1 quote snapshot if it carries a valid server HMAC signature,
 * matches `(corridorId, agreedFiatAmount, horizonHours)`, and is within the 30-second reuse window.
 */
export function tryResolveReusableStep1Quote(params: {
  candidate: unknown;
  corridorId: string;
  agreedFiatAmount: number;
  horizonHours: number;
  nowMs?: number;
  maxAgeMs?: number;
}): CorridorLiveQuotePayload | null {
  const { candidate, corridorId, agreedFiatAmount } = params;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }
  const snap = candidate as Partial<CorridorLiveQuotePayload>;
  if (
    !snap.corridor ||
    typeof snap.corridor.id !== 'string' ||
    !isValidCorridorId(snap.corridor.id) ||
    snap.corridor.id !== corridorId ||
    typeof snap.agreedFiatAmount !== 'number' ||
    !Number.isFinite(snap.agreedFiatAmount) ||
    Math.abs(snap.agreedFiatAmount - agreedFiatAmount) >= 1e-6 ||
    typeof snap.horizonHours !== 'number' ||
    !snap.exchangeQuote ||
    !snap.breakdown ||
    !snap.liquidityGuard ||
    !snap.referencePrices ||
    !snap.volatility ||
    typeof snap.fetchedAt !== 'number' ||
    !Number.isFinite(snap.fetchedAt) ||
    typeof snap.quoteHmacHex !== 'string'
  ) {
    return null;
  }

  const resolvedHorizon = [24, 72, 168].includes(Math.round(params.horizonHours))
    ? Math.round(params.horizonHours)
    : 168;
  if (snap.horizonHours !== resolvedHorizon) {
    return null;
  }

  const nowMs = params.nowMs ?? Date.now();
  const maxAgeMs = params.maxAgeMs ?? STEP1_QUOTE_REUSE_WINDOW_MS;
  const ageMs = nowMs - snap.fetchedAt;
  if (ageMs < -1_000 || ageMs > maxAgeMs) {
    return null;
  }

  if (
    !Number.isInteger(snap.breakdown.baseUsdcMicro) ||
    snap.breakdown.baseUsdcMicro <= 0 ||
    !Number.isInteger(snap.breakdown.cushionUsdcMicro) ||
    snap.breakdown.cushionUsdcMicro < 0 ||
    snap.breakdown.baseUsdcMicro + snap.breakdown.cushionUsdcMicro !==
      snap.breakdown.totalLockedUsdcMicro
  ) {
    return null;
  }

  const fullSnap = snap as CorridorLiveQuotePayload;
  const canonicalInput = toCanonicalQuoteHmacInput(fullSnap);
  if (!verifyCorridorQuoteHmac(canonicalInput, fullSnap.quoteHmacHex)) {
    return null;
  }

  // Re-attach canonical server corridor metadata so client cannot alter display strings/flags
  return {
    ...fullSnap,
    corridor: getCorridorById(corridorId),
  };
}

function getConfiguredProKey(): string | null {
  const raw = (
    process.env.COINGECKO_PRO_API_KEY ||
    process.env.COINGECKO_API_KEY ||
    ''
  ).trim();
  if (!raw || raw === 'your_coingecko_pro_api_key_here' || raw.length < 10) {
    return null;
  }
  return raw;
}

function getProBaseUrl(): string {
  return (process.env.COINGECKO_PRO_BASE_URL || 'https://pro-api.coingecko.com/api/v3').replace(
    /\/+$/,
    ''
  );
}

async function fetchJsonWithTimeout<T>(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 8_000
): Promise<{ data: T; status: number }> {
  const res = await resilientServerFetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...headers,
    },
    cache: 'no-store',
    timeoutMs,
    maxRetries: 0,
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from upstream`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return { data: (await res.json()) as T, status: res.status };
}

/**
 * Executes a standard CoinGecko v3 request via Analyst/Pro key when configured (with transient retry),
 * degrading seamlessly to the keyless CoinGecko v3 public API if absent or unauthorized.
 * Short-circuits 400 / 404 / 429 without retry amplification.
 */
async function fetchCoinGeckoV3<T>(
  pathWithQuery: string
): Promise<{ json: T; tier: 'coingecko_pro' | 'coingecko_public_fallback' }> {
  const proKey = getConfiguredProKey();
  const normalizedPath = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;

  if (proKey) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { data } = await fetchJsonWithTimeout<T>(`${getProBaseUrl()}${normalizedPath}`, {
          'x-cg-pro-api-key': proKey,
        });
        return { json: data, tier: 'coingecko_pro' };
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 404 || status === 400) throw err;
        if (status === 401 || status === 403 || status === 429) break;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data } = await fetchJsonWithTimeout<T>(`${PUBLIC_CG_BASE}${normalizedPath}`, {});
      return { json: data, tier: 'coingecko_public_fallback' };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 400 || status === 404 || status === 429) {
        throw err;
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      throw err;
    }
  }

  throw new Error('CoinGecko upstream unreachable');
}

/**
 * Executes a CoinGecko `/onchain` request via Analyst/Pro key when configured,
 * degrading seamlessly to `api.geckoterminal.com/api/v2` when running keyless.
 * Short-circuits 400 / 404 / 429 on `geckoterminal_public_v2` without retry amplification.
 */
async function fetchOnchainEndpoint<T>(
  onchainSubpath: string
): Promise<{ json: T; source: 'coingecko_pro_onchain' | 'geckoterminal_public_v2' }> {
  const proKey = getConfiguredProKey();
  const cleanSub = onchainSubpath.replace(/^\/+/, '');

  if (proKey) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { data } = await fetchJsonWithTimeout<T>(
          `${getProBaseUrl()}/onchain/${cleanSub}`,
          { 'x-cg-pro-api-key': proKey }
        );
        return { json: data, source: 'coingecko_pro_onchain' };
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 404 || status === 400) throw err;
        if (status === 401 || status === 403 || status === 429) break;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 250));
        }
      }
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data } = await fetchJsonWithTimeout<T>(
        `${GECKOTERMINAL_PUBLIC_BASE}/${cleanSub}`,
        { Accept: 'application/json;version=20230302' }
      );
      return { json: data, source: 'geckoterminal_public_v2' };
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 400 || status === 404 || status === 429) {
        throw err;
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      throw err;
    }
  }

  throw new Error('GeckoTerminal onchain endpoint unreachable');
}

/**
 * Parses CoinGecko `/onchain` / GeckoTerminal authority fields which return strings `"yes"` / `"no"`
 * (rather than booleans), as well as raw pubkeys or booleans.
 */
export function parseAuthorityField(raw: unknown): AuthorityFlag {
  if (raw === null || raw === undefined) return 'unknown';
  if (typeof raw === 'boolean') return raw ? 'enabled' : 'disabled';
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === 'no' || trimmed === 'false' || trimmed === 'none' || trimmed === 'null' || trimmed === '') {
      return 'disabled';
    }
    if (trimmed === 'yes' || trimmed === 'true' || trimmed.length >= 32) {
      return 'enabled';
    }
  }
  return 'unknown';
}

export function evaluateTokenSafetyVerdict(params: {
  mint: string;
  symbol: string;
  gtScore: number | null;
  topPoolReserveUsd: number | null;
  mintAuthority: AuthorityFlag;
  freezeAuthority: AuthorityFlag;
  requiredUsdAmount?: number;
}): {
  isRegulatedFiatStablecoin: boolean;
  verdict: 'safe' | 'caution' | 'high_risk';
  plainVerdictTitle: string;
  plainVerdictReason: string;
} {
  const {
    mint,
    symbol,
    gtScore,
    topPoolReserveUsd,
    mintAuthority,
    freezeAuthority,
    requiredUsdAmount = 250,
  } = params;

  const isRegulatedFiatStablecoin = REGULATED_ISSUER_MINTS.has(mint);

  if (mint === SOLANA_MAINNET_USDC_MINT) {
    return {
      isRegulatedFiatStablecoin: true,
      verdict: 'safe',
      plainVerdictTitle: 'Verified Settlement Asset (Circle Official USDC)',
      plainVerdictReason:
        'Native Solana SPL-USDC is backed 1:1 by regulated reserves, accepted across supported local exchanges, and needs zero pre-lock DEX swap.',
    };
  }

  if (!isRegulatedFiatStablecoin && freezeAuthority === 'enabled') {
    return {
      isRegulatedFiatStablecoin: false,
      verdict: 'high_risk',
      plainVerdictTitle: 'High Risk · Token Issuer Can Freeze Accounts',
      plainVerdictReason: `${symbol} has an active Freeze Authority on Solana without regulated stablecoin oversight. Locking or swapping it risks mid-escrow freeze.`,
    };
  }

  if (topPoolReserveUsd !== null && topPoolReserveUsd < Math.max(25_000, requiredUsdAmount * 20)) {
    return {
      isRegulatedFiatStablecoin,
      verdict: 'high_risk',
      plainVerdictTitle: 'High Risk · Too Little Solana Pool Liquidity',
      plainVerdictReason: `Top Solana DEX pool holds only $${Math.round(
        topPoolReserveUsd
      ).toLocaleString('en-US')} in reserves—converting to USDC for escrow would suffer heavy price impact.`,
    };
  }

  if (
    (!isRegulatedFiatStablecoin && mintAuthority === 'enabled') ||
    (gtScore !== null && gtScore < 65)
  ) {
    return {
      isRegulatedFiatStablecoin,
      verdict: 'caution',
      plainVerdictTitle: 'Caution · Convert to USDC Before Locking',
      plainVerdictReason:
        mintAuthority === 'enabled'
          ? `${symbol} still has an active Mint Authority. Convert to Solana USDC first so your escrow value stays protected.`
          : `${symbol} has a moderate GeckoTerminal trust score (${gtScore?.toFixed(0)}/100). Convert to Solana USDC before funding escrow.`,
    };
  }

  if (topPoolReserveUsd === null || gtScore === null) {
    return {
      isRegulatedFiatStablecoin,
      verdict: 'caution',
      plainVerdictTitle: 'Caution · Unverified Pool Depth or Security Metadata',
      plainVerdictReason:
        topPoolReserveUsd === null
          ? `Solana DEX pool reserve depth for ${symbol} could not be verified. Convert to Solana USDC first and check slippage before funding escrow.`
          : `On-chain trust score and security metadata for ${symbol} could not be verified. Convert to Solana USDC before locking escrow.`,
    };
  }

  const formattedReserveM = topPoolReserveUsd
    ? ` ($${(topPoolReserveUsd / 1_000_000).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}M top pool reserve)`
    : '';
  const freezeClause =
    freezeAuthority === 'disabled'
      ? ' and freeze authority disabled.'
      : ' with freeze authority status unverified.';

  return {
    isRegulatedFiatStablecoin,
    verdict: 'safe',
    plainVerdictTitle: isRegulatedFiatStablecoin
      ? `Verified Regulated Stablecoin (${symbol})`
      : `Liquid Solana Asset (${symbol}) · Ready for USDC Conversion`,
    plainVerdictReason: isRegulatedFiatStablecoin
      ? `${symbol} is an established regulated stablecoin on Solana. Note: ExactHold settles escrows in Solana USDC so exchanges like Bitso and Foxbit never reject the payout.`
      : `${symbol} has deep Solana DEX liquidity${formattedReserveM}${freezeClause}`,
  };
}

interface SimplePriceResponse {
  'usd-coin'?: Record<string, number>;
  tether?: Record<string, number>;
  solana?: Record<string, number>;
}

interface ExchangeTickersResponse {
  name?: string;
  tickers?: RawCoinGeckoTicker[];
}

interface MarketChartResponse {
  prices?: Array<[number, number]>;
}

export async function getReferencePrices(options?: { failClosed?: boolean }) {
  const failClosed = Boolean(options?.failClosed);
  return swrFetch({
    key: 'cg:simple:reference:v1',
    freshTtlMs: 45_000,
    staleTtlMs: 300_000,
    bypassStale: failClosed,
    allowExpiredOnError: !failClosed,
    fetcher: async () => {
      const path =
        '/simple/price?ids=usd-coin,tether,solana&vs_currencies=usd,brl,mxn,zar,idr,php,ngn&include_24hr_change=true&precision=full';
      const { json, tier } = await fetchCoinGeckoV3<SimplePriceResponse>(path);
      return { prices: json, tier };
    },
  });
}

export async function getExchangeTickers(
  exchangeId: string,
  options?: { failClosed?: boolean }
) {
  const failClosed = Boolean(options?.failClosed);
  return swrFetch({
    key: `cg:exchange:tickers:${exchangeId}:v1`,
    freshTtlMs: 45_000,
    staleTtlMs: 300_000,
    bypassStale: failClosed,
    allowExpiredOnError: !failClosed,
    fetcher: async () => {
      const path = `/exchanges/${encodeURIComponent(
        exchangeId
      )}/tickers?coin_ids=usd-coin,tether&depth=true`;
      const { json, tier } = await fetchCoinGeckoV3<ExchangeTickersResponse>(path);
      return {
        exchangeName: json.name ?? exchangeId,
        tickers: Array.isArray(json.tickers) ? json.tickers : [],
        tier,
      };
    },
  });
}

export async function getUsdcFiatHourlyHistory(
  fiatCode: SupportedFiatCode,
  options?: { failClosed?: boolean }
) {
  const failClosed = Boolean(options?.failClosed);
  const lowerFiat = fiatCode.toLowerCase();
  return swrFetch({
    key: `cg:marketchart:usdc:${lowerFiat}:30d:v1`,
    freshTtlMs: 300_000, // 5 min fresh TTL for 30-day hourly volatility series
    staleTtlMs: 1_800_000,
    bypassStale: failClosed,
    allowExpiredOnError: !failClosed,
    fetcher: async () => {
      const path = `/coins/usd-coin/market_chart?vs_currency=${encodeURIComponent(
        lowerFiat
      )}&days=30`;
      const { json, tier } = await fetchCoinGeckoV3<MarketChartResponse>(path);
      return {
        prices: Array.isArray(json.prices) ? json.prices : [],
        tier,
      };
    },
  });
}

export async function getLiveCorridorQuote(params: {
  corridorId: string;
  agreedFiatAmount?: number;
  horizonHours?: number;
  skipVolatilityHistory?: boolean;
  /** When true (transaction-signing routes), fails closed with HTTP 502 on transient non-404 upstream errors */
  failClosed?: boolean;
}): Promise<CorridorLiveQuotePayload> {
  const corridor = getCorridorById(params.corridorId);
  const failClosed = Boolean(params.failClosed);
  const agreedFiatAmount =
    typeof params.agreedFiatAmount === 'number' &&
    Number.isFinite(params.agreedFiatAmount) &&
    params.agreedFiatAmount > 0
      ? params.agreedFiatAmount
      : corridor.defaultFiatAmount;

  const horizonHours =
    typeof params.horizonHours === 'number' &&
    [24, 72, 168].includes(Math.round(params.horizonHours))
      ? Math.round(params.horizonHours)
      : 168;

  const fiatLower = corridor.fiatCode.toLowerCase();

  let refErr: unknown = null;
  let historyErr: unknown = null;
  let primaryExErr: unknown = null;

  const [refRes, initialHistoryRes, primaryExRes] = await Promise.all([
    getReferencePrices({ failClosed }).catch((err) => {
      refErr = err;
      return null;
    }),
    params.skipVolatilityHistory
      ? Promise.resolve(null)
      : getUsdcFiatHourlyHistory(corridor.fiatCode, { failClosed }).catch((err) => {
          historyErr = err;
          return null;
        }),
    getExchangeTickers(corridor.coingeckoExchangeId, { failClosed }).catch((err) => {
      primaryExErr = err;
      return null;
    }),
  ]);

  if (failClosed) {
    if (!refRes || refErr) {
      throw new UpstreamMarketDataError(
        'Live CoinGecko FX reference feed is temporarily rate-limited or unreachable. Please retry in a few seconds — no transaction was signed.'
      );
    }
    if (
      !params.skipVolatilityHistory &&
      (!initialHistoryRes || historyErr || initialHistoryRes.data.prices.length < 2)
    ) {
      throw new UpstreamMarketDataError(
        `Live CoinGecko 30-day ${corridor.fiatCode} volatility feed is temporarily rate-limited or unreachable. Please retry in a few seconds — no transaction was signed.`
      );
    }
  }

  const historyRes =
    initialHistoryRes ??
    (!refRes && !primaryExRes
      ? await getUsdcFiatHourlyHistory(corridor.fiatCode).catch(() => null)
      : null);

  if (!refRes && !historyRes && !primaryExRes) {
    throw new UpstreamMarketDataError(
      'CoinGecko market data endpoints are temporarily unreachable.'
    );
  }

  const usdcMap = refRes?.data.prices['usd-coin'] ?? {};
  const usdtMap = refRes?.data.prices.tether ?? {};
  const solMap = refRes?.data.prices.solana ?? {};

  const usdcUsd = usdcMap.usd ?? 1;
  const usdtUsd = usdtMap.usd ?? 1;
  const solUsd =
    typeof solMap.usd === 'number' && Number.isFinite(solMap.usd) ? solMap.usd : null;

  const historyPrices = historyRes?.data.prices ?? [];
  const latestHistoryRate =
    historyPrices.length > 0 ? historyPrices[historyPrices.length - 1]?.[1] : undefined;

  const provisionalMid =
    typeof usdcMap[fiatLower] === 'number' && usdcMap[fiatLower] > 0
      ? usdcMap[fiatLower]
      : typeof latestHistoryRate === 'number' && latestHistoryRate > 0
      ? latestHistoryRate
      : 0;

  if (failClosed && !(typeof usdcMap[fiatLower] === 'number' && usdcMap[fiatLower] > 0)) {
    throw new UpstreamMarketDataError(
      `CoinGecko live USDC/${corridor.fiatCode} reference rate was missing in upstream response. No transaction was signed.`
    );
  }

  const raw24hChange = usdcMap[`${fiatLower}_24h_change`];
  const fiat24hChangePct =
    typeof raw24hChange === 'number' && Number.isFinite(raw24hChange)
      ? Number(raw24hChange.toFixed(2))
      : null;

  let exchangeQuote = selectCleanExchangeTicker({
    tickers: primaryExRes?.data.tickers ?? [],
    fiatCode: corridor.fiatCode,
    preferredBase: corridor.preferredTickerBase,
    exchangeId: corridor.coingeckoExchangeId,
    exchangeName: corridor.exchangeName,
    officialMidFiatPerUsdc: provisionalMid,
    usdcUsdPrice: usdcUsd,
    usdtUsdPrice: usdtUsd,
  });

  // If primary exchange had zero active tickers and corridor defines a secondary exchange in the same country, try it
  let fallbackExErr: unknown = null;
  let fallbackServedExpired = false;
  if (exchangeQuote.usedReferenceFallback && corridor.fallbackExchangeId) {
    const fallbackExRes = await getExchangeTickers(corridor.fallbackExchangeId, {
      failClosed,
    }).catch((err) => {
      fallbackExErr = err;
      return null;
    });
    fallbackServedExpired = Boolean(fallbackExRes?.servedExpiredOnError);
    if (fallbackExRes && fallbackExRes.data.tickers.length > 0) {
      exchangeQuote = selectCleanExchangeTicker({
        tickers: fallbackExRes.data.tickers,
        fiatCode: corridor.fiatCode,
        preferredBase: corridor.preferredTickerBase,
        exchangeId: corridor.fallbackExchangeId,
        exchangeName: `${corridor.exchangeName} (via ${fallbackExRes.data.exchangeName} book)`,
        officialMidFiatPerUsdc: provisionalMid,
        usdcUsdPrice: usdcUsd,
        usdtUsdPrice: usdtUsd,
      });
    } else if (
      failClosed &&
      fallbackExErr &&
      (fallbackExErr as { status?: number })?.status !== 404
    ) {
      throw new UpstreamMarketDataError(
        `Live CoinGecko orderbook feed for ${corridor.exchangeName} is temporarily rate-limited or unreachable. Please retry in a few seconds — no transaction was signed.`
      );
    }
  }

  // In failClosed mode, never silently degrade to synthetic reference fallback when the venue tickers endpoint threw a non-404 error
  if (
    failClosed &&
    primaryExErr &&
    (primaryExErr as { status?: number })?.status !== 404 &&
    exchangeQuote.usedReferenceFallback
  ) {
    throw new UpstreamMarketDataError(
      `Live CoinGecko orderbook feed for ${corridor.exchangeName} is temporarily rate-limited or unreachable. Please retry in a few seconds — no transaction was signed.`
    );
  }

  const officialMidFiatPerUsdc =
    provisionalMid > 0
      ? provisionalMid
      : !exchangeQuote.usedReferenceFallback && exchangeQuote.lastMidFiat > 0
      ? exchangeQuote.lastMidFiat
      : 0;

  if (officialMidFiatPerUsdc <= 0) {
    throw new Error(`Unable to resolve live CoinGecko ${corridor.fiatCode} market rate.`);
  }

  const volatility = computeTwoSidedFxCushion({
    hourlyPrices:
      historyPrices.length > 0 ? historyPrices : [[Date.now(), officialMidFiatPerUsdc]],
    horizonHours,
    spreadPct: exchangeQuote.spreadPct,
  });

  const breakdown = computeLockBreakdown({
    agreedFiatAmount,
    lockBidRate: exchangeQuote.effectiveBidFiatPerUsdc,
    officialMidRate: officialMidFiatPerUsdc,
    cushionRatio: volatility.recommendedCushionRatio,
  });

  const liquidityGuard = evaluateOrderbookLiquidityGuard({
    agreedFiatAmount,
    baseUsdcMicro: breakdown.baseUsdcMicro,
    totalLockedUsdcMicro: breakdown.totalLockedUsdcMicro,
    lockBidRate: exchangeQuote.effectiveBidFiatPerUsdc,
    corridor,
    exchangeQuote,
  });

  const resolvedTier =
    refRes?.data.tier ??
    primaryExRes?.data.tier ??
    historyRes?.data.tier ??
    (getConfiguredProKey() ? 'coingecko_pro' : 'coingecko_public_fallback');

  const fetchedAt = Date.now();
  const basePayload: CorridorLiveQuotePayload = {
    corridor,
    agreedFiatAmount,
    horizonHours,
    exchangeQuote,
    volatility,
    breakdown,
    liquidityGuard,
    referencePrices: {
      usdcUsd,
      usdtUsd,
      solUsd,
      officialMidFiatPerUsdc,
      fiat24hChangePct,
    },
    apiTierUsed: resolvedTier,
    cacheStatus:
      primaryExRes?.cacheStatus ?? refRes?.cacheStatus ?? historyRes?.cacheStatus ?? 'MISS',
    fetchedAt,
  };

  const eligibleForSigning =
    Boolean(refRes && !refErr && !refRes.servedExpiredOnError) &&
    typeof usdcMap[fiatLower] === 'number' &&
    usdcMap[fiatLower] > 0 &&
    !params.skipVolatilityHistory &&
    Boolean(
      initialHistoryRes &&
        !historyErr &&
        !initialHistoryRes.servedExpiredOnError &&
        initialHistoryRes.data.prices.length >= 2
    ) &&
    !primaryExRes?.servedExpiredOnError &&
    !fallbackServedExpired &&
    !(
      primaryExErr &&
      (primaryExErr as { status?: number })?.status !== 404 &&
      exchangeQuote.usedReferenceFallback
    ) &&
    !(
      fallbackExErr &&
      (fallbackExErr as { status?: number })?.status !== 404 &&
      exchangeQuote.usedReferenceFallback
    );

  if (eligibleForSigning) {
    basePayload.quoteHmacHex = signCorridorQuoteHmac(toCanonicalQuoteHmacInput(basePayload));
  }

  return basePayload;
}

interface OnchainTokenInfoResp {
  data?: {
    attributes?: {
      address?: string;
      name?: string;
      symbol?: string;
      image_url?: string | null;
      gt_score?: number | null;
      holders?: { count?: number | null } | null;
      mint_authority?: unknown;
      freeze_authority?: unknown;
    };
  };
}

interface OnchainTokenMarketResp {
  data?: {
    attributes?: {
      name?: string;
      symbol?: string;
      image_url?: string | null;
      price_usd?: string | null;
      total_reserve_in_usd?: string | null;
      volume_usd?: { h24?: string | null } | null;
    };
  };
  included?: Array<{
    type?: string;
    attributes?: {
      reserve_in_usd?: string | null;
    };
  }>;
}

interface OnchainSimplePriceResp {
  data?: {
    attributes?: {
      token_prices?: Record<string, string>;
    };
  };
}

export async function inspectSolanaFundingToken(params: {
  mint: string;
  requiredUsdAmount?: number;
}): Promise<FundingTokenSafetyReport> {
  const cleanMint = params.mint.trim();
  const requiredUsdAmount = params.requiredUsdAmount ?? 250;

  const { data } = await swrFetch({
    key: `cg:onchain:solana:token:${cleanMint}:v1`,
    freshTtlMs: 300_000,
    staleTtlMs: 900_000,
    allowExpiredOnError: false,
    fetcher: async () => {
      let infoNotFound = false;
      let marketNotFound = false;

      const handleSubRequestError = (
        err: unknown,
        markNotFound: () => void,
        endpointLabel: string
      ): null => {
        const status = (err as { status?: number })?.status;
        if (status === 404) {
          markNotFound();
          return null;
        }
        const statusHint = status === 429 ? 'rate-limited (HTTP 429)' : 'temporarily unavailable';
        throw new UpstreamMarketDataError(
          `On-chain token ${endpointLabel} feed is ${statusHint}. Please wait a moment and retry.`,
          502
        );
      };

      // 1) Fetch token security info first (warms keep-alive socket and short-circuits immediately on 429)
      const infoRes = await fetchOnchainEndpoint<OnchainTokenInfoResp>(
        `networks/solana/tokens/${encodeURIComponent(cleanMint)}/info`
      ).catch((err) =>
        handleSubRequestError(err, () => {
          infoNotFound = true;
        }, 'security metadata')
      );

      // 2) Fetch token market + top_pools (which already includes price_usd on both Pro /onchain and GeckoTerminal v2)
      const marketRes = await fetchOnchainEndpoint<OnchainTokenMarketResp>(
        `networks/solana/tokens/${encodeURIComponent(cleanMint)}?include=top_pools`
      ).catch((err) =>
        handleSubRequestError(err, () => {
          marketNotFound = true;
        }, 'pool liquidity')
      );

      const infoAttr = infoRes?.json.data?.attributes ?? {};
      const mktAttr = marketRes?.json.data?.attributes ?? {};
      const mktPriceNum = mktAttr.price_usd ? Number(mktAttr.price_usd) : NaN;
      const hasMarketPrice = Number.isFinite(mktPriceNum) && mktPriceNum > 0;

      // 3) Skip redundant 3rd simple/token_price call whenever top_pools already returned price_usd,
      //    when mint is Circle USDC (backed by reference price), or when both endpoints returned 404.
      let simplePriceRes: {
        json: OnchainSimplePriceResp;
        source: 'coingecko_pro_onchain' | 'geckoterminal_public_v2';
      } | null = null;
      if (
        !hasMarketPrice &&
        cleanMint !== SOLANA_MAINNET_USDC_MINT &&
        !(infoNotFound && marketNotFound)
      ) {
        simplePriceRes = await fetchOnchainEndpoint<OnchainSimplePriceResp>(
          `simple/networks/solana/token_price/${encodeURIComponent(cleanMint)}`
        ).catch((err) =>
          handleSubRequestError(err, () => undefined, 'spot price')
        );
      }

      const simplePriceStr =
        mktAttr.price_usd ?? simplePriceRes?.json.data?.attributes?.token_prices?.[cleanMint];

      if (!infoRes && !marketRes && !simplePriceStr) {
        return {
          mint: cleanMint,
          symbol: 'UNKNOWN',
          name: 'Unindexed Solana Token',
          imageUrl: null,
          priceUsd: null,
          gtScore: 0,
          holdersCount: null,
          topPoolReserveUsd: 0,
          volume24hUsd: 0,
          mintAuthority: 'unknown' as AuthorityFlag,
          freezeAuthority: 'unknown' as AuthorityFlag,
          dataSource: (getConfiguredProKey()
            ? 'coingecko_pro_onchain'
            : 'geckoterminal_public_v2') as 'coingecko_pro_onchain' | 'geckoterminal_public_v2',
        };
      }

      const parsedPrice = simplePriceStr ? Number(simplePriceStr) : NaN;
      let priceUsd = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : null;
      if (priceUsd === null && cleanMint === SOLANA_MAINNET_USDC_MINT) {
        const ref = await getReferencePrices().catch(() => null);
        priceUsd = ref?.data.prices['usd-coin']?.usd ?? 1.0;
      }

      let topPoolReserveUsd: number | null = null;
      if (Array.isArray(marketRes?.json.included) && marketRes.json.included.length > 0) {
        const reserves = marketRes.json.included
          .map((inc) => Number(inc.attributes?.reserve_in_usd ?? NaN))
          .filter((n) => Number.isFinite(n) && n >= 0);
        if (reserves.length > 0) {
          topPoolReserveUsd = Math.max(...reserves);
        }
      }
      if (topPoolReserveUsd === null && mktAttr.total_reserve_in_usd) {
        const totalRes = Number(mktAttr.total_reserve_in_usd);
        if (Number.isFinite(totalRes) && totalRes >= 0) {
          topPoolReserveUsd = totalRes;
        }
      }

      const vol24h = mktAttr.volume_usd?.h24 ? Number(mktAttr.volume_usd.h24) : NaN;
      const volume24hUsd = Number.isFinite(vol24h) ? vol24h : null;

      const gtScore =
        typeof infoAttr.gt_score === 'number' && Number.isFinite(infoAttr.gt_score)
          ? Number(infoAttr.gt_score.toFixed(1))
          : null;

      const holdersCount =
        typeof infoAttr.holders?.count === 'number' && Number.isFinite(infoAttr.holders.count)
          ? infoAttr.holders.count
          : null;

      const mintAuthority = parseAuthorityField(infoAttr.mint_authority);
      const freezeAuthority = parseAuthorityField(infoAttr.freeze_authority);
      const symbol = infoAttr.symbol || mktAttr.symbol || 'SPL';
      const name = infoAttr.name || mktAttr.name || 'Solana Token';
      const imageUrl = infoAttr.image_url || mktAttr.image_url || null;

      const resolvedSource =
        infoRes?.source ??
        marketRes?.source ??
        simplePriceRes?.source ??
        (getConfiguredProKey() ? 'coingecko_pro_onchain' : 'geckoterminal_public_v2');

      return {
        mint: cleanMint,
        symbol,
        name,
        imageUrl,
        priceUsd,
        gtScore,
        holdersCount,
        topPoolReserveUsd,
        volume24hUsd,
        mintAuthority,
        freezeAuthority,
        dataSource: resolvedSource,
      };
    },
  });

  const evaluation = evaluateTokenSafetyVerdict({
    mint: data.mint,
    symbol: data.symbol,
    gtScore: data.gtScore,
    topPoolReserveUsd: data.topPoolReserveUsd,
    mintAuthority: data.mintAuthority,
    freezeAuthority: data.freezeAuthority,
    requiredUsdAmount,
  });

  return {
    ...data,
    ...evaluation,
    fetchedAt: Date.now(),
  };
}
