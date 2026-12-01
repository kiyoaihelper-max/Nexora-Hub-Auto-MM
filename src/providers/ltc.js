// Self-custody Litecoin escrow wallet (HD, P2WPKH). The bot generates one deposit address per deal, watches the
// chain through the public litecoinspace.org API (Esplora), and signs + broadcasts the payout itself.
// RISK: the seed controls every deposit. Keep it out of logs/code, back it up offline, and cap deal size.
import fs from 'node:fs';
import { dealCapFor } from '../core/fees.js';
import path from 'node:path';
import crypto from 'node:crypto';
import * as bitcoin from 'bitcoinjs-lib';
import { BIP32Factory } from 'bip32';
import { ECPairFactory } from 'ecpair';
import * as ecc from 'tiny-secp256k1';
import * as bip39 from 'bip39';
import { log } from '../logger.js';
import { audit } from '../core/audit.js';

bitcoin.initEccLib(ecc);
const bip32 = BIP32Factory(ecc);
const ECPair = ECPairFactory(ecc);

export const NETWORKS = {
  mainnet: {
    net: { messagePrefix: '\x19Litecoin Signed Message:\n', bech32: 'ltc', bip32: { public: 0x019da462, private: 0x019d9cfe }, pubKeyHash: 0x30, scriptHash: 0x32, wif: 0xb0 },
    coin: 2, api: 'https://litecoinspace.org/api', explorer: 'https://litecoinspace.org',
    blockbook: 'https://litecoinblockexplorer.net/api/v2', // fallback when the primary is down
    blockcypher: 'https://api.blockcypher.com/v1/ltc/main', // second fallback (free tier: ~200 calls/hour, so it is cached)
  },
  testnet: {
    net: { messagePrefix: '\x19Litecoin Signed Message:\n', bech32: 'tltc', bip32: { public: 0x043587cf, private: 0x04358394 }, pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef },
    coin: 1, api: 'https://litecoinspace.org/testnet/api', explorer: 'https://litecoinspace.org/testnet',
  },
};
const SAT = 1e8; const DUST = 546;
const eid = (...p) => crypto.createHash('sha256').update(p.join('|')).digest('hex').slice(0, 40); // event ids must be <= 100 chars
export const toSat = (s) => Math.round(Number(s) * SAT);
export const fromSat = (n) => (n / SAT).toFixed(8);

/** Load the wallet mnemonic: env var first, otherwise a file on the volume (created on first live start). */
export function loadMnemonic(cfg) {
  if (cfg.ltc.mnemonic) { if (!bip39.validateMnemonic(cfg.ltc.mnemonic)) throw new Error('LTC_MNEMONIC is not a valid BIP39 phrase'); return { mnemonic: cfg.ltc.mnemonic, source: 'env' }; }
  const file = path.join(cfg.dataDir, 'wallet.json');
  if (fs.existsSync(file)) return { mnemonic: JSON.parse(fs.readFileSync(file, 'utf8')).mnemonic, source: 'file' };
  const mnemonic = bip39.generateMnemonic(256);
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mnemonic, created: new Date().toISOString() }), { mode: 0o600 });
  log.warn('New LTC wallet generated on the data volume. Owner must run /staff wallet-backup and store the phrase offline.');
  return { mnemonic, source: 'generated' };
}

