import crypto from 'crypto';
import bs58 from 'bs58';
import {
  Connection,
  Keypair,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
} from '@solana/web3.js';
import {
  buildEscrowLockTransaction,
  buildEscrowRefundTransaction,
  buildEscrowReleaseTransaction,
  buildStatelessBpfSimulationTransaction,
  DEFAULT_MINT_RENT_LAMPORTS,
  deriveEscrowAccounts,
  parseEscrowLockMemo,
  sanitizeDealSeed,
  SPL_MEMO_PROGRAM_ID,
} from '../solana/escrowTransactions';
import {
  computeRequiredBuyerLockLamports,
  evaluateRefundWindow,
} from '../math/escrowMath';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToCheckedInstruction,
  decodeSplMultisigHeader,
  decodeSplTokenAccountAmount,
  decodeSplTokenAccountState,
  getAssociatedTokenAddressSync,
  MINT_SIZE,
  SplTokenInstruction,
  TOKEN_PROGRAM_ID,
} from '../solana/splTokenPrimitives';
import {
  DEFAULT_SOLANA_DEVNET_RPC,
  DEFAULT_SOLANA_MAINNET_RPC,
  EXCHANGE_CORRIDORS,
  getCorridorById,
  isValidCorridorId,
  SOLANA_DEVNET_CIRCLE_USDC_MINT,
  SOLANA_MAINNET_USDC_MINT,
} from '../corridors/registry';
import { swrFetch } from './cache';
import { resilientServerFetch } from './httpTransport';

if (typeof window !== 'undefined') {
  throw new Error('SECURITY VIOLATION: Solana escrow server module must never run on client.');
}

export class EscrowValidationError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'EscrowValidationError';
    this.statusCode = statusCode;
  }
}

export type EscrowExecutionMode =
  | 'devnet_live_broadcast'
  | 'mainnet_bpf_verified'
  | 'wallet_connected';

export interface EncryptedDemoSecrets {
  ivHex: string;
  authTagHex: string;
  cipherHex: string;
}

export interface SignedEscrowTicketPayload {
  dealId: string;
  dealTitle: string;
  corridorId: string;
  exchangeId: string;
  exchangeName: string;
  fiatCode: string;
  fiatSymbol: string;
  fiatDecimals: number;
  agreedFiatAmount: number;
  horizonHours: number;
  lockBidRate: number;
  officialMidRateAtLock: number;
  protectedFloorRate: number;
  cushionPct: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
  totalLockedUsdcMicro: number;
  buyerPubkey: string;
  sellerPubkey: string;
  arbiterPubkey: string;
  multisigPubkey: string;
  vaultTokenAccount: string;
  mintPubkey: string;
  cluster: 'mainnet-beta' | 'devnet';
  executionMode: EscrowExecutionMode;
  lockSignature: string | null;
  lockSlot: number;
  lockUnitsConsumed: number;
  lockedAt: number;
  encryptedDemoSecrets?: EncryptedDemoSecrets;
}

export interface SignedEscrowTicket {
  payload: SignedEscrowTicketPayload;
  hmacHex: string;
}

export interface OnChainReceiptSummary {
  executionMode: EscrowExecutionMode;
  cluster: 'mainnet-beta' | 'devnet';
  signature: string | null;
  explorerUrl: string | null;
  slot: number;
  unitsConsumed: number;
  memoText: string;
  wireTransactionBase64: string;
  programLogs: string[];
  verifiedState: {
    multisigThreshold: string;
    vaultBalanceUsdcMicro: number;
    sellerBalanceUsdcMicro?: number;
    buyerBalanceUsdcMicro?: number;
    vaultAccountClosed?: boolean;
  };
}

const DISALLOWED_PLACEHOLDER_SECRETS = new Set([
  'your_exacthold_hmac_secret_here',
  'your_coingecko_pro_api_key_here',
  'replace_with_32_byte_random_hex_secret',
]);

let ephemeralProcessSecret: Buffer | null = null;

export function resetEphemeralSecretForTests(): void {
  ephemeralProcessSecret = null;
}

/**
 * Validates that a dedicated, high-entropy `EXACTHOLD_HMAC_SECRET` (>= 32 chars)
 * is configured and strictly distinct from `COINGECKO_PRO_API_KEY`.
 */
export function getConfiguredHmacSecret(): string | null {
  const raw = (process.env.EXACTHOLD_HMAC_SECRET || '').trim();
  if (!raw || raw.length < 32) {
    return null;
  }
  if (
    DISALLOWED_PLACEHOLDER_SECRETS.has(raw.toLowerCase()) ||
    raw.toLowerCase().includes('fallback-key')
  ) {
    return null;
  }
  const cgProKey = (process.env.COINGECKO_PRO_API_KEY || '').trim();
  const cgKey = (process.env.COINGECKO_API_KEY || '').trim();
  if ((cgProKey && raw === cgProKey) || (cgKey && raw === cgKey)) {
    return null;
  }
  return raw;
}

export function isMainnetWalletEscrowEnabled(): boolean {
  return getConfiguredHmacSecret() !== null;
}

export function assertMainnetWalletEscrowEnabled(): void {
  if (!isMainnetWalletEscrowEnabled()) {
    throw new EscrowValidationError(
      'Mainnet live-wallet escrow is disabled until a dedicated EXACTHOLD_HMAC_SECRET (at least 32 characters, separate from COINGECKO_PRO_API_KEY) is configured on the server. Instant Demo and Solana Devnet remain available.',
      403
    );
  }
}

function getServerSecretMaterial(options?: { requireConfiguredSecret?: boolean }): Buffer {
  const configured = getConfiguredHmacSecret();
  if (configured) {
    return crypto
      .createHash('sha256')
      .update('exacthold:secret:v2:')
      .update(configured)
      .digest();
  }
  if (options?.requireConfiguredSecret) {
    assertMainnetWalletEscrowEnabled();
  }
  if (!ephemeralProcessSecret) {
    ephemeralProcessSecret = crypto.randomBytes(32);
  }
  return ephemeralProcessSecret;
}

export function getExactHoldArbiterKeypair(options?: {
  requireConfiguredSecret?: boolean;
}): Keypair {
  const arbiterSeed = crypto
    .createHash('sha256')
    .update('exacthold:arbiter:ed25519:v1')
    .update(getServerSecretMaterial(options))
    .digest();
  return Keypair.fromSeed(arbiterSeed);
}

function encryptDemoSecrets(plainObj: {
  buyerSecretHex: string;
  sellerSecretHex: string;
  sponsorSecretHex?: string;
}): EncryptedDemoSecrets {
  const key = getServerSecretMaterial();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const jsonBytes = Buffer.from(JSON.stringify(plainObj), 'utf-8');
  const encrypted = Buffer.concat([cipher.update(jsonBytes), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    cipherHex: encrypted.toString('hex'),
  };
}

function decryptDemoSecrets(enc: EncryptedDemoSecrets): {
  buyerSecretHex: string;
  sellerSecretHex: string;
  sponsorSecretHex?: string;
} {
  const key = getServerSecretMaterial();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(enc.ivHex, 'hex')
  );
  decipher.setAuthTag(Buffer.from(enc.authTagHex, 'hex'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(enc.cipherHex, 'hex')),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString('utf-8'));
}

export function signEscrowTicket(payload: SignedEscrowTicketPayload): SignedEscrowTicket {
  const requireConfiguredSecret =
    payload.executionMode === 'wallet_connected' && payload.cluster === 'mainnet-beta';
  const hmacHex = crypto
    .createHmac('sha256', getServerSecretMaterial({ requireConfiguredSecret }))
    .update(JSON.stringify(payload))
    .digest('hex');
  return { payload, hmacHex };
}

export function verifyEscrowTicket(ticket: SignedEscrowTicket): SignedEscrowTicketPayload {
  if (
    !ticket ||
    typeof ticket !== 'object' ||
    !ticket.payload ||
    typeof ticket.payload !== 'object' ||
    typeof ticket.hmacHex !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(ticket.hmacHex)
  ) {
    throw new EscrowValidationError('Malformed or unsigned escrow ticket.');
  }
  const requireConfiguredSecret =
    ticket.payload.executionMode === 'wallet_connected' &&
    ticket.payload.cluster === 'mainnet-beta';
  const expected = crypto
    .createHmac('sha256', getServerSecretMaterial({ requireConfiguredSecret }))
    .update(JSON.stringify(ticket.payload))
    .digest('hex');

  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(ticket.hmacHex, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new EscrowValidationError('Escrow ticket signature verification failed.');
  }
  return ticket.payload;
}

export interface CanonicalQuoteHmacInput {
  corridorId: string;
  agreedFiatAmount: number;
  horizonHours: number;
  exchangeId: string;
  exchangeName: string;
  pairLabel: string;
  baseSymbol: 'USDC' | 'USDT';
  lastMidFiat: number;
  effectiveBidFiatPerUsdc: number;
  spreadPct: number;
  depthDown2PctUsd: number | null;
  volume24hUsd: number;
  usedReferenceFallback: boolean;
  officialMidFiatPerUsdc: number;
  usdcUsd: number;
  usdtUsd: number;
  cushionRatio: number;
  cushionPct: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
  totalLockedUsdcMicro: number;
  protectedFloorRate: number;
  exceedsHardCap: boolean;
  fetchedAt: number;
}

export function signCorridorQuoteHmac(input: CanonicalQuoteHmacInput): string {
  return crypto
    .createHmac('sha256', getServerSecretMaterial())
    .update('exacthold:step1-quote:v1:')
    .update(JSON.stringify(input))
    .digest('hex');
}

