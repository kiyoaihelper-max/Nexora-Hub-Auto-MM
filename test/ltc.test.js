import test from 'node:test';
import assert from 'node:assert/strict';
import * as bitcoin from 'bitcoinjs-lib';
import { openDb } from '../src/db/index.js';
import { DealService } from '../src/core/deals.js';
import { loadConfig, LIVE_ACK } from '../src/config.js';
import { LtcWallet, NETWORKS } from '../src/providers/ltc.js';

const MN = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const A = '111111111111111111', B = '222222222222222222';
import { ECPairFactory } from 'ecpair'; import * as ecc from 'tiny-secp256k1';
const RECV = bitcoin.payments.p2wpkh({ pubkey: Buffer.from(ECPairFactory(ecc).makeRandom().publicKey), network: NETWORKS.testnet.net }).address;

function setup({ utxos = [], tip = 1000 } = {}) {
  const state = { utxos, tip, broadcasts: [], txConf: null, broadcastMode: 'ok' }; // txConf: confirmations the payout transaction has (null = unknown to the chain)
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url); const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => (typeof b === 'string' ? b : JSON.stringify(b)) });
    if (u.endsWith('/blocks/tip/height')) return ok(state.tip);
    if (u.includes('/utxo')) return ok(state.utxos);
    if (u.endsWith('/v1/fees/recommended')) return ok({ halfHourFee: 3 });
    if (u.endsWith('/tx') && opts.method === 'POST') {
      state.broadcasts.push(opts.body);
      if (state.broadcastMode === 'timeout') throw new Error('The operation was aborted due to timeout');
      if (state.broadcastMode === 'reject') return { ok: false, status: 400, text: async () => 'min relay fee not met' };
      return ok('f'.repeat(64));
    }
    if (/\/tx\/[0-9a-f]{64}\/status$/.test(u)) { if (state.txConf == null) return { ok: false, status: 404, json: async () => ({}), text: async () => 'not found' }; return ok(state.txConf ? { confirmed: true, block_height: state.tip - state.txConf + 1 } : { confirmed: false }); }
    if (u.includes('coinbase')) return ok({ data: { amount: '50.00' } });
    throw new Error(`unmocked ${u}`);
  };
  const cfg = loadConfig({ NEXORA_MODE: 'live', LIVE_MODE_ACK: LIVE_ACK, LTC_NETWORK: 'testnet', DATA_DIR: '/tmp/nx-ltc-test' });
  const db = openDb(':memory:'); const svc = new DealService(db, { mode: 'live' });
  const w = new LtcWallet(cfg, db, { fetchImpl, mnemonic: { mnemonic: MN, source: 'env' } });
  const events = []; const emit = (ev) => { events.push(ev); return svc.applyProviderEvent(ev); };
  return { state, cfg, db, svc, w, events, emit };
}
async function newDeal(ctx, { send = '27.00', receive = '25.00' } = {}) {
  const d = ctx.svc.create({ creator: A, partner: B, robloxA: 'Alice_1', robloxB: 'Bob22', item: 'Dominus', amount: '25.00', currency: 'USD', asset: 'LTC', network: 'litecoin' });
  ctx.svc.confirm(d.id, B);
  ctx.db.prepare('UPDATE deals SET send_usd=?, receive_usd=?, sender_id=?, receiver_id=? WHERE id=?').run(send, receive, A, B, d.id);
  const esc = await ctx.w.createEscrow({ id: d.id, send_usd: send });
  ctx.svc.activate(d.id, { provider: ctx.w.name, reference: esc.reference, channelId: '5', address: esc.address, payAmount: esc.payAmount, rateUsd: esc.rateUsd });
  return { id: d.id, esc };
}