export class LtcWallet {
  name = 'Nexora LTC Wallet';
  live = true;
  constructor(cfg, db, { fetchImpl = fetch, mnemonic } = {}) {
    this.cfg = cfg; this.db = db; this.fetch = fetchImpl;
    const base = NETWORKS[cfg.ltc.network]; if (!base) throw new Error(`LTC_NETWORK must be mainnet or testnet`);
    this.n = { ...base, api: cfg.ltc.apiUrl || base.api }; // LTC_API_URL: any Esplora-compatible endpoint
    const m = mnemonic ?? loadMnemonic(cfg); this.mnemonic = m.mnemonic; this.source = m.source;
    this.root = bip32.fromSeed(bip39.mnemonicToSeedSync(this.mnemonic), this.n.net);
    db.exec(`CREATE TABLE IF NOT EXISTS ltc_wallet(idx INTEGER PRIMARY KEY, deal_id TEXT UNIQUE NOT NULL, address TEXT UNIQUE NOT NULL,
      expected_sat INTEGER, required_conf INTEGER, rate_usd TEXT, funded INTEGER NOT NULL DEFAULT 0, seen_txids TEXT NOT NULL DEFAULT '[]',
      payout_state TEXT, payout_txid TEXT, payout_error TEXT, created_at TEXT NOT NULL)`);
    for (const col of ['payout_sat INTEGER', 'payout_hex TEXT', 'payout_at TEXT', 'sweep_sent INTEGER NOT NULL DEFAULT 0']) { try { db.exec(`ALTER TABLE ltc_wallet ADD COLUMN ${col}`); } catch { /* column already exists */ } }
    this.treasury = cfg.ltc.treasury || this.#addr(this.#key(1, 0));
    this.validateAddress(this.treasury);
  }
  // m/84'/coin'/account'/0/index  — account 0 = deal deposits, account 1 = fee treasury (unless overridden)
  #key(account, index) { return this.root.derivePath(`m/84'/${this.n.coin}'/${account}'/0/${index}`); }
  #addr(node) { return bitcoin.payments.p2wpkh({ pubkey: Buffer.from(node.publicKey), network: this.n.net }).address; }
  validateAddress(a) {
    try { bitcoin.address.toOutputScript(a, this.n.net); } catch { throw new Error(`That is not a valid Litecoin ${this.cfg.ltc.network} address.`); }
    return a;
  }
  explorerTx(txid) { return this.cfg.ltc.network === 'mainnet' ? `https://live.blockcypher.com/ltc/tx/${txid}/` : `${this.n.explorer}/tx/${txid}`; }
  /** What the completed-deals post shows: the payout transaction and what the receiver got. */
  payoutInfo(dealId) {
    const w = this.db.prepare('SELECT payout_txid, payout_sat FROM ltc_wallet WHERE deal_id=?').get(dealId);
    if (!w?.payout_txid) return null;
    return { txid: w.payout_txid, url: this.explorerTx(w.payout_txid), explorerName: this.cfg.ltc.network === 'mainnet' ? 'BlockCypher' : 'Explorer', amount: w.payout_sat ? fromSat(w.payout_sat) : null };
  }

