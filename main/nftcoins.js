"use strict";
const {randomUUID}=require("node:crypto");
const wallet=require("./webwallet"), jobs=require("./nftjobs");
const {toUnits,fromUnits}=require("./sendpin");
const command=wallet.checkedCommand;
const SIMPLE_TOKEN_SCRIPT="RETURN TRUE";
const HEX=/^0x[0-9a-f]{64}$/i, ZERO="0x00";
function amount(value,allowZero=false) {
  if (typeof value!=="string" || !/^\d{1,30}(?:\.\d{1,44})?$/.test(value) || (!allowZero && toUnits(value)===0n)) throw Error("Invalid amount");
  return toUnits(value);
}
function units(coin) {return amount(coin.tokenid===ZERO?coin.amount:coin.tokenamount);}
async function address(value) {
  if (!wallet._validators.looksLikeMinimaAddress(value)) throw Error("Invalid recipient address");
  const a=await command("checkaddress address:"+value);
  if (!HEX.test(a?.["0x"])) throw Error("Invalid recipient address");
  return a["0x"];
}
function plain(c) {
  return HEX.test(c.coinid) && (c.tokenid===ZERO || (HEX.test(c.tokenid) && c.token?.script?.trim().toUpperCase()===SIMPLE_TOKEN_SCRIPT))
    && Array.isArray(c.state) && c.state.length===0;
}
async function coins() {
  const rows=await command("coins relevant:true own:true simplestate:false");
  if(!Array.isArray(rows)) throw Error("Could not read the node wallet.");
  return rows.map(c=>({...c,eligible:plain(c) && Number(c.age)>=3}));
}
function splitUnits(total,n,decimals) {
  const scale=10n**BigInt(44-decimals);
  if(total%scale!==0n) throw Error("Amount exceeds the token precision.");
  const integer=total/scale, each=integer/BigInt(n), remainder=integer%BigInt(n);
  if(!each) throw Error("Amount is too small for this split.");
  return Array.from({length:n},(_,i)=>fromUnits((each+(BigInt(i)<remainder?1n:0n))*scale));
}
function compareDraft(tx,inputs,outputs,token) {
  if (!tx || tx.inputs?.length!==inputs.length || tx.outputs?.length!==outputs.length) throw Error("The transaction differs from the reviewed payment.");
  const ids=new Set(inputs.map(c=>c.coinid.toLowerCase()));
  for(const c of tx.inputs) if(c.tokenid!==token || !ids.delete(c.coinid.toLowerCase())) throw Error("Unexpected transaction input.");
  for(let i=0;i<outputs.length;i++){
    const expected=outputs[i],got=tx.outputs[i];
    if (got.tokenid!==token || got.address.toLowerCase()!==expected.address.toLowerCase() || units(got)!==amount(expected.amount) || !HEX.test(got.coinid))
      throw Error("Unexpected transaction output.");
  }
}
/** One journaled spend (every payment, distribution batch and the mint engine's invalidation spend, nftjobs.invalidateCreate).
 *  `tag` is the caller's record kind and job (never from the renderer): a payment by default. */
