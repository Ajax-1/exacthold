import { NextRequest, NextResponse } from 'next/server';
import { getLiveCorridorQuote } from '@/lib/server/coingecko';
import { getCorridorById, isValidCorridorId } from '@/lib/corridors/registry';
import {
  parseFormattedFiatInput,
  validateLocalFiatInput,
  validateQuoteLockMinimum,
} from '@/lib/math/escrowMath';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const corridorId = (searchParams.get('corridorId') || 'foxbit-brl').trim();
    if (!isValidCorridorId(corridorId)) {
      return NextResponse.json(
        { error: `Unsupported payout corridor "${corridorId}".` },
        { status: 400 }
      );
    }

    const corridor = getCorridorById(corridorId);
    const rawAmount = searchParams.get('amount');
    const rawHorizon = searchParams.get('horizonHours');

    const parsedAmountObj =
      rawAmount !== null && rawAmount.trim() !== '' ? parseFormattedFiatInput(rawAmount) : null;
    const parsedAmount =
      parsedAmountObj !== null
        ? parsedAmountObj.isMalformed
          ? NaN
          : parsedAmountObj.numericValue
        : undefined;
    if (parsedAmount !== undefined) {
      const boundsError = validateLocalFiatInput(parsedAmount, corridor);
      if (boundsError) {
        return NextResponse.json({ error: boundsError }, { status: 400 });
      }
    }

    const parsedHorizon = rawHorizon !== null ? Number(rawHorizon) : 168;

    const quote = await getLiveCorridorQuote({
      corridorId,
      agreedFiatAmount: parsedAmount,
      horizonHours: parsedHorizon,
    });

    const minLockError = validateQuoteLockMinimum({
      agreedFiatAmount: quote.agreedFiatAmount,
      baseUsdcMicro: quote.breakdown.baseUsdcMicro,
      totalLockedUsdcMicro: quote.breakdown.totalLockedUsdcMicro,
      lockBidRate: quote.exchangeQuote.effectiveBidFiatPerUsdc,
      corridor: quote.corridor,
      exchangeQuote: quote.exchangeQuote,
    });
    if (minLockError) {
      return NextResponse.json({ error: minLockError }, { status: 400 });
    }

    return NextResponse.json(quote, {
      headers: {
        'Cache-Control': 'private, no-store, max-age=0',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to fetch live CoinGecko quote.';
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