  async #get(base, p) { const r = await this.fetch(`${base}${p}`, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(`chain api ${base}${p} -> ${r.status}`); return r.json(); }
  /** Run the same call against each configured backend (Esplora, then Blockbook, then BlockCypher) until one answers. */
  async #chain(esplora, blockbook, cypher) {
    const errs = [];
    try { return await esplora(this.n.api); } catch (e) { errs.push(e.message); }
    if (this.n.blockbook && blockbook) { try { return await blockbook(this.n.blockbook); } catch (e) { errs.push(e.message); } }
    if (this.n.blockcypher && cypher) { try { return await cypher(this.n.blockcypher); } catch (e) { errs.push(e.message); } }
    throw new Error(errs.join(' | '));
  }
  #cache = new Map();
  async #cached(key, ttlMs, fn) { const c = this.#cache.get(key); if (c && Date.now() - c.at < ttlMs) return c.v; const v = await fn(); this.#cache.set(key, { at: Date.now(), v }); return v; }
  #tip() {
    return this.#chain((b) => this.#get(b, '/blocks/tip/height'), async (b) => Number((await this.#get(b, '')).blockbook.bestHeight),
      (b) => this.#cached('cy-tip', 60e3, async () => Number((await this.#get(b, '')).height)));
  }
  async #utxos(addr) {
    return this.#chain((b) => this.#get(b, `/address/${addr}/utxo`), async (b) => {
      const best = Number((await this.#get(b, '')).blockbook.bestHeight);
      return (await this.#get(b, `/utxo/${addr}`)).map((u) => ({ txid: u.txid, vout: u.vout, value: Number(u.value),
        status: Number(u.confirmations) > 0 ? { confirmed: true, block_height: best - Number(u.confirmations) + 1 } : { confirmed: false } }));
    }, (b) => this.#cached(`cy-utxo-${addr}`, 40e3, async () => {
      const j = await this.#get(b, `/addrs/${addr}?unspentOnly=true&limit=200`);
      return [...(j.txrefs ?? []), ...(j.unconfirmed_txrefs ?? [])].filter((u) => !u.double_spend).map((u) => ({ txid: u.tx_hash, vout: u.tx_output_n, value: Number(u.value),
        status: Number(u.confirmations) > 0 ? { confirmed: true, block_height: Number(u.block_height) } : { confirmed: false } }));
    }));
  }
  async #broadcast(hex) {
    return this.#chain(async (b) => {
      const r = await this.fetch(`${b}/tx`, { method: 'POST', body: hex, headers: { 'content-type': 'text/plain' }, signal: AbortSignal.timeout(20000) });
      const body = await r.text(); if (!r.ok) throw new Error(`broadcast rejected: ${body.slice(0, 160)}`); return body.trim();
    }, async (b) => { const j = await this.#get(b, `/sendtx/${hex}`); if (!j.result) throw new Error(`broadcast rejected: ${JSON.stringify(j).slice(0, 160)}`); return j.result; },
    async (b) => {
      const r = await this.fetch(`${b}/txs/push`, { method: 'POST', body: JSON.stringify({ tx: hex }), headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000) });
      const j = await r.json().catch(() => ({})); if (!r.ok || !j.tx?.hash) throw new Error(`broadcast rejected: ${JSON.stringify(j).slice(0, 160)}`); return j.tx.hash;
    });
  }
  /** Confirmations of one transaction: a number (0 = in the mempool), or null when no backend knows it. */
  async #txConf(txid) {
    try {
      return await this.#chain(async (b) => { const st = await this.#get(b, `/tx/${txid}/status`); return st.confirmed ? (await this.#tip()) - st.block_height + 1 : 0; },
        async (b) => Number((await this.#get(b, `/tx/${txid}`)).confirmations ?? 0),
        async (b) => Number((await this.#get(b, `/txs/${txid}`)).confirmations ?? 0));
    } catch { return null; }
  }
  async rate() {
    const sources = [
      async () => (await (await this.fetch('https://api.coinbase.com/v2/prices/LTC-USD/spot', { signal: AbortSignal.timeout(8000) })).json()).data.amount,
      async () => (await (await this.fetch('https://api.coingecko.com/api/v3/simple/price?ids=litecoin&vs_currencies=usd', { signal: AbortSignal.timeout(8000) })).json()).litecoin.usd,
    ];
    for (const s of sources) { try { const v = Number(await s()); if (v > 1 && v < 100000) return v; } catch {} }
    const e = new Error('Could not fetch the LTC price right now. Try again in a minute.'); e.userFacing = true; throw e;
  }

  async usdRate() { return this.rate(); }
  async createEscrow(deal) {
    const usd = Number(deal.send_usd);
    if (usd > dealCapFor(this.cfg, deal.asset, this.cfg.ltc.maxDealUsd)) { const e = new Error(`Deals are limited to $${this.cfg.ltc.maxDealUsd} for now.`); e.userFacing = true; throw e; }
    const rate = await this.rate();
    const sat = Math.ceil((usd / rate) * SAT);
    const row = this.db.prepare('INSERT INTO ltc_wallet(idx,deal_id,address,created_at,expected_sat,required_conf,rate_usd) VALUES(?,?,?,?,?,?,?)');
    // reserve the index first so the address is bound to exactly one deal
    const idx = Number(this.db.prepare('SELECT COALESCE(MAX(idx),-1)+1 AS n FROM ltc_wallet').get().n);
    const address = this.#addr(this.#key(0, idx));
    row.run(idx, deal.id, address, new Date().toISOString(), sat, this.cfg.ltc.confirmations, String(rate));
    return { reference: address, address, payAmount: fromSat(sat), rateUsd: rate.toFixed(2), instructions: 'Send the exact amount in ONE transaction.' };
  }
  /** The sender chose to continue with a smaller payment: the amount now on the address becomes the expected amount. */
  async acceptShort(dealId) {
    const d = this.db.prepare('SELECT pay_address FROM deals WHERE id=?').get(dealId);
    const total = (await this.#utxos(d.pay_address)).reduce((s, u) => s + u.value, 0);
    if (!total) throw new Error('No payment found on the address.');
    this.db.prepare('UPDATE ltc_wallet SET expected_sat=? WHERE deal_id=? AND funded=0 AND payout_state IS NULL').run(total, dealId);
    return { amount: fromSat(total) };
  }
  async cancelEscrow() { return { ok: true }; }
  async referDispute() { return { ok: true, note: 'Funds stay in the escrow wallet. Staff review the evidence and the owner decides any refund or payout.' }; }
  async requestRelease() { return { accepted: true }; }
  async requestPayout() { return { accepted: true }; } // the watcher performs it (and retries on failure)

  /** One scan of every active deal. emit(event) feeds deals.applyProviderEvent. Returns a summary for tests/logs. */
  async scan(emit) {
    const tip = await this.#tip();
    const deals = this.db.prepare(`SELECT d.*, w.expected_sat, w.required_conf AS wreq, w.rate_usd AS wrate, w.payout_state, w.payout_txid, w.funded
      FROM deals d JOIN ltc_wallet w ON w.deal_id=d.id WHERE d.mode='live' AND d.status IN ('awaiting_provider','verification_pending')`).all();
    for (const d of deals) d.payout_at = this.db.prepare('SELECT payout_at FROM ltc_wallet WHERE deal_id=?').get(d.id)?.payout_at;
    for (const d of deals) {
      try { await this.#scanDeal(d, tip, emit); } catch (e) { log.error(`ltc scan failed for ${d.id}: ${e?.message ?? e}`); }
    }
    return { scanned: deals.length };
  }
  async #scanDeal(d, tip, emit) {
    if (d.payout_state === 'sweeping') return this.#trackSweep(d);
    if (['sending', 'signed', 'broadcast'].includes(d.payout_state)) return this.#trackPayout(d, tip, emit); // a payout is under way: only follow it, never start another
    const utxos = await this.#utxos(d.pay_address);
    const confOf = (u) => (u.status?.confirmed ? tip - u.status.block_height + 1 : 0);
    const total = utxos.reduce((s, u) => s + u.value, 0);
    const minConf = utxos.length ? Math.min(...utxos.map(confOf)) : 0;
    const need = d.wreq ?? this.cfg.ltc.confirmations;
    if (utxos.length && d.payout_state == null) {
      const first = utxos[0];
      const enough = total >= Math.floor(d.expected_sat * (1 - this.cfg.ltc.tolerance));
      if (!enough) emit({ id: eid('short', d.pay_address, total), type: 'funds.underpaid', reference: d.pay_address, txid: first.txid, amount: fromSat(total), confirmations: minConf, required_confirmations: need });
      emit({ id: eid('obs', d.pay_address, first.txid), type: 'funds.observed', reference: d.pay_address, txid: first.txid, amount: fromSat(total), confirmations: minConf, required_confirmations: need });
      if (minConf >= 1) emit({ id: eid('conf', d.pay_address, total, Math.min(minConf, need)), type: 'funds.confirmed_on_chain', reference: d.pay_address, txid: first.txid, amount: fromSat(total), confirmations: minConf, required_confirmations: need });
      if (minConf >= need && enough && !d.funded) {
        this.db.prepare('UPDATE ltc_wallet SET funded=1 WHERE deal_id=?').run(d.id);
        emit({ id: eid('fund', d.pay_address), type: 'escrow.funded', reference: d.pay_address, txid: first.txid, amount: fromSat(total), confirmations: minConf, required_confirmations: need });
      } else if (minConf >= need && !enough) {
        const k = `underpaid:${d.id}:${total}`;
        if (!this.db.prepare('SELECT 1 FROM audit_log WHERE action=? AND deal_id=?').get(k, d.id)) audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: k, dealId: d.id, detail: { expected: fromSat(d.expected_sat), received: fromSat(total) } });
      }
    }
    // payout once the sender released and the receiver gave an address
    if (d.funded && d.released_at && d.payout_address && d.payout_state == null && d.status === 'verification_pending') {
      await this.#payout(d, utxos, emit);
    }
  }
  /** Payout life cycle: NULL -> sending (claimed) -> signed (the exact transaction is saved) -> broadcast (the network has it) -> completed once it has
   *  `payoutConfirmations`. The signed transaction is saved BEFORE it is broadcast, so every retry sends the very same transaction, which cannot pay twice. */
  async #payout(d, utxos, emit) {
    const claim = this.db.prepare("UPDATE ltc_wallet SET payout_state='sending', payout_at=? WHERE deal_id=? AND payout_state IS NULL").run(new Date().toISOString(), d.id);
    if (!claim.changes) return;
    let signed = false;
    try {
      const rate = Number(d.wrate);
      const feeSat = Math.max(0, Math.round(((Number(d.send_usd) - Number(d.receive_usd)) / rate) * SAT));
      const treasurySat = feeSat >= DUST ? feeSat : 0;
      const tx = await this.#buildSigned(d, utxos, treasurySat, d.payout_address);
      this.db.prepare("UPDATE ltc_wallet SET payout_state='signed', payout_txid=?, payout_hex=?, payout_sat=? WHERE deal_id=?").run(tx.txid, tx.hex, tx.toSat, d.id);
      signed = true;
      audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: 'payout.signed', dealId: d.id, detail: { txid: tx.txid, to: d.payout_address, treasurySat } });
      await this.#pushPayout(d.id, tx.hex, 'payout');
    } catch (e) {
      if (signed) return; // the signed transaction is saved; #pushPayout and #trackPayout deal with the outcome
      this.db.prepare("UPDATE ltc_wallet SET payout_state=NULL, payout_error=? WHERE deal_id=?").run(String(e.message ?? e).slice(0, 300), d.id); // nothing was signed or sent: safe to try again
      audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: 'payout.failed', dealId: d.id, detail: { error: String(e.message ?? e).slice(0, 300) } });
      log.error('ltc payout failed before signing (will retry)', { deal: d.id, err: String(e) });
    }
  }
  /** Broadcast the saved transaction. "Already known" counts as sent. A network rejection clears it (it can never confirm); anything unclear keeps it for a safe rebroadcast. */
  async #pushPayout(dealId, hex, what) {
    try {
      const txid = await this.#broadcast(hex);
      this.db.prepare("UPDATE ltc_wallet SET payout_state='broadcast', payout_txid=COALESCE(?,payout_txid), payout_at=? WHERE deal_id=? AND payout_state IN ('signed','broadcast')").run(txid || null, new Date().toISOString(), dealId);
      audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: `${what}.broadcast`, dealId, detail: { txid } });
    } catch (e) {
      const msg = String(e?.message ?? e).slice(0, 300);
      if (/already (known|in|exists)|txn-already|already in block/i.test(msg)) { this.db.prepare("UPDATE ltc_wallet SET payout_state='broadcast', payout_at=? WHERE deal_id=? AND payout_state IN ('signed','broadcast')").run(new Date().toISOString(), dealId); return; }
      if (/rejected/i.test(msg)) { // the network refused it: it is not and will not be on chain, so a fresh payout may be built
        this.db.prepare("UPDATE ltc_wallet SET payout_state=NULL, payout_hex=NULL, payout_txid=NULL, payout_error=? WHERE deal_id=? AND payout_state='signed'").run(msg, dealId);
        audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: `${what}.rejected`, dealId, detail: { error: msg } });
        log.error('ltc payout rejected by the network (will rebuild)', { deal: dealId, err: msg }); return;
      }
      this.db.prepare("UPDATE ltc_wallet SET payout_error=? WHERE deal_id=?").run(msg, dealId); // unclear (timeout): keep 'signed', the same transaction is sent again next scan
      audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: `${what}.uncertain`, dealId, detail: { error: msg } });
      log.warn('ltc payout broadcast unclear; the same signed transaction will be re-sent', { deal: dealId, err: msg });
    }
  }
  /** A refund that is locked in 'sweeping' (an unclear broadcast, or a crash): re-send the SAME saved transaction, and unlock only when the chain settles it. */
  async #trackSweep(d) {
    const w = this.db.prepare('SELECT payout_txid, payout_hex, payout_at FROM ltc_wallet WHERE deal_id=?').get(d.id);
    const setSent = () => this.db.prepare("UPDATE ltc_wallet SET sweep_sent=1 WHERE deal_id=? AND payout_state='sweeping'").run(d.id);
    if (!w.payout_hex) { if (Date.now() - Date.parse(w.payout_at ?? 0) > 5 * 60e3) this.db.prepare("UPDATE ltc_wallet SET payout_state=NULL WHERE deal_id=? AND payout_state='sweeping'").run(d.id); return; } // nothing was signed: nothing can have been sent
    const conf = await this.#txConf(w.payout_txid);
    if (conf != null && conf >= this.cfg.ltc.payoutConfirmations) { this.db.prepare("UPDATE ltc_wallet SET payout_state='swept' WHERE deal_id=? AND payout_state='sweeping'").run(d.id); audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: 'sweep.recovered', dealId: d.id, detail: { txid: w.payout_txid } }); return; }
    try { await this.#broadcast(w.payout_hex); setSent(); }
    catch (e) {
      const msg = String(e?.message ?? e);
      if (/already (known|in|exists)|txn-already|already in block/i.test(msg)) { setSent(); return; }
      if (/rejected/i.test(msg) && conf == null) { this.db.prepare("UPDATE ltc_wallet SET payout_state=NULL, payout_hex=NULL, payout_txid=NULL WHERE deal_id=? AND payout_state='sweeping'").run(d.id); audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: 'sweep.rejected', dealId: d.id, detail: { error: msg.slice(0, 200) } }); }
    }
  }
  /** Follow a payout that is already under way (also what runs after a crash or restart). */
  async #trackPayout(d, tip, emit) {
    const w = this.db.prepare('SELECT payout_state, payout_txid, payout_hex, payout_at FROM ltc_wallet WHERE deal_id=?').get(d.id);
    const ageMs = Date.now() - Date.parse(w.payout_at ?? 0);
    if (w.payout_state === 'sending') { // claimed but never saved a transaction (a crash): nothing can have been sent
      if (ageMs > 5 * 60e3) { this.db.prepare("UPDATE ltc_wallet SET payout_state=NULL WHERE deal_id=? AND payout_state='sending'").run(d.id); log.warn('ltc payout claim was abandoned; released', { deal: d.id }); }
      return;
    }
    if (w.payout_state === 'signed') { if (w.payout_hex) await this.#pushPayout(d.id, w.payout_hex, 'payout'); return; }
    const need = this.cfg.ltc.payoutConfirmations;
    const conf = await this.#txConf(w.payout_txid);
    if (conf != null && conf >= need) { emit({ id: eid('done', d.pay_address), type: 'escrow.completed', reference: d.pay_address, txid: w.payout_txid, confirmations: conf }); return; }
    if ((conf == null || conf === 0) && w.payout_hex && ageMs > 10 * 60e3) await this.#pushPayout(d.id, w.payout_hex, 'payout'); // not on chain after a while: send the same transaction again
  }
  async #feeRate() {
    try { return Math.max(2, Number(await this.#chain(async (b) => (await this.#get(b, '/v1/fees/recommended')).halfHourFee, async (b) => Math.ceil(Number((await this.#get(b, '/estimatefee/2')).result) * 1e5))) || 2); } catch { return 5; }
  }

  /** Spend every UTXO of the deal address: treasurySat to the treasury, the rest minus miner fee to `to`. Returns the signed transaction; sends nothing. */
  async #buildSigned(d, utxos, treasurySat, to) {
    const idx = this.db.prepare('SELECT idx FROM ltc_wallet WHERE deal_id=?').get(d.id).idx;
    const key = this.#key(0, idx);
    const kp = ECPair.fromPrivateKey(Buffer.from(key.privateKey), { network: this.n.net });
    const pay = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey), network: this.n.net });
    if (pay.address !== d.pay_address) throw new Error('derived address mismatch — refusing to sign');
    if (!utxos.length) throw new Error('no funds at the deal address');
    const total = utxos.reduce((s, u) => s + u.value, 0);
    const outputsN = treasurySat ? 2 : 1;
    const vsize = Math.ceil(10.5 + 68 * utxos.length + 31 * outputsN);
    const miner = Math.ceil(vsize * (await this.#feeRate()));
    const toSat = total - treasurySat - miner;
    if (toSat < DUST) throw new Error('amount too small after fees');
    const psbt = new bitcoin.Psbt({ network: this.n.net });
    for (const u of utxos) psbt.addInput({ hash: u.txid, index: u.vout, witnessUtxo: { script: pay.output, value: u.value } });
    psbt.addOutput({ address: this.validateAddress(to), value: toSat });
    if (treasurySat) psbt.addOutput({ address: this.treasury, value: treasurySat });
    psbt.signAllInputs(kp); psbt.finalizeAllInputs();
    const tx = psbt.extractTransaction();
    return { hex: tx.toHex(), txid: tx.getId(), toSat };
  }

  // ---- status rewards wallet: m/84'/coin'/2'/0/0. The owner deposits LTC here; the bot pays status payouts from it. ----
  rewardsAddress() { return this.#addr(this.#key(2, 0)); }
  async rewardsBalance() {
    const u = await this.#utxos(this.rewardsAddress());
    return { confirmedSat: u.filter((x) => x.status?.confirmed).reduce((s, x) => s + x.value, 0), pendingSat: u.filter((x) => !x.status?.confirmed).reduce((s, x) => s + x.value, 0) };
  }
  /** Send `cents` USD worth of LTC (at the current rate) from the rewards wallet. Uses confirmed coins only; change returns to the same address. */
  /** Rewards payouts run strictly one at a time, and every coin one of them spends is remembered (in the DB, so it survives a restart) until the chain has surely
   *  caught up: two payouts can never pick the same coins, even when the chain API has not yet seen the first one in its mempool. */
  sendReward(to, cents) {
    const run = (this.#rewardQueue ?? Promise.resolve()).then(() => this.#sendReward(to, cents));
    this.#rewardQueue = run.catch(() => {});
    return run;
  }
  #rewardQueue = null;
  async #sendReward(to, cents) {
    this.validateAddress(to);
    const rate = await this.rate();
    const sat = Math.ceil(((cents / 100) / rate) * SAT);
    if (sat < DUST) throw new Error('payout amount is too small to send');
    const key = this.#key(2, 0);
    const kp = ECPair.fromPrivateKey(Buffer.from(key.privateKey), { network: this.n.net });
    const pay = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(key.publicKey), network: this.n.net });
    this.db.exec('CREATE TABLE IF NOT EXISTS reward_spent (outpoint TEXT PRIMARY KEY, at TEXT NOT NULL)');
    this.db.prepare('DELETE FROM reward_spent WHERE at < ?').run(new Date(Date.now() - 6 * 3600e3).toISOString());
    const used = new Set(this.db.prepare('SELECT outpoint FROM reward_spent').all().map((r) => r.outpoint));
    const utxos = (await this.#utxos(pay.address)).filter((u) => u.status?.confirmed && !used.has(`${u.txid}:${u.vout}`)).sort((a, b) => b.value - a.value);
    const feeRate = await this.#feeRate();
    const chosen = []; let sum = 0; let miner = 0;
    for (const u of utxos) { chosen.push(u); sum += u.value; miner = Math.ceil(Math.ceil(10.5 + 68 * chosen.length + 31 * 2) * feeRate); if (sum >= sat + miner) break; }
    if (!chosen.length) miner = Math.ceil(Math.ceil(10.5 + 68 + 62) * feeRate);
    if (sum < sat + miner) { const e = new Error('The rewards wallet does not hold enough confirmed LTC.'); e.insufficient = { needSat: sat + miner, haveSat: sum }; throw e; }
    const change = sum - sat - miner;
    const psbt = new bitcoin.Psbt({ network: this.n.net });
    for (const u of chosen) psbt.addInput({ hash: u.txid, index: u.vout, witnessUtxo: { script: pay.output, value: u.value } });
    psbt.addOutput({ address: to, value: sat });
    if (change >= DUST) psbt.addOutput({ address: pay.address, value: change });
    psbt.signAllInputs(kp); psbt.finalizeAllInputs();
    const mark = this.db.prepare('INSERT OR REPLACE INTO reward_spent (outpoint, at) VALUES (?, ?)');
    const now = new Date().toISOString(); for (const u of chosen) mark.run(`${u.txid}:${u.vout}`, now); // reserved before sending
    let txid;
    try { txid = await this.#broadcast(psbt.extractTransaction().toHex()); }
    catch (e) {
      if (/rejected/i.test(String(e?.message))) { const un = this.db.prepare('DELETE FROM reward_spent WHERE outpoint=?'); for (const u of chosen) un.run(`${u.txid}:${u.vout}`); } // refused: the coins are free again
      else e.uncertain = true; // a timeout may still have reached the network: keep the coins reserved and never retry blindly
      throw e;
    } // a timeout may still have reached the network: never retry blindly
    try { audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: 'reward.broadcast', detail: { txid, to, sat, usdCents: cents } }); } catch { /* the coins are already sent */ }
    return { txid, sat, rate, url: this.explorerTx(txid) };
  }

  /** Owner-only refund/override: send everything at a deal's address (minus miner fee) to `to`. No treasury cut. */
  async sweep(dealId, to) {
    const d = this.db.prepare('SELECT d.*, w.payout_state FROM deals d JOIN ltc_wallet w ON w.deal_id=d.id WHERE d.id=?').get(dealId);
    if (!d) throw new Error('Not an LTC wallet deal.');
    if (d.payout_state === 'broadcast') throw new Error('This deal was already paid out.');
    const claim = this.db.prepare("UPDATE ltc_wallet SET payout_state='sweeping', payout_at=? WHERE deal_id=? AND (payout_state IS NULL)").run(new Date().toISOString(), dealId);
    if (!claim.changes) throw new Error('A payout is already in progress for this deal.');
    let signed = false;
    try {
      const utxos = await this.#utxos(d.pay_address);
      const tx = await this.#buildSigned(d, utxos, 0, to);
      this.db.prepare("UPDATE ltc_wallet SET payout_txid=?, payout_hex=?, payout_sat=? WHERE deal_id=?").run(tx.txid, tx.hex, tx.toSat, dealId); // saved before sending
      signed = true;
      const txid = (await this.#broadcast(tx.hex)) || tx.txid;
      // Accepted by the network is NOT done: the refund stays 'sweeping' (locked) until #trackSweep sees it confirmed.
      this.db.prepare("UPDATE ltc_wallet SET payout_txid=?, sweep_sent=1 WHERE deal_id=?").run(txid, dealId);
      return txid;
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (signed && !/rejected/i.test(msg)) { // it may have reached the network: never build a second refund
        audit(this.db, { category: 'provider', actor: 'ltc-wallet', action: 'sweep.uncertain', dealId, detail: { error: msg.slice(0, 300) } });
        const err = new Error('The refund may already have been sent. It is locked so it cannot be sent twice; staff must check the deal address before anything else happens.'); err.userFacing = true; err.uncertain = true; throw err;
      }
      this.db.prepare("UPDATE ltc_wallet SET payout_state=NULL, payout_hex=NULL, payout_txid=NULL WHERE deal_id=? AND payout_state='sweeping'").run(dealId); // nothing was sent
      throw e;
    }
  }

  /** Where a refund stands. confirmed = on chain with enough confirmations; pending = accepted by the network, waiting; uncertain = signed and stored but not known to be accepted;
   *  failed = definitely not going to happen (the lock was released, a new refund may be requested); none = no refund was ever started. */
  refundStatus(dealId) {
    const w = this.db.prepare('SELECT payout_state, payout_txid, payout_hex, sweep_sent FROM ltc_wallet WHERE deal_id=?').get(dealId);
    if (!w) return { status: 'none' };
    if (w.payout_state === 'swept') return { status: 'confirmed', txid: w.payout_txid };
    if (w.payout_state === 'sweeping') return { status: w.payout_hex && !w.sweep_sent ? 'uncertain' : 'pending', txid: w.payout_txid ?? undefined };
    return { status: w.payout_state == null ? 'failed' : 'none' };
  }

  start(emit, everyMs = 20000) {
    const tick = () => this.scan(emit).catch((e) => log.error(`ltc scan error: ${e?.cause?.code ?? ''} ${e?.message ?? e}`));
    this.timer = setInterval(tick, everyMs); this.timer.unref?.(); tick();
  }
}
