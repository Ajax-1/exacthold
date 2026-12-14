# ExactHold — Local-Currency Protected Payments & Automatic FX Cushion Refunds on Solana

> **Live Demo**: https://exacthold.vercel.app (no wallet or test tokens needed)  
> **Track**: Long Tail: Consumer Apps with CoinGecko Data (CoinGecko × Superteam Hackathon)  
> **One-Line Pitch**: *"Agree in Reais, Pesos, Rand, or Rupiah. Lock safely on Solana. When delivered, the seller gets their exact local-currency cash-out amount—and every unused cent of FX cushion automatically returns to the buyer."*

![ExactHold Step 1 — Local-Currency Agreement & Corridor Safety Check](docs/screenshots/01-agree-and-corridor-check.png)

---

## 1. The Everyday Problem ExactHold Solves

Paying for freelance work, rental security deposits, or community secondhand items across borders with stablecoins breaks down for everyday people in two painful ways:

1. **Local-Currency Purchasing Power Drift & Orderbook Spread Shortfalls**:  
   Real-world agreements are priced in local bills (`R$ 1,500 BRL`, `MX$ 8,500 MXN`, `R 6,500 ZAR`, `Rp 5,000,000 IDR`), not abstract USD. Over a 3-to-7-day delivery window, emerging-market currencies routinely move `4%–7%` against USD, and local exchange spreads or regional basis take another bite—leaving the seller short of their rent or invoice even when paid "on time."
2. **Silent Exchange Deposit Traps (Burned or Frozen Funds)**:  
   Everyday recipients cash out through domestic exchanges (`Foxbit`, `Binance Brazil`, `Bitso`, `VALR`, `TokoCrypto`, `Coins.ph`, `Luno`), each enforcing different network and Travel Rule policies:
   - **Bitso (Mexico)** & **Foxbit (Brazil)** support **Solana `USDC`** (`SPL`), but **do not support `USDT` on Solana**—sending SPL-USDT causes permanent loss of funds.
   - **Coins.ph (Philippines)** strictly prohibited direct transfers to/from unhosted self-custody wallets starting **November 19, 2026** under BSP Travel Rule enforcement.
   - **Luno (Nigeria)** supports `USDC` exclusively on Ethereum (`ERC-20`), with zero Solana `USDC`/`USDT` deposit support.

**ExactHold** hides all of this complexity behind a clean, three-step consumer flow anyone can use without crypto jargon:
1. **Agree in Local Currency & Check Corridor Safety**: Choose the seller's cash-out corridor, block dangerous deposit routes before locking a cent, and quote against real local exchange bid depth (with automatic cash-out liquidity caps and slippage warnings).
2. **Lock Safely with a Refundable Rate Cushion**: Lock base `USDC` plus an empirical 30-day (`721h`) exchange-rate cushion inside a non-custodial **Solana `2-of-3 SPL Multisig`** using a single signature.
3. **Delivery Split — or 100% Non-Delivery Refund**:
   - **Delivered**: ExactHold checks the live CoinGecko exchange bid at that exact second, pays the seller the exact `USDC` needed to cash out `100%` of the agreed local currency, and **automatically refunds every unused micro-USDC of the rate cushion (plus Vault account rent) back to the buyer** in one atomic Solana transaction.
   - **Seller Didn't Deliver**: Once the protection window (`lockedAt + horizonHours`) expires without delivery, `Buyer + ExactHoldArbiter` co-sign (`2-of-3`) to return `100%` of the vault (`base + cushion`) to the buyer and close the Vault Token Account.

![Coins.ph Red-Light Safety Intercept, Orderbook Liquidity Cap & 30-Day Cushion Proof](docs/screenshots/02-coinsph-redlight-and-math-drawer.png)

![Step 3 Delivery Outcome (Instant Demo Mainnet Simulation) — Exact Seller Local Payout & Partial Unused Cushion Refund](docs/screenshots/03-solana-atomic-split-and-refund.png)

![Step 3 Non-Delivery Refund Outcome (Instant Demo Mainnet Simulation) — 100% Escrow Returned to Buyer After Protection Window Expiry](docs/screenshots/04-non-delivery-full-refund.png)

