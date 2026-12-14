import {
  AccountMeta,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
} from '@solana/web3.js';

export const TOKEN_PROGRAM_ID = new PublicKey(
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
);

export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
);

export const MINT_SIZE = 82;
export const ACCOUNT_SIZE = 165;
export const MULTISIG_SIZE = 355;

// Canonical SPL Token Program instruction opcodes
export enum SplTokenInstruction {
  InitializeAccount = 1,
  InitializeMultisig = 2,
  Transfer = 3,
  MintTo = 7,
  CloseAccount = 9,
  TransferChecked = 12,
  MintToChecked = 14,
  InitializeAccount3 = 18,
  InitializeMultisig2 = 19,
  InitializeMint2 = 20,
}

function encodeU64LE(value: bigint): Buffer {
  if (value < BigInt(0) || value > BigInt('18446744073709551615')) {
    throw new Error(`u64 value out of range: ${value.toString()}`);
  }
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64LE(value, 0);
  return buf;
}

export function getAssociatedTokenAddressSync(
  mint: PublicKey,
  owner: PublicKey,
  allowOwnerOffCurve = false,
  programId: PublicKey = TOKEN_PROGRAM_ID,
  associatedTokenProgramId: PublicKey = ASSOCIATED_TOKEN_PROGRAM_ID
): PublicKey {
  if (!allowOwnerOffCurve && !PublicKey.isOnCurve(owner.toBytes())) {
    throw new Error('TokenOwnerOffCurveError');
  }
  const [address] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), programId.toBuffer(), mint.toBuffer()],
    associatedTokenProgramId
  );
  return address;
}

export function createAssociatedTokenAccountIdempotentInstruction(
  payer: PublicKey,
  associatedToken: PublicKey,
  owner: PublicKey,
  mint: PublicKey,
  programId: PublicKey = TOKEN_PROGRAM_ID,
  associatedTokenProgramId: PublicKey = ASSOCIATED_TOKEN_PROGRAM_ID
): TransactionInstruction {
  // Associated Token Account Program opcode 1 = CreateIdempotent
  return new TransactionInstruction({
    programId: associatedTokenProgramId,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: associatedToken, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

export function createInitializeMint2Instruction(
  mint: PublicKey,
  decimals: number,
  mintAuthority: PublicKey,
  freezeAuthority: PublicKey | null,
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  const data = Buffer.alloc(freezeAuthority ? 67 : 35);
  data.writeUInt8(SplTokenInstruction.InitializeMint2, 0);
  data.writeUInt8(decimals, 1);
  mintAuthority.toBuffer().copy(data, 2);
  if (freezeAuthority) {
    data.writeUInt8(1, 34);
    freezeAuthority.toBuffer().copy(data, 35);
  } else {
    data.writeUInt8(0, 34);
  }
  return new TransactionInstruction({
    programId,
    keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data,
  });
}

export function createInitializeMultisig2Instruction(
  account: PublicKey,
  signers: PublicKey[],
  m: number,
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  if (signers.length < 1 || signers.length > 11 || m < 1 || m > signers.length) {
    throw new Error(`Invalid SPL Multisig threshold ${m}-of-${signers.length}`);
  }
  const uniqueSigners = new Set(signers.map((s) => s.toBase58()));
  if (uniqueSigners.size !== signers.length) {
    throw new Error('SPL Multisig signers must be pairwise distinct public keys');
  }
  const keys: AccountMeta[] = [
    { pubkey: account, isSigner: false, isWritable: true },
    ...signers.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
  ];
  const data = Buffer.from([SplTokenInstruction.InitializeMultisig2, m]);
  return new TransactionInstruction({
    programId,
    keys,
    data,
  });
}

export function createInitializeAccountInstruction(
  account: PublicKey,
  mint: PublicKey,
  owner: PublicKey,
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([SplTokenInstruction.InitializeAccount]),
  });
}

export function createInitializeAccount3Instruction(
  account: PublicKey,
  mint: PublicKey,
  owner: PublicKey,
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  const data = Buffer.alloc(33);
  data.writeUInt8(SplTokenInstruction.InitializeAccount3, 0);
  owner.toBuffer().copy(data, 1);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function createMintToInstruction(
  mint: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: bigint,
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data.writeUInt8(SplTokenInstruction.MintTo, 0);
  encodeU64LE(amount).copy(data, 1);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

export function createTransferInstruction(
  source: PublicKey,
  destination: PublicKey,
  owner: PublicKey,
  amount: bigint,
  multiSigners: PublicKey[] = [],
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data.writeUInt8(SplTokenInstruction.Transfer, 0);
  encodeU64LE(amount).copy(data, 1);
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: multiSigners.length === 0, isWritable: false },
      ...multiSigners.map((s) => ({ pubkey: s, isSigner: true, isWritable: false })),
    ],
    data,
  });
}

