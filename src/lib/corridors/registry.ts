export type CorridorSafetyLevel = 'green' | 'amber' | 'red';

export type SupportedFiatCode = 'BRL' | 'MXN' | 'ZAR' | 'IDR' | 'PHP' | 'NGN';

export interface OfficialCitation {
  label: string;
  url: string;
  verifiedDate: string;
}

export interface ExchangeCorridor {
  id: string;
  countryCode: 'BR' | 'MX' | 'ZA' | 'ID' | 'PH' | 'NG';
  countryName: string;
  exchangeName: string;
  coingeckoExchangeId: string;
  fallbackExchangeId?: string;
  fiatCode: SupportedFiatCode;
  fiatSymbol: string;
  fiatName: string;
  fiatDecimals: number;
  defaultFiatAmount: number;
  maxFiatAmount: number;
  presetAmounts: number[];
  sampleDealTitle: string;
  bankRailName: string;
  preferredTickerBase: 'USDC' | 'USDT';
  settlementTokenSymbol: 'USDC';
  safetyLevel: CorridorSafetyLevel;
  badgeTitle: string;
  plainSummary: string;
  technicalRuleDetail: string;
  /** True when direct deposits from a Solana multisig to this exchange would burn or freeze funds */
  blocksDirectExchangeDeposit: boolean;
  safeSelfCustodyRemedy?: string;
  recipientChecklist: string[];
  citations: OfficialCitation[];
}

export const SOLANA_MAINNET_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const SOLANA_DEVNET_CIRCLE_USDC_MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
export const DEFAULT_SOLANA_MAINNET_RPC = 'https://solana-rpc.publicnode.com';
export const DEFAULT_SOLANA_DEVNET_RPC = 'https://api.devnet.solana.com';