---

## 2. Quick Start (Runs Out-of-the-Box with Zero Manual Faucets or Keys Required)

Judges can test the entire end-to-end flow immediately—either via **"Try Instant Live Demo"** in the browser (zero wallet or test tokens needed) or locally via `git clone`:

```bash
git clone https://github.com/Ajax-1/exacthold.git
cd exacthold
cp .env.example .env.local
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### Environment Variables (`.env.example`)

```env
# 1. Optional: CoinGecko Analyst / Pro API key (server-side only; never exposed to browser).
# If omitted or left as placeholder, ExactHold automatically falls back to
# CoinGecko's public v3 API + GeckoTerminal's public v2 API!
COINGECKO_PRO_API_KEY=your_coingecko_pro_api_key_here
COINGECKO_PRO_BASE_URL=https://pro-api.coingecko.com/api/v3

# 2. Dedicated Arbiter & Ticket HMAC Secret (Required ONLY for Mainnet live-wallet escrow):
# Generate via `openssl rand -hex 32` (>= 32 chars, strictly separate from COINGECKO_PRO_API_KEY).
# When omitted or left as placeholder, Mainnet live-wallet mode is disabled while Instant Demo
# and Solana Devnet remain active using an ephemeral per-process CSPRNG secret.
EXACTHOLD_HMAC_SECRET=your_exacthold_hmac_secret_here

# 3. Solana RPC Endpoints:
SOLANA_RPC_URL=https://solana-rpc.publicnode.com
SOLANA_DEVNET_RPC_URL=https://api.devnet.solana.com

# 4. Optional Devnet Demo Sponsor Secret Key (server-only):
# DEMO_SPONSOR_SECRET_KEY=
# ENABLE_AUTO_DEVNET_AIRDROP=false
# DISABLE_AUTO_DEVNET_AIRDROP=true
```

### Scripts

- `npm run dev` — Start local development server on `http://localhost:3000`
- `npm test` — Run Vitest unit & property-based conservation test suite (`src/lib/__tests__/exacthold.test.ts`)
- `npm run lint` — Run strict TypeScript typecheck (`tsc --noEmit`)
- `npm run build` — Run production Next.js build verification

---

## 3. How CoinGecko API is Used

CoinGecko API is the live pricing, volatility, and token-safety brain of ExactHold—without it, neither the locked escrow principal nor the atomic dual-way settlement split can be computed. All requests run strictly through a server-side proxy (`src/lib/server/coingecko.ts`) protected by **Stale-While-Revalidate (SWR) caching + In-Flight Request Coalescing** (`src/lib/server/cache.ts`), keeping `COINGECKO_PRO_API_KEY` 100% isolated from client bundles:

1. **`GET /exchanges/{id}/tickers?coin_ids=usd-coin,tether&depth=true`**  
   Fetches live orderbook prices, bid-ask spreads (`bid_ask_spread_percentage`), `-2%` liquidity depth (`cost_to_move_down_usd`), and 24h USD volume across regional venues (`foxbit`, `binance`, `bitso`, `valr`, `toko_crypto`, `coinspro`, `luno`). Filters out stale, anomalous, negative-spread, or wide (`>5%`) pairs, enforces **orderbook-depth cash-out caps & slippage warnings** so oversized deals cannot exceed regional liquidity, and transparently bridges `USDT`-quoted local books (`Bitso MXN`, `Luno NGN`) into on-chain Solana `USDC` locks via live `USDC/USDT` USD parity.
2. **`GET /coins/usd-coin/market_chart?vs_currency={fiat}&days=30`**  
   Retrieves `~721` hourly `USDC/{Fiat}` observations over the past 30 days to compute the **two-sided 95th-percentile absolute log-return volatility** $|\ln(P_{t+H}/P_t)|_{95\%}$ across the chosen protection window ($H \in \{24\text{h}, 72\text{h}, 168\text{h}\}$). Using two-sided volatility prevents a one-directional 30-day USD rally from outputting a false `0.00%` cushion.