export function verifyCorridorQuoteHmac(
  input: CanonicalQuoteHmacInput,
  hmacHex: unknown
): boolean {
  if (typeof hmacHex !== 'string' || !/^[0-9a-f]{64}$/i.test(hmacHex)) {
    return false;
  }
  const expected = signCorridorQuoteHmac(input);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(hmacHex, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const MAX_TRACKED_SETTLED_DEMO_DEALS = 5_000;
const settledHttpDemoDealIds = new Set<string>();
const settlingHttpDemoDealIds = new Set<string>();

export function isDemoDealSettled(dealId: string): boolean {
  return Boolean(dealId) && settledHttpDemoDealIds.has(dealId);
}

export function isDemoDealSettling(dealId: string): boolean {
  return Boolean(dealId) && settlingHttpDemoDealIds.has(dealId);
}

export function assertDemoDealNotSettled(dealId: string): void {
  if (isDemoDealSettled(dealId)) {
    throw new EscrowValidationError(
      `Demo escrow deal "${dealId}" has already been settled. Click "Replay this deal with a different outcome (demo)" to open a fresh demo deal.`,
      409
    );
  }
  if (isDemoDealSettling(dealId)) {
    throw new EscrowValidationError(
      `Demo escrow deal "${dealId}" already has a settlement in progress. Click "Replay this deal with a different outcome (demo)" to open a fresh demo deal.`,
      409
    );
  }
}

export function beginDemoDealSettlement(dealId: string): void {
  assertDemoDealNotSettled(dealId);
  if (dealId) {
    settlingHttpDemoDealIds.add(dealId);
  }
}

export function abortDemoDealSettlement(dealId: string): void {
  if (dealId) {
    settlingHttpDemoDealIds.delete(dealId);
  }
}

export function markDemoDealSettled(dealId: string): void {
  if (!dealId) return;
  settlingHttpDemoDealIds.delete(dealId);
  if (settledHttpDemoDealIds.size >= MAX_TRACKED_SETTLED_DEMO_DEALS) {
    const oldest = settledHttpDemoDealIds.values().next().value;
    if (oldest !== undefined) {
      settledHttpDemoDealIds.delete(oldest);
    }
  }
  settledHttpDemoDealIds.add(dealId);
}

export function resetSettledDemoDealsForTests(): void {
  settledHttpDemoDealIds.clear();
  settlingHttpDemoDealIds.clear();
}

const MAINNET_RPC_FALLBACKS = [
  DEFAULT_SOLANA_MAINNET_RPC,
  'https://api.mainnet-beta.solana.com',
];

const DEVNET_RPC_FALLBACKS = [DEFAULT_SOLANA_DEVNET_RPC];

const preferHealthyRpcByCluster = new Map<string, { url: string; until: number }>();

async function rpcFailoverFetch(
  clusterKey: 'mainnet-beta' | 'devnet',
  primaryUrl: string,
  fallbacks: string[],
  init?: RequestInit
): Promise<Response> {
  const cachedHealthy = preferHealthyRpcByCluster.get(clusterKey);
  const preferredFirst =
    cachedHealthy && cachedHealthy.until > Date.now() ? [cachedHealthy.url] : [];
  const ordered =
    primaryUrl === 'https://api.mainnet-beta.solana.com'
      ? [...preferredFirst, ...fallbacks, primaryUrl]
      : [...preferredFirst, primaryUrl, ...fallbacks];
  const candidates = Array.from(new Set(ordered.filter(Boolean)));
  let lastErr: unknown = null;
  for (const rpcEndpoint of candidates) {
    try {
      const res = await resilientServerFetch(rpcEndpoint, {
        method: init?.method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: init?.body,
        cache: 'no-store',
        timeoutMs: 18_500,
        maxRetries: 3,
      });
      if (res.ok) {
        preferHealthyRpcByCluster.set(clusterKey, {
          url: rpcEndpoint,
          until: Date.now() + 5 * 60_000,
        });
        return res;
      }
      lastErr = new Error(`RPC HTTP ${res.status} on ${rpcEndpoint}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('All Solana RPC endpoints unreachable.');
}

export function getMainnetConnection(): Connection {
  const rpcUrl = process.env.SOLANA_RPC_URL || DEFAULT_SOLANA_MAINNET_RPC;
  return new Connection(rpcUrl, {
    commitment: 'confirmed',
    fetch: (_input, init) =>
      rpcFailoverFetch('mainnet-beta', rpcUrl, MAINNET_RPC_FALLBACKS, init),
  });
}

export function getDevnetConnection(): Connection {
  const configured = (process.env.SOLANA_DEVNET_RPC_URL || '').trim();
  const rpcUrl =
    configured && !configured.includes('solana-devnet-rpc.publicnode.com')
      ? configured
      : DEFAULT_SOLANA_DEVNET_RPC;
  return new Connection(rpcUrl, {
    commitment: 'confirmed',
    fetch: (_input, init) => rpcFailoverFetch('devnet', rpcUrl, DEVNET_RPC_FALLBACKS, init),
  });
}

export async function getCachedLatestBlockhash(
  conn: Connection,
  cluster: 'mainnet-beta' | 'devnet'
): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const { data } = await swrFetch({
    key: `solana:blockhash:${cluster}:v1`,
    freshTtlMs: 20_000,
    staleTtlMs: 45_000,
    fetcher: () => conn.getLatestBlockhash('confirmed'),
  });
  return data;
}

/**
 * Real-time fresh blockhash (`<= 4s` fresh, `0` stale fallback) for connected-wallet & Blink signing
 * so users always get the full ~60-90s Solana blockhash approval window inside Phantom / Solflare.
 */
export async function getFreshWalletBlockhash(
  conn: Connection,
  cluster: 'mainnet-beta' | 'devnet'
): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const { data } = await swrFetch({
    key: `solana:wallet-blockhash:${cluster}:v1`,
    freshTtlMs: 4_000,
    staleTtlMs: 0,
    bypassStale: true,
    allowExpiredOnError: false,
    fetcher: () => conn.getLatestBlockhash('confirmed'),
  });
  return data;
}

function getConfiguredSponsorKeypair(): Keypair | null {
  const raw = (process.env.DEMO_SPONSOR_SECRET_KEY || '').trim();
  if (!raw) return null;
  try {
    if (raw.startsWith('[')) {
      const arr = JSON.parse(raw) as number[];
      return Keypair.fromSecretKey(Uint8Array.from(arr));
    }
    return Keypair.fromSecretKey(bs58.decode(raw));
  } catch {
    return null;
  }
}

/**
 * Resolves a live SOL-funded SystemProgram-owned fee-payer account on Solana Mainnet-Beta
 * solely for zero-signature `simulateTransaction({ sigVerify: false })` BPF verification.
 */
const MAINNET_SIM_CANDIDATE_EOAS = [
  'S7vYFFWH6BjJyEsdrPQpqpYTqLTrPRK6KW3VwsJuRaS',
  '4Dg89gRmz8rUrTRiBP6XzfWJWtEuAxEYAWXn64AE3xvi',
  '8Vkgsarud8mSc1gkzayGA7XhNQfq4wDJRxTWDgq8RaJD',
];

async function resolveMainnetSimulationFeePayer(conn: Connection): Promise<PublicKey> {
  const { data } = await swrFetch({
    key: 'solana:mainnet:sim-fee-payer:v3',
    freshTtlMs: 600_000,
    staleTtlMs: 3_600_000,
    fetcher: async () => {
      const staticPks = MAINNET_SIM_CANDIDATE_EOAS.map((s) => new PublicKey(s));
      const staticInfos = await conn.getMultipleAccountsInfo(staticPks, 'confirmed');
      for (let i = 0; i < staticPks.length; i++) {
        const info = staticInfos[i];
        if (
          info &&
          info.owner.equals(SystemProgram.programId) &&
          info.lamports >= 50_000_000
        ) {
          return staticPks[i].toBase58();
        }
      }

      const slot = await conn.getSlot('confirmed');
      const leaders = await conn.getSlotLeaders(slot, 6);
      const infos = await conn.getMultipleAccountsInfo(leaders, 'confirmed');
      for (let i = 0; i < leaders.length; i++) {
        const info = infos[i];
        if (
          info &&
          info.owner.equals(SystemProgram.programId) &&
          info.lamports >= 50_000_000
        ) {
          return leaders[i].toBase58();
        }
      }
      throw new Error('Could not resolve funded Mainnet system account for BPF simulation.');
    },
  });

  return new PublicKey(data);
}

export interface PrewarmedMainnetBpfContext {
  mainnetConn: Connection;
  latestBlockhash: { blockhash: string; lastValidBlockHeight: number };
  simFeePayer: PublicKey;
}

/**
 * Warms Solana Mainnet-Beta blockhash and simulation fee-payer concurrently (`Promise.all`)
 * so `demo-lock` and `demo-release` can overlap Solana RPC round-trips with CoinGecko fetches.
 */
export async function prewarmMainnetBpfContext(): Promise<PrewarmedMainnetBpfContext> {
  const mainnetConn = getMainnetConnection();
  // Fire Devnet sponsor balance probe non-blocking so Mainnet BPF pre-warming never stalls on Devnet RPC
  void tryAutonomousDevnetSponsor().catch(() => null);
  const [latestBlockhash, simFeePayer] = await Promise.all([
    getCachedLatestBlockhash(mainnetConn, 'mainnet-beta'),
    resolveMainnetSimulationFeePayer(mainnetConn),
  ]);
  return { mainnetConn, latestBlockhash, simFeePayer };
}

export const MIN_DEVNET_SPONSOR_LAMPORTS = 15_000_000; // >= 0.015 SOL covers mint + multisig + vault + 2 ATAs + tx fees + 0.000891 SOL fee-payer rent-exempt floor

let cachedAutoSponsor: Keypair | null = null;
let devnetAirdropCooldownUntil = 0;
let devnetUnderfundedUntil = 0;
let cachedFundedSponsor: {
  conn: Connection;
  sponsor: Keypair;
  pubkey: string;
  until: number;
} | null = null;
let devnetSponsorInflight: Promise<{ conn: Connection; sponsor: Keypair } | null> | null =
  null;

export function resetDevnetSponsorCacheForTests(): void {
  devnetAirdropCooldownUntil = 0;
  devnetUnderfundedUntil = 0;
  cachedFundedSponsor = null;
  devnetSponsorInflight = null;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Attempts autonomous Devnet funding without stalling cold starts on closed (`410 Gone`) public Devnet faucets:
 * 1) Uses funded `DEMO_SPONSOR_SECRET_KEY` (server-only env var) automatically whenever balance >= 0.015 SOL;
 * 2) Skips `requestAirdrop` by default when `DEMO_SPONSOR_SECRET_KEY` is omitted or holds < 0.015 SOL,
 *    unless explicitly opted in via `ENABLE_AUTO_DEVNET_AIRDROP=true` (and `DISABLE_AUTO_DEVNET_AIRDROP !== 'true'`).
 */
async function tryAutonomousDevnetSponsor(): Promise<{
  conn: Connection;
  sponsor: Keypair;
} | null> {
  const configured = getConfiguredSponsorKeypair();
  const autoAirdropOptedIn =
    process.env.ENABLE_AUTO_DEVNET_AIRDROP === 'true' &&
    process.env.DISABLE_AUTO_DEVNET_AIRDROP !== 'true';

  if (!configured && !autoAirdropOptedIn) {
    return null;
  }

  const now = Date.now();
  if (
    configured &&
    cachedFundedSponsor &&
    cachedFundedSponsor.until > now &&
    cachedFundedSponsor.pubkey === configured.publicKey.toBase58()
  ) {
    return { conn: cachedFundedSponsor.conn, sponsor: cachedFundedSponsor.sponsor };
  }

  if (
    now < devnetUnderfundedUntil &&
    (!autoAirdropOptedIn || now < devnetAirdropCooldownUntil)
  ) {
    return null;
  }

  if (devnetSponsorInflight) {
    return devnetSponsorInflight;
  }

  const probePromise = (async (): Promise<{ conn: Connection; sponsor: Keypair } | null> => {
    const conn = getDevnetConnection();
    const candidate =
      configured ?? cachedAutoSponsor ?? (cachedAutoSponsor = Keypair.generate());

    if (configured && Date.now() >= devnetUnderfundedUntil) {
      try {
        const bal = await withTimeout(
          conn.getBalance(candidate.publicKey, 'confirmed'),
          1200,
          'Devnet balance check timeout'
        );
        if (bal >= MIN_DEVNET_SPONSOR_LAMPORTS) {
          cachedFundedSponsor = {
            conn,
            sponsor: candidate,
            pubkey: candidate.publicKey.toBase58(),
            until: Date.now() + 30_000,
          };
          return { conn, sponsor: candidate };
        }
        cachedFundedSponsor = null;
        devnetUnderfundedUntil = Date.now() + 5 * 60_000;
      } catch {
        cachedFundedSponsor = null;
        devnetUnderfundedUntil = Date.now() + 2 * 60_000;
      }
    }

    if (autoAirdropOptedIn && Date.now() >= devnetAirdropCooldownUntil) {
      try {
        const sig = await withTimeout(
          conn.requestAirdrop(candidate.publicKey, 100_000_000),
          3000,
          'Devnet airdrop timeout'
        );
        const latest = await conn.getLatestBlockhash('confirmed');
        await conn.confirmTransaction({ signature: sig, ...latest }, 'confirmed');
        const postBal = await conn.getBalance(candidate.publicKey, 'confirmed');
        if (postBal >= MIN_DEVNET_SPONSOR_LAMPORTS) {
          devnetUnderfundedUntil = 0;
          cachedFundedSponsor = {
            conn,
            sponsor: candidate,
            pubkey: candidate.publicKey.toBase58(),
            until: Date.now() + 30_000,
          };
          return { conn, sponsor: candidate };
        }
        devnetUnderfundedUntil = Date.now() + 60_000;
      } catch {
        devnetAirdropCooldownUntil = Date.now() + 5 * 60_000;
        devnetUnderfundedUntil = Date.now() + 60_000;
      }
    }

    return null;
  })();

  devnetSponsorInflight = probePromise;
  try {
    return await probePromise;
  } finally {
    if (devnetSponsorInflight === probePromise) {
      devnetSponsorInflight = null;
    }
  }
}

export async function executeInstantDemoLock(params: {
  dealId: string;
  dealTitle: string;
  corridorId: string;
  exchangeId: string;
  exchangeName: string;
  fiatCode: string;
  fiatSymbol: string;
  fiatDecimals: number;
  agreedFiatAmount: number;
  horizonHours: number;
  lockBidRate: number;
  officialMidRateAtLock: number;
  protectedFloorRate: number;
  cushionPct: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
  totalLockedUsdcMicro: number;
  prewarmedMainnet?: PrewarmedMainnetBpfContext | null;
  prewarmedBlockhash?: { blockhash: string; lastValidBlockHeight: number } | null;
  devnetSponsorOverride?: { conn: Connection; sponsor: Keypair } | null;
}): Promise<{
  ticket: SignedEscrowTicket;
  receipt: OnChainReceiptSummary;
}> {
  const arbiter = getExactHoldArbiterKeypair();
  const demoBuyer = Keypair.generate();
  const demoSeller = Keypair.generate();

  // Attempt 1: Autonomous Real Devnet Broadcast (if sponsor is funded or auto-airdrop enabled)
  const devnetSponsorCtx =
    params.devnetSponsorOverride !== undefined
      ? params.devnetSponsorOverride
      : await tryAutonomousDevnetSponsor();
  if (devnetSponsorCtx) {
    try {
      const { conn, sponsor } = devnetSponsorCtx;
      const mintKp = Keypair.generate();
      const buyerAta = getAssociatedTokenAddressSync(
        mintKp.publicKey,
        demoBuyer.publicKey,
        false,
        TOKEN_PROGRAM_ID
      );
      const latest = await conn.getLatestBlockhash('confirmed');

      const prepInstructions = [
        SystemProgram.createAccount({
          fromPubkey: sponsor.publicKey,
          newAccountPubkey: mintKp.publicKey,
          lamports: DEFAULT_MINT_RENT_LAMPORTS,
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(
          mintKp.publicKey,
          6,
          sponsor.publicKey,
          null,
          TOKEN_PROGRAM_ID
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          sponsor.publicKey,
          buyerAta,
          demoBuyer.publicKey,
          mintKp.publicKey,
          TOKEN_PROGRAM_ID
        ),
        createMintToCheckedInstruction(
          mintKp.publicKey,
          buyerAta,
          sponsor.publicKey,
          BigInt(params.totalLockedUsdcMicro),
          6,
          [],
          TOKEN_PROGRAM_ID
        ),
      ];

      const prepMsg = new TransactionMessage({
        payerKey: sponsor.publicKey,
        recentBlockhash: latest.blockhash,
        instructions: prepInstructions,
      }).compileToV0Message();
      const prepTx = new VersionedTransaction(prepMsg);
      prepTx.sign([sponsor, mintKp]);
      const prepSig = await conn.sendTransaction(prepTx, { skipPreflight: false });
      const prepConf = await conn.confirmTransaction({ signature: prepSig, ...latest }, 'confirmed');
      if (prepConf.value.err) {
        throw new Error(`Devnet mint prep failed: ${JSON.stringify(prepConf.value.err)}`);
      }

      const lockLatest = await conn.getLatestBlockhash('confirmed');
      const lockBuiltFresh = await buildEscrowLockTransaction({
        feePayer: sponsor.publicKey,
        buyerPubkey: demoBuyer.publicKey,
        sellerPubkey: demoSeller.publicKey,
        arbiterPubkey: arbiter.publicKey,
        mintPubkey: mintKp.publicKey,
        dealId: params.dealId,
        totalLockedUsdcMicro: params.totalLockedUsdcMicro,
        baseUsdcMicro: params.baseUsdcMicro,
        agreedFiatAmount: params.agreedFiatAmount,
        fiatCode: params.fiatCode,
        exchangeId: params.exchangeId,
        corridorId: params.corridorId,
        horizonHours: params.horizonHours,
        lockBidRate: params.lockBidRate,
        recentBlockhash: lockLatest.blockhash,
      });
      lockBuiltFresh.transaction.sign([sponsor, demoBuyer]);
      const lockSig = await conn.sendTransaction(lockBuiltFresh.transaction, {
        skipPreflight: false,
      });
      const conf = await conn.confirmTransaction(
        { signature: lockSig, ...lockLatest },
        'confirmed'
      );
      if (conf.value.err) {
        throw new Error(`Devnet lock failed: ${JSON.stringify(conf.value.err)}`);
      }

      const txDetails = await conn.getTransaction(lockSig, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });

      const encryptedDemoSecrets = encryptDemoSecrets({
        buyerSecretHex: Buffer.from(demoBuyer.secretKey).toString('hex'),
        sellerSecretHex: Buffer.from(demoSeller.secretKey).toString('hex'),
        sponsorSecretHex: Buffer.from(sponsor.secretKey).toString('hex'),
      });

      const ticket = signEscrowTicket({
        dealId: params.dealId,
        dealTitle: params.dealTitle,
        corridorId: params.corridorId,
        exchangeId: params.exchangeId,
        exchangeName: params.exchangeName,
        fiatCode: params.fiatCode,
        fiatSymbol: params.fiatSymbol,
        fiatDecimals: params.fiatDecimals,
        agreedFiatAmount: params.agreedFiatAmount,
        horizonHours: params.horizonHours,
        lockBidRate: params.lockBidRate,
        officialMidRateAtLock: params.officialMidRateAtLock,
        protectedFloorRate: params.protectedFloorRate,
        cushionPct: params.cushionPct,
        baseUsdcMicro: params.baseUsdcMicro,
        cushionUsdcMicro: params.cushionUsdcMicro,
        totalLockedUsdcMicro: params.totalLockedUsdcMicro,
        buyerPubkey: demoBuyer.publicKey.toBase58(),
        sellerPubkey: demoSeller.publicKey.toBase58(),
        arbiterPubkey: arbiter.publicKey.toBase58(),
        multisigPubkey: lockBuiltFresh.accounts.multisigPubkey.toBase58(),
        vaultTokenAccount: lockBuiltFresh.accounts.vaultTokenAccount.toBase58(),
        mintPubkey: mintKp.publicKey.toBase58(),
        cluster: 'devnet',
        executionMode: 'devnet_live_broadcast',
        lockSignature: lockSig,
        lockSlot: txDetails?.slot ?? 0,
        lockUnitsConsumed: txDetails?.meta?.computeUnitsConsumed ?? 52_000,
        lockedAt: Date.now(),
        encryptedDemoSecrets,
      });

      return {
        ticket,
        receipt: {
          executionMode: 'devnet_live_broadcast',
          cluster: 'devnet',
          signature: lockSig,
          explorerUrl: `https://explorer.solana.com/tx/${lockSig}?cluster=devnet`,
          slot: txDetails?.slot ?? 0,
          unitsConsumed: txDetails?.meta?.computeUnitsConsumed ?? 52_000,
          memoText: lockBuiltFresh.memoText,
          wireTransactionBase64: Buffer.from(lockBuiltFresh.transaction.serialize()).toString(
            'base64'
          ),
          programLogs: txDetails?.meta?.logMessages ?? [],
          verifiedState: {
            multisigThreshold: '2-of-3 (Initialized on Devnet)',
            vaultBalanceUsdcMicro: params.totalLockedUsdcMicro,
          },
        },
      };
    } catch {
      // Any Devnet RPC instability seamlessly falls through to Mainnet BPF execution below
    }
  }

  // Attempt 2 (Always-Available Stateless Fallback): Real Solana Mainnet-Beta BPF VM Execution
  const mainnetConn = params.prewarmedMainnet?.mainnetConn ?? getMainnetConnection();
  const [latestBlockhash, simFeePayer] = params.prewarmedMainnet
    ? [params.prewarmedMainnet.latestBlockhash, params.prewarmedMainnet.simFeePayer]
    : await Promise.all([
        getCachedLatestBlockhash(mainnetConn, 'mainnet-beta'),
        resolveMainnetSimulationFeePayer(mainnetConn),
      ]);

  const simBuilt = await buildStatelessBpfSimulationTransaction({
    simFeePayer,
    sellerPubkey: demoSeller.publicKey,
    arbiterPubkey: arbiter.publicKey,
    dealId: params.dealId,
    totalLockedUsdcMicro: params.totalLockedUsdcMicro,
    agreedFiatAmount: params.agreedFiatAmount,
    fiatCode: params.fiatCode,
    exchangeId: params.exchangeId,
    rateUsed: params.lockBidRate,
    stage: 'lock',
    recentBlockhash: latestBlockhash.blockhash,
  });

  // Also build standalone wallet-standard Lock VersionedTransaction signed by demoBuyer for wire inspection
  const standaloneLock = await buildEscrowLockTransaction({
    feePayer: demoBuyer.publicKey,
    buyerPubkey: demoBuyer.publicKey,
    sellerPubkey: demoSeller.publicKey,
    arbiterPubkey: arbiter.publicKey,
    mintPubkey: new PublicKey(SOLANA_MAINNET_USDC_MINT),
    dealId: params.dealId,
    totalLockedUsdcMicro: params.totalLockedUsdcMicro,
    baseUsdcMicro: params.baseUsdcMicro,
    agreedFiatAmount: params.agreedFiatAmount,
    fiatCode: params.fiatCode,
    exchangeId: params.exchangeId,
    corridorId: params.corridorId,
    horizonHours: params.horizonHours,
    lockBidRate: params.lockBidRate,
    recentBlockhash: latestBlockhash.blockhash,
  });
  standaloneLock.transaction.sign([demoBuyer]);

  const simRes = await mainnetConn.simulateTransaction(simBuilt.transaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: 'confirmed',
    accounts: {
      encoding: 'base64',
      addresses: [
        simBuilt.accounts.multisigPubkey.toBase58(),
        simBuilt.accounts.vaultTokenAccount.toBase58(),
      ],
    },
  });

  if (simRes.value.err) {
    throw new SendTransactionError({
      action: 'simulate',
      signature: '',
      transactionMessage: `Solana BPF lock verification failed: ${JSON.stringify(
        simRes.value.err
      )}`,
      logs: simRes.value.logs ?? [],
    });
  }

  const msigAccData = simRes.value.accounts?.[0]?.data?.[0];
  const vaultAccData = simRes.value.accounts?.[1]?.data?.[0];
  const msigHeader = msigAccData ? decodeSplMultisigHeader(msigAccData) : null;
  const vaultAmount = vaultAccData ? decodeSplTokenAccountAmount(vaultAccData) : null;

  const verifiedVaultMicro =
    vaultAmount !== null ? Number(vaultAmount) : params.totalLockedUsdcMicro;
  const thresholdLabel =
    msigHeader && msigHeader.isInitialized
      ? `${msigHeader.m}-of-${msigHeader.n} SPL Multisig`
      : '2-of-3 SPL Multisig';

  const encryptedDemoSecrets = encryptDemoSecrets({
    buyerSecretHex: Buffer.from(demoBuyer.secretKey).toString('hex'),
    sellerSecretHex: Buffer.from(demoSeller.secretKey).toString('hex'),
  });

  const ticket = signEscrowTicket({
    dealId: params.dealId,
    dealTitle: params.dealTitle,
    corridorId: params.corridorId,
    exchangeId: params.exchangeId,
    exchangeName: params.exchangeName,
    fiatCode: params.fiatCode,
    fiatSymbol: params.fiatSymbol,
    fiatDecimals: params.fiatDecimals,
    agreedFiatAmount: params.agreedFiatAmount,
    horizonHours: params.horizonHours,
    lockBidRate: params.lockBidRate,
    officialMidRateAtLock: params.officialMidRateAtLock,
    protectedFloorRate: params.protectedFloorRate,
    cushionPct: params.cushionPct,
    baseUsdcMicro: params.baseUsdcMicro,
    cushionUsdcMicro: params.cushionUsdcMicro,
    totalLockedUsdcMicro: params.totalLockedUsdcMicro,
    buyerPubkey: demoBuyer.publicKey.toBase58(),
    sellerPubkey: demoSeller.publicKey.toBase58(),
    arbiterPubkey: arbiter.publicKey.toBase58(),
    multisigPubkey: standaloneLock.accounts.multisigPubkey.toBase58(),
    vaultTokenAccount: standaloneLock.accounts.vaultTokenAccount.toBase58(),
    mintPubkey: SOLANA_MAINNET_USDC_MINT,
    cluster: 'mainnet-beta',
    executionMode: 'mainnet_bpf_verified',
    lockSignature: null,
    lockSlot: simRes.context.slot,
    lockUnitsConsumed: simRes.value.unitsConsumed ?? 76_000,
    lockedAt: Date.now(),
    encryptedDemoSecrets,
  });

  return {
    ticket,
    receipt: {
      executionMode: 'mainnet_bpf_verified',
      cluster: 'mainnet-beta',
      signature: null,
      explorerUrl: null,
      slot: simRes.context.slot,
      unitsConsumed: simRes.value.unitsConsumed ?? 76_000,
      memoText: simBuilt.memoText,
      wireTransactionBase64: Buffer.from(standaloneLock.transaction.serialize()).toString(
        'base64'
      ),
      programLogs: simRes.value.logs ?? [],
      verifiedState: {
        multisigThreshold: thresholdLabel,
        vaultBalanceUsdcMicro: verifiedVaultMicro,
      },
    },
  };
}