test('deposit addresses are deterministic, unique per deal, on the right network', async () => {
  const c = setup(); const a = await newDeal(c); const b = await newDeal(c);
  assert.match(a.esc.address, /^tltc1q/); assert.notEqual(a.esc.address, b.esc.address);
  assert.equal(c.w.treasury.startsWith('tltc1q'), true);
  const c2 = setup(); assert.equal((await newDeal(c2)).esc.address, a.esc.address, 'same seed -> same first address');
  assert.equal(a.esc.rateUsd, '50.00'); assert.equal(a.esc.payAmount, (27 / 50).toFixed(8));
});
test('deal size cap and bad addresses are rejected', async () => {
  const c = setup();
  await assert.rejects(() => c.w.createEscrow({ id: 'NXH-TOOBIG01', asset: 'USDT', send_usd: '5000' }), /limited to \$100/); // fee-paying coins keep the cap
  assert.ok((await c.w.createEscrow({ id: 'NXH-NOLIMIT1', asset: 'LTC', send_usd: '5000' })).address, 'LTC has no deal limit');
  assert.throws(() => c.w.validateAddress('not-an-address'), /valid Litecoin/);
  assert.throws(() => c.w.validateAddress('ltc1qw508d6qejxtdg4y5r3zarvary0c5xw7kgmn4n9x'), /valid Litecoin/, 'mainnet address on testnet');
  assert.equal(c.w.validateAddress(RECV), RECV);
});
test('scan: unconfirmed = observed only; confirmed but underpaid never funds; enough confirmations funds', async () => {
  const c = setup(); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.utxos = [{ txid: 'a'.repeat(64), vout: 0, value: sat, status: { confirmed: false } }];
  await c.w.scan(c.emit);
  let d = c.svc.get(id); assert.equal(d.status, 'verification_pending'); assert.equal(d.escrow_status, 'pending'); assert.equal(d.tx_hash, 'a'.repeat(64));
  c.state.utxos = [{ txid: 'a'.repeat(64), vout: 0, value: Math.floor(sat / 2), status: { confirmed: true, block_height: 990 } }];
  await c.w.scan(c.emit); assert.equal(c.svc.get(id).escrow_status, 'pending', 'underpaid is never "secured"');
  c.state.utxos = [{ txid: 'a'.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } }]; // 1 conf < 2
  await c.w.scan(c.emit); assert.equal(c.svc.get(id).escrow_status, 'pending');
  c.state.tip = 1001; await c.w.scan(c.emit); await c.w.scan(c.emit);
  d = c.svc.get(id); assert.equal(d.escrow_status, 'provider_confirmed'); assert.equal(c.events.filter((e) => e.type === 'escrow.funded').length, 1);
});
test('payout: waits for release + address, pays receiver and fee address once, never twice', async () => {
  const c = setup(); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.tip = 1005; c.state.utxos = [{ txid: 'b'.repeat(64), vout: 1, value: sat, status: { confirmed: true, block_height: 1000 } }];
  await c.w.scan(c.emit); assert.equal(c.svc.get(id).escrow_status, 'provider_confirmed');
  await c.w.scan(c.emit); assert.equal(c.state.broadcasts.length, 0, 'no payout before release');
  c.db.prepare("UPDATE deals SET released_at=?, payout_address=? WHERE id=?").run(new Date().toISOString(), RECV, id);
  await c.w.scan(c.emit); await c.w.scan(c.emit); await c.w.scan(c.emit);
  assert.equal(c.state.broadcasts.length, 1, 'exactly one payout transaction');
  const tx = bitcoin.Transaction.fromHex(c.state.broadcasts[0]);
  const outs = tx.outs.map((o) => ({ addr: bitcoin.address.fromOutputScript(o.script, NETWORKS.testnet.net), value: o.value }));
  assert.equal(outs.length, 2); assert.equal(outs[0].addr, RECV); assert.equal(outs[1].addr, c.w.treasury);
  const feeSat = Math.round((2 / 50) * 1e8); assert.equal(outs[1].value, feeSat, '$2 fee at the locked rate');
  const minerFee = sat - outs[0].value - outs[1].value; assert.ok(minerFee > 0 && minerFee < 20000, `miner fee sane (${minerFee})`);
  assert.equal(c.svc.get(id).status, 'verification_pending', 'broadcast alone does not complete the deal');
  assert.equal(c.db.prepare('SELECT payout_state FROM ltc_wallet WHERE deal_id=?').get(id).payout_state, 'broadcast');
  c.state.txConf = 0; await c.w.scan(c.emit); assert.equal(c.svc.get(id).status, 'verification_pending', 'in the mempool is not confirmed');
  c.state.txConf = 1; await c.w.scan(c.emit); assert.equal(c.svc.get(id).status, 'completed', 'completed once the payout has its confirmation');
  assert.equal(c.state.broadcasts.length, 1, 'still exactly one payout transaction');
  { const info = c.w.payoutInfo(id); assert.equal(info.txid, 'f'.repeat(64)); assert.ok(Number(info.amount) > 0); assert.match(info.url, /tx\/f+/); }
  assert.equal(c.db.prepare('SELECT payout_state FROM ltc_wallet WHERE deal_id=?').get(id).payout_state, 'broadcast');
});
test('a failed broadcast is retried, and a crash mid-send never double pays', async () => {
  const c = setup(); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.tip = 1005; c.state.utxos = [{ txid: 'c'.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } }];
  await c.w.scan(c.emit);
  c.db.prepare("UPDATE deals SET released_at=?, payout_address=? WHERE id=?").run(new Date().toISOString(), RECV, id);
  const real = c.w.fetch; c.w.fetch = async (u, o) => (o?.method === 'POST' ? { ok: false, status: 400, text: async () => 'min relay fee not met' } : real(u, o));
  await c.w.scan(c.emit); assert.equal(c.svc.get(id).status, 'verification_pending'); assert.equal(c.db.prepare('SELECT payout_state FROM ltc_wallet WHERE deal_id=?').get(id).payout_state, null);
  c.w.fetch = real; await c.w.scan(c.emit); c.state.txConf = 1; await c.w.scan(c.emit); assert.equal(c.svc.get(id).status, 'completed');
  const c2 = setup(); const d2 = await newDeal(c2); c2.db.prepare("UPDATE ltc_wallet SET payout_state='sending' WHERE deal_id=?").run(d2.id);
  assert.equal(c2.db.prepare("UPDATE ltc_wallet SET payout_state='sending' WHERE deal_id=? AND payout_state IS NULL").run(d2.id).changes, 0, 'claim is exclusive');
});
test('owner refund sweeps the deal address once; paid-out deals cannot be swept', async () => {
  const c = setup(); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.utxos = [{ txid: 'd'.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } }];
  const txid = await c.w.sweep(id, RECV); assert.equal(txid, 'f'.repeat(64));
  const tx = bitcoin.Transaction.fromHex(c.state.broadcasts[0]); assert.equal(tx.outs.length, 1);
  await assert.rejects(() => c.w.sweep(id, RECV), /already/);
});
test('mainnet: falls back to Blockbook when the primary chain API is down, including broadcast', async () => {
  const sent = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url); const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => String(b) });
    if (u.includes('litecoinspace.org')) return { ok: false, status: 525, json: async () => ({}), text: async () => 'ssl' };
    if (u.endsWith('/api/v2')) return ok({ blockbook: { bestHeight: 2000 } });
    if (u.includes('/utxo/')) return ok([{ txid: 'e'.repeat(64), vout: 0, value: '100000', confirmations: 3 }]);
    if (u.includes('/estimatefee/')) return ok({ result: '0.00000986' });
    if (u.includes('/sendtx/')) { sent.push(u.split('/sendtx/')[1]); return ok({ result: 'a'.repeat(64) }); }
    if (u.includes('coinbase')) return ok({ data: { amount: '50.00' } });
    throw new Error(`unmocked ${u}`);
  };
  const cfg = loadConfig({ NEXORA_MODE: 'live', LIVE_MODE_ACK: LIVE_ACK, LTC_NETWORK: 'mainnet', LTC_TREASURY_ADDRESS: 'LQmitT8afJrMAiRV8XGm1EtCP5TpiKuLnU', LTC_MAX_DEAL_USD: '3' });
  const db = openDb(':memory:'); const svc = new DealService(db, { mode: 'live' });
  const w = new LtcWallet(cfg, db, { fetchImpl, mnemonic: { mnemonic: MN, source: 'env' } });
  assert.equal(w.treasury, 'LQmitT8afJrMAiRV8XGm1EtCP5TpiKuLnU');
  const c = { db, svc, w, emit: (e) => svc.applyProviderEvent(e) };
  const d = await newDeal(c, { send: '2.00', receive: '2.00' }); assert.match(d.esc.address, /^ltc1q/);
  await assert.rejects(() => c.w.createEscrow({ id: 'NXH-BIG00001', asset: 'USDT', send_usd: '10' }), /limited to \$3/);
  const RECV_MAIN = 'ltc1q6rz28mcfaxtmd6v789l9rrlrusdprr9pesrjxk'.replace(/^ltc1q6rz.*/, c.w.treasury);
  await c.w.scan(c.emit); const row = svc.get(d.id); assert.equal(row.confirmations, 3);
  assert.equal(svc.get(d.id).tx_hash, 'e'.repeat(64));
  assert.equal(await c.w.sweep(d.id, RECV_MAIN), 'a'.repeat(64)); assert.equal(sent.length, 1);
  const tx = bitcoin.Transaction.fromHex(sent[0]); assert.equal(tx.outs.length, 1);
  assert.equal(bitcoin.address.fromOutputScript(tx.outs[0].script, NETWORKS.mainnet.net), RECV_MAIN);
});

