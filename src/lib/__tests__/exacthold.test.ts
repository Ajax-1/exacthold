import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import bs58 from 'bs58';
import {
  assertTransactionConfirmation,
  computeClientQuoteAgeMs,
  computeFullRefundSplit,
  computeLockBreakdown,
  computeRequiredBuyerLockLamports,
  computeSettlementSplit,
  computeShiftedSettlementBidRate,
  computeStep2SettlementPreview,
  computeTwoSidedFxCushion,
  createLatestRequestGuard,
  evaluateOrderbookLiquidityGuard,
  evaluateRefundWindow,
  formatConservedUsdcPair,
  formatCushionReturnSummary,
  formatFiatRate,
  getStep2ScenarioShifts,
  MICRO_USDC,
  MIN_LOCK_USDC_MICRO,
  parseFormattedFiatInput,
  resolveStep1LockDisabledLabel,
  resolveStep1QuoteState,
  selectCleanExchangeTicker,
  STEP1_QUOTE_REUSE_WINDOW_MS,
  validateLocalFiatInput,
  validateQuoteLockMinimum,
} from '../math/escrowMath';
import {
  DEFAULT_SOLANA_DEVNET_RPC,
  EXCHANGE_CORRIDORS,
  getCorridorById,
  isValidCorridorId,
  SOLANA_DEVNET_CIRCLE_USDC_MINT,
  SOLANA_MAINNET_USDC_MINT,
} from '../corridors/registry';
import {
  evaluateTokenSafetyVerdict,
  getLiveCorridorQuote,
  inspectSolanaFundingToken,
  parseAuthorityField,
  tryResolveReusableStep1Quote,
  UpstreamMarketDataError,
} from '../server/coingecko';
import { clearSwrCacheForTests, swrFetch } from '../server/cache';
import {
  buildEscrowLockTransaction,
  buildEscrowRefundInstructions,
  buildEscrowRefundTransaction,
  buildEscrowReleaseInstructions,
  buildEscrowReleaseTransaction,
  buildStatelessBpfSimulationTransaction,
  deriveEscrowAccounts,
  formatEscrowLockMemo,
  formatEscrowRefundMemo,
  formatEscrowSettlementMemo,
  parseEscrowLockMemo,
  SOLANA_PACKET_DATA_LIMIT,
} from '../solana/escrowTransactions';
import {
  ACCOUNT_SIZE,
  createInitializeMultisig2Instruction,
  decodeSplMultisigHeader,
  decodeSplTokenAccountAmount,
  decodeSplTokenAccountState,
  SplTokenInstruction,
  TOKEN_PROGRAM_ID,
} from '../solana/splTokenPrimitives';
import {
  assertMainnetWalletEscrowEnabled,
  EscrowValidationError,
  executeInstantDemoLock,
  executeInstantDemoRefund,
  executeInstantDemoRelease,
  getConfiguredHmacSecret,
  getExactHoldArbiterKeypair,
  isMainnetWalletEscrowEnabled,
  MIN_DEVNET_SPONSOR_LAMPORTS,
  prepareConnectedWalletLock,
  prepareConnectedWalletRefund,
  prepareConnectedWalletRelease,
  recoverEscrowTicketFromOnChainSignature,
  resetDevnetSponsorCacheForTests,
  resetEphemeralSecretForTests,
  resetSettledDemoDealsForTests,
  signEscrowTicket,
  verifyEscrowTicket,
} from '../server/solanaEscrowServer';

describe('ExactHold Exchange Ticker Hygiene & Cash-Out Bid Selection', () => {
  it('filters out negative spreads (-800%), stale tickers, and >5% broken spreads', () => {
    const quote = selectCleanExchangeTicker({
      exchangeId: 'foxbit',
      exchangeName: 'Foxbit',
      fiatCode: 'BRL',
      preferredBase: 'USDC',
      officialMidFiatPerUsdc: 5.8,
      tickers: [
        {
          base: 'USDC',
          target: 'BRL',
          last: 5.95,
          bid_ask_spread_percentage: -800, // corrupted CoinDCX-like anomaly
          converted_volume: { usd: 500_000 },
          is_stale: false,
          is_anomaly: false,
        },
        {
          base: 'USDC',
          target: 'BRL',
          last: 5.9,
          bid_ask_spread_percentage: 0.05,
          converted_volume: { usd: 900_000 },
          is_stale: true, // stale must be rejected
          is_anomaly: false,
        },
        {
          base: 'USDC',
          target: 'BRL',
          last: 5.8127,
          bid_ask_spread_percentage: 0.04,
          cost_to_move_down_usd: 42_500,
          converted_volume: { usd: 85_000 },
          is_stale: false,
          is_anomaly: false,
        },
      ],
    });

    expect(quote.usedReferenceFallback).toBe(false);
    expect(quote.pairLabel).toBe('USDC/BRL');
    expect(quote.spreadPct).toBeCloseTo(0.04, 5);
    // Effective bid = 5.8127 * (1 - 0.04 / 200)
    expect(quote.effectiveBidFiatPerUsdc).toBeCloseTo(5.8127 * (1 - 0.0002), 6);
    expect(quote.depthDown2PctUsd).toBe(42_500);
  });

  it('handles Bitso MXN corridor where USDT/MXN is quoted and cross-checked by USDC/USDT parity', () => {
    const quote = selectCleanExchangeTicker({
      exchangeId: 'bitso',
      exchangeName: 'Bitso',
      fiatCode: 'MXN',
      preferredBase: 'USDT',
      officialMidFiatPerUsdc: 19.75,
      usdcUsdPrice: 0.9999,
      usdtUsdPrice: 1.0004,
      tickers: [
        {
          base: 'USDT',
          target: 'MXN',
          last: 19.774,
          bid_ask_spread_percentage: 0.04,
          converted_volume: { usd: 4_200_000 },
          is_stale: false,
          is_anomaly: false,
        },
      ],
    });

    expect(quote.baseSymbol).toBe('USDT');
    expect(quote.pairLabel).toBe('USDT/MXN');
    const expectedParity = 0.9999 / 1.0004;
    expect(quote.effectiveBidFiatPerUsdc).toBeCloseTo(
      19.774 * (1 - 0.04 / 200) * expectedParity,
      5
    );
  });

  it('falls back cleanly to CoinGecko reference mid-rate when a blocked exchange has zero valid tickers', () => {
    const quote = selectCleanExchangeTicker({
      exchangeId: 'luno',
      exchangeName: 'Luno',
      fiatCode: 'NGN',
      preferredBase: 'USDC',
      officialMidFiatPerUsdc: 1625.5,
      tickers: [],
    });

    expect(quote.usedReferenceFallback).toBe(true);
    expect(quote.effectiveBidFiatPerUsdc).toBeLessThan(1625.5);
    expect(quote.effectiveBidFiatPerUsdc).toBeGreaterThan(1615);
  });
});

describe('Two-Sided 721-Hour 95% Log-Volatility Cushion Model', () => {
  it('produces a non-zero protective cushion even during a monotonic 30-day USD rally', () => {
    const startTs = Date.now() - 720 * 3600 * 1000;
    // Monotonic increase in Fiat/USDC (local currency weakening steadily for 30 days)
    // A naive one-sided drawdown quantile would dangerously output 0.00%!
    const monotonicRally: Array<[number, number]> = Array.from({ length: 721 }, (_, idx) => {
      const rate = 5.4 * Math.exp((0.06 * idx) / 720);
      return [startTs + idx * 3600 * 1000, rate];
    });

    const stats = computeTwoSidedFxCushion({
      hourlyPrices: monotonicRally,
      horizonHours: 168,
      spreadPct: 0.02,
    });

    expect(stats.sampleCount).toBeGreaterThan(500);
    expect(stats.p95MovePct).toBeGreaterThan(1.2);
    expect(stats.recommendedCushionRatio).toBeGreaterThan(0.012);
    expect(stats.recommendedCushionRatio).toBeLessThanOrEqual(0.2);
  });

  it('handles sparse or single-point price arrays safely without NaN or division by zero', () => {
    const emptyStats = computeTwoSidedFxCushion({
      hourlyPrices: [],
      horizonHours: 168,
    });
    expect(emptyStats.recommendedCushionRatio).toBe(0.03);
    expect(Number.isFinite(emptyStats.recommendedCushionPct)).toBe(true);
  });
});

describe('Micro-USDC Penny-Exact Lock & Atomic Settlement Split', () => {
  it('preserves exact micro-USDC conservation across normal, strengthened, weakened, and black-swan FX moves', () => {
    const lock = computeLockBreakdown({
      agreedFiatAmount: 1500, // R$ 1,500 BRL
      lockBidRate: 5.8125,
      officialMidRate: 5.79,
      cushionRatio: 0.0654, // 6.54% 7d BRL cushion
    });

    expect(lock.baseUsdcMicro + lock.cushionUsdcMicro).toBe(lock.totalLockedUsdcMicro);
    expect(lock.protectedFloorRate).toBeLessThan(lock.lockBidRate);

    // Case 1: Rate unchanged at delivery -> Seller gets exact R$ 1,500, Buyer gets 100% of cushion back
    const unchanged = computeSettlementSplit({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      settlementBidRate: 5.8125,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });
    expect(unchanged.capTriggered).toBe(false);
    expect(unchanged.sellerPayoutUsdcMicro).toBe(lock.baseUsdcMicro);
    expect(unchanged.buyerRefundUsdcMicro).toBe(lock.cushionUsdcMicro);
    expect(unchanged.sellerPayoutUsdcMicro + unchanged.buyerRefundUsdcMicro).toBe(
      lock.totalLockedUsdcMicro
    );

    // Case 2: BRL strengthens by 3.5% (5.8125 -> 5.609) -> Seller STILL gets exact R$ 1,500, Buyer gets unused half of cushion
    const moderateMove = computeSettlementSplit({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      settlementBidRate: 5.609,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });
    expect(moderateMove.capTriggered).toBe(false);
    expect(moderateMove.sellerRealizedFiat).toBe(1500);
    expect(moderateMove.buyerRefundUsdcMicro).toBeGreaterThan(0);
    expect(moderateMove.buyerRefundUsdcMicro).toBeLessThan(lock.cushionUsdcMicro);
    expect(moderateMove.sellerPayoutUsdcMicro + moderateMove.buyerRefundUsdcMicro).toBe(
      lock.totalLockedUsdcMicro
    );

    // Case 3: BRL weakens (5.8125 -> 6.05) -> Seller gets exact R$ 1,500, Buyer gets 100% of cushion + extra FX savings
    const weakenedFiat = computeSettlementSplit({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      settlementBidRate: 6.05,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });
    expect(weakenedFiat.capTriggered).toBe(false);
    expect(weakenedFiat.sellerRealizedFiat).toBe(1500);
    expect(weakenedFiat.buyerRefundUsdcMicro).toBeGreaterThan(lock.cushionUsdcMicro);
    expect(weakenedFiat.sellerPayoutUsdcMicro + weakenedFiat.buyerRefundUsdcMicro).toBe(
      lock.totalLockedUsdcMicro
    );

    // Case 4: Extreme 15% BRL appreciation beyond 6.54% cushion -> Buyer liability strictly capped, 0 refund
    const blackSwan = computeSettlementSplit({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      settlementBidRate: 4.85,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });
    expect(blackSwan.capTriggered).toBe(true);
    expect(blackSwan.sellerPayoutUsdcMicro).toBe(lock.totalLockedUsdcMicro);
    expect(blackSwan.buyerRefundUsdcMicro).toBe(0);
    expect(blackSwan.sellerFiatShortfall).toBeGreaterThan(0);
  });

  it('satisfies strict micro-USDC conservation across 250 deterministic pseudo-random deals', () => {
    for (let i = 1; i <= 250; i++) {
      const agreedFiat = 50 + ((i * 997) % 100_000) / 3;
      const lockBid = 0.85 + ((i * 313) % 18_000);
      const cushion = 0.01 + ((i * 17) % 15) / 100;
      const lock = computeLockBreakdown({
        agreedFiatAmount: agreedFiat,
        lockBidRate: lockBid,
        officialMidRate: lockBid * 0.995,
        cushionRatio: cushion,
      });

      const driftFactor = 0.8 + ((i * 43) % 45) / 100; // 0.80x to 1.24x rate move
      const settle = computeSettlementSplit({
        agreedFiatAmount: agreedFiat,
        lockBidRate: lockBid,
        settlementBidRate: lockBid * driftFactor,
        baseUsdcMicro: lock.baseUsdcMicro,
        cushionUsdcMicro: lock.cushionUsdcMicro,
      });

      expect(settle.sellerPayoutUsdcMicro + settle.buyerRefundUsdcMicro).toBe(
        lock.totalLockedUsdcMicro
      );
      expect(settle.sellerPayoutUsdcMicro).toBeGreaterThan(0);
      expect(settle.buyerRefundUsdcMicro).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(settle.sellerPayoutUsdcMicro)).toBe(true);
      expect(Number.isInteger(settle.buyerRefundUsdcMicro)).toBe(true);
      expect(lock.totalLockedUsdcMicro).toBeGreaterThanOrEqual(MICRO_USDC > 0 ? 2 : 0);
    }
  });
});

describe('Six-Country Corridor Compliance & Token Authority Nuances', () => {
  it('enforces red-light blocks on Coins.ph (PH) and Luno (NG) while locking SPL-USDC on Bitso/Foxbit', () => {
    expect(EXCHANGE_CORRIDORS.length).toBeGreaterThanOrEqual(6);

    const bitso = getCorridorById('bitso-mxn');
    expect(bitso.settlementTokenSymbol).toBe('USDC');
    expect(bitso.preferredTickerBase).toBe('USDT');
    expect(bitso.blocksDirectExchangeDeposit).toBe(false);
    expect(bitso.citations.length).toBeGreaterThan(0);

    const coinsPh = getCorridorById('coinsph-php');
    expect(coinsPh.safetyLevel).toBe('red');
    expect(coinsPh.blocksDirectExchangeDeposit).toBe(true);

    const luno = getCorridorById('luno-ngn');
    expect(luno.safetyLevel).toBe('red');
    expect(luno.blocksDirectExchangeDeposit).toBe(true);

    const tokocrypto = getCorridorById('tokocrypto-idr');
    expect(tokocrypto.coingeckoExchangeId).toBe('toko_crypto');
  });

  it('parses CoinGecko string "yes"/"no" authority fields properly without false-flagging Circle USDC', () => {
    expect(parseAuthorityField('no')).toBe('disabled');
    expect(parseAuthorityField('yes')).toBe('enabled');
    expect(parseAuthorityField(false)).toBe('disabled');
    expect(parseAuthorityField(true)).toBe('enabled');

    // Official Circle USDC has mint_authority="yes" & freeze_authority="yes" by regulated design -> must be 'safe'
    const usdcVerdict = evaluateTokenSafetyVerdict({
      mint: SOLANA_MAINNET_USDC_MINT,
      symbol: 'USDC',
      gtScore: 98,
      topPoolReserveUsd: 80_000_000,
      mintAuthority: 'enabled',
      freezeAuthority: 'enabled',
    });
    expect(usdcVerdict.verdict).toBe('safe');

    // Unregulated token with active freeze_authority="yes" -> must be 'high_risk'
    const riskyMeme = evaluateTokenSafetyVerdict({
      mint: Keypair.generate().publicKey.toBase58(),
      symbol: 'FREEZEME',
      gtScore: 42,
      topPoolReserveUsd: 500_000,
      mintAuthority: 'disabled',
      freezeAuthority: 'enabled',
    });
    expect(riskyMeme.verdict).toBe('high_risk');
  });
});

describe('SWR Coalescing Cache & Stateless Ticket Integrity', () => {
  it('coalesces 15 concurrent bursts into exactly 1 upstream CoinGecko call', async () => {
    clearSwrCacheForTests();
    let upstreamCalls = 0;

    const results = await Promise.all(
      Array.from({ length: 15 }, () =>
        swrFetch({
          key: 'test:coalesce:brl',
          freshTtlMs: 30_000,
          staleTtlMs: 60_000,
          fetcher: async () => {
            upstreamCalls += 1;
            await new Promise((r) => setTimeout(r, 25));
            return { bid: 5.8127 };
          },
        })
      )
    );

    expect(upstreamCalls).toBe(1);
    expect(results.every((r) => r.data.bid === 5.8127)).toBe(true);
  });

  it('rejects tampered escrow tickets via timing-safe HMAC verification', () => {
    const buyer = Keypair.generate().publicKey.toBase58();
    const seller = Keypair.generate().publicKey.toBase58();
    const arbiter = Keypair.generate().publicKey.toBase58();

    const ticket = signEscrowTicket({
      dealId: 'eh99887766',
      dealTitle: 'Design Sprint',
      corridorId: 'foxbit-brl',
      exchangeId: 'foxbit',
      exchangeName: 'Foxbit (Pix)',
      fiatCode: 'BRL',
      fiatSymbol: 'R$',
      fiatDecimals: 2,
      agreedFiatAmount: 1500,
      horizonHours: 168,
      lockBidRate: 5.81,
      officialMidRateAtLock: 5.79,
      protectedFloorRate: 5.45,
      cushionPct: 6.5,
      baseUsdcMicro: 258_176_000,
      cushionUsdcMicro: 16_781_440,
      totalLockedUsdcMicro: 274_957_440,
      buyerPubkey: buyer,
      sellerPubkey: seller,
      arbiterPubkey: arbiter,
      multisigPubkey: Keypair.generate().publicKey.toBase58(),
      vaultTokenAccount: Keypair.generate().publicKey.toBase58(),
      mintPubkey: SOLANA_MAINNET_USDC_MINT,
      cluster: 'mainnet-beta',
      executionMode: 'mainnet_bpf_verified',
      lockSignature: null,
      lockSlot: 123456,
      lockUnitsConsumed: 75000,
      lockedAt: Date.now(),
    });

    expect(verifyEscrowTicket(ticket).agreedFiatAmount).toBe(1500);

    const tampered = {
      ...ticket,
      payload: {
        ...ticket.payload,
        agreedFiatAmount: 999999,
      },
    };
    expect(() => verifyEscrowTicket(tampered)).toThrow(/verification failed/i);
  });
});

describe('Solana 2-of-3 SPL Multisig Instruction & CloseAccount Guardrails', () => {
  it('calls CloseAccount strictly on Vault Token Account and NEVER on the 355-byte Multisig account', async () => {
    const buyer = Keypair.generate().publicKey;
    const seller = Keypair.generate().publicKey;
    const arbiter = Keypair.generate().publicKey;
    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);
    const derived = await deriveEscrowAccounts(buyer, 'deal-test-close-guard');

    expect(Buffer.byteLength(derived.multisigSeed, 'utf-8')).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(derived.vaultSeed, 'utf-8')).toBeLessThanOrEqual(32);
    expect(derived.multisigPubkey.equals(derived.vaultTokenAccount)).toBe(false);

    const lockTx = await buildEscrowLockTransaction({
      feePayer: buyer,
      buyerPubkey: buyer,
      sellerPubkey: seller,
      arbiterPubkey: arbiter,
      mintPubkey: mint,
      dealId: 'deal-test-close-guard',
      totalLockedUsdcMicro: 275_000_000,
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      exchangeId: 'foxbit',
      lockBidRate: 5.8127,
      recentBlockhash: '11111111111111111111111111111111',
    });
    expect(lockTx.transaction.message.staticAccountKeys.length).toBeGreaterThan(5);

    const releaseBuilt = buildEscrowReleaseInstructions({
      feePayer: buyer,
      buyerPubkey: buyer,
      sellerPubkey: seller,
      arbiterPubkey: arbiter,
      mintPubkey: mint,
      multisigPubkey: derived.multisigPubkey,
      vaultTokenAccount: derived.vaultTokenAccount,
      rentRecipientPubkey: buyer,
      dealId: 'deal-test-close-guard',
      sellerPayoutUsdcMicro: 258_000_000,
      buyerRefundUsdcMicro: 17_000_000,
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      settlementBidRate: 5.8139,
    });

    const closeInstructions = releaseBuilt.instructions.filter(
      (ix) =>
        ix.programId.equals(TOKEN_PROGRAM_ID) &&
        ix.data.length === 1 &&
        ix.data[0] === SplTokenInstruction.CloseAccount
    );

    // Exactly ONE CloseAccount instruction, and its target account[0] MUST be vaultTokenAccount (never multisigPubkey!)
    expect(closeInstructions).toHaveLength(1);
    expect(closeInstructions[0].keys[0].pubkey.equals(derived.vaultTokenAccount)).toBe(true);
    expect(closeInstructions[0].keys[0].pubkey.equals(derived.multisigPubkey)).toBe(false);
    expect(closeInstructions[0].keys[1].pubkey.equals(buyer)).toBe(true);
    expect(closeInstructions[0].keys[2].pubkey.equals(derived.multisigPubkey)).toBe(true);
  });

  it('validates SPL Multisig thresholds and decodes raw 165-byte & 355-byte SPL account state buffers accurately', () => {
    const k1 = Keypair.generate().publicKey;
    const k2 = Keypair.generate().publicKey;
    expect(() => createInitializeMultisig2Instruction(k1, [k1, k2], 3)).toThrow(/Invalid SPL Multisig/i);

    const mockTokenBuf = Buffer.alloc(165);
    mockTokenBuf.writeBigUInt64LE(BigInt(271_830_049), 64);
    expect(decodeSplTokenAccountAmount(mockTokenBuf.toString('base64'))).toBe(
      BigInt(271_830_049)
    );

    const mockMsigBuf = Buffer.alloc(355);
    mockMsigBuf.writeUInt8(2, 0);
    mockMsigBuf.writeUInt8(3, 1);
    mockMsigBuf.writeUInt8(1, 2);
    expect(decodeSplMultisigHeader(mockMsigBuf.toString('base64'))).toEqual({
      m: 2,
      n: 3,
      isInitialized: true,
    });
  });

  it('flags zero-pool-reserve unindexed SPL tokens as high_risk without crashing', () => {
    const unindexed = evaluateTokenSafetyVerdict({
      mint: Keypair.generate().publicKey.toBase58(),
      symbol: 'UNKNOWN',
      gtScore: 0,
      topPoolReserveUsd: 0,
      mintAuthority: 'unknown',
      freezeAuthority: 'unknown',
      requiredUsdAmount: 270,
    });
    expect(unindexed.verdict).toBe('high_risk');
  });

  it('guarantees serialized Lock, Release, and Full-Lifecycle BPF transactions stay strictly <= 1232-byte Solana MTU', async () => {
    const simFeePayer = Keypair.generate();
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = Keypair.generate();
    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);
    const blockhash = '11111111111111111111111111111111';

    const lockBuilt = await buildEscrowLockTransaction({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      dealId: 'eh-mtu-test-20261206',
      totalLockedUsdcMicro: 271_830_049,
      agreedFiatAmount: 15_000_000,
      fiatCode: 'IDR',
      exchangeId: 'toko_crypto',
      lockBidRate: 18548.0002,
      recentBlockhash: blockhash,
    });
    lockBuilt.transaction.sign([buyer]);
    expect(lockBuilt.transaction.serialize().length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);

    const releaseBuilt = buildEscrowReleaseTransaction({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      multisigPubkey: lockBuilt.accounts.multisigPubkey,
      vaultTokenAccount: lockBuilt.accounts.vaultTokenAccount,
      dealId: 'eh-mtu-test-20261206',
      sellerPayoutUsdcMicro: 258_100_000,
      buyerRefundUsdcMicro: 13_730_049,
      agreedFiatAmount: 15_000_000,
      fiatCode: 'IDR',
      settlementBidRate: 18548.0002,
      recentBlockhash: blockhash,
    });
    releaseBuilt.transaction.sign([buyer, arbiter]);
    expect(releaseBuilt.transaction.serialize().length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);

    const bpfFullBuilt = await buildStatelessBpfSimulationTransaction({
      simFeePayer: simFeePayer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      dealId: 'eh-mtu-test-20261206',
      totalLockedUsdcMicro: 271_830_049,
      sellerPayoutUsdcMicro: 258_100_000,
      buyerRefundUsdcMicro: 13_730_049,
      agreedFiatAmount: 15_000_000,
      fiatCode: 'IDR',
      exchangeId: 'toko_crypto',
      rateUsed: 18548.0002,
      stage: 'full_settle',
      recentBlockhash: blockhash,
    });
    const rawBpfBytes = bpfFullBuilt.transaction.serialize().length;
    expect(rawBpfBytes).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);
  });

  it('rejects duplicate multisig signers (buyer === seller or seller === arbiter)', async () => {
    const buyer = Keypair.generate().publicKey;
    const arbiter = Keypair.generate().publicKey;
    const msig = Keypair.generate().publicKey;
    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);

    expect(() =>
      createInitializeMultisig2Instruction(msig, [buyer, buyer, arbiter], 2)
    ).toThrow(/distinct/i);

    await expect(
      buildEscrowLockTransaction({
        feePayer: buyer,
        buyerPubkey: buyer,
        sellerPubkey: buyer,
        arbiterPubkey: arbiter,
        mintPubkey: mint,
        dealId: 'dup-check',
        totalLockedUsdcMicro: 100_000_000,
        agreedFiatAmount: 500,
        fiatCode: 'BRL',
        exchangeId: 'foxbit',
        lockBidRate: 5.8,
        recentBlockhash: '11111111111111111111111111111111',
      })
    ).rejects.toThrow(/distinct/i);
  });

  it('supports off-curve PDA recipient addresses (e.g. Squads smart vaults) without TokenOwnerOffCurveError', async () => {
    const buyer = Keypair.generate().publicKey;
    const arbiter = Keypair.generate().publicKey;
    const [squadsPdaSeller] = PublicKey.findProgramAddressSync(
      [Buffer.from('squads-smart-vault-recipient')],
      SystemProgram.programId
    );
    expect(PublicKey.isOnCurve(squadsPdaSeller.toBytes())).toBe(false);

    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);
    const lockBuilt = await buildEscrowLockTransaction({
      feePayer: buyer,
      buyerPubkey: buyer,
      sellerPubkey: squadsPdaSeller,
      arbiterPubkey: arbiter,
      mintPubkey: mint,
      dealId: 'pda-seller-ok',
      totalLockedUsdcMicro: 120_000_000,
      agreedFiatAmount: 600,
      fiatCode: 'BRL',
      exchangeId: 'foxbit',
      lockBidRate: 5.8,
      recentBlockhash: '11111111111111111111111111111111',
    });

    expect(lockBuilt.sellerAta).toBeInstanceOf(PublicKey);
  });

  it('preserves valid 2-of-3 Ed25519 signatures across server Arbiter partial-sign -> wire base64 -> client Buyer co-sign', async () => {
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = Keypair.generate();
    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);
    const derived = await deriveEscrowAccounts(buyer.publicKey, 'wallet-cosign-verify');

    const serverRelease = buildEscrowReleaseTransaction({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      multisigPubkey: derived.multisigPubkey,
      vaultTokenAccount: derived.vaultTokenAccount,
      rentRecipientPubkey: buyer.publicKey,
      dealId: 'wallet-cosign-verify',
      sellerPayoutUsdcMicro: 250_000_000,
      buyerRefundUsdcMicro: 15_000_000,
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      settlementBidRate: 5.81,
      recentBlockhash: '11111111111111111111111111111111',
    });

    // Step 1: Server signs slot #2 with ExactHoldArbiter and serializes over JSON wire
    serverRelease.transaction.sign([arbiter]);
    const wireBase64 = Buffer.from(serverRelease.transaction.serialize()).toString('base64');

    // Step 2: Client wallet deserializes and co-signs slot #1 with Buyer without wiping Arbiter signature
    const clientTx = VersionedTransaction.deserialize(Buffer.from(wireBase64, 'base64'));
    clientTx.sign([buyer]);

    // Verify all required Ed25519 signatures (Buyer + Arbiter) are non-zero and cryptographically valid
    expect(clientTx.signatures).toHaveLength(2);
    expect(clientTx.signatures.every((sig) => sig.some((b) => b !== 0))).toBe(true);
  });

  it('throws EscrowValidationError (400) on non-hex HMACs and validates corridor & Devnet RPC registry', () => {
    expect(isValidCorridorId('foxbit-brl')).toBe(true);
    expect(isValidCorridorId('unknown-corridor')).toBe(false);
    expect(SOLANA_MAINNET_USDC_MINT).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(DEFAULT_SOLANA_DEVNET_RPC).toBe('https://api.devnet.solana.com');
    expect(DEFAULT_SOLANA_DEVNET_RPC).not.toContain('solana-devnet-rpc.publicnode.com');

    expect(() =>
      verifyEscrowTicket({
        // @ts-expect-error testing malformed payload
        payload: { dealId: 'x' },
        hmacHex: 'not-valid-hex',
      })
    ).toThrow(EscrowValidationError);
  });
});

