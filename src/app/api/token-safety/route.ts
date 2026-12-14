import { NextRequest, NextResponse } from 'next/server';
import { PublicKey } from '@solana/web3.js';
import { inspectSolanaFundingToken } from '@/lib/server/coingecko';
import { SOLANA_MAINNET_USDC_MINT } from '@/lib/corridors/registry';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const rawMint = (searchParams.get('mint') || SOLANA_MAINNET_USDC_MINT).trim();
    const rawRequiredUsd = Number(searchParams.get('requiredUsd') || '250');

    let validatedMint: string;
    try {
      validatedMint = new PublicKey(rawMint).toBase58();
    } catch {
      return NextResponse.json(
        { error: 'Invalid Solana SPL token mint address.' },
        { status: 400 }
      );
    }

    const report = await inspectSolanaFundingToken({
      mint: validatedMint,
      requiredUsdAmount:
        Number.isFinite(rawRequiredUsd) && rawRequiredUsd > 0 ? rawRequiredUsd : 250,
    });

    return NextResponse.json(report, {
      headers: {
        'Cache-Control': 'private, max-age=30, stale-while-revalidate=120',
      },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Unable to inspect Solana token safety.';
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