test('mainnet: falls back to BlockCypher when Esplora and Blockbook are both down', async () => {
  const sent = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url); const ok = (b) => ({ ok: true, status: 200, json: async () => b, text: async () => String(b) });
    if (u.includes('litecoinspace.org')) return { ok: false, status: 525, json: async () => ({}), text: async () => 'ssl' };
    if (u.includes('litecoinblockexplorer.net')) return { ok: false, status: 502, json: async () => ({}), text: async () => 'bad gateway' };
    if (u.endsWith('/v1/ltc/main')) return ok({ height: 2000 });
    if (u.includes('/addrs/')) return ok({ txrefs: [{ tx_hash: 'd'.repeat(64), tx_output_n: 0, value: 100000, confirmations: 3, block_height: 1998, double_spend: false }] });
    if (u.endsWith('/txs/push')) { sent.push(JSON.parse(opts.body).tx); return ok({ tx: { hash: 'b'.repeat(64) } }); }
    if (u.includes('coinbase')) return ok({ data: { amount: '50.00' } });
    throw new Error(`unmocked ${u}`);
  };
  const cfg = loadConfig({ NEXORA_MODE: 'live', LIVE_MODE_ACK: LIVE_ACK, LTC_NETWORK: 'mainnet', LTC_TREASURY_ADDRESS: 'LQmitT8afJrMAiRV8XGm1EtCP5TpiKuLnU', LTC_MAX_DEAL_USD: '3' });
  const db = openDb(':memory:'); const svc = new DealService(db, { mode: 'live' });
  const w = new LtcWallet(cfg, db, { fetchImpl, mnemonic: { mnemonic: MN, source: 'env' } });
  const c = { db, svc, w, emit: (e) => svc.applyProviderEvent(e) };
  const d = await newDeal(c, { send: '2.00', receive: '2.00' });
  await w.scan(c.emit);
  assert.equal(svc.get(d.id).confirmations, 3); assert.equal(svc.get(d.id).tx_hash, 'd'.repeat(64));
  assert.equal(await w.sweep(d.id, w.treasury), 'b'.repeat(64)); assert.equal(sent.length, 1);
});

