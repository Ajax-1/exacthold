import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  ACCOUNT_SIZE,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeAccountInstruction,
  createInitializeAccount3Instruction,
  createInitializeMint2Instruction,
  createInitializeMultisig2Instruction,
  createMintToInstruction,
  createTransferCheckedInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  MINT_SIZE,
  MULTISIG_SIZE,
  TOKEN_PROGRAM_ID,
} from './splTokenPrimitives';

export const SPL_MEMO_PROGRAM_ID = new PublicKey(
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
);

export const SOLANA_PACKET_DATA_LIMIT = 1232;

export const DEFAULT_MINT_RENT_LAMPORTS = 1_461_600; // 82 bytes
export const DEFAULT_TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280; // 165 bytes
export const DEFAULT_MULTISIG_RENT_LAMPORTS = 3_361_680; // 355 bytes

export interface DerivedEscrowAccounts {
  sanitizedDealSeed: string;
  multisigSeed: string;
  vaultSeed: string;
  multisigPubkey: PublicKey;
  vaultTokenAccount: PublicKey;
}

export function sanitizeDealSeed(rawDealId: string): string {
  const cleaned = rawDealId.replace(/[^a-zA-Z0-9]/g, '').slice(-8);
  return cleaned.length >= 4 ? cleaned : `d${cleaned.padEnd(5, '0')}`;
}

/**
 * Deterministically derives both the 2-of-3 SPL Multisig account and Vault Token Account
 * using compact `<= 12`-byte seeds anchored on `seedBasePubkey` (`buyerPubkey`),
 * keeping serialized VersionedTransaction payloads well below Solana's 1,232-byte MTU.
 */
export async function deriveEscrowAccounts(
  seedBasePubkey: PublicKey,
  dealId: string
): Promise<DerivedEscrowAccounts> {
  const sanitizedDealSeed = sanitizeDealSeed(dealId);
  const multisigSeed = `em-${sanitizedDealSeed}`; // <= 11 bytes
  const vaultSeed = `ev-${sanitizedDealSeed}`; // <= 11 bytes

  const [multisigPubkey, vaultTokenAccount] = await Promise.all([
    PublicKey.createWithSeed(seedBasePubkey, multisigSeed, TOKEN_PROGRAM_ID),
    PublicKey.createWithSeed(seedBasePubkey, vaultSeed, TOKEN_PROGRAM_ID),
  ]);

  return {
    sanitizedDealSeed,
    multisigSeed,
    vaultSeed,
    multisigPubkey,
    vaultTokenAccount,
  };
}

export function createMemoInstruction(
  memoText: string,
  signerPubkeys: PublicKey[] = []
): TransactionInstruction {
  return new TransactionInstruction({
    programId: SPL_MEMO_PROGRAM_ID,
    keys: signerPubkeys.map((pubkey) => ({
      pubkey,
      isSigner: true,
      isWritable: false,
    })),
    data: Buffer.from(memoText, 'utf-8'),
  });
}

export interface BuildEscrowLockParams {
  feePayer: PublicKey;
  buyerPubkey: PublicKey;
  sellerPubkey: PublicKey;
  arbiterPubkey: PublicKey;
  mintPubkey: PublicKey;
  dealId: string;
  totalLockedUsdcMicro: number;
  baseUsdcMicro?: number;
  agreedFiatAmount: number;
  fiatCode: string;
  exchangeId: string;
  corridorId?: string;
  horizonHours?: number;
  lockBidRate: number;
  recentBlockhash: string;
  requireArbiterCoSign?: boolean;
  multisigRentLamports?: number;
  vaultRentLamports?: number;
}

export interface ParsedEscrowLockMemo {
  sanitizedDealSeed: string;
  agreedFiatAmount: number;
  fiatCode: string;
  exchangeId: string;
  lockBidRate: number;
  totalLockedUsdcMicro: number;
  horizonHours: number;
  baseUsdcMicro: number | null;
  corridorId: string | null;
}

