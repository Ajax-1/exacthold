import { NextRequest, NextResponse } from 'next/server';
import {
  EscrowValidationError,
  recoverEscrowTicketFromOnChainSignature,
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
    const signature = typeof body.signature === 'string' ? body.signature.trim() : '';
    const cluster = body.cluster === 'devnet' ? 'devnet' : 'mainnet-beta';

    const recovered = await recoverEscrowTicketFromOnChainSignature({
      signature,
      cluster,
    });

    return NextResponse.json(recovered);
  } catch (err) {
    if (err instanceof EscrowValidationError) {
      return NextResponse.json({ error: err.message }, { status: err.statusCode });
    }
    const message =
      err instanceof Error ? err.message : 'Unable to recover escrow ticket from signature.';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
