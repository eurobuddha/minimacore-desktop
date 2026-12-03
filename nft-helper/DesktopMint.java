package com.eurobuddha.nftwallet;

import java.io.*;
import java.nio.charset.StandardCharsets;
import org.json.*;

/*
 * Runs one engine tick (or one Recover of one row) for main/nftjobs.js. Only the Electron host can persist state or
 * call its node, over this process's stdio, one JSON object per line:
 *   in  (first line)  {"collections":[…],"pending":{coinid:tip},"creates":{"<row id>":{tip,identity}}[,"recover":<row id>]}
 *   out               {"op":"cmd","payload":"<one node command>"}        → in: the node's reply {status,response|error[,pending]}
 *                     {"op":"save","payload":{collections,pending,creates}} → in: {"status":true}
 *                     {"op":"check","payload":"<a tokencreate>"}          → in: {"status":true} or {"status":false,"error":…}
 *                     {"op":"log","payload":"<engine log line>"}          (no answer)
 *                     {"op":"done"}
 * Every line goes out as UTF-8 whatever the platform's default: a collection name is never turned into "?" on save.
 */
public final class DesktopMint {
    static final BufferedReader input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    static final PrintStream output = new PrintStream(new FileOutputStream(FileDescriptor.out), true, StandardCharsets.UTF_8);

    static void send(String line) { output.println(line); }
    static JSONObject answer() {
        try {
            String line = input.readLine();
            if (line == null) throw new EOFException();
            return new JSONObject(line);
        } catch (IOException | JSONException e) { throw new IllegalStateException("Wallet host disconnected"); }
    }
    static JSONObject call(String op, Object payload) { send(message(op, payload)); return answer(); }
    static String message(String op, Object payload) {
        try { return new JSONObject().put("op", op).put("payload", payload).toString(); }
        catch (JSONException e) { throw new IllegalStateException(e); }
    }
    public static void main(String[] args) throws Exception {
        JSONObject in = new JSONObject(input.readLine());
        Context ctx = new Context(in);
        NodeApi node = new NodeApi(in.has("survey"));
        if (in.has("survey")) {
            String token = in.getString("survey");
            if (!token.matches("0x[0-9a-fA-F]{64}")) throw new IllegalArgumentException("Invalid token ID");
            MintEngine.tokenCoinsBounded(node, token, false, (coins, partial) -> {
                JSONObject result = new JSONObject();
                try {
                    // The edition viewer has one copy of the token metadata already.
                    for (int i = 0; i < coins.length(); i++) {
                        JSONObject c = coins.optJSONObject(i);
                        if (c != null) c.remove("token");
                    }
                    result.put("coins", coins); result.put("partial", partial);
                } catch (JSONException e) { throw new IllegalStateException(e); }
                send(message("survey", result));
            }, error -> { throw new IllegalStateException(error); });
        } else if (in.has("recover")) {
            JSONObject row = LocalStore.findById(ctx, in.getLong("recover"));
            if (row == null) throw new IllegalStateException("Unknown mint job");
            JSONObject block = call("cmd", "block");
            JSONObject r = block.optBoolean("status", false) ? block.optJSONObject("response") : null;
            int tip = r == null ? 0 : r.optInt("block", 0);
            if (tip <= 0) throw new IllegalStateException("Could not read the block height");
            MintEngine.recover(ctx, node, row, tip, message -> LocalStore.logEvent(ctx, row.optString("name") + ": " + message));
        } else {
            MintEngine.tick(ctx, node, message -> { });   // the engine logs each row's line itself (LocalStore.logEvent)
        }
        send("{\"op\":\"done\"}");
    }
}

/* What the phone keeps in SharedPreferences: the collections as last saved (`persisted`, what an upsert compares
 * against, as LocalStore.burialCollections reads prefs), the engine's live copy (`rows`, LocalStore's cache), the
 * per-coin spend locks and the create journal. Every save hands all of it to the host, which writes it to disk. */
