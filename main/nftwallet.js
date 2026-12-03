"use strict";
const { randomUUID } = require("node:crypto");
const node = require("./webwallet");
// StateNFT fingerprints and state-preserving transaction steps from mds/statenft-suite/minidapp.
function engineStateNftPk(script) {
  var m = ("" + script).match(/^IF SIGNEDBY\((0x[0-9A-Fa-f]+)\) THEN RETURN TRUE ENDIF RETURN VERIFYOUT\(@INPUT GETOUTADDR\(@INPUT\) @AMOUNT @TOKENID TRUE\)$/) ||
          ("" + script).match(/^LET s=PREVSTATE\(0\) IF s EQ 0 AND SIGNEDBY\((0x[0-9A-Fa-f]+)\) THEN RETURN TRUE ENDIF RETURN SAMESTATE\(0 [01]\) AND VERIFYOUT\(@INPUT GETOUTADDR\(@INPUT\) @AMOUNT @TOKENID TRUE\)$/);
  return m ? m[1] : null;
}

function engineStamped(coin) {
  var s0 = engineState(coin, 0);
  return (s0 !== null && s0 !== "0") ? s0 : null;
}

function engineState(coin, port) {
  var st = coin.state || [];
  for (var i = 0; i < st.length; i++) {
    if (st[i].port == port) { return "" + st[i].data; }
  }
  return null;
}

function sendValidAddress(a) {
  /* 0x / Mx, alphanumeric only — nothing hostile can reach SQL or a txn */
  return /^(0x|Mx)[0-9A-Za-z]{8,}$/.test("" + a);
}

function sendSafeStateValue(v) {
  v = "" + v;
  if (/^[0-9]+$/.test(v)) { return true; }
  if (/^\[[A-Za-z0-9+/=]*\]$/.test(v)) { return true; }
  return false;
}

function sendPlanSteps(coin, recipient, tokenid, txnid, preserve = true) {
  if (!sendValidAddress(recipient)) { return null; }
  var steps = [
    "txninput id:" + txnid + " coinid:" + coin.coinid,
    "txnoutput id:" + txnid + " amount:" + coin.tokenamount +
      " address:" + recipient + " tokenid:" + tokenid + " storestate:" + preserve
  ];
  var st = preserve ? coin.state || [] : [];
  for (var i = 0; i < st.length; i++) {
    if (!/^[0-9]+$/.test("" + st[i].port) || !sendSafeStateValue(st[i].data)) {
      return null;
    }
    steps.push("txnstate id:" + txnid + " port:" + st[i].port +
               " value:" + st[i].data);
  }
  steps.push("txnsign id:" + txnid + " publickey:auto");
  return steps;
}
const HEX = /^0x[0-9a-f]{64}$/i;
const jobs = require("./nftjobs");
const graveyard = "0xABA005476D2B3CD7F251B9783E64C124C9670BB358695F04D91B2057BB64CB49";
const held = new Set();
// A row in one of these holds its coins: "building" until nftjobs.cleanBuilt has deleted its txn (0.20.42), the rest until the receipt.
const HOLDS = ["building","submitting","unknown","submitted"];
// main.js: freeze.isFrozen("nftwallet"). A hard barrier inside move: a transfer that was asked for before a freeze (a miniMall
// delivery that reserved its line) can never post after the freeze went through.
const frozen = () => jobs.frozen();   // the one NFTwallet freeze check (nftjobs.setFrozenCheck)
const setFrozenCheck = (fn) => jobs.setFrozenCheck(fn);
const FROZEN = "NFTwallet is frozen: no NFT of a StateNFT collection leaves the wallet until it is unfrozen on the Apps tab. Nothing was sent.";
const MINTING = "This collection is still being minted: none of its editions can leave the wallet until the mint is done. Nothing was sent.";
/** The phone's LocalStore.canDepart: no coin of a collection whose mint is not DONE, BURIED or DAMAGED leaves the wallet (an
 *  edition sold mid-mint could be sealed again onto a blank: a permanent duplicate). Its own burial is the exception. */