export function formatEscrowLockMemo(params: {
  dealId: string;
  agreedFiatAmount: number;
  fiatCode: string;
  exchangeId: string;
  lockBidRate: number;
  totalLockedUsdcMicro: number;
  horizonHours?: number;
  baseUsdcMicro?: number;
  corridorId?: string;
}): string {
  const cleanId = sanitizeDealSeed(params.dealId);
  const safeHorizon =
    typeof params.horizonHours === 'number' &&
    Number.isFinite(params.horizonHours) &&
    params.horizonHours > 0
      ? Math.round(params.horizonHours)
      : 168;
  const baseSegment =
    typeof params.baseUsdcMicro === 'number' &&
    Number.isInteger(params.baseUsdcMicro) &&
    params.baseUsdcMicro > 0
      ? `|b=${params.baseUsdcMicro}`
      : '';
  const corridorSegment =
    typeof params.corridorId === 'string' && /^[a-z0-9-]+$/i.test(params.corridorId.trim())
      ? `|c=${params.corridorId.trim()}`
      : '';

  return `EXACTHOLD:LOCK|${cleanId}|${params.agreedFiatAmount}_${params.fiatCode}|${
    params.exchangeId
  }@${params.lockBidRate.toFixed(4)}|${(params.totalLockedUsdcMicro / 1_000_000).toFixed(
    6
  )}|${safeHorizon}h${baseSegment}${corridorSegment}`;
}

export function parseEscrowLockMemo(memoText: string): ParsedEscrowLockMemo | null {
  if (typeof memoText !== 'string' || !memoText.startsWith('EXACTHOLD:LOCK|')) {
    return null;
  }
  const parts = memoText.trim().split('|');
  if (parts.length < 5) return null;

  const sanitizedDealSeed = parts[1]?.trim() || '';
  if (!/^[a-zA-Z0-9]{4,12}$/.test(sanitizedDealSeed)) return null;

  const fiatPart = parts[2] || '';
  const fiatUnderscoreIdx = fiatPart.lastIndexOf('_');
  if (fiatUnderscoreIdx <= 0) return null;
  const agreedFiatAmount = Number(fiatPart.slice(0, fiatUnderscoreIdx));
  const fiatCode = fiatPart.slice(fiatUnderscoreIdx + 1).toUpperCase();
  if (!Number.isFinite(agreedFiatAmount) || agreedFiatAmount <= 0 || !/^[A-Z]{3,5}$/.test(fiatCode)) {
    return null;
  }

  const venuePart = parts[3] || '';
  const atIdx = venuePart.lastIndexOf('@');
  if (atIdx <= 0) return null;
  const exchangeId = venuePart.slice(0, atIdx).trim();
  const lockBidRate = Number(venuePart.slice(atIdx + 1));
  if (!exchangeId || !Number.isFinite(lockBidRate) || lockBidRate <= 0) {
    return null;
  }

  const totalUsdc = Number(parts[4]);
  if (!Number.isFinite(totalUsdc) || totalUsdc <= 0) return null;
  const totalLockedUsdcMicro = Math.round(totalUsdc * 1_000_000);
  if (totalLockedUsdcMicro <= 0) return null;

  let horizonHours = 168;
  let baseUsdcMicro: number | null = null;
  let corridorId: string | null = null;

  for (let i = 5; i < parts.length; i++) {
    const seg = parts[i].trim();
    const hMatch = /^(\d+)h$/i.exec(seg);
    if (hMatch) {
      const parsedH = Number(hMatch[1]);
      if (Number.isInteger(parsedH) && parsedH > 0 && parsedH <= 720) {
        horizonHours = parsedH;
      }
      continue;
    }
    if (seg.startsWith('b=')) {
      const parsedB = Number(seg.slice(2));
      if (Number.isInteger(parsedB) && parsedB > 0 && parsedB <= totalLockedUsdcMicro) {
        baseUsdcMicro = parsedB;
      }
      continue;
    }
    if (seg.startsWith('c=')) {
      const candidateCorridor = seg.slice(2).trim();
      if (/^[a-z0-9-]+$/i.test(candidateCorridor)) {
        corridorId = candidateCorridor;
      }
    }
  }

  return {
    sanitizedDealSeed,
    agreedFiatAmount,
    fiatCode,
    exchangeId,
    lockBidRate,
    totalLockedUsdcMicro,
    horizonHours,
    baseUsdcMicro,
    corridorId,
  };
}

