import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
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
  EscrowValidationError,
  executeInstantDemoLock,
  prewarmMainnetBpfContext,
  SignedEscrowTicket,
  verifyEscrowTicket,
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
    if (body.replayTicket !== undefined && body.replayTicket !== null) {
      const prev = verifyEscrowTicket(body.replayTicket as SignedEscrowTicket);
      if (prev.executionMode === 'wallet_connected' || !isValidCorridorId(prev.corridorId)) {
        return NextResponse.json(
          { error: 'Ticket is not a valid Instant Demo escrow ticket for replay.' },
          { status: 400 }
        );
      }
      const replayCorridor = getCorridorById(prev.corridorId);
      const replayBoundsErr = validateLocalFiatInput(prev.agreedFiatAmount, replayCorridor);
      if (replayBoundsErr) {
        return NextResponse.json({ error: replayBoundsErr }, { status: 400 });
      }
      const replayMinErr = validateQuoteLockMinimum({
        agreedFiatAmount: prev.agreedFiatAmount,
        baseUsdcMicro: prev.baseUsdcMicro,
        totalLockedUsdcMicro: prev.totalLockedUsdcMicro,
        lockBidRate: prev.lockBidRate,
        corridor: replayCorridor,
      });
      if (replayMinErr) {
        return NextResponse.json({ error: replayMinErr }, { status: 400 });
      }

      let replayDealId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
      while (replayDealId === prev.dealId) {
        replayDealId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
      }

      const prewarmedMainnet = await prewarmMainnetBpfContext().catch(() => null);
      const { ticket, receipt } = await executeInstantDemoLock({
        dealId: replayDealId,
        dealTitle: prev.dealTitle,
        corridorId: prev.corridorId,
        exchangeId: prev.exchangeId,
        exchangeName: prev.exchangeName,
        fiatCode: prev.fiatCode,
        fiatSymbol: prev.fiatSymbol,
        fiatDecimals: prev.fiatDecimals,
        agreedFiatAmount: prev.agreedFiatAmount,
        horizonHours: prev.horizonHours,
        lockBidRate: prev.lockBidRate,
        officialMidRateAtLock: prev.officialMidRateAtLock,
        protectedFloorRate: prev.protectedFloorRate,
        cushionPct: prev.cushionPct,
        baseUsdcMicro: prev.baseUsdcMicro,
        cushionUsdcMicro: prev.cushionUsdcMicro,
        totalLockedUsdcMicro: prev.totalLockedUsdcMicro,
        prewarmedMainnet,
      });

      const verifiedReplayQuote = tryResolveReusableStep1Quote({
        candidate: body.quoteSnapshot,
        corridorId: prev.corridorId,
        agreedFiatAmount: prev.agreedFiatAmount,
        horizonHours: prev.horizonHours,
        maxAgeMs: 24 * 3_600_000,
      });

      return NextResponse.json({
        ticket,
        receipt,
        quoteSnapshot: verifiedReplayQuote,
        replayedFromDealId: prev.dealId,
      });
    }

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
    const allowSelfCustodyOverride = body.allowSelfCustodyOverride === true;

    const corridor = getCorridorById(corridorId);
    const boundsError = validateLocalFiatInput(agreedFiatAmount, corridor);
    if (boundsError) {
      return NextResponse.json({ error: boundsError }, { status: 400 });
    }

    if (corridor.blocksDirectExchangeDeposit && !allowSelfCustodyOverride) {
      return NextResponse.json(
        {
          error: `Safety Intercept: Direct Solana deposits to ${corridor.exchangeName} are blocked (${corridor.badgeTitle}). Switch destination to Seller's Self-Custody Wallet first.`,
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

    const [liveQuote, prewarmedMainnet] = await Promise.all([
      reusableQuote
        ? Promise.resolve(reusableQuote)
        : getLiveCorridorQuote({
            corridorId,
            agreedFiatAmount,
            horizonHours,
            failClosed: true,
          }),
      prewarmMainnetBpfContext().catch(() => null),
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

    const { ticket, receipt } = await executeInstantDemoLock({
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
      prewarmedMainnet,
    });

    return NextResponse.json({
      ticket,
      receipt,
      quoteSnapshot: liveQuote,
      reusedStep1Quote: Boolean(reusableQuote),
    });
  } catch (err) {
    if (err instanceof EscrowValidationError || err instanceof UpstreamMarketDataError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    const message =
      err instanceof Error ? err.message : 'Instant Demo lock failed.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
