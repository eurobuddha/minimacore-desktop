package com.eurobuddha.nftwallet;

/*
 * Vendored from Pandamonium Android's integrated Atelier engine (apks/base @ 1c60c2593325f70cba5089e2ba430925d6ccca3c,
 * integrated/atelier/src/main/java/com/eurobuddha/statenft/MintEngine.java, sha256
 * d6cd58fb0d79761d5b964469ed9479328c26685b0eade2a85b6828c16b0e8d67). NFTwallet and Atelier share this one engine on the
 * desktop (docs/ATELIER-SALON-PORT.md §4.1). The desktop changes, and only these:
 *  - package, and no android import: Context and NodeApi are the desktop shims in DesktopMint.java (stdio to main/nftjobs.js);
 *  - pauseForBurial removed (Android's burial screen only; the desktop buries in main/nftwallet.js);
 *  - maybeCreateValidationDoc removed: the web-validation upload is a main-process hook (main/nftjobs.js validationDocs);
 *  - recover(): English text instead of the phone's Language.text resources;
 *  - tickRow also skips the desktop's own parks: STOPPED (Pause), FAILED and stuck (below);
 *  - a tokencreate the node definitely refused (a real status:false reply with no txpowid, or never sent) releases its
 *    create journal, resets posted and parks the job FAILED with the node's error (refuseCreate), instead of holding it
 *    forever behind "already recorded"; only the user starts it again. An unknown outcome stays journaled, never re-posted;
 *  - setError parks a row whose transaction the node refuses as "size too large" (stuck=1, as the desktop engine before
 *    it): retrying it every block would only spend signatures (one-time key uses) on a transaction that cannot fit;
 *  - the engine itself records `minted` (chain-confirmed distinct seals) for the stall watchdog; on the phone the
 *    gallery screens refresh it, the desktop has no such screen running beside the engine;
 *  - an item whose seal the chain showed is marked sealed:1 (updateCoinIds) and replanDeadReservations never plans or
 *    releases it; a reservation whose coin vanished is never released at all (the phone frees it after 60 blocks): an
 *    edition sold mid-mint, or hidden by a reorg, can never be sealed a second time onto a blank. phaseStamp never plans a
 *    blank that any unsealed reservation holds for another index (an item with a coinid and no reservedat is a seal, the
 *    0.20.42 engine's included, and is marked sealed), so a reserved coin is consumed only by its own index;
 *    a reservation whose coin has gone records goneat, and only the user's "Release edition #k" (main/nftjobs.js, after 60
 *    blocks, behind a warning) frees it;
 *  - before anything is journaled, postTokenCreate refuses a { } [ ] in any metadata value (the phones' Args.isSafeMeta)
 *    and asks the host to read the command as the node will (main/cmdverb.js: exactly the expected parameters) and to
 *    measure the whole TxPoW against the network's cap; either refusal parks the job FAILED (a cap the host could not
 *    read is an error tried again next tick, `retry`);
 *  - a posted create records the coins it spent (createinputs), so the host can tell a create the network never took;
 *  - the signed-record budget (jointGate, defActualLen) measures the record as the node stores it, in UTF-8 bytes
 *    (nodeLen), not in UTF-16 characters.
 */

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;

public final class MintEngine {
    public interface Done {
        void done(String message);
    }


    private MintEngine() {}

    private static NodeApi mintNode;
    private static long mintGeneration;
    private static final java.util.Map<NodeApi, Integer> posting = new java.util.IdentityHashMap<>();

    private static synchronized boolean mintInFlight() {
        if (mintNode != null && mintNode.isClosed()) { mintNode = null; mintGeneration++; }
        return mintNode != null;
    }
    private static synchronized void beginPost(NodeApi node) { posting.put(node, posting.getOrDefault(node, 0) + 1); }
    private static synchronized void endPost(NodeApi node) {
        int count = posting.getOrDefault(node, 0);
        if (count <= 1) posting.remove(node); else posting.put(node, count - 1);
    }


    public static synchronized void tick(Context ctx, NodeApi node, Done done) {
        if (node == null || node.isClosed() || mintInFlight()) return;
        mintNode = node;
        final long generation = ++mintGeneration;
        final Runnable finished = () -> {
            synchronized (MintEngine.class) {
                if (generation == mintGeneration) mintNode = null;
            }
        };
        cmd(node, "block", new Cb() {
            @Override public void ok(JSONObject block) {
                int tip = block.optJSONObject("response") == null ? 0 : block.optJSONObject("response").optInt("block", 0);
                LocalStore.prunePending(ctx, tip);
                JSONArray rows = LocalStore.load(ctx);
                tickRow(ctx, node, rows, 0, tip, false, done, finished);
            }
            @Override public void fail(String e) { finished.run(); done.done("Mint tick failed: " + e); }
        });
    }

    // Every active row advances one step per tick; an errored or waiting row
    // must never starve the ones after it (matches engine.js engineTick).
    private static void tickRow(Context ctx, NodeApi node, JSONArray rows, int i, int tip, boolean acted, Done done, Runnable finished) {
        if (i >= rows.length()) {
            finished.run();
            if (!acted) done.done("Mint engine idle");
            return;
        }
        JSONObject row = rows.optJSONObject(i);
        String phase = row == null ? "DONE" : row.optString("phase", "DONE");
        if (row == null || "DONE".equals(phase) || "DAMAGED".equals(phase)
                || "BURIED".equals(phase) || "BURY".equals(phase)
                || "STOPPED".equals(phase) || "FAILED".equals(phase) || row.optInt("stuck", 0) == 1) {
            tickRow(ctx, node, rows, i + 1, tip, acted, done, finished);
            return;
        }
        final String rowName = row.optString("name", "?");
        Done next = msg -> {
            String line = rowName + " · " + phase + ": " + msg;
            LocalStore.logEvent(ctx, line);
            done.done(line);
            tickRow(ctx, node, rows, i + 1, tip, true, done, finished);
        };
        if (watchStall(ctx, node, row, tip, next)) return;
        if ("CREATE".equals(phase)) phaseCreate(ctx, node, row, tip, next);
        else if ("MOVE".equals(phase)) phaseMove(ctx, node, row, tip, next);
        else if ("SPLIT".equals(phase)) phaseSplit(ctx, node, row, tip, next);
        else if ("STAMP".equals(phase)) phaseStamp(ctx, node, row, tip, next);
        else if ("NEEDIMAGES".equals(phase)) phaseNeedImages(ctx, node, row, next);
        else tickRow(ctx, node, rows, i + 1, tip, acted, done, finished);
    }

    public static void resumeNow(Context ctx, NodeApi node, Done done) {
        tick(ctx, node, done);
    }