async function post(state,persist,opts,onIntent,tag={}) {
  jobs.assertNotFrozen();   // INFO-9: before its journal row
  const token=opts.tokenid;
  if(token!==ZERO && !HEX.test(token))throw Error("Invalid token id");
  const rows=await command("coins relevant:true own:true checkmempool:true coinage:3 simplestate:false tokenid:"+token);
  const reserved=new Set(state.payments.filter(r=>["building","submitting","unknown","submitted"].includes(r.status)).flatMap(r=>r.inputs || []));
  for (const job of state.distributions) {
    if (job.id===opts.distribution || job.status==="complete") continue;
    const payment=state.payments.find(p=>p.id===job.payment);
    if (payment && payment.change>=0) reserved.add(payment.outputs[payment.change].coinid);
  }
  const available=rows.filter(c=>plain(c) && !reserved.has(c.coinid) && !require("./reserve").sendHeld("wallet",c.coinid));
  const burn=amount(opts.burn || "0",true);
  const companionBurn = token!==ZERO ? burn : 0n;
  if (burn && opts.confirmedBurn!==fromUnits(burn)) throw Error("Confirm the exact Minima burn.");
  if (companionBurn) {
    const held=new Set(require("./reserve").list().map(r=>r.coinid));
    // A reservation can outlive the input it protected. Only coins the node could actually select for this burn matter.
    const funding=await command("coins relevant:true own:true tokenid:0x00 checkmempool:true");
    if (funding.some(c=>held.has(c.coinid))) throw Error("Minima coins are reserved by another operation. Wait before using a burn.");
  }
  if(!Array.isArray(opts.outputs)||!opts.outputs.length||opts.outputs.length>56)throw Error("Choose at least one output.");
  const outputs=[];
  for(const o of opts.outputs) outputs.push({address:await address(o.address),amount:fromUnits(amount(o.amount))});
  const needed=outputs.reduce((n,o)=>n+amount(o.amount),burn-companionBurn);
  const minimum=opts.remainingFunding || needed;
  const named=opts.inputs;
  let inputs=[],total=0n;
  if(named!==undefined) {
    if(!Array.isArray(named)||!named.length||named.length>256||new Set(named).size!==named.length)throw Error("Invalid coin selection.");
    inputs=named.map(id=>{const c=available.find(x=>x.coinid===id);if(!c)throw Error("A selected coin is unavailable.");return c;});
    total=inputs.reduce((n,c)=>n+units(c),0n);
  } else {
    available.sort((a,b)=> units(a)===units(b)?0:units(a)>units(b)?-1:1);
    for(const c of available) {inputs.push(c);total+=units(c);if(total>=minimum)break;}
  }
  if(total<minimum)throw Error("Insufficient spendable funds");
  let change=-1;
  if(total>needed) {
    const dest=opts.change || (await command("getaddress")).address;
    const normalized=await address(dest);
    if((await command("checkaddress address:"+normalized)).simple!==true)throw Error("Change must return to a node-owned address.");
    change=outputs.length;outputs.push({address:normalized,amount:fromUnits(total-needed)});
  }
  const id=randomUUID();
  // Journal first (0.20.42): "building" until the line before txnpost, as nftwallet.move.
  const record={id,kind:"payment",...tag,time:Date.now(),status:"building",burn:fromUnits(burn),token,inputs:inputs.map(c=>c.coinid),change};
  state.payments.push(record);persist();
  let posting=false;
  try {
    await command("txncreate id:"+id);
    for (const c of inputs) await command("txninput id:"+id+" coinid:"+c.coinid);
    for (const o of outputs) await command("txnoutput id:"+id+" address:"+o.address+" amount:"+o.amount+" tokenid:"+token+" storestate:false");
    const draft=(await command("txnlist id:"+id)).transaction;
    compareDraft(draft,inputs,outputs,token);
    await command("txnsign id:"+id+" publickey:auto");await command("txnbasics id:"+id);
    if((await command("txncheck id:"+id)).validtransaction!==true) throw Error("The node could not validate the payment.");
    await jobs.assertIdentity(opts.wallet);
    jobs.assertNotFrozen();   // the last moment before txnpost: still "building", so it ends notsent
    Object.assign(record,{transactionid:draft.transactionid,status:"submitting",postedAt:Date.now(),outputs:draft.outputs.map((c,i)=>({...outputs[i],coinid:c.coinid}))});
    if(onIntent)onIntent(record);persist();
    posting=true;   // only now can the payment have gone
    let reply;
    try { reply = await wallet.nodeReply("txnpost id:"+id+" mine:false"+(companionBurn?" burn:"+fromUnits(companionBurn):"")); }
    catch { /* A lost response may follow a successful post. */ }
    if (reply?.status !== true || reply.pending || !HEX.test(reply.response?.txpowid)) {
      record.status="unknown";persist();
      throw Error(tag.kind==="cancel" ? "The node did not answer: the spend of coin "+record.inputs[0]+" may have been sent. Mint again waits for it to confirm or lapse (30 minutes)."
        : "Check History and your balance before trying this payment again.");
    }
    record.txpowid=reply.response.txpowid;record.status="submitted";persist();return record;
  } catch(e){if(!posting){record.status="notsent";persist();}throw e;}   // a throw before txnpost (a "submitting" that could not be saved too): nothing went
  finally {await jobs.txnGone(record, persist);}
}
async function pay(id,opts,confirmBurn) {
  await jobs.assertIdentity(id);
  const burn=amount(opts.burn || "0",true);
  opts={...opts,confirmedBurn:null};
  if (burn) {
    const exact=fromUnits(burn);
    if (opts.consolidate || typeof confirmBurn!=="function" || !await confirmBurn(exact)) throw Error("Burn cancelled.");
    opts.confirmedBurn=exact;
  }
  return jobs.withWallet(id,async(state,persist)=>{
    if (opts.consolidate) {
      if (!Array.isArray(opts.inputs) || opts.inputs.length<2) throw Error("Select at least two coins to consolidate.");
      const selected=(await coins()).filter(c=>opts.inputs.includes(c.coinid));
      const dest=await address(opts.change || (await command("getaddress")).address);
      if ((await command("checkaddress address:"+dest)).simple!==true) throw Error("Consolidation must return to a node-owned address.");
      if (selected.length!==opts.inputs.length || selected.some(c=>!c.eligible || c.tokenid!==opts.tokenid)) throw Error("A selected coin is unavailable.");
      opts={tokenid:opts.tokenid,inputs:opts.inputs,outputs:[{address:dest,amount:fromUnits(selected.reduce((n,c)=>n+units(c),0n))}]};
    }
    if(opts.split!==undefined){
      const count=Number(opts.split);
      if(!Number.isInteger(count)||count<1||count>20)throw Error("Choose 1 to 20 splits.");
      if(!Array.isArray(opts.outputs)||opts.outputs.length!==1)throw Error("Split requires one recipient.");
      if(opts.tokenid!==ZERO&&!HEX.test(opts.tokenid))throw Error("Invalid token id");
      const decimals=opts.tokenid===ZERO?44:Number((await command("tokens tokenid:"+opts.tokenid)).decimals);
      if(!Number.isInteger(decimals)||decimals<0||decimals>44)throw Error("Invalid token precision.");
      const o=opts.outputs[0];opts={...opts,outputs:splitUnits(amount(o.amount),count,decimals).map(v=>({address:o.address,amount:v}))};
    }
    return post(state,persist,{...opts,wallet:id,distribution:undefined,remainingFunding:undefined});
  });
}
async function distribute(id,opts) {
  jobs.assertNotFrozen();
  await jobs.assertIdentity(id);
  return jobs.withWallet(id,async(state,persist)=>{
    if(!Array.isArray(opts.recipients)||!opts.recipients.length||opts.recipients.length>56) throw Error("Choose 1 to 56 recipients.");
    if(opts.tokenid!==ZERO&&!HEX.test(opts.tokenid))throw Error("Invalid token id");
    const recipients=[];for(const to of opts.recipients)recipients.push(await address(to));
    const per=fromUnits(amount(opts.per));
    const job={id:randomUUID(),tokenid:opts.tokenid,per,recipients,next:0,status:"ready"};
    if(opts.inputs?.length)job.inputs=opts.inputs;
    state.distributions.push(job);persist();return {job:job.id};
  });
}
async function advance(state,persist,id) {
  for (const j of state.distributions) {
    if(!["waiting","ready"].includes(j.status))continue;
    if(j.status==="waiting") {
      const r=state.payments.find(x=>x.id===j.payment);
      if(!r)throw Error("Distribution is missing its transaction record.");
      // Not sent (a throw before txnpost, or known dead): the batch is pinned to that row's own coins, so a resume spends exactly them. The
      // txpow of a known-dead row may still sit with a peer: a batch built from other coins could land beside it and pay twice. Spent, the
      // resume refuses ("A selected coin is unavailable.") and stays paused.
      if(r.status==="notsent"){j.inputs=r.inputs;j.status="paused";j.error="The last batch was not sent. Resume to send it again.";persist();continue;}
      const output=r.outputs[r.change<0?0:r.change];
      const observed=await recoveryRead("coins coinid:"+output.coinid+" coinage:3");
      const landed=r.status==="confirmed" && j.next+j.batch>=j.recipients.length;
      if(!landed && !observed.some(c=>c.coinid===output.coinid && c.address===output.address && c.tokenid===r.token && units(c)===amount(output.amount))) continue;
      r.status="confirmed";j.next+=j.batch;
      if(j.next>=j.recipients.length){j.status="complete";persist();continue;}
      if(r.change<0){j.status="paused";j.error="No confirmed change remains for the next batch.";persist();continue;}
      j.inputs=[output.coinid];j.status="ready";persist();
    }
    const next=j.recipients.slice(j.next,j.next+14);
    try {
      await post(state,persist,{distribution:j.id,wallet:id,remainingFunding:amount(j.per)*BigInt(j.recipients.length-j.next),tokenid:j.tokenid,inputs:j.inputs,outputs:next.map(to=>({address:to,amount:j.per})),
        change:(await command("newaddress")).address},r=>{j.payment=r.id;j.batch=next.length;j.status="waiting";});
    } catch(e){j.error=e.message;if(j.status==="ready")j.status="paused";persist();}
    return;
  }
}
module.exports={coins,pay,distribute,advance,splitUnits,compareDraft,post};
// A pending reply sometimes carries a response, even though the node has not completed the
// command. Monetary recovery needs a completed chain read before advancing or freeing coins.
async function recoveryRead(cmd) {
  const reply = await wallet.nodeReply(cmd);
  if (reply?.status !== true || reply.pending || reply.response == null) {
    throw Error(String(reply?.error || "Could not read the node reply"));
  }
  return reply.response;
}
async function confirmedReceipt(record, txpows) {
  if (!HEX.test(record.transactionid)) return false;
  const match=txpows.find(pow=>{
    const tx=pow?.body?.txn;
    if (!pow?.istransaction || tx?.transactionid!==record.transactionid) return false;
    if (record.kind!=="cancel") return true;
    try {
      compareDraft(tx,record.inputs.map(coinid=>({coinid})),record.outputs,record.token);
      return tx.outputs.every((o,i)=>o.coinid.toLowerCase()===record.outputs[i].coinid.toLowerCase());
    } catch { return false; }
  });
  if (!match || !HEX.test(match.txpowid))return false;
  const inclusion=await recoveryRead("txpow onchain:"+match.txpowid);
  if (!inclusion?.found || !HEX.test(inclusion.blockid) || /^0x0+$/i.test(inclusion.blockid)) return false;
  const height=Number(inclusion.block),tip=Number(inclusion.tip),depth=Number(inclusion.confirmations);
  if (!Number.isSafeInteger(height) || height<=0 || !Number.isSafeInteger(tip) || depth<3 || tip-height!==depth)return false;
  record.txpowid=match.txpowid;
  return true;
}
/** A transfer's own coins answer for it, with no history window (an "unknown" record otherwise held its coin forever once
 *  it fell out of the last 8 transactions): its txpow on chain with 3 confirmations, or its first output coin, 3 blocks old,
 *  at its address with its token and amount. */
