'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import { Connection, PublicKey, VersionedTransaction } from '@solana/web3.js';
import {
  ArrowCounterClockwise,
  ArrowRight,
  ArrowsClockwise,
  ArrowSquareOut,
  Check,
  CheckCircle,
  ClockCountdown,
  Code,
  Copy,
  DownloadSimple,
  Info,
  Lightning,
  LinkSimple,
  LockKey,
  ShieldCheck,
  ShieldWarning,
  Sparkle,
  Vault,
  Wallet,
  Warning,
} from '@phosphor-icons/react';
import {
  DEFAULT_SOLANA_DEVNET_RPC,
  DEFAULT_SOLANA_MAINNET_RPC,
  EXCHANGE_CORRIDORS,
  ExchangeCorridor,
  getCorridorById,
} from '@/lib/corridors/registry';
import type { CorridorLiveQuotePayload } from '@/lib/server/coingecko';
import type {
  OnChainReceiptSummary,
  SignedEscrowTicket,
} from '@/lib/server/solanaEscrowServer';
import {
  assertTransactionConfirmation,
  computeClientQuoteAgeMs,
  computeFullRefundSplit,
  computeStep2SettlementPreview,
  createLatestRequestGuard,
  evaluateRefundWindow,
  formatConservedUsdcPair,
  formatCushionReturnSummary,
  formatFiatRate,
  getStep2ScenarioShifts,
  MIN_LOCK_USDC_MICRO,
  parseFormattedFiatInput,
  resolveStep1LockDisabledLabel,
  resolveStep1QuoteState,
  STEP1_QUOTE_REUSE_WINDOW_MS,
  validateLocalFiatInput,
  type EscrowSettlementSplit,
} from '@/lib/math/escrowMath';
import { useSolanaCluster } from './SolanaWalletProvider';
import {
  CoinGeckoBadge,
  ExactHoldMethodologyDisclaimer,
} from './CoinGeckoAttribution';
import { VerifyMathDrawer } from './VerifyMathDrawer';
import { TokenSafetyDrawer } from './TokenSafetyModal';

const WalletMultiButtonDynamic = dynamic(
  async () =>
    (await import('@solana/wallet-adapter-react-ui')).WalletMultiButton,
  {
    ssr: false,
    loading: () => (
      <div
        aria-hidden="true"
        data-testid="wallet-button-skeleton"
        className="h-[34px] w-[114px] animate-pulse rounded-full border border-slate-200 bg-slate-100 sm:h-[38px] sm:w-[132px]"
      />
    ),
  }
);

const COUNTRY_TABS: Array<{
  countryCode: ExchangeCorridor['countryCode'];
  countryName: string;
  fiatCode: string;
  defaultCorridorId: string;
}> = [
  { countryCode: 'BR', countryName: 'Brazil', fiatCode: 'BRL', defaultCorridorId: 'foxbit-brl' },
  { countryCode: 'MX', countryName: 'Mexico', fiatCode: 'MXN', defaultCorridorId: 'bitso-mxn' },
  { countryCode: 'ZA', countryName: 'South Africa', fiatCode: 'ZAR', defaultCorridorId: 'valr-zar' },
  { countryCode: 'ID', countryName: 'Indonesia', fiatCode: 'IDR', defaultCorridorId: 'tokocrypto-idr' },
  { countryCode: 'PH', countryName: 'Philippines', fiatCode: 'PHP', defaultCorridorId: 'coinsph-php' },
  { countryCode: 'NG', countryName: 'Nigeria', fiatCode: 'NGN', defaultCorridorId: 'luno-ngn' },
];

const DEMO_SELLER_DEFAULT_PUBKEY = '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV';
const ACTIVE_ESCROW_STORAGE_KEY = 'exacthold:active_escrow:v1';
const WALLET_TICKET_ARCHIVE_KEY = 'exacthold:wallet_ticket_archive:v1';
const STEP1_QUOTE_CLIENT_REFRESH_MS = STEP1_QUOTE_REUSE_WINDOW_MS - 6_000; // 24s client refresh keeps Step 1 quotes well within the 30s lock reuse window

interface PersistedActiveEscrow {
  ticket: SignedEscrowTicket;
  lockReceipt: OnChainReceiptSummary;
}

function formatLocalFiat(amount: number, corridor: ExchangeCorridor): string {
  return `${corridor.fiatSymbol} ${amount.toLocaleString('en-US', {
    minimumFractionDigits: corridor.fiatDecimals,
    maximumFractionDigits: corridor.fiatDecimals,
  })}`;
}

function shortenAddress(addr: string, chars = 5): string {
  if (!addr || addr.length <= chars * 2 + 2) return addr;
  return `${addr.slice(0, chars)}…${addr.slice(-chars)}`;
}

interface SettlementResultState {
  resolution?: 'release' | 'refund';
  split: EscrowSettlementSplit;
  receipt: OnChainReceiptSummary;
  liveSpotBidRate: number;
  settlementBidRate: number;
  isStressReplay: boolean;
  scenarioRateShiftPct: number;
  fastForwardedExpiry?: boolean;
  expiresAtMs?: number;
  settledAt: number;
}

function formatHorizonLabel(hours: number): string {
  if (hours === 24) return '24-hour';
  if (hours === 72) return '3-day';
  if (hours === 168) return '7-day';
  return `${hours}-hour`;
}