    static JSONObject createIdentity(JSONObject row) {
        JSONObject meta=StateNft.tokenMetadata(metaFromRow(row));
        JSONObject traits=row.optJSONObject("itemtraits");
        if(traits!=null && traits.length()>0) put(meta,"traits",traits);
        put(meta,"webvalidate",row.optString("webvalidate"));
        put(meta,"creatorpk",row.optString("creatorpk"));
        return meta;
    }
    static boolean sameCreateJson(Object a,Object b) {
        if(a instanceof JSONObject && b instanceof JSONObject) {
            JSONObject x=(JSONObject)a,y=(JSONObject)b;
            if(x.length()!=y.length()) return false;
            java.util.Iterator<String> keys=x.keys();
            while(keys.hasNext()) { String k=keys.next(); if(!y.has(k)||!sameCreateJson(x.opt(k),y.opt(k))) return false; }
            return true;
        }
        if(a instanceof JSONArray && b instanceof JSONArray) {
            JSONArray x=(JSONArray)a,y=(JSONArray)b;
            if(x.length()!=y.length()) return false;
            for(int i=0;i<x.length();i++) if(!sameCreateJson(x.opt(i),y.opt(i))) return false;
            return true;
        }
        return java.util.Objects.equals(a,b);
    }
    private static boolean createMetadataMatches(JSONObject row, JSONObject token) {
        JSONObject nested=Util.asObject(token.opt("name"));
        JSONObject actual=nested==null?token:nested, expected=createIdentity(row);
        java.util.Iterator<String> keys=expected.keys();
        while(keys.hasNext()) {
            String k=keys.next(); if("creatorpk".equals(k)) continue;
            Object a=actual.opt(k); if(a==null && "webvalidate".equals(k)) a=token.opt(k);
            if(a==null && "".equals(expected.opt(k))) a="";
            if(!sameCreateJson(expected.opt(k),a)) return false;
        }
        return true;
    }
    private static void phaseCreate(Context ctx, NodeApi node, JSONObject row, int tip, Done done) {
        cmd(node, "balance", new Cb() {
            @Override public void ok(JSONObject res) {
                try {
                    JSONArray bal=res.optJSONArray("response");
                    if(bal==null) throw new IllegalArgumentException();
                    HashSet<String> bound=new HashSet<>();
                    JSONArray all=LocalStore.createRows(ctx);
                    for(int i=0;i<all.length();i++) {
                        JSONObject r=all.getJSONObject(i); String tid=r.optString("tokenid");
                        if(!tid.isEmpty() && (r.optInt("created",1)!=0 || !"DONE".equals(r.optString("phase")))) bound.add(tid.toLowerCase(java.util.Locale.ROOT));
                    }
                    List<String> candidates=new ArrayList<>();
                    HashSet<String> seen=new HashSet<>();
                    for(int i=0;i<bal.length();i++) {
                        JSONObject b=bal.getJSONObject(i); String tid=b.optString("tokenid");
                        if(!Util.isValidHexId(tid) || !seen.add(tid.toLowerCase(java.util.Locale.ROOT))) throw new IllegalArgumentException();
                        if(Util.MINIMA_TOKENID.equals(tid)) continue;
                        Object raw=b.opt("token"); JSONObject t=Util.tokenObject(raw);
                        if(t==null) {
                            if(!(raw instanceof String) || ((String)raw).trim().startsWith("{")) throw new IllegalArgumentException();
                            continue;
                        }
                        if(createMetadataMatches(row,t) && !bound.contains(tid.toLowerCase(java.util.Locale.ROOT))) candidates.add(tid);
                    }
                    findMatchingToken(ctx,node,row,candidates,0,new ArrayList<>(),tip,done);
                } catch(Exception invalid) { setError(ctx,row,"Could not verify wallet metadata. No new collection was submitted.",done); }
            }
            @Override public void fail(String e) { setError(ctx,row,e,done); }
        });
    }
    private static void findMatchingToken(Context ctx, NodeApi node, JSONObject row, List<String> cands,
                                          int i, List<String> matches, int tip, Done done) {
        if(i>=cands.size()) {
            String choice=row.optString("createchoice");
            if(matches.size()>1 || !choice.isEmpty()) {
                put(row,"creatematches",new JSONArray(matches));
                if(choice.isEmpty() || !matches.contains(choice)) {
                    setError(ctx,row,matches.size()+" matching collections found. Choose the token to finish below; no new collection will be created.",done); return;
                }
            }
            String selected=choice.isEmpty() && matches.size()==1?matches.get(0):choice;
            if(!selected.isEmpty()) {
                if(LocalStore.bindCreate(ctx,row,selected)) done.done("Existing collection found — continuing its mint");
                else done.done("Collection changed while checking. Refresh and try again.");
                return;
            }
            postTokenCreate(ctx,node,row,tip,done); return;
        }
        String tid=cands.get(i);
        cmd(node,"tokens tokenid:"+tid,new Cb() {
            @Override public void ok(JSONObject res) {
                JSONObject t=res.optJSONObject("response");
                if(t==null || !t.has("script")) { setError(ctx,row,"Could not verify the existing token contract. No new collection was submitted.",done); return; }
                if(StateNft.script(row.optString("creatorpk"),row.optString("mode")).equals(t.optString("script"))) matches.add(tid);
                findMatchingToken(ctx,node,row,cands,i+1,matches,tip,done);
            }
            @Override public void fail(String e) { setError(ctx,row,"Could not check an existing token: "+e,done); }
        });
    }

    private static void postTokenCreate(Context ctx, NodeApi node, JSONObject row, int tip, Done done) {
        if (LocalStore.createAttempted(ctx,row)) {
            setError(ctx,row,"A collection submission is already recorded. Checking for its confirmation; recovery will not mint another copy.",done);
            return;
        }
        StateNft.Meta m = metaFromRow(row);
        JSONObject tokenMeta = StateNft.tokenMetadata(m);
        JSONObject itemTraits = row.optJSONObject("itemtraits");
        if (itemTraits != null && itemTraits.length() > 0) put(tokenMeta, "traits", itemTraits);
        // Desktop: a { } [ in any metadata value would let the node read the text as further tokencreate parameters (the
        // phones' Args.isSafeMeta refuses them). Refused, never escaped, and before anything is journaled.
        String unsafe = bracketField(createIdentity(row));
        if (unsafe != null) { parkCreate(ctx, row, "The collection's " + unsafe + " holds { } [ or ], which the node would read as part of the command. Nothing was submitted; mint it again without them.", done); return; }
        int maxImg = maxImageLen(row);
        String gate = jointGate(nodeLen(tokenMeta.toString()), maxImg);
        if (!"sign".equals(gate)) {
            setError(ctx, row, gate, done);
            return;
        }
        String cmd = "tokencreate name:" + tokenMeta
                + " amount:" + row.optInt("size")
                + " decimals:0"
                + " script:\"" + StateNft.script(row.optString("creatorpk"), row.optString("mode")) + "\""
                + " state:{\"0\":\"0\"}";
        // ALWAYS signed — the gate above guarantees the signed record fits
        cmd += " signtoken:" + row.optString("creatorpk");
        if (!row.optString("webvalidate").isEmpty()) cmd += " webvalidate:" + row.optString("webvalidate");
        // Desktop: the host reads the command as the node will (main/cmdverb.js) and refuses any parameter beyond the expected ones
        JSONObject checked = DesktopMint.call("check", cmd);
        if (!checked.optBoolean("status", false)) {
            // the host could not read the network's size cap: nothing was journaled or sent, tried again next tick
            if (checked.optBoolean("retry", false)) { setError(ctx, row, checked.optString("error", "The command could not be checked. Nothing was submitted."), done); return; }
            parkCreate(ctx, row, checked.optString("error", "The command could not be checked. Nothing was submitted."), done); return;
        }
        if (!LocalStore.reserveCreate(ctx,row,tip)) {
            done.done("Submission could not be safely recorded, or is already pending. No new collection was submitted."); return;
        }
        put(row,"posted",1); put(row,"postedat",tip);
        node.cmd(cmd, new NodeApi.Cb() {
            @Override public void onResult(JSONObject res) {
                if (res.optBoolean("status", false)) {
                    put(row, "posted", 1);
                    put(row, "postedat", tip);
                    put(row, "error", "");
                    put(row, "createinputs", createInputs(res.optJSONObject("response")));
                    LocalStore.upsert(ctx, row);
                    done.done("Tokencreate posted");
                } else if (res.optBoolean("refused", false)) {
                    refuseCreate(ctx, row, res.optString("error", "tokencreate refused"), done);
                } else setError(ctx, row, res.optString("error", res.optString("response", "tokencreate failed")), done);
            }
            @Override public void onError(String e) { setError(ctx, row, e, done); }
        });
    }

    /** Desktop: the coins the create spent (its txn and burn txn inputs), read by the host to tell a create the network never
     *  took (every one still unspent and in no pending transaction, DEAD_CREATE blocks on) from one still on its way. Empty
     *  when the answer carried no body (a create counted as posted with no answer). */
    static JSONArray createInputs(JSONObject response) {
        JSONArray out = new JSONArray();
        JSONObject body = response == null ? null : response.optJSONObject("body");
        for (String part : new String[] {"txn", "burntxn"}) {
            JSONObject txn = body == null ? null : body.optJSONObject(part);
            JSONArray inputs = txn == null ? null : txn.optJSONArray("inputs");
            for (int k = 0; inputs != null && k < inputs.length(); k++) {
                JSONObject c = inputs.optJSONObject(k);
                if (c != null && Util.isValidHexId(c.optString("coinid"))) out.put(c.optString("coinid"));
            }
        }
        return out;
    }

    /** Desktop: the node definitely refused the tokencreate (the host says so only for a real status:false reply with no
     *  txpowid, or a command that never reached the node), so nothing was created: the create journal is released, posted
     *  is reset, and the job is parked FAILED with the node's own words. Nothing posts it again by itself; the user's
     *  Recover (or a new mint) starts it again, and the CREATE phase still adopts an exactly matching token first. */
    private static void refuseCreate(Context ctx, JSONObject row, String error, Done done) {
        LocalStore.logEvent(ctx, "REFUSED [" + row.optString("name") + " · CREATE]: " + error);
        LocalStore.releaseCreate(ctx, row);
        put(row, "posted", 0);
        put(row, "postedat", 0);
        parkCreate(ctx, row, error, done);
    }