async function confirmedByCoin(r) {
  if (r.kind!=="cancel" && HEX.test(r.txpowid) && await confirmedReceipt(r,[{istransaction:true,txpowid:r.txpowid,body:{txn:{transactionid:r.transactionid}}}])) return true;
  const o=Array.isArray(r.outputs) ? r.outputs[0] : null;
  if (!o || !HEX.test(o.coinid)) return false;
  const seen=await recoveryRead("coins coinid:"+o.coinid+" coinage:3");
  if (Array.isArray(seen) && seen.some(c=>c.coinid===o.coinid && String(c.address).toLowerCase()===String(o.address).toLowerCase() && c.tokenid===r.token && units(c)===amount(o.amount))) return true;
  // A spent cancellation output can still be proved by the actual signed transaction on chain.
  if (r.kind!=="cancel" || !HEX.test(r.txpowid)) return false;
  const reply=await wallet.nodeReply("txpow txpowid:"+r.txpowid);
  const pow=reply?.response?.txpow || reply?.response;
  if (reply?.status!==true || reply.pending || pow?.txpowid!==r.txpowid) return false;
  return confirmedReceipt(r,[pow]);
}
/** A one-coin transfer or burial that never went: half an hour on, its input is still in this wallet, unspent and not being
 *  spent. The hold on that coin is then let go (a new transfer spends the SAME coin, so both can never land). */