3. **`GET /simple/price?ids=usd-coin,tether,solana&vs_currencies=usd,brl,mxn,zar,idr,php,ngn&include_24hr_change=true&precision=full`**  
   Queries full-precision reference rates (`precision=full`) to measure local exchange basis against global mid-market rates and compute exact unbuffered shortfall risk.
4. **`GET /onchain/networks/solana/tokens/{mint}/info`** *(keyless fallback: `api.geckoterminal.com/api/v2`)*  
   Powers the pre-lock Solana funding token check—inspecting `gt_score`, holder count, and string `"yes"` / `"no"` `mint_authority` & `freeze_authority` flags (properly distinguishing regulated fiat stablecoins like Circle `USDC` from unverified freeze-enabled SPL tokens).
5. **`GET /onchain/networks/solana/tokens/{mint}?include=top_pools` & `/onchain/simple/networks/solana/token_price/{mint}`**  
   Verifies top Solana DEX pool USD reserves (`reserve_in_usd`) and live on-chain token prices so buyers holding `SOL`, `BONK`, or `JUP` know whether pool depth safely supports conversion into `USDC` without slippage cliffs.

> **Attribution & Independent Computation Compliance**: Every market and on-chain view displays clickable `"Data by CoinGecko API"` (`https://www.coingecko.com/en/api`) and `"On-chain data provided by GeckoTerminal"` (`https://www.geckoterminal.com`) badges, alongside an explicit disclosure that FX cushion percentages, cash-out estimates, and corridor safety badges are computed independently by ExactHold.

---

## 4. How Solana is Used

