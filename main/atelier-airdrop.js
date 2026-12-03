"use strict";
// Integrated Atelier schema 2: only a matching signed output proves delivery. A timeout or gone input never authorizes a repost.
const {createHash, randomUUID} = require("node:crypto");
const wallet = require("./webwallet");
const jobs = require("./nftjobs");
const HEX = /^0x[0-9a-f]{64}$/i, HASH = /^[0-9a-f]{64}$/, UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const active = new Set(["building","submitting","submitted","unknown"]);
const phases = new Set(["PENDING","POSTING","POSTED","UNKNOWN","DONE","FAIL"]);
const equal = (a,b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
function addressMatches(to,address) {
  return !to.startsWith("0x") || equal("0x"+to.slice(2).padStart(64,"0"),address);
}
function invalid() { return Error("The airdrop record could not be verified."); }
async function read(command) {
  const reply = await wallet.nodeReply(command);
  if (reply?.status !== true || reply.pending || reply.response == null) throw Error("Could not verify the node reply.");
  return reply.response;
}
function ports(state) {
  if (!Array.isArray(state) || !state.length || state.length > 256) throw invalid();
  const out = new Map();
  for (const field of state) {
    const port = field?.port, raw=field?.data;
    const value=typeof raw==="number" && Number.isSafeInteger(raw) ? String(raw) : raw;
    if (!/^(?:0|[1-9]\d{0,2})$/.test(String(port)) || Number(port) > 255 || out.has(Number(port)) ||
      typeof value !== "string" || value.length > 22000 || !/^(?:\d+|\[[a-zA-Z0-9+/=]*\])$/.test(value)) throw invalid();
    out.set(Number(port),value);
  }
  if (!out.has(0)) throw invalid();
  return [...out].sort((a,b)=>a[0]-b[0]);
}
function stateHash(state) {
  const digest = createHash("sha256");
  for (const [port, value] of ports(state)) digest.update(port + ":" + value + "\n");
  return digest.digest("hex");
}
function edition(coin) {
  const list = ports(coin.state), idx = Number(list[0][1]);
  if (list[0][0] !== 0 || !Number.isSafeInteger(idx) || idx <= 0 || String(idx) !== list[0][1]) throw invalid();
  return idx;
}
const oneToken = value => require("./nftwallet").wholeTokens(value) === "1";
function sameInput(coin, job, entry) {
  return coin && equal(coin.coinid,entry.coinid) && equal(coin.tokenid,job.tokenid) && oneToken(coin.tokenamount) &&
    coin.spent === false && require("./nftwallet").collectionScript(coin.token?.script) &&
    edition(coin) === entry.idx && stateHash(coin.state) === entry.statehash;
}
function verifyTransaction(tx, job, e) {
  const input = tx?.inputs?.[0], output = tx?.outputs?.[0];
  if (!HEX.test(tx?.transactionid) || tx.inputs?.length !== 1 || tx.outputs?.length !== 1 ||
    !equal(input?.coinid,e.coinid) || !equal(input?.tokenid,job.tokenid) || !oneToken(input?.tokenamount) ||
    !HEX.test(output?.coinid) || /^0x0+$/i.test(output.coinid) || equal(output.coinid,e.coinid) || !equal(output?.address,e.address) ||
    !equal(output?.tokenid,job.tokenid) || !oneToken(output?.tokenamount) || output.storestate !== true || stateHash(tx.state) !== e.statehash) throw invalid();
}
function valid(job, state) {
  if (!job || job.schema !== 2 || !UUID.test(job.id || "") || !HEX.test(job.tokenid || "") || !Array.isArray(job.entries) ||
    job.entries.length < 1 || job.entries.length > 20) return false;
  const inputs = new Set(), lots = new Set(), records = new Set();
  const validEntries = job.entries.every(e => {
    if (!e || !Number.isSafeInteger(e.idx) || e.idx < 1 || lots.has(e.idx) || !HEX.test(e.coinid || "") || inputs.has(e.coinid.toLowerCase()) ||
      !HEX.test(e.address || "") || !wallet._validators.looksLikeMinimaAddress(e.to) || !addressMatches(e.to,e.address) ||
      !HASH.test(e.statehash || "") || !phases.has(e.status) || !Number.isSafeInteger(e.checks) || e.checks < 0 || e.checks > 20 ||
      !Number.isSafeInteger(e.postedat) || e.postedat < 0 || (e.record && (!UUID.test(e.record) || records.has(e.record))) ||
      (["POSTING","POSTED","DONE"].includes(e.status) && !e.record) ||
      (e.status==="DONE" && (e.confirmed!==true || !Number.isSafeInteger(e.confirmedAt) || e.confirmedAt<1)) ||
      (e.confirmed===true && e.status!=="DONE")) return false;
    inputs.add(e.coinid.toLowerCase()); lots.add(e.idx); if (e.record) records.add(e.record); return true;
  });
  if (!validEntries || !state) return validEntries;
  try {
    for (const e of job.entries) if (e.record) {
      const r=attempt(state,job,e);
      if ((e.status==="DONE" && (r.status!=="confirmed" || !validOutput(r,e))) ||
          (e.status==="POSTED" && !validOutput(r,e))) return false;
    }
    return state.payments.every(r=>r.kind!=="airdrop" || r.job!==job.id || r.status==="superseded" || records.has(r.id));
  } catch {return false;}
}
function view(job,state) {
  if (!job) return null;
  if (!valid(job,state)) return {invalid:true};
  return {id:job.id,tokenid:job.tokenid,entries:job.entries.map(({idx,coinid,to,status,error})=>({idx,coinid,to,status,error:error||""}))};
}
function locked(state, coinid, exceptJob, token) {
  return (state.airdrops || []).some(j => {
    if (!valid(j,state)) return equal(j?.tokenid,token) || (Array.isArray(j?.entries) && j.entries.some(e=>equal(e?.coinid,coinid)));
    return j.id!==exceptJob && j.entries.some(e=>equal(e.coinid,coinid) && !["DONE","FAIL"].includes(e.status));
  });
}
function collection(state,token) {
  if (!HEX.test(token)) throw invalid();
  return state.airdrops.find(j=>equal(j?.tokenid,token));
}
async function status(walletId,token) {
  await jobs.assertIdentity(walletId);
  return jobs.withWallet(walletId,state=>view(collection(state,token),state));
}
async function start(walletId,token,mapping) {
  await jobs.assertIdentity(walletId);
  return jobs.withWallet(walletId,async(state,persist)=>{
    jobs.assertNotFrozen();
    if (collection(state,token)) throw Error("This collection already has an airdrop.");
    if (!Array.isArray(mapping) || !mapping.length || mapping.length > 20) throw Error("Review the editions and recipients again.");
    if (!require("./nftwallet").canDepart(state,token)) throw Error("The collection is still being minted.");
    const owned = await read("coins relevant:true own:true checkmempool:true coinage:3 simplestate:false tokenid:"+token);
    if (!Array.isArray(owned)) throw invalid();
    const job={schema:2,id:randomUUID(),tokenid:token,entries:[]};
    const recipients=new Map();
    for (const row of mapping) {
      if (!row || !HEX.test(row.coinid) || !Number.isSafeInteger(row.idx) || !wallet._validators.looksLikeMinimaAddress(row.to)) throw invalid();
      if (state.payments.some(p=>active.has(p.status) && p.inputs?.some(id=>equal(id,row.coinid))) || locked(state,row.coinid,undefined,token)) throw Error("An edition already has a pending transfer.");
      const matches=owned.filter(c=>equal(c?.coinid,row.coinid));
      if (matches.length !== 1) throw Error("The editions changed. Review the mapping again.");
      let address=recipients.get(row.to);
      if (!address) {
        address=(await read("checkaddress address:"+row.to))["0x"];
        if (!HEX.test(address) || !addressMatches(row.to,address)) throw invalid();
        recipients.set(row.to,address);
      }
      const coin=matches[0], e={idx:row.idx,coinid:coin.coinid,to:row.to,address,statehash:stateHash(coin.state),status:"PENDING",checks:0,postedat:0,record:"",error:""};
      if (!sameInput(coin,job,e)) throw invalid();
      job.entries.push(e);
    }
    if (!valid(job)) throw invalid();
    await jobs.assertIdentity(walletId); jobs.assertNotFrozen();
    state.airdrops.push(job); persist(); return view(job,state);
  });
}
function attempt(state,job,e) {
  const r=state.payments.find(p=>p.id===e.record);
  if (!r || r.kind!=="airdrop" || r.job!==job.id || !equal(r.token,job.tokenid) || r.inputs?.length!==1 || !equal(r.inputs[0],e.coinid) ||
      !equal(r.recipient,e.address) || r.statehash!==e.statehash || r.edition!==e.idx) throw invalid();
  return r;
}
function validOutput(record,e) {
  const o=record.outputs?.[0];
  return record.outputs?.length===1 && HEX.test(record.transactionid) && HEX.test(o?.coinid) && !/^0x0+$/i.test(o.coinid) && !equal(o.coinid,e.coinid) &&
    equal(o.address,e.address) && oneToken(o.amount);
}
async function checkReceipt(r,e) {
  if (!validOutput(r,e)) return false;
  const output=r.outputs[0], rows=await read("coins coinid:"+output.coinid+" coinage:3 simplestate:false");
  if (!Array.isArray(rows)) throw invalid();
  return rows.length===1 && (rows[0]?.age===undefined || (Number.isSafeInteger(Number(rows[0].age)) && Number(rows[0].age)>=3)) && equal(rows[0]?.coinid,output.coinid) && equal(rows[0]?.tokenid,r.token) && equal(rows[0]?.address,e.address) &&
    oneToken(rows[0]?.tokenamount) && rows[0].spent===false && rows[0].storestate===true && stateHash(rows[0].state)===e.statehash;
}
function matchesProof(record, tx, job, e) {
  try { verifyTransaction(tx,job,e); return equal(tx.transactionid,record.transactionid) && equal(tx.outputs[0].coinid,record.outputs[0].coinid); }
  catch { return false; }
}
async function chainReceipt(r,job,e) {
  if (!HEX.test(r.txpowid) || !validOutput(r,e)) return null;
  const chain=await read("txpow onchain:"+r.txpowid);
  if (chain?.found===false) return false;
  const height=Number(chain?.block), tip=Number(chain?.tip), depth=Number(chain?.confirmations);
  if (chain?.found!==true || !HEX.test(chain.blockid) || /^0x0+$/i.test(chain.blockid) || !Number.isSafeInteger(height) || height<1 ||
    !Number.isSafeInteger(tip) || !Number.isSafeInteger(depth) || tip-height!==depth) return null;
  if (depth<3) return false;
  const res=await read("txpow txpowid:"+r.txpowid), pow=res?.txpow || res;
  return equal(pow?.txpowid,r.txpowid) && matchesProof(r,pow?.body?.txn,job,e);
}
async function action(walletId,token,id,op) {
  await jobs.assertIdentity(walletId);
  return jobs.withWallet(walletId,async(state,persist)=>{
    const job=collection(state,token);
    if (!valid(job,state) || job.id!==id) throw invalid();
    if (op==="clear") {
      if (job.entries.some(e=>!["DONE","FAIL"].includes(e.status))) throw Error("Unsettled deliveries still have a receipt to check.");
      state.airdrops.splice(state.airdrops.indexOf(job),1);persist();return null;
    }
    if (op==="abandon") {
      for (const e of job.entries) if (e.status==="PENDING") {
        const prior=e.record ? attempt(state,job,e) : null;
        if (!prior || (prior.status==="notsent" && prior.txnDeleted && !prior.transactionid && !prior.postedAt)) {e.status="FAIL";e.error="abandoned";}
      }
    } else if (op==="check") {
      for (const e of job.entries) {
        if (e.status==="DONE") {delete e.stable;delete e.checkedTip;continue;}
        if (e.status!=="UNKNOWN" || !e.record || !validOutput(attempt(state,job,e),e)) continue;
        e.checks=0;e.status="POSTED";e.error="";
      }
    } else throw invalid();
    persist();return view(job,state);
  });
}

async function track(state,job,e,persist,tip) {
  const r=attempt(state,job,e);
  if (e.status==="DONE") {
    // A recipient may have spent the output. Its absence alone never undoes a receipt.
    if (e.stable || e.checkedTip===tip) return;
    if (await checkReceipt(r,e)) {
      e.checkedTip=tip;
      if (Number.isSafeInteger(e.confirmedAt) && tip-e.confirmedAt>=12) e.stable=true;
      persist();return;
    }
    if (e.chainProof ? await chainReceipt(r,job,e)===false : await inputReturned(job,e)) {
      e.status="UNKNOWN";e.error="reorg";e.checks=20;r.status="unknown";delete e.confirmed;
    } else {
      e.checkedTip=tip;
      if (Number.isSafeInteger(e.confirmedAt) && tip-e.confirmedAt>=12) e.stable=true;
    }
    persist();return;
  }
  if (r.status==="building" || r.status==="notsent") {
    // Only a draft without a submission marker can take the six-block pre-post retry path.
    if (!r.transactionid && !r.postedAt && await jobs.txnGone(r,persist)) {
      e.status="PENDING"; e.error="prepost"; persist();
    }
    return;
  }
  if (!validOutput(r,e)) { e.status="UNKNOWN";e.error="unknown";persist();return; }
  const output=await checkReceipt(r,e);
  const onChain=output ? null : await chainReceipt(r,job,e);
  if (output || onChain===true) {
    e.status="DONE";e.error="";e.confirmed=true;e.chainProof=onChain===true;e.confirmedAt=tip;e.checkedTip=tip;delete e.stable;r.status="confirmed";persist();return;
  }
  e.checks=Math.min(20,e.checks+1);
  e.status=r.status==="submitted" && e.checks<20 ? "POSTED" : "UNKNOWN";
  e.error=e.status==="UNKNOWN"?"unknown":"";persist();
}
async function inputReturned(job,e) {
  const rows=await read("coins relevant:true own:true checkmempool:true coinage:3 simplestate:false coinid:"+e.coinid);
  return Array.isArray(rows) && rows.length===1 && sameInput(rows[0],job,e);
}
async function advance(state,persist,walletId) {
  if (!state.airdrops?.length || jobs.frozen()) return;
  if (!state.airdrops.some(j=>valid(j,state) && j.entries.some(e=>e.status!=="FAIL" && !(e.status==="UNKNOWN" && e.checks>=20) && !(e.status==="DONE" && e.stable)))) return;
  const tip=Number((await read("block"))?.block);
  if (!Number.isSafeInteger(tip) || tip<=0) return;
  let posted=false;
  for (const job of state.airdrops) {
    if (!valid(job,state)) continue;
    let definition;
    for (const e of job.entries) {
      try {
        if (e.status==="FAIL") continue;
        if (e.status!=="PENDING") {
          // An uncertain outcome may be checked for confirmation but never posts again.
          if (e.record && (e.status!=="UNKNOWN" || e.checks<20)) await track(state,job,e,persist,tip);
          continue;
        }
        if (posted || !require("./nftwallet").canDepart(state,job.tokenid)) continue;
        const old=e.record ? attempt(state,job,e) : null;
        if (old) {
          if (old.status!=="notsent" || old.transactionid || old.postedAt || tip-e.postedat<6) continue;
          if (!old.txnDeleted && !await jobs.txnGone(old,persist)) continue;
        }
        if (state.payments.some(p=>p.id!==old?.id && active.has(p.status) && p.inputs?.some(id=>equal(id,e.coinid)))) {
          if (e.error!=="held") {e.error="held";persist();} continue;
        }
        const owned=await read("coins relevant:true own:true simplestate:false coinid:"+e.coinid);
        if (!Array.isArray(owned)) throw invalid();
        if (!owned.length) {e.status="FAIL";e.error="missing";persist();continue;}
        if (owned.length!==1 || !sameInput(owned[0],job,e)) throw invalid();
        if (!await inputReturned(job,e)) continue;  // mempool and coin-age checks
        if (!definition) definition=await read("tokens tokenid:"+job.tokenid);
        if (!equal(definition?.tokenid,job.tokenid) || definition.script !== owned[0].token.script || !require("./nftwallet").collectionScript(definition?.script)) throw invalid();
        const bytes=jobs._nodeLen(definition)+ports(owned[0].state).reduce((size,field)=>size+field[1].length,0);
        if (bytes>20500) {e.status="FAIL";e.error="large";persist();continue;}
        posted=true;
        const dispatch={job,e,tip,old};
        try {
          await require("./nftwallet").move(e.coinid,e.address,walletId,state,persist,false,dispatch);
          const r=attempt(state,job,e);
          e.status=r.status==="submitted"?"POSTED":"UNKNOWN";e.error=e.status==="UNKNOWN"?"unknown":"";
        } catch {
          if (e.status==="POSTING") {
            const r=attempt(state,job,e);
            e.status=r.status==="notsent"&&!r.transactionid&&!r.postedAt ? "PENDING":"UNKNOWN";
            e.error=e.status==="PENDING"?"prepost":"unknown";
          } else {e.error="read";}
        }
        persist();
      } catch {
        // Transient command errors and malformed replies cannot establish departure, failure, or permission to send.
        if (e.error!=="read" && e.status!=="DONE") {e.error="read";persist();}
      }
    }
  }
}
module.exports={start,status,action,advance,locked,sameInput,verifyTransaction,read,valid,stateHash};
