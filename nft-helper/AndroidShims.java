package com.eurobuddha.nftwallet;

import org.json.JSONArray;
import org.json.JSONObject;
import java.util.TreeMap;

/* The two Android classes the vendored StateNft names, reduced to what it calls on the desktop. */
final class IconResolver {
    private IconResolver() {}
    /** The desktop renderer resolves icons itself (renderer/tokenicons.js); the engine never shows one. */
    static String resolve(String raw) { return raw == null ? "" : raw; }
}

/* invalid, same and stateHash's state checks copied as they are from the integrated Atelier's BurialEvidence.java
 * (apks/base @ 1c60c2593325f70cba5089e2ba430925d6ccca3c, sha256
 * 11c3d17e25132345ea7216bd6c393bc45fcaac52f3781c929ebc70bd51d71e27); StateNft.replayableState only needs to know whether
 * the state passes, so the hash itself is not computed. */
final class BurialEvidence {
    private BurialEvidence() {}
    static IllegalArgumentException invalid() { return new IllegalArgumentException("Incomplete burial evidence"); }
    static boolean same(String a, String b) { return a != null && b != null && a.equalsIgnoreCase(b); }
    static void stateHash(JSONObject coin) {
        Object state = coin == null ? null : coin.opt("state");
        TreeMap<Integer,String> ports = new TreeMap<>();
        if (state instanceof JSONArray) {
            JSONArray a = (JSONArray) state;
            for (int i = 0; i < a.length(); i++) {
                JSONObject entry = a.optJSONObject(i);
                if (entry == null) throw invalid();
                add(ports, entry.opt("port"), entry.opt("data"));
            }
        } else if (state instanceof JSONObject) {
            JSONObject object = (JSONObject) state;
            java.util.Iterator<String> keys = object.keys();
            while (keys.hasNext()) { String port = keys.next(); add(ports, port, object.opt(port)); }
        } else throw invalid();
        if (!ports.containsKey(0)) throw invalid();
    }
    private static void add(TreeMap<Integer,String> ports, Object rawPort, Object rawValue) {
        if (!(rawPort instanceof String || rawPort instanceof Number)
                || !(rawValue instanceof String || rawValue instanceof Number)) throw invalid();
        String p = String.valueOf(rawPort), value = String.valueOf(rawValue);
        if (!p.matches("[0-9]{1,3}") || !StateNft.safeStateValue(value)) throw invalid();
        int port = Integer.parseInt(p);
        if (port > 255 || ports.put(port, value) != null) throw invalid();
    }
}