    /** Desktop: a create that cannot be submitted is parked FAILED with the reason; nothing was journaled or posted. */
    private static void parkCreate(Context ctx, JSONObject row, String error, Done done) {
        put(row, "phase", "FAILED");
        put(row, "error", error);
        LocalStore.upsert(ctx, row);
        done.done(error);
    }

    /** The first metadata field (by name) whose value holds { } [ or ], or null. Arrays and objects are walked: their
     *  structure is JSON, only the strings inside them are values. */
    static String bracketField(JSONObject meta) {
        java.util.Iterator<String> keys = meta.keys();
        while (keys.hasNext()) {
            String k = keys.next();
            if (k.matches(".*[\\[\\]{}].*") || bracketValue(meta.opt(k))) return k;
        }
        return null;
    }
    private static boolean bracketValue(Object v) {
        if (v instanceof String) return ((String) v).matches("(?s).*[\\[\\]{}].*");
        if (v instanceof JSONObject) return bracketField((JSONObject) v) != null;
        if (v instanceof JSONArray) {
            JSONArray a = (JSONArray) v;
            for (int i = 0; i < a.length(); i++) if (bracketValue(a.opt(i))) return true;
        }
        return false;
    }

    /** Desktop: the record's length as the NODE stores it (its JSON writer, org.minima.utils.json, escapes U+007F–U+009F and
     *  U+2000–U+20FF as a six-character u-escape and "/" as "\/"; this text, from Android's org.json, already has "/" escaped), in UTF-8 bytes.
     *  The budget is about the bytes of the transaction, never UTF-16 characters. */
    static int nodeLen(String json) {
        int n = 0;
        for (int i = 0; i < json.length(); i++) {
            char c = json.charAt(i);
            if ((c >= 0x7F && c <= 0x9F) || (c >= 0x2000 && c <= 0x20FF)) n += 6;
            else if (c < 0x80) n += 1;
            else if (c < 0x800) n += 2;
            else if (Character.isHighSurrogate(c) && i + 1 < json.length() && Character.isLowSurrogate(json.charAt(i + 1))) { n += 4; i++; }
            else n += 3;
        }
        return n;
    }

    private static void phaseMove(Context ctx, NodeApi node, JSONObject row, int tip, Done done) {
        tokenCoins(node, row.optString("tokenid"), mine -> {
            if (mine.length() == 0) { done.done("Waiting for mint coin"); return; }
            List<JSONObject> strays = new ArrayList<>();
            for (int i = 0; i < mine.length(); i++) {
                JSONObject c = mine.optJSONObject(i);
                if (c != null && !row.optString("creatoraddr").equals(c.optString("address"))
                        && LocalStore.pendingOk(ctx, c.optString("coinid"), tip)) {
                    strays.add(c);
                }
            }
            boolean anyStray = false;
            for (int i = 0; i < mine.length(); i++) {
                JSONObject c = mine.optJSONObject(i);
                if (c != null && !row.optString("creatoraddr").equals(c.optString("address"))) anyStray = true;
            }
            if (!anyStray) { setPhase(ctx, row, "SPLIT", done); return; }
            if (strays.isEmpty()) { done.done("Move confirming…"); return; }
            moveNext(ctx, node, row, tip, strays, 0, done);
        }, e -> setError(ctx, row, e, done));
    }

    private static void moveNext(Context ctx, NodeApi node, JSONObject row, int tip,
                                 List<JSONObject> strays, int i, Done done) {
        if (i >= strays.size()) { done.done("Posted " + strays.size() + " move(s)"); return; }
        JSONObject c = strays.get(i);
        LocalStore.setPending(ctx, c.optString("coinid"), tip);
        String id = "mv" + row.optLong("id") + "x" + i;
        List<String> steps = new ArrayList<>();
        steps.add("txninput id:" + id + " coinid:" + c.optString("coinid"));
        steps.add("txnoutput id:" + id + " amount:" + c.optString("tokenamount")
                + " address:" + row.optString("creatoraddr")
                + " tokenid:" + row.optString("tokenid") + " storestate:true");
        steps.add("txnstate id:" + id + " port:0 value:0");
        steps.add("txnsign id:" + id + " publickey:auto");
        steps.add("txnsign id:" + id + " publickey:" + row.optString("creatorpk"));
        postTxn(node, id, steps,
                () -> moveNext(ctx, node, row, tip, strays, i + 1, done),
                e -> setError(ctx, row, e, done));
    }

    private static void phaseSplit(Context ctx, NodeApi node, JSONObject row, int tip, Done done) {
        tokenCoins(node, row.optString("tokenid"), coins -> {
            int units = 0;
            List<JSONObject> bigs = new ArrayList<>();
            for (int i = 0; i < coins.length(); i++) {
                JSONObject c = coins.optJSONObject(i);
                if (c == null) continue;
                double amt = amountOf(c);
                if (amt >= 0.9999 && amt <= 1.0001) units++;
                else if (amt > 1.0001) bigs.add(c);
            }
            if (units >= row.optInt("size") && bigs.isEmpty()) { setPhase(ctx, row, "STAMP", done); return; }
            if (bigs.isEmpty()) { done.done("Waiting for split coins"); return; }
            List<JSONObject> ready = new ArrayList<>();
            for (JSONObject c : bigs) {
                if (LocalStore.pendingOk(ctx, c.optString("coinid"), tip)) ready.add(c);
            }
            if (ready.isEmpty()) { done.done("Splits confirming…"); return; }
            /* A stalled split is NOT proof of oversize. Every collection that
             * minted passed the signed-record guard (jointGate: def within the
             * split budget), so a minted token can ALWAYS split one edition at a
             * time — 'Maths' at a ~18.4K signed def split fine while 'Gallery
             * Bibeau' at ~9.2K stalled, disproving any size story. A stall here
             * means the phone node hasn't MINED the (fittable) batch-1 split yet,
             * not that it can't fit. So we NEVER conclude "too heavy, bury it"
             * from unit-count alone (that falsely told users to destroy perfectly
             * splittable collections, 2026-08-12). Keep retrying; the only real
             * size verdict is the node's own "size too large" at k=1, surfaced
             * raw by splitCoin's postTxn handler. Track the counter only so a
             * slow split doesn't spam, capped so it can never trip a hard stop. */
            int lastUnits = row.optInt("splitunits", -1);
            int retries = row.optInt("splitretries", 0);
            retries = (lastUnits >= 0 && units <= lastUnits) ? Math.min(retries + 1, 3) : 0;
            put(row, "splitretries", retries);
            put(row, "splitunits", units);
            LocalStore.upsert(ctx, row);
            /* Every token-carrying output (and the input) embeds the FULL token
             * definition — icon + per-item traits included. A generative
             * collection's definition runs ~11KB, so the old fixed 3-unit batch
             * built ~55KB+ txns that the node accepted and the chain silently
             * rejected: the split retried forever with no error. Measure the
             * definition once and size the batch to fit the 64KB TxPoW. */
            node.cmd("tokens tokenid:" + row.optString("tokenid"), new NodeApi.Cb() {
                @Override public void onResult(JSONObject json) {
                    Object r = json.opt("response");
                    int defLen = r == null ? 4000 : r.toString().length();
                    splitNext(ctx, node, row, tip, ready, 0, defLen, done);
                }
                @Override public void onError(String message) {
                    splitNext(ctx, node, row, tip, ready, 0, 12000, done);  // unknown: be conservative
                }
            });
        }, e -> setError(ctx, row, e, done));
    }

    /* ---- the JOINT transfer budget (the "Random" lesson, 2026-08-09) ----
     * A sealed transfer carries the token definition TWICE (input proof +
     * output) and the embedded image TWICE (input state + replayed output
     * state), plus a multi-KB signature — all under the 64KB TxPoW cap:
     *
     *     defActual + maxImageB64  <=  23000    (proven on-chain: 7K def +
     *                                            16000 image, spike 2026-08-05)
     *
     * "Random" (def 14,587 + images 12-15K) computes to 65-71KB transfers —
     * sealed forever, transferable never. The definition is computed EXACTLY:
     * the metadata JSON the engine seals plus the measured 533-byte record
     * wrapper (constant across every minted collection on this chain). */
    static final int TRANSFER_PAIR_BUDGET = 19500;  // 20000 combined CONFIRMED on-chain 2026-08-10 (21000 failed) − 500 margin
    static final int DEF_WRAPPER = 533;
    static final int DEF_SPLIT_MAX = 17300;   // 3 defs + ~12K sig under 64KB
    /** signtype+signedby+signature JSON weight — lands in the record AFTER
     *  tokencreate, invisible to every client-side estimate. 'Math' passed
     *  the guards at ~10K visible definition; signing pushed the real record
     *  to 18.4K — past the split bound. Counted here forever after. */
    static final int DEF_SIGN_WEIGHT = 8400;