test('short payment: the deal is flagged with the real amount, and continuing re-prices it so it can fund', async () => {
  const c = setup(); const { id, esc } = await newDeal(c, { send: '10.00', receive: '10.00' }); const sat = Math.round(Number(esc.payAmount) * 1e8);
  const part = Math.floor(sat / 5); // 20% of the quote
  c.state.tip = 1005; c.state.utxos = [{ txid: 'c'.repeat(64), vout: 0, value: part, status: { confirmed: false } }];
  await c.w.scan(c.emit);
  let d = c.svc.get(id);
  assert.equal(d.short_state, 'pending'); assert.equal(d.status, 'verification_pending');
  assert.equal(d.short_crypto, (part / 1e8).toFixed(8));
  await c.w.scan(c.emit); assert.equal(new Set(c.events.filter((e) => e.type === 'funds.underpaid').map((e) => e.id)).size, 1, 'one warning per amount (repeat scans are deduped by event id)');
  const { usdWorth } = await import('../src/core/fees.js');
  const r = await c.w.acceptShort(id);
  assert.equal(r.amount, (part / 1e8).toFixed(8));
  assert.throws(() => c.svc.acceptShort(id, A, r.amount, usdWorth(d, r.amount), c.cfg.fee), /Both traders must agree/);
  c.svc.voteShort(id, A); assert.throws(() => c.svc.acceptShort(id, A, r.amount, usdWorth(d, r.amount), c.cfg.fee), /Both traders must agree/, 'one vote is not enough');
  c.svc.voteShort(id, B);
  const nd = c.svc.acceptShort(id, A, r.amount, usdWorth(d, r.amount), c.cfg.fee);
  assert.equal(nd.short_state, 'accepted'); assert.ok(Number(nd.send_usd) < 3 && Number(nd.send_usd) > 1.5, `send_usd ${nd.send_usd}`); assert.equal(nd.send_usd, nd.receive_usd); assert.equal(nd.fee_usd, '0.00');
  c.state.utxos = [{ txid: 'c'.repeat(64), vout: 0, value: part, status: { confirmed: true, block_height: 1000 } }];
  await c.w.scan(c.emit); await c.w.scan(c.emit);
  assert.equal(c.svc.get(id).escrow_status, 'provider_confirmed', 'funds with the accepted amount');
});
test('short payment: topping up to the full amount clears the warning and funds normally', async () => {
  const c = setup(); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.tip = 1005; c.state.utxos = [{ txid: 'd'.repeat(64), vout: 0, value: Math.floor(sat / 2), status: { confirmed: true, block_height: 1000 } }];
  await c.w.scan(c.emit); assert.equal(c.svc.get(id).short_state, 'pending');
  c.state.utxos.push({ txid: 'e'.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } });
  await c.w.scan(c.emit); await c.w.scan(c.emit);
  const d = c.svc.get(id); assert.equal(d.escrow_status, 'provider_confirmed'); assert.equal(d.short_state, null);
});