final class Context {
    String persisted;
    JSONArray rows;
    JSONObject pending, creates;
    Context(JSONObject state) throws JSONException {
        rows = state.getJSONArray("collections");
        persisted = rows.toString();
        pending = state.optJSONObject("pending") == null ? new JSONObject() : state.getJSONObject("pending");
        creates = state.optJSONObject("creates") == null ? new JSONObject() : state.getJSONObject("creates");
    }
    JSONArray persistedRows() {
        try {
            JSONArray rows = new JSONArray(persisted);
            for (int i = 0; i < rows.length(); i++) if (rows.optJSONObject(i) == null) throw new IllegalStateException("Invalid mint jobs");
            return rows;
        } catch (JSONException e) { throw new IllegalStateException("Invalid mint jobs"); }
    }
    void save() {
        DesktopMint.send("{\"op\":\"save\",\"payload\":{\"collections\":" + persisted + ",\"pending\":" + pending + ",\"creates\":" + creates + "}}");
        if (!DesktopMint.answer().optBoolean("status", false)) throw new IllegalStateException("Could not persist mint progress");
    }
}

final class NodeApi {
    static final String ERR_TOO_LONG = "Node reply too large";   // never sent over HTTP RPC: the paged sweep stays a fallback
    interface Cb { void onResult(JSONObject json); void onError(String message); }
    boolean isClosed() { return false; }
    private final boolean survey;
    NodeApi(boolean survey) { this.survey = survey; }
    void cmd(String command, Cb cb) {
        JSONObject reply = DesktopMint.call("cmd", command);
        if (survey && command.startsWith("coins ") && (!reply.optBoolean("status") || reply.optJSONArray("response") == null))
            cb.onError(reply.optString("error", "Coin survey unavailable"));
        else cb.onResult(reply);
    }
}

/* Integrated Atelier's LocalStore (apks/base @ 1c60c2593325f70cba5089e2ba430925d6ccca3c, sha256
 * 2e74aab0d6abb69b4dcef416f72266adcf63856fab19856d17f1dc88acc6bcf9): the calls MintEngine makes, over Context instead of
 * SharedPreferences. The create journal ("create:<id>" in prefs) is Context.creates. bindCreate's burial check reads the
 * desktop's own burial record on a row (burialInputs, main/nftwallet.js buryCollection). */
final class LocalStore {
    private LocalStore() {}

    // A separate, monotonic submission record survives stale row callbacks and recovery.
    static synchronized boolean createAttempted(Context c, JSONObject row) {
        return row.optInt("posted") != 0 || row.optInt("postedat") > 0 || c.creates.has(String.valueOf(row.optLong("id")));
    }
    static synchronized boolean reserveCreate(Context c, JSONObject row, int tip) {
        try {
            JSONObject current = null;
            JSONArray rows = c.persistedRows();
            for (int i = 0; i < rows.length(); i++) if (rows.getJSONObject(i).optLong("id") == row.optLong("id")) current = rows.getJSONObject(i);
            if (tip <= 0 || row.optLong("id") <= 0 || current == null || !"CREATE".equals(current.optString("phase"))
                    || !current.optString("tokenid").isEmpty() || createAttempted(c, current)
                    || !MintEngine.sameCreateJson(MintEngine.createIdentity(current), MintEngine.createIdentity(row))) return false;
            c.creates.put(String.valueOf(row.optLong("id")), new JSONObject().put("tip", tip).put("identity", MintEngine.createIdentity(row)));
            c.save();
            return true;
        } catch (Exception e) { return false; }
    }
    /** Desktop: a create the node definitely refused created nothing; its journal entry goes, so the user may start it again. */
    static synchronized void releaseCreate(Context c, JSONObject row) {
        if (c.creates.remove(String.valueOf(row.optLong("id"))) != null) c.save();
    }
    static synchronized JSONArray createRows(Context c) { return c.persistedRows(); }
    static synchronized boolean bindCreate(Context c, JSONObject expected, String tokenid) {
        try {
            JSONArray rows = c.persistedRows(), next = new JSONArray();
            JSONObject original = null;
            for (int i = 0; i < rows.length(); i++) {
                JSONObject r = rows.getJSONObject(i);
                if (r.optLong("id") == expected.optLong("id")) original = r;
            }
            if (original == null || !"CREATE".equals(original.optString("phase")) || !original.optString("tokenid").isEmpty()
                    || !original.optString("createchoice").equals(expected.optString("createchoice"))
                    || !MintEngine.sameCreateJson(MintEngine.createIdentity(original), MintEngine.createIdentity(expected))) return false;
            for (int i = 0; i < rows.length(); i++) {
                JSONObject r = rows.getJSONObject(i);
                if (r != original && BurialEvidence.same(tokenid, r.optString("tokenid"))) {
                    // Gallery discovery is a view of the same token, not another mint job.
                    JSONArray burial = r.optJSONArray("burialInputs");
                    if (r.optInt("created", 1) != 0 || !"DONE".equals(r.optString("phase")) || (burial != null && burial.length() > 0)) return false;
                    continue;
                }
                next.put(r);
            }
            original.put("tokenid", tokenid).put("phase", "MOVE").put("error", "");
            original.remove("creatematches"); original.remove("createchoice");
            save(c, next);
            return true;
        } catch (Exception ignored) { return false; }
    }

