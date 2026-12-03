"use strict";
/*
 * NFTwallet's mint jobs, and the one StateNFT mint engine NFTwallet and Atelier share (0.20.46, docs/ATELIER-SALON-PORT.md
 * §4.1). The engine is Pandamonium Android's integrated Atelier MintEngine (nft-helper/, resources/nftwallet.jar), run
 * one tick at a time as a child process that asks this host for every node command and every save.
 *
 * Rules kept here (the engine keeps its own):
 *  - one tick at a time, inside withWallet, after the wallet identity is read; the identity is read again before every
 *    command the engine sends, and only the engine's command verbs pass;
 *  - a txnpost or tokencreate whose answer did not come back (a timeout, a cut connection) or came back pending is NOT
 *    a failure: the engine is told it was posted, so it never cleans up and re-posts it as if it had failed. The chain
 *    decides (a stamp is reserved on its coin and re-posted only onto that same coin; a create is never posted twice);
 *  - a lost collection create is never minted again (the old "Retry creation" is gone): the engine binds the token when
 *    the wallet shows it, and asks the user to choose when several exactly matching tokens exist. A create the node
 *    definitely refused (status:false, no txpowid; or never sent) ends the job FAILED with the node's error: the user
 *    starts a new mint, nothing is posted again by itself;
 *  - Token and NFT mints are always signed with the creator key (signtoken), with the phones' record limits;
 *  - the JSON metadata is built in the phones' key order (NFTwallet's MintView for Token/NFT; the engine's StateNft for
 *    collections) and measured as Android's org.json writes it ("/" as "\/"): that length is what the signed-record
 *    budget is about.
 */