export function createMintToCheckedInstruction(
  mint: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: bigint,
  decimals: number,
  multiSigners: PublicKey[] = [],
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(SplTokenInstruction.MintToChecked, 0);
  encodeU64LE(amount).copy(data, 1);
  data.writeUInt8(decimals, 9);

  const keys: AccountMeta[] = [
    { pubkey: mint, isSigner: false, isWritable: true },
    { pubkey: destination, isSigner: false, isWritable: true },
    { pubkey: authority, isSigner: multiSigners.length === 0, isWritable: false },
    ...multiSigners.map((s) => ({ pubkey: s, isSigner: true, isWritable: false })),
  ];

  return new TransactionInstruction({ programId, keys, data });
}

export function createTransferCheckedInstruction(
  source: PublicKey,
  mint: PublicKey,
  destination: PublicKey,
  owner: PublicKey,
  amount: bigint,
  decimals: number,
  multiSigners: PublicKey[] = [],
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  const data = Buffer.alloc(10);
  data.writeUInt8(SplTokenInstruction.TransferChecked, 0);
  encodeU64LE(amount).copy(data, 1);
  data.writeUInt8(decimals, 9);

  const keys: AccountMeta[] = [
    { pubkey: source, isSigner: false, isWritable: true },
    { pubkey: mint, isSigner: false, isWritable: false },
    { pubkey: destination, isSigner: false, isWritable: true },
    { pubkey: owner, isSigner: multiSigners.length === 0, isWritable: false },
    ...multiSigners.map((s) => ({ pubkey: s, isSigner: true, isWritable: false })),
  ];

  return new TransactionInstruction({ programId, keys, data });
}

export function createCloseAccountInstruction(
  account: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  multiSigners: PublicKey[] = [],
  programId: PublicKey = TOKEN_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    { pubkey: account, isSigner: false, isWritable: true },
    { pubkey: destination, isSigner: false, isWritable: true },
    { pubkey: authority, isSigner: multiSigners.length === 0, isWritable: false },
    ...multiSigners.map((s) => ({ pubkey: s, isSigner: true, isWritable: false })),
  ];

  return new TransactionInstruction({
    programId,
    keys,
    data: Buffer.from([SplTokenInstruction.CloseAccount]),
  });
}

export interface DecodedSplTokenAccountState {
  mint: PublicKey;
  owner: PublicKey;
  amount: bigint;
  /** 0 = Uninitialized, 1 = Initialized, 2 = Frozen */
  state: number;
}

/**
 * Decodes full 165-byte SPL Token Account state (mint, owner, u64 amount, account state).
 */
export function decodeSplTokenAccountState(
  raw: string | Buffer | Uint8Array
): DecodedSplTokenAccountState | null {
  const buf = typeof raw === 'string' ? Buffer.from(raw, 'base64') : Buffer.from(raw);
  if (buf.length < ACCOUNT_SIZE) return null;
  return {
    mint: new PublicKey(buf.subarray(0, 32)),
    owner: new PublicKey(buf.subarray(32, 64)),
    amount: buf.readBigUInt64LE(64),
    state: buf.readUInt8(108),
  };
}

/**
 * Decodes raw 165-byte SPL Token Account data returned by Solana RPC / simulateTransaction.
 */
export function decodeSplTokenAccountAmount(base64Data: string): bigint | null {
  const buf = Buffer.from(base64Data, 'base64');
  if (buf.length < 72) return null;
  // SPL Token Account layout: [0..32] mint, [32..64] owner, [64..72] u64 LE amount
  return buf.readBigUInt64LE(64);
}

/**
 * Decodes raw 355-byte SPL Multisig Account data returned by Solana RPC / simulateTransaction.
 */
export function decodeSplMultisigHeader(base64Data: string): {
  m: number;
  n: number;
  isInitialized: boolean;
} | null {
  const buf = Buffer.from(base64Data, 'base64');
  if (buf.length < 3) return null;
  return {
    m: buf.readUInt8(0),
    n: buf.readUInt8(1),
    isInitialized: buf.readUInt8(2) === 1,
  };
}