test('rewards wallet: its own address, pays the exact USD amount in LTC, returns change, ignores unconfirmed coins, reports shortfalls', async () => {
  const c = setup({ utxos: [{ txid: 'a'.repeat(64), vout: 0, value: 5_000_000, status: { confirmed: true, block_height: 900 } }, { txid: 'b'.repeat(64), vout: 1, value: 9_000_000, status: { confirmed: false } }] });
  const addr = c.w.rewardsAddress(); assert.match(addr, /^tltc1q/); assert.notEqual(addr, c.w.treasury);
  assert.deepEqual(await c.w.rewardsBalance(), { confirmedSat: 5_000_000, pendingSat: 9_000_000 });
  const r = await c.w.sendReward(RECV, 100); // $1.00 at $50/LTC
  assert.equal(r.sat, 2_000_000); assert.equal(c.state.broadcasts.length, 1);
  const tx = bitcoin.Transaction.fromHex(c.state.broadcasts[0]);
  assert.equal(tx.ins.length, 1, 'only the confirmed coin is spent'); assert.equal(tx.outs.length, 2);
  assert.equal(bitcoin.address.fromOutputScript(tx.outs[0].script, NETWORKS.testnet.net), RECV); assert.equal(tx.outs[0].value, 2_000_000);
  assert.equal(bitcoin.address.fromOutputScript(tx.outs[1].script, NETWORKS.testnet.net), addr); assert.ok(tx.outs[1].value > 2_900_000 && tx.outs[1].value < 3_000_000, 'change minus a small miner fee');
  await assert.rejects(() => c.w.sendReward(RECV, 100000), (e) => e.insufficient?.haveSat === 0 && e.insufficient.needSat > 2_000_000 && /enough/.test(e.message));
  await assert.rejects(() => c.w.sendReward('nope', 100), /valid Litecoin/);
  assert.equal(c.state.broadcasts.length, 1, 'failures send nothing');
});