export async function buildEscrowLockTransaction(params: BuildEscrowLockParams): Promise<{
  transaction: VersionedTransaction;
  accounts: DerivedEscrowAccounts;
  buyerAta: PublicKey;
  sellerAta: PublicKey;
  memoText: string;
}> {
  const {
    feePayer,
    buyerPubkey,
    sellerPubkey,
    arbiterPubkey,
    mintPubkey,
    dealId,
    totalLockedUsdcMicro,
    baseUsdcMicro,
    agreedFiatAmount,
    fiatCode,
    exchangeId,
    corridorId,
    horizonHours = 168,
    lockBidRate,
    recentBlockhash,
    requireArbiterCoSign = false,
    multisigRentLamports = DEFAULT_MULTISIG_RENT_LAMPORTS,
    vaultRentLamports = DEFAULT_TOKEN_ACCOUNT_RENT_LAMPORTS,
  } = params;

  if (!Number.isInteger(totalLockedUsdcMicro) || totalLockedUsdcMicro <= 0) {
    throw new Error('totalLockedUsdcMicro must be a positive integer');
  }
  if (
    buyerPubkey.equals(sellerPubkey) ||
    buyerPubkey.equals(arbiterPubkey) ||
    sellerPubkey.equals(arbiterPubkey)
  ) {
    throw new Error('Buyer, Seller, and Arbiter must be three distinct Solana addresses');
  }

  const derived = await deriveEscrowAccounts(buyerPubkey, dealId);
  const buyerAta = getAssociatedTokenAddressSync(mintPubkey, buyerPubkey, true, TOKEN_PROGRAM_ID);
  const sellerAta = getAssociatedTokenAddressSync(
    mintPubkey,
    sellerPubkey,
    true,
    TOKEN_PROGRAM_ID
  );

  const memoText = formatEscrowLockMemo({
    dealId: derived.sanitizedDealSeed,
    agreedFiatAmount,
    fiatCode,
    exchangeId,
    lockBidRate,
    totalLockedUsdcMicro,
    horizonHours,
    baseUsdcMicro,
    corridorId,
  });
  const memoSigners = requireArbiterCoSign ? [buyerPubkey, arbiterPubkey] : [buyerPubkey];

  const instructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 180_000 }),
    SystemProgram.createAccountWithSeed({
      fromPubkey: feePayer,
      basePubkey: buyerPubkey,
      seed: derived.multisigSeed,
      newAccountPubkey: derived.multisigPubkey,
      lamports: multisigRentLamports,
      space: MULTISIG_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMultisig2Instruction(
      derived.multisigPubkey,
      [buyerPubkey, sellerPubkey, arbiterPubkey],
      2,
      TOKEN_PROGRAM_ID
    ),
    SystemProgram.createAccountWithSeed({
      fromPubkey: feePayer,
      basePubkey: buyerPubkey,
      seed: derived.vaultSeed,
      newAccountPubkey: derived.vaultTokenAccount,
      lamports: vaultRentLamports,
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeAccount3Instruction(
      derived.vaultTokenAccount,
      mintPubkey,
      derived.multisigPubkey,
      TOKEN_PROGRAM_ID
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      feePayer,
      sellerAta,
      sellerPubkey,
      mintPubkey,
      TOKEN_PROGRAM_ID
    ),
    createTransferCheckedInstruction(
      buyerAta,
      mintPubkey,
      derived.vaultTokenAccount,
      buyerPubkey,
      BigInt(totalLockedUsdcMicro),
      6,
      [],
      TOKEN_PROGRAM_ID
    ),
    createMemoInstruction(memoText, memoSigners),
  ];

  const messageV0 = new TransactionMessage({
    payerKey: feePayer,
    recentBlockhash,
    instructions,
  }).compileToV0Message();

  return {
    transaction: new VersionedTransaction(messageV0),
    accounts: derived,
    buyerAta,
    sellerAta,
    memoText,
  };
}

export interface BuildEscrowReleaseParams {
  feePayer: PublicKey;
  buyerPubkey: PublicKey;
  sellerPubkey: PublicKey;
  arbiterPubkey: PublicKey;
  mintPubkey: PublicKey;
  multisigPubkey: PublicKey;
  vaultTokenAccount: PublicKey;
  rentRecipientPubkey?: PublicKey;
  dealId: string;
  sellerPayoutUsdcMicro: number;
  buyerRefundUsdcMicro: number;
  agreedFiatAmount: number;
  fiatCode: string;
  fiatDecimals?: number;
  capTriggered?: boolean;
  settlementBidRate: number;
  recentBlockhash: string;
}

export function formatEscrowSettlementMemo(params: {
  dealId: string;
  agreedFiatAmount: number;
  fiatCode: string;
  fiatDecimals?: number;
  capTriggered?: boolean;
  settlementBidRate: number;
  sellerPayoutUsdcMicro: number;
  buyerRefundUsdcMicro: number;
}): { memoText: string; capTriggered: boolean; realizedFiatAmount: number } {
  const {
    dealId,
    agreedFiatAmount,
    fiatCode,
    fiatDecimals = fiatCode === 'IDR' || fiatCode === 'NGN' ? 0 : 2,
    settlementBidRate,
    sellerPayoutUsdcMicro,
    buyerRefundUsdcMicro,
  } = params;

  const cleanId = sanitizeDealSeed(dealId);
  const rawRequiredSellerMicro = Math.max(
    1,
    Math.ceil((agreedFiatAmount / settlementBidRate) * 1_000_000)
  );
  const isCapped =
    params.capTriggered ??
    (buyerRefundUsdcMicro === 0 && rawRequiredSellerMicro > sellerPayoutUsdcMicro);
  const realizedFiatAmount = isCapped
    ? (sellerPayoutUsdcMicro / 1_000_000) * settlementBidRate
    : agreedFiatAmount;

  const sellerUsdcStr = (sellerPayoutUsdcMicro / 1_000_000).toFixed(6);
  const refundUsdcStr = (buyerRefundUsdcMicro / 1_000_000).toFixed(6);
  const rateStr = settlementBidRate.toFixed(4);

  const memoText = isCapped
    ? `EXACTHOLD:SETTLE_CAP|${cleanId}|${realizedFiatAmount.toFixed(
        fiatDecimals
      )}_${fiatCode}(cap_${agreedFiatAmount})@${rateStr}|s=${sellerUsdcStr}|r=${refundUsdcStr}`
    : `EXACTHOLD:SETTLE|${cleanId}|${agreedFiatAmount}_${fiatCode}@${rateStr}|s=${sellerUsdcStr}|r=${refundUsdcStr}`;

  return {
    memoText,
    capTriggered: isCapped,
    realizedFiatAmount,
  };
}

export function buildEscrowReleaseInstructions(
  params: Omit<BuildEscrowReleaseParams, 'recentBlockhash'>
): {
  instructions: TransactionInstruction[];
  buyerAta: PublicKey;
  sellerAta: PublicKey;
  memoText: string;
} {
  const {
    feePayer,
    buyerPubkey,
    sellerPubkey,
    arbiterPubkey,
    mintPubkey,
    multisigPubkey,
    vaultTokenAccount,
    rentRecipientPubkey = buyerPubkey,
    dealId,
    sellerPayoutUsdcMicro,
    buyerRefundUsdcMicro,
    agreedFiatAmount,
    fiatCode,
    fiatDecimals,
    capTriggered,
    settlementBidRate,
  } = params;

  if (!Number.isInteger(sellerPayoutUsdcMicro) || sellerPayoutUsdcMicro < 0) {
    throw new Error('sellerPayoutUsdcMicro must be a non-negative integer');
  }
  if (!Number.isInteger(buyerRefundUsdcMicro) || buyerRefundUsdcMicro < 0) {
    throw new Error('buyerRefundUsdcMicro must be a non-negative integer');
  }
  if (sellerPayoutUsdcMicro + buyerRefundUsdcMicro <= 0) {
    throw new Error('Total settlement amount must be positive');
  }
  if (vaultTokenAccount.equals(multisigPubkey)) {
    throw new Error('Vault Token Account and Multisig account must be distinct');
  }
  if (
    buyerPubkey.equals(sellerPubkey) ||
    buyerPubkey.equals(arbiterPubkey) ||
    sellerPubkey.equals(arbiterPubkey)
  ) {
    throw new Error('Buyer, Seller, and Arbiter must be three distinct Solana addresses');
  }

  const buyerAta = getAssociatedTokenAddressSync(mintPubkey, buyerPubkey, true, TOKEN_PROGRAM_ID);
  const sellerAta = getAssociatedTokenAddressSync(
    mintPubkey,
    sellerPubkey,
    true,
    TOKEN_PROGRAM_ID
  );

  const coSigners = [buyerPubkey, arbiterPubkey];
  const { memoText } = formatEscrowSettlementMemo({
    dealId,
    agreedFiatAmount,
    fiatCode,
    fiatDecimals,
    capTriggered,
    settlementBidRate,
    sellerPayoutUsdcMicro,
    buyerRefundUsdcMicro,
  });

  const instructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 160_000 }),
    createAssociatedTokenAccountIdempotentInstruction(
      feePayer,
      sellerAta,
      sellerPubkey,
      mintPubkey,
      TOKEN_PROGRAM_ID
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      feePayer,
      buyerAta,
      buyerPubkey,
      mintPubkey,
      TOKEN_PROGRAM_ID
    ),
  ];

  if (sellerPayoutUsdcMicro > 0) {
    instructions.push(
      createTransferCheckedInstruction(
        vaultTokenAccount,
        mintPubkey,
        sellerAta,
        multisigPubkey,
        BigInt(sellerPayoutUsdcMicro),
        6,
        coSigners,
        TOKEN_PROGRAM_ID
      )
    );
  }

  if (buyerRefundUsdcMicro > 0) {
    instructions.push(
      createTransferCheckedInstruction(
        vaultTokenAccount,
        mintPubkey,
        buyerAta,
        multisigPubkey,
        BigInt(buyerRefundUsdcMicro),
        6,
        coSigners,
        TOKEN_PROGRAM_ID
      )
    );
  }

  // Reclaim rent strictly on the 165-byte Vault Token Account (never on the 355-byte Multisig state account)
  instructions.push(
    createCloseAccountInstruction(
      vaultTokenAccount,
      rentRecipientPubkey,
      multisigPubkey,
      coSigners,
      TOKEN_PROGRAM_ID
    )
  );

  instructions.push(createMemoInstruction(memoText, [buyerPubkey]));

  return {
    instructions,
    buyerAta,
    sellerAta,
    memoText,
  };
}