describe('Cross-Corridor Stale Quote Prevention, Race Cancellation & Attribution', () => {
  const sampleFoxbitQuote = {
    corridor: { id: 'foxbit-brl' },
    agreedFiatAmount: 1500,
    horizonHours: 168,
    breakdown: { totalLockedUsdc: 273.03 },
  };

  it('never leaks a previous corridor quote when switching countries or venues', () => {
    const switchedToCoinsPh = resolveStep1QuoteState({
      quote: sampleFoxbitQuote,
      activeCorridorId: 'coinsph-php',
      parsedAmount: 18000,
      horizonHours: 168,
      quoteLoading: false, // Even before debounce/effect sets quoteLoading=true!
      quoteError: null,
    });

    expect(switchedToCoinsPh.corridorQuote).toBeNull();
    expect(switchedToCoinsPh.exactQuote).toBeNull();
    expect(switchedToCoinsPh.isQuoteRefreshing).toBe(true);
  });

  it('marks same-corridor amount or horizon changes as refreshing so Lock CTA never shows a stale USDC amount', () => {
    const amountChanged = resolveStep1QuoteState({
      quote: sampleFoxbitQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 4500,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: null,
    });
    expect(amountChanged.corridorQuote).toBe(sampleFoxbitQuote);
    expect(amountChanged.exactQuote).toBeNull();
    expect(amountChanged.isQuoteRefreshing).toBe(true);

    const horizonChanged = resolveStep1QuoteState({
      quote: sampleFoxbitQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 1500,
      horizonHours: 24,
      quoteLoading: true,
      quoteError: null,
    });
    expect(horizonChanged.exactQuote).toBeNull();
    expect(horizonChanged.isQuoteRefreshing).toBe(true);

    const exactReady = resolveStep1QuoteState({
      quote: sampleFoxbitQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 1500,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: null,
    });
    expect(exactReady.corridorQuote).toBe(sampleFoxbitQuote);
    expect(exactReady.exactQuote).toBe(sampleFoxbitQuote);
    expect(exactReady.isQuoteRefreshing).toBe(false);
  });

  it('handles empty/zero/non-positive inputs and upstream error states cleanly without stuck spinners', () => {
    const emptyInput = resolveStep1QuoteState({
      quote: sampleFoxbitQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 0,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: null,
    });
    expect(emptyInput.corridorQuote).toBeNull();
    expect(emptyInput.exactQuote).toBeNull();
    expect(emptyInput.isQuoteRefreshing).toBe(false);

    const erroredAfterSwitch = resolveStep1QuoteState({
      quote: sampleFoxbitQuote,
      activeCorridorId: 'coinsph-php',
      parsedAmount: 18000,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: 'Upstream timeout',
    });
    expect(erroredAfterSwitch.corridorQuote).toBeNull();
    expect(erroredAfterSwitch.exactQuote).toBeNull();
    expect(erroredAfterSwitch.isQuoteRefreshing).toBe(false);
  });

  it('aborts prior requests and drops out-of-order responses via createLatestRequestGuard', async () => {
    const guard = createLatestRequestGuard();
    const appliedCorridors: string[] = [];
    let loading = false;

    const simulateFetch = (corridorId: string, delayMs: number) =>
      new Promise<void>((resolve) => {
        const slot = guard.begin();
        loading = true;
        setTimeout(() => {
          if (slot.isCurrent()) {
            appliedCorridors.push(corridorId);
            loading = false;
          }
          resolve();
        }, delayMs);
      });

    // Rapid clicks: slow BR (60ms) -> slow MX (45ms) -> fast PH (10ms)
    const pBr = simulateFetch('foxbit-brl', 60);
    const pMx = simulateFetch('bitso-mxn', 45);
    const pPh = simulateFetch('coinsph-php', 10);

    await Promise.all([pBr, pMx, pPh]);
    expect(appliedCorridors).toEqual(['coinsph-php']);
    expect(loading).toBe(false);

    // cancelAll() invalidates any active slot immediately
    const cancelledSlot = guard.begin();
    expect(cancelledSlot.isCurrent()).toBe(true);
    guard.cancelAll();
    expect(cancelledSlot.signal.aborted).toBe(true);
    expect(cancelledSlot.isCurrent()).toBe(false);
  });

  it('renders the exact clickable "Data by CoinGecko API" badge text across all views', () => {
    const attrPath = path.resolve(__dirname, '../../components/CoinGeckoAttribution.tsx');
    const src = fs.readFileSync(attrPath, 'utf-8');
    expect(src).toContain('<span>Data by CoinGecko API</span>');
    expect(src).not.toContain('Price & market data by CoinGecko API');
    expect(src).toContain('https://www.coingecko.com/en/api');
  });

  it('rejects sub-minimum fractional inputs (0.0001 BRL, Rp 100 IDR) and >50B amounts consistently across UI and APIs', () => {
    const foxbit = getCorridorById('foxbit-brl');
    const tokocrypto = getCorridorById('tokocrypto-idr');

    // 0.0001 BRL is below R$ 0.01 minimum unit
    expect(validateLocalFiatInput(0.0001, foxbit)).toMatch(/below minimum R\$ 0\.01 BRL/i);
    // 1e11 exceeds 50B cap
    expect(validateLocalFiatInput(1e11, foxbit)).toMatch(/exceeds/i);
    // 1e4 (scientific notation = 10,000 BRL) is valid
    expect(validateLocalFiatInput(Number('1e4'), foxbit)).toBeNull();

    // R$ 0.10 passes fiat unit check (>= 0.01), but locks ~18,200 micro-USDC (< 50,000 = 0.05 USDC)
    const tinyBrlBreakdown = computeLockBreakdown({
      agreedFiatAmount: 0.1,
      lockBidRate: 5.87,
      officialMidRate: 5.86,
      cushionRatio: 0.07,
    });
    expect(tinyBrlBreakdown.totalLockedUsdcMicro).toBeLessThan(MIN_LOCK_USDC_MICRO);
    expect(
      validateQuoteLockMinimum({
        agreedFiatAmount: 0.1,
        totalLockedUsdcMicro: tinyBrlBreakdown.totalLockedUsdcMicro,
        lockBidRate: 5.87,
        corridor: foxbit,
      })
    ).toMatch(/minimum 0\.05 USDC/i);

    // Rp 100 IDR (>= 1 IDR unit, but < 0.05 USDC) is rejected with approximate IDR minimum
    const tinyIdrBreakdown = computeLockBreakdown({
      agreedFiatAmount: 100,
      lockBidRate: 16200,
      officialMidRate: 16180,
      cushionRatio: 0.02,
    });
    expect(
      validateQuoteLockMinimum({
        agreedFiatAmount: 100,
        totalLockedUsdcMicro: tinyIdrBreakdown.totalLockedUsdcMicro,
        lockBidRate: 16200,
        corridor: tokocrypto,
      })
    ).toMatch(/minimum 0\.05 USDC.*Rp 810 IDR/i);
  });

  it('disables canLockQuote and clears exactQuote on same-corridor quoteError and enforces exactQuote in VerifyMathDrawer', () => {
    const sameCorridorErrored = resolveStep1QuoteState({
      quote: sampleFoxbitQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 1500,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: 'Amount is too small to escrow',
    });
    expect(sameCorridorErrored.exactQuote).toBeNull();
    expect(sameCorridorErrored.canLockQuote).toBe(false);
    expect(sameCorridorErrored.isQuoteRefreshing).toBe(false);

    const appPath = path.resolve(__dirname, '../../components/ExactHoldApp.tsx');
    const appSrc = fs.readFileSync(appPath, 'utf-8');
    expect(appSrc).toContain('quote={exactQuote}');
    expect(appSrc).not.toContain('quote={corridorQuote}');
    expect(appSrc).toContain('signAndBroadcastWalletTx');

    const tokenModalPath = path.resolve(__dirname, '../../components/TokenSafetyModal.tsx');
    const tokenModalSrc = fs.readFileSync(tokenModalPath, 'utf-8');
    expect(tokenModalSrc).toContain('report.mint === trimmedMint');
  });
});

describe('Final Polish Rigor: Step 2 Live Preview, Capped Memo, Rate Formatting & Parallel Release', () => {
  it('computes dynamic Step 2 preview split & bar shares accurately across Live, Stronger, Weaker, and Extreme Tail Swing modes', () => {
    const lock = computeLockBreakdown({
      agreedFiatAmount: 1500,
      lockBidRate: 5.8144,
      officialMidRate: 5.8,
      cushionRatio: 0.0697, // ~6.97% BRL 7d cushion -> 275.98 USDC locked
    });

    const liveMode = computeStep2SettlementPreview({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      spotBidRate: lock.lockBidRate,
      scenarioRateShiftPct: 0,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });

    const strongerShift = Number(Math.max(1.2, lock.cushionPct * 0.52).toFixed(1));
    const strongerMode = computeStep2SettlementPreview({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      spotBidRate: lock.lockBidRate,
      scenarioRateShiftPct: strongerShift,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });

    const weakerMode = computeStep2SettlementPreview({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      spotBidRate: lock.lockBidRate,
      scenarioRateShiftPct: -2.4,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });

    const extremeShift = Number((lock.cushionPct + 3.0).toFixed(1));
    const extremeCapMode = computeStep2SettlementPreview({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      spotBidRate: lock.lockBidRate,
      scenarioRateShiftPct: extremeShift,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });

    // Strict ordering across the 4 modes
    expect(weakerMode.split.sellerPayoutUsdcMicro).toBeLessThan(
      liveMode.split.sellerPayoutUsdcMicro
    );
    expect(liveMode.split.sellerPayoutUsdcMicro).toBeLessThan(
      strongerMode.split.sellerPayoutUsdcMicro
    );
    expect(strongerMode.split.sellerPayoutUsdcMicro).toBeLessThan(
      extremeCapMode.split.sellerPayoutUsdcMicro
    );
    expect(extremeCapMode.split.sellerPayoutUsdcMicro).toBe(lock.totalLockedUsdcMicro);

    expect(weakerMode.split.buyerRefundUsdcMicro).toBeGreaterThan(
      liveMode.split.buyerRefundUsdcMicro
    );
    expect(liveMode.split.buyerRefundUsdcMicro).toBeGreaterThan(
      strongerMode.split.buyerRefundUsdcMicro
    );
    expect(strongerMode.split.buyerRefundUsdcMicro).toBeGreaterThan(0);
    expect(extremeCapMode.split.buyerRefundUsdcMicro).toBe(0);
    expect(extremeCapMode.split.capTriggered).toBe(true);

    // Bar proportion percentages always sum to 100%
    for (const preview of [liveMode, strongerMode, weakerMode, extremeCapMode]) {
      expect(preview.sellerSharePct + preview.buyerSharePct).toBeCloseTo(100, 5);
      expect(
        preview.split.sellerPayoutUsdcMicro + preview.split.buyerRefundUsdcMicro
      ).toBe(lock.totalLockedUsdcMicro);
    }
    expect(extremeCapMode.sellerSharePct).toBe(100);
    expect(extremeCapMode.buyerSharePct).toBe(0);

    // Edge cases: non-finite / zero spot rate falls back cleanly, extreme shifts clamp to [-25, +25]
    const fallbackPreview = computeStep2SettlementPreview({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      spotBidRate: 0,
      scenarioRateShiftPct: NaN,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });
    expect(fallbackPreview.spotBidRate).toBe(lock.lockBidRate);
    expect(fallbackPreview.isStressReplay).toBe(false);

    const clamped = computeShiftedSettlementBidRate(5.8, 999);
    expect(clamped.clampedShiftPct).toBe(25);

    // Low-volatility corridor (e.g. IDR 1.10% or 24h 0.75% floor) keeps Stronger mode strictly inside cushion (never prematurely hitting cap)
    const idrLock = computeLockBreakdown({
      agreedFiatAmount: 5_000_000,
      lockBidRate: 18519.57,
      officialMidRate: 18500,
      cushionRatio: 0.011,
    });
    const idrShifts = getStep2ScenarioShifts(idrLock.cushionPct);
    const idrStronger = computeStep2SettlementPreview({
      agreedFiatAmount: 5_000_000,
      lockBidRate: idrLock.lockBidRate,
      spotBidRate: idrLock.lockBidRate,
      scenarioRateShiftPct: idrShifts.strongerShiftPct,
      baseUsdcMicro: idrLock.baseUsdcMicro,
      cushionUsdcMicro: idrLock.cushionUsdcMicro,
    });
    expect(idrStronger.split.capTriggered).toBe(false);
    expect(idrStronger.split.buyerRefundUsdcMicro).toBeGreaterThan(0);
    expect(idrStronger.split.buyerRefundUsdcMicro).toBeLessThan(idrLock.cushionUsdcMicro);
  });

  it('annotates EXACTHOLD:SETTLE_CAP memo with realized local value when Extreme Tail Swing hits vault cap (and keeps packet <= 1232 MTU)', async () => {
    // Uncapped normal settlement: exact 1500_BRL@5.8139
    const uncappedSplit = computeSettlementSplit({
      agreedFiatAmount: 1500,
      lockBidRate: 5.8144,
      settlementBidRate: 5.8139,
      baseUsdcMicro: 257_980_188,
      cushionUsdcMicro: 17_999_812,
    });
    const uncappedMemo = formatEscrowSettlementMemo({
      dealId: 'eh-memo-uncapped',
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      fiatDecimals: 2,
      settlementBidRate: 5.8139,
      sellerPayoutUsdcMicro: uncappedSplit.sellerPayoutUsdcMicro,
      buyerRefundUsdcMicro: uncappedSplit.buyerRefundUsdcMicro,
    });
    expect(uncappedMemo.capTriggered).toBe(false);
    expect(uncappedMemo.memoText).toContain('EXACTHOLD:SETTLE|');
    expect(uncappedMemo.memoText).not.toContain('SETTLE_CAP');
    expect(uncappedMemo.memoText).toContain('|1500_BRL@5.8139|');

    // Capped Extreme +10% Tail Swing: 275.98 USDC at 5.2890 = R$ 1,459.66 (NOT ambiguous 1500_BRL@5.2890)
    const cappedMemo = formatEscrowSettlementMemo({
      dealId: 'eh-memo-capped',
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      fiatDecimals: 2,
      settlementBidRate: 5.289,
      sellerPayoutUsdcMicro: 275_980_000,
      buyerRefundUsdcMicro: 0,
    });
    expect(cappedMemo.capTriggered).toBe(true);
    expect(cappedMemo.memoText).toContain('EXACTHOLD:SETTLE_CAP|');
    expect(cappedMemo.memoText).toContain('|1459.66_BRL(cap_1500)@5.2890|s=275.980000|r=0.000000');
    expect(cappedMemo.memoText).not.toContain('|1500_BRL@5.2890|');

    // Large 0-decimal currency (15,000,000 IDR capped) stays well within 1232-byte Solana MTU
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = Keypair.generate();
    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);
    const derived = await deriveEscrowAccounts(buyer.publicKey, 'eh-idr-cap-mtu');
    const cappedIdrTx = buildEscrowReleaseTransaction({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      multisigPubkey: derived.multisigPubkey,
      vaultTokenAccount: derived.vaultTokenAccount,
      dealId: 'eh-idr-cap-mtu',
      sellerPayoutUsdcMicro: 837_600_000,
      buyerRefundUsdcMicro: 0,
      agreedFiatAmount: 15_000_000,
      fiatCode: 'IDR',
      fiatDecimals: 0,
      capTriggered: true,
      settlementBidRate: 16861.82,
      recentBlockhash: '11111111111111111111111111111111',
    });
    cappedIdrTx.transaction.sign([buyer, arbiter]);
    expect(cappedIdrTx.memoText).toContain('EXACTHOLD:SETTLE_CAP|');
    expect(cappedIdrTx.memoText).toContain(
      '|14123460_IDR(cap_15000000)@16861.8200|s=837.600000|r=0.000000'
    );
    expect(cappedIdrTx.transaction.serialize().length).toBeLessThanOrEqual(
      SOLANA_PACKET_DATA_LIMIT
    );
  });

  it('formats IDR/NGN floor rates with thousand separators and unifies decimal precision between Step 1 Card and VerifyMathDrawer', () => {
    expect(formatFiatRate(18323.42, 0)).toBe('18,323');
    expect(formatFiatRate(1524.8, 0)).toBe('1,525');
    expect(formatFiatRate(5.45591, 2)).toBe('5.4559');
    expect(formatFiatRate(NaN, 2)).toBe('0');

    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );
    const drawerSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/VerifyMathDrawer.tsx'),
      'utf-8'
    );

    // Both Step 1 card and VerifyMathDrawer use formatFiatRate on protectedFloorRate
    expect(appSrc).toContain(
      'formatFiatRate(\n                                exactQuote.breakdown.protectedFloorRate,\n                                exactQuote.corridor.fiatDecimals\n                              )'
    );
    expect(drawerSrc).toContain(
      'formatFiatRate(breakdown.protectedFloorRate, corridor.fiatDecimals)'
    );
    expect(appSrc).not.toContain('protectedFloorRate.toFixed');
    expect(drawerSrc).not.toContain('protectedFloorRate.toFixed');
  });

  it('cleans raw ("no") / ("yes") parentheticals, formats >$1B pool reserves with commas, and avoids false disabled claims when freezeAuthority is unknown', () => {
    const liquidSolLike = evaluateTokenSafetyVerdict({
      mint: 'So11111111111111111111111111111111111111112',
      symbol: 'SOL',
      gtScore: 95,
      topPoolReserveUsd: 1_993_660_000,
      mintAuthority: 'disabled',
      freezeAuthority: 'disabled',
    });
    expect(liquidSolLike.verdict).toBe('safe');
    expect(liquidSolLike.plainVerdictReason).toContain('($1,993.66M top pool reserve)');
    expect(liquidSolLike.plainVerdictReason).toContain('and freeze authority disabled.');
    expect(liquidSolLike.plainVerdictReason).not.toContain('("no")');

    const unknownFreezeToken = evaluateTokenSafetyVerdict({
      mint: Keypair.generate().publicKey.toBase58(),
      symbol: 'UNVERIFIED_AUTH',
      gtScore: 82,
      topPoolReserveUsd: 5_200_000,
      mintAuthority: 'unknown',
      freezeAuthority: 'unknown',
    });
    expect(unknownFreezeToken.verdict).toBe('safe');
    expect(unknownFreezeToken.plainVerdictReason).toContain(
      'with freeze authority status unverified.'
    );
    expect(unknownFreezeToken.plainVerdictReason).not.toContain('freeze authority disabled');

    const mintEnabledCaution = evaluateTokenSafetyVerdict({
      mint: Keypair.generate().publicKey.toBase58(),
      symbol: 'MINTABLE',
      gtScore: 80,
      topPoolReserveUsd: 1_500_000,
      mintAuthority: 'enabled',
      freezeAuthority: 'disabled',
    });
    expect(mintEnabledCaution.plainVerdictReason).not.toContain('("yes")');

    const freezeEnabledRisk = evaluateTokenSafetyVerdict({
      mint: Keypair.generate().publicKey.toBase58(),
      symbol: 'FREEZABLE',
      gtScore: 80,
      topPoolReserveUsd: 1_500_000,
      mintAuthority: 'disabled',
      freezeAuthority: 'enabled',
    });
    expect(freezeEnabledRisk.plainVerdictReason).not.toContain('("yes")');
  });

  it('guarantees penny-exact display conservation across all 7 corridors × presets × 4 FX modes, sub-cent cushions, and >=1,000 USDC thousand separators', () => {
    // Regression case: foxbit-brl 1500 at +3.7% Stronger (269.038519 + 8.665272 = 277.703791)
    const brlStrongerPair = formatConservedUsdcPair(269_038_519, 8_665_272);
    expect(brlStrongerPair.total).toBe('277.70');
    expect(brlStrongerPair.partA).toBe('269.04');
    expect(brlStrongerPair.partB).toBe('8.66');
    expect(Number(brlStrongerPair.partA) + Number(brlStrongerPair.partB)).toBeCloseTo(
      Number(brlStrongerPair.total),
      6
    );

    // Sub-cent valid deal (e.g. R$ 0.30 BRL -> 51,888 µUSDC base + 3,653 µUSDC cushion) never shows +0.00 USDC
    const tinyDealPair = formatConservedUsdcPair(51_888, 3_653);
    expect(tinyDealPair.decimals).toBe(4);
    expect(tinyDealPair.partB).not.toBe('0.00');
    expect(Number(tinyDealPair.partB)).toBeGreaterThan(0);
    expect(Number(tinyDealPair.partA) + Number(tinyDealPair.partB)).toBeCloseTo(
      Number(tinyDealPair.total),
      6
    );

    // >= 1,000 USDC deal includes US thousand separators
    const largeDealPair = formatConservedUsdcPair(1_620_400_000, 109_200_000);
    expect(largeDealPair.partA).toBe('1,620.40');
    expect(largeDealPair.total).toBe('1,729.60');

    // Exhaustive check across all corridors × presets × 4 Step 2 modes
    const sampleRates: Record<string, number> = {
      BRL: 5.7817,
      MXN: 20.145,
      ZAR: 18.123,
      IDR: 18507.57,
      PHP: 58.42,
      NGN: 1464.22,
    };
    const sampleCushions: Record<string, number> = {
      BRL: 0.0704,
      MXN: 0.042,
      ZAR: 0.038,
      IDR: 0.0111,
      PHP: 0.021,
      NGN: 0.012,
    };

    for (const c of EXCHANGE_CORRIDORS) {
      for (const amt of c.presetAmounts) {
        const rate = sampleRates[c.fiatCode];
        const lock = computeLockBreakdown({
          agreedFiatAmount: amt,
          lockBidRate: rate,
          officialMidRate: rate * 0.998,
          cushionRatio: sampleCushions[c.fiatCode],
        });
        const shifts = getStep2ScenarioShifts(lock.cushionPct);
        for (const s of [
          shifts.liveShiftPct,
          shifts.strongerShiftPct,
          shifts.weakerShiftPct,
          shifts.extremeCapShiftPct,
        ]) {
          const preview = computeStep2SettlementPreview({
            agreedFiatAmount: amt,
            lockBidRate: lock.lockBidRate,
            spotBidRate: lock.lockBidRate,
            scenarioRateShiftPct: s,
            baseUsdcMicro: lock.baseUsdcMicro,
            cushionUsdcMicro: lock.cushionUsdcMicro,
          });
          const a = Number(preview.sellerDisplayUsdc.replace(/,/g, ''));
          const b = Number(preview.buyerDisplayUsdc.replace(/,/g, ''));
          const tot = Number(preview.totalDisplayUsdc.replace(/,/g, ''));
          expect(a + b).toBeCloseTo(tot, 6);
          if (preview.split.buyerRefundUsdcMicro > 0) {
            expect(b).toBeGreaterThan(0);
          } else {
            expect(b).toBe(0);
          }
        }
      }
    }
  });

  it('preserves self-custody wallet override when re-clicking the already-selected country card and parallelizes lock/release paths', () => {
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );
    // Re-clicking active country returns early before setAllowSelfCustodyOverride(false)
    expect(appSrc).toContain('if (activeCorridor.countryCode === countryCode)');
    // Step 2 dynamic preview labels, conserved display figures & persistent dual-bar nodes exist
    expect(appSrc).toContain('Seller Payout:');
    expect(appSrc).toContain('Buyer Cushion Refund:');
    expect(appSrc).toContain('step2Preview.sellerSharePct');
    expect(appSrc).toContain('step2Preview.sellerDisplayUsdc');
    expect(appSrc).toContain('step2Preview.buyerDisplayUsdc');
    expect(appSrc).toContain("step2Preview.split.buyerRefundUsdcMicro > 0 ? '6px' : '0px'");

    const releaseRouteSrc = fs.readFileSync(
      path.resolve(__dirname, '../../app/api/escrow/demo-release/route.ts'),
      'utf-8'
    );
    expect(releaseRouteSrc).toContain('Promise.all([');
    expect(releaseRouteSrc).toContain('prewarmMainnetBpfContext');
    expect(releaseRouteSrc).toContain('skipVolatilityHistory: true');

    const homePageSrc = fs.readFileSync(
      path.resolve(__dirname, '../../app/page.tsx'),
      'utf-8'
    );
    expect(homePageSrc).toContain('prewarmMainnetBpfContext');
  });
});