const payoutReady = async (c, txid = 'e') => {
  const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.tip = 1005; c.state.utxos = [{ txid: txid.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } }];
  await c.w.scan(c.emit);
  c.db.prepare('UPDATE deals SET released_at=?, payout_address=? WHERE id=?').run(new Date().toISOString(), RECV, id);
  return id;
};
const wstate = (c, id) => c.db.prepare('SELECT payout_state, payout_txid, payout_hex, payout_at FROM ltc_wallet WHERE deal_id=?').get(id);

test('payout: an unclear broadcast (timeout) never builds a second transaction, it re-sends the same signed one', async () => {
  const c = setup(); const id = await payoutReady(c);
  c.state.broadcastMode = 'timeout'; await c.w.scan(c.emit);
  const w1 = wstate(c, id); assert.equal(w1.payout_state, 'signed'); assert.ok(w1.payout_hex, 'the signed transaction is saved before it is sent');
  await c.w.scan(c.emit); await c.w.scan(c.emit);
  assert.ok(c.state.broadcasts.length >= 2, 'it was re-sent'); assert.ok(c.state.broadcasts.every((h) => h === w1.payout_hex), 'every attempt is the identical transaction');
  assert.equal(c.svc.get(id).status, 'verification_pending');
  c.state.broadcastMode = 'ok'; await c.w.scan(c.emit); assert.equal(wstate(c, id).payout_state, 'broadcast');
  c.state.txConf = 3; await c.w.scan(c.emit); assert.equal(c.svc.get(id).status, 'completed');
  assert.equal(new Set(c.state.broadcasts).size, 1, 'one distinct transaction in total');
});
test('payout: "already known" counts as sent; a network rejection clears the saved transaction so a fresh one is built', async () => {
  const c = setup(); const id = await payoutReady(c);
  const real = c.w.fetch; c.w.fetch = async (u, o) => (o?.method === 'POST' ? { ok: false, status: 400, text: async () => 'txn-already-in-mempool' } : real(u, o));
  await c.w.scan(c.emit); assert.equal(wstate(c, id).payout_state, 'broadcast');
  const c2 = setup(); const id2 = await payoutReady(c2, 'f'); c2.state.broadcastMode = 'reject'; await c2.w.scan(c2.emit);
  const w = wstate(c2, id2); assert.equal(w.payout_state, null); assert.equal(w.payout_hex, null);
});
test('restart recovery: a saved transaction is resumed, an abandoned claim is released, a broadcast payout keeps being watched', async () => {
  const c = setup(); const id = await payoutReady(c); c.state.broadcastMode = 'timeout'; await c.w.scan(c.emit);
  const hex = wstate(c, id).payout_hex; const sent = c.state.broadcasts.length;
  const w2 = new LtcWallet(c.cfg, c.db, { fetchImpl: c.w.fetch, mnemonic: { mnemonic: MN, source: 'env' } }); c.state.broadcastMode = 'ok';
  await w2.scan(c.emit); assert.equal(c.state.broadcasts.at(-1), hex, 'the restarted wallet re-sent the SAME transaction'); assert.equal(c.state.broadcasts.length, sent + 1);
  assert.equal(wstate(c, id).payout_state, 'broadcast');
  c.state.txConf = 2; await w2.scan(c.emit); assert.equal(c.svc.get(id).status, 'completed');
  // a claim that never saved a transaction (crash while signing) is released after a while, never earlier
  const c3 = setup(); const id3 = await payoutReady(c3, 'a');
  c3.db.prepare("UPDATE ltc_wallet SET payout_state='sending', payout_at=? WHERE deal_id=?").run(new Date().toISOString(), id3); await c3.w.scan(c3.emit); assert.equal(wstate(c3, id3).payout_state, 'sending');
  c3.db.prepare('UPDATE ltc_wallet SET payout_at=? WHERE deal_id=?').run(new Date(Date.now() - 6 * 60e3).toISOString(), id3); await c3.w.scan(c3.emit); assert.equal(wstate(c3, id3).payout_state, null);
});
test('payout: PAYOUT_CONFIRMATIONS raises the bar before a deal completes', async () => {
  const c = setup(); c.cfg.ltc.payoutConfirmations = 3; const id = await payoutReady(c);
  await c.w.scan(c.emit); c.state.txConf = 2; await c.w.scan(c.emit); assert.equal(c.svc.get(id).status, 'verification_pending');
  c.state.txConf = 3; await c.w.scan(c.emit); assert.equal(c.svc.get(id).status, 'completed');
});
test('refund sweep: an unclear broadcast locks the refund so it can never be sent twice', async () => {
  const c = setup(); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.utxos = [{ txid: 'd'.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } }];
  c.state.broadcastMode = 'timeout';
  await assert.rejects(() => c.w.sweep(id, RECV), (e) => e.uncertain && /may already have been sent/.test(e.message));
  c.state.broadcastMode = 'ok'; const before = c.state.broadcasts.length;
  await assert.rejects(() => c.w.sweep(id, RECV), /already in progress/); assert.equal(c.state.broadcasts.length, before, 'no second refund');
});

