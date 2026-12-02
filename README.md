# Nexora Hub — automated middleman Discord bot

Purple / black / white deal-management bot for a Roblox middleman server. **Runs in DEMO mode by default: no real money is ever handled.**

## Auto-MM flow (panel button → release)
1. `.panel` (admin) posts the coin panel (one **Start** button per coin/network) in `PANEL_CHANNEL_ID`.
2. Start opens a private room: Deal Started, Safety Warning, Close, then **Deal Type** dropdown (In-Game, Exchange, Counter Strike, Robux, Other).
3. Creator adds the other trader (user picker or user ID/ping) → each trader picks Sender or Receiver → one describes the deal, the other accepts/declines → USD amount → both confirm.
4. Deals over `FEE_THRESHOLD_USD` (50) pay a flat `FEE_USD` ($2); deals over `FEE_PERCENT_OVER_USD` (250) pay `FEE_PERCENT`% (2%). The sender chooses who pays and the receiver confirms: and both traders must pick the same payer: sender (sender sends amount + fee), receiver (receiver gets amount − fee) or split. **Only coins in `FEE_ASSETS` (default `USDT,USDC`) pay the fee; LTC, SOL and ETH deals are free.**
5. **Deal Summary** + **Payment Invoice** (provider-issued address, crypto amount, exchange rate, QR). Then **Transaction Detected** (tx hash, amount, required confirmations — an on-chain observation only), then **Payment Received** ("secured" only after the provider confirms escrow) with **Release** / **Cancel**.
6. Release (sender only) → "Are you sure?" → visible 60 s countdown the releaser can cancel → release approved at the provider.
7. The receiver presses **Provide address** (format-checked, then an explicit confirmation) → payout requested from the provider → provider confirms completion → deal completed, published to `#completed-deals`.
**Cancel** after payment is handled as a dispute: refunds are decided by the provider, not by the bot or staff.
The bot only calculates and displays amounts and requests release; the provider holds and moves funds and collects the fee. In demo mode the address is a visibly fake placeholder and `/staff simulate` plays the provider's payment events.

