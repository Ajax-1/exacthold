import { NextRequest, NextResponse } from 'next/server';
import { getLiveCorridorQuote, UpstreamMarketDataError } from '@/lib/server/coingecko';
import {
  computeSettlementSplit,
  computeShiftedSettlementBidRate,
} from '@/lib/math/escrowMath';
import {
  abortDemoDealSettlement,
  beginDemoDealSettlement,
  EscrowValidationError,
  executeInstantDemoRelease,
  getCachedLatestBlockhash,
  getDevnetConnection,
  markDemoDealSettled,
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
    const ticket = body.ticket as SignedEscrowTicket;
    const rawShiftPct =
      typeof body.scenarioRateShiftPct === 'number' && Number.isFinite(body.scenarioRateShiftPct)
        ? body.scenarioRateShiftPct
        : 0;

    const verifiedPayload = verifyEscrowTicket(ticket);
    if (verifiedPayload.executionMode === 'wallet_connected' || !verifiedPayload.encryptedDemoSecrets) {
      return NextResponse.json(
        { error: 'Ticket is not an Instant Demo escrow ticket.' },
        { status: 400 }
      );
    }
    beginDemoDealSettlement(verifiedPayload.dealId);

    try {
      // Fetch live CoinGecko cash-out bid AND pre-warm Solana blockhash + simulation fee-payer in parallel
      const [liveQuote, prewarmedMainnet, prewarmedDevnetBlockhash] = await Promise.all([
        getLiveCorridorQuote({
          corridorId: verifiedPayload.corridorId,
          agreedFiatAmount: verifiedPayload.agreedFiatAmount,
          horizonHours: verifiedPayload.horizonHours,
          skipVolatilityHistory: true,
          failClosed: true,
        }),
        verifiedPayload.executionMode === 'mainnet_bpf_verified'
          ? prewarmMainnetBpfContext().catch(() => null)
          : Promise.resolve(null),
        verifiedPayload.executionMode === 'devnet_live_broadcast'
          ? getCachedLatestBlockhash(getDevnetConnection(), 'devnet').catch(() => null)
          : Promise.resolve(null),
      ]);

      const liveSpotBidRate = liveQuote.exchangeQuote.effectiveBidFiatPerUsdc;
      // Positive scenarioRateShiftPct = local currency strengthened by X% (fewer fiat per USDC)
      const { settlementBidRate, isStressReplay, clampedShiftPct } =
        computeShiftedSettlementBidRate(liveSpotBidRate, rawShiftPct);

      const split = computeSettlementSplit({
        agreedFiatAmount: verifiedPayload.agreedFiatAmount,
        lockBidRate: verifiedPayload.lockBidRate,
        settlementBidRate,
        baseUsdcMicro: verifiedPayload.baseUsdcMicro,
        cushionUsdcMicro: verifiedPayload.cushionUsdcMicro,
      });

      const { receipt } = await executeInstantDemoRelease({
        ticket,
        settlementBidRate,
        sellerPayoutUsdcMicro: split.sellerPayoutUsdcMicro,
        buyerRefundUsdcMicro: split.buyerRefundUsdcMicro,
        capTriggered: split.capTriggered,
        prewarmedMainnet,
        prewarmedDevnetBlockhash,
      });
      markDemoDealSettled(verifiedPayload.dealId);

      return NextResponse.json({
        resolution: 'release',
        split,
        receipt,
        liveSpotBidRate,
        settlementBidRate,
        isStressReplay,
        scenarioRateShiftPct: clampedShiftPct,
        settledAt: Date.now(),
      });
    } catch (innerErr) {
      abortDemoDealSettlement(verifiedPayload.dealId);
      throw innerErr;
    }
  } catch (err) {
    if (err instanceof EscrowValidationError || err instanceof UpstreamMarketDataError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    const message =
      err instanceof Error ? err.message : 'Instant Demo settlement release failed.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