function canDepart(state, tokenid, to) {
  return !state.collections.some(r => String(r.tokenid || "").toLowerCase() === String(tokenid).toLowerCase()
    && !["DONE", "BURIED", "DAMAGED"].includes(r.phase) && !(to === graveyard && r.phase === "BURY"));
}
function ownCoins(filter = "") {
  return node.checkedCommand("coins relevant:true own:true simplestate:false" + filter);
}
function nft(coin) {
  return HEX.test(coin.tokenid) && HEX.test(coin.coinid) && coin.token && String(coin.token.decimals) === "0";
}
async function list() {
  return jobs.withWallet(null, async (state, _persist, id) => {
  const pending = new Set(state.payments.filter(p => HOLDS.includes(p.status)).flatMap(p=>p.inputs || []));
  const coins = await ownCoins();
  if (!Array.isArray(coins)) throw new Error("Could not read the node wallet.");
  return coins.filter(nft).map(c => {
    const collection = !!engineStateNftPk(c.token.script);
    return { wallet:id, coinid:c.coinid, tokenid:c.tokenid, address:c.miniaddress, token:c.token,
      age:Number(c.age), amount:c.tokenamount, state:c.state, collection, edition:collection ? engineStamped(c) : null,
      pending:pending.has(c.coinid) || held.has(c.coinid) || require("./atelier-airdrop").locked(state,c.coinid,undefined,c.tokenid) };
  });
  });
}
// Re-read ownership, identity, amount and every state port from the current node immediately before the signature.
async function transfer(coinid, to, walletId) {
  await jobs.assertIdentity(walletId);
  return jobs.withWallet(walletId, (state,persist) => move(coinid,to,walletId,state,persist));
}
const wholeTokens = value => typeof value === "string" && /^[1-9][0-9]{0,39}(?:\.0{1,44})?$/.test(value) ? value.split(".")[0] : null;
async function move(coinid,to,walletId,state,persist,stripForBurial = false,dispatch) {
  const airdrop=require("./atelier-airdrop");
  const checked=dispatch ? airdrop.read : node.checkedCommand;
  if (!HEX.test(coinid) || !node._validators.looksLikeMinimaAddress(to)) throw new Error("Invalid coin or recipient address.");
  if (airdrop.locked(state,coinid,dispatch?.job.id)) throw Error("This edition is queued in an airdrop.");
  if (held.has(coinid) || state.payments.some(r=>HOLDS.includes(r.status) && r.inputs?.includes(coinid))) throw new Error("This coin already has a pending transfer.");
  if (frozen()) throw new Error(FROZEN);
  held.add(coinid);
  const id = randomUUID();
  try {
    const rows = await checked("coins relevant:true own:true simplestate:false checkmempool:true coinage:3 coinid:" + coinid);
    const c = rows?.[0];
    if (rows?.length !== 1 || c.coinid !== coinid || !nft(c) || !wholeTokens(c.tokenamount))
      throw new Error("This node no longer owns a confirmed, transferable NFT at that coin ID.");
    if (to !== graveyard && engineStateNftPk(c.token.script) && !/^[1-9]\d*$/.test(engineStamped(c) || "")) throw new Error("Unstamped collection items cannot be transferred.");
    if (!canDepart(state, c.tokenid, to)) throw new Error(MINTING);
    if (airdrop.locked(state,coinid,dispatch?.job.id,c.tokenid)) throw Error("This edition is queued in an airdrop.");
    if (dispatch && !airdrop.sameInput(c,dispatch.job,dispatch.e)) throw Error("The reviewed edition has changed.");
    const destination = await checked("checkaddress address:" + to);
    if (!HEX.test(destination?.["0x"]) || (dispatch && destination["0x"].toLowerCase()!==dispatch.e.address.toLowerCase())) throw new Error("Invalid recipient address");
    const creator = engineStateNftPk(c.token.script);
    if (stripForBurial && (to !== graveyard || destination["0x"].toLowerCase() !== graveyard.toLowerCase() ||
        !HEX.test(creator || "") || !await node.nodeHasPubkey(creator))) {
      throw Error("Only the creator can bury this edition without its state.");
    }
    const steps = sendPlanSteps(c, destination["0x"], c.tokenid, id, !stripForBurial);
    if (!steps) throw new Error("Could not safely preserve all NFT state.");
    // The journal names the txn before the node holds it (0.20.42): "building" until the line before txnpost, so a stop anywhere in
    // between leaves a row nftjobs.cleanBuilt can delete; a "building" row never reached txnpost, so cleanBuilt frees its coin.
    const record={id,kind:to===graveyard?"burial":"transfer",time:Date.now(),status:"building",inputs:[coinid],token:c.tokenid};
    if (to === graveyard) record.preserveState = !stripForBurial;
    if (dispatch) {
      const {job,e,old,tip}=dispatch;
      Object.assign(record,{kind:"airdrop",job:job.id,edition:e.idx,recipient:e.address,statehash:e.statehash});
      if (old) {old.status="superseded";old.supersededBy=id;}
      Object.assign(e,{record:id,status:"POSTING",postedat:tip,checks:0,error:""});
    }
    state.payments.push(record);persist();
    let posting=false;
    try {
      await checked("txncreate id:" + id);
      for (const step of steps) {
        if (dispatch && step.startsWith("txnsign ")) {await jobs.assertIdentity(walletId);jobs.assertNotFrozen();}
        await checked(step);
      }
      if (to===graveyard && creator && (stripForBurial || !engineStamped(c))) {
        await checked("txnsign id:"+id+" publickey:"+engineStateNftPk(c.token.script));
      }
      await checked("txnbasics id:" + id);
      if ((await checked("txncheck id:" + id))?.validtransaction !== true) throw new Error("The node could not validate the NFT transfer.");
      const tx = (await checked("txnlist id:"+id)).transaction;
      const output = tx?.outputs?.[0];
      if (tx.inputs.length!==1 || tx.inputs[0].coinid!==coinid || tx.outputs.length!==1 || !HEX.test(output?.coinid) || output.address!==destination["0x"] || output.tokenid!==c.tokenid || wholeTokens(output.tokenamount)!==wholeTokens(c.tokenamount))
        throw Error("The NFT transfer differs from the reviewed payment.");
      if (dispatch) airdrop.verifyTransaction(tx,dispatch.job,dispatch.e);
      await jobs.assertIdentity(walletId);
      if (frozen()) throw new Error(FROZEN);   // the last moment before anything reaches the chain: still "building", so it ends notsent
      Object.assign(record,{transactionid:tx.transactionid,status:"submitting",postedAt:Date.now(),outputs:[{coinid:output.coinid,address:output.address,amount:output.tokenamount}],change:-1});
      persist();
      posting=true;   // only now can the transfer have gone
      let reply;
      try {
        reply = await node.nodeReply("txnpost id:" + id + " mine:false");
        if (reply?.status === true && !reply.pending && HEX.test(reply.response?.txpowid)) {
          record.txpowid=reply.response.txpowid;record.status="submitted";persist();return {txpowid:record.txpowid};
        }
      } catch { /* The relay may already have received the signed transfer. */ }
      if (to === graveyard && !stripForBurial && reply?.status === false && !reply.pending && !/"txpowid"\s*:\s*"0x/i.test(JSON.stringify(reply)) && /size too large/i.test(reply.error || "")) {
        posting = false;
        throw Object.assign(Error(reply.error), {answered:true});
      }
      record.status="unknown";persist();return {unknown:true};
    } catch (e) { if (!posting) {record.status="notsent";persist();} throw e; }   // a throw before txnpost (a "submitting" that could not be saved too): nothing went
    finally { await jobs.txnGone(record, persist); }
  } finally { held.delete(coinid); }
}
async function buryCollection(walletId,token,reviewed) {
  await jobs.assertIdentity(walletId);
  if (!HEX.test(token) || !Array.isArray(reviewed) || !reviewed.length || reviewed.some(c=>!HEX.test(c)) || new Set(reviewed).size!==reviewed.length) throw Error("Invalid collection selection.");
  return jobs.withWallet(walletId,async(state,persist)=>{
    if (reviewed.some(coinid=>require("./atelier-airdrop").locked(state,coinid,undefined,token))) throw Error("A collection with an unsettled airdrop cannot be buried.");
    const owned=await ownCoins(" tokenid:"+token);
    if (owned.length!==reviewed.length || owned.some(c=>!reviewed.includes(c.coinid) || !engineStateNftPk(c.token.script)))
      throw Error("The collection changed. Review the current editions again.");
    const spendable=await ownCoins(" checkmempool:true coinage:3 tokenid:"+token);
    if (reviewed.some(id=>!spendable.some(c=>c.coinid===id))) throw Error("Wait for all editions to have three confirmations and no pending spend.");
    const mint=state.collections.find(r=>r.tokenid===token);
    const tip=Number((await node.checkedCommand("block"))?.block);
    if (mint) {if (Number.isSafeInteger(tip)) mint.buryat=tip; mint.previousPhase=mint.phase;mint.burialInputs=[...new Set([...(mint.burialInputs||[]),...reviewed])];mint.phase="BURY";persist();}
    const submitted=[];
    for (const coinid of reviewed) {
      let result;
      try { result = await move(coinid,graveyard,walletId,state,persist); }
      catch (e) {
        const previous = state.payments.at(-1);
        if (!e.answered || !/size too large/i.test(e.message) || previous?.kind !== "burial" ||
            previous.status !== "notsent" || !previous.txnDeleted || previous.inputs[0] !== coinid) throw e;
        result = await move(coinid,graveyard,walletId,state,persist,true);
      }
      if (!result.txpowid) break;
      submitted.push(coinid);
    }
    return {submitted:submitted.length,total:reviewed.length};
  });
}
module.exports = { engineStamped, engineStateNftPk, list, transfer, buryCollection, setFrozenCheck, move, wholeTokens, canDepart, collectionScript:engineStateNftPk };