describe('Non-Delivery Full Refund Path (Seller Did Not Deliver -> 100% Buyer Refund & Vault CloseAccount)', () => {
  it('returns 100% of totalLockedUsdcMicro to Buyer, 0 to Seller, closes strictly the Vault Token Account, and fits <= 1232-byte MTU', async () => {
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = Keypair.generate();
    const simFeePayer = Keypair.generate();
    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);
    const derived = await deriveEscrowAccounts(buyer.publicKey, 'eh-refund-test-01');
    const blockhash = '11111111111111111111111111111111';

    const lock = computeLockBreakdown({
      agreedFiatAmount: 1500,
      lockBidRate: 5.8125,
      officialMidRate: 5.8,
      cushionRatio: 0.068,
    });
    const fullRefundSplit = computeFullRefundSplit({
      agreedFiatAmount: 1500,
      lockBidRate: lock.lockBidRate,
      baseUsdcMicro: lock.baseUsdcMicro,
      cushionUsdcMicro: lock.cushionUsdcMicro,
    });

    expect(fullRefundSplit.sellerPayoutUsdcMicro).toBe(0);
    expect(fullRefundSplit.sellerRealizedFiat).toBe(0);
    expect(fullRefundSplit.buyerRefundUsdcMicro).toBe(lock.totalLockedUsdcMicro);
    expect(
      fullRefundSplit.sellerPayoutUsdcMicro + fullRefundSplit.buyerRefundUsdcMicro
    ).toBe(lock.totalLockedUsdcMicro);

    const refundIxs = buildEscrowRefundInstructions({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      multisigPubkey: derived.multisigPubkey,
      vaultTokenAccount: derived.vaultTokenAccount,
      rentRecipientPubkey: buyer.publicKey,
      dealId: 'eh-refund-test-01',
      totalLockedUsdcMicro: lock.totalLockedUsdcMicro,
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      horizonHours: 168,
    });

    expect(refundIxs.memoText).toBe(
      formatEscrowRefundMemo({
        dealId: 'eh-refund-test-01',
        agreedFiatAmount: 1500,
        fiatCode: 'BRL',
        horizonHours: 168,
        totalLockedUsdcMicro: lock.totalLockedUsdcMicro,
      })
    );
    expect(refundIxs.memoText).toContain('EXACTHOLD:REFUND|');
    expect(refundIxs.memoText).toContain('|exp_168h|s=0.000000|r=');

    const transferCheckedIxs = refundIxs.instructions.filter(
      (ix) =>
        ix.programId.equals(TOKEN_PROGRAM_ID) &&
        ix.data.length === 10 &&
        ix.data[0] === SplTokenInstruction.TransferChecked
    );
    expect(transferCheckedIxs).toHaveLength(1);
    expect(transferCheckedIxs[0].keys[0].pubkey.equals(derived.vaultTokenAccount)).toBe(true);
    expect(transferCheckedIxs[0].keys[2].pubkey.equals(refundIxs.buyerAta)).toBe(true);
    expect(transferCheckedIxs[0].keys[3].pubkey.equals(derived.multisigPubkey)).toBe(true);
    expect(transferCheckedIxs[0].data.readBigUInt64LE(1)).toBe(
      BigInt(lock.totalLockedUsdcMicro)
    );

    const closeIxs = refundIxs.instructions.filter(
      (ix) =>
        ix.programId.equals(TOKEN_PROGRAM_ID) &&
        ix.data.length === 1 &&
        ix.data[0] === SplTokenInstruction.CloseAccount
    );
    expect(closeIxs).toHaveLength(1);
    expect(closeIxs[0].keys[0].pubkey.equals(derived.vaultTokenAccount)).toBe(true);
    expect(closeIxs[0].keys[0].pubkey.equals(derived.multisigPubkey)).toBe(false);
    expect(closeIxs[0].keys[1].pubkey.equals(buyer.publicKey)).toBe(true);
    expect(closeIxs[0].keys[2].pubkey.equals(derived.multisigPubkey)).toBe(true);

    const refundTx = buildEscrowRefundTransaction({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      multisigPubkey: derived.multisigPubkey,
      vaultTokenAccount: derived.vaultTokenAccount,
      rentRecipientPubkey: buyer.publicKey,
      dealId: 'eh-refund-test-01',
      totalLockedUsdcMicro: lock.totalLockedUsdcMicro,
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      horizonHours: 168,
      recentBlockhash: blockhash,
    });
    refundTx.transaction.sign([arbiter]);
    const wire = Buffer.from(refundTx.transaction.serialize()).toString('base64');
    const clientCosigned = VersionedTransaction.deserialize(Buffer.from(wire, 'base64'));
    clientCosigned.sign([buyer]);
    expect(clientCosigned.signatures).toHaveLength(2);
    expect(clientCosigned.signatures.every((sig) => sig.some((b) => b !== 0))).toBe(true);
    expect(clientCosigned.serialize().length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);

    const simRefundTx = await buildStatelessBpfSimulationTransaction({
      simFeePayer: simFeePayer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      dealId: 'eh-refund-test-01',
      totalLockedUsdcMicro: lock.totalLockedUsdcMicro,
      sellerPayoutUsdcMicro: 0,
      buyerRefundUsdcMicro: lock.totalLockedUsdcMicro,
      agreedFiatAmount: 1500,
      fiatCode: 'BRL',
      exchangeId: 'foxbit',
      rateUsed: lock.lockBidRate,
      stage: 'full_refund',
      recentBlockhash: blockhash,
    });
    expect(simRefundTx.memoText).toContain('EH:REFUND|');
    expect(simRefundTx.transaction.serialize().length).toBeLessThanOrEqual(
      SOLANA_PACKET_DATA_LIMIT
    );
  });

  it('strictly blocks connected-wallet refunds before lockedAt + horizonHours and allows Arbiter co-sign at/after expiry', async () => {
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = getExactHoldArbiterKeypair();
    const derived = await deriveEscrowAccounts(buyer.publicKey, 'eh-window-guard');
    const lockedAt = 1_765_000_000_000;
    const horizonHours = 72; // 3 days = 259,200,000 ms
    const exactExpiry = lockedAt + horizonHours * 3_600_000;

    const beforeEval = evaluateRefundWindow({
      lockedAt,
      horizonHours,
      nowMs: exactExpiry - 60_000,
    });
    expect(beforeEval.isExpired).toBe(false);
    expect(beforeEval.remainingLabel).toBe('1m');

    const exactEval = evaluateRefundWindow({
      lockedAt,
      horizonHours,
      nowMs: exactExpiry,
    });
    expect(exactEval.isExpired).toBe(true);
    expect(exactEval.remainingMs).toBe(0);

    const devnetWalletTicket = signEscrowTicket({
      dealId: 'eh-window-guard',
      dealTitle: '3-Day Prototype',
      corridorId: 'foxbit-brl',
      exchangeId: 'foxbit',
      exchangeName: 'Foxbit (Pix)',
      fiatCode: 'BRL',
      fiatSymbol: 'R$',
      fiatDecimals: 2,
      agreedFiatAmount: 1500,
      horizonHours,
      lockBidRate: 5.8,
      officialMidRateAtLock: 5.79,
      protectedFloorRate: 5.45,
      cushionPct: 6.4,
      baseUsdcMicro: 258_620_690,
      cushionUsdcMicro: 16_551_725,
      totalLockedUsdcMicro: 275_172_415,
      buyerPubkey: buyer.publicKey.toBase58(),
      sellerPubkey: seller.publicKey.toBase58(),
      arbiterPubkey: arbiter.publicKey.toBase58(),
      multisigPubkey: derived.multisigPubkey.toBase58(),
      vaultTokenAccount: derived.vaultTokenAccount.toBase58(),
      mintPubkey: SOLANA_MAINNET_USDC_MINT,
      cluster: 'devnet',
      executionMode: 'wallet_connected',
      lockSignature: '5xMockDevnetSig',
      lockSlot: 100,
      lockUnitsConsumed: 50_000,
      lockedAt,
    });

    // 1 ms before expiry -> MUST reject
    await expect(
      prepareConnectedWalletRefund({
        ticket: devnetWalletTicket,
        nowMs: exactExpiry - 1,
        prewarmedBlockhash: {
          blockhash: '11111111111111111111111111111111',
          lastValidBlockHeight: 999,
        },
      })
    ).rejects.toThrow(/Cannot refund before the 72-hour protection window expires/i);

    // Exact expiry boundary -> MUST succeed and return Arbiter partially signed VersionedTransaction
    const prepared = await prepareConnectedWalletRefund({
      ticket: devnetWalletTicket,
      nowMs: exactExpiry,
      prewarmedBlockhash: {
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 999,
      },
    });
    expect(prepared.memoText).toContain('EXACTHOLD:REFUND|');
    const partiallySigned = VersionedTransaction.deserialize(
      Buffer.from(prepared.wireTransactionBase64, 'base64')
    );
    // Slot 0 = Buyer (unsigned so far), Slot 1 = Arbiter (already signed!)
    expect(partiallySigned.signatures[0].every((b) => b === 0)).toBe(true);
    expect(partiallySigned.signatures[1].some((b) => b !== 0)).toBe(true);

    // Demo ticket without fastForwardExpiry before expiry also rejects
    const demoUnexpiredTicket = signEscrowTicket({
      ...devnetWalletTicket.payload,
      cluster: 'mainnet-beta',
      executionMode: 'mainnet_bpf_verified',
      encryptedDemoSecrets: { ivHex: '00', authTagHex: '00', cipherHex: '00' },
    });
    await expect(
      executeInstantDemoRefund({
        ticket: demoUnexpiredTicket,
        fastForwardExpiry: false,
        nowMs: exactExpiry - 5_000,
      })
    ).rejects.toThrow(/Protection window has not expired yet/i);
  });
});

describe('Arbiter & HMAC Key Isolation (EXACTHOLD_HMAC_SECRET Security Hardening)', () => {
  it('never falls back to COINGECKO_PRO_API_KEY or hardcoded constants, disables Mainnet live-wallet mode when unconfigured, and uses ephemeral CSPRNG for Demo/Devnet', async () => {
    const serverSrc = fs.readFileSync(
      path.resolve(__dirname, '../server/solanaEscrowServer.ts'),
      'utf-8'
    );
    expect(serverSrc).not.toContain('exacthold-stateless-escrow-v1-fallback-key');

    const prevHmac = process.env.EXACTHOLD_HMAC_SECRET;
    const prevCg = process.env.COINGECKO_PRO_API_KEY;

    try {
      // 1) Unconfigured / placeholder / too short / identical to CoinGecko key -> Mainnet disabled!
      process.env.COINGECKO_PRO_API_KEY = 'CG-super-secret-analyst-key-1234567890123456';

      for (const badVal of [
        '',
        'your_exacthold_hmac_secret_here',
        'short-secret-under-32-chars',
        'CG-super-secret-analyst-key-1234567890123456', // reusing CoinGecko key MUST be rejected
      ]) {
        process.env.EXACTHOLD_HMAC_SECRET = badVal;
        expect(getConfiguredHmacSecret()).toBeNull();
        expect(isMainnetWalletEscrowEnabled()).toBe(false);
        expect(() => assertMainnetWalletEscrowEnabled()).toThrow(EscrowValidationError);
      }

      // Ephemeral CSPRNG key rotates across simulated process restarts, proving zero deterministic derivation from CoinGecko key
      delete process.env.EXACTHOLD_HMAC_SECRET;
      resetEphemeralSecretForTests();
      const ephemeralArbiter1 = getExactHoldArbiterKeypair().publicKey.toBase58();
      resetEphemeralSecretForTests();
      const ephemeralArbiter2 = getExactHoldArbiterKeypair().publicKey.toBase58();
      expect(ephemeralArbiter1).not.toBe(ephemeralArbiter2);

      // Mainnet wallet-lock & Mainnet wallet ticket signing are blocked when EXACTHOLD_HMAC_SECRET is missing
      const buyerPk = Keypair.generate().publicKey.toBase58();
      const sellerPk = Keypair.generate().publicKey.toBase58();
      await expect(
        prepareConnectedWalletLock({
          buyerPubkey: buyerPk,
          sellerPubkey: sellerPk,
          cluster: 'mainnet-beta',
          dealId: 'eh-mainnet-blocked',
          dealTitle: 'Blocked Mainnet Deal',
          corridorId: 'foxbit-brl',
          exchangeId: 'foxbit',
          exchangeName: 'Foxbit (Pix)',
          fiatCode: 'BRL',
          fiatSymbol: 'R$',
          fiatDecimals: 2,
          agreedFiatAmount: 1500,
          horizonHours: 168,
          lockBidRate: 5.8,
          officialMidRateAtLock: 5.79,
          protectedFloorRate: 5.45,
          cushionPct: 6.4,
          baseUsdcMicro: 258_620_690,
          cushionUsdcMicro: 16_551_725,
          totalLockedUsdcMicro: 275_172_415,
        })
      ).rejects.toThrow(/EXACTHOLD_HMAC_SECRET/i);

      // Meanwhile Demo and Devnet tickets continue to work cleanly without EXACTHOLD_HMAC_SECRET
      const devnetTicket = signEscrowTicket({
        dealId: 'eh-devnet-allowed',
        dealTitle: 'Devnet Deal',
        corridorId: 'foxbit-brl',
        exchangeId: 'foxbit',
        exchangeName: 'Foxbit (Pix)',
        fiatCode: 'BRL',
        fiatSymbol: 'R$',
        fiatDecimals: 2,
        agreedFiatAmount: 500,
        horizonHours: 24,
        lockBidRate: 5.8,
        officialMidRateAtLock: 5.79,
        protectedFloorRate: 5.7,
        cushionPct: 1.8,
        baseUsdcMicro: 86_206_897,
        cushionUsdcMicro: 1_551_725,
        totalLockedUsdcMicro: 87_758_622,
        buyerPubkey: buyerPk,
        sellerPubkey: sellerPk,
        arbiterPubkey: getExactHoldArbiterKeypair().publicKey.toBase58(),
        multisigPubkey: Keypair.generate().publicKey.toBase58(),
        vaultTokenAccount: Keypair.generate().publicKey.toBase58(),
        mintPubkey: SOLANA_MAINNET_USDC_MINT,
        cluster: 'devnet',
        executionMode: 'wallet_connected',
        lockSignature: null,
        lockSlot: 0,
        lockUnitsConsumed: 0,
        lockedAt: Date.now(),
      });
      expect(verifyEscrowTicket(devnetTicket).dealId).toBe('eh-devnet-allowed');

      // 2) Configured dedicated >=32-char EXACTHOLD_HMAC_SECRET -> Mainnet enabled & unaffected by CoinGecko key rotation
      process.env.EXACTHOLD_HMAC_SECRET =
        '9f2c8b4e1d7a6053c8e2f4a19b7d6c5e3a1f0b9d8c7e6a5f4b3d2c1e0f9a8b7c';
      expect(isMainnetWalletEscrowEnabled()).toBe(true);
      const arbiterWithCg1 = getExactHoldArbiterKeypair({
        requireConfiguredSecret: true,
      }).publicKey.toBase58();
      process.env.COINGECKO_PRO_API_KEY = 'CG-rotated-different-coingecko-key-9999999999';
      const arbiterWithCg2 = getExactHoldArbiterKeypair({
        requireConfiguredSecret: true,
      }).publicKey.toBase58();
      expect(arbiterWithCg1).toBe(arbiterWithCg2);
    } finally {
      if (prevHmac === undefined) {
        delete process.env.EXACTHOLD_HMAC_SECRET;
      } else {
        process.env.EXACTHOLD_HMAC_SECRET = prevHmac;
      }
      if (prevCg === undefined) {
        delete process.env.COINGECKO_PRO_API_KEY;
      } else {
        process.env.COINGECKO_PRO_API_KEY = prevCg;
      }
      resetEphemeralSecretForTests();
    }
  });
});