async function lapsed(r) {
  // An unanswered ordinary payment/transfer/burial follows releaseDead's block AND time
  // thresholds. A create-cancel pins its input by design and retains its 30-minute timeout.
  if (r.kind !== "cancel" && !(r.status === "submitted" && ["transfer","burial"].includes(r.kind))) return false;
  if (!Array.isArray(r.inputs) || r.inputs.length !== 1 || !HEX.test(r.inputs[0]) || !(r.time > 0) || Date.now() - r.time < 1800000) return false;
  const here=await recoveryRead("coins relevant:true checkmempool:true coinid:"+r.inputs[0]);
  return Array.isArray(here) && here.some(c=>c.coinid===r.inputs[0] && c.spent !== true);
}
async function reconcile(state,persist) {
  const pending=state.payments.filter(r=>r.kind!=="airdrop" && HEX.test(r.transactionid) && ["submitting","unknown","submitted"].includes(r.status));
  if (!pending.length)return;
  let history=null;
  for(const r of pending) {
    if(await confirmedByCoin(r) || await confirmedReceipt(r,(history ||= (await recoveryRead("history relevant:true max:8")).txpows || []))){r.status="confirmed";persist();continue;}
    if(await lapsed(r) && (r.txnDeleted || await jobs.txnGone(r))){r.status="lapsed";persist();}
  }
  await releaseDead(state,persist);
  for(const row of state.collections) {
    if(row.phase!=="BURY" || !row.burialInputs?.length)continue;
    if(row.burialInputs.every(id=>state.payments.some(p=>p.kind==="burial" && p.status==="confirmed" && p.inputs?.includes(id)))){
      const block = Number((await recoveryRead("block"))?.block);
      if (Number.isSafeInteger(block) && block > 0) {row.buriedat=block;row.phase="BURIED";persist();}
    }
  }
}
/** A transfer or payment that may have gone ("submitting" or "unknown") holds its coins until it is known dead, by main/reserve.js's rule
 *  (0.20.42): its txn deleted from the node (nftjobs.txnGone), DEAD_BLOCKS past the tip first seen after the post and DEAD_MS after the post,
 *  and every input still unspent with nothing in the mempool spending it. Then it is "notsent" and its coins are free; a new send spends
 *  them again, so at most one of the two can land. Rows with no inputs (mints) are not judged. */