    /** metaLen ceiling with the signature ALWAYS aboard. */
    static final int META_MAX = DEF_SPLIT_MAX - DEF_WRAPPER - DEF_SIGN_WEIGHT;  // 8367

    /** ALWAYS SIGNED: the image budget the signed record leaves, or -1 when
     *  the record alone cannot split. The one size authority — UIs compute
     *  this FIRST and shrink content into it. */
    static int imageBudget(int metaLen) {
        if (metaLen > META_MAX) return -1;
        return TRANSFER_PAIR_BUDGET - DEF_WRAPPER - DEF_SIGN_WEIGHT - metaLen;
    }

    /** Sign-or-error. The nosign branch is DELETED project-wide — never
     *  reintroduce it: an unsigned mint silently trades the creator's
     *  provenance away, which is never the engine's call to make. */
    static String jointGate(int metaLen, int maxImg) {
        int room = imageBudget(metaLen);
        if (room < 0) {
            return "record " + (metaLen + DEF_WRAPPER + DEF_SIGN_WEIGHT)
                 + "B signed cannot split under the 64KB cap (metadata " + metaLen
                 + "B > " + META_MAX + "B) - fewer items, lighter traits or hosted icon";
        }
        if (maxImg > room) {
            return "largest image " + maxImg + "B exceeds the " + room
                 + "B image budget left by the signed record (metadata " + metaLen
                 + "B) - smaller images, lighter traits or hosted icon";
        }
        return "sign";
    }

    /** Exact definition length the engine would seal for this Meta + traits. */
    static int defActualLen(StateNft.Meta m, JSONObject itemTraits) {
        JSONObject meta = StateNft.tokenMetadata(m);
        if (itemTraits != null && itemTraits.length() > 0) put(meta, "traits", itemTraits);
        return nodeLen(meta.toString()) + DEF_WRAPPER + DEF_SIGN_WEIGHT;   // ALWAYS signed
    }


    /** Unit outputs per split txn such that (k units + change + input) token
     *  definitions stay within ~40KB, leaving 24KB headroom for the signature
     *  and proofs under the 64KB TxPoW cap. Legacy ~7KB definitions still get
     *  the proven 3-unit batches; ~11KB generative definitions drop to 1. */
    static int splitBatch(int defLen) {
        // Every coin (input + each output) embeds the FULL token definition,
        // and the spend adds a ~9KB WOTS signature the def-count model ignored.
        // A signed url/embed def of ~9KB at batch 2 (4 def copies + sig) lands
        // just over the mineable TxPoW size: the node accepts it to the mempool
        // but the chain silently drops it, so the split loops forever (Gallery
        // Bibeau, 2026-08-12). 28000 (was 40000) leaves headroom for the sig,
        // so a heavy signed def splits one unit at a time and actually confirms.
        int defs = Math.max(1, 28000 / Math.max(1, defLen));   // total defs that fit
        return Math.max(1, Math.min(3, defs - 2));             // minus input + change
    }

    private static void splitNext(Context ctx, NodeApi node, JSONObject row, int tip,
                                  List<JSONObject> bigs, int i, int defLen, Done done) {
        if (i >= bigs.size()) { done.done("Posted " + bigs.size() + " split(s)"); return; }
        JSONObject c = bigs.get(i);
        LocalStore.setPending(ctx, c.optString("coinid"), tip);
        int k = Math.min(splitBatch(defLen), parseInt(c.optString("tokenamount", "1")));
        LocalStore.logEvent(ctx, "split " + row.optString("name") + ": defLen=" + defLen
                + " batch=" + k + " coin=" + c.optString("tokenamount"));
        splitCoin(node, row, c, k,
                () -> splitNext(ctx, node, row, tip, bigs, i + 1, defLen, done),
                e -> setError(ctx, row, e, done));
    }

    private static void splitCoin(NodeApi node, JSONObject row, JSONObject coin, int k, Runnable ok, java.util.function.Consumer<String> fail) {
        int n = parseInt(coin.optString("tokenamount", "0"));
        if (k > n) k = n;
        String id = "sp" + row.optLong("id");
        List<String> steps = new ArrayList<>();
        steps.add("txninput id:" + id + " coinid:" + coin.optString("coinid"));
        for (int i = 0; i < k; i++) {
            steps.add("txnoutput id:" + id + " amount:1 address:" + row.optString("creatoraddr")
                    + " tokenid:" + row.optString("tokenid") + " storestate:true");
        }
        if (n - k > 0) {
            steps.add("txnoutput id:" + id + " amount:" + (n - k) + " address:" + row.optString("creatoraddr")
                    + " tokenid:" + row.optString("tokenid") + " storestate:true");
        }
        steps.add("txnstate id:" + id + " port:0 value:0");
        steps.add("txnsign id:" + id + " publickey:auto");
        // The fat coin is unstamped (state[0]==0), so its StateNFT script only
        // authorises a SPLIT via the creator-bypass branch: IF s EQ 0 AND
        // SIGNEDBY(<creatorpk>). publickey:auto does NOT reliably produce that
        // signature for a custom script (it worked for some collections by luck
        // of key ordering, not for Gallery Bibeau) — the node accepts the post,
        // consensus finds the bypass unsigned, the fallback forbids splitting
        // (VERIFYOUT demands the whole @AMOUNT) and silently drops the txn. Sign
        // explicitly with the creator key, exactly as phaseMove already does.
        if (!row.optString("creatorpk").isEmpty())
            steps.add("txnsign id:" + id + " publickey:" + row.optString("creatorpk"));
        int finalK = k;
        postTxn(node, id, steps, ok, e -> {
            if (e.contains("size too large") && finalK > 1) splitCoin(node, row, coin, finalK / 2, ok, fail);
            else fail.accept(e);
        });
    }

    /* STAMP processes EVERY ready blank per tick — engine.js behavior. The
     * old one-per-tick port made a 17-item mint take the best part of an
     * hour of screen-on time. */
    /** Recovery for a stalled mint: forget every local lock/counter, drop the
     *  coin cache, then re-derive the phase from what the chain actually
     *  holds. Never posts a transaction — it only re-points the state machine
     *  at reality. Driven by the Recover button AND the stall watchdog. */
    public static void recover(Context ctx, NodeApi node, JSONObject row, int tip, Done done) {
        String tid = row.optString("tokenid");
        JSONObject current = LocalStore.findById(ctx, row.optLong("id"));
        if (current != null && ("BURY".equals(current.optString("phase")) || "BURIED".equals(current.optString("phase")))) {
            done.done("BURIED".equals(current.optString("phase")) ? "Burial confirmed: no coins of this collection remain in your wallet." : "Minting is paused while this collection is buried."); return;
        }
        LocalStore.clearPending(ctx);
        put(row, "splitretries", 0);
        put(row, "splitunits", -1);
        put(row, "stallticks", 0);
        put(row, "error", "");
        clearWalletCoinCache();
        if (tid == null || tid.isEmpty()) {
            setPhase(ctx, row, "CREATE", done);
            return;
        }
        tokenCoins(node, tid, coins -> {
            int stampedN = 0, blankN = 0, bigN = 0;
            HashSet<String> used = new HashSet<>();
            for (int i = 0; i < coins.length(); i++) {
                JSONObject c = coins.optJSONObject(i);
                if (c == null) continue;
                String idx = StateNft.stamped(c);
                if (idx != null && idx.matches("^[0-9]+$")) { used.add(idx); stampedN++; continue; }
                double amt = amountOf(c);
                if (amt >= 0.9999 && amt <= 1.0001) blankN++;
                else if (amt > 1.0001) bigN++;
            }
            // one-line forensic dump so a stalled mint can be diagnosed from
            // the Engine Log alone (amount|port-0 value per coin)
            StringBuilder dump = new StringBuilder();
            for (int i = 0; i < coins.length() && i < 24; i++) {
                JSONObject c = coins.optJSONObject(i);
                if (c == null) continue;
                dump.append(i == 0 ? "" : " ")
                    .append(c.optString("tokenamount", "?")).append("|")
                    .append(String.valueOf(StateNft.state(c, 0)));
            }
            LocalStore.logEvent(ctx, row.optString("name") + ": COINS " + dump);
            // Chain-confirmed distinct seals ONLY — reservations must never
            // count toward DONE (the Maths 14/20 false-DONE, 2026-08-10)
            put(row, "minted", used.size());
            String phase = classifyStamp(used.size(), row.optInt("size"), blankN, bigN, coins.length());
            LocalStore.logEvent(ctx, row.optString("name") + ": RECOVER — chain shows "
                    + coins.length() + " coins (" + used.size() + " distinct of " + stampedN
                    + " sealed, " + blankN + " blank, " + bigN + " unsplit) -> " + phase);
            if ("DAMAGED".equals(phase)) { setDamaged(ctx, row, used.size(), coins.length(), done); return; }
            setPhase(ctx, row, phase, done);
        }, e -> {
            LocalStore.logEvent(ctx, row.optString("name") + ": RECOVER could not read coins: " + e);
            LocalStore.upsert(ctx, row);
            done.done("Recover: could not read the chain — " + e);
        });
    }