export const EXCHANGE_CORRIDORS: ExchangeCorridor[] = [
  {
    id: 'foxbit-brl',
    countryCode: 'BR',
    countryName: 'Brazil',
    exchangeName: 'Foxbit (Pix)',
    coingeckoExchangeId: 'foxbit',
    fallbackExchangeId: 'binance',
    fiatCode: 'BRL',
    fiatSymbol: 'R$',
    fiatName: 'Brazilian Real',
    fiatDecimals: 2,
    defaultFiatAmount: 1500,
    maxFiatAmount: 2500000,
    presetAmounts: [500, 1500, 4500],
    sampleDealTitle: 'Wedding Video Edit & Color Grade',
    bankRailName: 'Pix (24/7 Instant)',
    preferredTickerBase: 'USDC',
    settlementTokenSymbol: 'USDC',
    safetyLevel: 'amber',
    badgeTitle: 'Solana USDC Verified · BCB 521/2025 Notice',
    plainSummary:
      'Foxbit accepts USDC on Solana for instant Pix cash-out, but rejects USDT on Solana. Under Brazil BCB Resolution 521/2025, recipients may need to confirm wallet ownership and payment purpose before pending international transfers clear.',
    technicalRuleDetail:
      'ExactHold enforces Solana SPL-USDC (preventing unsupported SPL-USDT deposits on Foxbit) and attaches a timestamped rate memo to help the seller clear BCB Resolution No. 521/2025 (effective Nov 1, 2026) compliance checks.',
    blocksDirectExchangeDeposit: false,
    recipientChecklist: [
      'Select USD Coin (USDC) -> Solana (SPL) inside Foxbit Deposit (never select USDT on Solana).',
      'Under BCB Resolution No. 521/2025, confirm self-custody wallet ownership & cross-border service code if prompted before Pix withdrawal.',
    ],
    citations: [
      {
        label: 'Foxbit Official Deposit Networks',
        url: 'https://faq.foxbit.com.br/hc/pt-br/articles/36399753206029-Redes-para-dep%C3%B3sito',
        verifiedDate: '2026-12',
      },
      {
        label: 'Brazil BCB Res. 521/2025 Compliance FAQ',
        url: 'https://www.binance.com/en/support/faq/detail/be91ee498b2c46e090399d7b9e888d82',
        verifiedDate: '2026-11',
      },
    ],
  },
  {
    id: 'binance-brl',
    countryCode: 'BR',
    countryName: 'Brazil',
    exchangeName: 'Binance Brazil (Pix)',
    coingeckoExchangeId: 'binance',
    fiatCode: 'BRL',
    fiatSymbol: 'R$',
    fiatName: 'Brazilian Real',
    fiatDecimals: 2,
    defaultFiatAmount: 1500,
    maxFiatAmount: 2500000,
    presetAmounts: [500, 1500, 4500],
    sampleDealTitle: 'UI/UX Mobile Prototype Sprint',
    bankRailName: 'Pix (24/7 Instant)',
    preferredTickerBase: 'USDC',
    settlementTokenSymbol: 'USDC',
    safetyLevel: 'amber',
    badgeTitle: 'Deep BRL Liquidity · BCB 521/2025 Check',
    plainSummary:
      'Binance Brazil supports Solana USDC with deep BRL orderbooks ($15M+ daily volume). Cross-border deposits require a quick source/purpose confirmation under BCB Resolution No. 521/2025.',
    technicalRuleDetail:
      'Quotes live Binance USDC/BRL orderbook bid & spread. Since Nov 1, 2026 (BCB Res. 521/2025), Brazilian exchanges hold incoming cross-border transfers in Pending until the recipient submits sender & FX purpose metadata.',
    blocksDirectExchangeDeposit: false,
    recipientChecklist: [
      'Copy your Binance Brazil USDC -> Solana (SPL) deposit address.',
      'If prompted on arrival, complete the 30-second BCB Resolution 521/2025 sender declaration using the ExactHold Memo receipt.',
    ],
    citations: [
      {
        label: 'Binance Brazil New Transfer Rules FAQ',
        url: 'https://www.binance.com/en/support/faq/detail/be91ee498b2c46e090399d7b9e888d82',
        verifiedDate: '2026-11',
      },
    ],
  },
  {
    id: 'bitso-mxn',
    countryCode: 'MX',
    countryName: 'Mexico',
    exchangeName: 'Bitso (SPEI)',
    coingeckoExchangeId: 'bitso',
    fiatCode: 'MXN',
    fiatSymbol: 'MX$',
    fiatName: 'Mexican Peso',
    fiatDecimals: 2,
    defaultFiatAmount: 8500,
    maxFiatAmount: 10000000,
    presetAmounts: [3000, 8500, 20000],
    sampleDealTitle: 'Full-Stack Shopify Storefront Setup',
    bankRailName: 'SPEI (24/7 Instant)',
    preferredTickerBase: 'USDT',
    settlementTokenSymbol: 'USDC',
    safetyLevel: 'amber',
    badgeTitle: 'Auto-Locks USDC · Blocks Solana USDT Loss',
    plainSummary:
      'Bitso accepts USDC on Solana (credited 1:1 to USD Digital Dollars for instant SPEI Peso cash-out), but does NOT support USDT on Solana—sending Solana USDT to Bitso permanently loses funds. ExactHold prices from Bitso live MXN market depth and locks USDC automatically.',
    technicalRuleDetail:
      'Bitso merges USDC 1:1 into USD Digital Dollars internally, so CoinGecko exposes USDT/MXN on Bitso. ExactHold reads Bitso live MXN orderbook depth cross-checked against USDC/USD parity while strictly locking SPL-USDC on-chain.',
    blocksDirectExchangeDeposit: false,
    recipientChecklist: [
      'In Bitso, tap Deposit -> Digital Dollars (USDC) -> Solana network.',
      'Never use a Bitso Tether (USDT) ERC-20 address on Solana—ExactHold locks Solana USDC only to protect your payout.',
    ],
    citations: [
      {
        label: 'Bitso Supported Deposit Networks',
        url: 'https://support.bitso.com/hc/en-us/articles/4419901801748',
        verifiedDate: '2026-12',
      },
      {
        label: 'Bitso Network Safety Guide',
        url: 'https://support.bitso.com/hc/en-us/articles/7293645810836-How-to-deposit-digital-assets-to-Bitso-using-the-correct-network',
        verifiedDate: '2026-12',
      },
    ],
  },
  {
    id: 'valr-zar',
    countryCode: 'ZA',
    countryName: 'South Africa',
    exchangeName: 'VALR (PayShap)',
    coingeckoExchangeId: 'valr',
    fiatCode: 'ZAR',
    fiatSymbol: 'R',
    fiatName: 'South African Rand',
    fiatDecimals: 2,
    defaultFiatAmount: 6500,
    maxFiatAmount: 9000000,
    presetAmounts: [2500, 6500, 18000],
    sampleDealTitle: 'Apartment Security Deposit (Cape Town)',
    bankRailName: 'PayShap / Fast EFT',
    preferredTickerBase: 'USDC',
    settlementTokenSymbol: 'USDC',
    safetyLevel: 'green',
    badgeTitle: 'Green Light · Direct Solana USDC Ready',
    plainSummary:
      'VALR natively accepts Solana USDC with institutional-grade <0.02% USDC/ZAR spread and instant PayShap bank withdrawals.',
    technicalRuleDetail:
      'Direct SPL-USDC deposits clear after standard Solana finality. Under South African FIC Travel Rule guidelines, VALR may ask the recipient to confirm sender name for unhosted wallet inbound transfers.',
    blocksDirectExchangeDeposit: false,
    recipientChecklist: [
      'In VALR Wallet -> USDC -> Deposit, choose Solana (SPL) network.',
      'Confirm sender details inside VALR if prompted by standard Travel Rule banner, then cash out via PayShap.',
    ],
    citations: [
      {
        label: 'VALR Supported Networks Matrix',
        url: 'https://support.valr.com/hc/en-us/articles/10810569257628',
        verifiedDate: '2026-12',
      },
      {
        label: 'VALR Travel Rule Guide',
        url: 'https://support.valr.com/hc/en-us/articles/19225123746716-What-is-the-Travel-Rule',
        verifiedDate: '2026-12',
      },
    ],
  },
  {
    id: 'tokocrypto-idr',
    countryCode: 'ID',
    countryName: 'Indonesia',
    exchangeName: 'TokoCrypto (BI-FAST)',
    coingeckoExchangeId: 'toko_crypto',
    fallbackExchangeId: 'indodax',
    fiatCode: 'IDR',
    fiatSymbol: 'Rp',
    fiatName: 'Indonesian Rupiah',
    fiatDecimals: 0,
    defaultFiatAmount: 5000000,
    maxFiatAmount: 8500000000,
    presetAmounts: [2000000, 5000000, 15000000],
    sampleDealTitle: '3D Character Rigging & Illustration Pack',
    bankRailName: 'BI-FAST Instant IDR',
    preferredTickerBase: 'USDC',
    settlementTokenSymbol: 'USDC',
    safetyLevel: 'green',
    badgeTitle: 'Green Light · Direct Solana USDC Ready',
    plainSummary:
      'TokoCrypto natively supports Solana USDC & USDT deposits with deep IDR liquidity and low-fee Rp 2,500 BI-FAST bank payouts.',
    technicalRuleDetail:
      'Queries CoinGecko exchange ID `toko_crypto` for live USDC/IDR & USDT/IDR bid depth so the seller nets the full Rupiah amount after orderbook spread.',
    blocksDirectExchangeDeposit: false,
    recipientChecklist: [
      'In TokoCrypto Deposit -> USDC, select Solana (SPL) network.',
      'Sell USDC/IDR and withdraw directly to BCA, Mandiri, BRI, or BNI via BI-FAST.',
    ],
    citations: [
      {
        label: 'TokoCrypto Support & Deposit Center',
        url: 'https://support.tokocrypto.com/hc/id',
        verifiedDate: '2026-12',
      },
    ],
  },
  {
    id: 'coinsph-php',
    countryCode: 'PH',
    countryName: 'Philippines',
    exchangeName: 'Coins.ph (InstaPay)',
    coingeckoExchangeId: 'coinspro',
    fiatCode: 'PHP',
    fiatSymbol: '₱',
    fiatName: 'Philippine Peso',
    fiatDecimals: 2,
    defaultFiatAmount: 18000,
    maxFiatAmount: 30000000,
    presetAmounts: [5000, 18000, 45000],
    sampleDealTitle: 'Brand Identity & Motion Logo Package',
    bankRailName: 'InstaPay / GCash',
    preferredTickerBase: 'USDC',
    settlementTokenSymbol: 'USDC',
    safetyLevel: 'red',
    badgeTitle: 'Red Light · BSP Self-Custody Ban (Nov 19, 2026)',
    plainSummary:
      'STOP: Since Nov 19, 2026, Coins.ph blocks all direct crypto transfers to/from self-custody wallets under BSP Travel Rule rules. Sending directly from a Solana escrow vault to Coins.ph will freeze or reject the deposit.',
    technicalRuleDetail:
      'ExactHold actively intercepts direct Coins.ph deposit addresses. To protect PHP purchasing power safely, switch the destination below to a personal self-custody Solana wallet (Phantom / Solflare) first.',
    blocksDirectExchangeDeposit: true,
    safeSelfCustodyRemedy:
      'Route payout to Seller Self-Custody Wallet (Phantom / Solflare) with live ₱ PHP protection—never paste a Coins.ph exchange deposit address.',
    recipientChecklist: [
      'DO NOT paste a Coins.ph deposit address—inbound transfers from non-custodial smart/multisig vaults are blocked.',
      'Use a personal Phantom or Solflare Solana address to receive exact ₱ PHP-worth of USDC safely.',
    ],
    citations: [
      {
        label: 'Coins.ph Official BSP Travel Rule Statement',
        url: 'https://www.coins.ph/en-ph/blog/official-statement-coins-ph-updates-crypto-transfer-policies-to-implement-bsp-travel-rule-regulations',
        verifiedDate: '2026-11-19',
      },
      {
        label: 'Coins.ph Help Center Transfer Rules',
        url: 'https://support.coins.ph/hc/en-us/articles/38460014842649',
        verifiedDate: '2026-12',
      },
    ],
  },
  {
    id: 'luno-ngn',
    countryCode: 'NG',
    countryName: 'Nigeria',
    exchangeName: 'Luno (Nigeria)',
    coingeckoExchangeId: 'luno',
    fiatCode: 'NGN',
    fiatSymbol: '₦',
    fiatName: 'Nigerian Naira',
    fiatDecimals: 0,
    defaultFiatAmount: 450000,
    maxFiatAmount: 800000000,
    presetAmounts: [150000, 450000, 1200000],
    sampleDealTitle: 'Used MacBook Pro M2 Community Sale',
    bankRailName: 'Bank / Peer Off-Ramp',
    preferredTickerBase: 'USDT',
    settlementTokenSymbol: 'USDC',
    safetyLevel: 'red',
    badgeTitle: 'Red Light · Luno Has Zero Solana USDC Support',
    plainSummary:
      'STOP: Luno only supports USDC on Ethereum (ERC-20) and has NO Solana USDC or Solana USDT deposit support. Sending Solana USDC directly to Luno causes permanent loss of funds—route to a personal Solana wallet instead (priced from live NGN market rates adjusted to USDC).',
    technicalRuleDetail:
      'Verified against Luno Official Network Matrix: Luno supports native SOL, Zar Supercoin, and ERC-20 USDC only (while exposing USDT/NGN spot quotes). ExactHold converts live NGN quotes via USDC/USDT parity, blocks direct Luno deposits, and routes Solana USDC safely to a self-custody wallet.',
    blocksDirectExchangeDeposit: true,
    safeSelfCustodyRemedy:
      'Route payout to Seller Self-Custody Wallet (Phantom / Solflare) in Solana USDC with live ₦ NGN protection—never send Solana USDC directly to Luno.',
    recipientChecklist: [
      'DO NOT send Solana USDC or USDT to Luno—Luno USDC is ERC-20 only.',
      'Receive into a personal Solana wallet (Phantom / Solflare) first.',
    ],
    citations: [
      {
        label: 'Luno Official Supported Networks Matrix',
        url: 'https://guide.luno.com/hc/en-gb/articles/24966416910109',
        verifiedDate: '2026-12',
      },
    ],
  },
];

export function isValidCorridorId(id: string): boolean {
  return EXCHANGE_CORRIDORS.some((c) => c.id === id);
}

export function getCorridorById(id: string): ExchangeCorridor {
  return EXCHANGE_CORRIDORS.find((c) => c.id === id) ?? EXCHANGE_CORRIDORS[0];
}