async function releaseDead(state,persist) {
  const open=state.payments.filter(r=>["payment","transfer","burial"].includes(r.kind) && ["submitting","unknown"].includes(r.status) && HEX.test(r.transactionid) && Array.isArray(r.inputs) && r.inputs.length);
  if(!open.length)return;
  const tip=Number((await recoveryRead("block"))?.block);
  if(!Number.isSafeInteger(tip) || tip<=0)return;   // no tip: nothing is decided
  const {DEAD_BLOCKS,DEAD_MS}=require("./reserve");
  for(const r of open) {
    if(!r.txnDeleted){ if(await jobs.txnGone(r))persist(); else continue; }
    if(!r.postedBlock){r.postedBlock=tip;if(!(r.postedAt>0))r.postedAt=Date.now();persist();continue;}
    if(tip-r.postedBlock<DEAD_BLOCKS || Date.now()-r.postedAt<DEAD_MS)continue;
    let free=true;
    for(const id of r.inputs){
      const rows=await recoveryRead("coins relevant:true checkmempool:true coinid:"+id).catch(()=>null);
      if(!Array.isArray(rows) || !rows.some(c=>String(c.coinid).toLowerCase()===id.toLowerCase() && c.spent!==true)){free=false;break;}   // spent, being spent, or not read: still held
    }
    if(free){r.status="notsent";r.deadAt=tip;persist();}
  }
}
module.exports.reconcile=reconcile;
module.exports.confirmedByCoin=confirmedByCoin;