    public static synchronized void clearWalletCoinCache() {
        sWalletCoins = null;
        sWalletCoinsAt = 0;
    }

    /** Coin amount as a NUMBER. tokenamount arrives as a decimal string whose
     *  exact form varies by node build ("1", "1.0", "1.000000…"); string
     *  equality against "1" silently lost coins from the mint machine. */
    static double amountOf(JSONObject coin) {
        if (coin == null) return 0;
        try { return Double.parseDouble(coin.optString("tokenamount", "0").trim()); }
        catch (Exception e) { return 0; }
    }

    private static void phaseStamp(Context ctx, NodeApi node, JSONObject row, int tip, Done done) {
        tokenCoins(node, row.optString("tokenid"), coins -> {
            HashSet<String> used = new HashSet<>();
            List<JSONObject> blanks = new ArrayList<>();
            List<JSONObject> bigs = new ArrayList<>();
            for (int i = 0; i < coins.length(); i++) {
                JSONObject c = coins.optJSONObject(i);
                if (c == null) continue;
                String idx = StateNft.stamped(c);
                // Only a DIGIT index is a real seal: anything else (a legacy
                // or malformed port-0 value) must not silently consume a coin
                if (idx != null && idx.matches("^[0-9]+$")) { used.add(idx); continue; }
                // Classify by VALUE, not string equality: node builds have
                // reported "1", "1.0" and "1.000..." for the same unit coin,
                // and a coin matching none of the branches vanished from the
                // machine entirely — the 2026-08-10 stamping deadlock.
                double amt = amountOf(c);
                if (amt >= 0.9999 && amt <= 1.0001) blanks.add(c);
                else if (amt > 1.0001) bigs.add(c);
            }
            updateCoinIds(row, coins);
            put(row, "minted", used.size());
            // DONE takes CHAIN-CONFIRMED seals only. Reservations are hopes,
            // not facts: counting them here marked Maths DONE at 14/20 real
            // seals when 6 reserved stamp txns died in a rewind (2026-08-10),
            // hiding every recovery control while 6 blanks sat waiting.
            String verdict = classifyStamp(used.size(), row.optInt("size"),
                    blanks.size(), bigs.size(), coins.length());
            if ("DONE".equals(verdict)) { setPhase(ctx, row, "DONE", done); return; }
            if ("DAMAGED".equals(verdict)) { setDamaged(ctx, row, used.size(), coins.length(), done); return; }
            // The 'Waiting for blank unit coins' deadlock (2026-08-10): dropped
            // split txns can rewind the chain AFTER the phase advanced on their
            // unconfirmed outputs, leaving the unsealed units inside a fat
            // change coin that STAMP never looks at. Chain truth wins: unsplit
            // coins present and no blanks -> go back and finish splitting.
            if ("SPLIT".equals(verdict)) {
                put(row, "splitretries", 0);
                put(row, "splitunits", -1);
                LocalStore.logEvent(ctx, row.optString("name")
                        + ": unsplit units found in STAMP — returning to SPLIT");
                setPhase(ctx, row, "SPLIT", done);
                return;
            }
            // Dead reservations get re-posted onto their own coins (duplicate-
            // proof by double-spend); vanished ones release after a deep TTL.
            // Then merge the surviving reservations so the planner never
            // re-issues a live index. (A depth-limited window can hide old
            // stamps: the merge also keeps those off the free list.)
            List<String[]> replans = replanDeadReservations(ctx, row, used, blanks, coins, tip);
            mergeLocalStamps(row, used);
            HashSet<String> replanCids = new HashSet<>();
            for (String[] r : replans) replanCids.add(r[0]);
            // Desktop: a blank any unsealed reservation holds is never planned for another index (not only this tick's
            // replans): a reserved coin is consumed by its own index alone, or a dead reservation could lose its coin to a
            // fresh index and stall forever. This is what makes keeping a vanished reservation safe.
            HashSet<String> reserved = new HashSet<>();
            JSONArray held = localItems(row);
            for (int i = 0; i < held.length(); i++) {
                JSONObject it = held.optJSONObject(i);
                if (it != null && it.optInt("sealed", 0) != 1 && !it.optString("coinid", "").isEmpty()) reserved.add(it.optString("coinid"));
            }
            List<String> ready = new ArrayList<>();
            for (JSONObject c : blanks) {
                String cid = c.optString("coinid");
                if (!replanCids.contains(cid) && !reserved.contains(cid) && LocalStore.pendingOk(ctx, cid, tip)) ready.add(cid);
            }
            List<String[]> plan = new ArrayList<>(replans);
            plan.addAll(planAssignments(ready, used, row.optInt("size")));
            // one cap for ALL stamps per tick (re-posts prioritized): the
            // burst-starves-itself observation applies to fresh posts too
            if (plan.size() > STAMP_BATCH) plan = new ArrayList<>(plan.subList(0, STAMP_BATCH));
            if (plan.isEmpty()) {
                LocalStore.upsert(ctx, row);
                // Say what the engine SEES — a bare "waiting" hid a coin-query
                // blind spot for hours (2026-08-10)
                done.done(blanks.isEmpty()
                        ? "No blank units in view (coins " + coins.length()
                          + ", sealed " + used.size() + "/" + row.optInt("size")
                          + ", unsplit " + bigs.size() + ") — tap Recover mint"
                        : (ready.isEmpty() ? "Stamps confirming…"
                                           : "All indices assigned — waiting for confirmations"));
                return;
            }
            stampNext(ctx, node, row, tip, plan, 0, done);
        }, e -> setError(ctx, row, e, done));
    }

    /** Pure planner: assign the lowest free index to each ready blank coin.
     *  Never re-issues an index in `used`; at most one index per coin. */
    static List<String[]> planAssignments(List<String> readyCoinIds, HashSet<String> used, int size) {
        List<String[]> out = new ArrayList<>();
        HashSet<String> taken = new HashSet<>(used);
        for (String cid : readyCoinIds) {
            int free = -1;
            for (int i = 1; i <= size; i++) {
                if (!taken.contains(String.valueOf(i))) { free = i; break; }
            }
            if (free < 0) break;
            taken.add(String.valueOf(free));
            out.add(new String[]{ cid, String.valueOf(free) });
        }
        return out;
    }

    private static void stampNext(Context ctx, NodeApi node, JSONObject row, int tip,
                                  List<String[]> plan, int i, Done done) {
        if (i >= plan.size()) {
            done.done("Posted " + plan.size() + " stamp" + (plan.size() == 1 ? "" : "s") + " this tick");
            return;
        }
        String coinid = plan.get(i)[0];
        int idx = parseInt(plan.get(i)[1]);
        String img = itemImage(row, idx);
        if ("embed".equals(row.optString("mode")) && img.isEmpty()) {
            // stamping is irreversible under the locked contract — park until
            // the plate is re-supplied, exactly like engine.js
            put(row, "phase", "NEEDIMAGES");
            put(row, "error", "missing image for item #" + idx);
            LocalStore.upsert(ctx, row);
            done.done(row.optString("error"));
            return;
        }
        LocalStore.setPending(ctx, coinid, tip);
        /* Reserve the index BEFORE posting. The old code only recorded an
         * index once the chain showed the stamp confirmed, so any round that
         * started with a stale/empty chain view handed the SAME index to a
         * fresh coin — the duplicate seals found on 2026-08-10 (index 1 on
         * four coins). mergeLocalStamps() reads these reservations, so an
         * index can never be issued twice, confirmed or not. Under the locked
         * contract a duplicate seal is permanent, so this must hold. */
        reserveIndex(ctx, row, idx, coinid, tip);
        String id = "st" + row.optLong("id") + "x" + idx;
        List<String> steps = new ArrayList<>();
        steps.add("txninput id:" + id + " coinid:" + coinid);
        steps.add("txnoutput id:" + id + " amount:1 address:" + row.optString("creatoraddr")
                + " tokenid:" + row.optString("tokenid") + " storestate:true");
        steps.add("txnstate id:" + id + " port:0 value:" + idx);
        if ("embed".equals(row.optString("mode"))) steps.add("txnstate id:" + id + " port:1 value:[" + img + "]");
        steps.add("txnsign id:" + id + " publickey:auto");
        // The blank unit is still unstamped (state[0]==0) when spent, so stamping
        // it also runs the creator-bypass branch and needs the creator signature
        // (auto is unreliable for the custom script — see splitCoin). Mirror MOVE.
        if (!row.optString("creatorpk").isEmpty())
            steps.add("txnsign id:" + id + " publickey:" + row.optString("creatorpk"));
        postTxn(node, id, steps,
                () -> stampNext(ctx, node, row, tip, plan, i + 1, done),
                e -> setError(ctx, row, e, done));
    }