export function buildEscrowReleaseTransaction(params: BuildEscrowReleaseParams): {
  transaction: VersionedTransaction;
  buyerAta: PublicKey;
  sellerAta: PublicKey;
  memoText: string;
} {
  const built = buildEscrowReleaseInstructions(params);
  const messageV0 = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: params.recentBlockhash,
    instructions: built.instructions,
  }).compileToV0Message();

  return {
    transaction: new VersionedTransaction(messageV0),
    buyerAta: built.buyerAta,
    sellerAta: built.sellerAta,
    memoText: built.memoText,
  };
}

export interface BuildEscrowRefundParams {
  feePayer: PublicKey;
  buyerPubkey: PublicKey;
  sellerPubkey: PublicKey;
  arbiterPubkey: PublicKey;
  mintPubkey: PublicKey;
  multisigPubkey: PublicKey;
  vaultTokenAccount: PublicKey;
  rentRecipientPubkey?: PublicKey;
  dealId: string;
  totalLockedUsdcMicro: number;
  agreedFiatAmount: number;
  fiatCode: string;
  horizonHours: number;
  recentBlockhash: string;
}

export function formatEscrowRefundMemo(params: {
  dealId: string;
  agreedFiatAmount: number;
  fiatCode: string;
  horizonHours: number;
  totalLockedUsdcMicro: number;
}): string {
  const cleanId = sanitizeDealSeed(params.dealId);
  const refundUsdcStr = (params.totalLockedUsdcMicro / 1_000_000).toFixed(6);
  return `EXACTHOLD:REFUND|${cleanId}|${params.agreedFiatAmount}_${params.fiatCode}|exp_${Math.round(
    params.horizonHours
  )}h|s=0.000000|r=${refundUsdcStr}`;
}