    public static synchronized JSONArray load(Context c) { return c.rows; }

    private static void save(Context c, JSONArray arr) {
        c.rows = arr;
        c.persisted = arr.toString();
        c.save();
    }

    public static synchronized void upsert(Context c, JSONObject row) {
        // Cached rows are mutable. Read the persisted phase before accepting a late callback.
        JSONArray arr = c.persistedRows();
        long id = row.optLong("id", 0);
        String tokenid = row.optString("tokenid", "");
        boolean done = false;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject cur = arr.optJSONObject(i);
            if (cur != null && (cur.optLong("id", -1) == id
                    || (!tokenid.isEmpty() && tokenid.equals(cur.optString("tokenid", ""))))) {
                String phase = cur.optString("phase");
                if ("CREATE".equals(row.optString("phase"))) {
                    if (!cur.optString("tokenid").isEmpty()) { c.rows = arr; return; }
                    if (cur.has("createchoice")) {
                        try { row.put("createchoice", cur.get("createchoice")); } catch (Exception ignored) { }
                    }
                }
                if (("BURY".equals(phase) || "BURIED".equals(phase))
                        && !phase.equals(row.optString("phase"))) { c.rows = arr; return; }
                try { arr.put(i, row); } catch (Exception ignored) {}
                done = true;
                break;
            }
        }
        if (!done) arr.put(row);
        save(c, arr);
    }

    public static void setPending(Context c, String coinid, int tip) {
        try { c.pending.put(coinid, tip); } catch (JSONException e) { throw new IllegalStateException(e); }
        c.save();
    }

    public static boolean pendingOk(Context c, String coinid, int tip) {
        if (!c.pending.has(coinid)) return true;
        return tip - c.pending.optInt(coinid, 0) >= 6;
    }

    /** Drop every pending spend lock — used by mint recovery so a stalled row
     *  can re-attempt immediately instead of waiting out TTLs. */
    public static void clearPending(Context c) {
        c.pending = new JSONObject();
        c.save();
    }

    public static void prunePending(Context c, int tip) {
        JSONArray names = c.pending.names();
        if (names == null) return;
        boolean changed = false;
        for (int i = 0; i < names.length(); i++) {
            String k = names.optString(i);
            if (tip - c.pending.optInt(k, 0) >= 6) { c.pending.remove(k); changed = true; }
        }
        if (changed) c.save();
    }

    private static String lastLog = "";
    public static synchronized void logEvent(Context c, String msg) {
        if (msg == null || msg.isEmpty() || msg.equals(lastLog)) return;   // no tick spam
        lastLog = msg;
        DesktopMint.send(DesktopMint.message("log", msg));
    }

    public static JSONObject findById(Context c, long id) {
        JSONArray arr = load(c);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject r = arr.optJSONObject(i);
            if (r != null && r.optLong("id", -1) == id) return r;
        }
        return null;
    }
}
