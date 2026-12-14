import { NextRequest, NextResponse } from 'next/server';
import { getLiveCorridorQuote, UpstreamMarketDataError } from '@/lib/server/coingecko';
import { computeSettlementSplit, microToUsdc } from '@/lib/math/escrowMath';
import {
  assertMainnetWalletEscrowEnabled,
  EscrowValidationError,
  getDevnetConnection,
  getFreshWalletBlockhash,
  getMainnetConnection,
  prepareConnectedWalletRelease,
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
    const ticket = body.ticket as SignedEscrowTicket;
    const verifiedPayload = verifyEscrowTicket(ticket);
    if (verifiedPayload.executionMode !== 'wallet_connected') {
      return NextResponse.json(
        { error: 'Ticket is not a connected-wallet escrow ticket.' },
        { status: 400 }
      );
    }
    if (verifiedPayload.cluster === 'mainnet-beta') {
      assertMainnetWalletEscrowEnabled();
    }

    const conn =
      verifiedPayload.cluster === 'devnet' ? getDevnetConnection() : getMainnetConnection();

    const [liveQuote, prewarmedBlockhash] = await Promise.all([
      getLiveCorridorQuote({
        corridorId: verifiedPayload.corridorId,
        agreedFiatAmount: verifiedPayload.agreedFiatAmount,
        horizonHours: verifiedPayload.horizonHours,
        skipVolatilityHistory: true,
        failClosed: true,
      }),
      getFreshWalletBlockhash(conn, verifiedPayload.cluster).catch(() => null),
    ]);

    const settlementBidRate = liveQuote.exchangeQuote.effectiveBidFiatPerUsdc;
    const baseSplit = computeSettlementSplit({
      agreedFiatAmount: verifiedPayload.agreedFiatAmount,
      lockBidRate: verifiedPayload.lockBidRate,
      settlementBidRate,
      baseUsdcMicro: verifiedPayload.baseUsdcMicro,
      cushionUsdcMicro: verifiedPayload.cushionUsdcMicro,
    });

    const prepared = await prepareConnectedWalletRelease({
      ticket,
      settlementBidRate,
      sellerPayoutUsdcMicro: baseSplit.sellerPayoutUsdcMicro,
      buyerRefundUsdcMicro: baseSplit.buyerRefundUsdcMicro,
      capTriggered: baseSplit.capTriggered,
      prewarmedBlockhash,
      requireOnChainVault: true,
    });

    const split =
      prepared.dustSweptUsdcMicro > 0
        ? {
            ...baseSplit,
            totalLockedUsdcMicro: prepared.onChainVaultUsdcMicro,
            sellerPayoutUsdcMicro: prepared.sellerPayoutUsdcMicro,
            buyerRefundUsdcMicro: prepared.buyerRefundUsdcMicro,
            sellerPayoutUsdc: microToUsdc(prepared.sellerPayoutUsdcMicro),
            buyerRefundUsdc: microToUsdc(prepared.buyerRefundUsdcMicro),
          }
        : baseSplit;

    return NextResponse.json({
      resolution: 'release',
      ...prepared,
      split,
      liveSpotBidRate: settlementBidRate,
      settlementBidRate,
    });
  } catch (err) {
    if (err instanceof EscrowValidationError || err instanceof UpstreamMarketDataError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    const message =
      err instanceof Error ? err.message : 'Failed to prepare wallet release co-signature.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