ExactHold uses **native Solana SPL Token primitives** (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) and **`SPL Memo`** (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`)—requiring zero unaudited custom programs while working identically on Mainnet-Beta and Devnet:

1. **Deterministic `2-of-3 SPL Multisig` Vaults (`src/lib/solana/escrowTransactions.ts`)**:  
   Both the `355`-byte `2-of-3 SPL Multisig` (`[Buyer, Seller, ExactHoldArbiter]`, threshold `M = 2`) and the `165`-byte `Vault Token Account` are derived deterministically via `PublicKey.createWithSeed` anchored on `buyerPubkey`. In connected-wallet and Solana Blink locks, `ExactHoldArbiter` partially co-signs the `EXACTHOLD:LOCK` Memo (`~60s` blockhash lifetime) before the buyer signs once in Phantom/Solflare, preventing delayed pre-aged ticket replays.
2. **Penny-Exact (`10^-6` micro-USDC) Atomic Settlement, Dust-Griefing Protection, Non-Delivery Full Refund & Rent Reclaim**:  
   - **Delivery Release (`/api/escrow/demo-release` & `/api/escrow/wallet-release`)**: Upon delivery confirmation, `Buyer` and `ExactHoldArbiter` co-sign (`2-of-3`) a single atomic `VersionedTransaction` that reads the live on-chain `Vault Token Account` balance, transfers exact `sellerPayoutUsdcMicro` (`ceil(agreedFiat / liveSettlementBid * 10^6)`, capped at `totalLockedUsdcMicro`) to `Seller`, sweeps the full remaining `onChainVaultMicro - sellerPayoutUsdcMicro` (including any unsolicited `1 µUSDC` dust so `CloseAccount` never hits `0xb`) back to `Buyer`, executes `CloseAccount` **strictly on the `165`-byte `Vault Token Account`** (never on the `355`-byte `Multisig` state account), and records an `EXACTHOLD:SETTLE` Memo.
   - **Non-Delivery Full Refund (`/api/escrow/demo-refund` & `/api/escrow/wallet-refund`)**: Once the protection window (`lockedAt + horizonHours`) expires without delivery (verified against the vault's on-chain initialization `blockTime` and signature history), `Buyer` and `ExactHoldArbiter` co-sign (`2-of-3`) an atomic `EXACTHOLD:REFUND` `VersionedTransaction` returning `100%` of the vault's on-chain balance to `Buyer` and closing the `Vault Token Account`.
3. **Arbiter Key Isolation & Honest Execution Modes**:
   - **Dedicated `EXACTHOLD_HMAC_SECRET` Guard**: Server-side ticket HMACs and `ExactHoldArbiter` key derivation never fall back to `COINGECKO_PRO_API_KEY` or any hardcoded constant. If `EXACTHOLD_HMAC_SECRET` (`>= 32` chars) is not configured, Mainnet live-wallet mode (and Mainnet Blink signing) is automatically disabled while Instant Demo and Solana Devnet run safely on a per-process CSPRNG secret.
   - **Connected Wallets (`Phantom` & `Solflare`)**: Full non-custodial signing on Devnet and Mainnet-Beta (`/api/escrow/wallet-lock`, `/api/escrow/wallet-release`, `/api/escrow/wallet-refund`, `/api/escrow/wallet-recover`).
   - **Zero-Wallet Instant Demo (`/api/escrow/demo-lock`, `/api/escrow/demo-release`, `/api/escrow/demo-refund`)**: Broadcasts real transactions on Solana Devnet with Solana Explorer links whenever `DEMO_SPONSOR_SECRET_KEY` holds `>= 0.015 SOL` (or if `ENABLE_AUTO_DEVNET_AIRDROP=true` succeeds on a custom faucet RPC); otherwise skips `410 Gone` public Devnet faucets for sub-second cold starts and runs **honestly labeled Solana Mainnet pre-flight simulation (`"Simulated on Solana Mainnet · No funds moved"`)**.
   - **Solana Actions / Blinks (`/actions.json` & `/api/actions/escrow`)**: Exposes every ExactHold deal as a Solana Action v2.2 endpoint supporting `body.data` form parameters, self-custody override (`allowSelfCustody=true`), Action Chaining (`links.next`), and stateless on-chain signature ticket recovery for Blink release and refund.

---

## 5. Six-Country Exchange Corridor Safety Matrix

| Country | Local Venue & Rail | Safety Status | Policy & ExactHold Guardrail | Official Reference |
| :--- | :--- | :---: | :--- | :--- |
| **Brazil** (`BRL`) | Foxbit / Binance (`Pix`) | Amber Guardrail | Locks Solana `USDC` (Foxbit rejects SPL-`USDT`) + includes **BCB Res. No. 521/2025** FX declaration checklist | [Foxbit Networks](https://faq.foxbit.com.br/hc/pt-br/articles/36399753206029-Redes-para-dep%C3%B3sito) · [BCB 521/2025 FAQ](https://www.binance.com/en/support/faq/detail/be91ee498b2c46e090399d7b9e888d82) |
| **Mexico** (`MXN`) | Bitso (`SPEI`) | Amber Guardrail | Quotes Bitso `USDT/MXN` bid + parity check, while **strictly locking Solana `USDC`** (Bitso burns SPL-`USDT`) | [Bitso Supported Networks](https://support.bitso.com/hc/en-us/articles/4419901801748) |
| **South Africa** (`ZAR`) | VALR (`PayShap`) | Green Ready | Native Solana `USDC` supported (`<0.02%` spread) + standard FIC Travel Rule sender prompt | [VALR Networks](https://support.valr.com/hc/en-us/articles/10810569257628) |
| **Indonesia** (`IDR`) | TokoCrypto (`BI-FAST`) | Green Ready | Native Solana `USDC` (`toko_crypto` book) with instant BI-FAST Rupiah payout | [TokoCrypto Help](https://support.tokocrypto.com/hc/id) |
| **Philippines** (`PHP`) | Coins.ph (`InstaPay`) | **Red Intercept** | **Blocks direct exchange deposit** (Nov 19, 2026 BSP ban on self-custody transfers); 1-click switch to personal Solana wallet | [Coins.ph BSP Statement](https://www.coins.ph/en-ph/blog/official-statement-coins-ph-updates-crypto-transfer-policies-to-implement-bsp-travel-rule-regulations) |
| **Nigeria** (`NGN`) | Luno (`NGN`) | **Red Intercept** | **Blocks direct exchange deposit** (Luno `USDC` is `ERC-20` only; zero Solana `USDC`/`USDT`); 1-click switch to personal wallet | [Luno Network Matrix](https://guide.luno.com/hc/en-gb/articles/24966416910109) |