    private static void phaseNeedImages(Context ctx, NodeApi node, JSONObject row, Done done) {
        tokenCoins(node, row.optString("tokenid"), coins -> {
            HashSet<String> used = new HashSet<>();
            for (int i = 0; i < coins.length(); i++) {
                JSONObject c = coins.optJSONObject(i);
                if (c == null) continue;
                String idx = StateNft.stamped(c);
                if (idx != null && idx.matches("^[0-9]+$")) used.add(idx);
            }
            put(row, "minted", used.size());
            mergeLocalStamps(row, used);
            if (used.size() >= row.optInt("size")) {
                setPhase(ctx, row, "DONE", done);
            } else if (missingLocalImages(row) == 0) {
                setPhase(ctx, row, "MOVE", done);
            } else {
                LocalStore.upsert(ctx, row);
                done.done(missingLocalImages(row) + " embedded images still missing");
            }
        }, e -> done.done("Waiting for missing embedded images"));
    }

    static void postTxn(NodeApi node, String id, List<String> steps, Runnable ok, java.util.function.Consumer<String> fail) {
        postTxnWithReceipt(node, id, steps, posted -> ok.run(), fail);
    }

    static void postTxnWithReceipt(NodeApi node, String id, List<String> steps, java.util.function.Consumer<JSONObject> ok, java.util.function.Consumer<String> fail) {
        beginPost(node);
        postTxnTracked(node, id, steps, reply -> { endPost(node); ok.accept(reply); }, error -> { endPost(node); fail.accept(error); });
    }

    private static void postTxnTracked(NodeApi node, String id, List<String> steps, java.util.function.Consumer<JSONObject> ok, java.util.function.Consumer<String> fail) {
        cmd(node, "txndelete id:" + id, new Cb() {
            @Override public void ok(JSONObject ignored) { build(); }
            @Override public void fail(String e) { build(); }
            private void build() {
                List<String> build = new ArrayList<>();
                List<String> signs = new ArrayList<>();
                for (String s : steps) {
                    if (s.startsWith("txnsign")) signs.add(s);
                    else build.add(s);
                }
                List<String> cmds = new ArrayList<>();
                cmds.add("txncreate id:" + id);
                cmds.addAll(build);
                runCommands(node, cmds, () -> checkAndSign(node, id, signs, ok, fail), e -> cleanup(node, id, fail, e));
            }
        });
    }

    private static void checkAndSign(NodeApi node, String id, List<String> signs, java.util.function.Consumer<JSONObject> ok, java.util.function.Consumer<String> fail) {
        cmd(node, "txncheck id:" + id, new Cb() {
            @Override public void ok(JSONObject res) {
                JSONArray coins = res.optJSONObject("response") == null ? null : res.optJSONObject("response").optJSONArray("coins");
                boolean bad = coins == null || coins.length() == 0;
                if (coins != null) {
                    for (int i = 0; i < coins.length(); i++) {
                        JSONObject c = coins.optJSONObject(i);
                        if (c == null || !"0".equals(c.optString("difference"))) bad = true;
                    }
                }
                if (bad) { cleanup(node, id, fail, "unbalanced txn " + id); return; }
                List<String> cmds = new ArrayList<>(signs);
                cmds.add("txnbasics id:" + id);
                runCommands(node, cmds, () -> cmd(node, "txnpost id:" + id, new Cb() {
                    @Override public void ok(JSONObject posted) {
                        cmd(node, "txndelete id:" + id, new Cb() {
                            @Override public void ok(JSONObject ignored) { ok.accept(posted); }
                            @Override public void fail(String e) { ok.accept(posted); }
                        });
                    }
                    @Override public void fail(String e) { cleanup(node, id, fail, e); }
                }), e -> cleanup(node, id, fail, e));
            }
            @Override public void fail(String e) { cleanup(node, id, fail, e); }
        });
    }

    private static void runCommands(NodeApi node, List<String> cmds, Runnable ok, java.util.function.Consumer<String> fail) {
        runCommandAt(node, cmds, 0, ok, fail);
    }

    private static void runCommandAt(NodeApi node, List<String> cmds, int i, Runnable ok, java.util.function.Consumer<String> fail) {
        if (i >= cmds.size()) { ok.run(); return; }
        cmd(node, cmds.get(i), new Cb() {
            @Override public void ok(JSONObject res) { runCommandAt(node, cmds, i + 1, ok, fail); }
            @Override public void fail(String e) { fail.accept(e); }
        });
    }

    private static void cleanup(NodeApi node, String id, java.util.function.Consumer<String> fail, String e) {
        cmd(node, "txndelete id:" + id, new Cb() {
            @Override public void ok(JSONObject ignored) { fail.accept(e); }
            @Override public void fail(String ignored) { fail.accept(e); }
        });
    }

    private static void tokenCoins(NodeApi node, String tid, CoinsCb ok, java.util.function.Consumer<String> fail) {
        tokenCoinsBounded(node, tid, true, (coins, partial) -> ok.ok(coins), fail);
    }

    public interface CoinsBounded { void ok(JSONArray coins, boolean partial); }

    /** Coin query that survives the 256KB IPC cap. Fast path: one plain
     *  query. When the reply blows the cap (each coin drags the FULL token
     *  metadata — a 20-item embed collection is ~380KB), fall back to a
     *  complete PAGED SWEEP over [coinage, depth] age windows: adaptive
     *  spans halve on overflow down to single blocks and double on success,
     *  accumulating every coin de-duplicated by coinid. partial=true only
     *  when a single-block window itself exceeded the cap (skipped) or the
     *  sweep was cut short — callers must not treat absence as proof then.
     *  (Family rule: bounded paging, adaptive halving.) */
    /* ---- whole-wallet coin cache ----
     * Per-token `coins relevant:true tokenid:X` replies can land in the Binder
     * DEATH WINDOW (~250–256KB): just under the node's 256,000 hand-off cutoff
     * yet over the broadcast parcel limit — the delivery kills the app process
     * before any callback (TransactionTooLargeException, no stub, no error).
     * The whole-wallet list is safe by construction: big wallets always exceed
     * the cutoff and ride the fork node's content:// file hand-off; small ones
     * are nowhere near the window. So: fetch the WHOLE list once, filter by
     * tokenid locally, cache briefly so N collections cost one query. */
    private static final long WALLET_COINS_TTL_MS = 20000;
    private static JSONArray sWalletCoins = null;
    private static long sWalletCoinsAt = 0;

    private static synchronized JSONArray cachedWalletCoins() {
        if (sWalletCoins != null && System.currentTimeMillis() - sWalletCoinsAt < WALLET_COINS_TTL_MS) {
            return sWalletCoins;
        }
        return null;
    }

    private static synchronized void cacheWalletCoins(JSONArray coins) {
        sWalletCoins = coins;
        sWalletCoinsAt = System.currentTimeMillis();
    }

    private static JSONArray filterByToken(JSONArray all, String tid) {
        JSONArray out = new JSONArray();
        for (int i = 0; i < all.length(); i++) {
            JSONObject c = all.optJSONObject(i);
            if (c != null && tid.equals(c.optString("tokenid"))) out.put(c);
        }
        return out;
    }