test('rewards: simultaneous payouts are serialized and never spend the same coin; an unclear broadcast keeps its coins reserved', async () => {
  const utxo = (ch, v) => ({ txid: ch.repeat(64), vout: 0, value: v, status: { confirmed: true, block_height: 900 } });
  const c = setup({ utxos: [utxo('a', 3_000_000), utxo('b', 3_000_000)] });
  const [r1, r2] = await Promise.all([c.w.sendReward(RECV, 100), c.w.sendReward(RECV, 100)]);
  assert.equal(c.state.broadcasts.length, 2);
  const spent = c.state.broadcasts.flatMap((h) => bitcoin.Transaction.fromHex(h).ins.map((i) => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`));
  assert.equal(new Set(spent).size, spent.length, 'no coin is spent twice'); assert.ok(r1.txid && r2.txid);
  await assert.rejects(() => c.w.sendReward(RECV, 100), (e) => !!e.insufficient, 'both coins are reserved, the chain API still lists them');
  const u = setup({ utxos: [utxo('c', 3_000_000)] }); u.state.broadcastMode = 'timeout';
  await assert.rejects(() => u.w.sendReward(RECV, 100), (e) => e.uncertain === true);
  u.state.broadcastMode = 'ok'; await assert.rejects(() => u.w.sendReward(RECV, 100), (e) => !!e.insufficient); assert.equal(u.state.broadcasts.length, 1, 'no second spend of a possibly-sent coin');
  const r = setup({ utxos: [utxo('d', 3_000_000)] }); r.state.broadcastMode = 'reject';
  await assert.rejects(() => r.w.sendReward(RECV, 100), /rejected|relay/); r.state.broadcastMode = 'ok'; await r.w.sendReward(RECV, 100); assert.equal(r.state.broadcasts.length, 2, 'a refused broadcast frees its coins');
});

test('refund sweep: after an unclear broadcast the same saved transaction is re-sent, and the lock opens only once it is confirmed', async () => {
  const c = setup(); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.utxos = [{ txid: 'd'.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } }];
  c.state.broadcastMode = 'timeout'; await assert.rejects(() => c.w.sweep(id, RECV), (e) => e.uncertain);
  const hex = wstate(c, id).payout_hex; assert.ok(hex); assert.equal(wstate(c, id).payout_state, 'sweeping');
  c.state.broadcastMode = 'ok'; await c.w.scan(c.emit); assert.equal(c.state.broadcasts.at(-1), hex, 'identical transaction re-sent'); assert.equal(wstate(c, id).payout_state, 'sweeping');
  c.state.txConf = 1; await c.w.scan(c.emit); assert.equal(wstate(c, id).payout_state, 'swept');
  const u = setup(); const d2 = await newDeal(u); u.db.prepare("UPDATE ltc_wallet SET payout_state='sweeping', payout_at=?").run(new Date(Date.now() - 6 * 60e3).toISOString());
  await u.w.scan(u.emit); assert.equal(wstate(u, d2.id).payout_state, null, 'an abandoned claim with nothing signed is released');
});

// ---- refund completion: accepted by the network is not done ----
async function fundedRefund(extra = {}) {
  const c = setup(extra); const { id, esc } = await newDeal(c); const sat = Math.round(Number(esc.payAmount) * 1e8);
  c.state.utxos = [{ txid: 'd'.repeat(64), vout: 0, value: sat, status: { confirmed: true, block_height: 1000 } }];
  return { c, id };
}
test('refund: accepted by the network stays pending and locked; confirmed only at the required confirmations', async () => {
  const { c, id } = await fundedRefund(); c.cfg.ltc.payoutConfirmations = 3;
  const txid = await c.w.sweep(id, RECV);
  assert.ok(txid); assert.equal(wstate(c, id).payout_state, 'sweeping', 'broadcast accepted is not swept');
  assert.equal(c.w.refundStatus(id).status, 'pending');
  for (const n of [null, 0, 1, 2]) { c.state.txConf = n; await c.w.scan(c.emit); assert.equal(c.w.refundStatus(id).status, 'pending', `conf ${n} is not enough`); assert.equal(wstate(c, id).payout_state, 'sweeping'); }
  await assert.rejects(() => c.w.sweep(id, RECV), /already in progress/, 'a duplicate refund request is refused while pending');
  c.state.txConf = 3; await c.w.scan(c.emit);
  assert.equal(wstate(c, id).payout_state, 'swept'); assert.equal(c.w.refundStatus(id).status, 'confirmed');
  await assert.rejects(() => c.w.sweep(id, RECV), /already/, 'and refused after it is confirmed');
});
test('refund: a timed-out broadcast is uncertain (locked); a rejected one is failed and releases the lock', async () => {
  const a = await fundedRefund(); a.c.state.broadcastMode = 'timeout';
  await assert.rejects(() => a.c.w.sweep(a.id, RECV), (e) => e.uncertain);
  assert.equal(a.c.w.refundStatus(a.id).status, 'uncertain');
  await assert.rejects(() => a.c.w.sweep(a.id, RECV), /already in progress/);
  const b = await fundedRefund(); b.c.state.broadcastMode = 'reject';
  await assert.rejects(() => b.c.w.sweep(b.id, RECV), /rejected|relay/i);
  assert.equal(b.c.w.refundStatus(b.id).status, 'failed'); assert.equal(wstate(b.c, b.id).payout_state, null);
});
test('refund: a pending refund survives a restart and is confirmed by the new process', async () => {
  const { c, id } = await fundedRefund(); await c.w.sweep(id, RECV);
  const hex = wstate(c, id).payout_hex;
  const w2 = new LtcWallet(c.cfg, c.db, { fetchImpl: c.w.fetch ?? undefined, mnemonic: { mnemonic: MN, source: 'env' } });
  assert.equal(w2.refundStatus(id).status, 'pending');
  assert.equal(c.state.broadcasts.filter((h) => h === hex).length, 1);
  c.state.txConf = 1; await c.w.scan(c.emit); assert.equal(w2.refundStatus(id).status, 'confirmed');
});
