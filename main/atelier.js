"use strict";

const jobs = require("./nftjobs");
const wallet = require("./webwallet");
const {engineStamped, engineStateNftPk} = require("./nftwallet");
const HEX = /^0x[0-9a-f]{64}$/i;

function object(value) {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

// StateNft.parseMeta accepts names at the root, as nested objects or as encoded JSON.
function tokenMeta(raw) {
  const outer = object(raw) || {};
  const root = {...outer, ...object(outer.token)};
  const meta = {...root, ...object(root.name)};
  const string = (value, fallback = "") => typeof value === "string" && value ? value : fallback;
  return {
    name: string(meta.name, typeof raw === "string" && !object(raw) ? raw : "Collection"),
    description: string(meta.description), mode: string(meta.mode, meta.base ? "url" : "embed"),
    size: Number(meta.size || root.totalamount || root.total || 0),
    base: string(meta.base), ext: string(meta.ext, ".png"), icon: string(meta.url || meta.image || meta.icon),
    externalurl: string(meta.external_url), webvalidate: string(meta.webvalidate),
    attributes: Array.isArray(meta.attributes) ? meta.attributes : [], itemtraits: object(meta.traits), ticker: string(meta.ticker), nft: String(meta.nft) === "true"
  };
}

async function read(command) {
  const reply = await wallet.nodeReply(command);
  if (!reply || reply.status !== true || reply.pending) throw Error("Could not read the node reply");
  return reply.response;
}

async function gallery(manual = false) {
  return jobs.withWallet(null, async (state, save, walletId) => {
    const balance = await read("balance");
    const tip = Number((await read("block"))?.block);
    if (!Array.isArray(balance)) throw Error("Could not read the node wallet.");
    const keys = (await read("keys action:list"))?.keys;
    if (!Array.isArray(keys)) throw Error("Could not verify the node wallet identity.");
    const mine = new Set(keys.map(k => String(k?.publickey || "").toLowerCase()));
    const known = new Map(state.collections.filter(r => r.tokenid).map(r => [r.tokenid.toLowerCase(),r]));
    const unfound = state.collections.filter(r => !r.tokenid);
    const coins = [], changes = [], remove = new Set(), scanned = new Set();
    let unavailable = 0;
    for (const holding of balance) {
      if (holding?.tokenid === "0x00") continue;
      if (!HEX.test(holding?.tokenid || "")) throw Error("Could not read the node wallet.");
      const tokenid = holding.tokenid, prior = known.get(tokenid.toLowerCase());
      if (!manual && prior && prior.created !== 0) continue; // minted or pre-upgrade local jobs
      let meta = tokenMeta(holding.token);
      const candidate = Number.isSafeInteger(meta.size) && meta.size > 0 && ["embed","url"].includes(meta.mode);
      if (candidate || prior) {
        let definition;
        try { definition = await read("tokens tokenid:" + tokenid); }
        catch { unavailable++; continue; }
        if (typeof definition?.script !== "string" || !definition.script.trim() ||
            String(definition.tokenid || "").toLowerCase() !== tokenid.toLowerCase()) { unavailable++; continue; }
        const pk = engineStateNftPk(definition.script);
        if (HEX.test(pk || "")) {
          scanned.add(tokenid.toLowerCase());
          if (prior) continue;
          meta = tokenMeta(definition);
          // The shared mint engine must have first chance to bind an unconfirmed job to its token.
          if (unfound.some(r => r.name === meta.name)) continue;
          changes.push({...meta, tokenid, creatorpk:pk, creatoraddr:"", phase:"DONE",
            created:0, posted:0, postedat:0, items:[], error:""});
          continue;
        }
        if (prior && prior.created !== 0) continue;
        if (prior && prior.phase === "DONE") remove.add(prior.id);
      }
      const single = meta.nft || (meta.icon && !meta.ticker && Number(holding.total) > 0 && Number(holding.total) <= 100);
      coins.push({...meta, tokenid, token:holding.token, name:meta.name, kind:single?"NFT":"Token",
        ticker:meta.ticker, balance:holding.confirmed, total:holding.total});
    }
    // A previously misfiled adoption can outlive the last wallet holding.
    const held = new Set(balance.map(h => String(h?.tokenid).toLowerCase()));
    for (const row of known.values()) {
      if (row.created !== 0 || row.phase !== "DONE" || !HEX.test(row.tokenid) || held.has(row.tokenid.toLowerCase())) continue;
      try {
        const def = await read("tokens tokenid:" + row.tokenid);
        if (!def?.script?.trim() || !def.tokenid || String(def.tokenid).toLowerCase() !== row.tokenid.toLowerCase()) { unavailable++; continue; }
        if (!engineStateNftPk(def.script)) remove.add(row.id);
      } catch { unavailable++; }
    }
    await jobs.assertIdentity(walletId);
    if (changes.length || remove.size) {
      state.collections = state.collections.filter(r => !remove.has(r.id));
      for (const row of changes) {
        if (state.collections.some(r => String(r.tokenid).toLowerCase() === row.tokenid.toLowerCase())) continue;
        row.id = jobs.nextJobId(state);
        state.collections.push(row);
      }
      save();
    }
    return {walletId, unavailable, scanned:manual ? [...scanned] : [], holdings:coins, collections:state.collections.filter(r => r.phase !== "BURIED" || Number.isSafeInteger(tip) && r.buriedat > 0 && tip-r.buriedat <= 50).map(row => ({
      id:row.id, tokenid:row.tokenid, name:row.name, description:row.description,
      itemtraits:row.itemtraits, attributes:row.attributes, mode:row.mode, base:row.base, ext:row.ext, icon:row.icon, size:row.size, phase:row.phase,
      creatorpk:row.creatorpk, creatoraddr:row.creatoraddr, mine:mine.has(String(row.creatorpk).toLowerCase()),
      webvalidate:row.webvalidate, externalurl:row.externalurl, error:row.error, previousPhase:row.previousPhase, buriedat:row.buriedat,
      stamped:(row.items || []).filter(item => item.sealed || item.coinid && !item.reservedat).length
    }))};
  });
}

async function survey(id, tokenid) {
  const result = await jobs.survey(id, tokenid);
  await jobs.assertIdentity(id);
  return {partial: result.partial === true, coins: result.coins.filter(c =>
    c && HEX.test(c.coinid) && c.tokenid?.toLowerCase() === tokenid.toLowerCase() && Array.isArray(c.state)
  ).map(c => ({coinid: c.coinid, tokenid, address: c.miniaddress || c.address,
    edition: engineStamped(c), state: c.state, amount: c.tokenamount, collection: true}))};
}

async function departure(id,tokenid,coinid) {
  if (!HEX.test(tokenid) || !HEX.test(coinid)) throw Error("Invalid coin or token ID");
  await jobs.assertIdentity(id);
  const result=await read("coins tokenid:"+tokenid+" coinid:"+coinid);
  if (!Array.isArray(result)) throw Error("Could not read the node wallet.");
  await jobs.assertIdentity(id);
  return result.length === 0;
}
async function artworkLink(walletId,tokenid,field) {
  if (!HEX.test(tokenid) || !["base","externalurl","webvalidate","icon"].includes(field)) throw Error("Invalid artwork link.");
  const current = await gallery();
  if (current.walletId !== walletId) throw Error("The node wallet changed. Review the action again.");
  const row = [...current.collections,...current.holdings].find(item=>item.tokenid?.toLowerCase()===tokenid.toLowerCase());
  const url = row?.[field];
  const domain = require("./salon/domain");
  if (!domain.remoteUrl(url)) throw Error("Invalid artwork link.");
  return domain.httpUrl(url);
}
module.exports = {gallery, survey, departure, tokenMeta, artworkLink};