    public static void tokenCoinsBounded(NodeApi node, String tid, boolean relevant,
                                         CoinsBounded ok, java.util.function.Consumer<String> fail) {
        if (relevant) {
            JSONArray cached = cachedWalletCoins();
            if (cached != null) { ok.ok(filterByToken(cached, tid), false); return; }
            node.cmd("coins relevant:true", new NodeApi.Cb() {
                @Override public void onResult(JSONObject json) {
                    if (!json.optBoolean("status", false)) {
                        fail.accept(json.optString("error", "coins query failed"));
                        return;
                    }
                    JSONArray arr = json.optJSONArray("response");
                    if (arr == null) arr = new JSONArray();
                    cacheWalletCoins(arr);
                    ok.ok(filterByToken(arr, tid), false);
                }
                @Override public void onError(String message) {
                    // legacy node without the file hand-off: the whole list can
                    // overflow — fall back to the bounded per-token sweep
                    if (NodeApi.ERR_TOO_LONG.equals(message)) { pagedSweep(node, tid, true, ok, fail); return; }
                    fail.accept(message);
                }
            });
            return;
        }
        /* all-coins pass (holdings beyond this wallet): the global per-token
         * reply is the one that stalled Panda at 383KB — the sweep's bounded
         * windows keep every reply small, so lead with it directly */
        pagedSweep(node, tid, false, ok, fail);
    }

    private static void pagedSweep(NodeApi node, String tid, boolean relevant,
                                   CoinsBounded ok, java.util.function.Consumer<String> fail) {
        node.cmd("block", new NodeApi.Cb() {
            @Override public void onResult(JSONObject json) {
                JSONObject r = json.optJSONObject("response");
                int tip = r == null ? 0 : r.optInt("block", 0);
                if (tip <= 0) { fail.accept("block height unavailable for paged coin sweep"); return; }
                // start small: window replies must stay far below the Binder
                // death window (~250KB), not merely below the 256KB stub cutoff
                sweepWindow(node, tid, relevant, tip, 0, 64,
                        new java.util.LinkedHashMap<>(), new int[]{0}, new boolean[]{false}, ok);
            }
            @Override public void onError(String message) { fail.accept(message); }
        });
    }