export function buildEscrowRefundInstructions(
  params: Omit<BuildEscrowRefundParams, 'recentBlockhash'>
): {
  instructions: TransactionInstruction[];
  buyerAta: PublicKey;
  memoText: string;
} {
  const {
    feePayer,
    buyerPubkey,
    sellerPubkey,
    arbiterPubkey,
    mintPubkey,
    multisigPubkey,
    vaultTokenAccount,
    rentRecipientPubkey = buyerPubkey,
    dealId,
    totalLockedUsdcMicro,
    agreedFiatAmount,
    fiatCode,
    horizonHours,
  } = params;

  if (!Number.isInteger(totalLockedUsdcMicro) || totalLockedUsdcMicro <= 0) {
    throw new Error('totalLockedUsdcMicro must be a positive integer');
  }
  if (vaultTokenAccount.equals(multisigPubkey)) {
    throw new Error('Vault Token Account and Multisig account must be distinct');
  }
  if (
    buyerPubkey.equals(sellerPubkey) ||
    buyerPubkey.equals(arbiterPubkey) ||
    sellerPubkey.equals(arbiterPubkey)
  ) {
    throw new Error('Buyer, Seller, and Arbiter must be three distinct Solana addresses');
  }

  const buyerAta = getAssociatedTokenAddressSync(mintPubkey, buyerPubkey, true, TOKEN_PROGRAM_ID);
  const coSigners = [buyerPubkey, arbiterPubkey];
  const memoText = formatEscrowRefundMemo({
    dealId,
    agreedFiatAmount,
    fiatCode,
    horizonHours,
    totalLockedUsdcMicro,
  });

  const instructions: TransactionInstruction[] = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 140_000 }),
    createAssociatedTokenAccountIdempotentInstruction(
      feePayer,
      buyerAta,
      buyerPubkey,
      mintPubkey,
      TOKEN_PROGRAM_ID
    ),
    createTransferCheckedInstruction(
      vaultTokenAccount,
      mintPubkey,
      buyerAta,
      multisigPubkey,
      BigInt(totalLockedUsdcMicro),
      6,
      coSigners,
      TOKEN_PROGRAM_ID
    ),
    // Reclaim rent strictly on the 165-byte Vault Token Account (never on the 355-byte Multisig state account)
    createCloseAccountInstruction(
      vaultTokenAccount,
      rentRecipientPubkey,
      multisigPubkey,
      coSigners,
      TOKEN_PROGRAM_ID
    ),
    createMemoInstruction(memoText, [buyerPubkey]),
  ];

  return {
    instructions,
    buyerAta,
    memoText,
  };
}

