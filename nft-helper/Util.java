package com.eurobuddha.nftwallet;

import org.json.JSONObject;

/* The part of the integrated Atelier's Util.java (apks/base @ 1c60c2593325f70cba5089e2ba430925d6ccca3c, sha256
 * 6df1dd1670178c84fe4176dfd4009ac3d0844861c699cf4733bd207e229f6135) that the engine and StateNft use, copied as it is. */
final class Util {
    public static final String MINIMA_TOKENID = "0x00";

    private Util() {}

    public static boolean isValidHexId(String id) {
        return id != null && (MINIMA_TOKENID.equals(id) || id.matches("^0x[0-9a-fA-F]{2,64}$"));
    }

    public static boolean isValidAmount(String amt) {
        return amt != null && amt.matches("^[0-9]+(\\.[0-9]+)?$");
    }

    /** Core balance TokenMeta.asObject, adapted from Minima JSON to org.json. */
    static JSONObject asObject(Object value) {
        if (value == null || value == JSONObject.NULL) return null;
        if (value instanceof JSONObject) return (JSONObject) value;
        String text = value.toString().trim();
        if (text.startsWith("{")) {
            try { return new JSONObject(text); }
            catch (org.json.JSONException ignored) { }
        }
        return null;
    }

    /** Balance metadata or the existing tokens-command envelope used by StateNft. */
    static JSONObject tokenObject(Object value) {
        JSONObject root = asObject(value);
        JSONObject nested = root == null ? null : asObject(root.opt("token"));
        return nested == null ? root : nested;
    }
}