    private static void sweepWindow(NodeApi node, String tid, boolean relevant, int tip,
                                    int from, int span,
                                    java.util.LinkedHashMap<String, JSONObject> acc,
                                    int[] requests, boolean[] partial, CoinsBounded ok) {
        if (from > tip || requests[0] >= 80) {
            if (from <= tip) partial[0] = true;   // request budget cut the sweep short
            JSONArray out = new JSONArray();
            for (JSONObject c : acc.values()) out.put(c);
            ok.ok(out, partial[0]);
            return;
        }
        int to = Math.min(from + span, tip + 10);
        requests[0]++;
        String command = "coins " + (relevant ? "relevant:true " : "") + "tokenid:" + tid
                + " coinage:" + from + " depth:" + to;
        node.cmd(command, new NodeApi.Cb() {
            @Override public void onResult(JSONObject json) {
                JSONArray arr = json.optBoolean("status", false) ? json.optJSONArray("response") : null;
                if (arr != null) {
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject c = arr.optJSONObject(i);
                        if (c != null) acc.put(c.optString("coinid"), c);
                    }
                }
                sweepWindow(node, tid, relevant, tip, to, Math.min(span * 2, 262144),
                        acc, requests, partial, ok);
            }
            @Override public void onError(String message) {
                if (NodeApi.ERR_TOO_LONG.equals(message)) {
                    if (span <= 1) {
                        // one single block alone exceeds the cap — skip it honestly
                        partial[0] = true;
                        sweepWindow(node, tid, relevant, tip, from + 1, 64, acc, requests, partial, ok);
                    } else {
                        sweepWindow(node, tid, relevant, tip, from, Math.max(1, span / 2),
                                acc, requests, partial, ok);
                    }
                    return;
                }
                // non-cap error mid-sweep: deliver what we have, flagged partial
                partial[0] = true;
                JSONArray out = new JSONArray();
                for (JSONObject c : acc.values()) out.put(c);
                ok.ok(out, true);
            }
        });
    }

    private static void cmd(NodeApi node, String command, Cb cb) {
        node.cmd(command, new NodeApi.Cb() {
            @Override public void onResult(JSONObject json) {
                if (json.optBoolean("status", false)) cb.ok(json);
                else cb.fail(json.optString("error", json.optString("response", command + " failed")));
            }
            @Override public void onError(String message) { cb.fail(message); }
        });
    }

    private static void setPhase(Context ctx, JSONObject row, String phase, Done done) {
        put(row, "phase", phase);
        put(row, "error", "");
        LocalStore.upsert(ctx, row);
        done.done("Collection " + row.optString("name") + " -> " + phase);
    }

    /** Stall watchdog: a row whose sealed count has not moved for STALL_TICKS
     *  consecutive engine ticks recovers itself (chain re-derive, no txn).
     *  Progress resets the counter, so healthy slow mints never trip it. */
    private static final int STALL_TICKS = 8;

    private static boolean watchStall(Context ctx, NodeApi node, JSONObject row, int tip, Done done) {
        // SPLIT owns its own escalation (phaseSplit: 3 no-progress cycles -> honest
        // error). The watchdog's recover() RESETS splitretries, so it used to mask
        // a genuinely-unmineable split as an eternal loop (Gallery Bibeau). Leave
        // SPLIT alone so its escalation can actually fire.
        if ("SPLIT".equals(row.optString("phase")) || "CREATE".equals(row.optString("phase"))) return false;
        int seen = row.optInt("minted", 0);
        int last = row.optInt("stallseen", -1);
        int ticks = row.optInt("stallticks", 0);
        if (seen != last) {
            put(row, "stallseen", seen);
            put(row, "stallticks", 0);
            LocalStore.upsert(ctx, row);
            return false;
        }
        ticks++;
        put(row, "stallticks", ticks);
        LocalStore.upsert(ctx, row);
        if (ticks < STALL_TICKS) return false;
        LocalStore.logEvent(ctx, row.optString("name")
                + ": no progress for " + ticks + " ticks — self-recovering");
        recover(ctx, node, row, tip, done);
        return true;
    }

    private static void setError(Context ctx, JSONObject row, String error, Done done) {
        LocalStore.logEvent(ctx, "ERROR [" + row.optString("name") + " · "
                + row.optString("phase") + "]: " + error);
        put(row, "error", error);
        if (error != null && error.toLowerCase(java.util.Locale.ROOT).contains("size too large")) put(row, "stuck", 1);
        LocalStore.upsert(ctx, row);
        done.done(error);
    }

    static StateNft.Meta metaFromRow(JSONObject row) {
        StateNft.Meta m = new StateNft.Meta();
        m.localId = row.optLong("id");
        m.name = row.optString("name", "Collection");
        m.description = row.optString("description", "");
        m.mode = row.optString("mode", "url");
        m.size = row.optInt("size", 0);
        m.base = row.optString("base", "");
        m.ext = row.optString("ext", ".png");
        m.icon = row.optString("icon", "");
        m.externalUrl = row.optString("externalurl", "");
        m.webvalidate = row.optString("webvalidate", "");
        m.creatorPk = row.optString("creatorpk", "");
        m.creatorAddr = row.optString("creatoraddr", "");
        m.tokenid = row.optString("tokenid", "");
        m.phase = row.optString("phase", "DONE");
        m.error = row.optString("error", "");
        m.posted = row.optInt("posted", 0);
        m.postedAt = row.optInt("postedat", 0);
        m.owned = row.optInt("owned", 0);
        m.minted = row.optInt("minted", 0);
        m.buriedAt = row.optInt("buriedat", 0);
        m.created = row.optInt("created", 1) == 1;
        m.creator = m.created;
        return m;
    }

    static JSONObject rowFromMeta(StateNft.Meta m, JSONArray items) {
        JSONObject row = new JSONObject();
        put(row, "id", m.localId);
        put(row, "name", m.name);
        put(row, "description", m.description);
        put(row, "mode", m.mode);
        put(row, "size", m.size);
        put(row, "base", m.base);
        put(row, "ext", m.ext);
        put(row, "icon", m.icon);
        put(row, "webvalidate", m.webvalidate);
        put(row, "externalurl", m.externalUrl);
        put(row, "creatoraddr", m.creatorAddr);
        put(row, "creatorpk", m.creatorPk);
        put(row, "tokenid", m.tokenid);
        put(row, "phase", m.phase);
        put(row, "posted", m.posted);
        put(row, "postedat", m.postedAt);
        put(row, "created", m.created ? 1 : 0);
        put(row, "owned", m.owned);
        put(row, "minted", m.minted);
        put(row, "buriedat", m.buriedAt);
        put(row, "error", m.error);
        put(row, "items", items == null ? new JSONArray() : items);
        return row;
    }

    static JSONArray localItems(JSONObject row) {
        JSONArray items = row.optJSONArray("items");
        return items == null ? new JSONArray() : items;
    }

    /** Durably claim item #idx for this coin (pre-post reservation). */
    private static void reserveIndex(Context ctx, JSONObject row, int idx, String coinid, int tip) {
        JSONArray items = localItems(row);
        for (int j = 0; j < items.length(); j++) {
            JSONObject it = items.optJSONObject(j);
            if (it != null && it.optInt("idx") == idx) {
                if (it.optString("coinid", "").isEmpty()) put(it, "coinid", coinid);
                // refresh the TTL clock on a re-post of the same pair so the
                // next re-post waits a full TTL again
                if (coinid.equals(it.optString("coinid", ""))) put(it, "reservedat", tip);
                LocalStore.upsert(ctx, row);
                return;
            }
        }
        JSONObject it = new JSONObject();
        put(it, "idx", idx);
        put(it, "coinid", coinid);
        put(it, "reservedat", tip);
        items.put(it);
        put(row, "items", items);
        LocalStore.upsert(ctx, row);
    }

    /** Chain-truth verdict for the stamp machinery. `distinct` counts indices
     *  CONFIRMED on-chain only — never reservations. */
    static String classifyStamp(int distinct, int size, int blanks, int bigs, int coins) {
        if (distinct >= size) return "DONE";
        if (coins == 0) return "MOVE";
        if (blanks == 0 && bigs == 0 && coins >= size) return "DAMAGED";
        if (blanks == 0 && bigs > 0) return "SPLIT";
        return "STAMP";
    }

    /** Terminal honest state for pre-reservation duplicate seals: every coin
     *  is stamped but distinct designs fall short — under the locked contract
     *  a duplicate seal is permanent, so the collection can never complete.
     *  The lots stay valid, sendable and buriable; the engine stops churning. */
    private static void setDamaged(Context ctx, JSONObject row, int distinct, int coins, Done done) {
        int size = row.optInt("size");
        String msg = "DAMAGED: all " + coins + " coins are sealed but only " + distinct + " of "
                + size + " designs are distinct — " + (coins - distinct)
                + " coins carry duplicate seals (minted before the duplicate-seal fix), which the "
                + "locked contract makes permanent. The sealed lots remain valid, sendable and "
                + "buriable; the collection can never reach " + size + " distinct lots.";
        LocalStore.logEvent(ctx, row.optString("name") + ": " + msg);
        put(row, "phase", "DAMAGED");
        put(row, "error", msg);
        put(row, "stallticks", 0);
        LocalStore.upsert(ctx, row);
        done.done(msg);
    }

    /** A reservation is DEAD when its index never confirmed and its reserved
     *  coin still sits unspent among the blanks. The ONLY duplicate-proof
     *  cure is re-posting the SAME index onto the SAME coin: if the original
     *  txn ever resurfaces, both spend one coin and the chain keeps exactly
     *  one seal — which also means same-pair re-posts are safe at the
     *  ordinary 6-block per-coin spend-lock cadence (pendingOk); the old
     *  12-block wait throttled Maths to ~one seal per window. Capped at
     *  REPLAN_BATCH per tick: a burst of competing TxPoWs starves itself
     *  down to about one confirmation per round. */
    private static final int REPLAN_BATCH = 2;
    /** All stamp posts per tick — replans + fresh combined. */
    private static final int STAMP_BATCH = 4;

    static List<String[]> replanDeadReservations(Context ctx, JSONObject row, HashSet<String> chainUsed,
                                                 List<JSONObject> blanks, JSONArray coins, int tip) {
        JSONArray items = localItems(row);
        HashSet<String> blankIds = new HashSet<>();
        for (JSONObject b : blanks) blankIds.add(b.optString("coinid"));
        HashSet<String> allIds = new HashSet<>();
        for (int i = 0; i < coins.length(); i++) {
            JSONObject c = coins.optJSONObject(i);
            if (c != null) allIds.add(c.optString("coinid"));
        }
        List<String[]> replans = new ArrayList<>();
        boolean changed = false;
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it == null) continue;
            String cid = it.optString("coinid", "");
            if (cid.isEmpty()) continue;
            // Desktop: an index whose seal the chain once showed is never planned or released again, even when that coin
            // has left the wallet (sold mid-mint) or a reorg hides it: re-sealing it would be a permanent duplicate.
            if (it.optInt("sealed", 0) == 1) continue;
            // Desktop: a coinid with no reservedat was never a reservation (reserveIndex always writes reservedat): it is a
            // seal the chain showed, written by updateCoinIds, or by the 0.20.42 engine before sealed existed. Mark it so;
            // it is never re-posted, released, or offered for "Release edition #k".
            if (!it.has("reservedat")) { put(it, "sealed", 1); changed = true; continue; }
            if (chainUsed.contains(String.valueOf(it.optInt("idx")))) continue;
            int at = it.optInt("reservedat", -1);
            if (at < 0) { put(it, "reservedat", tip); changed = true; }
            // Desktop: when the reserved coin left the coin set (goneat), for the user's "Release edition #k" (main/nftjobs.js)
            boolean gone = !allIds.contains(cid);
            if (gone && !it.has("goneat")) { put(it, "goneat", tip); changed = true; }
            if (!gone && it.has("goneat")) { it.remove("goneat"); changed = true; }
            if (blankIds.contains(cid)) {
                if (!LocalStore.pendingOk(ctx, cid, tip)) continue;
                if (replans.size() >= REPLAN_BATCH) continue;
                LocalStore.logEvent(ctx, row.optString("name") + ": re-posting idx "
                        + it.optInt("idx") + " onto its reserved coin — still blank");
                replans.add(new String[]{ cid, String.valueOf(it.optInt("idx")) });
            }
            // Desktop: a reservation whose coin has vanished is never released (the phone frees it after VANISHED_TTL).
            // Only our own stamp, or the coin leaving the wallet, takes a reserved blank: in both cases the index may be
            // sealed on chain, and releasing it would seal it a second time. The index stays taken.
            // coin visible but neither blank nor stamped-with-our-idx: leave it
        }
        if (changed) { put(row, "items", items); LocalStore.upsert(ctx, row); }
        return replans;
    }

    private static void updateCoinIds(JSONObject row, JSONArray coins) {
        JSONArray items = localItems(row);
        for (int i = 0; i < coins.length(); i++) {
            JSONObject c = coins.optJSONObject(i);
            if (c == null) continue;
            String idx = StateNft.stamped(c);
            if (idx == null || !idx.matches("^[0-9]+$")) continue;
            for (int j = 0; j < items.length(); j++) {
                JSONObject it = items.optJSONObject(j);
                if (it != null && it.optInt("idx") == parseInt(idx)) { put(it, "coinid", c.optString("coinid")); put(it, "sealed", 1); }
            }
        }
        put(row, "items", items);
    }

    private static String itemImage(JSONObject row, int idx) {
        JSONArray items = localItems(row);
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it != null && it.optInt("idx") == idx) return it.optString("image", "");
        }
        return "";
    }

    private static void mergeLocalStamps(JSONObject row, HashSet<String> used) {
        JSONArray items = localItems(row);
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it != null && !it.optString("coinid", "").isEmpty()) {
                used.add(String.valueOf(it.optInt("idx")));
            }
        }
    }

    private static int firstFree(int size, HashSet<String> used) {
        for (int i = 1; i <= size; i++) if (!used.contains(String.valueOf(i))) return i;
        return size;
    }

    /** Largest embedded image (b64 chars) across the row's items. */
    private static int maxImageLen(JSONObject row) {
        int size = row.optInt("size", 0);
        int max = 0;
        for (int idx = 1; idx <= size; idx++) {
            max = Math.max(max, itemImage(row, idx).length());
        }
        return max;
    }

    private static int missingLocalImages(JSONObject row) {
        if (!"embed".equals(row.optString("mode"))) return 0;
        int size = row.optInt("size", 0);
        int missing = 0;
        for (int idx = 1; idx <= size; idx++) {
            if (itemImage(row, idx).isEmpty()) missing++;
        }
        return missing;
    }

    private static int parseInt(String s) {
        try { return Integer.parseInt(s); } catch (Exception e) { return 0; }
    }

    private static void put(JSONObject o, String k, Object v) {
        try { o.put(k, v); } catch (Exception ignored) {}
    }

    private interface Cb {
        void ok(JSONObject res);
        void fail(String e);
    }

    private interface CoinsCb {
        void ok(JSONArray coins);
    }
}
