"use strict";

const D = require("./domain");
const { DEAD_BLOCKS } = require("../reserve");
const MINUTE = 60_000;
const OPEN_THROTTLE = 4 * MINUTE;
const FOREGROUND_INTERVAL = 20 * MINUTE;
const BACKGROUND_INTERVAL = 4 * 60 * MINUTE;
const FRESH = 1000, SCAN = 1500;
const foreignId = (a, b) => a.toLowerCase() !== b.toLowerCase();

function shuffle(rows, random) {
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  return rows;
}

function candidates(a, rows, random) {
  const own = {...a.identity, url:a.url};
  const follows = new Set(a.follows.map(f => f.tokenid.toLowerCase()));
  const mine = own.tokenid.toLowerCase(), seen = new Set([mine]), followed = [], others = [];
  for (const row of rows) {
    const id = row.tokenid.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    (follows.has(id) ? followed : others).push(row);
  }
  return [own, ...shuffle(followed, random), ...shuffle(others, random)];
}

// Only bind evidence for a send whose returned transaction actually contains this beacon.
function receipt(value, link) {
  const txn = value?.body?.txn;
  if (!D.TOKEN(value?.txpowid) || !Array.isArray(txn?.inputs) || !txn.inputs.length ||
      txn.inputs.length > 128 || !txn.inputs.every(c => D.TOKEN(c?.coinid)) ||
      !Array.isArray(txn.outputs) || !txn.outputs.some(c => c?.address === D.SQUARE && c.tokenid === "0x00" && c.amount === D.DUST && c.storestate === true) ||
      !D.entries([{state:txn.state}]).some(r => !foreignId(r.tokenid, link.tokenid) && r.url === link.url && r.handle === link.handle)) return {};
  return {txpowid:value.txpowid, inputs:txn.inputs.map(c => c.coinid)};
}

async function eligible(row, tip, now, cmd) {
  if (!row || row.stage === "prepared") return true;  // the dispatch boundary always commits "posting" first
  if (now - row.at < FOREGROUND_INTERVAL || !Number.isSafeInteger(row.block) || tip - row.block < DEAD_BLOCKS ||
      !D.TOKEN(row.txpowid) || !Array.isArray(row.inputs) || !row.inputs.length ||
      row.inputs.length > 128 || !row.inputs.every(D.TOKEN)) return false;
  const chain = await cmd("txpow onchain:" + row.txpowid);
  if (chain?.found === true) {
    // A confirmed announcement may have aged all the way out of the square while Desktop was closed.
    const height = Number(chain.block), chainTip = Number(chain.tip), depth = Number(chain.confirmations);
    return D.TOKEN(chain.blockid) && Number.isSafeInteger(height) && height > 0 && Number.isSafeInteger(chainTip) &&
      chainTip >= height && chainTip - height === depth && depth >= FRESH && tip - height >= FRESH;
  }
  if (chain?.found !== false) return false;
  // nftcoins.releaseDead: an absent TxPoW alone cannot distinguish asynchronous mining or a reorg.
  for (const input of row.inputs) {
    const coins = await cmd("coins relevant:true checkmempool:true coinid:" + input);
    if (!Array.isArray(coins) || !coins.some(c => c?.coinid?.toLowerCase() === input.toLowerCase() && c.spent === false)) return false;
  }
  return true;
}

function createRenewal({now, square, cmd, same, verified, myTokens, checkpoint, dispatch, random = Math.random}) {
  let visibleWallet = "", visibleAt = 0, opened = false;
  function presence(w) {
    const at = now();
    if (visibleWallet !== w || at - visibleAt >= 75_000) opened = true;
    visibleWallet = w;
    visibleAt = at;
  }
  async function tick(w, a) {
    if (!a.identity || a.keepAlive === false || !D.TOKEN(a.identity.tokenid) || !D.remoteUrl(a.url)) return;
    const at = now(), visible = visibleWallet === w && at - visibleAt < 75_000;
    const minGap = visible ? (opened ? OPEN_THROTTLE : FOREGROUND_INTERVAL) : BACKGROUND_INTERVAL;
    if (a.lastRenewal > 0 && at >= a.lastRenewal && at - a.lastRenewal < minGap) {
      if (visible) opened = false;
      return;
    }
    const fresh = await square(FRESH), discovered = await square(SCAN);
    const tip = Number((await cmd("block"))?.block);
    if (!Number.isSafeInteger(tip) || tip < 1) return;
    await same(w);
    const live = new Map(fresh.map(r => [r.tokenid.toLowerCase(),r]));
    const rows = a.renewals ||= {};
    for (const [id, observed] of live) {
      const row = rows[id];
      if (row?.url === observed.url && (!row.handle || row.handle === observed.handle)) delete rows[id];
    }
    let attempts = 0;
    for (const link of candidates(a, discovered, random)) {
      if (attempts >= (visible ? 6 : 3)) break;
      const id = link.tokenid.toLowerCase();
      const observed = live.get(id);
      if (observed?.url === link.url && observed.handle === link.handle) continue;
      if (!await eligible(rows[id], tip, at, cmd)) continue;
      if (foreignId(id, a.identity.tokenid)) {
        if (!await verified(link)) continue;
      } else if (!(await myTokens()).some(t => !foreignId(t.tokenid, id))) continue;
      const command = D.announceCommand(link);
      const row = rows[id] = {stage:"prepared", url:link.url, handle:link.handle, at:now(), block:tip};
      await checkpoint(w, a);
      attempts++;
      let reply;
      try {
        reply = await dispatch(command, w, async () => {
          row.stage = "posting";
          await checkpoint(w, a);
        });
      } catch { /* A submitted command may have lost its reply. */ }
      await same(w);
      if (reply?.status === false && !reply.pending && !reply.response?.txpowid) delete rows[id];
      else if (row.stage === "posting" && reply?.status === true && !reply.pending) {
        Object.assign(row, {stage:"submitted"}, receipt(reply.response, link));
      }
      await checkpoint(w, a);
    }
    a.lastRenewal = now();
    await checkpoint(w, a);
    if (visible) opened = false;
  }
  return {tick, presence};
}

module.exports = {createRenewal, receipt, eligible};