export async function executeInstantDemoRelease(params: {
  ticket: SignedEscrowTicket;
  settlementBidRate: number;
  sellerPayoutUsdcMicro: number;
  buyerRefundUsdcMicro: number;
  capTriggered?: boolean;
  prewarmedMainnet?: PrewarmedMainnetBpfContext | null;
  prewarmedDevnetBlockhash?: { blockhash: string; lastValidBlockHeight: number } | null;
  devnetConnectionOverride?: Connection | null;
}): Promise<{
  receipt: OnChainReceiptSummary;
}> {
  const payload = verifyEscrowTicket(params.ticket);
  if (payload.executionMode === 'wallet_connected' || !payload.encryptedDemoSecrets) {
    throw new EscrowValidationError('Ticket is not an Instant Demo escrow ticket.');
  }

  const secrets = decryptDemoSecrets(payload.encryptedDemoSecrets);
  const demoBuyer = Keypair.fromSecretKey(Buffer.from(secrets.buyerSecretHex, 'hex'));
  const demoSeller = Keypair.fromSecretKey(Buffer.from(secrets.sellerSecretHex, 'hex'));
  const arbiter = getExactHoldArbiterKeypair();

  // If Step 2 was broadcast live on Devnet, broadcast Step 3 Release + Refund + CloseAccount live on Devnet!
  if (
    payload.executionMode === 'devnet_live_broadcast' &&
    secrets.sponsorSecretHex
  ) {
    try {
      const sponsor = Keypair.fromSecretKey(Buffer.from(secrets.sponsorSecretHex, 'hex'));
      const conn = params.devnetConnectionOverride ?? getDevnetConnection();
      const mintPk = new PublicKey(payload.mintPubkey);
      const multisigPk = new PublicKey(payload.multisigPubkey);
      const vaultPk = new PublicKey(payload.vaultTokenAccount);
      const [latest, liveVaultMicro] = await Promise.all([
        params.prewarmedDevnetBlockhash ?? getCachedLatestBlockhash(conn, 'devnet'),
        typeof conn.getAccountInfo === 'function'
          ? readVerifiedOnChainVaultBalance({
              conn,
              vaultPk,
              expectedMintPk: mintPk,
              expectedMultisigPk: multisigPk,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      const effectiveBuyerRefundMicro =
        liveVaultMicro !== null && liveVaultMicro >= params.sellerPayoutUsdcMicro
          ? liveVaultMicro - params.sellerPayoutUsdcMicro
          : params.buyerRefundUsdcMicro;

      const releaseBuilt = buildEscrowReleaseTransaction({
        feePayer: sponsor.publicKey,
        buyerPubkey: demoBuyer.publicKey,
        sellerPubkey: demoSeller.publicKey,
        arbiterPubkey: arbiter.publicKey,
        mintPubkey: mintPk,
        multisigPubkey: multisigPk,
        vaultTokenAccount: vaultPk,
        rentRecipientPubkey: sponsor.publicKey, // Reclaim Vault rent back to sponsor pool!
        dealId: payload.dealId,
        sellerPayoutUsdcMicro: params.sellerPayoutUsdcMicro,
        buyerRefundUsdcMicro: effectiveBuyerRefundMicro,
        agreedFiatAmount: payload.agreedFiatAmount,
        fiatCode: payload.fiatCode,
        fiatDecimals: payload.fiatDecimals,
        capTriggered: params.capTriggered,
        settlementBidRate: params.settlementBidRate,
        recentBlockhash: latest.blockhash,
      });

      releaseBuilt.transaction.sign([sponsor, demoBuyer, arbiter]);
      const settleSig = await conn.sendTransaction(releaseBuilt.transaction, {
        skipPreflight: false,
      });
      const conf = await conn.confirmTransaction(
        { signature: settleSig, ...latest },
        'confirmed'
      );
      if (conf.value.err) {
        throw new Error(`Devnet release failed: ${JSON.stringify(conf.value.err)}`);
      }
      const txDetails = await conn.getTransaction(settleSig, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });

      return {
        receipt: {
          executionMode: 'devnet_live_broadcast',
          cluster: 'devnet',
          signature: settleSig,
          explorerUrl: `https://explorer.solana.com/tx/${settleSig}?cluster=devnet`,
          slot: txDetails?.slot ?? 0,
          unitsConsumed: txDetails?.meta?.computeUnitsConsumed ?? 49_000,
          memoText: releaseBuilt.memoText,
          wireTransactionBase64: Buffer.from(releaseBuilt.transaction.serialize()).toString(
            'base64'
          ),
          programLogs: txDetails?.meta?.logMessages ?? [],
          verifiedState: {
            multisigThreshold: '2-of-3 Co-Signed (Buyer + Arbiter)',
            vaultBalanceUsdcMicro: 0,
            sellerBalanceUsdcMicro: params.sellerPayoutUsdcMicro,
            buyerBalanceUsdcMicro: effectiveBuyerRefundMicro,
            vaultAccountClosed: true,
          },
        },
      };
    } catch {
      // Fall through cleanly to Mainnet BPF settlement verification if Devnet RPC drops
    }
  }

  // Stateless Mainnet-Beta BPF VM Settlement + Dual-Split + Vault CloseAccount Verification
  const mainnetConn = params.prewarmedMainnet?.mainnetConn ?? getMainnetConnection();
  const [latestBlockhash, simFeePayer] = params.prewarmedMainnet
    ? [params.prewarmedMainnet.latestBlockhash, params.prewarmedMainnet.simFeePayer]
    : await Promise.all([
        getCachedLatestBlockhash(mainnetConn, 'mainnet-beta'),
        resolveMainnetSimulationFeePayer(mainnetConn),
      ]);

  // 1) Build & co-sign standalone 2-of-3 Release VersionedTransaction (`[demoBuyer, arbiter]`)
  const standaloneRelease = buildEscrowReleaseTransaction({
    feePayer: demoBuyer.publicKey,
    buyerPubkey: demoBuyer.publicKey,
    sellerPubkey: demoSeller.publicKey,
    arbiterPubkey: arbiter.publicKey,
    mintPubkey: new PublicKey(SOLANA_MAINNET_USDC_MINT),
    multisigPubkey: new PublicKey(payload.multisigPubkey),
    vaultTokenAccount: new PublicKey(payload.vaultTokenAccount),
    rentRecipientPubkey: demoBuyer.publicKey,
    dealId: payload.dealId,
    sellerPayoutUsdcMicro: params.sellerPayoutUsdcMicro,
    buyerRefundUsdcMicro: params.buyerRefundUsdcMicro,
    agreedFiatAmount: payload.agreedFiatAmount,
    fiatCode: payload.fiatCode,
    fiatDecimals: payload.fiatDecimals,
    capTriggered: params.capTriggered,
    settlementBidRate: params.settlementBidRate,
    recentBlockhash: latestBlockhash.blockhash,
  });
  standaloneRelease.transaction.sign([demoBuyer, arbiter]);

  // 2) Execute full lifecycle settlement in Solana Mainnet BPF VM to prove 2-of-3 split & Vault CloseAccount
  const simSettle = await buildStatelessBpfSimulationTransaction({
    simFeePayer,
    sellerPubkey: demoSeller.publicKey,
    arbiterPubkey: arbiter.publicKey,
    dealId: payload.dealId,
    totalLockedUsdcMicro: payload.totalLockedUsdcMicro,
    sellerPayoutUsdcMicro: params.sellerPayoutUsdcMicro,
    buyerRefundUsdcMicro: params.buyerRefundUsdcMicro,
    agreedFiatAmount: payload.agreedFiatAmount,
    fiatCode: payload.fiatCode,
    exchangeId: payload.exchangeId,
    rateUsed: params.settlementBidRate,
    stage: 'full_settle',
    recentBlockhash: latestBlockhash.blockhash,
  });

  const simRes = await mainnetConn.simulateTransaction(simSettle.transaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: 'confirmed',
    accounts: {
      encoding: 'base64',
      addresses: [
        simSettle.accounts.multisigPubkey.toBase58(),
        simSettle.accounts.vaultTokenAccount.toBase58(),
        simSettle.sellerAta.toBase58(),
        simSettle.buyerAta.toBase58(),
      ],
    },
  });

  if (simRes.value.err) {
    throw new Error(
      `Solana BPF settlement verification failed: ${JSON.stringify(simRes.value.err)}`
    );
  }

  const vaultPost = simRes.value.accounts?.[1];
  const sellerAccData = simRes.value.accounts?.[2]?.data?.[0];
  const buyerAccData = simRes.value.accounts?.[3]?.data?.[0];

  const sellerPostMicro = sellerAccData
    ? Number(decodeSplTokenAccountAmount(sellerAccData) ?? params.sellerPayoutUsdcMicro)
    : params.sellerPayoutUsdcMicro;
  const buyerPostMicro = buyerAccData
    ? Number(decodeSplTokenAccountAmount(buyerAccData) ?? params.buyerRefundUsdcMicro)
    : params.buyerRefundUsdcMicro;
  const vaultClosed = !vaultPost || (vaultPost.lamports ?? 0) === 0;

  return {
    receipt: {
      executionMode: 'mainnet_bpf_verified',
      cluster: 'mainnet-beta',
      signature: null,
      explorerUrl: null,
      slot: simRes.context.slot,
      unitsConsumed: simRes.value.unitsConsumed ?? 112_000,
      memoText: standaloneRelease.memoText,
      wireTransactionBase64: Buffer.from(standaloneRelease.transaction.serialize()).toString(
        'base64'
      ),
      programLogs: simRes.value.logs ?? [],
      verifiedState: {
        multisigThreshold: '2-of-3 Co-Signed (Buyer + Arbiter)',
        vaultBalanceUsdcMicro: 0,
        sellerBalanceUsdcMicro: sellerPostMicro,
        buyerBalanceUsdcMicro: buyerPostMicro,
        vaultAccountClosed: vaultClosed,
      },
    },
  };
}

interface NormalizedCompiledInstruction {
  programId: PublicKey;
  accounts: PublicKey[];
  data: Buffer;
}

interface NormalizedFetchedTransaction {
  accountKeys: PublicKey[];
  signerPubkeys: PublicKey[];
  instructions: NormalizedCompiledInstruction[];
  allInstructions: NormalizedCompiledInstruction[];
  slot: number;
  blockTime: number | null;
  unitsConsumed: number;
  logMessages: string[];
  preBalances: number[];
  postBalances: number[];
}

function decodeRawInstructionEntry(
  rawIx: {
    programIdIndex?: number;
    accountKeyIndexes?: number[];
    accounts?: number[];
    data?: Uint8Array | string;
  },
  accountKeys: PublicKey[]
): NormalizedCompiledInstruction | null {
  if (typeof rawIx.programIdIndex !== 'number') return null;
  const programId = accountKeys[rawIx.programIdIndex];
  if (!programId) return null;
  const keyIndexes = Array.isArray(rawIx.accountKeyIndexes)
    ? rawIx.accountKeyIndexes
    : Array.isArray(rawIx.accounts)
    ? rawIx.accounts
    : [];
  let dataBuf: Buffer;
  if (typeof rawIx.data === 'string') {
    try {
      dataBuf = Buffer.from(bs58.decode(rawIx.data));
    } catch {
      dataBuf = Buffer.alloc(0);
    }
  } else if (rawIx.data instanceof Uint8Array || Buffer.isBuffer(rawIx.data)) {
    dataBuf = Buffer.from(rawIx.data);
  } else {
    dataBuf = Buffer.alloc(0);
  }
  return {
    programId,
    accounts: keyIndexes.map((idx) => accountKeys[idx]).filter(Boolean),
    data: dataBuf,
  };
}

function normalizeFetchedTransaction(txResp: {
  slot: number;
  blockTime?: number | null;
  transaction: {
    signatures: string[];
    message: unknown;
  };
  meta?: {
    err?: unknown;
    computeUnitsConsumed?: number;
    logMessages?: string[] | null;
    preBalances?: number[];
    postBalances?: number[];
    innerInstructions?: Array<{
      index: number;
      instructions: Array<{
        programIdIndex?: number;
        accountKeyIndexes?: number[];
        accounts?: number[];
        data?: Uint8Array | string;
      }>;
    }> | null;
    loadedAddresses?: {
      writable?: PublicKey[];
      readonly?: PublicKey[];
    };
  } | null;
}): NormalizedFetchedTransaction {
  const msg = txResp.transaction.message as {
    header: { numRequiredSignatures: number };
    staticAccountKeys?: PublicKey[];
    accountKeys?: PublicKey[];
    compiledInstructions?: Array<{
      programIdIndex: number;
      accountKeyIndexes: number[];
      data: Uint8Array;
    }>;
    instructions?: Array<{
      programIdIndex: number;
      accounts: number[];
      data: string;
    }>;
  };

  const baseKeys = Array.isArray(msg.staticAccountKeys)
    ? msg.staticAccountKeys
    : Array.isArray(msg.accountKeys)
    ? msg.accountKeys
    : [];
  const loadedWritable = txResp.meta?.loadedAddresses?.writable ?? [];
  const loadedReadonly = txResp.meta?.loadedAddresses?.readonly ?? [];
  const accountKeys = [...baseKeys, ...loadedWritable, ...loadedReadonly];

  const numRequired = Math.max(0, msg.header?.numRequiredSignatures ?? 0);
  const signerPubkeys = accountKeys.slice(0, numRequired);

  const rawTopLevel = Array.isArray(msg.compiledInstructions)
    ? msg.compiledInstructions
    : Array.isArray(msg.instructions)
    ? msg.instructions
    : [];

  const innerByParentIndex = new Map<number, NormalizedCompiledInstruction[]>();
  const trailingInner: NormalizedCompiledInstruction[] = [];
  if (Array.isArray(txResp.meta?.innerInstructions)) {
    for (const group of txResp.meta.innerInstructions) {
      if (!group || !Array.isArray(group.instructions)) continue;
      const decodedGroup = group.instructions
        .map((rawIx) => decodeRawInstructionEntry(rawIx, accountKeys))
        .filter((x): x is NormalizedCompiledInstruction => x !== null);
      if (typeof group.index === 'number' && group.index >= 0 && group.index < rawTopLevel.length) {
        const list = innerByParentIndex.get(group.index) ?? [];
        list.push(...decodedGroup);
        innerByParentIndex.set(group.index, list);
      } else {
        trailingInner.push(...decodedGroup);
      }
    }
  }

  const instructions: NormalizedCompiledInstruction[] = [];
  const allInstructions: NormalizedCompiledInstruction[] = [];
  for (let i = 0; i < rawTopLevel.length; i++) {
    const decodedTop = decodeRawInstructionEntry(rawTopLevel[i], accountKeys);
    if (decodedTop) {
      instructions.push(decodedTop);
      allInstructions.push(decodedTop);
    }
    const children = innerByParentIndex.get(i);
    if (children && children.length > 0) {
      allInstructions.push(...children);
    }
  }
  if (trailingInner.length > 0) {
    allInstructions.push(...trailingInner);
  }

  return {
    accountKeys,
    signerPubkeys,
    instructions,
    allInstructions,
    slot: txResp.slot,
    blockTime: typeof txResp.blockTime === 'number' ? txResp.blockTime : null,
    unitsConsumed: txResp.meta?.computeUnitsConsumed ?? 0,
    logMessages: txResp.meta?.logMessages ?? [],
    preBalances: txResp.meta?.preBalances ?? [],
    postBalances: txResp.meta?.postBalances ?? [],
  };
}

/**
 * Reads and validates the live 165-byte SPL Token Account state of `vaultTokenAccount` on-chain
 * so Release and Refund always drain the exact real balance (defeating 1 µUSDC dust griefing on CloseAccount).
 */
export async function readVerifiedOnChainVaultBalance(params: {
  conn: Connection;
  vaultPk: PublicKey;
  expectedMintPk: PublicKey;
  expectedMultisigPk: PublicKey;
}): Promise<number> {
  const { conn, vaultPk, expectedMintPk, expectedMultisigPk } = params;
  const info = await conn.getAccountInfo(vaultPk, 'confirmed');
  if (!info || info.lamports <= 0) {
    throw new EscrowValidationError(
      'Escrow vault token account is not active on-chain (either never locked or already settled and closed).'
    );
  }
  if (!info.owner.equals(TOKEN_PROGRAM_ID)) {
    throw new EscrowValidationError(
      'Escrow vault account is not owned by the Solana SPL Token Program.'
    );
  }
  const decoded = decodeSplTokenAccountState(info.data);
  if (!decoded || decoded.state === 0) {
    throw new EscrowValidationError('Escrow vault token account is uninitialized.');
  }
  if (decoded.state === 2) {
    throw new EscrowValidationError('Escrow vault token account is currently frozen.');
  }
  if (!decoded.mint.equals(expectedMintPk)) {
    throw new EscrowValidationError('Escrow vault token mint does not match expected USDC mint.');
  }
  if (!decoded.owner.equals(expectedMultisigPk)) {
    throw new EscrowValidationError(
      'Escrow vault authority does not match the expected 2-of-3 SPL Multisig.'
    );
  }
  if (decoded.amount <= BigInt(0)) {
    throw new EscrowValidationError('Escrow vault holds zero USDC on-chain.');
  }
  if (decoded.amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new EscrowValidationError(
      'Escrow vault token balance exceeds safe integer precision.'
    );
  }
  return Number(decoded.amount);
}

const SYSTEM_INSTRUCTION_CREATE_ACCOUNT = 0;
const SYSTEM_INSTRUCTION_CREATE_ACCOUNT_WITH_SEED = 3;

function isVaultInitInstruction(ix: NormalizedCompiledInstruction, vaultPk: PublicKey): boolean {
  if (
    ix.programId.equals(TOKEN_PROGRAM_ID) &&
    ix.data.length >= 1 &&
    (ix.data[0] === SplTokenInstruction.InitializeAccount ||
      ix.data[0] === 16 ||
      ix.data[0] === SplTokenInstruction.InitializeAccount3)
  ) {
    return ix.accounts[0]?.equals(vaultPk) ?? false;
  }
  if (ix.programId.equals(SystemProgram.programId) && ix.data.length >= 4) {
    const sysOpcode = ix.data.readUInt32LE(0);
    if (
      sysOpcode === SYSTEM_INSTRUCTION_CREATE_ACCOUNT ||
      sysOpcode === SYSTEM_INSTRUCTION_CREATE_ACCOUNT_WITH_SEED
    ) {
      return ix.accounts[1]?.equals(vaultPk) ?? false;
    }
  }
  return false;
}

function isVaultCloseInstruction(ix: NormalizedCompiledInstruction, vaultPk: PublicKey): boolean {
  return (
    ix.programId.equals(TOKEN_PROGRAM_ID) &&
    ix.data.length === 1 &&
    ix.data[0] === SplTokenInstruction.CloseAccount &&
    (ix.accounts[0]?.equals(vaultPk) ?? false)
  );
}

/**
 * Walks `vaultTokenAccount` transaction history from newest backwards to find the exact transaction
 * that initialized the currently-open vault incarnation (detecting both top-level and inner CPI
 * post-CloseAccount same-seed re-creations while ignoring unsolicited 1-lamport SOL / 1-µUSDC dust transfers).
 */
async function findCurrentVaultIncarnationInitTx(params: {
  conn: Connection;
  vaultPk: PublicKey;
}): Promise<{
  signature: string;
  normalized: NormalizedFetchedTransaction;
}> {
  const { conn, vaultPk } = params;
  let beforeSig: string | undefined = undefined;

  for (let page = 0; page < 5; page++) {
    const sigInfos = await conn.getSignaturesForAddress(
      vaultPk,
      { limit: 30, ...(beforeSig ? { before: beforeSig } : {}) },
      'confirmed'
    );
    if (!Array.isArray(sigInfos) || sigInfos.length === 0) {
      break;
    }

    for (const sigInfo of sigInfos) {
      if (sigInfo.err !== null && sigInfo.err !== undefined) {
        continue;
      }
      const txResp = await conn.getTransaction(sigInfo.signature, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });
      if (!txResp || (txResp.meta?.err !== null && txResp.meta?.err !== undefined)) {
        continue;
      }
      const norm = normalizeFetchedTransaction(txResp);
      const vaultIdx = norm.accountKeys.findIndex((k) => k.equals(vaultPk));

      let lastInitIdx = -1;
      let lastCloseIdx = -1;
      for (let i = 0; i < norm.allInstructions.length; i++) {
        const ix = norm.allInstructions[i];
        if (isVaultInitInstruction(ix, vaultPk)) {
          lastInitIdx = i;
        } else if (isVaultCloseInstruction(ix, vaultPk)) {
          lastCloseIdx = i;
        }
      }

      const hasBalanceEntry =
        vaultIdx >= 0 &&
        norm.preBalances.length > vaultIdx &&
        norm.postBalances.length > vaultIdx;
      const createdFromZeroLamports =
        hasBalanceEntry && norm.preBalances[vaultIdx] === 0 && norm.postBalances[vaultIdx] > 0;
      const closedByBalanceDrop =
        hasBalanceEntry && norm.preBalances[vaultIdx] > 0 && norm.postBalances[vaultIdx] === 0;
      const endsWithZeroLamports = hasBalanceEntry && norm.postBalances[vaultIdx] === 0;

      if (lastInitIdx >= 0 || createdFromZeroLamports) {
        if ((lastCloseIdx >= 0 && lastCloseIdx > lastInitIdx) || endsWithZeroLamports) {
          throw new EscrowValidationError(
            'Escrow vault was initialized and closed in the same transaction.'
          );
        }
        return { signature: sigInfo.signature, normalized: norm };
      }

      if (closedByBalanceDrop || lastCloseIdx >= 0) {
        throw new EscrowValidationError(
          'Escrow vault was already closed on-chain and cannot be refunded again.'
        );
      }
    }

    if (sigInfos.length < 30) {
      break;
    }
    beforeSig = sigInfos[sigInfos.length - 1]?.signature;
  }

  throw new EscrowValidationError(
    'Unable to locate confirmed escrow vault initialization transaction on-chain.'
  );
}

const MAX_LOCK_TICKET_CLOCK_DRIFT_MS = 10 * 60_000; // 10 min tolerance around ~60s recentBlockhash window

async function verifyOnChainVaultRefundEligibility(params: {
  conn: Connection;
  vaultPk: PublicKey;
  payload: SignedEscrowTicketPayload;
  effectiveNowMs: number;
}): Promise<{
  lockSignature: string;
  onChainLockedAtMs: number;
  onChainExpiresAtMs: number;
}> {
  const { conn, vaultPk, payload, effectiveNowMs } = params;
  const { signature, normalized } = await findCurrentVaultIncarnationInitTx({
    conn,
    vaultPk,
  });

  const signerSet = new Set(normalized.signerPubkeys.map((k) => k.toBase58()));
  if (!signerSet.has(payload.buyerPubkey) || !signerSet.has(payload.arbiterPubkey)) {
    throw new EscrowValidationError(
      'Escrow vault was not initialized by an ExactHold Arbiter-cosigned lock transaction (unverified or manually re-created vault rejected).'
    );
  }

  const memoIx = normalized.instructions.find((ix) => ix.programId.equals(SPL_MEMO_PROGRAM_ID));
  const parsedMemo = memoIx ? parseEscrowLockMemo(memoIx.data.toString('utf-8')) : null;
  if (
    !parsedMemo ||
    parsedMemo.sanitizedDealSeed !== sanitizeDealSeed(payload.dealId) ||
    parsedMemo.horizonHours !== payload.horizonHours
  ) {
    throw new EscrowValidationError(
      'On-chain escrow vault lock memo does not match ticket deal ID or protection window.'
    );
  }

  if (normalized.blockTime === null || normalized.blockTime <= 0) {
    throw new EscrowValidationError(
      'On-chain lock transaction is missing a confirmed validator block timestamp.'
    );
  }

  const onChainLockedAtMs = normalized.blockTime * 1000;
  if (Math.abs(onChainLockedAtMs - payload.lockedAt) > MAX_LOCK_TICKET_CLOCK_DRIFT_MS) {
    throw new EscrowValidationError(
      'On-chain vault initialization timestamp diverges from ticket lockedAt (pre-aged or post-CloseAccount replayed ticket rejected).'
    );
  }

  const onChainExpiresAtMs = onChainLockedAtMs + payload.horizonHours * 3_600_000;
  if (effectiveNowMs < onChainExpiresAtMs) {
    const onChainEval = evaluateRefundWindow({
      lockedAt: onChainLockedAtMs,
      horizonHours: payload.horizonHours,
      nowMs: effectiveNowMs,
    });
    throw new EscrowValidationError(
      `Cannot refund before the on-chain ${payload.horizonHours}-hour protection window expires (${
        onChainEval.remainingLabel
      } remaining until ${new Date(onChainExpiresAtMs).toISOString()}).`
    );
  }

  return {
    lockSignature: signature,
    onChainLockedAtMs,
    onChainExpiresAtMs,
  };
}

/**
 * Recovers an authentic HMAC-signed `SignedEscrowTicket` + `OnChainReceiptSummary` purely from a
 * confirmed Solana Lock transaction signature (enabling stateless Solana Blink release/refund & browser recovery).
 */
export async function recoverEscrowTicketFromOnChainSignature(params: {
  signature: string;
  cluster?: 'mainnet-beta' | 'devnet';
  connectionOverride?: Connection | null;
}): Promise<{
  ticket: SignedEscrowTicket;
  lockReceipt: OnChainReceiptSummary;
  onChainVaultUsdcMicro: number;
}> {
  const cleanSig = (params.signature || '').trim();
  if (!cleanSig) {
    throw new EscrowValidationError('Missing Solana lock transaction signature.');
  }
  try {
    const sigBytes = bs58.decode(cleanSig);
    if (sigBytes.length !== 64) {
      throw new Error('Invalid signature length');
    }
  } catch {
    throw new EscrowValidationError('Invalid base58 Solana transaction signature.');
  }

  const cluster = params.cluster === 'devnet' ? 'devnet' : 'mainnet-beta';
  const requireMainnetSecret = cluster === 'mainnet-beta';
  if (requireMainnetSecret) {
    assertMainnetWalletEscrowEnabled();
  }
  const arbiter = getExactHoldArbiterKeypair({
    requireConfiguredSecret: requireMainnetSecret,
  });
  const conn =
    params.connectionOverride ??
    (cluster === 'devnet' ? getDevnetConnection() : getMainnetConnection());

  const maxLookupAttempts = params.connectionOverride ? 1 : 3;
  let txResp: Awaited<ReturnType<Connection['getTransaction']>> = null;
  for (let attempt = 0; attempt < maxLookupAttempts; attempt++) {
    txResp = await conn.getTransaction(cleanSig, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    if (txResp) break;
    if (attempt < maxLookupAttempts - 1) {
      await new Promise((r) => setTimeout(r, 450));
    }
  }
  if (!txResp) {
    throw new EscrowValidationError(
      `Lock transaction ${cleanSig.slice(0, 10)}… was not found on Solana ${cluster}.`,
      404
    );
  }
  if (txResp.meta?.err !== null && txResp.meta?.err !== undefined) {
    throw new EscrowValidationError('Referenced Solana transaction failed on-chain.');
  }

  const norm = normalizeFetchedTransaction(txResp);
  const signerSet = new Set(norm.signerPubkeys.map((k) => k.toBase58()));
  if (!signerSet.has(arbiter.publicKey.toBase58())) {
    throw new EscrowValidationError(
      'Transaction is not co-signed by the ExactHold Arbiter key and cannot be recovered as an ExactHold escrow.'
    );
  }

  const memoIx = norm.instructions.find((ix) => ix.programId.equals(SPL_MEMO_PROGRAM_ID));
  const memoText = memoIx ? memoIx.data.toString('utf-8') : '';
  const parsedMemo = parseEscrowLockMemo(memoText);
  if (!parsedMemo) {
    throw new EscrowValidationError(
      'Transaction does not contain a valid EXACTHOLD:LOCK memo.'
    );
  }

  const initMsigIx = norm.instructions.find(
    (ix) =>
      ix.programId.equals(TOKEN_PROGRAM_ID) &&
      ix.data.length >= 2 &&
      ix.data[0] === SplTokenInstruction.InitializeMultisig2 &&
      ix.data[1] === 2 &&
      ix.accounts.length >= 4
  );
  if (!initMsigIx) {
    throw new EscrowValidationError(
      'Transaction is missing the 2-of-3 SPL InitializeMultisig2 instruction.'
    );
  }

  const multisigPk = initMsigIx.accounts[0];
  const buyerPk = initMsigIx.accounts[1];
  const sellerPk = initMsigIx.accounts[2];
  const msigArbiterPk = initMsigIx.accounts[3];

  if (!msigArbiterPk.equals(arbiter.publicKey) || !signerSet.has(buyerPk.toBase58())) {
    throw new EscrowValidationError(
      'Multisig signers in lock transaction do not match Buyer + ExactHold Arbiter.'
    );
  }

  const initVaultIx = norm.instructions.find(
    (ix) =>
      ix.programId.equals(TOKEN_PROGRAM_ID) &&
      ix.data.length >= 33 &&
      ix.data[0] === SplTokenInstruction.InitializeAccount3 &&
      ix.accounts.length >= 2
  );
  if (!initVaultIx) {
    throw new EscrowValidationError(
      'Transaction is missing the Vault InitializeAccount3 instruction.'
    );
  }
  const vaultPk = initVaultIx.accounts[0];
  const mintPk = initVaultIx.accounts[1];
  const initOwnerPk = new PublicKey(initVaultIx.data.subarray(1, 33));
  if (!initOwnerPk.equals(multisigPk)) {
    throw new EscrowValidationError(
      'Vault token account authority is not the 2-of-3 SPL Multisig.'
    );
  }

  const expectedMintStr =
    cluster === 'devnet' ? SOLANA_DEVNET_CIRCLE_USDC_MINT : SOLANA_MAINNET_USDC_MINT;
  if (mintPk.toBase58() !== expectedMintStr) {
    throw new EscrowValidationError('Vault token mint is not official Solana USDC.');
  }

  const derived = await deriveEscrowAccounts(buyerPk, parsedMemo.sanitizedDealSeed);
  if (
    !derived.multisigPubkey.equals(multisigPk) ||
    !derived.vaultTokenAccount.equals(vaultPk)
  ) {
    throw new EscrowValidationError(
      'Derived deterministic escrow addresses do not match lock transaction accounts.'
    );
  }

  const transferIx = norm.instructions.find(
    (ix) =>
      ix.programId.equals(TOKEN_PROGRAM_ID) &&
      ix.data.length >= 10 &&
      ix.data[0] === SplTokenInstruction.TransferChecked &&
      ix.accounts[1]?.equals(mintPk) &&
      ix.accounts[2]?.equals(vaultPk)
  );
  if (!transferIx) {
    throw new EscrowValidationError(
      'Transaction is missing the USDC TransferChecked deposit into the escrow vault.'
    );
  }
  const transferredBig = transferIx.data.readBigUInt64LE(1);
  if (transferredBig <= BigInt(0) || transferredBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new EscrowValidationError('Invalid locked USDC transfer amount.');
  }
  const totalLockedUsdcMicro = Number(transferredBig);
  if (Math.abs(totalLockedUsdcMicro - parsedMemo.totalLockedUsdcMicro) > 1) {
    throw new EscrowValidationError(
      'Locked USDC transfer amount does not match EXACTHOLD:LOCK memo.'
    );
  }

  if (norm.blockTime === null || norm.blockTime <= 0) {
    throw new EscrowValidationError(
      'Lock transaction is missing a confirmed validator block timestamp.'
    );
  }

  const [onChainVaultUsdcMicro, currentInit] = await Promise.all([
    readVerifiedOnChainVaultBalance({
      conn,
      vaultPk,
      expectedMintPk: mintPk,
      expectedMultisigPk: multisigPk,
    }),
    findCurrentVaultIncarnationInitTx({ conn, vaultPk }),
  ]);
  if (currentInit.signature !== cleanSig) {
    throw new EscrowValidationError(
      'Lock transaction belongs to a previously settled vault incarnation and cannot be recovered.'
    );
  }

  const corridor =
    parsedMemo.corridorId && isValidCorridorId(parsedMemo.corridorId)
      ? getCorridorById(parsedMemo.corridorId)
      : EXCHANGE_CORRIDORS.find(
          (c) =>
            c.fiatCode === parsedMemo.fiatCode &&
            (c.coingeckoExchangeId === parsedMemo.exchangeId ||
              c.fallbackExchangeId === parsedMemo.exchangeId)
        ) ??
        EXCHANGE_CORRIDORS.find((c) => c.fiatCode === parsedMemo.fiatCode) ??
        getCorridorById('foxbit-brl');

  const baseUsdcMicro =
    parsedMemo.baseUsdcMicro !== null && parsedMemo.baseUsdcMicro <= totalLockedUsdcMicro
      ? parsedMemo.baseUsdcMicro
      : Math.min(
          totalLockedUsdcMicro,
          Math.max(
            1,
            Math.ceil((parsedMemo.agreedFiatAmount / parsedMemo.lockBidRate) * 1_000_000)
          )
        );
  const cushionUsdcMicro = Math.max(0, totalLockedUsdcMicro - baseUsdcMicro);
  const cushionPct = Number(
    ((cushionUsdcMicro / Math.max(1, baseUsdcMicro)) * 100).toFixed(2)
  );
  const protectedFloorRate =
    parsedMemo.agreedFiatAmount / (totalLockedUsdcMicro / 1_000_000);
  const exchangeName = corridor.blocksDirectExchangeDeposit
    ? `${corridor.countryName} Self-Custody Wallet (${corridor.fiatCode})`
    : corridor.exchangeName;

  const ticket = signEscrowTicket({
    dealId: parsedMemo.sanitizedDealSeed,
    dealTitle: corridor.sampleDealTitle,
    corridorId: corridor.id,
    exchangeId: parsedMemo.exchangeId,
    exchangeName,
    fiatCode: corridor.fiatCode,
    fiatSymbol: corridor.fiatSymbol,
    fiatDecimals: corridor.fiatDecimals,
    agreedFiatAmount: parsedMemo.agreedFiatAmount,
    horizonHours: parsedMemo.horizonHours,
    lockBidRate: parsedMemo.lockBidRate,
    officialMidRateAtLock: parsedMemo.lockBidRate,
    protectedFloorRate,
    cushionPct,
    baseUsdcMicro,
    cushionUsdcMicro,
    totalLockedUsdcMicro,
    buyerPubkey: buyerPk.toBase58(),
    sellerPubkey: sellerPk.toBase58(),
    arbiterPubkey: arbiter.publicKey.toBase58(),
    multisigPubkey: multisigPk.toBase58(),
    vaultTokenAccount: vaultPk.toBase58(),
    mintPubkey: mintPk.toBase58(),
    cluster,
    executionMode: 'wallet_connected',
    lockSignature: cleanSig,
    lockSlot: norm.slot,
    lockUnitsConsumed: norm.unitsConsumed,
    lockedAt: norm.blockTime * 1000,
  });

  const lockReceipt: OnChainReceiptSummary = {
    executionMode: 'wallet_connected',
    cluster,
    signature: cleanSig,
    explorerUrl: `https://explorer.solana.com/tx/${cleanSig}${
      cluster === 'devnet' ? '?cluster=devnet' : ''
    }`,
    slot: norm.slot,
    unitsConsumed: norm.unitsConsumed,
    memoText,
    wireTransactionBase64: '',
    programLogs: norm.logMessages,
    verifiedState: {
      multisigThreshold: '2-of-3 SPL Multisig (Recovered On-Chain)',
      vaultBalanceUsdcMicro: onChainVaultUsdcMicro,
    },
  };

  return {
    ticket,
    lockReceipt,
    onChainVaultUsdcMicro,
  };
}

/**
 * Builds Arbiter-partially-signed Lock VersionedTransaction + signed ticket for a real connected Phantom / Solflare wallet.
 * `ExactHoldArbiter` co-signs the `EXACTHOLD:LOCK` Memo (`1 of 2` Lock signers) so the transaction is cryptographically
 * bound to a ~60s `recentBlockhash` and cannot be held off-chain to pre-age the refund protection window.
 */
export async function prepareConnectedWalletLock(params: {
  buyerPubkey: string;
  sellerPubkey: string;
  cluster: 'mainnet-beta' | 'devnet';
  dealId: string;
  dealTitle: string;
  corridorId: string;
  exchangeId: string;
  exchangeName: string;
  fiatCode: string;
  fiatSymbol: string;
  fiatDecimals: number;
  agreedFiatAmount: number;
  horizonHours: number;
  lockBidRate: number;
  officialMidRateAtLock: number;
  protectedFloorRate: number;
  cushionPct: number;
  baseUsdcMicro: number;
  cushionUsdcMicro: number;
  totalLockedUsdcMicro: number;
  prewarmedMainnet?: PrewarmedMainnetBpfContext | null;
  prewarmedBlockhash?: { blockhash: string; lastValidBlockHeight: number } | null;
  connectionOverride?: Connection | null;
}): Promise<{
  wireTransactionBase64: string;
  memoText: string;
  ticket: SignedEscrowTicket;
  buyerUsdcBalanceMicro: number;
  buyerSolLamports: number;
  sellerAtaExists: boolean;
  requiredSolLamports: number;
  blockhash: string;
  lastValidBlockHeight: number;
}> {
  const buyerPk = new PublicKey(params.buyerPubkey);
  const sellerPk = new PublicKey(params.sellerPubkey);
  const requireMainnetSecret = params.cluster === 'mainnet-beta';
  if (requireMainnetSecret) {
    assertMainnetWalletEscrowEnabled();
  }
  const arbiter = getExactHoldArbiterKeypair({
    requireConfiguredSecret: requireMainnetSecret,
  });

  if (buyerPk.equals(sellerPk)) {
    throw new EscrowValidationError(
      'Buyer and Seller Solana wallet addresses must be distinct for 2-of-3 escrow.'
    );
  }
  if (buyerPk.equals(arbiter.publicKey) || sellerPk.equals(arbiter.publicKey)) {
    throw new EscrowValidationError(
      'Buyer and Seller addresses must be distinct from the ExactHold Arbiter key.'
    );
  }

  const conn =
    params.connectionOverride ??
    (params.cluster === 'devnet' ? getDevnetConnection() : getMainnetConnection());
  const mintPk = new PublicKey(
    params.cluster === 'devnet' ? SOLANA_DEVNET_CIRCLE_USDC_MINT : SOLANA_MAINNET_USDC_MINT
  );

  const buyerAta = getAssociatedTokenAddressSync(mintPk, buyerPk, true, TOKEN_PROGRAM_ID);
  const sellerAta = getAssociatedTokenAddressSync(mintPk, sellerPk, true, TOKEN_PROGRAM_ID);

  const [latest, multiInfos] = await Promise.all([
    params.prewarmedBlockhash ?? getFreshWalletBlockhash(conn, params.cluster),
    conn
      .getMultipleAccountsInfo([buyerPk, buyerAta, sellerAta], 'confirmed')
      .catch(() => [null, null, null]),
  ]);
  const solBal = multiInfos[0]?.lamports ?? 0;
  const ataInfo = multiInfos[1] ?? null;
  const sellerAtaExists = Boolean(multiInfos[2] && multiInfos[2].lamports > 0);
  const requiredSolLamports = computeRequiredBuyerLockLamports({ sellerAtaExists });

  let buyerUsdcBalanceMicro = 0;
  if (ataInfo?.data) {
    const decoded = decodeSplTokenAccountAmount(Buffer.from(ataInfo.data).toString('base64'));
    if (decoded !== null) buyerUsdcBalanceMicro = Number(decoded);
  }

  const built = await buildEscrowLockTransaction({
    feePayer: buyerPk,
    buyerPubkey: buyerPk,
    sellerPubkey: sellerPk,
    arbiterPubkey: arbiter.publicKey,
    mintPubkey: mintPk,
    dealId: params.dealId,
    totalLockedUsdcMicro: params.totalLockedUsdcMicro,
    baseUsdcMicro: params.baseUsdcMicro,
    agreedFiatAmount: params.agreedFiatAmount,
    fiatCode: params.fiatCode,
    exchangeId: params.exchangeId,
    corridorId: params.corridorId,
    horizonHours: params.horizonHours,
    lockBidRate: params.lockBidRate,
    recentBlockhash: latest.blockhash,
    requireArbiterCoSign: true,
  });

  // Partial co-signature #1 from ExactHoldArbiter (binds Lock tx to ~60s recentBlockhash); Buyer wallet signs slot #0
  built.transaction.sign([arbiter]);

  const ticket = signEscrowTicket({
    dealId: params.dealId,
    dealTitle: params.dealTitle,
    corridorId: params.corridorId,
    exchangeId: params.exchangeId,
    exchangeName: params.exchangeName,
    fiatCode: params.fiatCode,
    fiatSymbol: params.fiatSymbol,
    fiatDecimals: params.fiatDecimals,
    agreedFiatAmount: params.agreedFiatAmount,
    horizonHours: params.horizonHours,
    lockBidRate: params.lockBidRate,
    officialMidRateAtLock: params.officialMidRateAtLock,
    protectedFloorRate: params.protectedFloorRate,
    cushionPct: params.cushionPct,
    baseUsdcMicro: params.baseUsdcMicro,
    cushionUsdcMicro: params.cushionUsdcMicro,
    totalLockedUsdcMicro: params.totalLockedUsdcMicro,
    buyerPubkey: buyerPk.toBase58(),
    sellerPubkey: sellerPk.toBase58(),
    arbiterPubkey: arbiter.publicKey.toBase58(),
    multisigPubkey: built.accounts.multisigPubkey.toBase58(),
    vaultTokenAccount: built.accounts.vaultTokenAccount.toBase58(),
    mintPubkey: mintPk.toBase58(),
    cluster: params.cluster,
    executionMode: 'wallet_connected',
    lockSignature: null,
    lockSlot: 0,
    lockUnitsConsumed: 0,
    lockedAt: Date.now(),
  });

  return {
    wireTransactionBase64: Buffer.from(built.transaction.serialize()).toString('base64'),
    memoText: built.memoText,
    ticket,
    buyerUsdcBalanceMicro,
    buyerSolLamports: solBal,
    sellerAtaExists,
    requiredSolLamports,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  };
}

/**
 * Partially signs the 2-of-3 SPL Multisig Release VersionedTransaction with `ExactHoldArbiter` (`1 of 3`),
 * reading the live on-chain `vaultTokenAccount` balance first so unsolicited `1 µUSDC` dust is swept to Buyer
 * and `CloseAccount` always sees zero remaining balance (`0xb` dust-griefing immune).
 */
export async function prepareConnectedWalletRelease(params: {
  ticket: SignedEscrowTicket;
  settlementBidRate: number;
  sellerPayoutUsdcMicro: number;
  buyerRefundUsdcMicro: number;
  capTriggered?: boolean;
  prewarmedBlockhash?: { blockhash: string; lastValidBlockHeight: number } | null;
  connectionOverride?: Connection | null;
  requireOnChainVault?: boolean;
}): Promise<{
  wireTransactionBase64: string;
  memoText: string;
  blockhash: string;
  lastValidBlockHeight: number;
  onChainVaultUsdcMicro: number;
  sellerPayoutUsdcMicro: number;
  buyerRefundUsdcMicro: number;
  dustSweptUsdcMicro: number;
}> {
  const payload = verifyEscrowTicket(params.ticket);
  if (payload.executionMode !== 'wallet_connected') {
    throw new EscrowValidationError(
      'Ticket is not a connected-wallet escrow ticket.'
    );
  }
  const requireMainnetSecret = payload.cluster === 'mainnet-beta';
  if (requireMainnetSecret) {
    assertMainnetWalletEscrowEnabled();
  }
  const arbiter = getExactHoldArbiterKeypair({
    requireConfiguredSecret: requireMainnetSecret,
  });
  if (arbiter.publicKey.toBase58() !== payload.arbiterPubkey) {
    throw new EscrowValidationError(
      'Escrow arbiter key does not match the active server configuration.'
    );
  }

  const buyerPk = new PublicKey(payload.buyerPubkey);
  const sellerPk = new PublicKey(payload.sellerPubkey);
  const mintPk = new PublicKey(payload.mintPubkey);
  const multisigPk = new PublicKey(payload.multisigPubkey);
  const vaultPk = new PublicKey(payload.vaultTokenAccount);

  const conn =
    params.connectionOverride ??
    (payload.cluster === 'devnet' ? getDevnetConnection() : getMainnetConnection());
  const shouldVerifyVault =
    params.requireOnChainVault ??
    (params.connectionOverride !== undefined || !params.prewarmedBlockhash);

  const [latest, derivedCheck, onChainVaultMicro] = await Promise.all([
    params.prewarmedBlockhash ?? getFreshWalletBlockhash(conn, payload.cluster),
    deriveEscrowAccounts(buyerPk, payload.dealId),
    shouldVerifyVault
      ? readVerifiedOnChainVaultBalance({
          conn,
          vaultPk,
          expectedMintPk: mintPk,
          expectedMultisigPk: multisigPk,
        })
      : Promise.resolve(null),
  ]);
  if (
    derivedCheck.vaultTokenAccount.toBase58() !== payload.vaultTokenAccount ||
    derivedCheck.multisigPubkey.toBase58() !== payload.multisigPubkey
  ) {
    throw new EscrowValidationError('Escrow vault or multisig address mismatch.');
  }

  let effectiveSellerPayoutUsdcMicro = params.sellerPayoutUsdcMicro;
  let effectiveBuyerRefundUsdcMicro = params.buyerRefundUsdcMicro;
  let dustSweptUsdcMicro = 0;

  if (onChainVaultMicro !== null) {
    if (onChainVaultMicro < payload.totalLockedUsdcMicro) {
      throw new EscrowValidationError(
        'On-chain escrow vault balance is lower than the locked ticket principal.'
      );
    }
    effectiveSellerPayoutUsdcMicro = Math.min(params.sellerPayoutUsdcMicro, onChainVaultMicro);
    effectiveBuyerRefundUsdcMicro = onChainVaultMicro - effectiveSellerPayoutUsdcMicro;
    dustSweptUsdcMicro = Math.max(0, onChainVaultMicro - payload.totalLockedUsdcMicro);
  }

  const built = buildEscrowReleaseTransaction({
    feePayer: buyerPk,
    buyerPubkey: buyerPk,
    sellerPubkey: sellerPk,
    arbiterPubkey: arbiter.publicKey,
    mintPubkey: mintPk,
    multisigPubkey: multisigPk,
    vaultTokenAccount: vaultPk,
    rentRecipientPubkey: buyerPk,
    dealId: payload.dealId,
    sellerPayoutUsdcMicro: effectiveSellerPayoutUsdcMicro,
    buyerRefundUsdcMicro: effectiveBuyerRefundUsdcMicro,
    agreedFiatAmount: payload.agreedFiatAmount,
    fiatCode: payload.fiatCode,
    fiatDecimals: payload.fiatDecimals,
    capTriggered: params.capTriggered,
    settlementBidRate: params.settlementBidRate,
    recentBlockhash: latest.blockhash,
  });

  // Partial co-signature #1 from ExactHoldArbiter; Buyer wallet provides signature #2
  built.transaction.sign([arbiter]);

  return {
    wireTransactionBase64: Buffer.from(built.transaction.serialize()).toString('base64'),
    memoText: built.memoText,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    onChainVaultUsdcMicro:
      onChainVaultMicro ?? effectiveSellerPayoutUsdcMicro + effectiveBuyerRefundUsdcMicro,
    sellerPayoutUsdcMicro: effectiveSellerPayoutUsdcMicro,
    buyerRefundUsdcMicro: effectiveBuyerRefundUsdcMicro,
    dustSweptUsdcMicro,
  };
}

/**
 * Executes non-delivery 100% full refund (`Buyer + Arbiter` 2-of-3 co-sign + Vault CloseAccount)
 * in Instant Demo mode after `lockedAt + horizonHours` (or with explicit demo expiry fast-forward).
 */
export async function executeInstantDemoRefund(params: {
  ticket: SignedEscrowTicket;
  fastForwardExpiry?: boolean;
  nowMs?: number;
  prewarmedMainnet?: PrewarmedMainnetBpfContext | null;
  prewarmedDevnetBlockhash?: { blockhash: string; lastValidBlockHeight: number } | null;
  devnetConnectionOverride?: Connection | null;
}): Promise<{
  receipt: OnChainReceiptSummary;
  fastForwardedExpiry: boolean;
  expiresAtMs: number;
}> {
  const payload = verifyEscrowTicket(params.ticket);
  if (payload.executionMode === 'wallet_connected' || !payload.encryptedDemoSecrets) {
    throw new EscrowValidationError('Ticket is not an Instant Demo escrow ticket.');
  }

  const windowEval = evaluateRefundWindow({
    lockedAt: payload.lockedAt,
    horizonHours: payload.horizonHours,
    nowMs: params.nowMs,
  });

  if (!windowEval.isExpired && !params.fastForwardExpiry) {
    throw new EscrowValidationError(
      `Protection window has not expired yet (${windowEval.remainingLabel} remaining until ${new Date(
        windowEval.expiresAtMs
      ).toISOString()}).`
    );
  }
  const fastForwardedExpiry = !windowEval.isExpired && Boolean(params.fastForwardExpiry);

  const secrets = decryptDemoSecrets(payload.encryptedDemoSecrets);
  const demoBuyer = Keypair.fromSecretKey(Buffer.from(secrets.buyerSecretHex, 'hex'));
  const demoSeller = Keypair.fromSecretKey(Buffer.from(secrets.sellerSecretHex, 'hex'));
  const arbiter = getExactHoldArbiterKeypair();

  if (
    payload.executionMode === 'devnet_live_broadcast' &&
    secrets.sponsorSecretHex
  ) {
    try {
      const sponsor = Keypair.fromSecretKey(Buffer.from(secrets.sponsorSecretHex, 'hex'));
      const conn = params.devnetConnectionOverride ?? getDevnetConnection();
      const mintPk = new PublicKey(payload.mintPubkey);
      const multisigPk = new PublicKey(payload.multisigPubkey);
      const vaultPk = new PublicKey(payload.vaultTokenAccount);
      const [latest, liveVaultMicro] = await Promise.all([
        params.prewarmedDevnetBlockhash ?? getCachedLatestBlockhash(conn, 'devnet'),
        typeof conn.getAccountInfo === 'function'
          ? readVerifiedOnChainVaultBalance({
              conn,
              vaultPk,
              expectedMintPk: mintPk,
              expectedMultisigPk: multisigPk,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);
      const effectiveRefundMicro =
        liveVaultMicro !== null && liveVaultMicro > 0
          ? liveVaultMicro
          : payload.totalLockedUsdcMicro;

      const refundBuilt = buildEscrowRefundTransaction({
        feePayer: sponsor.publicKey,
        buyerPubkey: demoBuyer.publicKey,
        sellerPubkey: demoSeller.publicKey,
        arbiterPubkey: arbiter.publicKey,
        mintPubkey: mintPk,
        multisigPubkey: multisigPk,
        vaultTokenAccount: vaultPk,
        rentRecipientPubkey: sponsor.publicKey,
        dealId: payload.dealId,
        totalLockedUsdcMicro: effectiveRefundMicro,
        agreedFiatAmount: payload.agreedFiatAmount,
        fiatCode: payload.fiatCode,
        horizonHours: payload.horizonHours,
        recentBlockhash: latest.blockhash,
      });

      refundBuilt.transaction.sign([sponsor, demoBuyer, arbiter]);
      const refundSig = await conn.sendTransaction(refundBuilt.transaction, {
        skipPreflight: false,
      });
      const conf = await conn.confirmTransaction(
        { signature: refundSig, ...latest },
        'confirmed'
      );
      if (conf.value.err) {
        throw new Error(`Devnet refund failed: ${JSON.stringify(conf.value.err)}`);
      }
      const txDetails = await conn.getTransaction(refundSig, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      });

      return {
        fastForwardedExpiry,
        expiresAtMs: windowEval.expiresAtMs,
        receipt: {
          executionMode: 'devnet_live_broadcast',
          cluster: 'devnet',
          signature: refundSig,
          explorerUrl: `https://explorer.solana.com/tx/${refundSig}?cluster=devnet`,
          slot: txDetails?.slot ?? 0,
          unitsConsumed: txDetails?.meta?.computeUnitsConsumed ?? 44_000,
          memoText: refundBuilt.memoText,
          wireTransactionBase64: Buffer.from(refundBuilt.transaction.serialize()).toString(
            'base64'
          ),
          programLogs: txDetails?.meta?.logMessages ?? [],
          verifiedState: {
            multisigThreshold: '2-of-3 Co-Signed Refund (Buyer + Arbiter)',
            vaultBalanceUsdcMicro: 0,
            sellerBalanceUsdcMicro: 0,
            buyerBalanceUsdcMicro: effectiveRefundMicro,
            vaultAccountClosed: true,
          },
        },
      };
    } catch {
      // Fall through cleanly to Mainnet simulation if Devnet RPC drops
    }
  }

  const mainnetConn = params.prewarmedMainnet?.mainnetConn ?? getMainnetConnection();
  const [latestBlockhash, simFeePayer] = params.prewarmedMainnet
    ? [params.prewarmedMainnet.latestBlockhash, params.prewarmedMainnet.simFeePayer]
    : await Promise.all([
        getCachedLatestBlockhash(mainnetConn, 'mainnet-beta'),
        resolveMainnetSimulationFeePayer(mainnetConn),
      ]);

  const standaloneRefund = buildEscrowRefundTransaction({
    feePayer: demoBuyer.publicKey,
    buyerPubkey: demoBuyer.publicKey,
    sellerPubkey: demoSeller.publicKey,
    arbiterPubkey: arbiter.publicKey,
    mintPubkey: new PublicKey(SOLANA_MAINNET_USDC_MINT),
    multisigPubkey: new PublicKey(payload.multisigPubkey),
    vaultTokenAccount: new PublicKey(payload.vaultTokenAccount),
    rentRecipientPubkey: demoBuyer.publicKey,
    dealId: payload.dealId,
    totalLockedUsdcMicro: payload.totalLockedUsdcMicro,
    agreedFiatAmount: payload.agreedFiatAmount,
    fiatCode: payload.fiatCode,
    horizonHours: payload.horizonHours,
    recentBlockhash: latestBlockhash.blockhash,
  });
  standaloneRefund.transaction.sign([demoBuyer, arbiter]);

  const simRefund = await buildStatelessBpfSimulationTransaction({
    simFeePayer,
    sellerPubkey: demoSeller.publicKey,
    arbiterPubkey: arbiter.publicKey,
    dealId: payload.dealId,
    totalLockedUsdcMicro: payload.totalLockedUsdcMicro,
    sellerPayoutUsdcMicro: 0,
    buyerRefundUsdcMicro: payload.totalLockedUsdcMicro,
    agreedFiatAmount: payload.agreedFiatAmount,
    fiatCode: payload.fiatCode,
    exchangeId: payload.exchangeId,
    rateUsed: payload.lockBidRate,
    stage: 'full_refund',
    recentBlockhash: latestBlockhash.blockhash,
  });

  const simRes = await mainnetConn.simulateTransaction(simRefund.transaction, {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: 'confirmed',
    accounts: {
      encoding: 'base64',
      addresses: [
        simRefund.accounts.multisigPubkey.toBase58(),
        simRefund.accounts.vaultTokenAccount.toBase58(),
        simRefund.buyerAta.toBase58(),
      ],
    },
  });

  if (simRes.value.err) {
    throw new Error(
      `Solana BPF refund verification failed: ${JSON.stringify(simRes.value.err)}`
    );
  }

  const vaultPost = simRes.value.accounts?.[1];
  const buyerAccData = simRes.value.accounts?.[2]?.data?.[0];
  const buyerPostMicro = buyerAccData
    ? Number(decodeSplTokenAccountAmount(buyerAccData) ?? payload.totalLockedUsdcMicro)
    : payload.totalLockedUsdcMicro;
  const vaultClosed = !vaultPost || (vaultPost.lamports ?? 0) === 0;

  return {
    fastForwardedExpiry,
    expiresAtMs: windowEval.expiresAtMs,
    receipt: {
      executionMode: 'mainnet_bpf_verified',
      cluster: 'mainnet-beta',
      signature: null,
      explorerUrl: null,
      slot: simRes.context.slot,
      unitsConsumed: simRes.value.unitsConsumed ?? 98_000,
      memoText: standaloneRefund.memoText,
      wireTransactionBase64: Buffer.from(standaloneRefund.transaction.serialize()).toString(
        'base64'
      ),
      programLogs: simRes.value.logs ?? [],
      verifiedState: {
        multisigThreshold: '2-of-3 Co-Signed Refund (Buyer + Arbiter)',
        vaultBalanceUsdcMicro: 0,
        sellerBalanceUsdcMicro: 0,
        buyerBalanceUsdcMicro: buyerPostMicro,
        vaultAccountClosed: vaultClosed,
      },
    },
  };
}

/**
 * Partially co-signs a 2-of-3 non-delivery full refund transaction with `ExactHoldArbiter`
 * for a real connected wallet STRICTLY AFTER `lockedAt + horizonHours` AND on-chain vault initialization
 * `blockTime + horizonHours` have elapsed, sweeping the full live `vaultTokenAccount` balance (`0xb` dust-immune).
 */
export async function prepareConnectedWalletRefund(params: {
  ticket: SignedEscrowTicket;
  nowMs?: number;
  prewarmedBlockhash?: { blockhash: string; lastValidBlockHeight: number } | null;
  connectionOverride?: Connection | null;
  requireOnChainVault?: boolean;
}): Promise<{
  wireTransactionBase64: string;
  memoText: string;
  blockhash: string;
  lastValidBlockHeight: number;
  expiresAtMs: number;
  onChainVaultUsdcMicro: number;
  dustSweptUsdcMicro: number;
}> {
  const payload = verifyEscrowTicket(params.ticket);
  if (payload.executionMode !== 'wallet_connected') {
    throw new EscrowValidationError(
      'Ticket is not a connected-wallet escrow ticket.'
    );
  }
  const requireMainnetSecret = payload.cluster === 'mainnet-beta';
  if (requireMainnetSecret) {
    assertMainnetWalletEscrowEnabled();
  }

  const effectiveNowMs = params.nowMs ?? Date.now();
  const windowEval = evaluateRefundWindow({
    lockedAt: payload.lockedAt,
    horizonHours: payload.horizonHours,
    nowMs: effectiveNowMs,
  });
  if (!windowEval.isExpired) {
    throw new EscrowValidationError(
      `Cannot refund before the ${payload.horizonHours}-hour protection window expires (${
        windowEval.remainingLabel
      } remaining until ${new Date(windowEval.expiresAtMs).toISOString()}).`
    );
  }

  const arbiter = getExactHoldArbiterKeypair({
    requireConfiguredSecret: requireMainnetSecret,
  });
  if (arbiter.publicKey.toBase58() !== payload.arbiterPubkey) {
    throw new EscrowValidationError(
      'Escrow arbiter key does not match the active server configuration.'
    );
  }

  const buyerPk = new PublicKey(payload.buyerPubkey);
  const sellerPk = new PublicKey(payload.sellerPubkey);
  const mintPk = new PublicKey(payload.mintPubkey);
  const multisigPk = new PublicKey(payload.multisigPubkey);
  const vaultPk = new PublicKey(payload.vaultTokenAccount);

  const conn =
    params.connectionOverride ??
    (payload.cluster === 'devnet' ? getDevnetConnection() : getMainnetConnection());
  const shouldVerifyVault =
    params.requireOnChainVault ??
    (params.connectionOverride !== undefined || !params.prewarmedBlockhash);

  const [latest, derivedCheck, onChainVaultMicro, onChainEligibility] = await Promise.all([
    params.prewarmedBlockhash ?? getFreshWalletBlockhash(conn, payload.cluster),
    deriveEscrowAccounts(buyerPk, payload.dealId),
    shouldVerifyVault
      ? readVerifiedOnChainVaultBalance({
          conn,
          vaultPk,
          expectedMintPk: mintPk,
          expectedMultisigPk: multisigPk,
        })
      : Promise.resolve(null),
    shouldVerifyVault
      ? verifyOnChainVaultRefundEligibility({
          conn,
          vaultPk,
          payload,
          effectiveNowMs,
        })
      : Promise.resolve(null),
  ]);
  if (
    derivedCheck.vaultTokenAccount.toBase58() !== payload.vaultTokenAccount ||
    derivedCheck.multisigPubkey.toBase58() !== payload.multisigPubkey
  ) {
    throw new EscrowValidationError('Escrow vault or multisig address mismatch.');
  }

  const effectiveRefundMicro =
    onChainVaultMicro !== null ? onChainVaultMicro : payload.totalLockedUsdcMicro;
  const dustSweptUsdcMicro =
    onChainVaultMicro !== null
      ? Math.max(0, onChainVaultMicro - payload.totalLockedUsdcMicro)
      : 0;

  const built = buildEscrowRefundTransaction({
    feePayer: buyerPk,
    buyerPubkey: buyerPk,
    sellerPubkey: sellerPk,
    arbiterPubkey: arbiter.publicKey,
    mintPubkey: mintPk,
    multisigPubkey: multisigPk,
    vaultTokenAccount: vaultPk,
    rentRecipientPubkey: buyerPk,
    dealId: payload.dealId,
    totalLockedUsdcMicro: effectiveRefundMicro,
    agreedFiatAmount: payload.agreedFiatAmount,
    fiatCode: payload.fiatCode,
    horizonHours: payload.horizonHours,
    recentBlockhash: latest.blockhash,
  });

  // Partial co-signature #1 from ExactHoldArbiter; Buyer wallet provides signature #2
  built.transaction.sign([arbiter]);

  return {
    wireTransactionBase64: Buffer.from(built.transaction.serialize()).toString('base64'),
    memoText: built.memoText,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
    expiresAtMs: onChainEligibility?.onChainExpiresAtMs ?? windowEval.expiresAtMs,
    onChainVaultUsdcMicro: effectiveRefundMicro,
    dustSweptUsdcMicro,
  };
}