const fs = require("node:fs"), path = require("node:path"), readline = require("node:readline");
const {spawn} = require("node:child_process");
const {app} = require("electron");
const {nodeReply} = require("./webwallet");
const {isDeepStrictEqual} = require("node:util");
const cmdverb = require("./cmdverb"), {oneCommand} = cmdverb;
const COLLECTION_KIND = "Collection";
const HEX = /^0x[0-9a-f]{64}$/i;
// The signed-record budget (nft-helper/MintEngine.java, measured on chain; never change one without a new on-chain ladder)
const TRANSFER_PAIR_BUDGET = 19500, DEF_WRAPPER = 533, DEF_SPLIT_MAX = 17300, DEF_SIGN_WEIGHT = 8400, ICON_BUDGET = 6000;
const META_MAX = DEF_SPLIT_MAX - DEF_WRAPPER - DEF_SIGN_WEIGHT;   // 8367
const SENDABLE_MAX = TRANSFER_PAIR_BUDGET - DEF_WRAPPER - DEF_SIGN_WEIGHT;   // 10567: a single edition never splits
const RESERVED_KEYS = ["name", "url", "description", "ticker", "webvalidate", "external_url", "owner", "nft", "icon", "attributes"];
const PARKED = ["DONE", "DAMAGED", "BURY", "BURIED", "STOPPED", "FAILED"];
const MAX_POSTS = 8;            // txnposts per engine tick, across every row (a burst of competing posts starves itself); never a tokencreate
const RELEASE_AFTER = 60;       // blocks a reserved coin must have been gone before the user may release its edition
const DEAD_CREATE = 20;         // blocks after a create was posted with nothing found: it no longer holds a freeze
const BURY_STALL = 100;         // blocks after which a burial that did not finish may go back to its mint phase
// A tokencreate's TxPoW beyond its stored name (header, one input's proof and signature, script, outputs): measured 5252 to
// 5623 bytes on a 1.1.2.31 node (2026-12-03 live run), doubled for a second input's signature. The node ACCEPTS a tokencreate
// over the network's TxPoW cap (status:true, a txpowid) and then drops it ("Mempool txn too big"): it is refused here first.
const TXPOW_OVERHEAD = 12000;
let workerTimeout = 180000;
const ENGINE_VERBS = /^(?:block|balance|tokens|tokencreate|coins|send|txn(?:create|delete|check|input|output|state|sign|basics|post))(?: |$)/;
const root = () => path.join(app.getPath("userData"), "nftwallet");
const logWallet = new (require("node:async_hooks").AsyncLocalStorage)();
const {createNodeLog, fileText, scrub} = require("./nodelog");
function walletLog(id) {
  if (!HEX.test(id)) throw Error("Invalid wallet identity");
  return createNodeLog(path.join(root(),"logs",id),{maxBytes:256*1024});
}
function log(line) {
  try {
    const node=require("./node-manager");
    node.log("[nftwallet] " + line);
    const id=logWallet.getStore();
    if (id) {
      fs.mkdirSync(root(),{recursive:true,mode:0o700});
      walletLog(id).append(scrub(line,node.secret).slice(0,8192));
    }
  } catch { /* Diagnostic storage cannot interrupt a mint or transfer. */ }
}
async function engineLog(id,clear=false) {
  if (!HEX.test(id) || typeof clear!=="boolean") throw Error("Invalid wallet identity");
  return withWallet(id,()=>{
    const files=walletLog(id);
    if (clear) {
      for (const file of [files.older,files.file]) {
        try {fs.unlinkSync(file);} catch(e) {if (e.code!=="ENOENT") throw e;}
      }
      return [];
    }
    return fileText(files).trimEnd().split("\n").filter(Boolean).slice(-250).reverse();
  });
}
let queue = Promise.resolve(), ticking = false, lastTick = "";
// main.js: freeze.isFrozen("nftwallet"), one check for every spend NFTwallet makes (nftwallet.move, nftcoins.post and distribute,
// Mint again), each made before its journal row is written.
let frozen = () => false;
function setFrozenCheck(fn) { frozen = typeof fn === "function" ? fn : () => false; }
function assertNotFrozen() { if (frozen()) throw Error("NFTwallet is frozen: nothing is sent from it until it is unfrozen on the Apps tab. Nothing was sent."); }
function serial(fn) {
  const result = queue.then(fn);
  queue = result.catch(()=>{});
  return result;
}
// A provisional RPC response cannot establish a balance, chain tip or absence of a coin.
async function checkedCommand(command) {
  const reply = await nodeReply(command);
  if (!reply || reply.status !== true || reply.pending) throw Error(reply?.error || "Could not read the node reply");
  return reply.response;
}
async function identity() {
  const keys = (await checkedCommand("keys action:list")).keys;
  const first = keys?.find(k => /^(?:0x)?0+$/i.test(k.modifier));
  if (!HEX.test(first?.publickey)) throw Error("Could not verify the node wallet identity.");
  return first.publickey.toUpperCase().replace(/^0X/,"0x");
}
function file(id) { if (!HEX.test(id)) throw Error("Invalid wallet identity"); return path.join(root(), id + ".json"); }
function parse(s) {
  const state = JSON.parse(s);
  if (!Array.isArray(state.collections) || !state.pending || !Array.isArray(state.payments) || !Array.isArray(state.distributions)) throw Error("Could not read NFTwallet jobs.");
  if (state.airdrops === undefined) state.airdrops=[];
  if (!Array.isArray(state.airdrops)) throw Error("Could not read Atelier airdrop jobs.");
  state.creates = state.creates || {};   // the collection create journal (the phone's "create:<id>"), since 0.20.43
  return state;
}
function read(id) {
  let s; try { s = fs.readFileSync(file(id),"utf8"); } catch (e) { if(e.code === "ENOENT") return {collections:[],pending:{},payments:[],distributions:[],creates:{},airdrops:[]}; throw e; }
  return parse(s);
}
function save(id, state) {
  const dest=file(id), tmp=dest+".tmp";
  fs.mkdirSync(root(),{recursive:true,mode:0o700});
  const fd=fs.openSync(tmp,"w",0o600);
  try { fs.writeFileSync(fd, JSON.stringify(state)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp,dest);
  if (process.platform !== "win32") {
    const dir=fs.openSync(root(),"r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}
async function assertIdentity(id) {
  if (!HEX.test(id) || await identity() !== id) throw Error("The node wallet changed. Review the action again.");
}
async function withWallet(id, fn) {
  return serial(async () => {
    const actual = await identity();
    if (id && id !== actual) throw Error("The node wallet changed. Review the action again.");
    const state = read(actual);
    return logWallet.run(actual, fn, state, () => save(actual,state), actual);
  });
}
function safeText(value, max) {
  if (typeof value !== "string" || value.length > max || /[;\x00-\x1F\x7F]|\p{Cs}/u.test(value)) throw Error("Invalid mint metadata.");
  // { } [ ] would let the node read the rest of the text as more tokencreate parameters ("a} burn:100 name:x decimals:{"):
  // refused, never escaped, as the phones' Args.isSafeMeta
  if (/[{}[\]]/.test(value)) throw Error("Mint metadata may not hold { } [ or ]. Nothing was minted.");
  return value;
}
function url(value) {
  if (!value) return "";
  safeText(value,2048);
  if (!/^(https?:\/\/|ipfs:\/\/)[a-z0-9/%#?&.,:!_~+=@-]+$/i.test(value)) throw Error("Invalid image or validation URL.");
  return value;
}
function image(value, max) {
  if (!value) return "";
  if (/^(?:https?|ipfs):/i.test(value)) return url(value);
  if (typeof value !== "string" || value.length > max || !/^[A-Za-z0-9+/]+=*$/.test(value)) throw Error("Image exceeds its on-chain size budget.");
  return value;
}
/** JSON exactly as Android's org.json writes it (the phones and the engine): JSON.stringify, with every "/" as "\/". */
const androidJson = (value) => JSON.stringify(value).replaceAll("/", "\\/");   // U+2028/U+2029 stay raw, as org.json's JSONStringer writes them
/** The record's length as the NODE stores it, in UTF-8 bytes: its JSON writer (org.minima.utils.json) also writes U+007F–U+009F
 *  and U+2000–U+20FF as six-character escapes. The signed-record budget is about bytes, never UTF-16 characters (nft-helper nodeLen). */
const nodeLen = (value) => Buffer.byteLength(androidJson(value).replace(/[\u007f-\u009f\u2000-\u20ff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")), "utf8");
/** Read a tokencreate as the node will (main/cmdverb.js): one command, nothing odd, exactly the expected parameters, none twice. */
function checkTokencreate(command, required, optional = []) {
  oneCommand(command);
  const odd = cmdverb.unclear(command);
  if (odd) throw Error(odd);
  const r = cmdverb.read(command), names = r.params.map(([n]) => cmdverb.fold(n));
  if (r.error || r.verb !== "tokencreate" || new Set(names).size !== names.length || required.some(n => !names.includes(n)) || names.some(n => !required.includes(n) && !optional.includes(n)))
    throw Error("The node would read this tokencreate with other parameters (" + names.join(", ") + ") than the mint asks for. Nothing was submitted.");
  return command;
}
/** The network's TxPoW size cap, from the tip block's magic numbers (65536 on mainnet today; consensus can move it). */
async function txpowMax() {
  const { hash } = (await checkedCommand("block")) || {};
  const lookup = HEX.test(hash || "") && require("./explorer").command("txpow", hash);
  const cap = lookup && (await checkedCommand(lookup))?.header?.magic?.currentmaxtxpowsize;
  const max = (typeof cap === "string" || typeof cap === "number") && Math.floor(Number(cap));
  if (!Number.isSafeInteger(max) || max <= 0) throw Error("Could not read the network's size limit from the node. Nothing was sent; it is tried again next block.");
  return max;
}
/** Why this tokencreate's whole TxPoW would pass the network's cap ("" when it fits): its name as the node stores it, the
 *  signature signtoken adds to it, and the rest of the TxPoW (TXPOW_OVERHEAD). Throws when the cap cannot be read. */
async function txpowRefusal(command) {
  const raw = cmdverb.paramValue(command, "name") || "";
  let name; try { name = nodeLen(JSON.parse(raw)); } catch (e) { name = Buffer.byteLength(raw, "utf8"); }
  const size = name + (cmdverb.paramValue(command, "signtoken") ? DEF_SIGN_WEIGHT : 0) + TXPOW_OVERHEAD, max = await txpowMax();
  return size > max ? "This creation would be about " + size + " bytes on chain, over the network's limit of " + max
    + " bytes: the node would take it and then drop it, so nothing would be minted. Use a hosted image, fewer traits or shorter text. Nothing was sent." : "";
}
/** A tokencreate the node answered but built over the network's cap ("" when within it): the network drops it, never mines it. */
function oversize(reply) {
  const size = Number(reply?.response?.size), max = Number(reply?.response?.header?.magic?.currentmaxtxpowsize);
  return size > 0 && max > 0 && size > max ? "The node built this creation at " + size + " bytes, over the network's limit of " + max
    + " bytes: the network drops it, so nothing was minted." : "";
}
/** Every coin a create spent is still unspent and in no transaction the node holds or mines (coins checkmempool:true): the
 *  create is gone from this node and was never mined, since mining it spends them. */
async function inputsIdle(inputs) {
  for (const c of inputs) {
    const here = await checkedCommand("coins relevant:true checkmempool:true coinid:" + c);
    if (!Array.isArray(here) || !here.some(x => x?.coinid === c)) return false;
  }
  return inputs.length > 0;
}
const createInputs = (r) => Array.isArray(r.createinputs) ? r.createinputs.filter(c => HEX.test(c)) : [];
const CREATE_DEAD = 3;          // confirmations a create's spent input needs before the create counts as dead
/** Watches every collection create still waiting for its token (CREATE, no token id, a create on record with its coins):
 *  - inputgone[c]: the first tip at which input c was no longer among the chain's unspent coins (`coins` without
 *    checkmempool lists unspent coins only); cleared if it is seen unspent again (a reorg);
 *  - createdead: an input has been gone CREATE_DEAD blocks while no token took the row: the create spends that coin, so
 *    it can never be mined now. Mint again re-arms the job directly (LOW-3);
 *  - notaccepted: DEAD_CREATE blocks on, every input is still unspent and in no pending transaction: this node let the
 *    create go. It is NOT dead: a peer may still hold it, and it stays minable while its coins are unspent. Mint again
 *    first spends one of them back to the creator (invalidateCreate), which kills it by consensus (MEDIUM-1).
 *  The row stays in CREATE throughout: the engine still binds its token if it appears. */
async function watchCreates(state) {
  let changed = false;
  for (const r of state.collections) {
    const inputs = createInputs(r);
    if (r.phase !== "CREATE" || r.tokenid || !(Number(r.postedat) > 0) || !inputs.length) continue;
    const gone = r.inputgone && typeof r.inputgone === "object" ? r.inputgone : {};
    for (const c of inputs) {
      const here = await checkedCommand("coins relevant:true coinid:" + c);
      if (!Array.isArray(here) || here.some(x => x?.coinid !== c)) continue;
      if (here.length) { if (c in gone) { delete gone[c]; changed = true; } }
      else if (!(c in gone)) {
        // A block can land between the tick's initial height and this coin read.
        const after = Number((await checkedCommand("block"))?.block);
        if (Number.isSafeInteger(after) && after > 0 && after >= state.tip) { gone[c] = after; changed = true; }
      }
    }
    r.inputgone = gone;
    const cancels=submittedInvalidations(state,r);
    const spent = inputs.find(c => spentFor(r,c,state.tip,cancels));
    if (spent && !(Number(r.createdead) > 0)) {
      r.createdead = state.tip; changed = true;
      log(r.name + ": the collection's creation (posted at block " + r.postedat + ") can no longer be mined: its coin " + spent + " has been spent since block " + gone[spent] + ". Nothing was minted.");
    } else if (!spent && Number(r.createdead) > 0) { delete r.createdead; changed = true; }
    if (!spent && !(Number(r.notaccepted) > 0) && state.tip - Number(r.postedat) >= DEAD_CREATE && await inputsIdle(inputs)) {
      r.notaccepted = state.tip; changed = true;
      log(r.name + ": the collection's creation (posted at block " + r.postedat + ") was not accepted by the network: its coins " + inputs.join(", ") + " are unspent and in no pending transaction. Nothing was minted.");
    }
    // INFO-4: once Mint again would be offered, a token that may be the first create's is named (the screen never says nothing was minted)
    const landed = (spent || Number(r.notaccepted) > 0) ? (await landedTwin(state, r))?.tokenid || "" : "";
    if (landed !== (r.createlanded || "")) { if (landed) r.createlanded = landed; else delete r.createlanded; changed = true; }
  }
  return changed;
}
/** INFO-6: once a job has bound its token id, its open invalidation spend lost the race (the create spent its coin): it is
 *  closed "superseded", holds nothing, and leaves reconcile's polling. A "building" one is cleanBuilt's (its txn may be at the node). */
function supersedeSpends(state) {
  let changed = false;
  for (const p of state.payments) {
    if (p.kind !== "cancel" || !["submitting", "unknown", "submitted"].includes(p.status)) continue;
    const row = state.collections.find(r => r.id === p.job);
    if (!row || !HEX.test(row.tokenid || "")) continue;
    p.status = "superseded"; changed = true;
    log(row.name + ": the Mint again spend of coin " + p.inputs?.[0] + " (transaction " + p.id + ") is superseded: the first creation's token " + row.tokenid + " is this collection's");
  }
  return changed;
}
/** A token in this wallet that may be this row's create landing after all: same collection name, bound to no job. Wider
 *  than the engine's exact createIdentity match on purpose: before anything is minted again, any doubt stops it. */
async function landedTwin(state, row) {
  const bound = new Set(state.collections.map(r => String(r.tokenid || "").toLowerCase()).filter(Boolean));
  return (await walletTokens()).find(b => !bound.has(b.tokenid.toLowerCase()) && b.name === row.name);
}
async function walletTokens() {
  const balance = await checkedCommand("balance");
  const invalid = () => Error("Could not read the wallet's tokens. Nothing was minted again.");
  if (!Array.isArray(balance)) throw invalid();
  return balance.filter(b => b?.tokenid !== "0x00").map(b => {
    if (!HEX.test(b?.tokenid || "")) throw invalid();
    let token = b.token;
    if (typeof token === "string" && token.trim().startsWith("{")) {
      try { token = JSON.parse(token); } catch { throw invalid(); }
    }
    if (token && typeof token.name === "object") token = token.name;
    const name = typeof token === "string" ? token : token?.name;
    if (typeof name !== "string") throw invalid();
    return {tokenid:b.tokenid, token, name};
  });
}
const OPEN_SPEND = ["building", "submitting", "unknown", "submitted"];
// A replacement create reuses the collection's job id but names a new set of funding inputs.
function attemptCancellations(state,row) {
  const inputs=createInputs(row);
  return state.payments.filter(p=>p.kind==="cancel" && p.job===row.id && Array.isArray(p.inputs) && p.inputs.some(c=>inputs.includes(c)));
}
const openInvalidation = (state, row) => attemptCancellations(state,row).find(p => OPEN_SPEND.includes(p.status));
/** Input c of this row's create is not unspent (inputgone) and has been spent CREATE_DEAD blocks, or this job's own
 *  invalidation spend of it is confirmed (3 confirmations, nftcoins.reconcile): the create can never be mined. */
function submittedInvalidations(state, row) {
  return attemptCancellations(state,row).filter(p=>["submitting","unknown","submitted","confirmed"].includes(p.status));
}
function spentFor(row, c, tip, cancels) {
  if (!row.inputgone || !(c in row.inputgone)) return false;
  if (cancels.length) return cancels.some(p => p.status==="confirmed" && p.inputs?.includes(c));
  return tip - row.inputgone[c] >= CREATE_DEAD;
}
/** Recheck the original input and any journaled cancellation receipt against this chain at the moment of rearming. */
async function createDead(state, row, tip) {
  const cancels=submittedInvalidations(state,row);
  for (const c of createInputs(row)) {
    if (!spentFor(row,c,tip,cancels)) continue;
    const here=await checkedCommand("coins relevant:true coinid:"+c);
    if (!Array.isArray(here) || here.length) continue;
    if (!cancels.length) return true;
    for(const p of cancels) if(p.status==="confirmed" && p.inputs?.includes(c) && await require("./nftcoins").confirmedByCoin(p)) return true;
  }
  return false;
}
/** MEDIUM-1: kills a create the network did not accept by consensus. One of its inputs is spent back to the creator's own
 *  address in an explicit transaction: once that is mined, the create spends a spent coin and no node can mine it. The spend is
 *  nftcoins.post's, the one journaled spend (a "cancel" row for this job: "building" before txncreate, "submitting" just before
 *  txnpost, "notsent" on a throw before it; txndelete on every path; cleanBuilt clears one a stop left behind). */
async function invalidateCreate(state, persist, row, wallet) {
  assertNotFrozen();
  const inputs = createInputs(row), coin = inputs[0], to = row.creatoraddr;
  if (!HEX.test(to || "")) throw Error("This creation has no creator address on record. Nothing was sent.");
  if (!await inputsIdle(inputs)) throw Error("This creation's coins are moving: it may still be mined. Nothing was sent; wait for its token, or use Recover mint.");
  const rows = await checkedCommand("coins relevant:true checkmempool:true coinid:" + coin), c = Array.isArray(rows) ? rows.find(x => x?.coinid === coin) : null;
  if (!c || c.tokenid !== "0x00") throw Error("The creation's coin " + coin + " is not a Minima coin of this wallet. Nothing was sent.");
  const own = await checkedCommand("checkaddress address:" + to);   // INFO-2: back to a plain address of this wallet, nowhere else
  if (own?.relevant !== true || own?.simple !== true) throw Error("The creator address " + to + " is not a plain address of this wallet. Nothing was sent.");
  const record = await require("./nftcoins").post(state, persist, {wallet, tokenid:"0x00", inputs:[coin], outputs:[{address:to, amount:String(c.amount)}]}, null, {kind:"cancel", job:row.id});
  log(row.name + ": Mint again by the user: coin " + coin + " of the creation posted at block " + row.postedat + " spent back to " + to + " (transaction " + record.id + ", " + record.status + ")");
}
/** LOW-1, the one "same identity still pending" predicate: no token id, and in CREATE, paused in CREATE, or FAILED (a job
 *  is only ever parked FAILED at CREATE, MintEngine.parkCreate; Recover sends it back to CREATE). */
const pendingCreate = (r) => !r.tokenid && (r.phase === "CREATE" || (r.phase === "STOPPED" && r.previousPhase === "CREATE") || r.phase === "FAILED");
/** Another job with the same createIdentity still pending (a new mint is refused while one exists). */
const pendingTwin = (state, job) => state.collections.find(r => String(r.id) !== String(job.id) && pendingCreate(r) && sameCreate(r, job));
/** A create of this job is on record: the engine never sends it another (MintEngine.createAttempted). */
const attempted = (state, r) => Number(r.posted) > 0 || Number(r.postedat) > 0 || String(r.id) in (state.creates || {});
/** The twin that stops `job` going (back) into CREATE (resume, Recover of a FAILED job, Mint again): one in CREATE; or, for a
 *  job with no create on record, one parked (paused or FAILED) whose create is on record and not dead, which may still be
 *  mined (LOW-A). Mint again re-arms its job, so it counts as having none (`fresh`). A parked twin with no create on record
 *  never blocks: it is itself refused once this one is in CREATE, so two parked twins never hold each other. */
const blockingTwin = (state, job, fresh) => state.collections.find(r => String(r.id) !== String(job.id) && pendingCreate(r) && sameCreate(r, job)
  && (r.phase === "CREATE" || ((fresh || !attempted(state, job)) && attempted(state, r) && !(Number(r.createdead) > 0))));
const TWIN = (r) => "The same collection is already being created by job " + r.id + ". Nothing was changed; finish that job first.";
/** "Mint again" on a create that was not mined. Refused while a token that may be it is in the wallet, or a twin is being
 *  created. Its create dead (an input spent CREATE_DEAD blocks): the same job is re-armed, the engine sends one new create.
 *  Not dead but not accepted (coins idle): the invalidation spend is sent first, and Mint again re-arms only once that has
 *  CREATE_DEAD confirmations. Anything else may still be mined: refused. */
async function remint(state, persist, row, wallet) {
  assertNotFrozen();
  const landed = await landedTwin(state, row);
  if (landed) throw Error("A token named \"" + row.name + "\" is in this wallet (token id " + landed.tokenid + "): the first creation may have landed. Nothing was minted again; use Recover mint.");
  const twin = blockingTwin(state, row, true);
  if (twin) throw Error(TWIN(twin));
  const tip = Number((await checkedCommand("block"))?.block);
  if (!Number.isSafeInteger(tip)) throw Error("Could not read the chain tip. Nothing was minted again.");
  if (await createDead(state, row, tip)) {
    await assertIdentity(wallet);
    log(row.name + ": Mint again by the user (the create posted at block " + row.postedat + " can no longer be mined)");
    delete state.creates[String(row.id)]; row.posted = 0; row.postedat = 0;
    for (const k of ["createinputs", "notaccepted", "createdead", "inputgone", "createlanded"]) delete row[k];
    return;
  }
  const open = openInvalidation(state, row) || submittedInvalidations(state,row).find(p=>p.status==="confirmed");
  if (open) throw Error("The first creation is being made impossible to mine (transaction " + open.id + ", coin " + open.inputs[0] + "). Mint again sends a new creation once that transaction has " + CREATE_DEAD + " confirmations. Nothing was minted again.");
  if (!(Number(row.notaccepted) > 0)) throw Error("The first creation can still be mined. Nothing was minted again; wait for its token, or use Recover mint.");
  await invalidateCreate(state, persist, row, wallet);
}
/** User choices identify a pending collection within this wallet. getaddress may choose a different
 * signer on every call. Each persisted job keeps its original key for signing and on-chain adoption. */
const sameCreate = (a, b) => (a.webvalidate || "") === (b.webvalidate || "") && isDeepStrictEqual(collectionMeta(a), collectionMeta(b));
function collectionMeta(r) {
  const m = {name: r.name || "Collection", description: r.description || "", mode: r.mode || "url", size: r.size};
  if (m.mode === "url") { m.base = r.base || ""; m.ext = r.ext || ".png"; }
  if (r.icon) m.url = r.icon.startsWith("http") ? r.icon : "<artimage>" + r.icon;
  if (r.externalurl) m.external_url = r.externalurl;
  if (r.itemtraits && typeof r.itemtraits === "object" && Object.keys(r.itemtraits).length) m.traits = r.itemtraits;
  return m;
}
/** MintEngine.jointGate: "sign", or why the signed record cannot carry these plates (the engine's own words). */
function jointGate(metaLen, maxImg) {
  if (metaLen > META_MAX) return "record " + (metaLen + DEF_WRAPPER + DEF_SIGN_WEIGHT) + "B signed cannot split under the 64KB cap (metadata " + metaLen
    + "B > " + META_MAX + "B) - fewer items, lighter traits or hosted icon";
  const room = TRANSFER_PAIR_BUDGET - DEF_WRAPPER - DEF_SIGN_WEIGHT - metaLen;
  if (maxImg > room) return "largest image " + maxImg + "B exceeds the " + room + "B image budget left by the signed record (metadata " + metaLen
    + "B) - smaller images, lighter traits or hosted icon";
  return "sign";
}
const plateGate = (row, maxImg) => jointGate(nodeLen(collectionMeta(row)), maxImg);
/** A collection job id never used before in this wallet's file, its journal included (a reused id would inherit a create record). */
function nextJobId(state) {
  const id = Math.max(Number(state.nextId) || 1, ...state.collections.map(r => Number(r.id) + 1), ...Object.keys(state.creates || {}).map(k => Number(k) + 1).filter(Number.isSafeInteger));
  state.nextId = id + 1;
  return id;
}
const pendingSingle = r => ["Token", "NFT"].includes(r.kind) && (["submitting", "unknown", "unconfirmed"].includes(r.status) || (r.status === "submitted" && !HEX.test(r.txpowid || "")));

function sameSingleMetadata(a, b) {
  const parts = value => /^([^:]+:[^:]+:[^:]+):(.+)$/s.exec(value);
  const x = parts(a), y = parts(b);
  return !!x && !!y && x[1] === y[1] && isDeepStrictEqual(JSON.parse(x[2]), JSON.parse(y[2]));
}

// Older journals have the name and kind only. Keep those mints protected when the wallet upgrades.
async function checkPendingSingle(row, persist, tip, clear, id) {
  const holdings = await walletTokens();
  await assertIdentity(id);
  const encoded = row.meta && /^[^:]+:[^:]+:[^:]+:(.+)$/s.exec(row.meta);
  const metadata = encoded ? JSON.parse(encoded[1]) : null;
  for (const {name, token, tokenid} of holdings) {
    if (name !== row.name) continue;
    if (metadata && typeof token === "object" && Object.entries(metadata).every(([k,v]) => isDeepStrictEqual(token[k],v))) {
      row.status = "confirmed"; row.tokenid = tokenid; persist();
    }
    throw Error("A matching token is in this wallet. Check its token ID before minting again: " + tokenid);
  }
  if (!Number.isSafeInteger(tip) || tip <= 0) throw Error("Could not read the chain tip. Nothing was minted again.");
  if (!Number.isSafeInteger(row.block) || row.block <= 0) {
    row.block = tip; persist();
  }
  if (!clear || tip - row.block < DEAD_CREATE) {
    throw Error("The mint outcome is not known yet. After 20 blocks you can review and clear it in Mint activity.");
  }
  row.status = "cleared";
  persist();
}

function studioTraits(value,limit) {
  if (!Array.isArray(value) || value.length>limit) throw Error("Invalid artwork traits.");
  return value.map(pair=>{
    const trait_type=safeText(pair?.trait_type,100),text=safeText(pair?.value,100);
    if(!trait_type || !text) throw Error("Enter both a trait and its value.");
    return {trait_type,value:text};
  });
}
async function mint(id, opts, studioGuard) {
  const assertReady=()=>{assertNotFrozen();if(typeof studioGuard==="function")studioGuard();};
  assertReady();
  await assertIdentity(id);
  return withWallet(id,async (state,persist) => {
    const {kind} = opts;
    if (!["Token","NFT","Collection"].includes(kind)) throw Error("Unknown mint type.");
    const name=safeText(opts.name,128).trim(), description=safeText(opts.description || "",1024);
    if (!name) throw Error("Enter a token name.");
    const address = await checkedCommand("getaddress");
    if (!HEX.test(address?.publickey) || !HEX.test(address?.address)) throw Error("Could not verify the creator key.");
    const webvalidate=url(opts.webvalidate), external=url(opts.external);
    if (kind === COLLECTION_KIND) {
      const size=Number(opts.size), mode=opts.mode, icon=image(opts.icon,ICON_BUDGET);
      if (!Number.isInteger(size) || size<2 || size>20 || !["embed","url"].includes(mode)) throw Error("Choose 2 to 20 collection items.");
      if (/^ipfs:/i.test(icon)) throw Error("A collection icon must be an https:// address or an embedded image.");   // the engine seals anything else as embedded data
      const base=mode === "url" ? url(opts.base) : "", ext=mode==="url" ? safeText(opts.ext || ".png",10) : "";
      if (mode==="url" && (!base || !/^\.[a-z0-9]+$/i.test(ext))) throw Error("Enter a valid edition image URL and extension.");
      if (mode==="embed" && (!Array.isArray(opts.images) || opts.images.length !== size)) throw Error("Choose one image for each edition.");
      const items=Array.from({length:size},(_,i)=>{
        const art=mode==="url" ? base+(i+1)+ext : image(opts.images[i],TRANSFER_PAIR_BUDGET);
        if (!art || (mode==="embed" && art.includes(":"))) throw Error("Choose an embedded image for each edition.");
        return {idx:i+1,image:art,coinid:""};
      });
      const job={id:nextJobId(state),name,description,mode,size,base,ext,icon,webvalidate,externalurl:external,
        creatoraddr:address.address,creatorpk:address.publickey,tokenid:"",phase:"CREATE",items,posted:0,postedat:0,error:""};
      if (opts.itemtraits && typeof opts.itemtraits==="object") {
        const traits={};
        for(const [index,list] of Object.entries(opts.itemtraits)) {
          if(!/^[1-9][0-9]?$/.test(index) || Number(index)>size) throw Error("Invalid collection trait index.");
          traits[index]=studioTraits(list,20);
        }
        if(Object.keys(traits).length)job.itemtraits=traits;
      }
      if(opts.wvauto===true) {
        if(!/^atelier\/[a-z0-9-]{1,40}-validate-[a-z0-9-]{1,50}\.txt$/.test(opts.wvrel) || !/^hp_[0-9]+$/.test(opts.wvhost) || !webvalidate)
          throw Error("Invalid automatic web-validation destination.");
        Object.assign(job,{wvauto:1,wvrel:opts.wvrel,wvhost:opts.wvhost,wvdone:0});
      }
      const gate=plateGate(job, mode==="embed" ? Math.max(...items.map(i=>i.image.length)) : 0);
      if (gate!=="sign") throw Error(gate);   // nothing that cannot travel signed is ever queued (the engine refuses it again before tokencreate)
      // Two jobs creating the same token would each take the other's: the one already being created is the one to finish
      const same=pendingTwin(state,job);
      if (same) throw Error("The same collection is already being created (job " + same.id + "). Nothing was queued" + (same.phase==="STOPPED" ? ": it is paused, so resume it." : same.phase==="FAILED" ? ": its creation failed, so use Recover mint on it." : Number(same.notaccepted)>0 ? ": the network did not accept its creation, so use Mint again on it." : "."));
      await assertIdentity(id);
      assertReady();
      state.collections.push(job);persist();lastTick="";return {job:job.id};
    }
    const icon=image(opts.icon,SENDABLE_MAX), art=icon && !/^(https?|ipfs):/.test(icon) ? "<artimage>"+icon+"</artimage>" : icon;
    const amount=String(opts.amount), decimals=Number(opts.decimals);
    if (!/^[1-9]\d{0,19}$/.test(amount) || !Number.isInteger(decimals) || decimals<0 || decimals>16 || (kind==="NFT" && (decimals!==0 || !icon))) throw Error("Invalid token supply, decimals or NFT image.");
    // NFTwallet's MintView key order, the phone this lane ports (apks/NFTwallet MintView.java)
    let metadata;
    if (kind==="NFT") {
      metadata=opts.studio===true ? {name,description,url:art} : {name,url:art};
      if (description && !opts.studio) metadata.description=description;
      if (opts.creator) metadata.owner=safeText(opts.creator,128);
      if (external) metadata.external_url=external;
      if (webvalidate) metadata.webvalidate=webvalidate;
      if(opts.attributes?.length)metadata.attributes=studioTraits(opts.attributes,12);
      metadata.nft="true";
    } else {
      metadata={name};
      if (description) metadata.description=description;
      if (opts.ticker) metadata.ticker=safeText(opts.ticker,24);
      if (art) metadata.url=art;
      if (webvalidate) metadata.webvalidate=webvalidate;
      if (external) metadata.external_url=external;
      if (opts.extra && typeof opts.extra === "object") {
        for (const [k,v] of Object.entries(opts.extra)) {
          if (!/^[a-z][a-z0-9_]{0,31}$/i.test(k) || RESERVED_KEYS.includes(k.toLowerCase()) || Object.hasOwn(metadata,k)) throw Error("Invalid or duplicate metadata field.");
          metadata[k]=safeText(v,512);
        }
      }
    }
    // ALWAYS SIGNED, so the signed record must fit: a token (and an NFT with more than one edition) must split, one edition must travel
    const metaLen=nodeLen(metadata), signed=metaLen+DEF_WRAPPER+DEF_SIGN_WEIGHT;
    if (kind==="Token" && metaLen>META_MAX) throw Error("Record "+signed+"B signed is past the split bound — smaller icon or shorter fields.");
    if (kind==="NFT" && metaLen>(amount==="1" ? SENDABLE_MAX : META_MAX))
      throw Error("Signed, this record is "+signed+"B — past the limit for "+(amount==="1" ? "a sendable record" : amount+" editions (must split)")+". Use a smaller image or shorter text.");
    const burn=String(opts.burn || "0");
    if (!/^\d{1,18}(?:\.\d{1,16})?$/.test(burn)) throw Error("Invalid burn amount.");
    const command=checkTokencreate("tokencreate name:"+JSON.stringify(metadata)+" amount:"+amount+" decimals:"+decimals+(/[1-9]/.test(burn) ? " burn:"+burn : "")+
      (webvalidate ? " webvalidate:"+webvalidate : "")+" signtoken:"+address.publickey, ["name","amount","decimals","signtoken"], ["webvalidate","burn"]);
    const meta=kind+":"+amount+":"+decimals+":"+JSON.stringify(metadata), tip=Number((await checkedCommand("block"))?.block);
    if (!Number.isSafeInteger(tip) || tip <= 0) throw Error("Could not read the chain tip. Nothing was minted again.");
    const open=state.payments.find(p=>pendingSingle(p) && (p.kind===kind && p.name===name && (!p.meta || p.meta===meta || sameSingleMetadata(p.meta, meta))));
    if (open) await checkPendingSingle(open, persist, tip, false, id);
    const tooBig=await txpowRefusal(command);
    if (tooBig) throw Error(tooBig);
    const row={id:require("node:crypto").randomUUID(),name,kind,meta,block:tip,status:"submitting",time:Date.now()};
    await assertIdentity(id);
    assertReady();
    state.payments.push(row);persist();
    let reply, error;
    try { reply=await nodeReply(command); } catch (e) { error=e; }
    const dropped=reply && reply.status===true && reply.pending!==true ? oversize(reply) : "";
    if (dropped) { row.status="refused"; persist(); throw Error(dropped); }
    if (reply && reply.status===true && reply.pending!==true && HEX.test(reply.response?.txpowid || "")) { row.status="submitted"; row.txpowid=reply.response.txpowid; persist(); return {submitted:true}; }
    if (definiteRefusal(reply, error)) { row.status="refused"; persist(); throw Error(String(reply?.error || reply?.message || error?.message || "The node refused the mint.")); }
    row.status="unknown"; persist();
    throw Error("The node did not answer this mint (" + (error ? error.message : "pending") + "): it may have been minted. Check your balance before minting it again.");
  });
}
async function status() {
  return withWallet(null,(s,_save,id)=>({id,collections:s.collections.map(({items,...rest})=>({...rest,stamped:items.filter(i=>i.coinid).length, editable:items.filter(i=>!i.coinid).map(i=>i.idx),
    releasable:items.filter(i=>releasable(i,s.tip)).map(i=>i.idx)})),
    pendingMints:s.payments.filter(pendingSingle).map(({id,name,kind})=>({id,name,kind})),
    payments:s.payments.slice(-100), distributions:s.distributions}));
}
/** A definite refusal: a real reply with status:false, not pending, carrying no txpowid; or a command that never reached the
 *  node (main/rpc.js notSent: refused here, ECONNREFUSED, 401). A timeout, a cut connection, an unreadable or pending reply is
 *  NOT one: the node may have run it. */
const definiteRefusal = (reply, error) => !!((reply && reply.status === false && reply.pending !== true && !/"txpowid"\s*:\s*"0x/i.test(JSON.stringify(reply))) || (!reply && error && error.notSent));
/** The node's answer as the engine reads it. A post whose outcome is unknown is answered as posted (see the top). */
async function engineCommand(command) {
  let reply, error;
  try { reply = await nodeReply(command); } catch (e) { error = e; }
  if (reply && reply.status === true && reply.pending !== true) {
    // a create the node built over the network's cap is dropped, never mined: answered refused (its journal goes; the
    // CREATE phase of a new mint or Recover still adopts an exactly matching token first)
    const dropped = command.startsWith("tokencreate ") ? oversize(reply) : "";
    if (dropped) { log(dropped); return {status:false,error:dropped,refused:true}; }
    return {status:true,response:reply.response};
  }
  const post = /^(?:txnpost|tokencreate) /.test(command), said = String(reply?.error || reply?.message || error?.message || "The node did not answer.");
  const refused = definiteRefusal(reply, error);
  if (post && !refused) {
    log("no answer to " + command.split(" ")[0] + " (" + (error ? error.message : "pending") + "): counted as posted; the chain decides, it is never re-sent as failed");
    return {status:true,pending:true,response:{}};
  }
  return {status:false,error:said,...(command.startsWith("tokencreate ") ? {refused:true} : {})};
}
async function survey(id,tokenid) {
  if (!HEX.test(tokenid || "")) throw Error("Invalid token ID");
  await assertIdentity(id);
  return tickJava({collections:[],pending:{},creates:{}},null,id,undefined,tokenid);
}
function tickJava(state,persist,id,recover,surveyToken) {
  let openTxn = "", posted = false, posts = 0;
  const resources=app.isPackaged ? process.resourcesPath : path.join(__dirname,"../resources");
  const child=spawn(require("./node-manager").javaPath(),["-Xmx128m","-cp",path.join(resources,"nftwallet.jar"),"com.eurobuddha.nftwallet.DesktopMint"],
    {windowsHide:true,env:require("./keymode").childEnv(process.env),stdio:["pipe","pipe","ignore"]});
  return new Promise((resolve,reject)=>{
    let done=false, surveyed;
    const timeout=setTimeout(()=>{ if (openTxn) log("mint worker stopped after " + workerTimeout / 1000 + " s with transaction " + openTxn + " open (" + (posted ? "its txnpost was sent: the chain decides" : "never posted") + ")"); child.kill(); },workerTimeout);
    const abort=e=>{child.kill();reject(e);};
    child.on("error",abort);child.stdin.on("error",abort);
    child.on("close",code=>{clearTimeout(timeout);if (code===0 && done && (!surveyToken || surveyed)) resolve(surveyed); else reject(Error("NFT mint worker stopped."));});
    child.stdin.write(JSON.stringify({collections:state.collections,pending:state.pending,creates:state.creates,survey:surveyToken,...(recover===undefined ? {} : {recover})})+"\n");
    const lines=readline.createInterface({input:child.stdout});
    lines.on("line",async line=>{
      try {
        const event=JSON.parse(line);
        if (event.op==="done") { done=true;child.stdin.end();return; }
        if (surveyToken && event.op==="survey" && Array.isArray(event.payload?.coins)) {surveyed=event.payload;return;}
        if (surveyToken && !(event.op==="cmd" && (event.payload === "block" || new RegExp("^coins tokenid:" + surveyToken + " coinage:[0-9]+ depth:[0-9]+$").test(event.payload)))) {
          throw Error("Unexpected collection survey request.");
        }
        if (event.op==="log") { log(String(event.payload));return; }
        if (event.op==="save") {
          const p=event.payload;
          if (!Array.isArray(p?.collections) || !p.pending || typeof p.pending!=="object" || !p.creates || typeof p.creates!=="object") throw Error("Unexpected NFT mint save.");
          state.collections=p.collections; state.pending=p.pending; state.creates=p.creates; persist();
          child.stdin.write('{"status":true}\n');return;
        }
        if (event.op==="check") {
          let answer={status:true};
          try { checkTokencreate(String(event.payload), ["name","amount","decimals","script","state","signtoken"], ["webvalidate"]); } catch (e) { answer={status:false,error:e.message}; }
          // the whole TxPoW must fit the network's cap; a cap that cannot be read is tried again next block (retry)
          if (answer.status) {
            try { const tooBig=await txpowRefusal(String(event.payload)); if (tooBig) answer={status:false,error:tooBig}; }
            catch (e) { answer={status:false,retry:true,error:e.message}; }
          }
          child.stdin.write(JSON.stringify(answer)+"\n");return;
        }
        if (event.op!=="cmd" || typeof event.payload!=="string") throw Error("Unexpected NFT mint operation.");
        // Any refusal here means the command never reached the node; for a tokencreate it says so (refused:true), so the
        // engine lets its create record go (refuseCreate) instead of holding a creation that was never sent
        const create=/^\s*tokencreate\s/i.test(event.payload);
        const refuse=(why)=>{ log(why + " (" + String(event.payload).split(" ")[0] + ")"); child.stdin.write(JSON.stringify({status:false,error:why,...(create ? {refused:true} : {})})+"\n"); };
        let who;
        try { who=await identity(); }
        catch (e) { if (create) { refuse("The node wallet could not be read (" + e.message + "). Nothing was sent."); return; } throw e; }
        if (who!==id) {
          if (create) { refuse("The node wallet changed during the mint. Nothing was sent."); return; }
          throw Error("Node wallet changed during mint.");
        }
        // A command this host will not send is answered as refused, so only that row errors (never the whole tick)
        let command, refusal="";
        try {
          command=oneCommand(event.payload);
          const LIMIT="The posting limit for this block is reached; the rest goes on next block. Nothing was sent.";
          if (!ENGINE_VERBS.test(command)) refusal="The mint engine asked for a command it may not send. Nothing was sent.";
          // once the budget is spent no new transaction is even built (building and signing one spends key uses)
          else refusal=cmdverb.unclear(command) || (command.startsWith("txncreate ") && posts>=MAX_POSTS ? LIMIT : command.startsWith("txnpost ") && ++posts>MAX_POSTS ? LIMIT : "");
        } catch (e) { refusal=e.message; }
        if (refusal) { refuse(refusal); return; }
        const txn=/^txn\w+ id:(\S+)/.exec(command);
        if (txn && command.startsWith("txncreate ")) { openTxn=txn[1]; posted=false; }
        if (txn && command.startsWith("txnpost ")) posted=true;
        if (txn && command.startsWith("txndelete ") && txn[1]===openTxn) openTxn="";
        child.stdin.write(JSON.stringify(await engineCommand(command))+"\n");
      } catch(e) {abort(e);}
    });
  });
}
/** The web-validation document (§4.1.7, the phone's maybeCreateValidationDoc): once a collection that asked for it has
 *  its token id, the bytes of that id are uploaded as text/plain to its path on the default host, once. The upload is the
 *  hosting module's (setValidationUploader); until one is registered nothing is uploaded and the log says so. */
let validationUploader = null;
const validationInflight = new Set();
function setValidationUploader(fn) { validationUploader = typeof fn === "function" ? fn : null; }
function validationDocs(state,id) {
  for (const row of state.collections) {
    const key = id + ":" + row.id;
    if (Number(row.wvauto)!==1 || Number(row.wvdone)===1 || !HEX.test(row.tokenid || "") || typeof row.wvrel!=="string" || !row.wvrel || validationInflight.has(key)) continue;
    if (!validationUploader) { log(row.name + ": validation doc skipped — no hosting destination"); continue; }
    validationInflight.add(key);
    const tokenid=row.tokenid, rel=row.wvrel;
    Promise.resolve().then(()=>validationUploader(Buffer.from(tokenid,"utf8"),rel,"text/plain",{walletId:id,hostId:row.wvhost,expectedUrl:row.webvalidate}))
      .then(()=>withWallet(id,(s,persist)=>{
        const r=s.collections.find(x=>x.id===row.id && x.tokenid===tokenid);
        if (r) { r.wvdone=1; persist(); log(r.name + ": validation doc written with tokenid → " + rel); }
      }))
      .catch(e=>log(row.name + ": validation doc upload failed (will retry next block): " + e.message))
      .finally(()=>validationInflight.delete(key));
  }
}
async function tick() {
  if (ticking || !fs.existsSync(root())) return;
  ticking=true;
  try {
    await withWallet(null,async(state,persist,id)=>{
      await require("./nftcoins").reconcile(state,persist);
      await require("./nftcoins").advance(state,persist,id);
      await require("./atelier-airdrop").advance(state,persist,id);
      if (supersedeSpends(state)) persist();
      if (state.collections.some(row=>!row.stuck && !PARKED.includes(row.phase))) {
        const block=await checkedCommand("block"), stamp=id+":"+block.block;
        if (lastTick===stamp) return;
        if (Number.isSafeInteger(Number(block.block))) state.tip=Number(block.block);   // read by activeWork (a dead create) and recover (a stalled burial)
        if (await watchCreates(state)) persist();
        await tickJava(state,persist,id);   // every active row advances one step per tick (the engine's own loop)
        lastTick=stamp;
      }
      validationDocs(state,id);
    });
  } finally {ticking=false;}
}
/** An edition reserved on a coin that has been gone from the wallet RELEASE_AFTER blocks, never seen sealed. */
const releasable = (i, tip) => !!i && !!i.coinid && Number(i.sealed) !== 1 && Number(i.goneat) > 0 && Number(tip) - Number(i.goneat) >= RELEASE_AFTER;
/** What would stop if NFTwallet were frozen (main/freeze.js nftwalletBlockers), read from every wallet's job file on
 *  disk, so it is answered with the node stopped too: mints under way, transfers or burials of the last hour not yet
 *  confirmed, distributions under way. Throws when a file cannot be read: freezing is then refused. */
async function activeWork() {
  return serial(async () => {
    const out={mints:0,sends:0,distributions:0}, now=Date.now();
    let names=[]; try { names=fs.readdirSync(root()); } catch (e) { if (e.code!=="ENOENT") throw e; }
    for (const n of names.filter(n=>/^0x[0-9A-F]{64}\.json$/i.test(n))) {
      const s=parse(fs.readFileSync(path.join(root(),n),"utf8"));
      // a create posted ≥20 blocks ago, with nothing found and no choice to make, is dead: it waits for the user, not the engine
      const dead=(r)=>r.phase==="CREATE" && !r.tokenid && Number(r.postedat)>0 && r.error && !(r.creatematches||[]).length && Number(s.tip)-Number(r.postedat)>=DEAD_CREATE;
      out.mints+=s.collections.filter(r=>r.phase==="BURY" || (!r.stuck && !PARKED.includes(r.phase) && r.phase!=="NEEDIMAGES" && !dead(r))).length;
      out.sends+=s.payments.filter(p=>["transfer","burial","payment","cancel"].includes(p.kind) && ["building","submitting","unknown","submitted"].includes(p.status) && now-Number(p.time||0)<3600000).length;
      const airdrops=s.airdrops.filter(j=>!require("./atelier-airdrop").valid(j,s) || j.entries.some(e=>(["PENDING","POSTING","POSTED"].includes(e.status) || (e.status==="UNKNOWN" && e.checks<20)))).length;
      if (airdrops) out.airdrops=(out.airdrops || 0)+airdrops;
      out.distributions+=s.distributions.filter(j=>["ready","waiting"].includes(j.status)).length;
    }
    return out;
  });
}
module.exports={engineLog,survey,nextJobId,status,mint,tick,withWallet,identity,assertIdentity,recover,cleanBuilt,txnGone,activeWork,setValidationUploader,setFrozenCheck,assertNotFrozen,frozen:()=>frozen(),
  _txpowRefusal:txpowRefusal,_TXPOW_OVERHEAD:TXPOW_OVERHEAD,_androidJson:androidJson,_nodeLen:nodeLen,_collectionMeta:collectionMeta,_jointGate:jointGate,_checkTokencreate:checkTokencreate,
  _setWorkerTimeout:(ms)=>{ workerTimeout=ms; }};
// Only custom spends made by NFTwallet have a node transaction to delete. Legacy Token/NFT mint
// rows also have UUIDs, but tokencreate never made a custom transaction for them.
const SPEND_KINDS = new Set(["transfer", "burial", "payment", "cancel", "airdrop"]);
const UNFINISHED = new Set(["building", "submitting", "unknown", "lapsed"]);
const FINISHED = new Set(["submitted", "confirmed", "notsent", "superseded"]);
const TXN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORPHAN_SCAN = 200;
function needsTxnCleanup(r) {
  if (!r || !SPEND_KINDS.has(r.kind) || r.txnDeleted || typeof r.id !== "string") return false;
  if (UNFINISHED.has(r.status)) return true;
  // A crash after the final row was saved but before its finally block is recoverable too.
  // Old completed receipts with neither inputs nor a transaction hash aren't proof of a built txn.
  return FINISHED.has(r.status) && (HEX.test(r.transactionid || "") || (Array.isArray(r.inputs) && r.inputs.some(id => HEX.test(id))));
}
/** Both restart cleanup and releaseDead go through the same UUID and reply checks. Only a definite
 * deletion/not-found reply frees a building row. A non-UUID never named one of our custom txns. */
async function txnGone(r, saveCleanup) {
  if (!needsTxnCleanup(r)) return !!r?.txnDeleted;
  if (TXN_UUID.test(r.id)) {
    let reply;
    try { reply = await nodeReply("txndelete id:" + r.id); } catch { return false; }
    if (!reply || reply.pending) return false;
    const gone = reply.status === true && (reply.response === "Deleted" || reply.response === "Not found");
    const missing = reply.status === false && /^(?:transaction )?not found[.!]?$/i.test(String(reply.error || "").trim());
    if (!gone && !missing) return false;
  }
  if (r.status === "building") r.status = "notsent";
  r.txnDeleted = true;
  if (saveCleanup) {
    // The spend outcome was already journaled. A failed cleanup-only save must not turn a posted
    // payment into an apparent failure. The durable row will retry the deletion next time.
    try { saveCleanup(); } catch (e) { log("Could not save transaction cleanup for " + r.id + ": " + e.message); }
  }
  return true;
}
async function cleanBuilt(id) {
  return withWallet(id || null, async (state, persist) => {
    let n = 0;
    const rows = state.payments.filter(needsTxnCleanup);
    rows.sort((a,b) => Number(UNFINISHED.has(b.status)) - Number(UNFINISHED.has(a.status)));
    for (const row of rows.slice(0, ORPHAN_SCAN)) {
      if (await txnGone(row) && TXN_UUID.test(row.id)) n++;
    }
    persist(); return n;
  });
}

async function recover(id, jobId, action, opts = {}) {
  return withWallet(id, async (state,persist,wallet) => {
    if (action === "clearSingle" && typeof jobId === "string") {
      const mint = state.payments.find(r => r.id === jobId && pendingSingle(r));
      if (!mint) throw Error("This mint is no longer pending.");
      await checkPendingSingle(mint, persist, Number((await checkedCommand("block"))?.block), true, wallet);
      return;
    }
    if (typeof jobId==="string") {
      const distribution=state.distributions.find(j=>j.id===jobId);
      if (!distribution) throw Error("Unknown distribution");
      if (action==="stop" && ["ready","waiting"].includes(distribution.status)) {
        distribution.previous=distribution.status;distribution.status="paused";
      } else if (action==="resume" && distribution.status==="paused") {
        distribution.status=distribution.previous || "ready";delete distribution.previous;distribution.error="";   // used once: a stale "waiting" would loop a pause or skip a batch
      } else throw Error("Unavailable distribution action.");
      persist();return;
    }
    const row=state.collections.find(r => r.id === jobId);
    if (!row) throw Error("Unknown collection");
    if (action === "stop" && !PARKED.includes(row.phase)) {
      row.previousPhase=row.phase;
      row.phase="STOPPED";
    } else if (action === "resume" && row.phase==="STOPPED") {
      const twin=pendingCreate(row) && blockingTwin(state,row,false);
      if (twin) throw Error(TWIN(twin));
      row.phase=row.previousPhase;
    } else if (action === "resume" && row.phase==="BURY") {
      // A burial that did not finish: back to the mint phase it left, only after BURY_STALL blocks and with no burial
      // transfer of it still open (one that may still land keeps it in BURY)
      const tip=Number((await checkedCommand("block"))?.block), at=Number(row.buryat)||0;
      const open=state.payments.some(p=>p.kind==="burial" && ["submitting","unknown","submitted"].includes(p.status) && (p.inputs||[]).some(c=>(row.burialInputs||[]).includes(c)));
      if (open || !Number.isSafeInteger(tip) || tip-at<BURY_STALL) throw Error("This burial is still under way" + (open ? ": a burial transfer is not confirmed yet." : " (it can be stopped " + BURY_STALL + " blocks after it began).") + " Nothing was changed.");
      row.phase=row.previousPhase && !["BURY","BURIED"].includes(row.previousPhase) ? row.previousPhase : "DONE";
    } else if (action==="choose" && row.phase==="CREATE" && !row.tokenid && HEX.test(opts.tokenid || "") && Array.isArray(row.creatematches) && row.creatematches.includes(opts.tokenid)) {
      row.createchoice=opts.tokenid;   // the engine binds it on its next tick (LocalStore.chooseCreate); nothing is minted
    } else if (action==="remint" && row.phase==="CREATE" && !row.tokenid && Number(row.postedat)>0 && createInputs(row).length) {
      await remint(state,persist,row,wallet);
    } else if (action==="checkDone" && row.phase==="DONE") {
      // Gallery detail rechecks old false-DONE records. Only a wallet with the creation key, a
      // complete supply on chain and an actual blank can restart its own collection.
      if (row.created === 0 || !HEX.test(row.tokenid) || !HEX.test(row.creatorpk) ||
          !Number.isSafeInteger(row.size) || row.size < 1 || row.size > 20) return;
      if (!await require("./webwallet").nodeHasPubkey(row.creatorpk)) return;
      const holdings = await checkedCommand("coins relevant:true own:true checkmempool:true coinage:3 simplestate:false tokenid:" + row.tokenid);
      if (!Array.isArray(holdings) || !holdings.length || holdings.length > row.size) return;
      let units = 0, blank = false;
      const ids = new Set();
      for (const c of holdings) {
        if (!HEX.test(c?.coinid || "") || ids.has(c.coinid) || c.tokenid !== row.tokenid ||
            !/^[1-9][0-9]?(?:\.0+)?$/.test(String(c.tokenamount)) || !Array.isArray(c.state)) return;
        ids.add(c.coinid); units += Number(c.tokenamount);
        if (c.state.some(entry=>Number(entry.port)===0 && String(entry.data)==="0")) blank = true;
      }
      if (units !== row.size || !blank) return;
      await assertIdentity(wallet);
      await tickJava(state,persist,wallet,row.id);
      lastTick = ""; return;
    } else if (action==="recover" && row.phase==="DONE") {
      throw Error("This collection is finished: there is nothing to recover.");
    } else if (action==="release" && ["STAMP","NEEDIMAGES"].includes(row.phase)) {
      // "Release edition #k": the user's call, behind a warning (the renderer), for a reservation whose coin left the wallet
      // outside the engine (a Send of unstamped units). If that coin was in fact sealed with #k, minting #k again duplicates it.
      const item=row.items.find(i=>i.idx===opts.index), tip=Number((await checkedCommand("block"))?.block);
      if (!releasable(item, tip)) throw Error("Edition #" + opts.index + " cannot be released: its reserved coin has not been gone from this wallet for " + RELEASE_AFTER + " blocks, or its seal was seen on chain.");
      const here=await checkedCommand("coins relevant:true coinid:" + item.coinid);
      if (!Array.isArray(here)) throw Error("Could not verify the reserved coin. The edition is still reserved.");
      if (here.length) throw Error("Edition #" + opts.index + " cannot be released: its reserved coin is in this wallet again.");
      await assertIdentity(wallet);
      log(row.name + ": edition #" + item.idx + " released by the user (coin " + item.coinid + " gone since block " + item.goneat + ")");
      delete item.coinid; delete item.reservedat; delete item.goneat;
    } else if (action==="recover" && !["BURY","BURIED","STOPPED"].includes(row.phase)) {
      const twin=row.phase==="FAILED" && blockingTwin(state,row,false);   // Recover sends a FAILED job back to CREATE
      if (twin) throw Error(TWIN(twin));
      // MintEngine.recover: forget the local locks and counters, re-derive the phase from the coins on chain. Never posts.
      row.error=""; row.stuck=0; persist();
      await tickJava(state,persist,wallet,row.id);
      lastTick="";return;
    } else if (action==="image" && row.mode==="embed") {
      const item=row.items.find(i=>i.idx===opts.index && !i.coinid);
      const art=image(opts.image,TRANSFER_PAIR_BUDGET);
      if (!item || !art || art.includes(":")) throw Error("Invalid edition image.");
      const gate=plateGate(row, art.length);
      if (gate!=="sign") throw Error(gate);
      item.image=art;
    } else throw Error("This action is unavailable for this collection.");
    row.error=""; row.stuck=0; persist();lastTick="";
  }).finally(() => cleanBuilt(id).catch(() => {}));   // and any txn a stopped transfer left in the node (0.20.42)
}