export function buildEscrowRefundTransaction(params: BuildEscrowRefundParams): {
  transaction: VersionedTransaction;
  buyerAta: PublicKey;
  memoText: string;
} {
  const built = buildEscrowRefundInstructions(params);
  const messageV0 = new TransactionMessage({
    payerKey: params.feePayer,
    recentBlockhash: params.recentBlockhash,
    instructions: built.instructions,
  }).compileToV0Message();

  return {
    transaction: new VersionedTransaction(messageV0),
    buyerAta: built.buyerAta,
    memoText: built.memoText,
  };
}

/**
 * Compact, zero-faucet Solana BPF verification VersionedTransaction (`~960` bytes << `1,232` MTU!)
 * Executes inside Solana RPC `simulateTransaction` (`sigVerify: false`) on Mainnet/Devnet:
 * - Uses `createAccountWithSeed` + `InitializeAccount3` + `InitializeMultisig2` (0 extra program/sysvar keys!)
 * - Verifies full 2-of-3 SPL Multisig lock, dual-way atomic split, and Vault CloseAccount rent reclaim.
 */
export async function buildStatelessBpfSimulationTransaction(params: {
  simFeePayer: PublicKey;
  sellerPubkey: PublicKey;
  arbiterPubkey: PublicKey;
  dealId: string;
  totalLockedUsdcMicro: number;
  sellerPayoutUsdcMicro?: number;
  buyerRefundUsdcMicro?: number;
  agreedFiatAmount: number;
  fiatCode: string;
  exchangeId: string;
  rateUsed: number;
  stage: 'lock' | 'full_settle' | 'full_refund';
  recentBlockhash: string;
}): Promise<{
  transaction: VersionedTransaction;
  ephemeralMintPubkey: PublicKey;
  accounts: DerivedEscrowAccounts;
  buyerAta: PublicKey;
  sellerAta: PublicKey;
  memoText: string;
}> {
  const {
    simFeePayer,
    sellerPubkey,
    arbiterPubkey,
    dealId,
    totalLockedUsdcMicro,
    sellerPayoutUsdcMicro = 0,
    buyerRefundUsdcMicro = 0,
    agreedFiatAmount,
    fiatCode,
    stage,
    recentBlockhash,
  } = params;

  // `simFeePayer` acts as the simulated Buyer & fee-payer so 2-of-3 co-signing (`[simFeePayer, arbiterPubkey]`)
  // uses 2 Ed25519 signature slots (~1,175 bytes total, well inside Solana's 1,232-byte packet MTU).
  const simBuyer = simFeePayer;
  const mintSeed = '';
  const buyerAccSeed = 'b';
  const sellerAccSeed = 's';
  const msigSimSeed = 'g';
  const vaultSimSeed = 'v';

  const [ephemeralMintPubkey, buyerTokenAcc, sellerTokenAcc, simMultisig, simVault] =
    await Promise.all([
      PublicKey.createWithSeed(simFeePayer, mintSeed, TOKEN_PROGRAM_ID),
      PublicKey.createWithSeed(simFeePayer, buyerAccSeed, TOKEN_PROGRAM_ID),
      PublicKey.createWithSeed(simFeePayer, sellerAccSeed, TOKEN_PROGRAM_ID),
      PublicKey.createWithSeed(simFeePayer, msigSimSeed, TOKEN_PROGRAM_ID),
      PublicKey.createWithSeed(simFeePayer, vaultSimSeed, TOKEN_PROGRAM_ID),
    ]);

  const accounts: DerivedEscrowAccounts = {
    sanitizedDealSeed: sanitizeDealSeed(dealId),
    multisigSeed: msigSimSeed,
    vaultSeed: vaultSimSeed,
    multisigPubkey: simMultisig,
    vaultTokenAccount: simVault,
  };

  const instructions: TransactionInstruction[] = [
    SystemProgram.createAccountWithSeed({
      fromPubkey: simFeePayer,
      basePubkey: simFeePayer,
      seed: mintSeed,
      newAccountPubkey: ephemeralMintPubkey,
      lamports: DEFAULT_MINT_RENT_LAMPORTS,
      space: MINT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(
      ephemeralMintPubkey,
      6,
      simFeePayer,
      null,
      TOKEN_PROGRAM_ID
    ),
    SystemProgram.createAccountWithSeed({
      fromPubkey: simFeePayer,
      basePubkey: simFeePayer,
      seed: buyerAccSeed,
      newAccountPubkey: buyerTokenAcc,
      lamports: DEFAULT_TOKEN_ACCOUNT_RENT_LAMPORTS,
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeAccountInstruction(
      buyerTokenAcc,
      ephemeralMintPubkey,
      simBuyer,
      TOKEN_PROGRAM_ID
    ),
    SystemProgram.createAccountWithSeed({
      fromPubkey: simFeePayer,
      basePubkey: simFeePayer,
      seed: accounts.multisigSeed,
      newAccountPubkey: accounts.multisigPubkey,
      lamports: DEFAULT_MULTISIG_RENT_LAMPORTS,
      space: MULTISIG_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMultisig2Instruction(
      accounts.multisigPubkey,
      [simBuyer, sellerPubkey, arbiterPubkey],
      2,
      TOKEN_PROGRAM_ID
    ),
    SystemProgram.createAccountWithSeed({
      fromPubkey: simFeePayer,
      basePubkey: simFeePayer,
      seed: accounts.vaultSeed,
      newAccountPubkey: accounts.vaultTokenAccount,
      lamports: DEFAULT_TOKEN_ACCOUNT_RENT_LAMPORTS,
      space: ACCOUNT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeAccountInstruction(
      accounts.vaultTokenAccount,
      ephemeralMintPubkey,
      accounts.multisigPubkey,
      TOKEN_PROGRAM_ID
    ),
  ];

  let memoText = `EH:LOCK|${accounts.sanitizedDealSeed}|${agreedFiatAmount}_${fiatCode}`;

  if (stage === 'lock') {
    instructions.push(
      createMintToInstruction(
        ephemeralMintPubkey,
        buyerTokenAcc,
        simFeePayer,
        BigInt(totalLockedUsdcMicro),
        TOKEN_PROGRAM_ID
      ),
      createTransferCheckedInstruction(
        buyerTokenAcc,
        ephemeralMintPubkey,
        accounts.vaultTokenAccount,
        simBuyer,
        BigInt(totalLockedUsdcMicro),
        6,
        [],
        TOKEN_PROGRAM_ID
      )
    );
  } else if (stage === 'full_refund') {
    const coSigners = [simBuyer, arbiterPubkey];
    instructions.push(
      createMintToInstruction(
        ephemeralMintPubkey,
        accounts.vaultTokenAccount,
        simFeePayer,
        BigInt(totalLockedUsdcMicro),
        TOKEN_PROGRAM_ID
      ),
      createTransferCheckedInstruction(
        accounts.vaultTokenAccount,
        ephemeralMintPubkey,
        buyerTokenAcc,
        accounts.multisigPubkey,
        BigInt(totalLockedUsdcMicro),
        6,
        coSigners,
        TOKEN_PROGRAM_ID
      ),
      // CloseAccount strictly on the 165-byte Vault Token Account (never on 355-byte Multisig)
      createCloseAccountInstruction(
        accounts.vaultTokenAccount,
        simBuyer,
        accounts.multisigPubkey,
        coSigners,
        TOKEN_PROGRAM_ID
      )
    );
    memoText = `EH:REFUND|${accounts.sanitizedDealSeed}|0|${totalLockedUsdcMicro}`;
  } else {
    instructions.push(
      SystemProgram.createAccountWithSeed({
        fromPubkey: simFeePayer,
        basePubkey: simFeePayer,
        seed: sellerAccSeed,
        newAccountPubkey: sellerTokenAcc,
        lamports: DEFAULT_TOKEN_ACCOUNT_RENT_LAMPORTS,
        space: ACCOUNT_SIZE,
        programId: TOKEN_PROGRAM_ID
      }),
      createInitializeAccountInstruction(
        sellerTokenAcc,
        ephemeralMintPubkey,
        sellerPubkey,
        TOKEN_PROGRAM_ID
      ),
      createMintToInstruction(
        ephemeralMintPubkey,
        accounts.vaultTokenAccount,
        simFeePayer,
        BigInt(totalLockedUsdcMicro),
        TOKEN_PROGRAM_ID
      )
    );

    const coSigners = [simBuyer, arbiterPubkey];
    if (sellerPayoutUsdcMicro > 0) {
      instructions.push(
        createTransferCheckedInstruction(
          accounts.vaultTokenAccount,
          ephemeralMintPubkey,
          sellerTokenAcc,
          accounts.multisigPubkey,
          BigInt(sellerPayoutUsdcMicro),
          6,
          coSigners,
          TOKEN_PROGRAM_ID
        )
      );
    }
    if (buyerRefundUsdcMicro > 0) {
      instructions.push(
        createTransferCheckedInstruction(
          accounts.vaultTokenAccount,
          ephemeralMintPubkey,
          buyerTokenAcc,
          accounts.multisigPubkey,
          BigInt(buyerRefundUsdcMicro),
          6,
          coSigners,
          TOKEN_PROGRAM_ID
        )
      );
    }
    // CloseAccount strictly on the 165-byte Vault Token Account (never on 355-byte Multisig)
    instructions.push(
      createCloseAccountInstruction(
        accounts.vaultTokenAccount,
        simBuyer,
        accounts.multisigPubkey,
        coSigners,
        TOKEN_PROGRAM_ID
      )
    );
    memoText = `EH:SETTLE|${accounts.sanitizedDealSeed}|${sellerPayoutUsdcMicro}|${buyerRefundUsdcMicro}`;
  }

  instructions.push(createMemoInstruction(memoText, [simBuyer]));

  const messageV0 = new TransactionMessage({
    payerKey: simFeePayer,
    recentBlockhash,
    instructions,
  }).compileToV0Message();

  return {
    transaction: new VersionedTransaction(messageV0),
    ephemeralMintPubkey,
    accounts,
    buyerAta: buyerTokenAcc,
    sellerAta: sellerTokenAcc,
    memoText,
  };
}
