import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { PublicKey } from '@solana/web3.js';
import {
  getLiveCorridorQuote,
  tryResolveReusableStep1Quote,
  UpstreamMarketDataError,
} from '@/lib/server/coingecko';
import { getCorridorById, isValidCorridorId } from '@/lib/corridors/registry';
import {
  parseFormattedFiatInput,
  validateLocalFiatInput,
  validateQuoteLockMinimum,
} from '@/lib/math/escrowMath';
import {
  assertMainnetWalletEscrowEnabled,
  EscrowValidationError,
  getDevnetConnection,
  getFreshWalletBlockhash,
  getMainnetConnection,
  prepareConnectedWalletLock,
} from '@/lib/server/solanaEscrowServer';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json(
        { error: 'Request body must be a valid JSON object.' },
        { status: 400 }
      );
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { error: 'Malformed JSON request body.' },
      { status: 400 }
    );
  }

  try {
    const corridorId =
      typeof body.corridorId === 'string' && body.corridorId.trim()
        ? body.corridorId.trim()
        : 'foxbit-brl';

    if (!isValidCorridorId(corridorId)) {
      return NextResponse.json(
        { error: `Unsupported payout corridor "${corridorId}".` },
        { status: 400 }
      );
    }

    const rawAmount = body.agreedFiatAmount;
    const agreedFiatAmount =
      typeof rawAmount === 'number'
        ? rawAmount
        : typeof rawAmount === 'string' && rawAmount.trim() !== ''
        ? (() => {
            const p = parseFormattedFiatInput(rawAmount);
            return p.isMalformed ? NaN : p.numericValue;
          })()
        : NaN;

    const rawHorizon = body.horizonHours;
    const horizonHours =
      typeof rawHorizon === 'number' || typeof rawHorizon === 'string'
        ? Number(rawHorizon)
        : 168;

    const dealTitle =
      typeof body.dealTitle === 'string'
        ? body.dealTitle.trim().slice(0, 80)
        : 'Protected Local-Currency Payment';
    const cluster = body.cluster === 'devnet' ? 'devnet' : 'mainnet-beta';
    if (cluster === 'mainnet-beta') {
      assertMainnetWalletEscrowEnabled();
    }
    const allowSelfCustodyOverride = body.allowSelfCustodyOverride === true;

    let buyerPubkey: string;
    let sellerPubkey: string;
    try {
      buyerPubkey = new PublicKey(
        typeof body.buyerPubkey === 'string' ? body.buyerPubkey.trim() : ''
      ).toBase58();
      sellerPubkey = new PublicKey(
        typeof body.sellerPubkey === 'string' ? body.sellerPubkey.trim() : ''
      ).toBase58();
    } catch {
      return NextResponse.json(
        { error: 'Please provide valid Solana Buyer and Seller wallet addresses.' },
        { status: 400 }
      );
    }

    if (buyerPubkey === sellerPubkey) {
      return NextResponse.json(
        {
          error:
            'Buyer and Seller Solana wallet addresses must be distinct for a 2-of-3 escrow.',
        },
        { status: 400 }
      );
    }

    const corridor = getCorridorById(corridorId);
    const boundsError = validateLocalFiatInput(agreedFiatAmount, corridor);
    if (boundsError) {
      return NextResponse.json({ error: boundsError }, { status: 400 });
    }

    if (corridor.blocksDirectExchangeDeposit && !allowSelfCustodyOverride) {
      return NextResponse.json(
        {
          error: `Safety Intercept: Direct Solana deposits to ${corridor.exchangeName} are blocked. Confirm Seller Self-Custody Wallet override first.`,
        },
        { status: 400 }
      );
    }

    const reusableQuote = tryResolveReusableStep1Quote({
      candidate: body.quoteSnapshot,
      corridorId,
      agreedFiatAmount,
      horizonHours,
    });

    const conn = cluster === 'devnet' ? getDevnetConnection() : getMainnetConnection();
    const [liveQuote, prewarmedBlockhash] = await Promise.all([
      reusableQuote
        ? Promise.resolve(reusableQuote)
        : getLiveCorridorQuote({
            corridorId,
            agreedFiatAmount,
            horizonHours,
            failClosed: true,
          }),
      getFreshWalletBlockhash(conn, cluster).catch(() => null),
    ]);

    const minLockError = validateQuoteLockMinimum({
      agreedFiatAmount: liveQuote.agreedFiatAmount,
      baseUsdcMicro: liveQuote.breakdown.baseUsdcMicro,
      totalLockedUsdcMicro: liveQuote.breakdown.totalLockedUsdcMicro,
      lockBidRate: liveQuote.exchangeQuote.effectiveBidFiatPerUsdc,
      corridor: liveQuote.corridor,
      exchangeQuote: liveQuote.exchangeQuote,
    });
    if (minLockError) {
      return NextResponse.json({ error: minLockError }, { status: 400 });
    }

    const dealId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

    const prepared = await prepareConnectedWalletLock({
      buyerPubkey,
      sellerPubkey,
      cluster,
      dealId,
      dealTitle: dealTitle || liveQuote.corridor.sampleDealTitle,
      corridorId: liveQuote.corridor.id,
      exchangeId: liveQuote.exchangeQuote.exchangeId,
      exchangeName: allowSelfCustodyOverride
        ? `${liveQuote.corridor.countryName} Self-Custody Wallet (${liveQuote.corridor.fiatCode})`
        : liveQuote.corridor.exchangeName,
      fiatCode: liveQuote.corridor.fiatCode,
      fiatSymbol: liveQuote.corridor.fiatSymbol,
      fiatDecimals: liveQuote.corridor.fiatDecimals,
      agreedFiatAmount: liveQuote.agreedFiatAmount,
      horizonHours: liveQuote.horizonHours,
      lockBidRate: liveQuote.exchangeQuote.effectiveBidFiatPerUsdc,
      officialMidRateAtLock: liveQuote.referencePrices.officialMidFiatPerUsdc,
      protectedFloorRate: liveQuote.breakdown.protectedFloorRate,
      cushionPct: liveQuote.breakdown.cushionPct,
      baseUsdcMicro: liveQuote.breakdown.baseUsdcMicro,
      cushionUsdcMicro: liveQuote.breakdown.cushionUsdcMicro,
      totalLockedUsdcMicro: liveQuote.breakdown.totalLockedUsdcMicro,
      prewarmedBlockhash,
    });

    return NextResponse.json({
      ...prepared,
      quoteSnapshot: liveQuote,
      reusedStep1Quote: Boolean(reusableQuote),
    });
  } catch (err) {
    if (err instanceof EscrowValidationError || err instanceof UpstreamMarketDataError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    const message =
      err instanceof Error ? err.message : 'Failed to prepare wallet lock transaction.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
