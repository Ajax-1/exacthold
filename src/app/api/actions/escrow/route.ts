import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { PublicKey } from '@solana/web3.js';
import { getLiveCorridorQuote, UpstreamMarketDataError } from '@/lib/server/coingecko';
import {
  assertMainnetWalletEscrowEnabled,
  EscrowValidationError,
  getExactHoldArbiterKeypair,
  getFreshWalletBlockhash,
  getMainnetConnection,
  isMainnetWalletEscrowEnabled,
  prepareConnectedWalletRefund,
  prepareConnectedWalletRelease,
  recoverEscrowTicketFromOnChainSignature,
  SignedEscrowTicket,
  signEscrowTicket,
} from '@/lib/server/solanaEscrowServer';
import { buildEscrowLockTransaction } from '@/lib/solana/escrowTransactions';
import {
  getCorridorById,
  isValidCorridorId,
  SOLANA_MAINNET_USDC_MINT,
} from '@/lib/corridors/registry';
import {
  computeSettlementSplit,
  evaluateRefundWindow,
  formatConservedUsdcPair,
  parseFormattedFiatInput,
  validateLocalFiatInput,
  validateQuoteLockMinimum,
} from '@/lib/math/escrowMath';

export const dynamic = 'force-dynamic';

function parseBlinkFiatAmount(rawAmountStr: string | null): {
  hasExplicitAmount: boolean;
  parsedAmount: number | undefined;
} {
  if (rawAmountStr === null || rawAmountStr.trim() === '') {
    return { hasExplicitAmount: false, parsedAmount: undefined };
  }
  const parsed = parseFormattedFiatInput(rawAmountStr);
  return {
    hasExplicitAmount: true,
    parsedAmount: parsed.isMalformed ? NaN : parsed.numericValue,
  };
}

function parseBlinkHorizon(raw: string | null): number {
  const num = Number(raw || '');
  return [24, 72, 168].includes(Math.round(num)) ? Math.round(num) : 168;
}

function parseTruthyFlag(val: unknown): boolean {
  if (val === true || val === 1) return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    return lower === 'true' || lower === '1' || lower === 'yes';
  }
  return false;
}

function resolveBlinkDataField(
  body: Record<string, unknown>,
  fieldNames: string[]
): unknown {
  const nestedData =
    body.data && typeof body.data === 'object' && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : null;

  for (const name of fieldNames) {
    if (nestedData && nestedData[name] !== undefined && nestedData[name] !== null) {
      return nestedData[name];
    }
    if (body[name] !== undefined && body[name] !== null) {
      return body[name];
    }
  }
  return undefined;
}

function buildManageEscrowActionCard(params: {
  origin: string;
  lockSig: string;
  ticket: SignedEscrowTicket;
  onChainVaultUsdcMicro: number;
}) {
  const { origin, lockSig, ticket, onChainVaultUsdcMicro } = params;
  const p = ticket.payload;
  const displayUsdc = formatConservedUsdcPair(p.baseUsdcMicro, p.cushionUsdcMicro);
  const formattedFiat = `${p.fiatSymbol} ${p.agreedFiatAmount.toLocaleString('en-US', {
    minimumFractionDigits: p.fiatDecimals,
    maximumFractionDigits: p.fiatDecimals,
  })} ${p.fiatCode}`;
  const refundEval = evaluateRefundWindow({
    lockedAt: p.lockedAt,
    horizonHours: p.horizonHours,
  });
  const encodedSig = encodeURIComponent(lockSig);
  const resumeWebUrl = `${origin}/?resumeSig=${encodedSig}`;
  const totalVaultUsdc = (onChainVaultUsdcMicro / 1_000_000).toFixed(2);

  return {
    type: 'action',
    icon: `${origin}/icon.svg`,
    title: `ExactHold Escrow Active · ${formattedFiat} (${totalVaultUsdc} USDC Locked)`,
    description: `2-of-3 SPL Multisig Vault (${p.vaultTokenAccount.slice(
      0,
      8
    )}…) holds ${displayUsdc.total} USDC protecting ${formattedFiat}. Confirm delivery below to pay Seller and auto-refund unused rate cushion, or claim a 100% refund ${
      refundEval.isExpired
        ? 'now (protection window expired)'
        : `after ${refundEval.remainingLabel} (${new Date(refundEval.expiresAtMs).toISOString()})`
    }. Manage in browser: ${resumeWebUrl}. Data by CoinGecko API.`,
    label: 'Confirm Delivery & Release',
    links: {
      actions: [
        {
          type: 'transaction',
          label: `Confirm Delivery · Pay ${formattedFiat} & Refund Cushion`,
          href: `/api/actions/escrow?action=release&lockSig=${encodedSig}`,
        },
        {
          type: 'transaction',
          label: refundEval.isExpired
            ? `Seller Didn't Deliver · Claim 100% Refund (${totalVaultUsdc} USDC)`
            : `Claim 100% Refund (Unlocks in ${refundEval.remainingLabel})`,
          href: `/api/actions/escrow?action=refund&lockSig=${encodedSig}`,
        },
      ],
    },
    ticket,
  };
}