## What it does
- `/deal` (or the panel's **Start a deal** button): modal for Roblox usernames, item, value (`25.00 USD`), crypto + network → proposal embed → **both parties confirm** → private deal room with a live status embed.
- Statuses: Waiting for both parties → Awaiting external provider verification → Verification pending → Completed, plus Disputed and Cancelled. Illegal transitions are rejected in code and completed/cancelled deals are locked by a DB trigger.
- Verification shows **blockchain observations** and **provider escrow confirmation** separately. The bot says funds are secured only when the provider has confirmed it; otherwise every deal embed states "Funds are NOT confirmed as secured".
- Completion happens **only** from a signature-verified provider event, and only after the provider confirmed funding. Duplicate/replayed events are no-ops (event-ID dedupe + conditional update), so a deal completes and publishes once.
- `#completed-deals` post: deal ID, both Discord usernames, middleman, date. No item, value, crypto, wallet or provider data.
- `/vouch` (also a button): only participants of a provider-completed deal, one per person per deal, rating 1–5, stored immutably.
- Support tickets (`/ticket`), disputes (`/dispute`, button), evidence (`/evidence`, button), staff-assist buttons, transcripts (SHA-256 stored + sent to transcript channel), private staff review channel per dispute.
- Staff: Owner, Administrator, Senior Middleman, Middleman, Support, Trial Staff mapped to Discord role IDs. `/staff history|activity|claim|cancel|simulate|audit|backup`, `/panel`.

| Capability | Minimum role |
|---|---|
| Handle tickets | Trial Staff |
| Review disputes, view deal history, see deal rooms | Support |
| Claim deals | Middleman |
| Cancel deals (pre-funds), view others' activity | Senior Middleman |
| Panel, backup, audit verify, demo simulate | Administrator |

Guild owner is treated as Owner. Denied attempts are written to the audit log.

## Money safety (by design)
The bot has no wallet code, never sees keys/seed phrases/passwords, never signs or transfers anything, and has no command that releases funds. Disputes are recorded and **referred to the provider**; staff cannot resolve them. Screenshots are stored as evidence only.

## Records
`audit_log` is append-only (DB triggers block UPDATE/DELETE) and hash-chained; `/staff audit` re-verifies the chain, so even DB-level edits are detectable. Deals, evidence, vouches and webhook events cannot be deleted or rewritten. Simulated events are flagged `simulated` everywhere.

## Real-money mode: NOT enabled, no provider bundled
Live mode is a **self-custody Litecoin wallet** (`src/providers/ltc.js`): the bot derives one deposit address per deal from an HD seed, watches the chain through the public litecoinspace.org API, marks funds "secured" only after `LTC_CONFIRMATIONS` confirmations of at least the quoted amount, and signs + broadcasts the payout itself after the sender releases and the receiver confirms an address. The payout pays the receiver everything except the service fee (sent to the fee address) and the network fee. **The seed controls all deposits: you carry the custody and legal risk.**

Enable it with `NEXORA_MODE=live`, `LIVE_MODE_ACK=I_ACCEPT_SELF_CUSTODY_RISK_OF_HOLDING_USER_FUNDS` and, optionally, `LTC_NETWORK` (**`testnet` by default** — set `mainnet` only after a full testnet run), `LTC_MNEMONIC` (otherwise a phrase is generated on the data volume on first start; the owner reads it once with `/staff wallet`), `LTC_TREASURY_ADDRESS` (fee address, default: a second address of the same wallet), `LTC_CONFIRMATIONS` (2), `LTC_MAX_DEAL_USD` (100), `LTC_UNDERPAY_TOLERANCE` (0.005). Live mode offers LTC only. Back up the phrase offline; losing it loses funds in flight. Disputes and refunds are decided by the owner with `/staff refund` (sweeps a deal address to an address you choose, audited).

### Webhook contract — `POST /webhooks/provider`
Header `X-Nexora-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`, 5-minute tolerance, constant-time compare, 64 KB limit, 60 req/min per IP. Body:
`{"id":"unique-event-id","type":"funds.observed|funds.confirmed_on_chain|escrow.funded|escrow.completed|escrow.disputed|escrow.cancelled","reference":"<provider ref>","confirmations":1,"txid":"...","amount":"0.04852013","required_confirmations":1}` (txid/amount/required_confirmations optional). `escrow.completed` is rejected until the receiver has submitted a payout address.
Only `escrow.*` events from the provider change escrow state; `funds.*` are labelled observations.

## Setup
1. Discord Developer Portal: create an application + bot, copy token and application ID. Invite with scopes `bot applications.commands` and permissions: Manage Channels, View Channels, Send Messages, Embed Links, Attach Files, Read Message History. No privileged intents are needed.
2. In your server create: a deal category, dispute category, ticket category, and channels `#completed-deals`, `#vouches`, `#staff-log`, `#transcripts` (make the last two staff-only). Create the six staff roles. Copy IDs (Developer Mode).
3. Fill variables from `.env.example`. Commands register automatically on startup (`npm run deploy-commands` does it manually).
4. Run `/panel` in your public channel.

## Deploy on Railway
1. Push this repo to GitHub, create a Railway service from it (`railway.json` sets start command, `/health` check and restart-on-failure).
2. **Add a Volume mounted at `/data`** and set `DATA_DIR=/data` — SQLite lives there, as do backups in `/data/backups` (VACUUM snapshots every `BACKUP_INTERVAL_HOURS`, `BACKUP_KEEP` retained). Without a volume, data is lost on redeploy.
3. Add the variables above in the service's Variables tab. Never commit secrets.
4. Generate a public domain only if you need the webhook endpoint. `/health` returns 503 until Discord is connected.
Crash recovery: unknown fatal errors exit and Railway restarts; on startup, completed deals missing their `#completed-deals` post are re-published. Restore a backup by copying a snapshot over `/data/nexora.sqlite` while stopped.

## Develop / test
`npm i && npm test` (no Discord token needed). `DATA_DIR=./data npm start` runs HTTP + health without a token.
Layout: `src/core` (deal state machine, audit, validation, permissions, rate limits), `src/providers`, `src/web` (health + webhook), `src/discord` (UI, rooms, handlers, commands), `src/jobs` (backups).

## Tested vs not tested
Tested (automated): state machine and every status, duplicate/replayed completion, webhook signature (bad/stale/replay/oversize), permissions for every staff command, vouch rules, audit tamper detection, backups, validation, rate limits, and the full deal → dispute → completed → vouch flow through the real handlers using **fake Discord objects**.
**Not tested:** anything against the live Discord API (channel permissions as Discord enforces them, modal rendering, command registration) — it needs your bot token and server. No real provider is integrated or tested.

## Payout safety (live mode) and recovery

**Production warning: live mode holds real funds in self-custody wallets. It has had no independent security review. Get one from a qualified professional before putting meaningful money through it, keep `LTC_NETWORK=testnet` until a full testnet run passes, and back up `/data/wallet.json` and the recovery phrase.**

- **Sign, store, then send.** Every payout and refund transaction (LTC, EVM, SOL) is signed and written to the database *before* it is broadcast. A timeout, crash or Railway restart only ever re-sends those exact bytes; a new transaction is built only when the network definitely refused the old one (or, on Solana, when its blockhash expired and it never landed).
- **EVM payouts** store the receiver leg and the fee leg separately (`evm_legs`). If the fee leg is refused after the receiver was paid, the deal enters the explicit `partial` state: the receiver is never paid again, and only the refused fee leg is signed again (up to 3 times) once the receiver leg is mined. After that it stays `partial` and staff must resolve it by hand (the audit log has `fee.rejected`).
- **Completion policy.** A deal completes only when the payout has `PAYOUT_CONFIRMATIONS` confirmations (default 1, range 1-100) on LTC and EVM (every leg). If the chain cannot report a confirmation depth, or the RPC is down, the deal is NOT completed. **Solana ignores `PAYOUT_CONFIRMATIONS`: a SOL payout completes only when the cluster reports it `finalized`.**
- **Refund completion.** A refund the network (RPC) accepted is **pending**, not done. The deal is cancelled and refunded only when the provider reports it **confirmed**: LTC and EVM at `PAYOUT_CONFIRMATIONS` (mined and successful for EVM; missing depth never counts), SOL only when **finalized**. Until then the cancel request stays `refunding` (locked) and the room is told the refund is waiting for confirmation. Each refund is in exactly one state: `confirmed`; `pending` (accepted, waiting); `uncertain` (signed and stored, acceptance unknown; stays locked, the same bytes are re-sent); `failed` (rejected, reverted, errored or expired, so nothing moved: the lock is released and the sender is asked for the address again). A settler runs at boot and every 15 s, reads the cancel request and the wallet from the database, and finishes or re-opens each refund, so a Railway restart loses nothing. The staff `refund` command only submits and reports the state; it never cancels the deal.
- **Refunds** that are uncertain (the broadcast may have been accepted) stay locked, both in the wallet and in the cancel request, and the same transaction is re-sent automatically. The lock opens only when the chain settles it, or when the transaction is proven refused or expired. Staff should always check the deal address on an explorer first (`sweep.uncertain`, `cancel.refund_uncertain` in the audit log).
- **Rewards payouts** run one at a time and reserve the coins they spend; an uncertain broadcast is never retried automatically.
- **Release vs cancel.** A release never fires while a cancel request exists, and a cancel is re-checked inside the per-deal lock.
- **Configuration.** Every numeric variable is validated (finite, within its range). A bad value falls back to its documented default with a warning in the log, never to 0, NaN or Infinity. Ranges: `PORT` 1-65535, `ETH_CONFIRMATIONS`/`BSC_CONFIRMATIONS` 1-500, `LTC_CONFIRMATIONS` and `PAYOUT_CONFIRMATIONS` 1-100, `LTC_MAX_DEAL_USD`/`MAX_DEAL_USD` 1-1,000,000, `RELEASE_DELAY_SEC` 1-3600, `LTC_UNDERPAY_TOLERANCE` 0-0.1, `FEE_PERCENT` 0-50, `FEE_USD` 0-1000, `STATUS_*` amounts 0 and up to their caps. Deal caps apply to the fee assets (`FEE_ASSETS`, default USDT and USDC); LTC, SOL and ETH are uncapped by design.
- **Shutdown.** On SIGTERM the bot waits briefly for in-flight work, flushes the SQLite WAL and closes the database. Anything mid-way is recovered from the database on the next start.

## Multi-coin (live)
Supported: LTC, ETH, USDT/USDC (ERC-20), USDT (BEP-20), SOL. All wallets derive from one recovery phrase. Set `ENABLED_COINS` (comma list of panel keys) to choose which appear; default is `LTC`. Token payouts need the gas wallet (shown by `/staff wallet`) funded with a little ETH and BNB. ETH and BSC share the same deal address, so senders must use the right network. EVM and SOL always use mainnet.

## Activity tracking
- Every member message (not bots, webhooks or system messages) is counted per day. `.leaderboard [today|week|month|all]` (alias `.top`) and `.messages [@user]` are public.
- The bot records when a member equips this server's tag, and when their custom status contains `STATUS_PHRASE` (default `.gg/nexora`). `.tag [@user]` shows times used, total time, longest and when it started; `.tags` ranks everyone by total time (staff only).
- Counting starts when this version is deployed; older messages are not backfilled. The status needs the **Presence Intent** enabled in the Discord Developer Portal; the tag only needs the Server Members intent. Offline members hide their status, so an offline member's status session stays open until they show a different status.

## Status rewards

`.status` (staff) posts the Status Rewards panel. Members press **Start Earning** while showing `.gg/nexora` as their custom status and Online or Do Not Disturb. Time adds up (checked every minute, needs the Presence intent). **Request Payout** reserves the balance and posts it to `STATUS_PAYOUT_CHANNEL_ID` (falls back to the staff log) with Mark paid and Reject buttons. The bot never sends this money; staff pay by hand. Rejecting returns the amount to the member's balance. Pay: `STATUS_PAY_DAILY` per full 24 h, plus `STATUS_PAY_WEEK_BONUS` per full 7 days, minimum `STATUS_MIN_PAYOUT`.

Earning from the status needs the role in `STATUS_ROLE_ID` (default `1574324490236596314`). Without it Start Earning and Request Payout are refused, and time stops counting for anyone who loses the role.

## Continuous integration

`.github/workflows/ci.yml` runs `npm ci` and `npm test` (Node 22) on every push and pull request. Tests use mocked chains and in-memory databases only; no real funds are involved.

## Owner manual release

The owner (`1388903925184331848`, plus `OWNER_USER_IDS`) can reply to a deal's release message with `.release`. It releases the funded deal at once, without the sender's click or the countdown, and is recorded in the audit log as `release.owner_override`. The funds still go only to the receiver's confirmed address. It is refused while a cancel request is open, and a second `.release` never releases twice. Anyone else typing it gets no answer.