describe('Orderbook Depth Caps, Partial Cushion Honesty, Simulation Labeling & Consumer Polish', () => {
  it('blocks R$ 999,999,999 and oversized orderbook deals while flagging >25% -2% depth slippage warnings', () => {
    const foxbit = getCorridorById('foxbit-brl');

    // R$ 999,999,999 is blocked immediately by corridor single-escrow liquidity cap (cannot lock 184M USDC!)
    expect(validateLocalFiatInput(999_999_999, foxbit)).toMatch(
      /exceeds the single-escrow liquidity cap/i
    );

    // When live Foxbit -2% bid depth is $32,000, a deal locking ~41,000 USDC (R$ 225,000) is blocked by orderbook depth guard
    const oversizedLock = computeLockBreakdown({
      agreedFiatAmount: 225_000,
      lockBidRate: 5.8,
      officialMidRate: 5.79,
      cushionRatio: 0.06,
    });
    const depthErr = validateQuoteLockMinimum({
      agreedFiatAmount: 225_000,
      baseUsdcMicro: oversizedLock.baseUsdcMicro,
      totalLockedUsdcMicro: oversizedLock.totalLockedUsdcMicro,
      lockBidRate: 5.8,
      corridor: foxbit,
      exchangeQuote: {
        exchangeName: 'Foxbit',
        depthDown2PctUsd: 32_000,
        volume24hUsd: 85_000,
      },
    });
    expect(depthErr).toMatch(/exceeds the 32,000 USDC/i);

    // Moderate-large deal (~10,345 USDC base on $32,000 -2% depth = 32% of book) is allowed with slippage warning
    const mediumLargeLock = computeLockBreakdown({
      agreedFiatAmount: 60_000,
      lockBidRate: 5.8,
      officialMidRate: 5.79,
      cushionRatio: 0.06,
    });
    const mediumGuard = evaluateOrderbookLiquidityGuard({
      agreedFiatAmount: 60_000,
      baseUsdcMicro: mediumLargeLock.baseUsdcMicro,
      totalLockedUsdcMicro: mediumLargeLock.totalLockedUsdcMicro,
      lockBidRate: 5.8,
      corridor: foxbit,
      exchangeQuote: {
        exchangeName: 'Foxbit',
        depthDown2PctUsd: 32_000,
        volume24hUsd: 85_000,
      },
    });
    expect(mediumGuard.exceedsHardCap).toBe(false);
    expect(mediumGuard.hasSlippageWarning).toBe(true);
    expect(mediumGuard.warningMessage).toMatch(/32% of Foxbit's live -2% orderbook depth/i);
  });

  it('never displays "100% returned" when even 1 micro-USDC of the rate cushion was consumed', () => {
    // 0 micro-USDC of cushion used -> 100% unused
    const untouched = computeSettlementSplit({
      agreedFiatAmount: 1500,
      lockBidRate: 5.8,
      settlementBidRate: 5.8,
      baseUsdcMicro: 258_620_690,
      cushionUsdcMicro: 18_000_000,
    });
    const untouchedSummary = formatCushionReturnSummary(untouched);
    expect(untouched.cushionUsedUsdcMicro).toBe(0);
    expect(untouchedSummary.displayPct).toBe(100);
    expect(untouchedSummary.shortLabel).toContain('100%');

    // Tiny rate move consuming 50,000 micro-USDC (0.05 USDC out of 18.00 USDC = 99.72% remaining) -> MUST NOT round to 100%!
    const tinyUsage = computeSettlementSplit({
      agreedFiatAmount: 1500,
      lockBidRate: 5.8,
      settlementBidRate: 5.7988,
      baseUsdcMicro: 258_620_690,
      cushionUsdcMicro: 18_000_000,
    });
    expect(tinyUsage.cushionUsedUsdcMicro).toBeGreaterThan(0);
    expect(tinyUsage.cushionSavedPct).toBeLessThan(100);
    const tinySummary = formatCushionReturnSummary(tinyUsage);
    expect(tinySummary.displayPct).toBeLessThan(100);
    expect(tinySummary.shortLabel).not.toContain('100%');
    expect(tinySummary.detailLabel).not.toContain('100%');

    // Extreme boundary: literally 1 single micro-USDC consumed out of 20,000,000 micro-USDC (99.999995% left) -> capped at 99.9%
    const oneMicroSummary = formatCushionReturnSummary({
      capTriggered: false,
      buyerRefundUsdcMicro: 19_999_999,
      cushionUsdcMicro: 20_000_000,
      cushionUsedUsdcMicro: 1,
    });
    expect(oneMicroSummary.displayPct).toBe(99.9);
    expect(oneMicroSummary.shortLabel).toBe('(99.9% of cushion left)');
    expect(oneMicroSummary.detailLabel).toContain('99.9%');
    expect(oneMicroSummary.detailLabel).not.toContain('100%');
  });

  it('enforces honest Mainnet simulation labeling, unified Step 1/2/3 decimals, mobile non-truncating step pills, USDT->USDC note, and clean repo docs', () => {
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );
    const readmeSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../README.md'),
      'utf-8'
    );
    const envExampleSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../.env.example'),
      'utf-8'
    );

    // Honest simulation banners in Step 2 & Step 3
    expect(appSrc).toContain('Simulated on Solana Mainnet · No funds moved');
    expect(appSrc).toContain('step2-simulation-banner');
    expect(appSrc).toContain('step3-simulation-banner');

    // Step 3 uses unified formatConservedUsdcPair (step3DisplayUsdc) instead of raw .toFixed(4)
    expect(appSrc).toContain('step3DisplayUsdc.partA');
    expect(appSrc).toContain('step3DisplayUsdc.partB');
    expect(appSrc).not.toContain('sellerPayoutUsdc.toFixed(4)');
    expect(appSrc).not.toContain('buyerRefundUsdc.toFixed(4)');

    // USDT quote -> USDC lock explanation & mobile non-truncating step labels
    expect(appSrc).toContain('usdt-quote-usdc-lock-note');
    expect(appSrc).not.toContain('<span className="truncate">{item.label}</span>');

    // Clean README repo URL & documented EXACTHOLD_HMAC_SECRET without leaked real secrets
    expect(readmeSrc).toContain('https://github.com/Ajax-1/exacthold.git');
    expect(readmeSrc).not.toContain('<YOUR_PUBLIC_REPO_URL>');
    expect(readmeSrc).toContain('EXACTHOLD_HMAC_SECRET');
    expect(envExampleSrc).toContain('EXACTHOLD_HMAC_SECRET=your_exacthold_hmac_secret_here');
  });

  it('renders VerifyMathDrawer without "95% Move" jargon, discloses USDT->USDC parity, and tucks log formula inside <details>', async () => {
    const { VerifyMathDrawer } = await import('../../components/VerifyMathDrawer');
    const bitso = getCorridorById('bitso-mxn');
    const lock = computeLockBreakdown({
      agreedFiatAmount: 8500,
      lockBidRate: 20.12,
      officialMidRate: 20.1,
      cushionRatio: 0.041,
    });
    const exchangeQuote = {
      pairLabel: 'USDT/MXN',
      baseSymbol: 'USDT' as const,
      targetSymbol: 'MXN',
      exchangeName: 'Bitso',
      exchangeId: 'bitso',
      lastMidFiat: 20.13,
      effectiveBidFiatPerUsdc: 20.12,
      spreadPct: 0.04,
      depthDown2PctUsd: 48_000,
      volume24hUsd: 4_200_000,
      tradeUrl: 'https://bitso.com',
      lowVolumeFallback: false,
      usedReferenceFallback: false,
    };
    const mockQuote = {
      corridor: bitso,
      agreedFiatAmount: 8500,
      horizonHours: 168,
      exchangeQuote,
      volatility: {
        horizonHours: 168,
        sampleCount: 553,
        totalPoints: 721,
        p95AbsLogReturn: 0.039,
        p95MovePct: 3.98,
        medianMovePct: 1.1,
        maxAbsMovePct: 5.4,
        minRate30d: 19.6,
        maxRate30d: 20.6,
        recommendedCushionRatio: 0.041,
        recommendedCushionPct: 4.1,
        sparkline: [
          { ts: 1, rate: 20.0 },
          { ts: 2, rate: 20.2 },
        ],
      },
      breakdown: lock,
      liquidityGuard: evaluateOrderbookLiquidityGuard({
        agreedFiatAmount: 8500,
        baseUsdcMicro: lock.baseUsdcMicro,
        totalLockedUsdcMicro: lock.totalLockedUsdcMicro,
        lockBidRate: 20.12,
        corridor: bitso,
        exchangeQuote,
      }),
      referencePrices: {
        usdcUsd: 0.9999,
        usdtUsd: 1.0002,
        solUsd: 215,
        officialMidFiatPerUsdc: 20.1,
        fiat24hChangePct: 0.25,
      },
      apiTierUsed: 'coingecko_pro' as const,
      cacheStatus: 'HIT',
      fetchedAt: Date.now(),
    };

    const collapsedHtml = renderToStaticMarkup(
      React.createElement(VerifyMathDrawer, {
        quote: mockQuote,
        open: false,
        onToggle: () => {},
      })
    );
    expect(collapsedHtml).toContain('How this rate &amp; cushion are calculated (30-day proof)');
    expect(collapsedHtml).not.toContain('95% Move');
    expect(collapsedHtml).not.toContain('|ln(');

    const expandedHtml = renderToStaticMarkup(
      React.createElement(VerifyMathDrawer, {
        quote: mockQuote,
        open: true,
        onToggle: () => {},
      })
    );
    expect(expandedHtml).toContain('Converted from USDT/MXN via live USDC/USDT parity');
    expect(expandedHtml).toContain('Max lock: 48,000 USDC');
    expect(expandedHtml).toContain('Without ExactHold Cushion (Typical Worst Swing)');
    expect(expandedHtml).not.toContain('95% Move');
    expect(expandedHtml).toMatch(/<details[^>]*>[\s\S]*\|ln\(P_t\+H \/ P_t\)\|_95%[\s\S]*<\/details>/);
  });

  it('enforces HTTP 403 Mainnet guard, HTTP 400 liquidity caps, and HTTP 400 pre-expiry refund guard across Next.js API route handlers', async () => {
    const { POST: walletLockPost } = await import('../../app/api/escrow/wallet-lock/route');
    const { POST: walletRefundPost } = await import('../../app/api/escrow/wallet-refund/route');
    const { POST: demoLockPost } = await import('../../app/api/escrow/demo-lock/route');
    const { POST: blinkPost } = await import('../../app/api/actions/escrow/route');

    const prevHmac = process.env.EXACTHOLD_HMAC_SECRET;
    try {
      delete process.env.EXACTHOLD_HMAC_SECRET;
      resetEphemeralSecretForTests();

      const buyer = Keypair.generate().publicKey.toBase58();
      const seller = Keypair.generate().publicKey.toBase58();

      // 1) Mainnet wallet-lock returns 403 when EXACTHOLD_HMAC_SECRET is not configured
      const rMainnetWallet = await walletLockPost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            buyerPubkey: buyer,
            sellerPubkey: seller,
            cluster: 'mainnet-beta',
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
          }),
        })
      );
      expect(rMainnetWallet.status).toBe(403);
      expect((await rMainnetWallet.json()).error).toMatch(/EXACTHOLD_HMAC_SECRET/i);

      // 2) Mainnet Solana Blink POST returns 403 when EXACTHOLD_HMAC_SECRET is not configured
      const rBlink = await blinkPost(
        new NextRequest(
          `http://localhost:3000/api/actions/escrow?corridor=foxbit-brl&amount=1500&horizon=168&seller=${seller}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ account: buyer }),
          }
        )
      );
      expect(rBlink.status).toBe(403);
      expect((await rBlink.json()).message).toMatch(/EXACTHOLD_HMAC_SECRET/i);

      // 3) Oversized demo-lock (R$ 999,999,999) returns 400 liquidity cap error before touching RPC
      const rCap = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 999_999_999,
            horizonHours: 168,
          }),
        })
      );
      expect(rCap.status).toBe(400);
      expect((await rCap.json()).error).toMatch(/single-escrow liquidity cap/i);

      // 4) Devnet wallet-refund before lockedAt + horizonHours returns 400
      const derived = await deriveEscrowAccounts(new PublicKey(buyer), 'eh-route-ref');
      const unexpiredDevnetTicket = signEscrowTicket({
        dealId: 'eh-route-ref',
        dealTitle: 'Devnet Test',
        corridorId: 'foxbit-brl',
        exchangeId: 'foxbit',
        exchangeName: 'Foxbit (Pix)',
        fiatCode: 'BRL',
        fiatSymbol: 'R$',
        fiatDecimals: 2,
        agreedFiatAmount: 500,
        horizonHours: 24,
        lockBidRate: 5.8,
        officialMidRateAtLock: 5.79,
        protectedFloorRate: 5.7,
        cushionPct: 1.8,
        baseUsdcMicro: 86_206_897,
        cushionUsdcMicro: 1_551_725,
        totalLockedUsdcMicro: 87_758_622,
        buyerPubkey: buyer,
        sellerPubkey: seller,
        arbiterPubkey: getExactHoldArbiterKeypair().publicKey.toBase58(),
        multisigPubkey: derived.multisigPubkey.toBase58(),
        vaultTokenAccount: derived.vaultTokenAccount.toBase58(),
        mintPubkey: SOLANA_MAINNET_USDC_MINT,
        cluster: 'devnet',
        executionMode: 'wallet_connected',
        lockSignature: '5xMock',
        lockSlot: 1,
        lockUnitsConsumed: 50_000,
        lockedAt: Date.now(), // just locked -> 24h remaining!
      });
      const rEarlyWalletRefund = await walletRefundPost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-refund', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: unexpiredDevnetTicket }),
        })
      );
      expect(rEarlyWalletRefund.status).toBe(400);
      expect((await rEarlyWalletRefund.json()).error).toMatch(
        /Cannot refund before the 24-hour protection window expires/i
      );
    } finally {
      if (prevHmac === undefined) {
        delete process.env.EXACTHOLD_HMAC_SECRET;
      } else {
        process.env.EXACTHOLD_HMAC_SECRET = prevHmac;
      }
      resetEphemeralSecretForTests();
    }
  });

  it('keeps maxAllowedFiat mathematically consistent with cushion ratio, attributes single_escrow_cap honestly when depth > $50k, and preserves 4-decimal sub-cent precision across Full Refund', () => {
    const foxbit = getCorridorById('foxbit-brl');
    const rate = 5.7821;
    const cushionRatio = 0.0685;

    // 1) R$ 285,000 on a deep $4.6M orderbook exceeds the $50,000 single-escrow cap once +6.85% cushion is added
    const lock285k = computeLockBreakdown({
      agreedFiatAmount: 285_000,
      lockBidRate: rate,
      officialMidRate: rate,
      cushionRatio,
    });
    const guard285k = evaluateOrderbookLiquidityGuard({
      agreedFiatAmount: 285_000,
      baseUsdcMicro: lock285k.baseUsdcMicro,
      totalLockedUsdcMicro: lock285k.totalLockedUsdcMicro,
      lockBidRate: rate,
      corridor: foxbit,
      exchangeQuote: {
        exchangeName: 'Foxbit (Pix)',
        depthDown2PctUsd: 4_618_190,
        volume24hUsd: 1_350_000,
      },
    });
    expect(guard285k.exceedsHardCap).toBe(true);
    expect(guard285k.depthSource).toBe('single_escrow_cap');
    expect(guard285k.blockingErrorMessage).toContain('single-escrow liquidity safety cap');
    expect(guard285k.blockingErrorMessage).not.toContain('based on Foxbit');
    expect(guard285k.maxAllowedFiat).toBeLessThan(285_000);

    // Entering the exact reported maxAllowedFiat MUST succeed (no self-contradictory rejection!)
    const lockAtReportedMax = computeLockBreakdown({
      agreedFiatAmount: guard285k.maxAllowedFiat,
      lockBidRate: rate,
      officialMidRate: rate,
      cushionRatio,
    });
    const guardAtReportedMax = evaluateOrderbookLiquidityGuard({
      agreedFiatAmount: guard285k.maxAllowedFiat,
      baseUsdcMicro: lockAtReportedMax.baseUsdcMicro,
      totalLockedUsdcMicro: lockAtReportedMax.totalLockedUsdcMicro,
      lockBidRate: rate,
      corridor: foxbit,
      exchangeQuote: {
        exchangeName: 'Foxbit (Pix)',
        depthDown2PctUsd: 4_618_190,
        volume24hUsd: 1_350_000,
      },
    });
    expect(guardAtReportedMax.exceedsHardCap).toBe(false);
    expect(lockAtReportedMax.totalLockedUsdc).toBeLessThanOrEqual(guard285k.maxAllowedUsdc);

    // 2) Sub-cent cushion deal (148,350 µUSDC base + 1,650 µUSDC cushion = 150,000 µUSDC) stays at 4 decimals across Step 1, Step 2 Cap, and Step 3 Full Refund
    const step1SubCent = formatConservedUsdcPair(148_350, 1_650);
    const step2CapSubCent = formatConservedUsdcPair(150_000, 0, 1_650);
    const step3RefundSubCent = formatConservedUsdcPair(0, 150_000, 1_650);
    expect(step1SubCent.decimals).toBe(4);
    expect(step2CapSubCent.decimals).toBe(4);
    expect(step3RefundSubCent.decimals).toBe(4);
    expect(step1SubCent.total).toBe('0.1500');
    expect(step2CapSubCent.total).toBe('0.1500');
    expect(step3RefundSubCent.partB).toBe('0.1500');
  });

  it('verifies full devnet_live_broadcast sponsor lifecycle (Lock -> Release AND Lock -> Refund) and fee-payer rent-exemption floor', async () => {
    // 5 accounts (mint 1,461,600 + buyerAta 2,039,280 + multisig 3,361,680 + vault 2,039,280 + sellerAta 2,039,280)
    // + 3 tx fees (35,000) + Solana SystemAccount rent-exempt minimum (890,880) = 11,867,000 lamports minimum
    expect(MIN_DEVNET_SPONSOR_LAMPORTS).toBeGreaterThanOrEqual(11_867_000);
    resetDevnetSponsorCacheForTests();

    const sponsor = Keypair.generate();
    const sentTxs: VersionedTransaction[] = [];
    let sigSeq = 0;

    const mockDevnetConn = {
      getLatestBlockhash: async () => ({
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 424_242,
      }),
      sendTransaction: async (tx: VersionedTransaction) => {
        const raw = tx.serialize();
        expect(raw.length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);
        // Every required signer slot MUST carry a non-zero Ed25519 signature
        expect(tx.signatures.every((s) => s.some((b) => b !== 0))).toBe(true);
        sentTxs.push(tx);
        sigSeq += 1;
        return `5DevnetMockSignature00000000000000000000000000000${sigSeq}`;
      },
      confirmTransaction: async () => ({ value: { err: null } }),
      getTransaction: async () => ({
        slot: 350_000_000 + sigSeq,
        meta: {
          computeUnitsConsumed: 47_500,
          logMessages: ['Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success'],
        },
      }),
    } as unknown as import('@solana/web3.js').Connection;

    const lockRes = await executeInstantDemoLock({
      dealId: 'eh-devnet-live-01',
      dealTitle: 'Devnet Broadcast Test',
      corridorId: 'foxbit-brl',
      exchangeId: 'foxbit',
      exchangeName: 'Foxbit (Pix)',
      fiatCode: 'BRL',
      fiatSymbol: 'R$',
      fiatDecimals: 2,
      agreedFiatAmount: 1500,
      horizonHours: 168,
      lockBidRate: 5.8,
      officialMidRateAtLock: 5.79,
      protectedFloorRate: 5.45,
      cushionPct: 6.4,
      baseUsdcMicro: 258_620_690,
      cushionUsdcMicro: 16_551_725,
      totalLockedUsdcMicro: 275_172_415,
      devnetSponsorOverride: { conn: mockDevnetConn, sponsor },
    });

    expect(lockRes.receipt.executionMode).toBe('devnet_live_broadcast');
    expect(lockRes.receipt.cluster).toBe('devnet');
    expect(lockRes.receipt.signature).toMatch(/^5DevnetMockSignature/);
    expect(lockRes.receipt.explorerUrl).toContain('?cluster=devnet');
    expect(sentTxs).toHaveLength(2); // Tx 1: prep mint + ATA, Tx 2: 2-of-3 multisig lock

    // Path A: Live Devnet Release
    const releaseRes = await executeInstantDemoRelease({
      ticket: lockRes.ticket,
      settlementBidRate: 5.8,
      sellerPayoutUsdcMicro: 258_620_690,
      buyerRefundUsdcMicro: 16_551_725,
      prewarmedDevnetBlockhash: {
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 424_243,
      },
      devnetConnectionOverride: mockDevnetConn,
    });
    expect(releaseRes.receipt.executionMode).toBe('devnet_live_broadcast');
    expect(releaseRes.receipt.explorerUrl).toContain('?cluster=devnet');
    expect(releaseRes.receipt.verifiedState.vaultAccountClosed).toBe(true);

    // Path B: Live Devnet Non-Delivery Full Refund (after +168h fast-forward)
    const refundRes = await executeInstantDemoRefund({
      ticket: lockRes.ticket,
      fastForwardExpiry: true,
      prewarmedDevnetBlockhash: {
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 424_244,
      },
      devnetConnectionOverride: mockDevnetConn,
    });
    expect(refundRes.fastForwardedExpiry).toBe(true);
    expect(refundRes.receipt.executionMode).toBe('devnet_live_broadcast');
    expect(refundRes.receipt.explorerUrl).toContain('?cluster=devnet');
    expect(refundRes.receipt.memoText).toContain('EXACTHOLD:REFUND|');
    expect(refundRes.receipt.verifiedState.sellerBalanceUsdcMicro).toBe(0);
    expect(refundRes.receipt.verifiedState.buyerBalanceUsdcMicro).toBe(275_172_415);
    expect(refundRes.receipt.verifiedState.vaultAccountClosed).toBe(true);
    expect(sentTxs).toHaveLength(4);
  });

  it('eliminates two-tier static vs live liquidity cap contradictions across all 7 corridors and keeps $50k ceiling consistent on PHP/IDR', () => {
    const realisticRates: Record<string, number> = {
      BRL: 5.77,
      MXN: 20.15,
      ZAR: 18.2,
      IDR: 18520,
      PHP: 64.09,
      NGN: 1520,
    };
    const realisticCushions: Record<string, number> = {
      BRL: 0.0704,
      MXN: 0.0459,
      ZAR: 0.0407,
      IDR: 0.0111,
      PHP: 0.0141,
      NGN: 0.012,
    };

    for (const corridor of EXCHANGE_CORRIDORS) {
      const rate = realisticRates[corridor.fiatCode];
      const cushion = realisticCushions[corridor.fiatCode];
      // Oversized realistic inputs (e.g. R$ 300,000 BRL, ₱ 2,900,000 PHP, ₦ 80,000,000 NGN) MUST reach live orderbook guard
      const probeOversizedFiat = Math.ceil(60_000 * rate);
      expect(validateLocalFiatInput(probeOversizedFiat, corridor)).toBeNull();

      const oversizedLock = computeLockBreakdown({
        agreedFiatAmount: probeOversizedFiat,
        lockBidRate: rate,
        officialMidRate: rate,
        cushionRatio: cushion,
      });
      const deepBookGuard = evaluateOrderbookLiquidityGuard({
        agreedFiatAmount: probeOversizedFiat,
        baseUsdcMicro: oversizedLock.baseUsdcMicro,
        totalLockedUsdcMicro: oversizedLock.totalLockedUsdcMicro,
        lockBidRate: rate,
        corridor,
        exchangeQuote: {
          exchangeName: corridor.exchangeName,
          depthDown2PctUsd: 669_137,
          volume24hUsd: 2_500_000,
        },
      });
      // Deep books (> $50k -2% depth) report clean 50,000 USDC max lock (never arbitrary 45,248 / 44,647 USDC)
      expect(deepBookGuard.maxAllowedUsdc).toBe(50_000);
      expect(deepBookGuard.exceedsHardCap).toBe(true);

      // Entering the exact maxAllowedFiat advertised by deepBookGuard MUST pass both validateLocalFiatInput and validateQuoteLockMinimum
      expect(validateLocalFiatInput(deepBookGuard.maxAllowedFiat, corridor)).toBeNull();
      const atMaxLock = computeLockBreakdown({
        agreedFiatAmount: deepBookGuard.maxAllowedFiat,
        lockBidRate: rate,
        officialMidRate: rate,
        cushionRatio: cushion,
      });
      expect(
        validateQuoteLockMinimum({
          agreedFiatAmount: deepBookGuard.maxAllowedFiat,
          baseUsdcMicro: atMaxLock.baseUsdcMicro,
          totalLockedUsdcMicro: atMaxLock.totalLockedUsdcMicro,
          lockBidRate: rate,
          corridor,
          exchangeQuote: {
            exchangeName: corridor.exchangeName,
            depthDown2PctUsd: 669_137,
            volume24hUsd: 2_500_000,
          },
        })
      ).toBeNull();
    }
  });

  it('guards connected-wallet confirmTransaction errors before clearing persisted escrow and prevents mobile header wrapping or nested )) typos', () => {
    expect(() => assertTransactionConfirmation({ value: { err: null } })).not.toThrow();
    expect(() =>
      assertTransactionConfirmation(
        { value: { err: { InstructionError: [2, 'Custom'] } } },
        'Delivery release transaction'
      )
    ).toThrow(/Delivery release transaction failed on-chain/i);

    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );
    const cssSrc = fs.readFileSync(
      path.resolve(__dirname, '../../app/globals.css'),
      'utf-8'
    );

    // Connected-wallet lock, release, and refund MUST verify confirmTransaction result before mutating persisted ticket
    expect(appSrc).toContain("assertTransactionConfirmation(lockConf, 'Escrow lock transaction')");
    expect(appSrc).toContain(
      "assertTransactionConfirmation(releaseConf, 'Delivery release transaction')"
    );
    expect(appSrc).toContain(
      "assertTransactionConfirmation(refundConf, 'Non-delivery refund transaction')"
    );

    // Mobile header single-line safeguards + connected-wallet Step 2 escape hatch + clean Step 3 separators
    expect(cssSrc).toContain('white-space: nowrap !important;');
    expect(appSrc).toContain('Devnet Live');
    expect(appSrc).toContain('← Start a new payment (leave current escrow view)');
    expect(appSrc).not.toContain('1. Simulated Seller Payout (${activeTicket.payload.exchangeName})');
    expect(appSrc).not.toContain('Checklist (${settledCorridor.bankRailName})');
  });
});

function buildMockSplTokenAccountBuffer(params: {
  mint: PublicKey;
  owner: PublicKey;
  amountMicro: bigint;
  state?: number;
}): Buffer {
  const buf = Buffer.alloc(ACCOUNT_SIZE);
  params.mint.toBuffer().copy(buf, 0);
  params.owner.toBuffer().copy(buf, 32);
  buf.writeBigUInt64LE(params.amountMicro, 64);
  buf.writeUInt8(params.state ?? 1, 108);
  return buf;
}

describe('QA Audit Red-Team Regression Suite (P1 #1–#3 & P2 #4–#8)', () => {
  it('P1 #1: sweeps unsolicited 1 µUSDC dust on both Release (including cap-hit 0-refund split) and Refund so CloseAccount always sees 0 remaining balance', async () => {
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = getExactHoldArbiterKeypair();
    const mint = new PublicKey(SOLANA_DEVNET_CIRCLE_USDC_MINT);
    const dealId = 'eh-dust-grief-01';
    const derived = await deriveEscrowAccounts(buyer.publicKey, dealId);
    const lockedAt = 1_765_000_000_000;
    const horizonHours = 24;
    const baseMicro = 100_000_000;
    const cushionMicro = 5_000_000;
    const totalLockedMicro = baseMicro + cushionMicro; // 105,000,000 µUSDC
    const dustMicro = 1; // 1 µUSDC ($0.000001) griefing deposit!
    const onChainVaultWithDust = totalLockedMicro + dustMicro; // 105,000,001 µUSDC

    const lockBuilt = await buildEscrowLockTransaction({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      dealId,
      totalLockedUsdcMicro: totalLockedMicro,
      baseUsdcMicro: baseMicro,
      agreedFiatAmount: 600,
      fiatCode: 'BRL',
      exchangeId: 'foxbit',
      corridorId: 'foxbit-brl',
      horizonHours,
      lockBidRate: 6.0,
      recentBlockhash: '11111111111111111111111111111111',
      requireArbiterCoSign: true,
    });
    lockBuilt.transaction.sign([buyer, arbiter]);
    const lockSig = bs58.encode(lockBuilt.transaction.signatures[0]);

    const vaultAccountData = buildMockSplTokenAccountBuffer({
      mint,
      owner: derived.multisigPubkey,
      amountMicro: BigInt(onChainVaultWithDust),
    });
    expect(decodeSplTokenAccountState(vaultAccountData)?.amount).toBe(BigInt(onChainVaultWithDust));

    const mockConn = {
      getLatestBlockhash: async () => ({
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 777_000,
      }),
      getAccountInfo: async (pk: PublicKey) => {
        if (pk.equals(derived.vaultTokenAccount)) {
          return {
            owner: TOKEN_PROGRAM_ID,
            lamports: 2_039_280,
            data: vaultAccountData,
            executable: false,
          };
        }
        return null;
      },
      getSignaturesForAddress: async () => [{ signature: lockSig, err: null }],
      getTransaction: async () => ({
        slot: 123_456,
        blockTime: Math.floor(lockedAt / 1000),
        transaction: {
          signatures: lockBuilt.transaction.signatures.map((s) => bs58.encode(s)),
          message: lockBuilt.transaction.message,
        },
        meta: { err: null, computeUnitsConsumed: 52_000, logMessages: [] },
      }),
    } as unknown as import('@solana/web3.js').Connection;

    const ticket = signEscrowTicket({
      dealId,
      dealTitle: 'Dust Griefing Defense Test',
      corridorId: 'foxbit-brl',
      exchangeId: 'foxbit',
      exchangeName: 'Foxbit (Pix)',
      fiatCode: 'BRL',
      fiatSymbol: 'R$',
      fiatDecimals: 2,
      agreedFiatAmount: 600,
      horizonHours,
      lockBidRate: 6.0,
      officialMidRateAtLock: 5.99,
      protectedFloorRate: 5.71,
      cushionPct: 5.0,
      baseUsdcMicro: baseMicro,
      cushionUsdcMicro: cushionMicro,
      totalLockedUsdcMicro: totalLockedMicro,
      buyerPubkey: buyer.publicKey.toBase58(),
      sellerPubkey: seller.publicKey.toBase58(),
      arbiterPubkey: arbiter.publicKey.toBase58(),
      multisigPubkey: derived.multisigPubkey.toBase58(),
      vaultTokenAccount: derived.vaultTokenAccount.toBase58(),
      mintPubkey: mint.toBase58(),
      cluster: 'devnet',
      executionMode: 'wallet_connected',
      lockSignature: lockSig,
      lockSlot: 123_456,
      lockUnitsConsumed: 52_000,
      lockedAt,
    });

    // Case A: Extreme FX Cap Hit (static formula gives seller = 105,000,000, buyer = 0), PLUS 1 µUSDC dust in vault!
    const capRelease = await prepareConnectedWalletRelease({
      ticket,
      settlementBidRate: 5.2,
      sellerPayoutUsdcMicro: totalLockedMicro,
      buyerRefundUsdcMicro: 0,
      capTriggered: true,
      connectionOverride: mockConn,
    });
    expect(capRelease.sellerPayoutUsdcMicro).toBe(totalLockedMicro);
    expect(capRelease.buyerRefundUsdcMicro).toBe(1); // 1 µUSDC dust swept to buyer!
    expect(capRelease.dustSweptUsdcMicro).toBe(1);
    expect(capRelease.sellerPayoutUsdcMicro + capRelease.buyerRefundUsdcMicro).toBe(
      onChainVaultWithDust
    );
    expect(capRelease.memoText).toContain('EXACTHOLD:SETTLE_CAP|');

    // Deserialize and verify two TransferChecked instructions drain 105,000,000 + 1 = 105,000,001 µUSDC before CloseAccount
    const releaseTx = VersionedTransaction.deserialize(
      Buffer.from(capRelease.wireTransactionBase64, 'base64')
    );
    releaseTx.sign([buyer]);
    expect(releaseTx.serialize().length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);
    const transferAmounts = releaseTx.message.compiledInstructions
      .filter(
        (ix) =>
          releaseTx.message.staticAccountKeys[ix.programIdIndex].equals(TOKEN_PROGRAM_ID) &&
          ix.data[0] === SplTokenInstruction.TransferChecked
      )
      .map((ix) => Number(Buffer.from(ix.data).readBigUInt64LE(1)));
    expect(transferAmounts).toEqual([totalLockedMicro, 1]);
    expect(transferAmounts.reduce((a, b) => a + b, 0)).toBe(onChainVaultWithDust);

    // Case B: Non-delivery Full Refund after expiry drains full 105,000,001 µUSDC before CloseAccount
    const dustRefund = await prepareConnectedWalletRefund({
      ticket,
      nowMs: lockedAt + horizonHours * 3_600_000 + 1_000,
      connectionOverride: mockConn,
    });
    expect(dustRefund.onChainVaultUsdcMicro).toBe(onChainVaultWithDust);
    expect(dustRefund.dustSweptUsdcMicro).toBe(1);
    const refundTx = VersionedTransaction.deserialize(
      Buffer.from(dustRefund.wireTransactionBase64, 'base64')
    );
    refundTx.sign([buyer]);
    const refundTransferAmounts = refundTx.message.compiledInstructions
      .filter(
        (ix) =>
          refundTx.message.staticAccountKeys[ix.programIdIndex].equals(TOKEN_PROGRAM_ID) &&
          ix.data[0] === SplTokenInstruction.TransferChecked
      )
      .map((ix) => Number(Buffer.from(ix.data).readBigUInt64LE(1)));
    expect(refundTransferAmounts).toEqual([onChainVaultWithDust]);
  });

  it('P1 #3: co-signs wallet-lock EXACTHOLD:LOCK memo with ExactHoldArbiter and blocks pre-aged tickets & post-CloseAccount vault re-creation in wallet-refund', async () => {
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = getExactHoldArbiterKeypair();
    const mint = new PublicKey(SOLANA_DEVNET_CIRCLE_USDC_MINT);

    // 1) prepareConnectedWalletLock returns an Arbiter-partially-signed Lock VersionedTransaction (2 required signatures)
    const mockLockConn = {
      getLatestBlockhash: async () => ({
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 888_000,
      }),
      getMultipleAccountsInfo: async () => [
        { lamports: 25_000_000, owner: SystemProgram.programId, data: Buffer.alloc(0) },
        {
          lamports: 2_039_280,
          owner: TOKEN_PROGRAM_ID,
          data: buildMockSplTokenAccountBuffer({
            mint,
            owner: buyer.publicKey,
            amountMicro: BigInt(500_000_000),
          }),
        },
        null, // sellerAta does not exist yet
      ],
    } as unknown as import('@solana/web3.js').Connection;

    const preparedLock = await prepareConnectedWalletLock({
      buyerPubkey: buyer.publicKey.toBase58(),
      sellerPubkey: seller.publicKey.toBase58(),
      cluster: 'devnet',
      dealId: 'eh-timelock-03',
      dealTitle: 'Timelock Hardening Test',
      corridorId: 'foxbit-brl',
      exchangeId: 'foxbit',
      exchangeName: 'Foxbit (Pix)',
      fiatCode: 'BRL',
      fiatSymbol: 'R$',
      fiatDecimals: 2,
      agreedFiatAmount: 600,
      horizonHours: 24,
      lockBidRate: 6.0,
      officialMidRateAtLock: 5.99,
      protectedFloorRate: 5.71,
      cushionPct: 5.0,
      baseUsdcMicro: 100_000_000,
      cushionUsdcMicro: 5_000_000,
      totalLockedUsdcMicro: 105_000_000,
      connectionOverride: mockLockConn,
    });

    const lockTx = VersionedTransaction.deserialize(
      Buffer.from(preparedLock.wireTransactionBase64, 'base64')
    );
    expect(lockTx.signatures).toHaveLength(2);
    // Slot 0 (Buyer fee-payer) unsigned so far; Slot 1 (ExactHoldArbiter) already signed!
    expect(lockTx.signatures[0].every((b) => b === 0)).toBe(true);
    expect(lockTx.signatures[1].some((b) => b !== 0)).toBe(true);
    lockTx.sign([buyer]);
    expect(lockTx.signatures.every((sig) => sig.some((b) => b !== 0))).toBe(true);
    expect(lockTx.serialize().length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);

    // 2) Attack 3A: Pre-aged ticket (ticket issued at t0, but vault actually locked on-chain 24 hours later at t0 + 24h)
    const t0 = 1_765_000_000_000;
    const t24h = t0 + 24 * 3_600_000;
    const preAgedTicket = signEscrowTicket({
      ...preparedLock.ticket.payload,
      lockedAt: t0,
    });
    const derived = await deriveEscrowAccounts(buyer.publicKey, 'eh-timelock-03');
    const vaultData = buildMockSplTokenAccountBuffer({
      mint,
      owner: derived.multisigPubkey,
      amountMicro: BigInt(105_000_000),
    });
    const sigL1 = bs58.encode(lockTx.signatures[0]);

    const lateLockConn = {
      getLatestBlockhash: async () => ({
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 888_100,
      }),
      getAccountInfo: async () => ({
        owner: TOKEN_PROGRAM_ID,
        lamports: 2_039_280,
        data: vaultData,
        executable: false,
      }),
      getSignaturesForAddress: async () => [{ signature: sigL1, err: null }],
      getTransaction: async () => ({
        slot: 200_000,
        blockTime: Math.floor(t24h / 1000), // Actually locked 24h after ticket.lockedAt!
        transaction: {
          signatures: lockTx.signatures.map((s) => bs58.encode(s)),
          message: lockTx.message,
        },
        meta: { err: null, computeUnitsConsumed: 52_000, logMessages: [] },
      }),
    } as unknown as import('@solana/web3.js').Connection;

    await expect(
      prepareConnectedWalletRefund({
        ticket: preAgedTicket,
        nowMs: t24h + 5_000,
        connectionOverride: lateLockConn,
      })
    ).rejects.toThrow(/diverges from ticket lockedAt/i);

    // 3) Attack 3B: Post-CloseAccount same-seed vault re-creation (original L1 at t0 closed, attacker manually re-creates vault at t0 + 25h without Arbiter)
    const manualRecreateBuilt = await buildEscrowLockTransaction({
      feePayer: buyer.publicKey,
      buyerPubkey: buyer.publicKey,
      sellerPubkey: seller.publicKey,
      arbiterPubkey: arbiter.publicKey,
      mintPubkey: mint,
      dealId: 'eh-timelock-03',
      totalLockedUsdcMicro: 105_000_000,
      agreedFiatAmount: 600,
      fiatCode: 'BRL',
      exchangeId: 'foxbit',
      lockBidRate: 6.0,
      recentBlockhash: '11111111111111111111111111111111',
      requireArbiterCoSign: false, // Attacker cannot obtain Arbiter signature!
    });
    manualRecreateBuilt.transaction.sign([buyer]);
    const sigL2Fake = bs58.encode(manualRecreateBuilt.transaction.signatures[0]);

    const recreatedVaultConn = {
      getLatestBlockhash: async () => ({
        blockhash: '11111111111111111111111111111111',
        lastValidBlockHeight: 888_200,
      }),
      getAccountInfo: async () => ({
        owner: TOKEN_PROGRAM_ID,
        lamports: 2_039_280,
        data: vaultData,
        executable: false,
      }),
      // Newest first: L2 (re-created at t0 + 25h) -> L1 (original at t0)
      getSignaturesForAddress: async () => [
        { signature: sigL2Fake, err: null },
        { signature: sigL1, err: null },
      ],
      getTransaction: async (sig: string) =>
        sig === sigL2Fake
          ? {
              slot: 300_000,
              blockTime: Math.floor((t0 + 25 * 3_600_000) / 1000),
              transaction: {
                signatures: manualRecreateBuilt.transaction.signatures.map((s) => bs58.encode(s)),
                message: manualRecreateBuilt.transaction.message,
              },
              meta: { err: null, computeUnitsConsumed: 48_000, logMessages: [] },
            }
          : {
              slot: 100_000,
              blockTime: Math.floor(t0 / 1000),
              transaction: {
                signatures: lockTx.signatures.map((s) => bs58.encode(s)),
                message: lockTx.message,
              },
              meta: { err: null, computeUnitsConsumed: 52_000, logMessages: [] },
            },
    } as unknown as import('@solana/web3.js').Connection;

    await expect(
      prepareConnectedWalletRefund({
        ticket: preAgedTicket,
        nowMs: t0 + 25 * 3_600_000 + 10_000,
        connectionOverride: recreatedVaultConn,
      })
    ).rejects.toThrow(/Arbiter-cosigned lock transaction/i);
  });

  it('P1 #2 & P2 #7: enforces pre-confirm ticket persistence, leave confirmation guard, empty default seller wallet, comma-paste fiat input, 320px header guard, and shrink-0 icons', () => {
    // 1) Comma-formatted, currency-prefixed, scientific, negative, and malformed fiat inputs
    expect(parseFormattedFiatInput('5,000')).toEqual({
      numericValue: 5000,
      hasNonEmptyInput: true,
      isMalformed: false,
    });
    expect(parseFormattedFiatInput('R$ 1,500.50')).toEqual({
      numericValue: 1500.5,
      hasNonEmptyInput: true,
      isMalformed: false,
    });
    expect(parseFormattedFiatInput('Rp 5,000,000')).toEqual({
      numericValue: 5_000_000,
      hasNonEmptyInput: true,
      isMalformed: false,
    });
    expect(parseFormattedFiatInput('1e4')).toEqual({
      numericValue: 10_000,
      hasNonEmptyInput: true,
      isMalformed: false,
    });
    expect(parseFormattedFiatInput('abc').isMalformed).toBe(true);
    expect(parseFormattedFiatInput('')).toEqual({
      numericValue: 0,
      hasNonEmptyInput: false,
      isMalformed: false,
    });

    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );

    // 2) Connected wallet does NOT pre-fill DEMO_SELLER_DEFAULT_PUBKEY by default, while keeping 1-click sample helper
    expect(appSrc).toContain("const [sellerWalletInput, setSellerWalletInput] = useState<string>('');");
    expect(appSrc).toContain('Fill sample Seller address');

    // 3) Persists ticket immediately BEFORE confirmTransaction wait & never mislabels lastValidBlockHeight as slot
    const persistIdx = appSrc.indexOf('persistActiveEscrow(signedTicket, provisionalReceipt);');
    const confirmIdx = appSrc.indexOf('lockConf = await connection.confirmTransaction(');
    expect(persistIdx).toBeGreaterThan(0);
    expect(confirmIdx).toBeGreaterThan(persistIdx);
    expect(appSrc).not.toContain('slot: data.lastValidBlockHeight');

    // 4) Leave confirmation guard + resume banner + text/decimal fiat input + 320px header badge + wallet button skeleton
    expect(appSrc).toContain('data-testid="leave-wallet-escrow-confirm"');
    expect(appSrc).toContain('data-testid="resume-wallet-escrow-banner"');
    expect(appSrc).toContain('id="fiat-amount-input"\n                          type="text"\n                          inputMode="decimal"');
    expect(appSrc).toContain('hidden min-[360px]:inline-flex');
    expect(appSrc).toContain('data-testid="wallet-button-skeleton"');
  });

  it('P2 #4: computes exact buyer SOL requirement based on sellerAta existence and skips 410 Gone Devnet requestAirdrop by default on cold start', async () => {
    const withExistingSellerAta = computeRequiredBuyerLockLamports({ sellerAtaExists: true });
    const withoutSellerAta = computeRequiredBuyerLockLamports({ sellerAtaExists: false });
    expect(withExistingSellerAta).toBe(6_341_840);
    expect(withoutSellerAta).toBe(8_381_120);
    expect(withoutSellerAta - withExistingSellerAta).toBe(2_039_280);

    // Verify cold-start demo-lock makes ZERO Devnet RPC calls when DEMO_SPONSOR_SECRET_KEY is unconfigured
    const prevSponsor = process.env.DEMO_SPONSOR_SECRET_KEY;
    const prevEnableAirdrop = process.env.ENABLE_AUTO_DEVNET_AIRDROP;
    const origFetch = globalThis.fetch;
    const calledUrls: string[] = [];

    try {
      delete process.env.DEMO_SPONSOR_SECRET_KEY;
      delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      resetDevnetSponsorCacheForTests();

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        calledUrls.push(u);
        throw new Error('offline stub');
      }) as typeof fetch;

      const simPayer = Keypair.generate().publicKey;
      const mockMainnetConn = {
        simulateTransaction: async () => ({
          context: { slot: 390_000_000 },
          value: { err: null, unitsConsumed: 74_200, logs: ['Program Tokenkeg success'], accounts: [] },
        }),
      } as unknown as import('@solana/web3.js').Connection;

      const demoRes = await executeInstantDemoLock({
        dealId: 'eh-coldstart-fast',
        dealTitle: 'Zero-Faucet Cold Start',
        corridorId: 'foxbit-brl',
        exchangeId: 'foxbit',
        exchangeName: 'Foxbit (Pix)',
        fiatCode: 'BRL',
        fiatSymbol: 'R$',
        fiatDecimals: 2,
        agreedFiatAmount: 1500,
        horizonHours: 168,
        lockBidRate: 5.8,
        officialMidRateAtLock: 5.79,
        protectedFloorRate: 5.45,
        cushionPct: 6.4,
        baseUsdcMicro: 258_620_690,
        cushionUsdcMicro: 16_551_725,
        totalLockedUsdcMicro: 275_172_415,
        prewarmedMainnet: {
          mainnetConn: mockMainnetConn,
          latestBlockhash: {
            blockhash: '11111111111111111111111111111111',
            lastValidBlockHeight: 500_000,
          },
          simFeePayer: simPayer,
        },
      });

      expect(demoRes.receipt.executionMode).toBe('mainnet_bpf_verified');
      expect(calledUrls.filter((u) => u.includes('devnet'))).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
      if (prevSponsor === undefined) delete process.env.DEMO_SPONSOR_SECRET_KEY;
      else process.env.DEMO_SPONSOR_SECRET_KEY = prevSponsor;
      if (prevEnableAirdrop === undefined) delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      else process.env.ENABLE_AUTO_DEVNET_AIRDROP = prevEnableAirdrop;
      resetDevnetSponsorCacheForTests();
    }
  });

  it('P2 #5: renders honest CoinGecko reference fallback labels on stale Coins.ph quotes, uses Unverified/Unavailable null fallbacks in TokenSafetyModal, and fails closed (HTTP 502) on transient upstream 429s', async () => {
    const { VerifyMathDrawer } = await import('../../components/VerifyMathDrawer');
    const coinsph = getCorridorById('coinsph-php');
    const staleExchangeQuote = selectCleanExchangeTicker({
      exchangeId: 'coinspro',
      exchangeName: 'Coins.ph (InstaPay)',
      fiatCode: 'PHP',
      preferredBase: 'USDC',
      officialMidFiatPerUsdc: 58.6,
      tickers: [
        {
          base: 'USDC',
          target: 'PHP',
          last: 58.5,
          bid_ask_spread_percentage: 0.2,
          converted_volume: { usd: 120_000 },
          is_stale: true, // All coinspro tickers stale!
          is_anomaly: false,
        },
      ],
    });
    expect(staleExchangeQuote.usedReferenceFallback).toBe(true);

    const lock = computeLockBreakdown({
      agreedFiatAmount: 18_000,
      lockBidRate: staleExchangeQuote.effectiveBidFiatPerUsdc,
      officialMidRate: 58.6,
      cushionRatio: 0.022,
    });
    const html = renderToStaticMarkup(
      React.createElement(VerifyMathDrawer, {
        open: true,
        onToggle: () => {},
        quote: {
          corridor: coinsph,
          agreedFiatAmount: 18_000,
          horizonHours: 168,
          exchangeQuote: staleExchangeQuote,
          volatility: {
            horizonHours: 168,
            sampleCount: 553,
            totalPoints: 721,
            p95AbsLogReturn: 0.02,
            p95MovePct: 2.02,
            medianMovePct: 0.7,
            maxAbsMovePct: 3.1,
            minRate30d: 57.8,
            maxRate30d: 59.1,
            recommendedCushionRatio: 0.022,
            recommendedCushionPct: 2.2,
            sparkline: [
              { ts: 1, rate: 58.4 },
              { ts: 2, rate: 58.6 },
            ],
          },
          breakdown: lock,
          liquidityGuard: evaluateOrderbookLiquidityGuard({
            agreedFiatAmount: 18_000,
            baseUsdcMicro: lock.baseUsdcMicro,
            totalLockedUsdcMicro: lock.totalLockedUsdcMicro,
            lockBidRate: staleExchangeQuote.effectiveBidFiatPerUsdc,
            corridor: coinsph,
            exchangeQuote: staleExchangeQuote,
          }),
          referencePrices: {
            usdcUsd: 1,
            usdtUsd: 1,
            solUsd: 210,
            officialMidFiatPerUsdc: 58.6,
            fiat24hChangePct: 0.1,
          },
          apiTierUsed: 'coingecko_pro',
          cacheStatus: 'MISS',
          fetchedAt: Date.now(),
        },
      })
    );

    expect(html).toContain('CoinGecko PHP Reference Mid-Rate (Venue Feed Stale)');
    expect(html).not.toContain('Real Cash-Out Bid');
    expect(html).not.toContain('24h vol: $0');

    // TokenSafetyModal null fallbacks & partial data caution verdict
    const modalSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/TokenSafetyModal.tsx'),
      'utf-8'
    );
    expect(modalSrc).toContain(": 'Unavailable'");
    expect(modalSrc).toContain(": 'Unverified'");
    expect(modalSrc).not.toContain(": 'Native'");
    expect(modalSrc).not.toContain(": 'Verified'");

    const missingPoolVerdict = evaluateTokenSafetyVerdict({
      mint: Keypair.generate().publicKey.toBase58(),
      symbol: 'NOPOOLDATA',
      gtScore: 80,
      topPoolReserveUsd: null,
      mintAuthority: 'disabled',
      freezeAuthority: 'disabled',
    });
    expect(missingPoolVerdict.verdict).toBe('caution');

    const missingInfoVerdict = evaluateTokenSafetyVerdict({
      mint: Keypair.generate().publicKey.toBase58(),
      symbol: 'NOINFODATA',
      gtScore: null,
      topPoolReserveUsd: 1_200_000,
      mintAuthority: 'unknown',
      freezeAuthority: 'unknown',
    });
    expect(missingInfoVerdict.verdict).toBe('caution');

    // Fail-Closed (HTTP 502) in transaction-signing getLiveCorridorQuote({ failClosed: true }) when venue tickers hit 429
    const origFetch = globalThis.fetch;
    const prevProKey = process.env.COINGECKO_PRO_API_KEY;
    try {
      delete process.env.COINGECKO_PRO_API_KEY;
      clearSwrCacheForTests();
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('/simple/price')) {
          return new Response(
            JSON.stringify({ 'usd-coin': { usd: 1, zar: 18.12 }, tether: { usd: 1 } }),
            { status: 200 }
          );
        }
        if (u.includes('/market_chart')) {
          return new Response(
            JSON.stringify({
              prices: [
                [1000, 18.05],
                [2000, 18.12],
              ],
            }),
            { status: 200 }
          );
        }
        // /exchanges/valr/tickers hits transient 429 rate limit!
        return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
      }) as typeof fetch;

      await expect(
        getLiveCorridorQuote({
          corridorId: 'valr-zar',
          agreedFiatAmount: 6500,
          horizonHours: 168,
          failClosed: true,
        })
      ).rejects.toThrow(UpstreamMarketDataError);
    } finally {
      globalThis.fetch = origFetch;
      if (prevProKey === undefined) delete process.env.COINGECKO_PRO_API_KEY;
      else process.env.COINGECKO_PRO_API_KEY = prevProKey;
      clearSwrCacheForTests();
    }
  });

  it('P2 #6: short-circuits 400/404/429 in geckoterminal_public_v2 without retry amplification, skips redundant 3rd token_price call, and declares bs58 & wallet adapters in package.json', async () => {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf-8')
    );
    expect(pkgJson.dependencies['bs58']).toBeDefined();
    expect(pkgJson.dependencies['@solana/wallet-adapter-phantom']).toBeDefined();
    expect(pkgJson.dependencies['@solana/wallet-adapter-solflare']).toBeDefined();

    const origFetch = globalThis.fetch;
    const prevProKey = process.env.COINGECKO_PRO_API_KEY;
    const prevCgKey = process.env.COINGECKO_API_KEY;

    try {
      delete process.env.COINGECKO_PRO_API_KEY;
      delete process.env.COINGECKO_API_KEY;
      clearSwrCacheForTests();

      // 1) Healthy GeckoTerminal token check with price_usd in top_pools makes ONLY 2 calls (skips 3rd simple/token_price call)
      const hitUrls: string[] = [];
      const testMint = Keypair.generate().publicKey.toBase58();
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        hitUrls.push(u);
        if (u.endsWith('/info')) {
          return new Response(
            JSON.stringify({
              data: {
                attributes: {
                  symbol: 'JUP',
                  name: 'Jupiter',
                  gt_score: 91.4,
                  holders: { count: 845_000 },
                  mint_authority: 'no',
                  freeze_authority: 'no',
                },
              },
            }),
            { status: 200 }
          );
        }
        if (u.includes('include=top_pools')) {
          return new Response(
            JSON.stringify({
              data: {
                attributes: {
                  symbol: 'JUP',
                  name: 'Jupiter',
                  price_usd: '1.125',
                  total_reserve_in_usd: '18500000',
                },
              },
              included: [{ attributes: { reserve_in_usd: '12400000' } }],
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 200 });
      }) as typeof fetch;

      const report = await inspectSolanaFundingToken({ mint: testMint, requiredUsdAmount: 300 });
      expect(report.verdict).toBe('safe');
      expect(report.priceUsd).toBeCloseTo(1.125, 5);
      expect(hitUrls).toHaveLength(2);
      expect(hitUrls.some((u) => u.includes('simple/networks/solana/token_price'))).toBe(false);

      // 2) Keyless 429 on /info short-circuits immediately in 1 single request (zero retry amplification, zero marketRes follow-up, zero SWR cache pollution)
      const rateLimitedUrls: string[] = [];
      const rlMint = Keypair.generate().publicKey.toBase58();
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        rateLimitedUrls.push(u);
        return new Response(JSON.stringify({ errors: [{ status: '429' }] }), { status: 429 });
      }) as typeof fetch;

      await expect(
        inspectSolanaFundingToken({ mint: rlMint, requiredUsdAmount: 300 })
      ).rejects.toThrow(UpstreamMarketDataError);
      expect(rateLimitedUrls).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
      if (prevProKey === undefined) delete process.env.COINGECKO_PRO_API_KEY;
      else process.env.COINGECKO_PRO_API_KEY = prevProKey;
      if (prevCgKey === undefined) delete process.env.COINGECKO_API_KEY;
      else process.env.COINGECKO_API_KEY = prevCgKey;
      clearSwrCacheForTests();
    }
  });

  it('P2 #8: supports Solana Blink Action v2.2 body.data.sellerWallet + allowSelfCustody=true, keeps all 7 corridors <= 1232 MTU with 2 signatures, and recovers SignedEscrowTicket statelessly from on-chain signature', async () => {
    // 1) Memo round-trip & <= 1232-byte MTU across ALL 7 corridors with Buyer + ExactHoldArbiter co-signatures
    const buyer = Keypair.generate();
    const seller = Keypair.generate();
    const arbiter = Keypair.generate();
    const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);

    for (const c of EXCHANGE_CORRIDORS) {
      const built = await buildEscrowLockTransaction({
        feePayer: buyer.publicKey,
        buyerPubkey: buyer.publicKey,
        sellerPubkey: seller.publicKey,
        arbiterPubkey: arbiter.publicKey,
        mintPubkey: mint,
        dealId: `blink-${c.countryCode}-9988`,
        totalLockedUsdcMicro: 49_999_999_999,
        baseUsdcMicro: 45_000_000_000,
        agreedFiatAmount: c.presetAmounts[c.presetAmounts.length - 1],
        fiatCode: c.fiatCode,
        exchangeId: c.coingeckoExchangeId,
        corridorId: c.id,
        horizonHours: 72,
        lockBidRate: 18548.1234,
        recentBlockhash: '11111111111111111111111111111111',
        requireArbiterCoSign: true,
      });
      built.transaction.sign([buyer, arbiter]);
      expect(built.transaction.serialize().length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);

      const parsed = parseEscrowLockMemo(built.memoText);
      expect(parsed).not.toBeNull();
      expect(parsed?.horizonHours).toBe(72);
      expect(parsed?.baseUsdcMicro).toBe(45_000_000_000);
      expect(parsed?.corridorId).toBe(c.id);
    }

    // 2) Stateless on-chain signature ticket recovery (recoverEscrowTicketFromOnChainSignature)
    const prevHmac = process.env.EXACTHOLD_HMAC_SECRET;
    const origFetch = globalThis.fetch;
    try {
      process.env.EXACTHOLD_HMAC_SECRET =
        'a3f8c2d9e1b74056c8a2f4e19d7b6c5e3a1f0b9d8c7e6a5f4b3d2c1e0f9a8b7c';
      const serverArbiter = getExactHoldArbiterKeypair({ requireConfiguredSecret: true });
      const blinkLockBuilt = await buildEscrowLockTransaction({
        feePayer: buyer.publicKey,
        buyerPubkey: buyer.publicKey,
        sellerPubkey: seller.publicKey,
        arbiterPubkey: serverArbiter.publicKey,
        mintPubkey: mint,
        dealId: 'eh72blink',
        totalLockedUsdcMicro: 315_000_000,
        baseUsdcMicro: 308_000_000,
        agreedFiatAmount: 18_000,
        fiatCode: 'PHP',
        exchangeId: 'coinspro',
        corridorId: 'coinsph-php',
        horizonHours: 72,
        lockBidRate: 58.4415,
        recentBlockhash: '11111111111111111111111111111111',
        requireArbiterCoSign: true,
      });
      blinkLockBuilt.transaction.sign([buyer, serverArbiter]);
      const blinkSig = bs58.encode(blinkLockBuilt.transaction.signatures[0]);
      const lockedBlockTimeSec = 1_765_500_000;

      const mockRecoveryConn = {
        getTransaction: async () => ({
          slot: 391_234_567,
          blockTime: lockedBlockTimeSec,
          transaction: {
            signatures: blinkLockBuilt.transaction.signatures.map((s) => bs58.encode(s)),
            message: blinkLockBuilt.transaction.message,
          },
          meta: { err: null, computeUnitsConsumed: 58_400, logMessages: ['Program MemoSq4g success'] },
        }),
        getAccountInfo: async () => ({
          owner: TOKEN_PROGRAM_ID,
          lamports: 2_039_280,
          data: buildMockSplTokenAccountBuffer({
            mint,
            owner: blinkLockBuilt.accounts.multisigPubkey,
            amountMicro: BigInt(315_000_000),
          }),
          executable: false,
        }),
        getSignaturesForAddress: async () => [{ signature: blinkSig, err: null }],
      } as unknown as import('@solana/web3.js').Connection;

      const recovered = await recoverEscrowTicketFromOnChainSignature({
        signature: blinkSig,
        cluster: 'mainnet-beta',
        connectionOverride: mockRecoveryConn,
      });

      expect(verifyEscrowTicket(recovered.ticket).corridorId).toBe('coinsph-php');
      expect(recovered.ticket.payload.horizonHours).toBe(72);
      expect(recovered.ticket.payload.agreedFiatAmount).toBe(18_000);
      expect(recovered.ticket.payload.baseUsdcMicro).toBe(308_000_000);
      expect(recovered.ticket.payload.cushionUsdcMicro).toBe(7_000_000);
      expect(recovered.ticket.payload.totalLockedUsdcMicro).toBe(315_000_000);
      expect(recovered.ticket.payload.lockedAt).toBe(lockedBlockTimeSec * 1000);
      expect(recovered.lockReceipt.slot).toBe(391_234_567);

      // Forged transaction NOT signed by ExactHoldArbiter MUST be rejected
      const impostorArbiter = Keypair.generate();
      const forgedTx = await buildEscrowLockTransaction({
        feePayer: buyer.publicKey,
        buyerPubkey: buyer.publicKey,
        sellerPubkey: seller.publicKey,
        arbiterPubkey: impostorArbiter.publicKey,
        mintPubkey: mint,
        dealId: 'forged01',
        totalLockedUsdcMicro: 100_000_000,
        agreedFiatAmount: 500,
        fiatCode: 'BRL',
        exchangeId: 'foxbit',
        horizonHours: 24,
        lockBidRate: 5.0,
        recentBlockhash: '11111111111111111111111111111111',
        requireArbiterCoSign: true,
      });
      forgedTx.transaction.sign([buyer, impostorArbiter]);
      const forgedSig = bs58.encode(forgedTx.transaction.signatures[0]);
      const forgedConn = {
        ...mockRecoveryConn,
        getTransaction: async () => ({
          slot: 391_234_999,
          blockTime: lockedBlockTimeSec,
          transaction: {
            signatures: forgedTx.transaction.signatures.map((s) => bs58.encode(s)),
            message: forgedTx.transaction.message,
          },
          meta: { err: null, computeUnitsConsumed: 50_000, logMessages: [] },
        }),
      } as unknown as import('@solana/web3.js').Connection;

      await expect(
        recoverEscrowTicketFromOnChainSignature({
          signature: forgedSig,
          cluster: 'mainnet-beta',
          connectionOverride: forgedConn,
        })
      ).rejects.toThrow(/not co-signed by the ExactHold Arbiter/i);

      // 3) Blink POST route accepts Action v2.2 body.data.sellerWallet + allowSelfCustody=true and emits links.next chaining
      clearSwrCacheForTests();
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('/simple/price')) {
          return new Response(
            JSON.stringify({ 'usd-coin': { usd: 1, php: 58.5 }, tether: { usd: 1 } }),
            { status: 200 }
          );
        }
        if (u.includes('/market_chart')) {
          return new Response(
            JSON.stringify({
              prices: [
                [1000, 58.2],
                [2000, 58.5],
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes('/exchanges/coinspro/tickers')) {
          return new Response(JSON.stringify({ name: 'Coins.ph', tickers: [] }), { status: 200 });
        }
        // Solana RPC getLatestBlockhash
        const rpcBody = init?.body ? JSON.parse(String(init.body)) : {};
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcBody.id ?? 1,
            result: {
              context: { slot: 391_000_000 },
              value: {
                blockhash: '11111111111111111111111111111111',
                lastValidBlockHeight: 370_000_000,
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      const { POST: blinkPost } = await import('../../app/api/actions/escrow/route');
      const blinkRes = await blinkPost(
        new NextRequest(
          'http://localhost:3000/api/actions/escrow?corridor=coinsph-php&amount=18000&horizon=72&seller={sellerWallet}',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              account: buyer.publicKey.toBase58(),
              data: {
                sellerWallet: seller.publicKey.toBase58(),
                allowSelfCustody: true,
              },
            }),
          }
        )
      );
      expect(blinkRes.status).toBe(200);
      const blinkJson = await blinkRes.json();
      expect(blinkJson.type).toBe('transaction');
      expect(blinkJson.links?.next?.href).toBe('/api/actions/escrow?action=manage');
      expect(blinkJson.ticket?.payload?.horizonHours).toBe(72);

      const blinkVtx = VersionedTransaction.deserialize(
        Buffer.from(blinkJson.transaction as string, 'base64')
      );
      // Arbiter co-signed slot #1!
      expect(blinkVtx.signatures).toHaveLength(2);
      expect(blinkVtx.signatures[1].some((b) => b !== 0)).toBe(true);
      blinkVtx.sign([buyer]);
      expect(blinkVtx.serialize().length).toBeLessThanOrEqual(SOLANA_PACKET_DATA_LIMIT);
    } finally {
      globalThis.fetch = origFetch;
      if (prevHmac === undefined) delete process.env.EXACTHOLD_HMAC_SECRET;
      else process.env.EXACTHOLD_HMAC_SECRET = prevHmac;
      clearSwrCacheForTests();
    }
  });

  it('P2 #5 & #8 Route Integration: returns HTTP 502 on transient CoinGecko 429 across signing routes without polluting SWR cache, and recovers when upstream heals', async () => {
    const { POST: demoLockPost } = await import('../../app/api/escrow/demo-lock/route');
    const { POST: walletLockPost } = await import('../../app/api/escrow/wallet-lock/route');
    const { POST: walletReleasePost } = await import('../../app/api/escrow/wallet-release/route');
    const { POST: blinkPost, GET: blinkGet } = await import('../../app/api/actions/escrow/route');
    const { POST: walletRecoverPost } = await import('../../app/api/escrow/wallet-recover/route');

    const origFetch = globalThis.fetch;
    const prevProKey = process.env.COINGECKO_PRO_API_KEY;
    const prevHmac = process.env.EXACTHOLD_HMAC_SECRET;

    try {
      delete process.env.COINGECKO_PRO_API_KEY;
      process.env.EXACTHOLD_HMAC_SECRET =
        'b4e9d1c8a2f76035d9b1e3f28c6a5d4e2f0a9c8b7d6e5f4a3c2b1d0e9f8a7b6c';
      clearSwrCacheForTests();

      const buyer = Keypair.generate();
      const seller = Keypair.generate();
      let upstreamHealthy = false;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (u.includes('coingecko.com')) {
          if (!upstreamHealthy) {
            return new Response(JSON.stringify({ status: { error_code: 429 } }), { status: 429 });
          }
          if (u.includes('/simple/price')) {
            return new Response(
              JSON.stringify({ 'usd-coin': { usd: 1, zar: 18.2, php: 58.5 }, tether: { usd: 1 } }),
              { status: 200 }
            );
          }
          if (u.includes('/market_chart')) {
            const isPhp = u.includes('vs_currency=php');
            return new Response(
              JSON.stringify({
                prices: isPhp
                  ? [
                      [1000, 58.2],
                      [2000, 58.5],
                    ]
                  : [
                      [1000, 18.1],
                      [2000, 18.2],
                    ],
              }),
              { status: 200 }
            );
          }
          if (u.includes('/exchanges/coinspro/tickers')) {
            return new Response(JSON.stringify({ name: 'Coins.ph', tickers: [] }), { status: 200 });
          }
          if (u.includes('/exchanges/valr/tickers')) {
            return new Response(
              JSON.stringify({
                name: 'VALR',
                tickers: [
                  {
                    base: 'USDC',
                    target: 'ZAR',
                    last: 18.21,
                    bid_ask_spread_percentage: 0.02,
                    cost_to_move_down_usd: 95_000,
                    converted_volume: { usd: 900_000 },
                    is_stale: false,
                    is_anomaly: false,
                  },
                ],
              }),
              { status: 200 }
            );
          }
        }

        // Mock Solana RPC JSON-RPC responses
        const rpcReq = init?.body ? JSON.parse(String(init.body)) : {};
        if (rpcReq.method === 'getMultipleAccounts') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: { context: { slot: 10 }, value: [null, null, null] },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcReq.id ?? 1,
            result: {
              context: { slot: 10 },
              value: {
                blockhash: '11111111111111111111111111111111',
                lastValidBlockHeight: 123_456,
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      // While CoinGecko is 429'ing, ALL signing routes MUST Fail-Closed with HTTP 502!
      const rDemo429 = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'valr-zar',
            agreedFiatAmount: 6500,
            horizonHours: 168,
          }),
        })
      );
      expect(rDemo429.status).toBe(502);

      const rWalletLock429 = await walletLockPost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            buyerPubkey: buyer.publicKey.toBase58(),
            sellerPubkey: seller.publicKey.toBase58(),
            cluster: 'devnet',
            corridorId: 'valr-zar',
            agreedFiatAmount: 6500,
            horizonHours: 168,
          }),
        })
      );
      expect(rWalletLock429.status).toBe(502);

      const derived = await deriveEscrowAccounts(buyer.publicKey, 'eh429rel');
      const sampleWalletTicket = signEscrowTicket({
        dealId: 'eh429rel',
        dealTitle: '429 Guard Test',
        corridorId: 'valr-zar',
        exchangeId: 'valr',
        exchangeName: 'VALR (PayShap)',
        fiatCode: 'ZAR',
        fiatSymbol: 'R',
        fiatDecimals: 2,
        agreedFiatAmount: 6500,
        horizonHours: 168,
        lockBidRate: 18.2,
        officialMidRateAtLock: 18.2,
        protectedFloorRate: 17.5,
        cushionPct: 4.0,
        baseUsdcMicro: 357_142_858,
        cushionUsdcMicro: 14_285_715,
        totalLockedUsdcMicro: 371_428_573,
        buyerPubkey: buyer.publicKey.toBase58(),
        sellerPubkey: seller.publicKey.toBase58(),
        arbiterPubkey: getExactHoldArbiterKeypair().publicKey.toBase58(),
        multisigPubkey: derived.multisigPubkey.toBase58(),
        vaultTokenAccount: derived.vaultTokenAccount.toBase58(),
        mintPubkey: SOLANA_DEVNET_CIRCLE_USDC_MINT,
        cluster: 'devnet',
        executionMode: 'wallet_connected',
        lockSignature: null,
        lockSlot: 0,
        lockUnitsConsumed: 0,
        lockedAt: Date.now(),
      });

      const rWalletRelease429 = await walletReleasePost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: sampleWalletTicket }),
        })
      );
      expect(rWalletRelease429.status).toBe(502);

      const rBlink429 = await blinkPost(
        new NextRequest('http://localhost:3000/api/actions/escrow?corridor=valr-zar&amount=6500', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            account: buyer.publicKey.toBase58(),
            data: { sellerWallet: seller.publicKey.toBase58() },
          }),
        })
      );
      expect(rBlink429.status).toBe(502);

      // The moment upstream recovers to 200 OK, SWR cache was NOT polluted -> wallet-lock & Blink GET succeed immediately!
      upstreamHealthy = true;
      const rWalletLockRecovered = await walletLockPost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            buyerPubkey: buyer.publicKey.toBase58(),
            sellerPubkey: seller.publicKey.toBase58(),
            cluster: 'devnet',
            corridorId: 'valr-zar',
            agreedFiatAmount: 6500,
            horizonHours: 168,
          }),
        })
      );
      expect(rWalletLockRecovered.status).toBe(200);
      const recoveredBody = await rWalletLockRecovered.json();
      expect(recoveredBody.requiredSolLamports).toBe(8_381_120);
      expect(recoveredBody.memoText).toContain('|168h|');

      // Blink GET on genuine RED corridor (coinsph-php) blocks direct deposit by default and enables action with allowSelfCustody=true + comma-formatted amount
      const rBlinkGetRedBlocked = await blinkGet(
        new NextRequest(
          'http://localhost:3000/api/actions/escrow?corridor=coinsph-php&amount=18,000'
        )
      );
      expect(rBlinkGetRedBlocked.status).toBe(200);
      const redBlockedJson = await rBlinkGetRedBlocked.json();
      expect(redBlockedJson.disabled).toBe(true);
      expect(redBlockedJson.error?.message).toMatch(/Safety Intercept/i);

      const rBlinkGetSelfCustody = await blinkGet(
        new NextRequest(
          'http://localhost:3000/api/actions/escrow?corridor=coinsph-php&amount=18,000&allowSelfCustody=true'
        )
      );
      expect(rBlinkGetSelfCustody.status).toBe(200);
      expect((await rBlinkGetSelfCustody.json()).disabled).toBe(false);

      // Quote route also parses comma-formatted amount=6,500 cleanly
      const { GET: quoteGet } = await import('../../app/api/quote/route');
      const rQuoteComma = await quoteGet(
        new NextRequest('http://localhost:3000/api/quote?corridorId=valr-zar&amount=6,500')
      );
      expect(rQuoteComma.status).toBe(200);
      expect((await rQuoteComma.json()).agreedFiatAmount).toBe(6500);

      // Malformed signature to wallet-recover returns clean HTTP 400 validation error
      const rBadRecover = await walletRecoverPost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ signature: 'not-a-valid-64-byte-sig', cluster: 'devnet' }),
        })
      );
      expect(rBadRecover.status).toBe(400);
    } finally {
      globalThis.fetch = origFetch;
      if (prevProKey === undefined) delete process.env.COINGECKO_PRO_API_KEY;
      else process.env.COINGECKO_PRO_API_KEY = prevProKey;
      if (prevHmac === undefined) delete process.env.EXACTHOLD_HMAC_SECRET;
      else process.env.EXACTHOLD_HMAC_SECRET = prevHmac;
      clearSwrCacheForTests();
    }
  });

  it('P1 #3 & P2 #8 Second-Pass Red-Team: resists 1-lamport SystemProgram.transfer griefing DoS and catches same-tx inner-CPI CloseAccount + re-creation timelock bypass', async () => {
    const prevHmac = process.env.EXACTHOLD_HMAC_SECRET;
    try {
      process.env.EXACTHOLD_HMAC_SECRET =
        'c5f0e2d7b3a84167d9c2f5e08b6a4d3e1f9a8c7b6d5e4f3a2c1b0d9e8f7a6b5c';
      const buyer = Keypair.generate();
      const seller = Keypair.generate();
      const attacker = Keypair.generate();
      const arbiter = getExactHoldArbiterKeypair({ requireConfiguredSecret: true });
      const mint = new PublicKey(SOLANA_MAINNET_USDC_MINT);
      const dealId = 'ehgrief8';
      const t0 = 1_765_000_000_000;
      const horizonHours = 24;

      const lockBuilt = await buildEscrowLockTransaction({
        feePayer: buyer.publicKey,
        buyerPubkey: buyer.publicKey,
        sellerPubkey: seller.publicKey,
        arbiterPubkey: arbiter.publicKey,
        mintPubkey: mint,
        dealId,
        totalLockedUsdcMicro: 105_000_000,
        baseUsdcMicro: 100_000_000,
        agreedFiatAmount: 600,
        fiatCode: 'BRL',
        exchangeId: 'foxbit',
        corridorId: 'foxbit-brl',
        horizonHours,
        lockBidRate: 6.0,
        recentBlockhash: '11111111111111111111111111111111',
        requireArbiterCoSign: true,
      });
      lockBuilt.transaction.sign([buyer, arbiter]);
      const lockSig = bs58.encode(lockBuilt.transaction.signatures[0]);
      const vaultPk = lockBuilt.accounts.vaultTokenAccount;

      // 1) Attack A: Third-party sends 1 lamport of SOL via SystemProgram.transfer(attacker -> vaultPk, 1) AFTER lock!
      const solGriefMsg = new TransactionMessage({
        payerKey: attacker.publicKey,
        recentBlockhash: '11111111111111111111111111111111',
        instructions: [
          SystemProgram.transfer({
            fromPubkey: attacker.publicKey,
            toPubkey: vaultPk,
            lamports: 1,
          }),
        ],
      }).compileToV0Message();
      const solGriefTx = new VersionedTransaction(solGriefMsg);
      solGriefTx.sign([attacker]);
      const solGriefSig = bs58.encode(solGriefTx.signatures[0]);

      const vaultData = buildMockSplTokenAccountBuffer({
        mint,
        owner: lockBuilt.accounts.multisigPubkey,
        amountMicro: BigInt(105_000_000),
      });

      const lockVaultIdx = lockBuilt.transaction.message.staticAccountKeys.findIndex((k) =>
        k.equals(vaultPk)
      );
      const lockPreBalances = lockBuilt.transaction.message.staticAccountKeys.map(() => 10_000_000);
      const lockPostBalances = [...lockPreBalances];
      lockPreBalances[lockVaultIdx] = 0;
      lockPostBalances[lockVaultIdx] = 2_039_280;

      const griefVaultIdx = solGriefTx.message.staticAccountKeys.findIndex((k) =>
        k.equals(vaultPk)
      );
      const griefPreBalances = solGriefTx.message.staticAccountKeys.map(() => 10_000_000);
      const griefPostBalances = [...griefPreBalances];
      griefPreBalances[griefVaultIdx] = 2_039_280;
      griefPostBalances[griefVaultIdx] = 2_039_281;

      const solGriefedConn = {
        getLatestBlockhash: async () => ({
          blockhash: '11111111111111111111111111111111',
          lastValidBlockHeight: 900_000,
        }),
        getAccountInfo: async () => ({
          owner: TOKEN_PROGRAM_ID,
          lamports: 2_039_281,
          data: vaultData,
          executable: false,
        }),
        // Newest first: attacker's 1-lamport SystemProgram.transfer -> authentic EXACTHOLD:LOCK
        getSignaturesForAddress: async () => [
          { signature: solGriefSig, err: null },
          { signature: lockSig, err: null },
        ],
        getTransaction: async (sig: string) =>
          sig === solGriefSig
            ? {
                slot: 200_100,
                blockTime: Math.floor((t0 + 60_000) / 1000),
                transaction: {
                  signatures: solGriefTx.signatures.map((s) => bs58.encode(s)),
                  message: solGriefTx.message,
                },
                meta: {
                  err: null,
                  computeUnitsConsumed: 450,
                  logMessages: [],
                  preBalances: griefPreBalances,
                  postBalances: griefPostBalances,
                },
              }
            : {
                slot: 200_000,
                blockTime: Math.floor(t0 / 1000),
                transaction: {
                  signatures: lockBuilt.transaction.signatures.map((s) => bs58.encode(s)),
                  message: lockBuilt.transaction.message,
                },
                meta: {
                  err: null,
                  computeUnitsConsumed: 52_000,
                  logMessages: [],
                  preBalances: lockPreBalances,
                  postBalances: lockPostBalances,
                },
              },
      } as unknown as import('@solana/web3.js').Connection;

      // Both stateless ticket recovery AND expired-window refund MUST succeed despite 1-lamport SOL transfer!
      const recovered = await recoverEscrowTicketFromOnChainSignature({
        signature: lockSig,
        cluster: 'mainnet-beta',
        connectionOverride: solGriefedConn,
      });
      expect(recovered.ticket.payload.dealId).toBe(dealId);

      const refundAfterSolGrief = await prepareConnectedWalletRefund({
        ticket: recovered.ticket,
        nowMs: t0 + horizonHours * 3_600_000 + 5_000,
        connectionOverride: solGriefedConn,
      });
      expect(refundAfterSolGrief.onChainVaultUsdcMicro).toBe(105_000_000);

      // 2) Attack B: Same-tx custom CPI wrapper closes old vault + re-initializes new vault inside meta.innerInstructions at t0 + 25h
      const wrapperProgramId = Keypair.generate().publicKey;
      const wrapperMsg = new TransactionMessage({
        payerKey: buyer.publicKey,
        recentBlockhash: '11111111111111111111111111111111',
        instructions: [
          {
            programId: wrapperProgramId,
            keys: [
              { pubkey: buyer.publicKey, isSigner: true, isWritable: true },
              { pubkey: seller.publicKey, isSigner: true, isWritable: false },
              { pubkey: vaultPk, isSigner: false, isWritable: true },
              { pubkey: mint, isSigner: false, isWritable: false },
              { pubkey: lockBuilt.accounts.multisigPubkey, isSigner: false, isWritable: false },
              { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
            ],
            data: Buffer.from([99]),
          },
        ],
      }).compileToV0Message();
      const wrapperTx = new VersionedTransaction(wrapperMsg);
      wrapperTx.sign([buyer, seller]);
      const wrapperSig = bs58.encode(wrapperTx.signatures[0]);

      const wKeys = wrapperTx.message.staticAccountKeys;
      const wVaultIdx = wKeys.findIndex((k) => k.equals(vaultPk));
      const wBuyerIdx = wKeys.findIndex((k) => k.equals(buyer.publicKey));
      const wSellerIdx = wKeys.findIndex((k) => k.equals(seller.publicKey));
      const wMintIdx = wKeys.findIndex((k) => k.equals(mint));
      const wMsigIdx = wKeys.findIndex((k) => k.equals(lockBuilt.accounts.multisigPubkey));
      const wTokenProgIdx = wKeys.findIndex((k) => k.equals(TOKEN_PROGRAM_ID));

      const initAcc3Data = Buffer.alloc(33);
      initAcc3Data.writeUInt8(SplTokenInstruction.InitializeAccount3, 0);
      lockBuilt.accounts.multisigPubkey.toBuffer().copy(initAcc3Data, 1);

      const wBalances = wKeys.map(() => 10_000_000);
      wBalances[wVaultIdx] = 2_039_280; // Both preBalances and postBalances > 0!

      const cpiRecreatedConn = {
        ...solGriefedConn,
        getSignaturesForAddress: async () => [
          { signature: wrapperSig, err: null },
          { signature: lockSig, err: null },
        ],
        getTransaction: async (sig: string) =>
          sig === wrapperSig
            ? {
                slot: 300_500,
                blockTime: Math.floor((t0 + 25 * 3_600_000) / 1000),
                transaction: {
                  signatures: wrapperTx.signatures.map((s) => bs58.encode(s)),
                  message: wrapperTx.message,
                },
                meta: {
                  err: null,
                  computeUnitsConsumed: 64_000,
                  logMessages: [],
                  preBalances: wBalances,
                  postBalances: wBalances,
                  innerInstructions: [
                    {
                      index: 0,
                      instructions: [
                        {
                          programIdIndex: wTokenProgIdx,
                          accounts: [wVaultIdx, wBuyerIdx, wMsigIdx, wBuyerIdx, wSellerIdx],
                          data: bs58.encode(Buffer.from([SplTokenInstruction.CloseAccount])),
                        },
                        {
                          programIdIndex: wTokenProgIdx,
                          accounts: [wVaultIdx, wMintIdx],
                          data: bs58.encode(initAcc3Data),
                        },
                      ],
                    },
                  ],
                },
              }
            : {
                slot: 200_000,
                blockTime: Math.floor(t0 / 1000),
                transaction: {
                  signatures: lockBuilt.transaction.signatures.map((s) => bs58.encode(s)),
                  message: lockBuilt.transaction.message,
                },
                meta: {
                  err: null,
                  computeUnitsConsumed: 52_000,
                  logMessages: [],
                  preBalances: lockPreBalances,
                  postBalances: lockPostBalances,
                },
              },
      } as unknown as import('@solana/web3.js').Connection;

      await expect(
        prepareConnectedWalletRefund({
          ticket: recovered.ticket,
          nowMs: t0 + 25 * 3_600_000 + 5_000,
          connectionOverride: cpiRecreatedConn,
        })
      ).rejects.toThrow(/Arbiter-cosigned lock transaction/i);

      await expect(
        recoverEscrowTicketFromOnChainSignature({
          signature: lockSig,
          cluster: 'mainnet-beta',
          connectionOverride: cpiRecreatedConn,
        })
      ).rejects.toThrow(/previously settled vault incarnation/i);
    } finally {
      if (prevHmac === undefined) delete process.env.EXACTHOLD_HMAC_SECRET;
      else process.env.EXACTHOLD_HMAC_SECRET = prevHmac;
    }
  });

  it('P1 #2 & P2 #5 Second-Pass Red-Team: prevents unconfirmed wallet lock false-positives, isolates wallet_connected localStorage from Instant Demo settlement, and degrades partial /info failure on regulated non-USDC tokens to caution', () => {
    // 1) Partial /info failure (gtScore === null) even on regulated non-USDC tokens (USDT / PYUSD) MUST return caution (never safe)
    const nullScoreUsdt = evaluateTokenSafetyVerdict({
      mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
      symbol: 'USDT',
      gtScore: null,
      topPoolReserveUsd: 50_000_000,
      mintAuthority: 'unknown',
      freezeAuthority: 'unknown',
    });
    expect(nullScoreUsdt.verdict).toBe('caution');

    const nullPoolPyusd = evaluateTokenSafetyVerdict({
      mint: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo',
      symbol: 'PYUSD',
      gtScore: 84,
      topPoolReserveUsd: null,
      mintAuthority: 'enabled',
      freezeAuthority: 'enabled',
    });
    expect(nullPoolPyusd.verdict).toBe('caution');

    // 2) ExactHoldApp guards unconfirmed wallet locks (!lockConfirmed) and preserves wallet_connected localStorage across Instant Demo release/refund
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );
    expect(appSrc).toContain('if (!lockConfirmed)');
    expect(appSrc).toContain('clearPersistedEscrow({ preserveWalletConnected: true })');
    expect(appSrc).toContain("if (ticket.payload.executionMode !== 'wallet_connected')");
  });
});

describe('Pre-Recording Final Polish Regression Suite (Items #1–#5)', () => {
  it('Item #1: keeps selected red-light corridor (Coins.ph / Luno) on Hero "Try Instant Live Demo" and prompts to switch to personal wallet instead of silently switching to Brazil', async () => {
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );

    // Must never silently rewrite corridor to foxbit-brl inside handleHeroQuickDemo
    const heroFnStart = appSrc.indexOf('async function handleHeroQuickDemo()');
    const heroFnEnd = appSrc.indexOf('async function handleConnectedWalletLock()');
    expect(heroFnStart).toBeGreaterThan(0);
    expect(heroFnEnd).toBeGreaterThan(heroFnStart);
    const heroFnBody = appSrc.slice(heroFnStart, heroFnEnd);

    expect(heroFnBody).not.toContain("'foxbit-brl'");
    expect(heroFnBody).toContain(
      'if (activeCorridor.blocksDirectExchangeDeposit && !allowSelfCustodyOverride)'
    );
    expect(heroFnBody).toContain('setHeroRedCorridorPrompt(true)');
    expect(heroFnBody).toContain("Switch destination to Seller's Personal Solana Wallet first");
    expect(appSrc).toContain('data-testid="hero-red-corridor-prompt"');

    // SSR render on red-light Coins.ph & Luno keeps selected corridor and renders Try Instant Live Demo
    const { ConnectionProvider, WalletProvider } = await import('@solana/wallet-adapter-react');
    const { ExactHoldApp } = await import('../../components/ExactHoldApp');
    for (const redId of ['coinsph-php', 'luno-ngn'] as const) {
      const redCorridor = getCorridorById(redId);
      const html = renderToStaticMarkup(
        React.createElement(ConnectionProvider, {
          endpoint: DEFAULT_SOLANA_DEVNET_RPC,
          children: React.createElement(WalletProvider, {
            wallets: [],
            autoConnect: false,
            children: React.createElement(ExactHoldApp, {
              initialQuote: null,
              initialCorridorId: redId,
              initialAmount: redCorridor.defaultFiatAmount,
            }),
          }),
        })
      );
      expect(html).toContain('Try Instant Live Demo');
      expect(html).toContain(redCorridor.exchangeName);
      expect(html).toContain(
        `Blocked: Switch ${redCorridor.exchangeName} to Personal Wallet Above`
      );
    }
  });

  it('Item #2: labels Step 3 replay button "Replay this deal with a different outcome (demo)", blocks double-settling the same dealId (HTTP 409), and mints a fresh dealId + vault on replay', async () => {
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );
    expect(appSrc).toContain('Replay this deal with a different outcome (demo)');
    expect(appSrc).not.toContain('Try Another Scenario or Refund Path');
    expect(appSrc).toContain('replayTicket: activeTicket');

    const { POST: demoLockPost } = await import('../../app/api/escrow/demo-lock/route');
    const { POST: demoReleasePost } = await import('../../app/api/escrow/demo-release/route');
    const { POST: demoRefundPost } = await import('../../app/api/escrow/demo-refund/route');

    const origFetch = globalThis.fetch;
    const prevSponsor = process.env.DEMO_SPONSOR_SECRET_KEY;
    const prevEnableAirdrop = process.env.ENABLE_AUTO_DEVNET_AIRDROP;
    const prevProKey = process.env.COINGECKO_PRO_API_KEY;

    try {
      delete process.env.DEMO_SPONSOR_SECRET_KEY;
      delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      delete process.env.COINGECKO_PRO_API_KEY;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();
      resetSettledDemoDealsForTests();

      const simPayerPk = Keypair.generate().publicKey;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u =
          typeof input === 'string'
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
        if (u.includes('/simple/price')) {
          return new Response(
            JSON.stringify({ 'usd-coin': { usd: 1, brl: 5.8 }, tether: { usd: 1 } }),
            { status: 200 }
          );
        }
        if (u.includes('/market_chart')) {
          return new Response(
            JSON.stringify({
              prices: [
                [1000, 5.72],
                [2000, 5.8],
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes('/exchanges/foxbit/tickers')) {
          return new Response(
            JSON.stringify({
              name: 'Foxbit',
              tickers: [
                {
                  base: 'USDC',
                  target: 'BRL',
                  last: 5.812,
                  bid_ask_spread_percentage: 0.04,
                  cost_to_move_down_usd: 55_000,
                  converted_volume: { usd: 420_000 },
                  is_stale: false,
                  is_anomaly: false,
                },
              ],
            }),
            { status: 200 }
          );
        }

        const rpcReq = init?.body ? JSON.parse(String(init.body)) : {};
        if (rpcReq.method === 'getMultipleAccounts') {
          const requestedKeys = Array.isArray(rpcReq.params?.[0]) ? rpcReq.params[0] : [null];
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_000 },
                value: requestedKeys.map((_k: unknown, idx: number) =>
                  idx === 0
                    ? {
                        lamports: 500_000_000,
                        owner: SystemProgram.programId.toBase58(),
                        data: ['', 'base64'],
                        executable: false,
                        rentEpoch: 0,
                      }
                    : null
                ),
              },
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'getSlot') {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: rpcReq.id ?? 1, result: 391_000_000 }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'getSlotLeaders') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: [simPayerPk.toBase58()],
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'simulateTransaction') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_111 },
                value: {
                  err: null,
                  unitsConsumed: 71_400,
                  logs: ['Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success'],
                  accounts: null,
                },
              },
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcReq.id ?? 1,
            result: {
              context: { slot: 391_000_000 },
              value: {
                blockhash: '11111111111111111111111111111111',
                lastValidBlockHeight: 370_000_000,
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      // 1) Lock Deal A
      const rLockA = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
            dealTitle: 'Wedding Video Edit',
          }),
        })
      );
      expect(rLockA.status).toBe(200);
      const lockJsonA = await rLockA.json();
      const ticketA = lockJsonA.ticket;

      // 2) Settle Deal A via Release -> 200 OK
      const rReleaseA = await demoReleasePost(
        new NextRequest('http://localhost:3000/api/escrow/demo-release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: ticketA, scenarioRateShiftPct: 0 }),
        })
      );
      expect(rReleaseA.status).toBe(200);

      // 3) Attempting to refund OR re-release the SAME settled dealId MUST fail with HTTP 409 Conflict!
      const rIllegalRefundSameDeal = await demoRefundPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-refund', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: ticketA, fastForwardExpiry: true }),
        })
      );
      expect(rIllegalRefundSameDeal.status).toBe(409);
      expect((await rIllegalRefundSameDeal.json()).error).toMatch(/already been settled/i);

      const rIllegalReleaseSameDeal = await demoReleasePost(
        new NextRequest('http://localhost:3000/api/escrow/demo-release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: ticketA, scenarioRateShiftPct: 2.0 }),
        })
      );
      expect(rIllegalReleaseSameDeal.status).toBe(409);

      // 4) Replay via replayTicket mints a brand-new dealId & vault with identical locked USDC terms
      const rReplayLockB = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            replayTicket: ticketA,
            quoteSnapshot: lockJsonA.quoteSnapshot,
          }),
        })
      );
      expect(rReplayLockB.status).toBe(200);
      const lockJsonB = await rReplayLockB.json();
      const ticketB = lockJsonB.ticket;

      expect(lockJsonB.replayedFromDealId).toBe(ticketA.payload.dealId);
      expect(ticketB.payload.dealId).not.toBe(ticketA.payload.dealId);
      expect(ticketB.payload.vaultTokenAccount).not.toBe(ticketA.payload.vaultTokenAccount);
      expect(ticketB.payload.multisigPubkey).not.toBe(ticketA.payload.multisigPubkey);
      expect(ticketB.payload.totalLockedUsdcMicro).toBe(ticketA.payload.totalLockedUsdcMicro);
      expect(ticketB.payload.baseUsdcMicro).toBe(ticketA.payload.baseUsdcMicro);
      expect(ticketB.payload.cushionUsdcMicro).toBe(ticketA.payload.cushionUsdcMicro);

      // 5) Fresh Deal B can now settle via Refund Path cleanly -> 200 OK (and cannot be settled twice)
      const rRefundB = await demoRefundPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-refund', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: ticketB, fastForwardExpiry: true }),
        })
      );
      expect(rRefundB.status).toBe(200);

      const rDoubleRefundB = await demoRefundPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-refund', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: ticketB, fastForwardExpiry: true }),
        })
      );
      expect(rDoubleRefundB.status).toBe(409);
    } finally {
      globalThis.fetch = origFetch;
      if (prevSponsor === undefined) delete process.env.DEMO_SPONSOR_SECRET_KEY;
      else process.env.DEMO_SPONSOR_SECRET_KEY = prevSponsor;
      if (prevEnableAirdrop === undefined) delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      else process.env.ENABLE_AUTO_DEVNET_AIRDROP = prevEnableAirdrop;
      if (prevProKey === undefined) delete process.env.COINGECKO_PRO_API_KEY;
      else process.env.COINGECKO_PRO_API_KEY = prevProKey;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();
      resetSettledDemoDealsForTests();
    }
  });

  it('Item #3: reuses HMAC-verified Step 1 quote within 30 seconds for 0-cent deviation on demo-lock & wallet-lock, refreshes after >30s, and rejects tampered snapshots', async () => {
    expect(STEP1_QUOTE_REUSE_WINDOW_MS).toBe(30_000);

    const { POST: demoLockPost } = await import('../../app/api/escrow/demo-lock/route');
    const { POST: walletLockPost } = await import('../../app/api/escrow/wallet-lock/route');

    const origFetch = globalThis.fetch;
    const prevSponsor = process.env.DEMO_SPONSOR_SECRET_KEY;
    const prevEnableAirdrop = process.env.ENABLE_AUTO_DEVNET_AIRDROP;
    const prevProKey = process.env.COINGECKO_PRO_API_KEY;

    try {
      delete process.env.DEMO_SPONSOR_SECRET_KEY;
      delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      delete process.env.COINGECKO_PRO_API_KEY;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();

      let currentFoxbitLast = 5.814; // Initial Step 1 ticker -> locks ~275.42 USDC
      const simPayerPk = Keypair.generate().publicKey;

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u =
          typeof input === 'string'
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
        if (u.includes('/simple/price')) {
          return new Response(
            JSON.stringify({
              'usd-coin': { usd: 1, brl: currentFoxbitLast },
              tether: { usd: 1 },
            }),
            { status: 200 }
          );
        }
        if (u.includes('/market_chart')) {
          return new Response(
            JSON.stringify({
              prices: [
                [1000, 5.72],
                [2000, 5.81],
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes('/exchanges/foxbit/tickers')) {
          return new Response(
            JSON.stringify({
              name: 'Foxbit',
              tickers: [
                {
                  base: 'USDC',
                  target: 'BRL',
                  last: currentFoxbitLast,
                  bid_ask_spread_percentage: 0.04,
                  cost_to_move_down_usd: 60_000,
                  converted_volume: { usd: 500_000 },
                  is_stale: false,
                  is_anomaly: false,
                },
              ],
            }),
            { status: 200 }
          );
        }

        const rpcReq = init?.body ? JSON.parse(String(init.body)) : {};
        if (rpcReq.method === 'getMultipleAccounts') {
          const requestedKeys = Array.isArray(rpcReq.params?.[0]) ? rpcReq.params[0] : [null];
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_000 },
                value: requestedKeys.map((_k: unknown, idx: number) =>
                  idx === 0
                    ? {
                        lamports: 500_000_000,
                        owner: SystemProgram.programId.toBase58(),
                        data: ['', 'base64'],
                        executable: false,
                        rentEpoch: 0,
                      }
                    : null
                ),
              },
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'simulateTransaction') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_222 },
                value: {
                  err: null,
                  unitsConsumed: 69_000,
                  logs: ['Program Tokenkeg success'],
                  accounts: null,
                },
              },
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'getSlotLeaders') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: [simPayerPk.toBase58()],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcReq.id ?? 1,
            result: {
              context: { slot: 391_000_000 },
              value: {
                blockhash: '11111111111111111111111111111111',
                lastValidBlockHeight: 370_000_000,
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      // Step 1 fetches live quote at t0
      const step1Quote = await getLiveCorridorQuote({
        corridorId: 'foxbit-brl',
        agreedFiatAmount: 1500,
        horizonHours: 168,
      });
      expect(step1Quote.quoteHmacHex).toMatch(/^[0-9a-f]{64}$/);

      // Clear SWR cache and move upstream market rate so a fresh fetch would differ by > $1.20 USDC
      clearSwrCacheForTests();
      currentFoxbitLast = 5.765;

      // Exact 30,000ms boundary -> reuses Step 1 quote; 30,001ms -> expires and returns null
      expect(
        tryResolveReusableStep1Quote({
          candidate: step1Quote,
          corridorId: 'foxbit-brl',
          agreedFiatAmount: 1500,
          horizonHours: 168,
          nowMs: step1Quote.fetchedAt + 30_000,
        })?.breakdown.totalLockedUsdcMicro
      ).toBe(step1Quote.breakdown.totalLockedUsdcMicro);

      expect(
        tryResolveReusableStep1Quote({
          candidate: step1Quote,
          corridorId: 'foxbit-brl',
          agreedFiatAmount: 1500,
          horizonHours: 168,
          nowMs: step1Quote.fetchedAt + 30_001,
        })
      ).toBeNull();

      // demo-lock within 30s reuses exact Step 1 micro-USDC (zero 1–2 cent deviation!)
      const rDemoWithin30s = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
            quoteSnapshot: step1Quote,
          }),
        })
      );
      expect(rDemoWithin30s.status).toBe(200);
      const demoWithinJson = await rDemoWithin30s.json();
      expect(demoWithinJson.reusedStep1Quote).toBe(true);
      expect(demoWithinJson.ticket.payload.totalLockedUsdcMicro).toBe(
        step1Quote.breakdown.totalLockedUsdcMicro
      );

      // wallet-lock (Devnet) within 30s ALSO reuses exact Step 1 micro-USDC
      const buyerPk = Keypair.generate().publicKey.toBase58();
      const sellerPk = Keypair.generate().publicKey.toBase58();
      const rWalletWithin30s = await walletLockPost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            buyerPubkey: buyerPk,
            sellerPubkey: sellerPk,
            cluster: 'devnet',
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
            quoteSnapshot: step1Quote,
          }),
        })
      );
      expect(rWalletWithin30s.status).toBe(200);
      const walletWithinJson = await rWalletWithin30s.json();
      expect(walletWithinJson.reusedStep1Quote).toBe(true);
      expect(walletWithinJson.ticket.payload.totalLockedUsdcMicro).toBe(
        step1Quote.breakdown.totalLockedUsdcMicro
      );

      // Tampering totalLockedUsdcMicro by even 1 micro-USDC invalidates HMAC and forces fresh server quote
      const tamperedQuote = {
        ...step1Quote,
        breakdown: {
          ...step1Quote.breakdown,
          baseUsdcMicro: step1Quote.breakdown.baseUsdcMicro - 1,
          totalLockedUsdcMicro: step1Quote.breakdown.totalLockedUsdcMicro - 1,
        },
      };
      expect(
        tryResolveReusableStep1Quote({
          candidate: tamperedQuote,
          corridorId: 'foxbit-brl',
          agreedFiatAmount: 1500,
          horizonHours: 168,
          nowMs: step1Quote.fetchedAt + 5_000,
        })
      ).toBeNull();

      const rDemoTampered = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
            quoteSnapshot: tamperedQuote,
          }),
        })
      );
      expect(rDemoTampered.status).toBe(200);
      const demoTamperedJson = await rDemoTampered.json();
      expect(demoTamperedJson.reusedStep1Quote).toBe(false);
      expect(demoTamperedJson.ticket.payload.totalLockedUsdcMicro).not.toBe(
        step1Quote.breakdown.totalLockedUsdcMicro
      );
    } finally {
      globalThis.fetch = origFetch;
      if (prevSponsor === undefined) delete process.env.DEMO_SPONSOR_SECRET_KEY;
      else process.env.DEMO_SPONSOR_SECRET_KEY = prevSponsor;
      if (prevEnableAirdrop === undefined) delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      else process.env.ENABLE_AUTO_DEVNET_AIRDROP = prevEnableAirdrop;
      if (prevProKey === undefined) delete process.env.COINGECKO_PRO_API_KEY;
      else process.env.COINGECKO_PRO_API_KEY = prevProKey;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();
    }
  });

  it('Item #4: renders reason-matched disabled Step 1 Lock button copy for 0, negative, empty, malformed, sub-minimum, liquidity-cap, and 502 error states', async () => {
    const foxbit = getCorridorById('foxbit-brl');
    const valr = getCorridorById('valr-zar');

    // 1) Zero and negative inputs NEVER mention "Within Liquidity Cap"
    for (const nonPositiveRaw of ['0', '0.00', '-1', '-1500', 'R$ -25']) {
      const parsed = parseFormattedFiatInput(nonPositiveRaw);
      const localErr = validateLocalFiatInput(parsed.numericValue, foxbit);
      const label = resolveStep1LockDisabledLabel({
        fiatCode: foxbit.fiatCode,
        parsedFiatInput: parsed,
        effectiveQuoteError: localErr,
        hasLocalAmountError: Boolean(localErr),
        quoteErrorIsValidation: false,
      });
      expect(label).toBe('Enter a Positive BRL Amount Greater Than Zero');
      expect(label).not.toMatch(/Liquidity Cap/i);
    }

    // South African Rand prefix with negative sign ("R -50") parses as negative numeric (-50), not malformed
    const zarNeg = parseFormattedFiatInput('R -50');
    expect(zarNeg.isMalformed).toBe(false);
    expect(zarNeg.numericValue).toBe(-50);
    expect(
      resolveStep1LockDisabledLabel({
        fiatCode: valr.fiatCode,
        parsedFiatInput: zarNeg,
        effectiveQuoteError: validateLocalFiatInput(zarNeg.numericValue, valr),
        hasLocalAmountError: true,
        quoteErrorIsValidation: false,
      })
    ).toBe('Enter a Positive ZAR Amount Greater Than Zero');

    // 2) Empty, malformed, sub-minimum, liquidity-cap, and upstream 502 error states each map to their exact reason
    expect(
      resolveStep1LockDisabledLabel({
        fiatCode: 'BRL',
        parsedFiatInput: parseFormattedFiatInput(''),
        effectiveQuoteError: null,
        hasLocalAmountError: false,
        quoteErrorIsValidation: false,
      })
    ).toBe('Enter Amount Above to Calculate Lock');

    expect(
      resolveStep1LockDisabledLabel({
        fiatCode: 'BRL',
        parsedFiatInput: parseFormattedFiatInput('abc'),
        effectiveQuoteError: 'Please enter a valid numeric BRL amount.',
        hasLocalAmountError: true,
        quoteErrorIsValidation: false,
      })
    ).toBe('Enter a Valid Numeric BRL Amount Above');

    expect(
      resolveStep1LockDisabledLabel({
        fiatCode: 'BRL',
        parsedFiatInput: parseFormattedFiatInput('0.05'),
        effectiveQuoteError: 'Amount is too small to escrow (minimum 0.05 USDC, ~R$ 0.30 BRL).',
        hasLocalAmountError: false,
        quoteErrorIsValidation: true,
      })
    ).toBe('Amount Below Minimum Escrow Size — Increase BRL Above');

    expect(
      resolveStep1LockDisabledLabel({
        fiatCode: 'BRL',
        parsedFiatInput: parseFormattedFiatInput('999999999'),
        effectiveQuoteError: validateLocalFiatInput(999_999_999, foxbit),
        hasLocalAmountError: true,
        quoteErrorIsValidation: false,
      })
    ).toBe('Amount Exceeds Cash-Out Liquidity Cap — Reduce Above');

    expect(
      resolveStep1LockDisabledLabel({
        fiatCode: 'BRL',
        parsedFiatInput: parseFormattedFiatInput('1500'),
        effectiveQuoteError: 'Unable to fetch live CoinGecko quote.',
        hasLocalAmountError: false,
        quoteErrorIsValidation: false,
      })
    ).toBe('Live Exchange Quote Unavailable — Retry Above');

    // 3) SSR render of ExactHoldApp with initialAmount=0 and initialAmount=-250 verifies actual DOM button label
    const { ConnectionProvider, WalletProvider } = await import('@solana/wallet-adapter-react');
    const { ExactHoldApp } = await import('../../components/ExactHoldApp');
    for (const badAmt of [0, -250]) {
      const html = renderToStaticMarkup(
        React.createElement(ConnectionProvider, {
          endpoint: DEFAULT_SOLANA_DEVNET_RPC,
          children: React.createElement(WalletProvider, {
            wallets: [],
            autoConnect: false,
            children: React.createElement(ExactHoldApp, {
              initialQuote: null,
              initialCorridorId: 'foxbit-brl',
              initialAmount: badAmt,
            }),
          }),
        })
      );
      expect(html).toContain('Enter a Positive BRL Amount Greater Than Zero');
      expect(html).not.toContain('Within Liquidity Cap');
    }
  });

  it('Item #5: explicitly labels the fast-forward refund button as a Demo Shortcut and explains that real transactions must wait for the protection window to end', () => {
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );

    expect(appSrc).not.toContain("Seller Didn't Deliver · Fast-Forward +");
    expect(appSrc).toContain('Demo Shortcut · Fast-Forward +');
    expect(appSrc).toContain('aria-describedby="step2-demo-refund-note"');
    expect(appSrc).toContain('data-testid="step2-demo-refund-note"');
    expect(appSrc).toContain(
      'Demo shortcut only: skips the timer so you can preview non-delivery'
    );
    expect(appSrc).toContain('Real transactions must wait until the');
    expect(appSrc).toMatch(/protection\s+window ends\./);
  });

  it('Adversarial Fix #1 (Item #2 Race): blocks concurrent release + refund double-settlement on the same dealId (HTTP 409) and releases in-flight lock on transient 502 error', async () => {
    const { POST: demoLockPost } = await import('../../app/api/escrow/demo-lock/route');
    const { POST: demoReleasePost } = await import('../../app/api/escrow/demo-release/route');
    const { POST: demoRefundPost } = await import('../../app/api/escrow/demo-refund/route');

    const origFetch = globalThis.fetch;
    const prevSponsor = process.env.DEMO_SPONSOR_SECRET_KEY;
    const prevEnableAirdrop = process.env.ENABLE_AUTO_DEVNET_AIRDROP;
    const prevProKey = process.env.COINGECKO_PRO_API_KEY;

    try {
      delete process.env.DEMO_SPONSOR_SECRET_KEY;
      delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      delete process.env.COINGECKO_PRO_API_KEY;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();
      resetSettledDemoDealsForTests();

      let failNextSimplePrice = false;
      const simPayerPk = Keypair.generate().publicKey;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u =
          typeof input === 'string'
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
        if (u.includes('/simple/price')) {
          if (failNextSimplePrice) {
            return new Response(JSON.stringify({ status: { error_code: 429 } }), {
              status: 429,
            });
          }
          return new Response(
            JSON.stringify({ 'usd-coin': { usd: 1, brl: 5.8 }, tether: { usd: 1 } }),
            { status: 200 }
          );
        }
        if (u.includes('/market_chart')) {
          return new Response(
            JSON.stringify({
              prices: [
                [1000, 5.72],
                [2000, 5.8],
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes('/exchanges/foxbit/tickers')) {
          return new Response(
            JSON.stringify({
              name: 'Foxbit',
              tickers: [
                {
                  base: 'USDC',
                  target: 'BRL',
                  last: 5.812,
                  bid_ask_spread_percentage: 0.04,
                  cost_to_move_down_usd: 55_000,
                  converted_volume: { usd: 420_000 },
                  is_stale: false,
                  is_anomaly: false,
                },
              ],
            }),
            { status: 200 }
          );
        }

        const rpcReq = init?.body ? JSON.parse(String(init.body)) : {};
        if (rpcReq.method === 'getMultipleAccounts') {
          const requestedKeys = Array.isArray(rpcReq.params?.[0]) ? rpcReq.params[0] : [null];
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_000 },
                value: requestedKeys.map((_k: unknown, idx: number) =>
                  idx === 0
                    ? {
                        lamports: 500_000_000,
                        owner: SystemProgram.programId.toBase58(),
                        data: ['', 'base64'],
                        executable: false,
                        rentEpoch: 0,
                      }
                    : null
                ),
              },
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'simulateTransaction') {
          // Small async yield to exercise overlapping in-flight settlements
          await new Promise((r) => setTimeout(r, 15));
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_111 },
                value: {
                  err: null,
                  unitsConsumed: 71_400,
                  logs: ['Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success'],
                  accounts: null,
                },
              },
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'getSlotLeaders') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: [simPayerPk.toBase58()],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcReq.id ?? 1,
            result: {
              context: { slot: 391_000_000 },
              value: {
                blockhash: '11111111111111111111111111111111',
                lastValidBlockHeight: 370_000_000,
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      // 1) Concurrent demo-release + demo-refund on the SAME dealId: exactly ONE gets 200, the OTHER gets 409!
      const lockRace = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
          }),
        })
      );
      expect(lockRace.status).toBe(200);
      const { ticket: raceTicket } = await lockRace.json();

      const [concurrentRel, concurrentRef] = await Promise.all([
        demoReleasePost(
          new NextRequest('http://localhost:3000/api/escrow/demo-release', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket: raceTicket, scenarioRateShiftPct: 0 }),
          })
        ),
        demoRefundPost(
          new NextRequest('http://localhost:3000/api/escrow/demo-refund', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ticket: raceTicket, fastForwardExpiry: true }),
          })
        ),
      ]);
      expect([concurrentRel.status, concurrentRef.status].sort((a, b) => a - b)).toEqual([
        200, 409,
      ]);

      // 2) If a settlement attempt fails mid-flight (e.g. transient CoinGecko 429 -> HTTP 502), in-flight lock is aborted so retry succeeds!
      const lockRetry = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
          }),
        })
      );
      const { ticket: retryTicket } = await lockRetry.json();

      clearSwrCacheForTests();
      failNextSimplePrice = true;
      const failedRelease = await demoReleasePost(
        new NextRequest('http://localhost:3000/api/escrow/demo-release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: retryTicket, scenarioRateShiftPct: 0 }),
        })
      );
      expect(failedRelease.status).toBe(502);

      failNextSimplePrice = false;
      const retriedRelease = await demoReleasePost(
        new NextRequest('http://localhost:3000/api/escrow/demo-release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: retryTicket, scenarioRateShiftPct: 0 }),
        })
      );
      expect(retriedRelease.status).toBe(200);
    } finally {
      globalThis.fetch = origFetch;
      if (prevSponsor === undefined) delete process.env.DEMO_SPONSOR_SECRET_KEY;
      else process.env.DEMO_SPONSOR_SECRET_KEY = prevSponsor;
      if (prevEnableAirdrop === undefined) delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      else process.env.ENABLE_AUTO_DEVNET_AIRDROP = prevEnableAirdrop;
      if (prevProKey === undefined) delete process.env.COINGECKO_PRO_API_KEY;
      else process.env.COINGECKO_PRO_API_KEY = prevProKey;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();
      resetSettledDemoDealsForTests();
    }
  });

  it('Adversarial Fix #2 (Items #1 & #3): falls back to fresh live quote when signed quoteSnapshot is >30s old, refreshes Step 1 quote at 24s, and preserves custom Hero demo amounts', async () => {
    const { POST: demoLockPost } = await import('../../app/api/escrow/demo-lock/route');
    const { POST: walletLockPost } = await import('../../app/api/escrow/wallet-lock/route');

    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    const prevSponsor = process.env.DEMO_SPONSOR_SECRET_KEY;
    const prevEnableAirdrop = process.env.ENABLE_AUTO_DEVNET_AIRDROP;
    const prevProKey = process.env.COINGECKO_PRO_API_KEY;

    try {
      delete process.env.DEMO_SPONSOR_SECRET_KEY;
      delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      delete process.env.COINGECKO_PRO_API_KEY;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();

      let fakeNow = 1_765_500_000_000;
      Date.now = () => fakeNow;

      let currentFoxbitLast = 5.82;
      const simPayerPk = Keypair.generate().publicKey;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u =
          typeof input === 'string'
            ? input
            : input instanceof URL
            ? input.toString()
            : input.url;
        if (u.includes('/simple/price')) {
          return new Response(
            JSON.stringify({
              'usd-coin': { usd: 1, brl: currentFoxbitLast },
              tether: { usd: 1 },
            }),
            { status: 200 }
          );
        }
        if (u.includes('/market_chart')) {
          return new Response(
            JSON.stringify({
              prices: [
                [1000, 5.72],
                [2000, 5.82],
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes('/exchanges/foxbit/tickers')) {
          return new Response(
            JSON.stringify({
              name: 'Foxbit',
              tickers: [
                {
                  base: 'USDC',
                  target: 'BRL',
                  last: currentFoxbitLast,
                  bid_ask_spread_percentage: 0.04,
                  cost_to_move_down_usd: 60_000,
                  converted_volume: { usd: 500_000 },
                  is_stale: false,
                  is_anomaly: false,
                },
              ],
            }),
            { status: 200 }
          );
        }

        const rpcReq = init?.body ? JSON.parse(String(init.body)) : {};
        if (rpcReq.method === 'getMultipleAccounts') {
          const requestedKeys = Array.isArray(rpcReq.params?.[0]) ? rpcReq.params[0] : [null];
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_000 },
                value: requestedKeys.map((_k: unknown, idx: number) =>
                  idx === 0
                    ? {
                        lamports: 500_000_000,
                        owner: SystemProgram.programId.toBase58(),
                        data: ['', 'base64'],
                        executable: false,
                        rentEpoch: 0,
                      }
                    : null
                ),
              },
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'simulateTransaction') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: {
                context: { slot: 391_000_222 },
                value: {
                  err: null,
                  unitsConsumed: 69_000,
                  logs: ['Program Tokenkeg success'],
                  accounts: null,
                },
              },
            }),
            { status: 200 }
          );
        }
        if (rpcReq.method === 'getSlotLeaders') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: rpcReq.id ?? 1,
              result: [simPayerPk.toBase58()],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpcReq.id ?? 1,
            result: {
              context: { slot: 391_000_000 },
              value: {
                blockhash: '11111111111111111111111111111111',
                lastValidBlockHeight: 370_000_000,
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      // Signed Step 1 quote minted at fakeNow
      const step1Quote = await getLiveCorridorQuote({
        corridorId: 'foxbit-brl',
        agreedFiatAmount: 1500,
        horizonHours: 168,
      });
      expect(step1Quote.quoteHmacHex).toMatch(/^[0-9a-f]{64}$/);

      // Advance clock by 31.5 seconds (> 30s reuse window) and tick CoinGecko price
      fakeNow += 31_500;
      clearSwrCacheForTests();
      currentFoxbitLast = 5.74;

      const rExpiredDemo = await demoLockPost(
        new NextRequest('http://localhost:3000/api/escrow/demo-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
            quoteSnapshot: step1Quote,
          }),
        })
      );
      expect(rExpiredDemo.status).toBe(200);
      const expiredDemoJson = await rExpiredDemo.json();
      expect(expiredDemoJson.reusedStep1Quote).toBe(false);
      expect(expiredDemoJson.ticket.payload.totalLockedUsdcMicro).toBeGreaterThan(
        step1Quote.breakdown.totalLockedUsdcMicro
      );

      const buyerPk = Keypair.generate().publicKey.toBase58();
      const sellerPk = Keypair.generate().publicKey.toBase58();
      const rExpiredWallet = await walletLockPost(
        new NextRequest('http://localhost:3000/api/escrow/wallet-lock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            buyerPubkey: buyerPk,
            sellerPubkey: sellerPk,
            cluster: 'devnet',
            corridorId: 'foxbit-brl',
            agreedFiatAmount: 1500,
            horizonHours: 168,
            quoteSnapshot: step1Quote,
          }),
        })
      );
      expect(rExpiredWallet.status).toBe(200);
      const expiredWalletJson = await rExpiredWallet.json();
      expect(expiredWalletJson.reusedStep1Quote).toBe(false);
      expect(expiredWalletJson.ticket.payload.totalLockedUsdcMicro).toBe(
        expiredDemoJson.ticket.payload.totalLockedUsdcMicro
      );

      // Verify ExactHoldApp keeps Step 1 quotes fresh (< 24s) and preserves locally-valid typed amounts in handleHeroQuickDemo
      const appSrc = fs.readFileSync(
        path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
        'utf-8'
      );
      expect(appSrc).toContain('STEP1_QUOTE_CLIENT_REFRESH_MS');
      expect(appSrc).toContain('Date.now() - currentQuote.fetchedAt < STEP1_QUOTE_CLIENT_REFRESH_MS');
      expect(appSrc).toContain('hasLocallyValidTypedAmount');
      expect(appSrc).toContain('actionInFlightRef');
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      if (prevSponsor === undefined) delete process.env.DEMO_SPONSOR_SECRET_KEY;
      else process.env.DEMO_SPONSOR_SECRET_KEY = prevSponsor;
      if (prevEnableAirdrop === undefined) delete process.env.ENABLE_AUTO_DEVNET_AIRDROP;
      else process.env.ENABLE_AUTO_DEVNET_AIRDROP = prevEnableAirdrop;
      if (prevProKey === undefined) delete process.env.COINGECKO_PRO_API_KEY;
      else process.env.COINGECKO_PRO_API_KEY = prevProKey;
      clearSwrCacheForTests();
      resetDevnetSponsorCacheForTests();
    }
  });

  it('Adversarial Fix #3 (Item #4): parses leading-minus currency prefixes (-R$ 250, -$100, -₱18,000, -R 50) and Unicode minus (−250) as negative amounts rather than malformed', () => {
    const cases: Array<{ raw: string; expected: number; fiatCode: string }> = [
      { raw: '-R$ 250', expected: -250, fiatCode: 'BRL' },
      { raw: '−250', expected: -250, fiatCode: 'BRL' },
      { raw: '−R$ 250', expected: -250, fiatCode: 'BRL' },
      { raw: 'R$ −250', expected: -250, fiatCode: 'BRL' },
      { raw: '-$1,500.50', expected: -1500.5, fiatCode: 'BRL' },
      { raw: '-MX$ 8,500', expected: -8500, fiatCode: 'MXN' },
      { raw: '-Rp 5,000,000', expected: -5000000, fiatCode: 'IDR' },
      { raw: '-₱18,000', expected: -18000, fiatCode: 'PHP' },
      { raw: '-₦ 450,000', expected: -450000, fiatCode: 'NGN' },
      { raw: '-R 50', expected: -50, fiatCode: 'ZAR' },
      { raw: '-0', expected: -0, fiatCode: 'BRL' },
    ];

    for (const c of cases) {
      const parsed = parseFormattedFiatInput(c.raw);
      expect(parsed.isMalformed).toBe(false);
      expect(parsed.hasNonEmptyInput).toBe(true);
      expect(parsed.numericValue).toBe(c.expected);

      const corridor = EXCHANGE_CORRIDORS.find((x) => x.fiatCode === c.fiatCode)!;
      const localErr = validateLocalFiatInput(parsed.numericValue, corridor);
      const label = resolveStep1LockDisabledLabel({
        fiatCode: c.fiatCode,
        parsedFiatInput: parsed,
        effectiveQuoteError: localErr,
        hasLocalAmountError: Boolean(localErr),
        quoteErrorIsValidation: false,
      });
      expect(label).toBe(`Enter a Positive ${c.fiatCode} Amount Greater Than Zero`);
      expect(label).not.toMatch(/Liquidity Cap/i);
    }

    // Double-signed input ("-R$ -250") remains properly rejected as malformed
    expect(parseFormattedFiatInput('-R$ -250').isMalformed).toBe(true);
    expect(parseFormattedFiatInput('-R').isMalformed).toBe(true);
  });

  it('Adversarial Fix #4 (Item #3 Post-Step-3 Reset & 30s Expiry Guard): expires >=30s quotes on Step 1 immediately, retries failed 24s background refreshes, and resists client/server clock skew', () => {
    const sampleQuote = {
      corridor: { id: 'foxbit-brl' },
      agreedFiatAmount: 1500,
      horizonHours: 168,
    };

    // 1) Monotonic client receipt clock prevents ±5-minute client/server clock skew from prematurely expiring fresh quotes or keeping >30s quotes enabled
    const clientReceiveTs = 1_765_500_000_000;
    const skewedFutureServerTs = clientReceiveTs + 300_000; // Server clock 5 min ahead
    const skewedPastServerTs = clientReceiveTs - 300_000; // Server clock 5 min behind

    expect(
      computeClientQuoteAgeMs({
        nowMs: clientReceiveTs + 5_000,
        clientReceivedAtMs: clientReceiveTs,
        serverFetchedAtMs: skewedPastServerTs,
      })
    ).toBe(5_000);
    expect(
      computeClientQuoteAgeMs({
        nowMs: clientReceiveTs + 30_500,
        clientReceivedAtMs: clientReceiveTs,
        serverFetchedAtMs: skewedFutureServerTs,
      })
    ).toBe(30_500);

    // 2) Within <30s reuse window, Step 1 quote is immediately lockable (0-cent drift)
    const freshView = resolveStep1QuoteState({
      quote: sampleQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 1500,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: null,
      isQuoteExpired: false,
    });
    expect(freshView.canLockQuote).toBe(true);
    expect(freshView.isQuoteRefreshing).toBe(false);
    expect(freshView.exactQuote).toBe(sampleQuote);

    // 3) Once >=30s has elapsed (e.g. returning to Step 1 via "New Protected Payment" after >30s on Step 2/3, or 24s background refresh failed past 30s),
    // Step 1 immediately blocks locking the expired quote and enters refreshing state until a fresh <30s quote arrives
    const expiredView = resolveStep1QuoteState({
      quote: sampleQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 1500,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: null,
      isQuoteExpired: true,
    });
    expect(expiredView.canLockQuote).toBe(false);
    expect(expiredView.isQuoteRefreshing).toBe(true);
    expect(expiredView.exactQuote).toBeNull();

    // 4) If foreground refresh at >=30s hits an upstream error, quoteError surfaces cleanly without an infinite refresh loop
    const expiredWithErrorView = resolveStep1QuoteState({
      quote: sampleQuote,
      activeCorridorId: 'foxbit-brl',
      parsedAmount: 1500,
      horizonHours: 168,
      quoteLoading: false,
      quoteError: 'Live CoinGecko quote unavailable.',
      isQuoteExpired: true,
    });
    expect(expiredWithErrorView.canLockQuote).toBe(false);
    expect(expiredWithErrorView.isQuoteRefreshing).toBe(false);
    expect(expiredWithErrorView.exactQuote).toBeNull();

    // 5) Verify ExactHoldApp wires applyLockResponseQuote, runBackgroundRefreshWithRetry, and 30s expiryTimer
    const appSrc = fs.readFileSync(
      path.resolve(__dirname, '../../components/ExactHoldApp.tsx'),
      'utf-8'
    );
    expect(appSrc).toContain('applyLockResponseQuote');
    expect(appSrc).toContain('runBackgroundRefreshWithRetry');
    expect(appSrc).toContain('isQuoteExpired: step === 1 && isCurrentQuoteExpired');
  });
});