const BLINK_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'X-Action-Version': '2.2',
  'X-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: BLINK_HEADERS });
}

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const actionMode = (url.searchParams.get('action') || 'lock').trim().toLowerCase();

    if (actionMode === 'manage') {
      const lockSig = (
        url.searchParams.get('lockSig') ||
        url.searchParams.get('signature') ||
        ''
      ).trim();
      if (!lockSig) {
        return NextResponse.json(
          { message: 'Missing required `lockSig` Solana transaction signature parameter.' },
          { status: 400, headers: BLINK_HEADERS }
        );
      }
      const recovered = await recoverEscrowTicketFromOnChainSignature({
        signature: lockSig,
        cluster: 'mainnet-beta',
      });
      return NextResponse.json(
        buildManageEscrowActionCard({
          origin: url.origin,
          lockSig,
          ticket: recovered.ticket,
          onChainVaultUsdcMicro: recovered.onChainVaultUsdcMicro,
        }),
        { headers: BLINK_HEADERS }
      );
    }

    const corridorId = (url.searchParams.get('corridor') || 'foxbit-brl').trim();
    if (!isValidCorridorId(corridorId)) {
      return NextResponse.json(
        { message: `Unsupported payout corridor "${corridorId}".` },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    const corridor = getCorridorById(corridorId);
    const { hasExplicitAmount, parsedAmount: rawAmount } = parseBlinkFiatAmount(
      url.searchParams.get('amount')
    );
    if (rawAmount !== undefined) {
      const boundsError = validateLocalFiatInput(rawAmount, corridor);
      if (boundsError) {
        return NextResponse.json(
          { message: boundsError },
          { status: 400, headers: BLINK_HEADERS }
        );
      }
    }

    const horizonHours = parseBlinkHorizon(
      url.searchParams.get('horizon') ?? url.searchParams.get('horizonHours')
    );
    const title = (url.searchParams.get('title') || '').trim();
    const seller = (url.searchParams.get('seller') || '').trim();
    const allowSelfCustody = parseTruthyFlag(url.searchParams.get('allowSelfCustody'));

    const quote = await getLiveCorridorQuote({
      corridorId,
      agreedFiatAmount: rawAmount,
      horizonHours,
    });

    const minLockError = validateQuoteLockMinimum({
      agreedFiatAmount: quote.agreedFiatAmount,
      baseUsdcMicro: quote.breakdown.baseUsdcMicro,
      totalLockedUsdcMicro: quote.breakdown.totalLockedUsdcMicro,
      lockBidRate: quote.exchangeQuote.effectiveBidFiatPerUsdc,
      corridor: quote.corridor,
      exchangeQuote: quote.exchangeQuote,
    });
    if (hasExplicitAmount && minLockError) {
      return NextResponse.json(
        { message: minLockError },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    const mainnetEnabled = isMainnetWalletEscrowEnabled();
    const blockedByDirectDepositRule =
      quote.corridor.blocksDirectExchangeDeposit && !allowSelfCustody;
    const displayUsdc = formatConservedUsdcPair(
      quote.breakdown.baseUsdcMicro,
      quote.breakdown.cushionUsdcMicro
    );
    const formattedFiat = `${quote.corridor.fiatSymbol} ${quote.agreedFiatAmount.toLocaleString(
      'en-US',
      {
        minimumFractionDigits: quote.corridor.fiatDecimals,
        maximumFractionDigits: quote.corridor.fiatDecimals,
      }
    )} ${quote.corridor.fiatCode}`;

    const dealName = title || quote.corridor.sampleDealTitle;
    const rateSourceLabel = quote.exchangeQuote.usedReferenceFallback
      ? `CoinGecko ${quote.corridor.fiatCode} reference mid-rate`
      : `live ${quote.exchangeQuote.exchangeName} bid`;
    const baseHref = `/api/actions/escrow?corridor=${encodeURIComponent(
      quote.corridor.id
    )}&amount=${quote.agreedFiatAmount}&horizon=${quote.horizonHours}&title=${encodeURIComponent(
      dealName
    )}${allowSelfCustody ? '&allowSelfCustody=true' : ''}${
      seller ? `&seller=${encodeURIComponent(seller)}` : ''
    }`;

    const errorPayload = !mainnetEnabled
      ? {
          error: {
            message:
              'Mainnet live-wallet signing requires EXACTHOLD_HMAC_SECRET on the server.',
          },
        }
      : blockedByDirectDepositRule
      ? {
          error: {
            message: `Safety Intercept: ${quote.corridor.exchangeName} blocks direct Solana deposits (${quote.corridor.badgeTitle}). Append allowSelfCustody=true to route safely to the Seller's personal Solana wallet.`,
          },
        }
      : {};

    return NextResponse.json(
      {
        type: 'action',
        icon: `${url.origin}/icon.svg`,
        title: `ExactHold · Protect ${formattedFiat} (${dealName})`,
        description: `Locks ${displayUsdc.total} USDC (${displayUsdc.partA} base at ${rateSourceLabel} + ${displayUsdc.partB} USDC refundable rate cushion) into a Solana 2-of-3 escrow vault${
          allowSelfCustody && quote.corridor.blocksDirectExchangeDeposit
            ? ' routed safely to Seller personal self-custody wallet'
            : ''
        }. Unused rate cushion auto-refunds to buyer on delivery (or 100% refunds after expiry if undelivered). Data by CoinGecko API.`,
        label: `Lock ${displayUsdc.total} USDC`,
        disabled: !mainnetEnabled || blockedByDirectDepositRule || Boolean(minLockError),
        ...errorPayload,
        links: {
          actions: [
            {
              type: 'transaction',
              label: `Lock ${displayUsdc.total} USDC for ${formattedFiat}`,
              href: seller ? baseHref : `${baseHref}&seller={sellerWallet}`,
              parameters: seller
                ? undefined
                : [
                    {
                      name: 'sellerWallet',
                      label: 'Seller Solana Wallet Address',
                      required: true,
                    },
                  ],
            },
          ],
        },
      },
      { headers: BLINK_HEADERS }
    );
  } catch (err) {
    if (err instanceof EscrowValidationError || err instanceof UpstreamMarketDataError) {
      return NextResponse.json(
        { message: err.message },
        { status: err.statusCode, headers: BLINK_HEADERS }
      );
    }
    const message = err instanceof Error ? err.message : 'Unable to build Solana Blink metadata.';
    return NextResponse.json({ message }, { status: 500, headers: BLINK_HEADERS });
  }
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return NextResponse.json(
        { message: 'Request body must be a valid JSON object.' },
        { status: 400, headers: BLINK_HEADERS }
      );
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json(
      { message: 'Malformed JSON request body.' },
      { status: 400, headers: BLINK_HEADERS }
    );
  }

  try {
    const url = new URL(req.url);
    const actionMode = (url.searchParams.get('action') || 'lock').trim().toLowerCase();

    // 1) Solana Actions v2.2 Chaining Callback: POST /api/actions/escrow?action=manage
    if (actionMode === 'manage') {
      const rawSig =
        url.searchParams.get('lockSig') ||
        (typeof body.signature === 'string' ? body.signature : '') ||
        (typeof resolveBlinkDataField(body, ['lockSig', 'signature']) === 'string'
          ? String(resolveBlinkDataField(body, ['lockSig', 'signature']))
          : '');
      const lockSig = rawSig.trim();
      if (!lockSig) {
        return NextResponse.json(
          { message: 'Missing confirmed `signature` for Blink escrow chaining.' },
          { status: 400, headers: BLINK_HEADERS }
        );
      }
      const recovered = await recoverEscrowTicketFromOnChainSignature({
        signature: lockSig,
        cluster: 'mainnet-beta',
      });
      return NextResponse.json(
        buildManageEscrowActionCard({
          origin: url.origin,
          lockSig,
          ticket: recovered.ticket,
          onChainVaultUsdcMicro: recovered.onChainVaultUsdcMicro,
        }),
        { headers: BLINK_HEADERS }
      );
    }

    // 2) Blink Delivery Release or Non-Delivery Refund recovered statelessly from lockSig
    if (actionMode === 'release' || actionMode === 'refund') {
      assertMainnetWalletEscrowEnabled();
      const rawSig =
        url.searchParams.get('lockSig') ||
        (typeof resolveBlinkDataField(body, ['lockSig', 'signature']) === 'string'
          ? String(resolveBlinkDataField(body, ['lockSig', 'signature']))
          : '');
      const lockSig = rawSig.trim();
      if (!lockSig) {
        return NextResponse.json(
          { message: 'Missing `lockSig` parameter for Blink escrow settlement.' },
          { status: 400, headers: BLINK_HEADERS }
        );
      }

      let callerPk: PublicKey;
      try {
        callerPk = new PublicKey(typeof body.account === 'string' ? body.account.trim() : '');
      } catch {
        return NextResponse.json(
          { message: 'Invalid Buyer Solana wallet public key in Blink request.' },
          { status: 400, headers: BLINK_HEADERS }
        );
      }

      const recovered = await recoverEscrowTicketFromOnChainSignature({
        signature: lockSig,
        cluster: 'mainnet-beta',
      });
      if (callerPk.toBase58() !== recovered.ticket.payload.buyerPubkey) {
        return NextResponse.json(
          {
            message: `Only the Buyer wallet (${recovered.ticket.payload.buyerPubkey}) that created this escrow can co-sign ${actionMode}.`,
          },
          { status: 403, headers: BLINK_HEADERS }
        );
      }

      if (actionMode === 'release') {
        const liveQuote = await getLiveCorridorQuote({
          corridorId: recovered.ticket.payload.corridorId,
          agreedFiatAmount: recovered.ticket.payload.agreedFiatAmount,
          horizonHours: recovered.ticket.payload.horizonHours,
          skipVolatilityHistory: true,
          failClosed: true,
        });
        const settlementBidRate = liveQuote.exchangeQuote.effectiveBidFiatPerUsdc;
        const split = computeSettlementSplit({
          agreedFiatAmount: recovered.ticket.payload.agreedFiatAmount,
          lockBidRate: recovered.ticket.payload.lockBidRate,
          settlementBidRate,
          baseUsdcMicro: recovered.ticket.payload.baseUsdcMicro,
          cushionUsdcMicro: recovered.ticket.payload.cushionUsdcMicro,
        });
        const prepared = await prepareConnectedWalletRelease({
          ticket: recovered.ticket,
          settlementBidRate,
          sellerPayoutUsdcMicro: split.sellerPayoutUsdcMicro,
          buyerRefundUsdcMicro: split.buyerRefundUsdcMicro,
          capTriggered: split.capTriggered,
          requireOnChainVault: true,
        });
        const displaySplit = formatConservedUsdcPair(
          prepared.sellerPayoutUsdcMicro,
          prepared.buyerRefundUsdcMicro,
          recovered.ticket.payload.cushionUsdcMicro
        );
        return NextResponse.json(
          {
            type: 'transaction',
            transaction: prepared.wireTransactionBase64,
            message: `Releasing ${displaySplit.partA} USDC to Seller and refunding +${displaySplit.partB} USDC unused cushion + Vault account rent to Buyer.`,
            links: {
              next: {
                type: 'inline',
                action: {
                  type: 'completed',
                  icon: `${url.origin}/icon.svg`,
                  title: 'ExactHold Delivery Settlement Complete',
                  description: `Paid ${displaySplit.partA} USDC to Seller, refunded +${displaySplit.partB} USDC unused rate cushion to Buyer, and closed the temporary escrow vault. Data by CoinGecko API.`,
                  label: 'Escrow Settled',
                },
              },
            },
          },
          { headers: BLINK_HEADERS }
        );
      }

      const preparedRefund = await prepareConnectedWalletRefund({
        ticket: recovered.ticket,
        requireOnChainVault: true,
      });
      const refundedUsdcStr = (preparedRefund.onChainVaultUsdcMicro / 1_000_000).toFixed(2);
      return NextResponse.json(
        {
          type: 'transaction',
          transaction: preparedRefund.wireTransactionBase64,
          message: `Refunding 100% (${refundedUsdcStr} USDC) + Vault account rent to Buyer after protection window expiry.`,
          links: {
            next: {
              type: 'inline',
              action: {
                type: 'completed',
                icon: `${url.origin}/icon.svg`,
                title: 'ExactHold Non-Delivery Full Refund Complete',
                description: `Returned 100% (${refundedUsdcStr} USDC) + temporary vault rent to Buyer after protection window expiry. Data by CoinGecko API.`,
                label: '100% Refunded',
              },
            },
          },
        },
        { headers: BLINK_HEADERS }
      );
    }

    // 3) Default Action Mode: Lock Escrow (`action=lock`)
    const corridorId = (url.searchParams.get('corridor') || 'foxbit-brl').trim();
    if (!isValidCorridorId(corridorId)) {
      return NextResponse.json(
        { message: `Unsupported payout corridor "${corridorId}".` },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    const corridor = getCorridorById(corridorId);
    const { parsedAmount: rawAmount } = parseBlinkFiatAmount(
      url.searchParams.get('amount')
    );
    if (rawAmount !== undefined) {
      const boundsError = validateLocalFiatInput(rawAmount, corridor);
      if (boundsError) {
        return NextResponse.json(
          { message: boundsError },
          { status: 400, headers: BLINK_HEADERS }
        );
      }
    }

    const horizonHours = parseBlinkHorizon(
      url.searchParams.get('horizon') ?? url.searchParams.get('horizonHours')
    );

    const querySeller = (url.searchParams.get('seller') || '').trim();
    const bodySellerRaw = resolveBlinkDataField(body, ['sellerWallet', 'seller']);
    const bodySeller = typeof bodySellerRaw === 'string' ? bodySellerRaw.trim() : '';
    const sellerParam =
      querySeller && !querySeller.includes('{') ? querySeller : bodySeller;

    if (!sellerParam || sellerParam.includes('{')) {
      return NextResponse.json(
        {
          message:
            'Missing required `seller` (or `data.sellerWallet`) Solana wallet address parameter for 2-of-3 escrow Blink.',
        },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    const allowSelfCustody =
      parseTruthyFlag(url.searchParams.get('allowSelfCustody')) ||
      parseTruthyFlag(
        resolveBlinkDataField(body, ['allowSelfCustody', 'allowSelfCustodyOverride'])
      );

    assertMainnetWalletEscrowEnabled();
    const arbiter = getExactHoldArbiterKeypair({ requireConfiguredSecret: true });
    let buyerPk: PublicKey;
    let sellerPk: PublicKey;
    try {
      buyerPk = new PublicKey(typeof body.account === 'string' ? body.account.trim() : '');
      sellerPk = new PublicKey(sellerParam);
    } catch {
      return NextResponse.json(
        { message: 'Invalid Solana wallet public key in Blink request.' },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    if (
      buyerPk.equals(sellerPk) ||
      buyerPk.equals(arbiter.publicKey) ||
      sellerPk.equals(arbiter.publicKey)
    ) {
      return NextResponse.json(
        {
          message:
            'Buyer, Seller, and ExactHold Arbiter must be three distinct Solana wallet addresses.',
        },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    if (corridor.blocksDirectExchangeDeposit && !allowSelfCustody) {
      return NextResponse.json(
        {
          message: `Safety Intercept: ${corridor.exchangeName} blocks direct Solana escrow deposits (${corridor.badgeTitle}). Pass allowSelfCustody=true to confirm Seller personal self-custody wallet payout.`,
        },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    const conn = getMainnetConnection();
    const [quote, latest] = await Promise.all([
      getLiveCorridorQuote({
        corridorId,
        agreedFiatAmount: rawAmount,
        horizonHours,
        failClosed: true,
      }),
      getFreshWalletBlockhash(conn, 'mainnet-beta'),
    ]);

    const minLockError = validateQuoteLockMinimum({
      agreedFiatAmount: quote.agreedFiatAmount,
      baseUsdcMicro: quote.breakdown.baseUsdcMicro,
      totalLockedUsdcMicro: quote.breakdown.totalLockedUsdcMicro,
      lockBidRate: quote.exchangeQuote.effectiveBidFiatPerUsdc,
      corridor: quote.corridor,
      exchangeQuote: quote.exchangeQuote,
    });
    if (minLockError) {
      return NextResponse.json(
        { message: minLockError },
        { status: 400, headers: BLINK_HEADERS }
      );
    }

    const dealId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
    const dealTitle =
      (url.searchParams.get('title') || '').trim().slice(0, 80) || quote.corridor.sampleDealTitle;
    const mintPk = new PublicKey(SOLANA_MAINNET_USDC_MINT);

    const built = await buildEscrowLockTransaction({
      feePayer: buyerPk,
      buyerPubkey: buyerPk,
      sellerPubkey: sellerPk,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mintPk,
      dealId,
      totalLockedUsdcMicro: quote.breakdown.totalLockedUsdcMicro,
      baseUsdcMicro: quote.breakdown.baseUsdcMicro,
      agreedFiatAmount: quote.agreedFiatAmount,
      fiatCode: quote.corridor.fiatCode,
      exchangeId: quote.exchangeQuote.exchangeId,
      corridorId: quote.corridor.id,
      horizonHours: quote.horizonHours,
      lockBidRate: quote.exchangeQuote.effectiveBidFiatPerUsdc,
      recentBlockhash: latest.blockhash,
      requireArbiterCoSign: true,
    });
    // Co-sign EXACTHOLD:LOCK Memo with ExactHoldArbiter (binds Lock tx to ~60s blockhash and enables stateless on-chain ticket recovery)
    built.transaction.sign([arbiter]);

    const ticket = signEscrowTicket({
      dealId: built.accounts.sanitizedDealSeed,
      dealTitle,
      corridorId: quote.corridor.id,
      exchangeId: quote.exchangeQuote.exchangeId,
      exchangeName:
        allowSelfCustody && quote.corridor.blocksDirectExchangeDeposit
          ? `${quote.corridor.countryName} Self-Custody Wallet (${quote.corridor.fiatCode})`
          : quote.corridor.exchangeName,
      fiatCode: quote.corridor.fiatCode,
      fiatSymbol: quote.corridor.fiatSymbol,
      fiatDecimals: quote.corridor.fiatDecimals,
      agreedFiatAmount: quote.agreedFiatAmount,
      horizonHours: quote.horizonHours,
      lockBidRate: quote.exchangeQuote.effectiveBidFiatPerUsdc,
      officialMidRateAtLock: quote.referencePrices.officialMidFiatPerUsdc,
      protectedFloorRate: quote.breakdown.protectedFloorRate,
      cushionPct: quote.breakdown.cushionPct,
      baseUsdcMicro: quote.breakdown.baseUsdcMicro,
      cushionUsdcMicro: quote.breakdown.cushionUsdcMicro,
      totalLockedUsdcMicro: quote.breakdown.totalLockedUsdcMicro,
      buyerPubkey: buyerPk.toBase58(),
      sellerPubkey: sellerPk.toBase58(),
      arbiterPubkey: arbiter.publicKey.toBase58(),
      multisigPubkey: built.accounts.multisigPubkey.toBase58(),
      vaultTokenAccount: built.accounts.vaultTokenAccount.toBase58(),
      mintPubkey: mintPk.toBase58(),
      cluster: 'mainnet-beta',
      executionMode: 'wallet_connected',
      lockSignature: null,
      lockSlot: 0,
      lockUnitsConsumed: 0,
      lockedAt: Date.now(),
    });

    const displayUsdc = formatConservedUsdcPair(
      quote.breakdown.baseUsdcMicro,
      quote.breakdown.cushionUsdcMicro
    );

    return NextResponse.json(
      {
        type: 'transaction',
        transaction: Buffer.from(built.transaction.serialize()).toString('base64'),
        message: `Locking ${displayUsdc.total} USDC in 2-of-3 SPL Multisig (${built.accounts.multisigPubkey
          .toBase58()
          .slice(0, 8)}…) to guarantee ${quote.corridor.fiatSymbol} ${quote.agreedFiatAmount.toLocaleString(
          'en-US',
          {
            minimumFractionDigits: quote.corridor.fiatDecimals,
            maximumFractionDigits: quote.corridor.fiatDecimals,
          }
        )} ${quote.corridor.fiatCode}.`,
        links: {
          next: {
            type: 'post',
            href: '/api/actions/escrow?action=manage',
          },
        },
        ticket,
      },
      { headers: BLINK_HEADERS }
    );
  } catch (err) {
    if (err instanceof EscrowValidationError || err instanceof UpstreamMarketDataError) {
      return NextResponse.json(
        { message: err.message },
        { status: err.statusCode, headers: BLINK_HEADERS }
      );
    }
    const message = err instanceof Error ? err.message : 'Blink transaction construction failed.';
    return NextResponse.json({ message }, { status: 500, headers: BLINK_HEADERS });
  }
}
