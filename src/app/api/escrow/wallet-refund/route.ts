import { NextRequest, NextResponse } from 'next/server';
import {
  computeFullRefundSplit,
  evaluateRefundWindow,
  microToUsdc,
} from '@/lib/math/escrowMath';
import {
  assertMainnetWalletEscrowEnabled,
  EscrowValidationError,
  prepareConnectedWalletRefund,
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

    const windowEval = evaluateRefundWindow({
      lockedAt: verifiedPayload.lockedAt,
      horizonHours: verifiedPayload.horizonHours,
    });
    if (!windowEval.isExpired) {
      throw new EscrowValidationError(
        `Cannot refund before the ${verifiedPayload.horizonHours}-hour protection window expires (${
          windowEval.remainingLabel
        } remaining until ${new Date(windowEval.expiresAtMs).toISOString()}).`
      );
    }

    const prepared = await prepareConnectedWalletRefund({
      ticket,
      requireOnChainVault: true,
    });

    const baseSplit = computeFullRefundSplit({
      agreedFiatAmount: verifiedPayload.agreedFiatAmount,
      lockBidRate: verifiedPayload.lockBidRate,
      baseUsdcMicro: verifiedPayload.baseUsdcMicro,
      cushionUsdcMicro: verifiedPayload.cushionUsdcMicro,
    });
    const split =
      prepared.dustSweptUsdcMicro > 0
        ? {
            ...baseSplit,
            totalLockedUsdcMicro: prepared.onChainVaultUsdcMicro,
            buyerRefundUsdcMicro: prepared.onChainVaultUsdcMicro,
            buyerRefundUsdc: microToUsdc(prepared.onChainVaultUsdcMicro),
          }
        : baseSplit;

    return NextResponse.json({
      resolution: 'refund',
      ...prepared,
      split,
      liveSpotBidRate: verifiedPayload.lockBidRate,
      settlementBidRate: verifiedPayload.lockBidRate,
    });
  } catch (err) {
    if (err instanceof EscrowValidationError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    const message =
      err instanceof Error ? err.message : 'Failed to prepare wallet refund co-signature.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
