import { NextRequest, NextResponse } from 'next/server';
import { computeFullRefundSplit } from '@/lib/math/escrowMath';
import {
  abortDemoDealSettlement,
  beginDemoDealSettlement,
  EscrowValidationError,
  executeInstantDemoRefund,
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
    const fastForwardExpiry = body.fastForwardExpiry === true;

    const verifiedPayload = verifyEscrowTicket(ticket);
    if (
      verifiedPayload.executionMode === 'wallet_connected' ||
      !verifiedPayload.encryptedDemoSecrets
    ) {
      return NextResponse.json(
        { error: 'Ticket is not an Instant Demo escrow ticket.' },
        { status: 400 }
      );
    }
    beginDemoDealSettlement(verifiedPayload.dealId);

    try {
      const [prewarmedMainnet, prewarmedDevnetBlockhash] = await Promise.all([
        verifiedPayload.executionMode === 'mainnet_bpf_verified'
          ? prewarmMainnetBpfContext().catch(() => null)
          : Promise.resolve(null),
        verifiedPayload.executionMode === 'devnet_live_broadcast'
          ? getCachedLatestBlockhash(getDevnetConnection(), 'devnet').catch(() => null)
          : Promise.resolve(null),
      ]);

      const split = computeFullRefundSplit({
        agreedFiatAmount: verifiedPayload.agreedFiatAmount,
        lockBidRate: verifiedPayload.lockBidRate,
        baseUsdcMicro: verifiedPayload.baseUsdcMicro,
        cushionUsdcMicro: verifiedPayload.cushionUsdcMicro,
      });

      const { receipt, fastForwardedExpiry, expiresAtMs } = await executeInstantDemoRefund({
        ticket,
        fastForwardExpiry,
        prewarmedMainnet,
        prewarmedDevnetBlockhash,
      });
      markDemoDealSettled(verifiedPayload.dealId);

      return NextResponse.json({
        resolution: 'refund',
        split,
        receipt,
        liveSpotBidRate: verifiedPayload.lockBidRate,
        settlementBidRate: verifiedPayload.lockBidRate,
        isStressReplay: false,
        scenarioRateShiftPct: 0,
        fastForwardedExpiry,
        expiresAtMs,
        settledAt: Date.now(),
      });
    } catch (innerErr) {
      abortDemoDealSettlement(verifiedPayload.dealId);
      throw innerErr;
    }
  } catch (err) {
    if (err instanceof EscrowValidationError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    const message =
      err instanceof Error ? err.message : 'Instant Demo non-delivery refund failed.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