export function ExactHoldApp({
  initialQuote,
  initialCorridorId,
  initialAmount,
  initialHorizonHours = 168,
  initialTitle,
  mainnetWalletEnabled = true,
}: {
  initialQuote: CorridorLiveQuotePayload | null;
  initialCorridorId: string;
  initialAmount?: number;
  initialHorizonHours?: number;
  initialTitle?: string;
  mainnetWalletEnabled?: boolean;
}) {
  const { connection } = useConnection();
  const { publicKey, connected, signTransaction, sendTransaction } = useWallet();
  const { cluster, setCluster } = useSolanaCluster();

  const initialCorridor = getCorridorById(initialCorridorId);
  const safeInitialHorizon = [24, 72, 168].includes(initialHorizonHours)
    ? initialHorizonHours
    : 168;

  const [corridorId, setCorridorId] = useState<string>(initialCorridor.id);
  const [amountInput, setAmountInput] = useState<string>(
    String(initialAmount ?? initialCorridor.defaultFiatAmount)
  );
  const [horizonHours, setHorizonHours] = useState<number>(safeInitialHorizon);
  const [dealTitle, setDealTitle] = useState<string>(
    initialTitle || initialCorridor.sampleDealTitle
  );
  const [allowSelfCustodyOverride, setAllowSelfCustodyOverride] = useState<boolean>(false);
  const [sellerWalletInput, setSellerWalletInput] = useState<string>('');

  const [quote, setQuote] = useState<CorridorLiveQuotePayload | null>(initialQuote);
  const [quoteLoading, setQuoteLoading] = useState<boolean>(!initialQuote);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteErrorIsValidation, setQuoteErrorIsValidation] = useState<boolean>(false);

  const [mathOpen, setMathOpen] = useState<boolean>(false);
  const [lockReceiptOpen, setLockReceiptOpen] = useState<boolean>(false);
  const [settleReceiptOpen, setSettleReceiptOpen] = useState<boolean>(false);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [actionLoading, setActionLoading] = useState<boolean>(false);
  const [pendingAction, setPendingAction] = useState<
    'lock' | 'release' | 'refund' | 'replay' | null
  >(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [heroRedCorridorPrompt, setHeroRedCorridorPrompt] = useState<boolean>(false);

  const [activeTicket, setActiveTicket] = useState<SignedEscrowTicket | null>(null);
  const [lockReceipt, setLockReceipt] = useState<OnChainReceiptSummary | null>(null);
  const [resumableWalletEscrow, setResumableWalletEscrow] =
    useState<PersistedActiveEscrow | null>(null);
  const [confirmLeaveWalletEscrow, setConfirmLeaveWalletEscrow] = useState<boolean>(false);
  const [recoverPanelOpen, setRecoverPanelOpen] = useState<boolean>(false);
  const [recoverInput, setRecoverInput] = useState<string>('');
  const [recoverLoading, setRecoverLoading] = useState<boolean>(false);
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const [scenarioShiftPct, setScenarioShiftPct] = useState<number>(0);
  const [settlementResult, setSettlementResult] = useState<SettlementResultState | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [mountTimestampMs] = useState<number>(() => Date.now());
  const [quoteClockMs, setQuoteClockMs] = useState<number>(mountTimestampMs);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const sheetContainerRef = useRef<HTMLDivElement | null>(null);
  const selfCustodySwitchBtnRef = useRef<HTMLButtonElement | null>(null);
  const actionInFlightRef = useRef<boolean>(false);

  const scrollSheetIntoViewOnMobile = useCallback(() => {
    if (typeof window === 'undefined' || window.innerWidth >= 1024) return;
    requestAnimationFrame(() => {
      sheetContainerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }, []);

  const activeCorridor = useMemo(() => getCorridorById(corridorId), [corridorId]);
  const settledCorridor = useMemo(
    () => (activeTicket ? getCorridorById(activeTicket.payload.corridorId) : activeCorridor),
    [activeTicket, activeCorridor]
  );
  const parsedFiatInput = useMemo(
    () => parseFormattedFiatInput(amountInput),
    [amountInput]
  );
  const parsedAmount = useMemo(
    () =>
      !parsedFiatInput.isMalformed && parsedFiatInput.numericValue > 0
        ? parsedFiatInput.numericValue
        : 0,
    [parsedFiatInput]
  );

  const localAmountError = useMemo(() => {
    if (!parsedFiatInput.hasNonEmptyInput) return null;
    if (parsedFiatInput.isMalformed) {
      return `Please enter a valid numeric ${activeCorridor.fiatCode} amount (e.g. ${activeCorridor.defaultFiatAmount.toLocaleString(
        'en-US'
      )}).`;
    }
    return validateLocalFiatInput(parsedFiatInput.numericValue, activeCorridor);
  }, [parsedFiatInput, activeCorridor]);

  const signAndBroadcastWalletTx = useCallback(
    async (vTx: VersionedTransaction, targetConn: Connection): Promise<string> => {
      if (signTransaction) {
        const signedTx = await signTransaction(vTx);
        return targetConn.sendRawTransaction(signedTx.serialize(), {
          skipPreflight: false,
          preflightCommitment: 'confirmed',
        });
      }
      return sendTransaction(vTx, targetConn);
    },
    [signTransaction, sendTransaction]
  );

  const archiveWalletEscrow = useCallback(
    (ticket: SignedEscrowTicket, receipt: OnChainReceiptSummary) => {
      if (typeof window === 'undefined' || ticket.payload.executionMode !== 'wallet_connected') {
        return;
      }
      try {
        const raw = window.localStorage.getItem(WALLET_TICKET_ARCHIVE_KEY);
        const existing: PersistedActiveEscrow[] = raw ? JSON.parse(raw) : [];
        const deduped = Array.isArray(existing)
          ? existing.filter(
              (item) =>
                item?.ticket?.payload?.vaultTokenAccount !== ticket.payload.vaultTokenAccount ||
                item?.ticket?.payload?.dealId !== ticket.payload.dealId
            )
          : [];
        const updated = [{ ticket, lockReceipt: receipt }, ...deduped].slice(0, 10);
        window.localStorage.setItem(WALLET_TICKET_ARCHIVE_KEY, JSON.stringify(updated));
      } catch {
        // Ignore storage quota restrictions
      }
    },
    []
  );

  const persistActiveEscrow = useCallback(
    (ticket: SignedEscrowTicket, receipt: OnChainReceiptSummary) => {
      if (typeof window === 'undefined') return;
      // Never let an Instant Demo (mainnet_bpf_verified or devnet_live_broadcast) overwrite or delete a live wallet_connected escrow!
      if (ticket.payload.executionMode !== 'wallet_connected') {
        try {
          const existingRaw = window.localStorage.getItem(ACTIVE_ESCROW_STORAGE_KEY);
          if (existingRaw) {
            const existing = JSON.parse(existingRaw) as PersistedActiveEscrow;
            if (existing?.ticket?.payload?.executionMode === 'wallet_connected') {
              setResumableWalletEscrow(existing);
              return;
            }
          }
          if (ticket.payload.executionMode === 'mainnet_bpf_verified') {
            window.localStorage.removeItem(ACTIVE_ESCROW_STORAGE_KEY);
            return;
          }
        } catch {
          if (ticket.payload.executionMode === 'mainnet_bpf_verified') {
            return;
          }
        }
      }
      try {
        const entry: PersistedActiveEscrow = { ticket, lockReceipt: receipt };
        window.localStorage.setItem(ACTIVE_ESCROW_STORAGE_KEY, JSON.stringify(entry));
        if (ticket.payload.executionMode === 'wallet_connected') {
          archiveWalletEscrow(ticket, receipt);
        }
      } catch {
        // Ignore storage quota / private-mode restrictions
      }
    },
    [archiveWalletEscrow]
  );

  const clearPersistedEscrow = useCallback(
    (options?: { preserveWalletConnected?: boolean }) => {
      if (typeof window === 'undefined') return;
      try {
        if (options?.preserveWalletConnected) {
          const existingRaw = window.localStorage.getItem(ACTIVE_ESCROW_STORAGE_KEY);
          if (existingRaw) {
            const existing = JSON.parse(existingRaw) as PersistedActiveEscrow;
            if (existing?.ticket?.payload?.executionMode === 'wallet_connected') {
              setResumableWalletEscrow(existing);
              return;
            }
          }
        }
        window.localStorage.removeItem(ACTIVE_ESCROW_STORAGE_KEY);
      } catch {
        // Ignore storage errors
      }
    },
    []
  );

  const activateEscrowView = useCallback(
    (entry: PersistedActiveEscrow) => {
      const restoredCorridor = getCorridorById(entry.ticket.payload.corridorId);
      setActiveTicket(entry.ticket);
      setLockReceipt(entry.lockReceipt);
      setCorridorId(entry.ticket.payload.corridorId);
      setAmountInput(String(entry.ticket.payload.agreedFiatAmount));
      if ([24, 72, 168].includes(entry.ticket.payload.horizonHours)) {
        setHorizonHours(entry.ticket.payload.horizonHours);
      }
      setDealTitle(entry.ticket.payload.dealTitle);
      if (restoredCorridor.blocksDirectExchangeDeposit) {
        setAllowSelfCustodyOverride(true);
      }
      if (entry.ticket.payload.executionMode === 'wallet_connected') {
        setCluster(entry.ticket.payload.cluster);
      }
      setConfirmLeaveWalletEscrow(false);
      setSettlementResult(null);
      setActionError(null);
      setStep(2);
    },
    [setCluster]
  );

  // Restore any active locked escrow across page reloads, surface Resume Banner when URL query params exist, or recover via ?resumeSig=
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);

    const urlSeller = (params.get('seller') || '').trim();
    if (urlSeller) {
      try {
        setSellerWalletInput(new PublicKey(urlSeller).toBase58());
      } catch {
        // Ignore malformed seller query param
      }
    }
    if (params.get('allowSelfCustody') === 'true' || params.get('allowSelfCustody') === '1') {
      setAllowSelfCustodyOverride(true);
    }

    const resumeSig = (params.get('resumeSig') || '').trim();
    if (resumeSig) {
      const targetCluster = params.get('cluster') === 'devnet' ? 'devnet' : 'mainnet-beta';
      setRecoverLoading(true);
      void fetch('/api/escrow/wallet-recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signature: resumeSig, cluster: targetCluster }),
      })
        .then(async (r) => {
          const data = await r.json();
          if (!r.ok) {
            throw new Error(data.error || 'Could not recover escrow from signature.');
          }
          const recoveredEntry: PersistedActiveEscrow = {
            ticket: data.ticket as SignedEscrowTicket,
            lockReceipt: data.lockReceipt as OnChainReceiptSummary,
          };
          persistActiveEscrow(recoveredEntry.ticket, recoveredEntry.lockReceipt);
          activateEscrowView(recoveredEntry);
        })
        .catch((err) => {
          setRecoverPanelOpen(true);
          setRecoverInput(resumeSig);
          setRecoverError(
            err instanceof Error ? err.message : 'Unable to recover escrow from URL signature.'
          );
        })
        .finally(() => {
          setRecoverLoading(false);
        });
      return;
    }

    const hasUrlQueryParams = Array.from(params.keys()).length > 0;

    try {
      const raw = window.localStorage.getItem(ACTIVE_ESCROW_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as PersistedActiveEscrow;
      if (
        saved?.ticket?.payload?.dealId &&
        saved?.lockReceipt &&
        saved.ticket.payload.executionMode !== 'mainnet_bpf_verified'
      ) {
        if (hasUrlQueryParams) {
          if (saved.ticket.payload.executionMode === 'wallet_connected') {
            setResumableWalletEscrow(saved);
          }
          return;
        }
        activateEscrowView(saved);
      }
    } catch {
      clearPersistedEscrow();
    }
  }, [activateEscrowView, clearPersistedEscrow, persistActiveEscrow]);

  const quoteRef = useRef<CorridorLiveQuotePayload | null>(initialQuote);
  quoteRef.current = quote;
  const quoteReceivedAtMapRef = useRef<WeakMap<CorridorLiveQuotePayload, number>>(new WeakMap());
  const quoteGuardRef = useRef(createLatestRequestGuard());
  const prevFetchParamsRef = useRef<{
    corridorId: string;
    horizonHours: number;
  }>({
    corridorId: initialCorridor.id,
    horizonHours: safeInitialHorizon,
  });

  const getQuoteClientReceivedAt = useCallback(
    (targetQuote: CorridorLiveQuotePayload): number => {
      const existing = quoteReceivedAtMapRef.current.get(targetQuote);
      if (typeof existing === 'number') {
        return existing;
      }
      quoteReceivedAtMapRef.current.set(targetQuote, mountTimestampMs);
      return mountTimestampMs;
    },
    [mountTimestampMs]
  );

  const applyLockResponseQuote = useCallback(
    (
      nextQuote: CorridorLiveQuotePayload | null | undefined,
      reusedPrevious: boolean,
      previousQuote: CorridorLiveQuotePayload | null
    ) => {
      if (!nextQuote) return;
      if (reusedPrevious && previousQuote) {
        const inheritedTs = getQuoteClientReceivedAt(previousQuote);
        quoteReceivedAtMapRef.current.set(nextQuote, inheritedTs);
        setQuote(nextQuote);
        return;
      }
      const ts = Date.now();
      quoteReceivedAtMapRef.current.set(nextQuote, ts);
      setQuoteClockMs(ts);
      setQuote(nextQuote);
    },
    [getQuoteClientReceivedAt]
  );

  const fetchQuote = useCallback(
    async (
      targetCorridorId: string,
      targetAmount: number,
      targetHorizon: number,
      options?: { background?: boolean }
    ): Promise<boolean> => {
      const isBackground = Boolean(options?.background);
      const targetCorridor = getCorridorById(targetCorridorId);
      if (targetAmount <= 0 || validateLocalFiatInput(targetAmount, targetCorridor) !== null) {
        if (!isBackground) {
          quoteGuardRef.current.cancelAll();
          setQuoteLoading(false);
          setQuoteError(null);
          setQuoteErrorIsValidation(false);
        }
        return false;
      }

      const slot = quoteGuardRef.current.begin();
      if (!isBackground) {
        setQuoteLoading(true);
        setQuoteError(null);
        setQuoteErrorIsValidation(false);
      }

      try {
        const res = await fetch(
          `/api/quote?corridorId=${encodeURIComponent(
            targetCorridorId
          )}&amount=${targetAmount}&horizonHours=${targetHorizon}`,
          { signal: slot.signal }
        );
        const data = await res.json();
        if (!slot.isCurrent()) {
          return false;
        }
        if (!res.ok) {
          if (isBackground) {
            return false;
          }
          const isClientValidation = res.status >= 400 && res.status < 500;
          setQuoteErrorIsValidation(isClientValidation);
          throw new Error(data.error || 'Could not load live CoinGecko exchange quote.');
        }
        const freshQuote = data as CorridorLiveQuotePayload;
        const ts = Date.now();
        quoteReceivedAtMapRef.current.set(freshQuote, ts);
        setQuoteClockMs(ts);
        setQuoteError(null);
        setQuoteErrorIsValidation(false);
        setQuote(freshQuote);
        return true;
      } catch (err) {
        if (
          isBackground ||
          !slot.isCurrent() ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return false;
        }
        setQuoteError(
          err instanceof Error ? err.message : 'Unable to refresh live exchange quote.'
        );
        return false;
      } finally {
        if (!isBackground && slot.isCurrent()) {
          setQuoteLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    const prev = prevFetchParamsRef.current;
    const immediateFetch =
      prev.corridorId !== corridorId ||
      prev.horizonHours !== horizonHours ||
      quoteRef.current === null;
    prevFetchParamsRef.current = { corridorId, horizonHours };

    const targetCorridor = getCorridorById(corridorId);
    if (parsedAmount <= 0 || validateLocalFiatInput(parsedAmount, targetCorridor) !== null) {
      quoteGuardRef.current.cancelAll();
      setQuoteLoading(false);
      setQuoteError(null);
      return;
    }

    const currentQuote = quoteRef.current;
    const currentClientAgeMs = currentQuote
      ? computeClientQuoteAgeMs({
          nowMs: Date.now(),
          clientReceivedAtMs: getQuoteClientReceivedAt(currentQuote),
          serverFetchedAtMs: currentQuote.fetchedAt,
        })
      : Infinity;
    const isCurrentQuoteFresh =
      currentQuote !== null &&
      currentClientAgeMs < STEP1_QUOTE_CLIENT_REFRESH_MS &&
      (quoteReceivedAtMapRef.current.has(currentQuote) ||
        (typeof currentQuote.fetchedAt === 'number' &&
          Date.now() - currentQuote.fetchedAt < STEP1_QUOTE_CLIENT_REFRESH_MS));
    const alreadyLoaded =
      currentQuote !== null &&
      isCurrentQuoteFresh &&
      currentQuote.corridor.id === corridorId &&
      Math.abs(currentQuote.agreedFiatAmount - parsedAmount) < 1e-6 &&
      currentQuote.horizonHours === horizonHours;

    if (alreadyLoaded) {
      quoteGuardRef.current.cancelAll();
      setQuoteLoading(false);
      setQuoteError(null);
      return;
    }

    quoteGuardRef.current.cancelAll();
    setQuoteLoading(true);
    setQuoteError(null);

    if (immediateFetch) {
      void fetchQuote(corridorId, parsedAmount, horizonHours);
      return () => {
        quoteGuardRef.current.cancelAll();
      };
    }

    const timer = setTimeout(() => {
      void fetchQuote(corridorId, parsedAmount, horizonHours);
    }, 200);

    return () => {
      clearTimeout(timer);
      quoteGuardRef.current.cancelAll();
    };
  }, [corridorId, parsedAmount, horizonHours, fetchQuote, getQuoteClientReceivedAt]);

  function handleSelectCountry(countryCode: ExchangeCorridor['countryCode']) {
    if (activeCorridor.countryCode === countryCode) {
      setActionError(null);
      setHeroRedCorridorPrompt(false);
      return;
    }
    const tab = COUNTRY_TABS.find((t) => t.countryCode === countryCode);
    if (!tab) return;
    const nextCorridor = getCorridorById(tab.defaultCorridorId);
    if (nextCorridor.id !== corridorId) {
      quoteGuardRef.current.cancelAll();
      setQuote(null);
      setQuoteLoading(true);
      setQuoteError(null);
    }
    setCorridorId(nextCorridor.id);
    setAmountInput(String(nextCorridor.defaultFiatAmount));
    setDealTitle(nextCorridor.sampleDealTitle);
    setAllowSelfCustodyOverride(false);
    setHeroRedCorridorPrompt(false);
    setActionError(null);
  }

  function handleSelectBrazilVenue(venueId: string) {
    if (venueId === corridorId) {
      setActionError(null);
      setHeroRedCorridorPrompt(false);
      return;
    }
    const nextCorridor = getCorridorById(venueId);
    quoteGuardRef.current.cancelAll();
    setQuote(null);
    setQuoteLoading(true);
    setQuoteError(null);
    setCorridorId(nextCorridor.id);
    setHeroRedCorridorPrompt(false);
    setActionError(null);
  }

  function copyText(key: string, value: string) {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    }
  }

  function getShareableDealUrl(): string {
    if (typeof window === 'undefined') return '';
    const u = new URL(window.location.origin);
    const targetCorridor = activeTicket ? activeTicket.payload.corridorId : corridorId;
    const safeParsed =
      parsedAmount > 0 && !localAmountError ? parsedAmount : activeCorridor.defaultFiatAmount;
    const targetAmt = activeTicket ? activeTicket.payload.agreedFiatAmount : safeParsed;
    const targetHorizon = activeTicket ? activeTicket.payload.horizonHours : horizonHours;
    const targetTitle = activeTicket
      ? activeTicket.payload.dealTitle
      : dealTitle || activeCorridor.sampleDealTitle;
    u.searchParams.set('corridor', targetCorridor);
    u.searchParams.set('amount', String(targetAmt));
    u.searchParams.set('horizon', String(targetHorizon));
    u.searchParams.set('title', targetTitle);
    return u.toString();
  }

  function getBlinkEndpointUrl(): string {
    if (typeof window === 'undefined') return '/api/actions/escrow';
    const u = new URL('/api/actions/escrow', window.location.origin);
    const targetCorridor = activeTicket ? activeTicket.payload.corridorId : corridorId;
    const safeParsed =
      parsedAmount > 0 && !localAmountError ? parsedAmount : activeCorridor.defaultFiatAmount;
    const targetAmt = activeTicket ? activeTicket.payload.agreedFiatAmount : safeParsed;
    const targetHorizon = activeTicket ? activeTicket.payload.horizonHours : horizonHours;
    const targetTitle = activeTicket
      ? activeTicket.payload.dealTitle
      : dealTitle || activeCorridor.sampleDealTitle;
    u.searchParams.set('corridor', targetCorridor);
    u.searchParams.set('amount', String(targetAmt));
    u.searchParams.set('horizon', String(targetHorizon));
    u.searchParams.set('title', targetTitle);
    if (activeTicket?.payload.sellerPubkey) {
      u.searchParams.set('seller', activeTicket.payload.sellerPubkey);
    } else if (sellerWalletInput.trim()) {
      u.searchParams.set('seller', sellerWalletInput.trim());
    }
    const needsSelfCustodyParam =
      allowSelfCustodyOverride ||
      getCorridorById(targetCorridor).blocksDirectExchangeDeposit;
    if (needsSelfCustodyParam) {
      u.searchParams.set('allowSelfCustody', 'true');
    }
    return u.toString();
  }

  function serializeBackupEscrowJson(
    ticket: SignedEscrowTicket,
    receipt: OnChainReceiptSummary | null
  ): string {
    return JSON.stringify(
      {
        exactholdBackupVersion: 1,
        exportedAt: new Date().toISOString(),
        ticket,
        lockReceipt: receipt,
      },
      null,
      2
    );
  }

  function handleDownloadTicketBackup() {
    if (!activeTicket || typeof window === 'undefined') return;
    const jsonStr = serializeBackupEscrowJson(activeTicket, lockReceipt);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = `exacthold-escrow-${activeTicket.payload.dealId}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(blobUrl);
  }

  async function handleRecoverEscrowSubmit() {
    const raw = recoverInput.trim();
    if (!raw) {
      setRecoverError('Paste a saved Escrow Backup Ticket JSON or a Solana Lock transaction signature.');
      return;
    }
    setRecoverLoading(true);
    setRecoverError(null);
    try {
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as {
          ticket?: SignedEscrowTicket;
          lockReceipt?: OnChainReceiptSummary;
          payload?: SignedEscrowTicket['payload'];
          hmacHex?: string;
        };
        const candidateTicket: SignedEscrowTicket | null =
          parsed?.ticket?.payload && typeof parsed.ticket.hmacHex === 'string'
            ? parsed.ticket
            : parsed?.payload && typeof parsed.hmacHex === 'string'
            ? { payload: parsed.payload, hmacHex: parsed.hmacHex }
            : null;
        if (!candidateTicket || candidateTicket.payload.executionMode !== 'wallet_connected') {
          throw new Error('Invalid ExactHold wallet escrow backup ticket JSON.');
        }
        const candidateReceipt: OnChainReceiptSummary =
          parsed.lockReceipt ?? {
            executionMode: 'wallet_connected',
            cluster: candidateTicket.payload.cluster,
            signature: candidateTicket.payload.lockSignature,
            explorerUrl: candidateTicket.payload.lockSignature
              ? `https://explorer.solana.com/tx/${candidateTicket.payload.lockSignature}${
                  candidateTicket.payload.cluster === 'devnet' ? '?cluster=devnet' : ''
                }`
              : null,
            slot: candidateTicket.payload.lockSlot || 0,
            unitsConsumed: candidateTicket.payload.lockUnitsConsumed || 0,
            memoText: `EXACTHOLD:LOCK|${candidateTicket.payload.dealId}`,
            wireTransactionBase64: '',
            programLogs: ['Restored from ExactHold signed escrow ticket backup.'],
            verifiedState: {
              multisigThreshold: '2-of-3 SPL Multisig (Restored Backup)',
              vaultBalanceUsdcMicro: candidateTicket.payload.totalLockedUsdcMicro,
            },
          };
        persistActiveEscrow(candidateTicket, candidateReceipt);
        setResumableWalletEscrow(null);
        setRecoverPanelOpen(false);
        setRecoverInput('');
        activateEscrowView({ ticket: candidateTicket, lockReceipt: candidateReceipt });
        return;
      }

      // Otherwise treat input as a Solana Lock transaction signature (or Explorer URL containing /tx/<sig>)
      const txMatch = /\/tx\/([1-9A-HJ-NP-Za-km-z]{64,96})/.exec(raw);
      const cleanSig = txMatch ? txMatch[1] : raw;
      const clusterOrder: Array<'mainnet-beta' | 'devnet'> =
        raw.includes('cluster=devnet') || cluster === 'devnet'
          ? ['devnet', 'mainnet-beta']
          : ['mainnet-beta', 'devnet'];

      let lastErrMsg = 'Could not recover escrow from Solana transaction signature.';
      for (const candidateCluster of clusterOrder) {
        if (candidateCluster === 'mainnet-beta' && !mainnetWalletEnabled) continue;
        const res = await fetch('/api/escrow/wallet-recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ signature: cleanSig, cluster: candidateCluster }),
        });
        const data = await res.json();
        if (res.ok && data?.ticket && data?.lockReceipt) {
          const entry: PersistedActiveEscrow = {
            ticket: data.ticket as SignedEscrowTicket,
            lockReceipt: data.lockReceipt as OnChainReceiptSummary,
          };
          persistActiveEscrow(entry.ticket, entry.lockReceipt);
          setResumableWalletEscrow(null);
          setRecoverPanelOpen(false);
          setRecoverInput('');
          activateEscrowView(entry);
          return;
        }
        lastErrMsg = data?.error || lastErrMsg;
        if (res.status !== 404) {
          break;
        }
      }
      throw new Error(lastErrMsg);
    } catch (err) {
      setRecoverError(
        err instanceof Error ? err.message : 'Unable to restore escrow ticket.'
      );
    } finally {
      setRecoverLoading(false);
    }
  }

  const effectiveQuoteError = localAmountError ?? quoteError;

  const isCurrentQuoteExpired = useMemo(() => {
    if (!quote) return false;
    const ageMs = computeClientQuoteAgeMs({
      nowMs: quoteClockMs,
      clientReceivedAtMs: getQuoteClientReceivedAt(quote),
      serverFetchedAtMs: quote.fetchedAt,
    });
    return ageMs >= STEP1_QUOTE_REUSE_WINDOW_MS;
  }, [quote, quoteClockMs, getQuoteClientReceivedAt]);

  const { exactQuote, isQuoteRefreshing, canLockQuote } = useMemo(
    () =>
      resolveStep1QuoteState({
        quote,
        activeCorridorId: activeCorridor.id,
        parsedAmount,
        horizonHours,
        quoteLoading,
        quoteError: effectiveQuoteError,
        isQuoteExpired: step === 1 && isCurrentQuoteExpired,
      }),
    [
      quote,
      activeCorridor.id,
      parsedAmount,
      horizonHours,
      quoteLoading,
      effectiveQuoteError,
      step,
      isCurrentQuoteExpired,
    ]
  );

  useEffect(() => {
    if (!mainnetWalletEnabled && cluster === 'mainnet-beta') {
      setCluster('devnet');
    }
  }, [mainnetWalletEnabled, cluster, setCluster]);

  useEffect(() => {
    if (
      step !== 1 ||
      actionLoading ||
      quoteLoading ||
      Boolean(effectiveQuoteError) ||
      parsedAmount <= 0
    ) {
      return;
    }
    const matchingQuote =
      quote &&
      quote.corridor.id === corridorId &&
      Math.abs(quote.agreedFiatAmount - parsedAmount) < 1e-6 &&
      quote.horizonHours === horizonHours
        ? quote
        : null;
    if (!matchingQuote) {
      return;
    }

    const receivedAtMs = getQuoteClientReceivedAt(matchingQuote);
    const now = Date.now();
    const ageMs = computeClientQuoteAgeMs({
      nowMs: now,
      clientReceivedAtMs: receivedAtMs,
      serverFetchedAtMs: matchingQuote.fetchedAt,
    });

    if (ageMs >= STEP1_QUOTE_REUSE_WINDOW_MS) {
      setQuoteClockMs(now);
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void fetchQuote(corridorId, parsedAmount, horizonHours);
      }
      const handleVisibleWhenExpired = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          setQuoteClockMs(Date.now());
          void fetchQuote(corridorId, parsedAmount, horizonHours);
        }
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibleWhenExpired);
      }
      return () => {
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibleWhenExpired);
        }
      };
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const runBackgroundRefreshWithRetry = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const ok = await fetchQuote(corridorId, parsedAmount, horizonHours, { background: true });
      if (!ok && !cancelled) {
        const currentAge = computeClientQuoteAgeMs({
          nowMs: Date.now(),
          clientReceivedAtMs: receivedAtMs,
          serverFetchedAtMs: matchingQuote.fetchedAt,
        });
        if (currentAge < STEP1_QUOTE_REUSE_WINDOW_MS - 1_500) {
          retryTimer = setTimeout(() => {
            void runBackgroundRefreshWithRetry();
          }, 2_000);
        }
      }
    };

    const refreshDelayMs = Math.max(0, STEP1_QUOTE_CLIENT_REFRESH_MS - ageMs);
    const refreshTimer = setTimeout(() => {
      void runBackgroundRefreshWithRetry();
    }, refreshDelayMs);

    const expiryDelayMs = Math.max(50, STEP1_QUOTE_REUSE_WINDOW_MS - ageMs);
    const expiryTimer = setTimeout(() => {
      if (cancelled) return;
      setQuoteClockMs(Date.now());
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
        void fetchQuote(corridorId, parsedAmount, horizonHours);
      }
    }, expiryDelayMs);

    const handleVisibility = () => {
      if (cancelled || typeof document === 'undefined' || document.visibilityState !== 'visible') {
        return;
      }
      const visibleNow = Date.now();
      const visibleAge = computeClientQuoteAgeMs({
        nowMs: visibleNow,
        clientReceivedAtMs: receivedAtMs,
        serverFetchedAtMs: matchingQuote.fetchedAt,
      });
      if (visibleAge >= STEP1_QUOTE_REUSE_WINDOW_MS) {
        setQuoteClockMs(visibleNow);
        void fetchQuote(corridorId, parsedAmount, horizonHours);
      } else if (visibleAge >= STEP1_QUOTE_CLIENT_REFRESH_MS) {
        void runBackgroundRefreshWithRetry();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      cancelled = true;
      clearTimeout(refreshTimer);
      clearTimeout(expiryTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [
    step,
    quote,
    quoteLoading,
    effectiveQuoteError,
    actionLoading,
    corridorId,
    parsedAmount,
    horizonHours,
    fetchQuote,
    getQuoteClientReceivedAt,
  ]);

  useEffect(() => {
    if (step !== 2) return;
    setNowMs(Date.now());
    const interval = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, [step]);

  const step1DisplayUsdc = useMemo(
    () =>
      exactQuote
        ? formatConservedUsdcPair(
            exactQuote.breakdown.baseUsdcMicro,
            exactQuote.breakdown.cushionUsdcMicro
          )
        : null,
    [exactQuote]
  );

  const step3DisplayUsdc = useMemo(
    () =>
      settlementResult
        ? formatConservedUsdcPair(
            settlementResult.split.sellerPayoutUsdcMicro,
            settlementResult.split.buyerRefundUsdcMicro,
            activeTicket?.payload.cushionUsdcMicro ?? settlementResult.split.cushionUsdcMicro
          )
        : null,
    [settlementResult, activeTicket]
  );

  const refundWindow = useMemo(
    () =>
      activeTicket
        ? evaluateRefundWindow({
            lockedAt: activeTicket.payload.lockedAt,
            horizonHours: activeTicket.payload.horizonHours,
            nowMs,
          })
        : null,
    [activeTicket, nowMs]
  );

  const step2Preview = useMemo(() => {
    if (!activeTicket) return null;
    const p = activeTicket.payload;
    const matchedQuote = quote && quote.corridor.id === p.corridorId ? quote : null;
    const latestQuoteAt = matchedQuote ? matchedQuote.fetchedAt : 0;
    const latestSettledSpot =
      settlementResult &&
      settlementResult.settledAt >= latestQuoteAt &&
      Number.isFinite(settlementResult.liveSpotBidRate) &&
      settlementResult.liveSpotBidRate > 0
        ? settlementResult.liveSpotBidRate
        : null;
    const liveOrLockedSpot =
      latestSettledSpot ?? matchedQuote?.exchangeQuote.effectiveBidFiatPerUsdc ?? p.lockBidRate;
    const effectiveShift = p.executionMode === 'wallet_connected' ? 0 : scenarioShiftPct;
    return computeStep2SettlementPreview({
      agreedFiatAmount: p.agreedFiatAmount,
      lockBidRate: p.lockBidRate,
      spotBidRate: liveOrLockedSpot,
      scenarioRateShiftPct: effectiveShift,
      baseUsdcMicro: p.baseUsdcMicro,
      cushionUsdcMicro: p.cushionUsdcMicro,
    });
  }, [activeTicket, quote, scenarioShiftPct, settlementResult]);

  async function handleRunInstantDemoLock() {
    if (actionInFlightRef.current || !canLockQuote || !exactQuote) {
      return;
    }
    if (activeCorridor.blocksDirectExchangeDeposit && !allowSelfCustodyOverride) {
      setActionError(
        `Direct ${activeCorridor.exchangeName} transfers are blocked (${activeCorridor.badgeTitle}). Tap "Switch destination to Seller's Personal Solana Wallet (Safe)" above to proceed safely.`
      );
      return;
    }

    actionInFlightRef.current = true;
    setActionLoading(true);
    setPendingAction('lock');
    setHeroRedCorridorPrompt(false);
    setActionError(null);
    try {
      const res = await fetch('/api/escrow/demo-lock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          corridorId: exactQuote.corridor.id,
          agreedFiatAmount: exactQuote.agreedFiatAmount,
          horizonHours: exactQuote.horizonHours,
          dealTitle: dealTitle || activeCorridor.sampleDealTitle,
          allowSelfCustodyOverride,
          quoteSnapshot: exactQuote,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Instant Demo lock failed.');
      }
      const nextTicket = data.ticket as SignedEscrowTicket;
      const nextReceipt = data.receipt as OnChainReceiptSummary;
      quoteGuardRef.current.cancelAll();
      setActiveTicket(nextTicket);
      setLockReceipt(nextReceipt);
      setCorridorId(nextTicket.payload.corridorId);
      setAmountInput(String(nextTicket.payload.agreedFiatAmount));
      setHorizonHours(nextTicket.payload.horizonHours);
      setDealTitle(nextTicket.payload.dealTitle);
      persistActiveEscrow(nextTicket, nextReceipt);
      applyLockResponseQuote(
        data.quoteSnapshot as CorridorLiveQuotePayload,
        Boolean(data.reusedStep1Quote),
        exactQuote
      );
      setQuoteLoading(false);
      setQuoteError(null);
      setScenarioShiftPct(0);
      setSettlementResult(null);
      setStep(2);
      scrollSheetIntoViewOnMobile();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not lock demo escrow.');
    } finally {
      actionInFlightRef.current = false;
      setActionLoading(false);
      setPendingAction(null);
    }
  }

  async function handleHeroQuickDemo() {
    if (actionInFlightRef.current) return;
    // Keep the user's selected corridor on red-light routes (Coins.ph / Luno) and prompt to switch to a personal wallet first
    if (activeCorridor.blocksDirectExchangeDeposit && !allowSelfCustodyOverride) {
      if (step !== 1) {
        setQuoteClockMs(Date.now());
        setActiveTicket(null);
        setLockReceipt(null);
        setSettlementResult(null);
        setScenarioShiftPct(0);
        setStep(1);
      }
      setHeroRedCorridorPrompt(true);
      setActionError(
        `Direct ${activeCorridor.exchangeName} transfers are blocked (${activeCorridor.badgeTitle}). Switch destination to Seller's Personal Solana Wallet first to run the ${activeCorridor.countryName} (${activeCorridor.fiatCode}) demo safely.`
      );
      requestAnimationFrame(() => {
        selfCustodySwitchBtnRef.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
        selfCustodySwitchBtnRef.current?.focus({ preventScroll: true });
      });
      return;
    }

    const targetCorridor = activeCorridor;
    const targetTitle = dealTitle || activeCorridor.sampleDealTitle;
    const targetOverride = allowSelfCustodyOverride;

    const isExactQuoteWithinReuseWindow =
      exactQuote !== null &&
      computeClientQuoteAgeMs({
        nowMs: Date.now(),
        clientReceivedAtMs: getQuoteClientReceivedAt(exactQuote),
        serverFetchedAtMs: exactQuote.fetchedAt,
      }) < STEP1_QUOTE_REUSE_WINDOW_MS;

    const hasReusableExactQuote =
      parsedAmount > 0 &&
      !localAmountError &&
      !quoteError &&
      exactQuote !== null &&
      isExactQuoteWithinReuseWindow &&
      !exactQuote.liquidityGuard?.exceedsHardCap &&
      exactQuote.breakdown.totalLockedUsdcMicro >= MIN_LOCK_USDC_MICRO;

    const hasLocallyValidTypedAmount =
      parsedAmount > 0 &&
      !localAmountError &&
      !(quoteError && quoteErrorIsValidation) &&
      !(
        exactQuote &&
        (exactQuote.liquidityGuard?.exceedsHardCap ||
          exactQuote.breakdown.totalLockedUsdcMicro < MIN_LOCK_USDC_MICRO)
      );

    const targetAmount =
      hasReusableExactQuote || hasLocallyValidTypedAmount
        ? parsedAmount
        : activeCorridor.defaultFiatAmount;

    if (targetAmount !== parsedAmount || localAmountError || quoteError) {
      setAmountInput(String(targetAmount));
      setQuoteError(null);
      setQuoteErrorIsValidation(false);
    }

    actionInFlightRef.current = true;
    setActionLoading(true);
    setPendingAction('lock');
    setHeroRedCorridorPrompt(false);
    setActionError(null);
    try {
      const res = await fetch('/api/escrow/demo-lock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          corridorId: targetCorridor.id,
          agreedFiatAmount: targetAmount,
          horizonHours,
          dealTitle: targetTitle,
          allowSelfCustodyOverride: targetOverride,
          quoteSnapshot: hasReusableExactQuote ? exactQuote : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Instant Demo lock failed.');
      }
      const nextTicket = data.ticket as SignedEscrowTicket;
      const nextReceipt = data.receipt as OnChainReceiptSummary;
      quoteGuardRef.current.cancelAll();
      setActiveTicket(nextTicket);
      setLockReceipt(nextReceipt);
      setCorridorId(nextTicket.payload.corridorId);
      setAmountInput(String(nextTicket.payload.agreedFiatAmount));
      setHorizonHours(nextTicket.payload.horizonHours);
      setDealTitle(nextTicket.payload.dealTitle);
      persistActiveEscrow(nextTicket, nextReceipt);
      applyLockResponseQuote(
        data.quoteSnapshot as CorridorLiveQuotePayload,
        Boolean(data.reusedStep1Quote),
        hasReusableExactQuote ? exactQuote : null
      );
      setQuoteLoading(false);
      setQuoteError(null);
      setScenarioShiftPct(0);
      setSettlementResult(null);
      setStep(2);
      scrollSheetIntoViewOnMobile();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Instant Demo lock failed.');
    } finally {
      actionInFlightRef.current = false;
      setActionLoading(false);
      setPendingAction(null);
    }
  }

  async function handleConnectedWalletLock() {
    if (actionInFlightRef.current) return;
    if (!connected || !publicKey) {
      setActionError('Please connect Phantom or Solflare first, or use Instant Live Demo.');
      return;
    }
    if (!canLockQuote || !exactQuote) {
      return;
    }
    const trimmedSeller = sellerWalletInput.trim();
    if (!trimmedSeller) {
      setActionError(
        'Please paste the Seller Solana recipient wallet address above (or click "Fill sample Seller address" to test).'
      );
      return;
    }
    if (publicKey.toBase58() === trimmedSeller) {
      setActionError(
        'Buyer and Seller wallet addresses must be distinct for a 2-of-3 escrow.'
      );
      return;
    }
    if (activeCorridor.blocksDirectExchangeDeposit && !allowSelfCustodyOverride) {
      setActionError(
        `Safety Intercept: ${activeCorridor.exchangeName} blocks direct Solana deposits. Switch to Seller's Personal Solana Wallet above first.`
      );
      return;
    }

    actionInFlightRef.current = true;
    setActionLoading(true);
    setPendingAction('lock');
    setHeroRedCorridorPrompt(false);
    setActionError(null);
    try {
      const res = await fetch('/api/escrow/wallet-lock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          buyerPubkey: publicKey.toBase58(),
          sellerPubkey: trimmedSeller,
          cluster,
          corridorId: exactQuote.corridor.id,
          agreedFiatAmount: exactQuote.agreedFiatAmount,
          horizonHours: exactQuote.horizonHours,
          dealTitle: dealTitle || activeCorridor.sampleDealTitle,
          allowSelfCustodyOverride,
          quoteSnapshot: exactQuote,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to build wallet escrow transaction.');
      }

      const signedTicket = data.ticket as SignedEscrowTicket;
      const requiredMicro = signedTicket.payload.totalLockedUsdcMicro;
      const requiredSolLamports =
        typeof data.requiredSolLamports === 'number' && data.requiredSolLamports > 0
          ? data.requiredSolLamports
          : 6_341_840;

      if (
        data.buyerUsdcBalanceMicro < requiredMicro ||
        data.buyerSolLamports < requiredSolLamports
      ) {
        throw new Error(
          `Your connected ${cluster} wallet holds ${(
            data.buyerUsdcBalanceMicro / 1_000_000
          ).toFixed(2)} USDC and ${(data.buyerSolLamports / 1e9).toFixed(
            4
          )} SOL (needs ${(requiredMicro / 1_000_000).toFixed(2)} USDC + ~${(
            requiredSolLamports / 1e9
          ).toFixed(
            4
          )} SOL for rent-exempt escrow accounts & fees). Click "Or run Instant Zero-Wallet Demo" below to preview the full escrow flow without spending wallet funds.`
        );
      }

      const txBytes = Uint8Array.from(atob(data.wireTransactionBase64 as string), (c) =>
        c.charCodeAt(0)
      );
      const vTx = VersionedTransaction.deserialize(txBytes);
      const signature = await signAndBroadcastWalletTx(vTx, connection);

      const provisionalReceipt: OnChainReceiptSummary = {
        executionMode: 'wallet_connected',
        cluster,
        signature,
        explorerUrl: `https://explorer.solana.com/tx/${signature}${
          cluster === 'devnet' ? '?cluster=devnet' : ''
        }`,
        slot: 0,
        unitsConsumed: 0,
        memoText:
          typeof data.memoText === 'string' && data.memoText
            ? data.memoText
            : `EXACTHOLD:LOCK|${signedTicket.payload.dealId}`,
        wireTransactionBase64: data.wireTransactionBase64 as string,
        programLogs: [`Broadcast via connected wallet (${shortenAddress(publicKey.toBase58())})`],
        verifiedState: {
          multisigThreshold: '2-of-3 SPL Multisig (Live Wallet)',
          vaultBalanceUsdcMicro: requiredMicro,
        },
      };
      // Persist immediately after sendRawTransaction returns signature so page reloads or RPC timeouts never lose the ticket!
      persistActiveEscrow(signedTicket, provisionalReceipt);
      setResumableWalletEscrow({ ticket: signedTicket, lockReceipt: provisionalReceipt });

      let lockConf: Awaited<ReturnType<Connection['confirmTransaction']>> | null = null;
      let lockConfirmed = false;
      let confirmErr: unknown = null;
      try {
        lockConf = await connection.confirmTransaction(
          {
            signature,
            blockhash: data.blockhash as string,
            lastValidBlockHeight: data.lastValidBlockHeight as number,
          },
          'confirmed'
        );
        lockConfirmed = true;
      } catch (err) {
        confirmErr = err;
        const sigStatus = await connection
          .getSignatureStatus(signature, { searchTransactionHistory: true })
          .catch(() => null);
        if (sigStatus?.value?.err) {
          clearPersistedEscrow();
          setResumableWalletEscrow(null);
          assertTransactionConfirmation(
            { value: { err: sigStatus.value.err } },
            'Escrow lock transaction'
          );
        }
        if (
          sigStatus?.value &&
          sigStatus.value.err === null &&
          (sigStatus.value.confirmationStatus === 'confirmed' ||
            sigStatus.value.confirmationStatus === 'finalized')
        ) {
          lockConfirmed = true;
        }
      }
      if (lockConf?.value?.err) {
        clearPersistedEscrow();
        setResumableWalletEscrow(null);
      }
      assertTransactionConfirmation(lockConf, 'Escrow lock transaction');
      if (!lockConfirmed) {
        const detail =
          confirmErr instanceof Error ? confirmErr.message : 'RPC confirmation timed out';
        throw new Error(
          `Transaction broadcast (${shortenAddress(
            signature,
            6
          )}), but on-chain confirmation did not complete (${detail}). Your escrow backup ticket is safely saved on this device — check Solana Explorer or click Resume Active Escrow above once confirmed.`
        );
      }

      const txDetails = await connection
        .getTransaction(signature, {
          commitment: 'confirmed',
          maxSupportedTransactionVersion: 0,
        })
        .catch(() => null);

      const nextReceipt: OnChainReceiptSummary = {
        ...provisionalReceipt,
        slot: txDetails?.slot ?? 0,
        unitsConsumed: txDetails?.meta?.computeUnitsConsumed ?? 0,
        programLogs:
          txDetails?.meta?.logMessages && txDetails.meta.logMessages.length > 0
            ? txDetails.meta.logMessages
            : [`Confirmed via connected wallet (${shortenAddress(publicKey.toBase58())})`],
      };
      quoteGuardRef.current.cancelAll();
      setActiveTicket(signedTicket);
      setResumableWalletEscrow(null);
      setConfirmLeaveWalletEscrow(false);
      setCorridorId(signedTicket.payload.corridorId);
      setAmountInput(String(signedTicket.payload.agreedFiatAmount));
      setHorizonHours(signedTicket.payload.horizonHours);
      setDealTitle(signedTicket.payload.dealTitle);
      applyLockResponseQuote(
        data.quoteSnapshot as CorridorLiveQuotePayload,
        Boolean(data.reusedStep1Quote),
        exactQuote
      );
      setQuoteLoading(false);
      setQuoteError(null);
      setScenarioShiftPct(0);
      setSettlementResult(null);
      setLockReceipt(nextReceipt);
      persistActiveEscrow(signedTicket, nextReceipt);
      setStep(2);
      scrollSheetIntoViewOnMobile();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Wallet transaction cancelled or failed.');
    } finally {
      actionInFlightRef.current = false;
      setActionLoading(false);
      setPendingAction(null);
    }
  }

  async function handleConfirmDeliveryAndRelease() {
    if (!activeTicket || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setActionLoading(true);
    setPendingAction('release');
    setActionError(null);

    try {
      if (activeTicket.payload.executionMode === 'wallet_connected') {
        if (!connected || !publicKey) {
          throw new Error('Reconnect Buyer wallet to co-sign 2-of-3 release.');
        }
        if (publicKey.toBase58() !== activeTicket.payload.buyerPubkey) {
          throw new Error(
            `Please switch wallet to the Buyer address (${shortenAddress(
              activeTicket.payload.buyerPubkey
            )}) that created this escrow.`
          );
        }
        const targetCluster = activeTicket.payload.cluster;
        if (cluster !== targetCluster) {
          setCluster(targetCluster);
        }
        const targetConn =
          cluster === targetCluster
            ? connection
            : new Connection(
                targetCluster === 'devnet'
                  ? DEFAULT_SOLANA_DEVNET_RPC
                  : DEFAULT_SOLANA_MAINNET_RPC,
                'confirmed'
              );

        const res = await fetch('/api/escrow/wallet-release', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: activeTicket }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Could not obtain Arbiter co-signature.');
        }
        const txBytes = Uint8Array.from(atob(data.wireTransactionBase64 as string), (c) =>
          c.charCodeAt(0)
        );
        const vTx = VersionedTransaction.deserialize(txBytes);
        const signature = await signAndBroadcastWalletTx(vTx, targetConn);
        const releaseConf = await targetConn.confirmTransaction(
          {
            signature,
            blockhash: data.blockhash as string,
            lastValidBlockHeight: data.lastValidBlockHeight as number,
          },
          'confirmed'
        );
        assertTransactionConfirmation(releaseConf, 'Delivery release transaction');

        const txDetails = await targetConn
          .getTransaction(signature, {
            commitment: 'confirmed',
            maxSupportedTransactionVersion: 0,
          })
          .catch(() => null);

        const split = data.split as EscrowSettlementSplit;
        clearPersistedEscrow();
        setResumableWalletEscrow(null);
        setConfirmLeaveWalletEscrow(false);
        setSettleReceiptOpen(false);
        setSettlementResult({
          resolution: 'release',
          split,
          liveSpotBidRate: data.liveSpotBidRate,
          settlementBidRate: data.settlementBidRate,
          isStressReplay: false,
          scenarioRateShiftPct: 0,
          settledAt: Date.now(),
          receipt: {
            executionMode: 'wallet_connected',
            cluster: targetCluster,
            signature,
            explorerUrl: `https://explorer.solana.com/tx/${signature}${
              targetCluster === 'devnet' ? '?cluster=devnet' : ''
            }`,
            slot: txDetails?.slot ?? 0,
            unitsConsumed: txDetails?.meta?.computeUnitsConsumed ?? 0,
            memoText: data.memoText,
            wireTransactionBase64: data.wireTransactionBase64,
            programLogs:
              txDetails?.meta?.logMessages && txDetails.meta.logMessages.length > 0
                ? txDetails.meta.logMessages
                : ['Co-signed 2-of-3 (Buyer + ExactHoldArbiter) and confirmed on-chain.'],
            verifiedState: {
              multisigThreshold: '2-of-3 Co-Signed',
              vaultBalanceUsdcMicro: 0,
              sellerBalanceUsdcMicro: split.sellerPayoutUsdcMicro,
              buyerBalanceUsdcMicro: split.buyerRefundUsdcMicro,
              vaultAccountClosed: true,
            },
          },
        });
        setStep(3);
        scrollSheetIntoViewOnMobile();
        return;
      }

      // Instant Demo Release (Devnet broadcast or Stateless Mainnet pre-flight simulation)
      const res = await fetch('/api/escrow/demo-release', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ticket: activeTicket,
          scenarioRateShiftPct: scenarioShiftPct,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Release settlement failed.');
      }
      clearPersistedEscrow({ preserveWalletConnected: true });
      setSettleReceiptOpen(false);
      setSettlementResult({
        resolution: 'release',
        ...(data as SettlementResultState),
      });
      setStep(3);
      scrollSheetIntoViewOnMobile();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Settlement failed.';
      if (/ticket signature verification failed|arbiter key does not match/i.test(msg)) {
        clearPersistedEscrow();
      }
      setActionError(msg);
    } finally {
      actionInFlightRef.current = false;
      setActionLoading(false);
      setPendingAction(null);
    }
  }

  async function handleNonDeliveryFullRefund() {
    if (!activeTicket || actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setActionLoading(true);
    setPendingAction('refund');
    setActionError(null);

    try {
      if (activeTicket.payload.executionMode === 'wallet_connected') {
        if (!connected || !publicKey) {
          throw new Error('Reconnect Buyer wallet to co-sign 2-of-3 non-delivery refund.');
        }
        if (publicKey.toBase58() !== activeTicket.payload.buyerPubkey) {
          throw new Error(
            `Please switch wallet to the Buyer address (${shortenAddress(
              activeTicket.payload.buyerPubkey
            )}) that created this escrow.`
          );
        }
        const targetCluster = activeTicket.payload.cluster;
        if (cluster !== targetCluster) {
          setCluster(targetCluster);
        }
        const targetConn =
          cluster === targetCluster
            ? connection
            : new Connection(
                targetCluster === 'devnet'
                  ? DEFAULT_SOLANA_DEVNET_RPC
                  : DEFAULT_SOLANA_MAINNET_RPC,
                'confirmed'
              );

        const res = await fetch('/api/escrow/wallet-refund', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket: activeTicket }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Could not obtain Arbiter refund co-signature.');
        }

        const txBytes = Uint8Array.from(atob(data.wireTransactionBase64 as string), (c) =>
          c.charCodeAt(0)
        );
        const vTx = VersionedTransaction.deserialize(txBytes);
        const signature = await signAndBroadcastWalletTx(vTx, targetConn);
        const refundConf = await targetConn.confirmTransaction(
          {
            signature,
            blockhash: data.blockhash as string,
            lastValidBlockHeight: data.lastValidBlockHeight as number,
          },
          'confirmed'
        );
        assertTransactionConfirmation(refundConf, 'Non-delivery refund transaction');

        const txDetails = await targetConn
          .getTransaction(signature, {
            commitment: 'confirmed',
            maxSupportedTransactionVersion: 0,
          })
          .catch(() => null);

        const split =
          (data.split as EscrowSettlementSplit | undefined) ??
          computeFullRefundSplit({
            agreedFiatAmount: activeTicket.payload.agreedFiatAmount,
            lockBidRate: activeTicket.payload.lockBidRate,
            baseUsdcMicro: activeTicket.payload.baseUsdcMicro,
            cushionUsdcMicro: activeTicket.payload.cushionUsdcMicro,
          });
        clearPersistedEscrow();
        setResumableWalletEscrow(null);
        setConfirmLeaveWalletEscrow(false);
        setSettleReceiptOpen(false);
        setSettlementResult({
          resolution: 'refund',
          split,
          liveSpotBidRate: activeTicket.payload.lockBidRate,
          settlementBidRate: activeTicket.payload.lockBidRate,
          isStressReplay: false,
          scenarioRateShiftPct: 0,
          expiresAtMs: data.expiresAtMs,
          settledAt: Date.now(),
          receipt: {
            executionMode: 'wallet_connected',
            cluster: targetCluster,
            signature,
            explorerUrl: `https://explorer.solana.com/tx/${signature}${
              targetCluster === 'devnet' ? '?cluster=devnet' : ''
            }`,
            slot: txDetails?.slot ?? 0,
            unitsConsumed: txDetails?.meta?.computeUnitsConsumed ?? 0,
            memoText: data.memoText,
            wireTransactionBase64: data.wireTransactionBase64,
            programLogs:
              txDetails?.meta?.logMessages && txDetails.meta.logMessages.length > 0
                ? txDetails.meta.logMessages
                : [
                    'Co-signed 2-of-3 non-delivery full refund (Buyer + ExactHoldArbiter) and confirmed on-chain.',
                  ],
            verifiedState: {
              multisigThreshold: '2-of-3 Co-Signed Refund',
              vaultBalanceUsdcMicro: 0,
              sellerBalanceUsdcMicro: 0,
              buyerBalanceUsdcMicro: split.buyerRefundUsdcMicro,
              vaultAccountClosed: true,
            },
          },
        });
        setStep(3);
        scrollSheetIntoViewOnMobile();
        return;
      }

      const res = await fetch('/api/escrow/demo-refund', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ticket: activeTicket,
          fastForwardExpiry: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Non-delivery full refund failed.');
      }
      clearPersistedEscrow({ preserveWalletConnected: true });
      setSettleReceiptOpen(false);
      setSettlementResult({
        resolution: 'refund',
        ...(data as SettlementResultState),
      });
      setStep(3);
      scrollSheetIntoViewOnMobile();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Non-delivery refund failed.';
      if (/ticket signature verification failed|arbiter key does not match/i.test(msg)) {
        clearPersistedEscrow();
      }
      setActionError(msg);
    } finally {
      actionInFlightRef.current = false;
      setActionLoading(false);
      setPendingAction(null);
    }
  }

  async function handleReplayDemoWithFreshDeal() {
    if (
      actionInFlightRef.current ||
      !activeTicket ||
      activeTicket.payload.executionMode === 'wallet_connected'
    ) {
      return;
    }
    actionInFlightRef.current = true;
    setActionLoading(true);
    setPendingAction('replay');
    setActionError(null);
    try {
      const res = await fetch('/api/escrow/demo-lock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          replayTicket: activeTicket,
          quoteSnapshot: quote,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Could not open a fresh demo deal for replay.');
      }
      const nextTicket = data.ticket as SignedEscrowTicket;
      const nextReceipt = data.receipt as OnChainReceiptSummary;
      quoteGuardRef.current.cancelAll();
      setActiveTicket(nextTicket);
      setLockReceipt(nextReceipt);
      persistActiveEscrow(nextTicket, nextReceipt);
      if (data.quoteSnapshot) {
        applyLockResponseQuote(data.quoteSnapshot as CorridorLiveQuotePayload, true, quote);
      }
      setLockReceiptOpen(false);
      setSettleReceiptOpen(false);
      setScenarioShiftPct(0);
      setSettlementResult(null);
      setStep(2);
      scrollSheetIntoViewOnMobile();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Could not open a fresh demo deal for replay.'
      );
    } finally {
      actionInFlightRef.current = false;
      setActionLoading(false);
      setPendingAction(null);
    }
  }

  function forceResetNewDeal() {
    const isLeavingWalletEscrow = activeTicket?.payload.executionMode === 'wallet_connected';
    if (step === 2 && activeTicket && lockReceipt && isLeavingWalletEscrow) {
      archiveWalletEscrow(activeTicket, lockReceipt);
    }
    if (isLeavingWalletEscrow) {
      clearPersistedEscrow();
      setResumableWalletEscrow(null);
    } else {
      clearPersistedEscrow({ preserveWalletConnected: true });
    }
    setConfirmLeaveWalletEscrow(false);
    setHeroRedCorridorPrompt(false);
    setQuoteClockMs(Date.now());
    setStep(1);
    setActiveTicket(null);
    setLockReceipt(null);
    setSettlementResult(null);
    setScenarioShiftPct(0);
    setActionError(null);
  }

  function handleResetNewDeal() {
    if (step === 2 && activeTicket?.payload.executionMode === 'wallet_connected') {
      setConfirmLeaveWalletEscrow(true);
      scrollSheetIntoViewOnMobile();
      return;
    }
    forceResetNewDeal();
  }

  const isRedBlockedWithoutOverride =
    activeCorridor.blocksDirectExchangeDeposit && !allowSelfCustodyOverride;

  const step1LockDisabledLabel = useMemo(
    () =>
      resolveStep1LockDisabledLabel({
        fiatCode: activeCorridor.fiatCode,
        parsedFiatInput,
        effectiveQuoteError,
        hasLocalAmountError: Boolean(localAmountError),
        quoteErrorIsValidation,
      }),
    [
      activeCorridor.fiatCode,
      parsedFiatInput,
      effectiveQuoteError,
      localAmountError,
      quoteErrorIsValidation,
    ]
  );

  const activeExecutionMode =
    step === 3 && settlementResult
      ? settlementResult.receipt.executionMode
      : step === 2 && activeTicket
      ? activeTicket.payload.executionMode
      : null;
  const isSimulatedActive = activeExecutionMode === 'mainnet_bpf_verified';
  const isRefundOutcome = settlementResult?.resolution === 'refund';

  return (
    <div className="min-h-[100dvh] flex flex-col">
      {/* Crisp Daylight Navigation Header (68px height, single-line desktop & mobile, 320px safe) */}
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md">
        <div className="mx-auto flex h-[68px] max-w-6xl items-center justify-between gap-2 px-3 sm:gap-3 sm:px-6">
          <button
            type="button"
            onClick={handleResetNewDeal}
            className="tactile-btn flex shrink-0 items-center gap-2 text-left sm:gap-2.5"
          >
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-brand-600 text-white shadow-sm sm:h-9 sm:w-9">
              <ShieldCheck size={20} weight="fill" className="shrink-0" />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-base font-bold tracking-tight text-slate-900 sm:text-lg">
                  ExactHold
                </span>
                <span className="hidden rounded-full bg-brand-50 px-2 py-0.5 text-[11px] font-semibold text-brand-800 sm:inline-block">
                  Local-Currency Escrow
                </span>
              </div>
              <p className="hidden text-[11px] text-slate-500 md:block">
                Protected Local-Currency Payments · Unused Rate Cushion Refunded
              </p>
            </div>
          </button>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {activeExecutionMode === 'mainnet_bpf_verified' ? (
              <span
                data-testid="header-execution-mode"
                className="hidden min-[360px]:inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900 sm:px-2.5 sm:py-1 sm:text-[11px]"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500 sm:h-2 sm:w-2" />
                <span className="hidden sm:inline">Simulated · Solana Mainnet (No Funds Moved)</span>
                <span className="sm:hidden">Mainnet Sim</span>
              </span>
            ) : activeExecutionMode === 'devnet_live_broadcast' ? (
              <span
                data-testid="header-execution-mode"
                className="hidden min-[360px]:inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-900 sm:px-2.5 sm:py-1 sm:text-[11px]"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 sm:h-2 sm:w-2" />
                <span className="hidden sm:inline">Live Demo · Solana Devnet</span>
                <span className="sm:hidden">Devnet Live</span>
              </span>
            ) : activeExecutionMode === 'wallet_connected' && activeTicket ? (
              <span
                data-testid="header-execution-mode"
                className="hidden min-[360px]:inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-900 sm:px-2.5 sm:py-1 sm:text-[11px]"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 sm:h-2 sm:w-2" />
                <span className="hidden sm:inline">
                  Live Wallet ·{' '}
                  {activeTicket.payload.cluster === 'devnet' ? 'Solana Devnet' : 'Solana Mainnet'}
                </span>
                <span className="sm:hidden">
                  {activeTicket.payload.cluster === 'devnet' ? 'Devnet' : 'Mainnet'}
                </span>
              </span>
            ) : connected && publicKey ? (
              <span
                data-testid="header-execution-mode"
                className="hidden items-center gap-1.5 whitespace-nowrap rounded-full border border-slate-200 bg-slate-100 px-2.5 py-1 text-[11px] font-semibold text-slate-700 sm:inline-flex"
              >
                <span className="h-2 w-2 shrink-0 rounded-full bg-brand-600" />
                <span>Wallet · {cluster === 'devnet' ? 'Devnet' : 'Mainnet'}</span>
              </span>
            ) : null}

            <div className="exacthold-wallet-wrap shrink-0">
              <WalletMultiButtonDynamic />
            </div>
          </div>
        </div>
      </header>

      {/* Main Split Consumer Workspace */}
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 lg:py-10">
        <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-12 lg:gap-10">
          {/* Left Column: Plain-English Value Prop & How It Works */}
          <div className="space-y-6 lg:col-span-5 lg:sticky lg:top-24">
            {/* Strict 4-Element Hero Stack */}
            <div className="space-y-4">
              <div className="inline-flex items-center gap-1.5 rounded-full border border-brand-200 bg-brand-50 px-3 py-1 text-xs font-semibold text-brand-800">
                <Sparkle size={13} weight="fill" className="shrink-0 text-brand-600" />
                <span>Everyday Freelance, Deposit &amp; Secondhand Protection</span>
              </div>

              <h1 className="text-3xl font-bold tracking-tight text-slate-900 sm:text-4xl lg:text-[42px] lg:leading-[1.08]">
                Agree in local currency. Pay only when delivered.
              </h1>

              <p className="max-w-[46ch] text-base leading-relaxed text-slate-600">
                Lock exact cash-out value on Solana. When delivered, the seller gets paid in full
                and unused currency cushion returns to you.
              </p>

              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() =>
                    step === 2
                      ? void handleConfirmDeliveryAndRelease()
                      : void handleHeroQuickDemo()
                  }
                  className="tactile-btn inline-flex items-center gap-2 rounded-full bg-brand-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-brand-700 disabled:opacity-60"
                >
                  <Lightning size={16} weight="fill" className="shrink-0" />
                  <span>
                    {step === 2
                      ? isSimulatedActive
                        ? 'Simulate Delivery Release'
                        : 'Confirm Delivery & Release Now'
                      : 'Try Instant Live Demo'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => copyText('deal-link', getShareableDealUrl())}
                  className="tactile-btn inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:border-slate-400 hover:bg-slate-50"
                >
                  {copiedKey === 'deal-link' ? (
                    <>
                      <Check size={15} weight="bold" className="shrink-0 text-brand-600" />
                      <span className="text-brand-700">Deal Link Copied</span>
                    </>
                  ) : (
                    <>
                      <LinkSimple size={15} weight="bold" className="shrink-0" />
                      <span>Copy Deal Link</span>
                    </>
                  )}
                </button>
              </div>

              {step === 1 && isRedBlockedWithoutOverride && heroRedCorridorPrompt && (
                <div
                  role="alert"
                  data-testid="hero-red-corridor-prompt"
                  className="rounded-2xl border border-rose-300 bg-rose-50/95 p-3.5 text-xs leading-relaxed text-rose-900 shadow-sm"
                >
                  <p className="font-medium">
                    Direct <strong>{activeCorridor.exchangeName}</strong> deposits are blocked (
                    {activeCorridor.badgeTitle}). Switch destination to the seller&apos;s personal
                    Solana wallet first to run the {activeCorridor.countryName} (
                    {activeCorridor.fiatCode}) demo safely.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setAllowSelfCustodyOverride(true);
                      setHeroRedCorridorPrompt(false);
                      setActionError(null);
                    }}
                    className="tactile-btn mt-2 inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800"
                  >
                    <Wallet size={14} weight="bold" className="shrink-0" />
                    <span>Switch to Seller&apos;s Personal Solana Wallet (Safe)</span>
                  </button>
                </div>
              )}
            </div>

            {/* 3-Step Plain-English Explainer Card */}
            <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-card">
              <h2 className="text-sm font-bold text-slate-900">
                Why ordinary USDC transfers shortchange people
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-600">
                Over a 7-day project, currencies like BRL, MXN, or ZAR routinely swing 4%–7%, and
                sending the wrong token to a local exchange can freeze or burn the payout.
              </p>

              <ol className="mt-4 space-y-3.5 border-t border-slate-100 pt-4">
                <li className="flex items-start gap-3">
                  <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-100 text-xs font-bold text-brand-800">
                    1
                  </span>
                  <div className="text-xs leading-relaxed text-slate-600">
                    <strong className="font-semibold text-slate-900">
                      Check the seller&apos;s local cash-out corridor:
                    </strong>{' '}
                    Automatically blocks unsupported networks (like Solana USDT on Bitso or
                    Coins.ph direct-transfer restrictions) before a cent moves.
                  </div>
                </li>
                <li className="flex items-start gap-3">
                  <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-100 text-xs font-bold text-brand-800">
                    2
                  </span>
                  <div className="text-xs leading-relaxed text-slate-600">
                    <strong className="font-semibold text-slate-900">
                      Lock with a refundable exchange-rate cushion:
                    </strong>{' '}
                    Prices against the real local exchange cash-out bid plus a 30-day rate cushion
                    (covering 19 of 20 historical currency swings) inside a protected 3-key vault.
                  </div>
                </li>
                <li className="flex items-start gap-3">
                  <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-100 text-xs font-bold text-brand-800">
                    3
                  </span>
                  <div className="text-xs leading-relaxed text-slate-600">
                    <strong className="font-semibold text-slate-900">
                      Exact payout on delivery — or 100% refund if undelivered:
                    </strong>{' '}
                    When delivered, the seller gets their exact local amount and unused cushion
                    returns to you. If undelivered after the protection window, 100% refunds to you.
                  </div>
                </li>
              </ol>
            </div>

            {/* Visible CoinGecko Attribution + KIT.md Independent Math Notice */}
            <div className="space-y-2.5 rounded-2xl border border-slate-200/90 bg-white/80 p-4">
              <CoinGeckoBadge includeGeckoTerminal />
              <ExactHoldMethodologyDisclaimer />
            </div>
          </div>

          {/* Right Column: Interactive 3-Step Payment Protection Sheet */}
          <div ref={sheetContainerRef} className="scroll-mt-20 lg:col-span-7">
            <div className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sheet">
              {/* Top Step Bar (zero mobile truncation, adapts honestly to Simulated vs Live mode) */}
              <div className="border-b border-slate-100 bg-slate-50/70 px-3 py-3 sm:px-7 sm:py-4">
                <div className="grid grid-cols-3 gap-1.5 sm:gap-2">
                  {[
                    { num: 1, label: 'Agree & Check' },
                    {
                      num: 2,
                      label: isSimulatedActive ? 'Simulated Lock' : 'Escrow Locked',
                    },
                    {
                      num: 3,
                      label: isSimulatedActive
                        ? isRefundOutcome
                          ? 'Simulated Refund'
                          : 'Simulated Split'
                        : isRefundOutcome
                        ? 'Full Refund'
                        : 'Split & Refund',
                    },
                  ].map((item) => {
                    const isActive = step === item.num;
                    const isDone = step > item.num;
                    return (
                      <div
                        key={item.num}
                        data-testid={`step-pill-${item.num}`}
                        className={`flex flex-col items-center justify-center gap-1 rounded-xl px-1.5 py-2 text-center text-[11px] font-semibold leading-tight transition-colors sm:flex-row sm:justify-start sm:gap-2 sm:px-3 sm:text-left sm:text-xs ${
                          isActive
                            ? 'bg-brand-600 text-white shadow-sm'
                            : isDone
                            ? 'bg-brand-50 text-brand-800'
                            : 'border border-slate-200/70 bg-white text-slate-400'
                        }`}
                      >
                        {isDone ? (
                          <CheckCircle size={15} weight="fill" className="shrink-0 text-brand-600" />
                        ) : (
                          <span
                            className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] font-bold ${
                              isActive
                                ? 'bg-white text-brand-700'
                                : 'bg-slate-100 text-slate-500'
                            }`}
                          >
                            {item.num}
                          </span>
                        )}
                        <span className="break-words">{item.label}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* STEP 1: BUILD PROTECTED LOCAL-CURRENCY DEAL */}
              {step === 1 && (
                <div className="space-y-6 p-5 sm:p-7">
                  {/* Active Wallet Escrow Resume Banner (shown when URL query params kept Step 1 open while a real wallet escrow is saved) */}
                  {resumableWalletEscrow && (
                    <div
                      data-testid="resume-wallet-escrow-banner"
                      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-300 bg-emerald-50/90 px-4 py-3 text-xs text-emerald-950"
                    >
                      <div className="flex items-start gap-2.5">
                        <Vault
                          size={18}
                          weight="fill"
                          className="mt-0.5 shrink-0 text-emerald-700"
                        />
                        <div>
                          <div className="font-bold">
                            Active Locked Wallet Escrow Found (
                            {(
                              resumableWalletEscrow.ticket.payload.totalLockedUsdcMicro /
                              1_000_000
                            ).toFixed(2)}{' '}
                            USDC · {resumableWalletEscrow.ticket.payload.dealTitle})
                          </div>
                          <p className="mt-0.5 text-emerald-900/90">
                            Your {resumableWalletEscrow.ticket.payload.cluster} escrow vault is
                            still safely stored on this device while you view this shared deal link.
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          persistActiveEscrow(
                            resumableWalletEscrow.ticket,
                            resumableWalletEscrow.lockReceipt
                          );
                          activateEscrowView(resumableWalletEscrow);
                        }}
                        className="tactile-btn shrink-0 rounded-xl bg-brand-600 px-3.5 py-2 text-xs font-bold text-white shadow-sm hover:bg-brand-700"
                      >
                        Resume Active Escrow
                      </button>
                    </div>
                  )}
                  {/* Deal Description + Presets */}
                  <div>
                    <label
                      htmlFor="deal-title-input"
                      className="block text-xs font-semibold text-slate-700"
                    >
                      What is this payment for?
                    </label>
                    <input
                      id="deal-title-input"
                      type="text"
                      disabled={actionLoading}
                      value={dealTitle}
                      onChange={(e) => setDealTitle(e.target.value)}
                      placeholder="e.g. Wedding Video Edit, Security Deposit, Used Camera..."
                      className="mt-2 w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm font-medium text-slate-900 placeholder:text-slate-400 focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-100 disabled:opacity-60"
                    />
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {[
                        'Wedding Video Edit',
                        'Apartment Security Deposit',
                        'Shopify Storefront Build',
                        'Used MacBook Pro Sale',
                      ].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          disabled={actionLoading}
                          onClick={() => setDealTitle(preset)}
                          className={`tactile-btn rounded-full border px-2.5 py-1 text-xs font-medium disabled:opacity-50 ${
                            dealTitle === preset
                              ? 'border-brand-600 bg-brand-50 text-brand-800'
                              : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-slate-300'
                          }`}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Six-Country Seller Cash-Out Corridor Selector */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-700">
                        Seller&apos;s Country &amp; Cash-Out Corridor
                      </span>
                      <span className="text-xs text-slate-500">
                        6 countries verified (2026-12 rules)
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                      {COUNTRY_TABS.map((c) => {
                        const selected = activeCorridor.countryCode === c.countryCode;
                        const sampleCorridor = getCorridorById(c.defaultCorridorId);
                        const dotColor =
                          sampleCorridor.safetyLevel === 'green'
                            ? 'bg-emerald-500'
                            : sampleCorridor.safetyLevel === 'amber'
                            ? 'bg-amber-500'
                            : 'bg-rose-500';
                        return (
                          <button
                            key={c.countryCode}
                            type="button"
                            disabled={actionLoading}
                            onClick={() => handleSelectCountry(c.countryCode)}
                            className={`tactile-btn flex items-center justify-between rounded-xl border px-3 py-2.5 text-left disabled:opacity-60 ${
                              selected
                                ? 'border-brand-600 bg-brand-50/70 ring-1 ring-brand-600'
                                : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/60'
                            }`}
                          >
                            <div>
                              <div className="flex items-center gap-1.5">
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700">
                                  {c.countryCode}
                                </span>
                                <span className="text-sm font-semibold text-slate-900">
                                  {c.countryName}
                                </span>
                              </div>
                              <div className="mt-0.5 text-xs text-slate-500">{c.fiatCode}</div>
                            </div>
                            <span
                              className={`h-2.5 w-2.5 shrink-0 rounded-full ${dotColor}`}
                              title={`Corridor safety: ${sampleCorridor.safetyLevel}`}
                            />
                          </button>
                        );
                      })}
                    </div>

                    {/* Brazil Dual-Exchange Venue Switcher (Foxbit vs Binance Brazil) */}
                    {activeCorridor.countryCode === 'BR' && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <span className="text-xs font-medium text-slate-500">
                          Brazilian Pix Venue:
                        </span>
                        {EXCHANGE_CORRIDORS.filter((x) => x.countryCode === 'BR').map((venue) => (
                          <button
                            key={venue.id}
                            type="button"
                            disabled={actionLoading}
                            onClick={() => handleSelectBrazilVenue(venue.id)}
                            className={`tactile-btn rounded-full border px-3 py-1 text-xs font-semibold disabled:opacity-60 ${
                              corridorId === venue.id
                                ? 'border-slate-900 bg-slate-900 text-white'
                                : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                            }`}
                          >
                            {venue.exchangeName}
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Embedded Corridor Compliance & Anti-Loss Safety Passport */}
                    <div
                      className={`rounded-2xl border p-4 ${
                        activeCorridor.safetyLevel === 'green'
                          ? 'border-emerald-200 bg-emerald-50/60'
                          : activeCorridor.safetyLevel === 'amber'
                          ? 'border-amber-200 bg-amber-50/70'
                          : allowSelfCustodyOverride
                          ? 'border-emerald-300 bg-emerald-50/60'
                          : 'border-rose-300 bg-rose-50/85'
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex items-center gap-2">
                          {activeCorridor.safetyLevel === 'red' && !allowSelfCustodyOverride ? (
                            <ShieldWarning size={20} weight="fill" className="shrink-0 text-rose-600" />
                          ) : activeCorridor.safetyLevel === 'amber' ? (
                            <Warning size={20} weight="fill" className="shrink-0 text-amber-600" />
                          ) : (
                            <ShieldCheck size={20} weight="fill" className="shrink-0 text-emerald-600" />
                          )}
                          <span className="text-sm font-bold text-slate-900">
                            {allowSelfCustodyOverride
                              ? `Safe Override Active · Seller Personal Solana Wallet (${activeCorridor.fiatCode} Protected)`
                              : `${activeCorridor.exchangeName} · ${activeCorridor.badgeTitle}`}
                          </span>
                        </div>
                        <span className="rounded-full bg-white/90 px-2.5 py-0.5 text-[11px] font-semibold text-slate-700">
                          Bank rail: {activeCorridor.bankRailName}
                        </span>
                      </div>

                      <p className="mt-2 text-xs leading-relaxed text-slate-700">
                        {allowSelfCustodyOverride && activeCorridor.safeSelfCustodyRemedy
                          ? activeCorridor.safeSelfCustodyRemedy
                          : activeCorridor.plainSummary}
                      </p>

                      {activeCorridor.blocksDirectExchangeDeposit && (
                        <div className="mt-3">
                          {!allowSelfCustodyOverride ? (
                            <button
                              ref={selfCustodySwitchBtnRef}
                              type="button"
                              disabled={actionLoading}
                              onClick={() => {
                                setAllowSelfCustodyOverride(true);
                                setHeroRedCorridorPrompt(false);
                                setActionError(null);
                              }}
                              className="tactile-btn inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
                            >
                              <Wallet size={15} weight="bold" className="shrink-0" />
                              <span>
                                Switch destination to Seller&apos;s Personal Solana Wallet (Safe)
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={actionLoading}
                              onClick={() => {
                                setAllowSelfCustodyOverride(false);
                                setHeroRedCorridorPrompt(false);
                                setActionError(null);
                              }}
                              className="text-xs font-semibold text-slate-600 underline hover:text-slate-900 disabled:opacity-60"
                            >
                              Undo self-custody switch
                            </button>
                          )}
                        </div>
                      )}

                      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-black/5 pt-2.5">
                        <span className="text-[11px] font-semibold text-slate-500">
                          Official source:
                        </span>
                        {activeCorridor.citations.map((cit) => (
                          <a
                            key={cit.url}
                            href={cit.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded-full border border-black/10 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-700 hover:border-brand-600 hover:text-brand-700"
                          >
                            <span>{cit.label}</span>
                            <ArrowSquareOut size={11} className="shrink-0" />
                          </a>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Wise-Style Local Currency Amount Input + Delivery Window */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-12">
                    <div className="sm:col-span-8">
                      <label
                        htmlFor="fiat-amount-input"
                        className="block text-xs font-semibold text-slate-700"
                      >
                        Seller receives exact local cash-out
                      </label>
                      <div className="mt-2 flex items-center rounded-2xl border border-slate-300 bg-white px-4 py-3 focus-within:border-brand-600 focus-within:ring-2 focus-within:ring-brand-100">
                        <span className="mr-2 shrink-0 font-mono text-lg font-bold text-slate-400">
                          {activeCorridor.fiatSymbol}
                        </span>
                        <input
                          id="fiat-amount-input"
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          disabled={actionLoading}
                          value={amountInput}
                          onChange={(e) => setAmountInput(e.target.value)}
                          className="w-full bg-transparent font-mono text-2xl font-bold text-slate-900 tabular-nums focus:outline-none disabled:opacity-60"
                        />
                        <span className="ml-2 shrink-0 rounded-lg bg-slate-100 px-2.5 py-1 font-mono text-xs font-bold text-slate-700">
                          {activeCorridor.fiatCode}
                        </span>
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <span className="text-xs text-slate-500">Quick amounts:</span>
                        {activeCorridor.presetAmounts.map((amt) => (
                          <button
                            key={amt}
                            type="button"
                            disabled={actionLoading}
                            onClick={() => setAmountInput(String(amt))}
                            className="tactile-btn rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 font-mono text-xs font-semibold text-slate-700 hover:border-brand-500 disabled:opacity-60"
                          >
                            {activeCorridor.fiatSymbol} {amt.toLocaleString('en-US')}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="sm:col-span-4">
                      <span className="block text-xs font-semibold text-slate-700">
                        Protection window
                      </span>
                      <div className="mt-2 grid grid-cols-3 gap-1.5 sm:grid-cols-1">
                        {[
                          { h: 24, label: '24 hours' },
                          { h: 72, label: '3 days' },
                          { h: 168, label: '7 days' },
                        ].map((opt) => (
                          <button
                            key={opt.h}
                            type="button"
                            disabled={actionLoading}
                            onClick={() => setHorizonHours(opt.h)}
                            className={`tactile-btn rounded-xl border px-3 py-2 text-xs font-semibold disabled:opacity-60 ${
                              horizonHours === opt.h
                                ? 'border-brand-600 bg-brand-50 text-brand-800'
                                : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Plain-English Protected Lock Summary Card */}
                  <div className="rounded-2xl border border-slate-200 bg-slate-50/80 p-4 sm:p-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-700">
                        Protected Payment Summary (Digital Dollars · USDC)
                      </span>
                      {isQuoteRefreshing ? (
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-500">
                          <ArrowsClockwise size={13} className="shrink-0 animate-spin" />
                          Updating live rate…
                        </span>
                      ) : exactQuote ? (
                        <span className="font-mono text-xs text-slate-500">
                          1 USDC = {exactQuote.corridor.fiatSymbol}{' '}
                          {formatFiatRate(
                            exactQuote.exchangeQuote.effectiveBidFiatPerUsdc,
                            exactQuote.corridor.fiatDecimals
                          )}{' '}
                          (
                          {exactQuote.exchangeQuote.usedReferenceFallback
                            ? `CoinGecko ${exactQuote.corridor.fiatCode} reference mid-rate`
                            : `${exactQuote.exchangeQuote.pairLabel} bid`}
                          )
                        </span>
                      ) : null}
                    </div>

                    {exactQuote &&
                      !isQuoteRefreshing &&
                      exactQuote.exchangeQuote.usedReferenceFallback && (
                        <div
                          data-testid="reference-fallback-note"
                          className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs leading-relaxed text-amber-950"
                        >
                          <Info
                            size={15}
                            weight="fill"
                            className="mt-0.5 shrink-0 text-amber-600"
                          />
                          <span>
                            <strong>CoinGecko {exactQuote.corridor.fiatCode} reference mid-rate (venue feed stale):</strong>{' '}
                            {exactQuote.exchangeQuote.exchangeName} spot orderbook tickers are
                            currently marked stale on CoinGecko, so this quote uses CoinGecko&apos;s
                            live USDC/{exactQuote.corridor.fiatCode} reference mid-rate with a{' '}
                            {exactQuote.exchangeQuote.spreadPct.toFixed(2)}% conversion buffer.
                          </span>
                        </div>
                      )}

                    {exactQuote &&
                      !isQuoteRefreshing &&
                      exactQuote.exchangeQuote.baseSymbol === 'USDT' && (
                        <div
                          data-testid="usdt-quote-usdc-lock-note"
                          className="mt-2.5 flex items-start gap-2 rounded-xl border border-sky-200 bg-sky-50/80 px-3 py-2 text-xs leading-relaxed text-sky-950"
                        >
                          <Info size={15} weight="fill" className="mt-0.5 shrink-0 text-sky-600" />
                          <span>
                            <strong>
                              Why quoted from {exactQuote.exchangeQuote.pairLabel} yet locked in
                              USDC?
                            </strong>{' '}
                            {exactQuote.exchangeQuote.exchangeName}&apos;s deepest local orderbook
                            quotes {exactQuote.exchangeQuote.pairLabel}. ExactHold converts that
                            rate via live CoinGecko USDC/USDT parity (
                            <span className="font-mono font-semibold">
                              1 USDC ={' '}
                              {(
                                exactQuote.referencePrices.usdcUsd /
                                Math.max(0.0001, exactQuote.referencePrices.usdtUsd)
                              ).toFixed(4)}{' '}
                              USDT
                            </span>
                            ) and locks <strong>USDC on Solana</strong>{' '}
                            {exactQuote.corridor.blocksDirectExchangeDeposit
                              ? `for safe payout to the seller's personal Solana wallet (since ${exactQuote.corridor.exchangeName} does not support direct Solana USDC or USDT deposits).`
                              : 'so recipients never lose money to unsupported Solana USDT deposits.'}
                          </span>
                        </div>
                      )}

                    {exactQuote &&
                      !isQuoteRefreshing &&
                      exactQuote.liquidityGuard?.hasSlippageWarning &&
                      exactQuote.liquidityGuard.warningMessage && (
                        <div
                          data-testid="orderbook-slippage-warning"
                          className="mt-2.5 flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50/90 px-3 py-2 text-xs leading-relaxed text-amber-950"
                        >
                          <Warning
                            size={15}
                            weight="fill"
                            className="mt-0.5 shrink-0 text-amber-600"
                          />
                          <span>{exactQuote.liquidityGuard.warningMessage}</span>
                        </div>
                      )}

                    {effectiveQuoteError && !isQuoteRefreshing && (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-medium text-rose-800">
                        <span>{effectiveQuoteError}</span>
                        {!localAmountError && quoteError && !quoteErrorIsValidation && (
                          <button
                            type="button"
                            onClick={() => void fetchQuote(corridorId, parsedAmount, horizonHours)}
                            className="shrink-0 rounded-lg border border-rose-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-rose-800 hover:bg-rose-100"
                          >
                            Retry quote
                          </button>
                        )}
                      </div>
                    )}

                    {parsedAmount <= 0 ? (
                      <p className="mt-3 text-xs text-slate-500">
                        Enter a local-currency amount greater than zero above to calculate your live
                        USDC lock and refundable FX cushion.
                      </p>
                    ) : exactQuote && step1DisplayUsdc && !isQuoteRefreshing ? (
                      <div className="mt-3 space-y-2.5">
                        <div className="flex items-center justify-between gap-3 text-sm text-slate-700">
                          <span>
                            {exactQuote.exchangeQuote.usedReferenceFallback
                              ? `Seller's payout at CoinGecko ${exactQuote.corridor.fiatCode} reference mid-rate (venue feed stale)`
                              : `Seller's payout at today's live ${exactQuote.exchangeQuote.exchangeName} bid`}
                          </span>
                          <span className="shrink-0 whitespace-nowrap font-mono font-semibold text-slate-900 tabular-nums">
                            {step1DisplayUsdc.partA} USDC
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-3 text-sm text-slate-700">
                          <div>
                            <span>
                              Refundable rate cushion (+
                              {exactQuote.breakdown.cushionPct.toFixed(2)}% max cap)
                            </span>
                            <span className="ml-1.5 inline-block rounded-full bg-brand-100 px-2 py-0.5 text-[10px] font-bold text-brand-800">
                              Unused portion auto-returns to you
                            </span>
                          </div>
                          <span className="shrink-0 whitespace-nowrap font-mono font-semibold text-brand-700 tabular-nums">
                            +{step1DisplayUsdc.partB} USDC
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-3 border-t border-slate-200 pt-3">
                          <div>
                            <div className="text-sm font-bold text-slate-900">
                              Total locked safely today
                            </div>
                            <div className="text-xs text-slate-500">
                              Guarantees{' '}
                              {formatLocalFiat(exactQuote.agreedFiatAmount, exactQuote.corridor)}{' '}
                              down to {exactQuote.corridor.fiatSymbol}{' '}
                              {formatFiatRate(
                                exactQuote.breakdown.protectedFloorRate,
                                exactQuote.corridor.fiatDecimals
                              )}
                              /USDC
                            </div>
                          </div>
                          <div className="shrink-0 whitespace-nowrap text-right">
                            <div className="font-mono text-2xl font-bold text-slate-900 tabular-nums">
                              {step1DisplayUsdc.total}{' '}
                              <span className="text-sm font-semibold text-slate-500">USDC</span>
                            </div>
                          </div>
                        </div>
                      </div>
                    ) : isQuoteRefreshing ? (
                      <div className="mt-3 animate-pulse space-y-2.5">
                        <div className="h-4 w-2/3 rounded bg-slate-200" />
                        <div className="h-4 w-3/4 rounded bg-slate-200" />
                        <div className="h-7 w-1/2 rounded bg-slate-200" />
                      </div>
                    ) : null}
                  </div>

                  {/* Connected Wallet Seller Address & Cluster Selector (only shown when real wallet connected) */}
                  {connected && publicKey && (
                    <div className="space-y-3 rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700">
                          Connected Wallet Network
                        </span>
                        <div
                          className="inline-flex items-center rounded-full border border-slate-200 bg-white p-0.5 text-xs font-semibold"
                          role="group"
                          aria-label="Solana wallet network"
                        >
                          <button
                            type="button"
                            onClick={() => setCluster('devnet')}
                            className={`rounded-full px-2.5 py-1 transition-colors ${
                              cluster === 'devnet'
                                ? 'bg-slate-900 text-white shadow-sm'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            Devnet
                          </button>
                          <button
                            type="button"
                            disabled={!mainnetWalletEnabled}
                            title={
                              mainnetWalletEnabled
                                ? 'Switch connected wallet to Solana Mainnet'
                                : 'Mainnet live-wallet mode requires EXACTHOLD_HMAC_SECRET on the server'
                            }
                            onClick={() => {
                              if (mainnetWalletEnabled) {
                                setCluster('mainnet-beta');
                              }
                            }}
                            className={`rounded-full px-2.5 py-1 transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                              cluster === 'mainnet-beta'
                                ? 'bg-slate-900 text-white shadow-sm'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            Mainnet
                          </button>
                        </div>
                      </div>

                      {!mainnetWalletEnabled && (
                        <p className="text-[11px] text-amber-800">
                          Mainnet live-wallet mode is disabled on this deployment because{' '}
                          <code className="font-mono">EXACTHOLD_HMAC_SECRET</code> is not
                          configured. Devnet wallet &amp; Instant Demo remain active.
                        </p>
                      )}

                      <div>
                        <div className="flex items-center justify-between">
                          <label
                            htmlFor="seller-wallet-input"
                            className="text-xs font-bold uppercase tracking-wider text-slate-600"
                          >
                            Seller Solana Recipient Address
                          </label>
                          <button
                            type="button"
                            onClick={() => setSellerWalletInput(DEMO_SELLER_DEFAULT_PUBKEY)}
                            className="text-xs font-semibold text-brand-700 hover:underline"
                          >
                            Fill sample Seller address
                          </button>
                        </div>
                        <input
                          id="seller-wallet-input"
                          type="text"
                          value={sellerWalletInput}
                          onChange={(e) => setSellerWalletInput(e.target.value)}
                          placeholder="Paste Seller's Solana wallet address..."
                          className="mt-1.5 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-brand-600 focus:outline-none"
                        />
                      </div>
                    </div>
                  )}

                  {actionError && (
                    <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-medium leading-relaxed text-rose-800">
                      {actionError}
                    </div>
                  )}

                  {/* Primary Lock CTA */}
                  <div className="space-y-2.5">
                    {connected && publicKey ? (
                      <>
                        <button
                          type="button"
                          disabled={
                            actionLoading || isRedBlockedWithoutOverride || !canLockQuote
                          }
                          onClick={() => void handleConnectedWalletLock()}
                          className="tactile-btn flex w-full items-center justify-center gap-2 rounded-2xl bg-brand-600 px-6 py-4 text-base font-bold text-white shadow-sm hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <LockKey size={20} weight="fill" className="shrink-0" />
                          <span>
                            {actionLoading
                              ? 'Preparing Protected Escrow Vault…'
                              : isRedBlockedWithoutOverride
                              ? `Blocked: Switch ${activeCorridor.exchangeName} to Personal Wallet Above`
                              : isQuoteRefreshing
                              ? 'Updating Live Exchange Quote…'
                              : effectiveQuoteError
                              ? step1LockDisabledLabel
                              : exactQuote && step1DisplayUsdc
                              ? `Sign & Lock ${step1DisplayUsdc.total} USDC with Wallet (${
                                  cluster === 'devnet' ? 'Devnet' : 'Mainnet'
                                })`
                              : step1LockDisabledLabel}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={
                            actionLoading || isRedBlockedWithoutOverride || !canLockQuote
                          }
                          onClick={() => void handleRunInstantDemoLock()}
                          className="tactile-btn flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Lightning size={14} weight="fill" className="shrink-0 text-brand-600" />
                          <span>
                            Or run Instant Zero-Wallet Demo (preview full escrow flow without
                            spending wallet USDC)
                          </span>
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={
                          actionLoading || isRedBlockedWithoutOverride || !canLockQuote
                        }
                        onClick={() => void handleRunInstantDemoLock()}
                        className="tactile-btn flex w-full items-center justify-center gap-2 rounded-2xl bg-brand-600 px-6 py-4 text-base font-bold text-white shadow-sm hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <LockKey size={20} weight="fill" className="shrink-0" />
                        <span>
                          {actionLoading
                            ? 'Preparing Protected Escrow Demo…'
                            : isRedBlockedWithoutOverride
                            ? `Blocked: Switch ${activeCorridor.exchangeName} to Personal Wallet Above`
                            : isQuoteRefreshing
                            ? 'Updating Live Exchange Quote…'
                            : effectiveQuoteError
                            ? step1LockDisabledLabel
                            : exactQuote && step1DisplayUsdc
                            ? `Preview ${step1DisplayUsdc.total} USDC Lock · Instant Demo (No Wallet Needed)`
                            : step1LockDisabledLabel}
                        </span>
                      </button>
                    )}
                  </div>

                  {/* Expandable Transparency Drawers (keeps consumer surface uncluttered!) */}
                  <div className="space-y-3 pt-1">
                    {exactQuote && !isQuoteRefreshing ? (
                      <VerifyMathDrawer
                        quote={exactQuote}
                        open={mathOpen}
                        onToggle={() => setMathOpen((o) => !o)}
                      />
                    ) : isQuoteRefreshing ? (
                      <div
                        aria-hidden="true"
                        className="h-[58px] animate-pulse rounded-2xl border border-slate-200 bg-slate-50/80"
                      />
                    ) : null}
                    <TokenSafetyDrawer
                      requiredUsd={exactQuote ? exactQuote.breakdown.totalLockedUsdc : 250}
                    />

                    {/* Stateless Ticket / Blink Tx Signature Recovery Drawer */}
                    <div className="rounded-2xl border border-slate-200 bg-slate-50/70 px-4 py-3">
                      <button
                        type="button"
                        onClick={() => {
                          setRecoverPanelOpen((o) => !o);
                          setRecoverError(null);
                        }}
                        className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-slate-700"
                      >
                        <span>
                          Locked via Solana Blink or saved a backup ticket? Resume active escrow
                        </span>
                        <span className="shrink-0 text-brand-700">
                          {recoverPanelOpen ? 'Close' : 'Resume escrow'}
                        </span>
                      </button>
                      {recoverPanelOpen && (
                        <div className="mt-3 space-y-2 border-t border-slate-200 pt-3">
                          <label htmlFor="escrow-recover-input" className="sr-only">
                            Solana Lock Transaction Signature or Backup Ticket JSON
                          </label>
                          <textarea
                            id="escrow-recover-input"
                            rows={2}
                            value={recoverInput}
                            onChange={(e) => {
                              setRecoverInput(e.target.value);
                              setRecoverError(null);
                            }}
                            placeholder="Paste Solana Lock transaction signature (from Blink / Explorer) or Backup Ticket JSON..."
                            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-brand-600 focus:outline-none"
                          />
                          {recoverError && (
                            <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800">
                              {recoverError}
                            </div>
                          )}
                          <button
                            type="button"
                            disabled={recoverLoading || !recoverInput.trim()}
                            onClick={() => void handleRecoverEscrowSubmit()}
                            className="tactile-btn rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                          >
                            {recoverLoading ? 'Verifying On-Chain Vault…' : 'Restore Active Escrow'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* STEP 2: ESCROW LOCKED OR SIMULATED — READY FOR DELIVERY OR NON-DELIVERY REFUND */}
              {step === 2 && activeTicket && lockReceipt && (
                <div className="space-y-6 p-5 sm:p-7">
                  {/* Honest Execution Mode Banner (Mandatory #1) */}
                  {activeTicket.payload.executionMode === 'mainnet_bpf_verified' ? (
                    <div
                      data-testid="step2-simulation-banner"
                      className="flex flex-wrap items-start justify-between gap-2 rounded-2xl border border-amber-300 bg-amber-50/90 px-4 py-3 text-xs text-amber-950"
                    >
                      <div className="flex items-start gap-2.5">
                        <Info
                          size={18}
                          weight="fill"
                          className="mt-0.5 shrink-0 text-amber-600"
                        />
                        <div>
                          <div className="font-bold">
                            Simulated on Solana Mainnet · No funds moved
                          </div>
                          <p className="mt-0.5 leading-relaxed text-amber-900/90">
                            Dry-run preview executed against live Solana Mainnet programs and
                            real-time CoinGecko exchange rates. No transaction signature was
                            broadcast and no wallet balances changed.
                          </p>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div
                      data-testid="step2-live-banner"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/80 px-4 py-3 text-xs text-emerald-950"
                    >
                      <div className="flex items-center gap-2 font-semibold">
                        <CheckCircle size={17} weight="fill" className="shrink-0 text-emerald-600" />
                        <span>
                          {activeTicket.payload.executionMode === 'devnet_live_broadcast'
                            ? 'Broadcast Live on Solana Devnet · Real On-Chain Demo Signature'
                            : `Confirmed On-Chain via Connected Wallet (${
                                activeTicket.payload.cluster === 'devnet'
                                  ? 'Solana Devnet'
                                  : 'Solana Mainnet'
                              })`}
                        </span>
                      </div>
                      {lockReceipt.explorerUrl && (
                        <a
                          href={lockReceipt.explorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-semibold text-brand-700 hover:underline"
                        >
                          <span>View on Solana Explorer</span>
                          <ArrowSquareOut size={13} className="shrink-0" />
                        </a>
                      )}
                    </div>
                  )}

                  <div className="rounded-2xl border border-brand-200 bg-brand-50/70 p-5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-brand-600 text-white shadow-sm">
                          <Vault size={24} weight="fill" className="shrink-0" />
                        </span>
                        <div>
                          <div className="text-xs font-bold uppercase tracking-wider text-brand-800">
                            {activeTicket.payload.executionMode === 'mainnet_bpf_verified'
                              ? `Simulated Escrow Preview · ${activeTicket.payload.dealTitle}`
                              : `Protected Escrow Active · ${activeTicket.payload.dealTitle}`}
                          </div>
                          <div className="mt-0.5 text-xl font-bold text-slate-900">
                            {activeTicket.payload.executionMode === 'mainnet_bpf_verified'
                              ? 'Previewing Protection for '
                              : 'Seller Guaranteed '}
                            {activeTicket.payload.fiatSymbol}{' '}
                            {activeTicket.payload.agreedFiatAmount.toLocaleString('en-US', {
                              minimumFractionDigits: activeTicket.payload.fiatDecimals,
                              maximumFractionDigits: activeTicket.payload.fiatDecimals,
                            })}{' '}
                            {activeTicket.payload.fiatCode}
                          </div>
                        </div>
                      </div>

                      <span className="rounded-full border border-brand-200 bg-white px-3 py-1 font-mono text-xs font-bold text-brand-800">
                        {step2Preview
                          ? step2Preview.totalDisplayUsdc
                          : (activeTicket.payload.totalLockedUsdcMicro / 1_000_000).toFixed(2)}{' '}
                        {activeTicket.payload.executionMode === 'mainnet_bpf_verified'
                          ? 'USDC (Simulated)'
                          : 'USDC Locked'}
                      </span>
                    </div>

                    {/* Live Proportion Bar & Expected Split Preview: Seller Payout vs Buyer Cushion Refund */}
                    {step2Preview && (
                      <div
                        className="mt-4 space-y-2 rounded-xl border border-brand-200/80 bg-white/85 p-3.5"
                        data-testid="step2-split-preview"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                          <span className="font-semibold text-slate-700">
                            {step2Preview.isStressReplay
                              ? step2Preview.split.capTriggered
                                ? `Expected Split Preview · Extreme +${step2Preview.scenarioRateShiftPct}% Cap Test`
                                : `Expected Split Preview · ${
                                    step2Preview.scenarioRateShiftPct > 0 ? '+' : ''
                                  }${step2Preview.scenarioRateShiftPct}% Rate Replay`
                              : 'Expected Split Preview · Live Spot Rate'}
                          </span>
                          <span className="font-mono font-semibold text-slate-600 tabular-nums">
                            Est. bid: {activeTicket.payload.fiatSymbol}{' '}
                            {formatFiatRate(
                              step2Preview.settlementBidRate,
                              activeTicket.payload.fiatDecimals
                            )}
                            /USDC
                          </span>
                        </div>

                        <div
                          className="flex h-3 w-full overflow-hidden rounded-full bg-slate-100 p-0.5 shadow-inner"
                          role="img"
                          aria-label={`Expected split: ${step2Preview.sellerSharePct}% Seller Payout, ${step2Preview.buyerSharePct}% Buyer Cushion Refund`}
                        >
                          <div
                            style={{ width: `${step2Preview.sellerSharePct}%` }}
                            className={`${
                              step2Preview.split.buyerRefundUsdcMicro === 0
                                ? 'rounded-full bg-amber-600'
                                : 'shrink rounded-l-full bg-slate-900'
                            } transition-all duration-300 ease-out`}
                          />
                          <div
                            style={{
                              width: `${step2Preview.buyerSharePct}%`,
                              minWidth:
                                step2Preview.split.buyerRefundUsdcMicro > 0 ? '6px' : '0px',
                            }}
                            className="shrink-0 rounded-r-full bg-brand-500 transition-all duration-300 ease-out"
                          />
                        </div>

                        <div className="grid grid-cols-1 gap-2 pt-0.5 text-xs sm:grid-cols-2">
                          <div className="flex flex-wrap items-baseline justify-between gap-1 sm:justify-start sm:gap-1.5">
                            <span className="text-slate-600">Seller Payout:</span>
                            <strong className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                              {step2Preview.sellerDisplayUsdc} USDC
                            </strong>
                            <span className="text-[11px] text-slate-500">
                              (≈ {activeTicket.payload.fiatSymbol}{' '}
                              {step2Preview.split.sellerRealizedFiat.toLocaleString('en-US', {
                                minimumFractionDigits: activeTicket.payload.fiatDecimals,
                                maximumFractionDigits: activeTicket.payload.fiatDecimals,
                              })}
                              {step2Preview.split.capTriggered ? ' · vault cap' : ''})
                            </span>
                          </div>

                          <div className="flex flex-wrap items-baseline justify-between gap-1 sm:justify-end sm:gap-1.5">
                            <span className="text-slate-600">Buyer Cushion Refund:</span>
                            <strong
                              className={`font-mono text-sm font-bold tabular-nums ${
                                step2Preview.split.capTriggered
                                  ? 'text-amber-700'
                                  : 'text-brand-700'
                              }`}
                            >
                              +{step2Preview.buyerDisplayUsdc} USDC
                            </strong>
                            <span className="text-[11px] text-slate-500">
                              {
                                formatCushionReturnSummary(
                                  step2Preview.split,
                                  activeTicket.payload.cushionUsdcMicro
                                ).shortLabel
                              }
                            </span>
                          </div>
                        </div>
                      </div>
                    )}

                    {/* Shareable Deal Link, Solana Blink & Wallet Ticket Backup Bar */}
                    <div className="mt-4 flex flex-wrap gap-2 border-t border-brand-200/70 pt-3.5">
                      <button
                        type="button"
                        onClick={() => copyText('step2-link', getShareableDealUrl())}
                        className="tactile-btn inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-brand-500"
                      >
                        {copiedKey === 'step2-link' ? (
                          <Check size={14} className="shrink-0 text-brand-600" />
                        ) : (
                          <Copy size={14} className="shrink-0" />
                        )}
                        <span>
                          {copiedKey === 'step2-link'
                            ? 'Copied Shareable Link!'
                            : 'Share Deal Link with Seller'}
                        </span>
                      </button>

                      <a
                        href={getBlinkEndpointUrl()}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="tactile-btn inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-brand-500"
                      >
                        <Code size={14} className="shrink-0" />
                        <span>Inspect Solana Blink Action JSON</span>
                        <ArrowSquareOut size={12} className="shrink-0" />
                      </a>

                      {activeTicket.payload.executionMode === 'wallet_connected' && (
                        <>
                          <button
                            type="button"
                            data-testid="copy-ticket-backup-btn"
                            onClick={() =>
                              copyText(
                                'ticket-backup',
                                serializeBackupEscrowJson(activeTicket, lockReceipt)
                              )
                            }
                            className="tactile-btn inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-brand-500"
                          >
                            {copiedKey === 'ticket-backup' ? (
                              <Check size={14} className="shrink-0 text-brand-600" />
                            ) : (
                              <Copy size={14} className="shrink-0" />
                            )}
                            <span>
                              {copiedKey === 'ticket-backup'
                                ? 'Backup Ticket Copied!'
                                : 'Copy Backup Ticket'}
                            </span>
                          </button>

                          <button
                            type="button"
                            data-testid="download-ticket-backup-btn"
                            onClick={handleDownloadTicketBackup}
                            className="tactile-btn inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-brand-500"
                          >
                            <DownloadSimple size={14} className="shrink-0" />
                            <span>Download Ticket (.json)</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Settlement Rate Selector (Default = 100% Live CoinGecko Spot; Optional Stress Replay for Demo/Judges) */}
                  {activeTicket.payload.executionMode !== 'wallet_connected' && (
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <span className="text-xs font-bold uppercase tracking-wider text-slate-700">
                          Delivery Settlement Rate Mode
                        </span>
                        <span className="text-[11px] text-slate-500">
                          Optional: test how currency moves affect refund
                        </span>
                      </div>

                      <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                        {(() => {
                          const shifts = getStep2ScenarioShifts(
                            activeTicket.payload.cushionPct
                          );
                          return [
                            {
                              shift: shifts.liveShiftPct,
                              title: 'Live CoinGecko Rate Now (Default)',
                              desc: 'Fetches real-time exchange bid at release second',
                            },
                            {
                              shift: shifts.strongerShiftPct,
                              title: `${activeTicket.payload.fiatCode} +${shifts.strongerShiftPct}% Stronger (Replay)`,
                              desc: 'Uses ~half of cushion so seller still gets 100%; refunds rest',
                            },
                            {
                              shift: shifts.weakerShiftPct,
                              title: `${activeTicket.payload.fiatCode} −2.4% Weaker (Replay)`,
                              desc: 'Seller gets exact local amount; 100% cushion + rate savings return',
                            },
                            {
                              shift: shifts.extremeCapShiftPct,
                              title: `Extreme +${shifts.extremeCapShiftPct.toFixed(
                                1
                              )}% Tail Swing (Cap Test)`,
                              desc: 'Tests max buyer payment cap (0 extra charge to buyer)',
                            },
                          ];
                        })().map((opt) => (
                          <button
                            key={opt.title}
                            type="button"
                            onClick={() => setScenarioShiftPct(opt.shift)}
                            className={`tactile-btn rounded-xl border p-3 text-left ${
                              scenarioShiftPct === opt.shift
                                ? 'border-brand-600 bg-white ring-1 ring-brand-600'
                                : 'border-slate-200 bg-white/70 hover:border-slate-300'
                            }`}
                          >
                            <div className="text-xs font-bold text-slate-900">{opt.title}</div>
                            <div className="mt-0.5 text-[11px] text-slate-500">{opt.desc}</div>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {actionError && (
                    <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-medium text-rose-800">
                      {actionError}
                    </div>
                  )}

                  {/* Outcome Path A: Seller Delivered -> Split & Refund Unused Cushion */}
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => void handleConfirmDeliveryAndRelease()}
                    className="tactile-btn flex w-full items-center justify-center gap-2 rounded-2xl bg-brand-600 px-6 py-4 text-base font-bold text-white shadow-sm hover:bg-brand-700 disabled:opacity-60"
                  >
                    <span>
                      {actionLoading && pendingAction === 'release'
                        ? activeTicket.payload.executionMode === 'mainnet_bpf_verified'
                          ? 'Simulating Delivery Split & Cushion Refund…'
                          : 'Co-Signing Delivery Split & Refunding Unused Cushion…'
                        : activeTicket.payload.executionMode === 'mainnet_bpf_verified'
                        ? step2Preview?.split.capTriggered
                          ? `Simulate Delivery · Preview Full ${step2Preview.totalDisplayUsdc} USDC Cap Release`
                          : step2Preview
                          ? `Simulate Delivery · Preview Seller ${activeTicket.payload.fiatSymbol} ${activeTicket.payload.agreedFiatAmount.toLocaleString(
                              'en-US',
                              {
                                minimumFractionDigits: activeTicket.payload.fiatDecimals,
                                maximumFractionDigits: activeTicket.payload.fiatDecimals,
                              }
                            )} & +${step2Preview.buyerDisplayUsdc} USDC Refund`
                          : 'Simulate Delivery Release'
                        : step2Preview?.split.capTriggered
                        ? `Confirm Delivery · Release Full ${step2Preview.totalDisplayUsdc} USDC Vault to Seller (Cap Hit)`
                        : step2Preview
                        ? `Confirm Delivery · Pay Seller ${activeTicket.payload.fiatSymbol} ${activeTicket.payload.agreedFiatAmount.toLocaleString(
                            'en-US',
                            {
                              minimumFractionDigits: activeTicket.payload.fiatDecimals,
                              maximumFractionDigits: activeTicket.payload.fiatDecimals,
                            }
                          )} & Refund +${step2Preview.buyerDisplayUsdc} USDC`
                        : `Confirm Delivery · Pay Seller ${activeTicket.payload.fiatSymbol} ${activeTicket.payload.agreedFiatAmount.toLocaleString(
                            'en-US',
                            {
                              minimumFractionDigits: activeTicket.payload.fiatDecimals,
                              maximumFractionDigits: activeTicket.payload.fiatDecimals,
                            }
                          )} & Refund Unused Cushion`}
                    </span>
                    <ArrowRight size={19} weight="bold" className="shrink-0" />
                  </button>

                  {/* Outcome Path B (Mandatory #2): Seller Didn't Deliver -> Full 100% Refund After Protection Window */}
                  <div
                    data-testid="step2-refund-section"
                    className="rounded-2xl border border-slate-200 bg-slate-50/90 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex items-start gap-2.5">
                        <ClockCountdown
                          size={19}
                          weight="bold"
                          className="mt-0.5 shrink-0 text-slate-700"
                        />
                        <div>
                          <div className="text-xs font-bold text-slate-900">
                            Seller didn&apos;t deliver? Full refund after{' '}
                            {formatHorizonLabel(activeTicket.payload.horizonHours)} protection
                            window
                          </div>
                          <p className="mt-0.5 text-xs leading-relaxed text-slate-600">
                            Once the {formatHorizonLabel(activeTicket.payload.horizonHours)}{' '}
                            window expires (
                            {refundWindow
                              ? new Date(refundWindow.expiresAtMs).toLocaleString('en-US', {
                                  month: 'short',
                                  day: 'numeric',
                                  hour: 'numeric',
                                  minute: '2-digit',
                                })
                              : 'after expiry'}
                            ), Buyer + Arbiter co-sign to return 100% of the escrow vault to the
                            buyer and close the temporary vault account.
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="mt-3">
                      {activeTicket.payload.executionMode === 'wallet_connected' ? (
                        <button
                          type="button"
                          data-testid="step2-refund-btn"
                          disabled={actionLoading || Boolean(refundWindow && !refundWindow.isExpired)}
                          onClick={() => void handleNonDeliveryFullRefund()}
                          className="tactile-btn flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-bold text-slate-800 hover:border-slate-400 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-55"
                        >
                          <ArrowCounterClockwise size={15} weight="bold" className="shrink-0" />
                          <span>
                            {actionLoading && pendingAction === 'refund'
                              ? 'Co-Signing Full Buyer Refund…'
                              : refundWindow && !refundWindow.isExpired
                              ? `Seller Didn't Deliver · Full Refund Unlocks in ${refundWindow.remainingLabel}`
                              : `Seller Didn't Deliver · Claim Full ${
                                  step2Preview
                                    ? step2Preview.totalDisplayUsdc
                                    : (
                                        activeTicket.payload.totalLockedUsdcMicro / 1_000_000
                                      ).toFixed(2)
                                } USDC Refund`}
                          </span>
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            data-testid="step2-refund-btn"
                            aria-describedby="step2-demo-refund-note"
                            disabled={actionLoading}
                            onClick={() => void handleNonDeliveryFullRefund()}
                            className="tactile-btn flex w-full items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-xs font-bold text-slate-800 hover:border-slate-400 hover:bg-slate-100 disabled:opacity-60"
                          >
                            <ArrowCounterClockwise size={15} weight="bold" className="shrink-0" />
                            <span>
                              {actionLoading && pendingAction === 'refund'
                                ? activeTicket.payload.executionMode === 'mainnet_bpf_verified'
                                  ? 'Demo Shortcut · Simulating Expired-Window Full Refund…'
                                  : 'Demo Shortcut · Broadcasting Full Devnet Refund…'
                                : activeTicket.payload.executionMode === 'mainnet_bpf_verified'
                                ? `Demo Shortcut · Fast-Forward +${formatHorizonLabel(
                                    activeTicket.payload.horizonHours
                                  )} & Simulate Full Refund (${
                                    step2Preview
                                      ? step2Preview.totalDisplayUsdc
                                      : (
                                          activeTicket.payload.totalLockedUsdcMicro / 1_000_000
                                        ).toFixed(2)
                                  } USDC)`
                                : `Demo Shortcut · Fast-Forward +${formatHorizonLabel(
                                    activeTicket.payload.horizonHours
                                  )} & Refund Full ${
                                    step2Preview
                                      ? step2Preview.totalDisplayUsdc
                                      : (
                                          activeTicket.payload.totalLockedUsdcMicro / 1_000_000
                                        ).toFixed(2)
                                  } USDC`}
                            </span>
                          </button>
                          <p
                            id="step2-demo-refund-note"
                            data-testid="step2-demo-refund-note"
                            className="mt-2 text-center text-[11px] leading-relaxed text-slate-500"
                          >
                            Demo shortcut only: skips the timer so you can preview non-delivery
                            protection immediately. Real transactions must wait until the{' '}
                            {formatHorizonLabel(activeTicket.payload.horizonHours)} protection
                            window ends.
                          </p>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Expandable Technical & On-Chain Lock Proof (keeps technical terms folded) */}
                  <div className="rounded-2xl border border-slate-200 bg-slate-50/70">
                    <button
                      type="button"
                      onClick={() => setLockReceiptOpen((v) => !v)}
                      className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-xs font-semibold text-slate-700"
                    >
                      <span>
                        Technical &amp; On-Chain Proof ·{' '}
                        {lockReceipt.executionMode === 'devnet_live_broadcast'
                          ? 'Confirmed on Solana Devnet'
                          : lockReceipt.executionMode === 'wallet_connected'
                          ? `Confirmed via Connected Wallet (${lockReceipt.cluster})`
                          : 'Simulated on Solana Mainnet (No Funds Moved)'}
                      </span>
                      <span className="shrink-0 whitespace-nowrap text-brand-700">
                        {lockReceiptOpen ? 'Hide proof' : 'View technical proof'}
                      </span>
                    </button>

                    {lockReceiptOpen && (
                      <div className="space-y-2 border-t border-slate-200 px-4 py-3.5 font-mono text-[11px] text-slate-600">
                        <div>
                          <span className="text-slate-400">Execution Mode:</span>{' '}
                          <span className="text-slate-900">
                            {lockReceipt.executionMode === 'mainnet_bpf_verified'
                              ? `Mainnet simulateTransaction dry-run (Slot #${lockReceipt.slot.toLocaleString(
                                  'en-US'
                                )} · Signature: none)`
                              : `${lockReceipt.executionMode} (${lockReceipt.cluster})`}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">2-of-3 SPL Multisig:</span>{' '}
                          <span className="text-slate-900">
                            {activeTicket.payload.multisigPubkey}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">Vault Token Account:</span>{' '}
                          <span className="text-slate-900">
                            {activeTicket.payload.vaultTokenAccount}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">Signers (2-of-3):</span> Buyer (
                          {shortenAddress(activeTicket.payload.buyerPubkey)}) · Seller (
                          {shortenAddress(activeTicket.payload.sellerPubkey)}) · Arbiter (
                          {shortenAddress(activeTicket.payload.arbiterPubkey)})
                        </div>
                        <div>
                          <span className="text-slate-400">Runtime Verification:</span>{' '}
                          {lockReceipt.unitsConsumed > 0
                            ? `${lockReceipt.unitsConsumed.toLocaleString('en-US')} CU · `
                            : ''}
                          {lockReceipt.slot > 0
                            ? `Slot #${lockReceipt.slot.toLocaleString('en-US')} · `
                            : ''}
                          <span className="text-slate-400">Memo:</span> {lockReceipt.memoText}
                        </div>
                        {lockReceipt.explorerUrl && (
                          <div>
                            <a
                              href={lockReceipt.explorerUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 font-sans font-semibold text-brand-700 hover:underline"
                            >
                              View Transaction on Solana Explorer{' '}
                              <ArrowSquareOut size={12} className="shrink-0" />
                            </a>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Confirmation Guard Before Leaving an Active Connected-Wallet Escrow */}
                  {confirmLeaveWalletEscrow &&
                    activeTicket.payload.executionMode === 'wallet_connected' && (
                      <div
                        data-testid="leave-wallet-escrow-confirm"
                        className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950"
                      >
                        <div className="flex items-start gap-2.5">
                          <Warning
                            size={18}
                            weight="fill"
                            className="mt-0.5 shrink-0 text-amber-600"
                          />
                          <div>
                            <div className="font-bold">
                              Save your escrow backup ticket before leaving this live wallet vault
                            </div>
                            <p className="mt-0.5 leading-relaxed text-amber-900/90">
                              This {activeTicket.payload.cluster} escrow still holds locked USDC on
                              Solana. Download or copy your backup ticket JSON (or save transaction
                              signature{' '}
                              <span className="font-mono font-semibold">
                                {lockReceipt.signature
                                  ? shortenAddress(lockReceipt.signature, 6)
                                  : activeTicket.payload.dealId}
                              </span>
                              ) so you can return anytime to co-sign Delivery Release or
                              Non-Delivery Refund.
                            </p>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={handleDownloadTicketBackup}
                            className="tactile-btn inline-flex items-center gap-1.5 rounded-xl border border-amber-400 bg-white px-3 py-1.5 text-xs font-bold text-slate-900 hover:bg-amber-100/60"
                          >
                            <DownloadSimple size={14} className="shrink-0" />
                            <span>Download Ticket (.json)</span>
                          </button>

                          <button
                            type="button"
                            onClick={() =>
                              copyText(
                                'confirm-backup',
                                serializeBackupEscrowJson(activeTicket, lockReceipt)
                              )
                            }
                            className="tactile-btn inline-flex items-center gap-1.5 rounded-xl border border-amber-400 bg-white px-3 py-1.5 text-xs font-bold text-slate-900 hover:bg-amber-100/60"
                          >
                            <Copy size={14} className="shrink-0" />
                            <span>
                              {copiedKey === 'confirm-backup'
                                ? 'Copied Backup Ticket!'
                                : 'Copy Ticket JSON'}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setConfirmLeaveWalletEscrow(false)}
                            className="tactile-btn rounded-xl bg-brand-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-brand-700"
                          >
                            Stay on Active Escrow
                          </button>

                          <button
                            type="button"
                            data-testid="confirm-leave-wallet-escrow-btn"
                            onClick={forceResetNewDeal}
                            className="tactile-btn rounded-xl border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-800 hover:bg-rose-100"
                          >
                            I Saved My Ticket · Start New Payment
                          </button>
                        </div>
                      </div>
                    )}

                  <div className="flex justify-center pt-1">
                    <button
                      type="button"
                      onClick={handleResetNewDeal}
                      className="text-xs font-semibold text-slate-500 underline decoration-slate-300 underline-offset-4 hover:text-slate-800"
                    >
                      {activeTicket.payload.executionMode === 'wallet_connected'
                        ? '← Start a new payment (leave current escrow view)'
                        : '← Edit deal amount or choose another country'}
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 3: OUTCOME — RELEASE SPLIT OR NON-DELIVERY FULL REFUND */}
              {step === 3 && activeTicket && settlementResult && step3DisplayUsdc && (
                <div className="space-y-6 p-5 sm:p-7">
                  {/* Honest Execution Mode Banner in Step 3 (Mandatory #1) */}
                  {settlementResult.receipt.executionMode === 'mainnet_bpf_verified' ? (
                    <div
                      data-testid="step3-simulation-banner"
                      className="flex items-start gap-2.5 rounded-2xl border border-amber-300 bg-amber-50/90 px-4 py-3 text-xs text-amber-950"
                    >
                      <Info size={18} weight="fill" className="mt-0.5 shrink-0 text-amber-600" />
                      <div>
                        <div className="font-bold">
                          Simulated on Solana Mainnet · No funds moved
                        </div>
                        <p className="mt-0.5 leading-relaxed text-amber-900/90">
                          Pre-flight outcome preview verified against live Solana Mainnet programs
                          and real-time CoinGecko market rates. No transaction signature was
                          broadcast and no wallet balances changed.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div
                      data-testid="step3-live-banner"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50/80 px-4 py-3 text-xs text-emerald-950"
                    >
                      <div className="flex items-center gap-2 font-semibold">
                        <CheckCircle size={17} weight="fill" className="shrink-0 text-emerald-600" />
                        <span>
                          {settlementResult.receipt.executionMode === 'devnet_live_broadcast'
                            ? 'Confirmed Live on Solana Devnet'
                            : `Confirmed On-Chain (${
                                settlementResult.receipt.cluster === 'devnet'
                                  ? 'Solana Devnet'
                                  : 'Solana Mainnet'
                              })`}
                        </span>
                      </div>
                      {settlementResult.receipt.explorerUrl && (
                        <a
                          href={settlementResult.receipt.explorerUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-semibold text-brand-700 hover:underline"
                        >
                          <span>View Transaction on Solana Explorer</span>
                          <ArrowSquareOut size={13} className="shrink-0" />
                        </a>
                      )}
                    </div>
                  )}

                  <div
                    className={`rounded-2xl border p-5 ${
                      settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                        ? 'border-slate-200 bg-slate-50/90'
                        : 'border-emerald-200 bg-emerald-50/80'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        {isRefundOutcome ? (
                          <ArrowCounterClockwise
                            size={26}
                            weight="bold"
                            className="shrink-0 text-brand-600"
                          />
                        ) : (
                          <CheckCircle size={26} weight="fill" className="shrink-0 text-brand-600" />
                        )}
                        <div>
                          <div className="text-xs font-bold uppercase tracking-wider text-brand-800">
                            {isRefundOutcome
                              ? settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                                ? `Simulated Non-Delivery Refund Preview · +${formatHorizonLabel(
                                    activeTicket.payload.horizonHours
                                  )} Window Expired`
                                : `Non-Delivery Full Refund Complete · ${formatHorizonLabel(
                                    activeTicket.payload.horizonHours
                                  )} Window Expired`
                              : settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                              ? `Simulated Delivery Settlement Preview${
                                  settlementResult.isStressReplay
                                    ? ` · Rate Replay (${
                                        settlementResult.scenarioRateShiftPct > 0 ? '+' : ''
                                      }${settlementResult.scenarioRateShiftPct}% move)`
                                    : ' · Live CoinGecko Spot Rate'
                                }`
                              : `Delivery Settlement Complete${
                                  settlementResult.isStressReplay
                                    ? ` · Rate Replay (${
                                        settlementResult.scenarioRateShiftPct > 0 ? '+' : ''
                                      }${settlementResult.scenarioRateShiftPct}% move)`
                                    : ' · Live CoinGecko Spot Rate'
                                }`}
                          </div>
                          <h3 className="text-lg font-bold text-slate-900">
                            {isRefundOutcome
                              ? settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                                ? 'Preview: Seller Did Not Deliver · 100% of Escrow Would Return to Buyer'
                                : 'Seller Did Not Deliver · 100% of Escrow Returned to Buyer'
                              : settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                              ? settlementResult.split.capTriggered
                                ? 'Preview: Protection Cap Reached · Full Escrow Would Release to Seller'
                                : 'Preview: Seller Would Receive Exact Local Amount · Unused Cushion Would Return to Buyer'
                              : settlementResult.split.capTriggered
                              ? 'Protection Cap Reached · Full Vault Released to Seller'
                              : 'Seller Paid Exact Local Amount · Unused Cushion Returned to Buyer'}
                          </h3>
                        </div>
                      </div>
                      <CoinGeckoBadge compact />
                    </div>
                  </div>

                  {/* Two Side-by-Side Outcome Cards (Unified Decimal Precision with Step 1 & Step 2) */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {/* Card 1: Seller Payout */}
                    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-card">
                      <div className="text-xs font-bold uppercase tracking-wider text-slate-500">
                        {settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                          ? `1. Simulated Seller Payout · ${activeTicket.payload.exchangeName}`
                          : `1. Seller Payout · ${activeTicket.payload.exchangeName}`}
                      </div>
                      <div className="mt-2 font-mono text-2xl font-bold text-slate-900 tabular-nums">
                        {step3DisplayUsdc.partA}{' '}
                        <span className="text-sm font-semibold text-slate-500">USDC</span>
                      </div>
                      {isRefundOutcome ? (
                        <>
                          <div className="mt-1 text-sm font-semibold text-slate-600">
                            No payout released · Seller did not deliver
                          </div>
                          <div className="mt-2 border-t border-slate-100 pt-2 text-xs text-slate-500">
                            {settlementResult.fastForwardedExpiry
                              ? `Demo shortcut fast-forwarded past the ${formatHorizonLabel(
                                  activeTicket.payload.horizonHours
                                )} protection window (real transactions must wait for window expiry).`
                              : `Protection window (${formatHorizonLabel(
                                  activeTicket.payload.horizonHours
                                )}) expired without delivery confirmation.`}
                          </div>
                        </>
                      ) : (
                        <>
                          <div className="mt-1 text-sm font-semibold text-brand-700">
                            ≈ {activeTicket.payload.fiatSymbol}{' '}
                            {settlementResult.split.sellerRealizedFiat.toLocaleString('en-US', {
                              minimumFractionDigits: activeTicket.payload.fiatDecimals,
                              maximumFractionDigits: activeTicket.payload.fiatDecimals,
                            })}{' '}
                            {activeTicket.payload.fiatCode}{' '}
                            {settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                              ? 'projected cash-out value'
                              : 'cash-out value'}
                          </div>
                          <div className="mt-2 border-t border-slate-100 pt-2 text-xs text-slate-500">
                            {settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                              ? 'Previewed at '
                              : 'Settled at '}
                            1 USDC = {activeTicket.payload.fiatSymbol}{' '}
                            {formatFiatRate(
                              settlementResult.settlementBidRate,
                              activeTicket.payload.fiatDecimals
                            )}{' '}
                            (quoted at lock: {activeTicket.payload.fiatSymbol}{' '}
                            {formatFiatRate(
                              activeTicket.payload.lockBidRate,
                              activeTicket.payload.fiatDecimals
                            )}
                            )
                          </div>
                        </>
                      )}
                    </div>

                    {/* Card 2: Buyer Refund */}
                    <div className="rounded-2xl border border-brand-200 bg-brand-50/50 p-4 shadow-card">
                      <div className="text-xs font-bold uppercase tracking-wider text-brand-800">
                        {isRefundOutcome
                          ? settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                            ? '2. Simulated Full Refund to Buyer'
                            : '2. Full Refund Returned to Buyer'
                          : settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                          ? '2. Simulated Buyer Cushion Refund'
                          : '2. Refunded to Buyer'}
                      </div>
                      <div className="mt-2 font-mono text-2xl font-bold text-brand-700 tabular-nums">
                        +{step3DisplayUsdc.partB}{' '}
                        <span className="text-sm font-semibold text-brand-700">USDC</span>
                      </div>
                      <div className="mt-1 text-sm font-semibold text-slate-800">
                        {isRefundOutcome
                          ? '100% of base payment + 100% of rate cushion'
                          : formatCushionReturnSummary(
                              settlementResult.split,
                              activeTicket.payload.cushionUsdcMicro
                            ).detailLabel}
                      </div>
                      <div className="mt-2 border-t border-brand-200/60 pt-2 text-xs text-slate-600">
                        {settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                          ? 'In a live transaction, the temporary escrow vault closes and returns ~0.00204 SOL account deposit to the buyer.'
                          : 'Temporary escrow vault closed and ~0.00204 SOL account deposit returned automatically.'}
                      </div>
                    </div>
                  </div>

                  {/* Contextual Guidance Card: Seller Cash-Out Checklist (on Release) or Refund Safeguard Summary (on Refund) */}
                  {isRefundOutcome ? (
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <div className="text-xs font-bold uppercase tracking-wider text-slate-700">
                        How Non-Delivery Protection Kept Both Sides Safe
                      </div>
                      <ul className="mt-2 space-y-1.5 text-xs text-slate-600">
                        <li className="flex items-start gap-2">
                          <Check size={14} weight="bold" className="mt-0.5 shrink-0 text-brand-600" />
                          <span>
                            During the {formatHorizonLabel(activeTicket.payload.horizonHours)}{' '}
                            window, neither buyer nor seller could unilaterally pull funds from the
                            3-key escrow vault.
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <Check size={14} weight="bold" className="mt-0.5 shrink-0 text-brand-600" />
                          <span>
                            After expiry without delivery, Buyer + Arbiter co-sign to return the
                            entire {step3DisplayUsdc.partB} USDC balance and close the vault with
                            zero leftover balance.
                          </span>
                        </li>
                      </ul>
                    </div>
                  ) : (
                    <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
                      <div className="text-xs font-bold uppercase tracking-wider text-slate-700">
                        Seller&apos;s Safe Bank Cash-Out Checklist · {settledCorridor.bankRailName}
                      </div>
                      <ul className="mt-2 space-y-1.5 text-xs text-slate-600">
                        {settledCorridor.recipientChecklist.map((tip) => (
                          <li key={tip} className="flex items-start gap-2">
                            <Check size={14} weight="bold" className="mt-0.5 shrink-0 text-brand-600" />
                            <span>{tip}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {/* Collapsible Technical & On-Chain Settlement Proof (folds CloseAccount, SPL Multisig, BPF logs) */}
                  <div className="rounded-2xl border border-slate-200 bg-white">
                    <button
                      type="button"
                      onClick={() => setSettleReceiptOpen((v) => !v)}
                      className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-xs font-semibold text-slate-800"
                    >
                      <span>
                        Technical &amp; On-Chain Proof ·{' '}
                        {settlementResult.receipt.executionMode === 'mainnet_bpf_verified'
                          ? 'Simulated on Solana Mainnet (No Funds Moved)'
                          : `Confirmed on Solana ${
                              settlementResult.receipt.cluster === 'devnet' ? 'Devnet' : 'Mainnet'
                            }`}
                      </span>
                      <span className="shrink-0 whitespace-nowrap text-brand-700">
                        {settleReceiptOpen ? 'Hide proof' : 'Show technical proof'}
                      </span>
                    </button>

                    {settleReceiptOpen && (
                      <div className="space-y-2.5 border-t border-slate-100 px-4 py-3.5 font-mono text-[11px] text-slate-600">
                        <div className="rounded-lg bg-slate-50 p-2.5 text-slate-800">
                          Conservation Proof:{' '}
                          {settlementResult.split.sellerPayoutUsdcMicro.toLocaleString('en-US')}{' '}
                          µUSDC (Seller) +{' '}
                          {settlementResult.split.buyerRefundUsdcMicro.toLocaleString('en-US')}{' '}
                          µUSDC (Buyer Refund) ={' '}
                          {settlementResult.split.totalLockedUsdcMicro.toLocaleString('en-US')}{' '}
                          µUSDC (0 dust · SPL CloseAccount on Vault Token Account ={' '}
                          {String(settlementResult.receipt.verifiedState.vaultAccountClosed ?? true)}
                          )
                        </div>
                        <div>
                          <span className="text-slate-400">Runtime Verification:</span>{' '}
                          <span className="text-slate-800">
                            {settlementResult.receipt.unitsConsumed > 0
                              ? `${settlementResult.receipt.unitsConsumed.toLocaleString(
                                  'en-US'
                                )} BPF CU · `
                              : ''}
                            {settlementResult.receipt.slot > 0
                              ? `Slot #${settlementResult.receipt.slot.toLocaleString('en-US')} · `
                              : ''}
                            {settlementResult.receipt.signature
                              ? `Sig ${shortenAddress(settlementResult.receipt.signature, 8)}`
                              : 'Signature: none (simulateTransaction dry-run)'}
                          </span>
                        </div>
                        <div>
                          <span className="text-slate-400">On-Chain Memo:</span>{' '}
                          <span className="break-all text-slate-800">
                            {settlementResult.receipt.memoText}
                          </span>
                        </div>
                        {settlementResult.receipt.explorerUrl && (
                          <div>
                            <a
                              href={settlementResult.receipt.explorerUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 font-sans text-xs font-semibold text-brand-700 hover:underline"
                            >
                              Open Transaction on Solana Explorer{' '}
                              <ArrowSquareOut size={13} className="shrink-0" />
                            </a>
                          </div>
                        )}
                        {settlementResult.receipt.programLogs.length > 0 && (
                          <details className="pt-1">
                            <summary className="cursor-pointer font-sans text-xs font-semibold text-slate-700">
                              Inspect Solana BPF Program Logs (
                              {settlementResult.receipt.programLogs.length} lines)
                            </summary>
                            <pre className="mt-2 max-h-44 overflow-auto rounded-xl bg-slate-900 p-3 text-[10px] leading-relaxed text-emerald-300">
                              {settlementResult.receipt.programLogs.join('\n')}
                            </pre>
                          </details>
                        )}
                      </div>
                    )}
                  </div>

                  {actionError && (
                    <div className="rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-medium text-rose-800">
                      {actionError}
                    </div>
                  )}

                  <div className="flex flex-col gap-3 sm:flex-row">
                    {activeTicket.payload.executionMode !== 'wallet_connected' && (
                      <button
                        type="button"
                        data-testid="step3-replay-demo-btn"
                        disabled={actionLoading}
                        onClick={() => void handleReplayDemoWithFreshDeal()}
                        className="tactile-btn rounded-2xl border border-slate-300 bg-white px-4 py-3.5 text-center text-sm font-bold leading-snug text-slate-800 hover:bg-slate-50 disabled:opacity-60 sm:flex-[1.45]"
                      >
                        {actionLoading && pendingAction === 'replay'
                          ? 'Opening Fresh Demo Deal…'
                          : 'Replay this deal with a different outcome (demo)'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={actionLoading}
                      onClick={handleResetNewDeal}
                      className="tactile-btn flex-1 rounded-2xl bg-brand-600 px-4 py-3.5 text-center text-sm font-bold leading-snug text-white hover:bg-brand-700 disabled:opacity-60"
                    >
                      New Protected Payment
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </main>

      {/* Clean Minimal Footer with Compliant Attribution */}
      <footer className="mt-12 border-t border-slate-200 bg-white py-6">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-4 px-4 text-xs text-slate-500 sm:flex-row sm:items-center sm:px-6">
          <div>
            <strong className="font-semibold text-slate-800">ExactHold</strong> · Non-custodial
            local-currency payment protection on Solana.
          </div>
          <CoinGeckoBadge compact includeGeckoTerminal />
        </div>
      </footer>
    </div>
  );
}
