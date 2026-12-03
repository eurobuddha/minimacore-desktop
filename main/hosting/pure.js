// Hosting.java / MiniDapp hosting.js pure helpers. Their shared JSON fixtures run in scripts/hosting-core.test.cjs.
"use strict";

function slug(s) {
  if (s == null) s = "";
  var out = ("" + s).normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (out.length > 40) out = out.substring(0, 40).replace(/-$/, "");
  return out === "" ? "x" : out;
}

function fillTemplate(tpl, tokens) {
  var out = tpl == null ? "" : tpl;
  for (var k in tokens) {
    if (tokens.hasOwnProperty(k)) {
      out = out.split("{" + k + "}").join(tokens[k] == null ? "" : tokens[k]);
    }
  }
  return out;
}

function ts36() { return Math.floor(Date.now() / 1000).toString(36); }
function rand4() { return (0x10000 + Math.floor(Math.random() * 0xFFFF)).toString(16).substring(1); }

function trimSlash(s) {
  if (!s) return "";
  return s.charAt(s.length - 1) === "/" ? s.substring(0, s.length - 1) : s;
}

function cfgOf(p) { return p[p.type] || {}; }

function publicUrl(p, relPathOrCid, isDir) {
  var c = cfgOf(p), type = p.type, tail = isDir ? "/" : "";
  if (type === "kubo" || type === "pinata") {
    var gw = trimSlash(c.gateway || "");
    if (!gw && type === "pinata") gw = "https://gateway.pinata.cloud";
    return gw + "/ipfs/" + relPathOrCid + tail;
  }
  if (type === "github") {
    if (c.serve === "pages") return trimSlash(c.pagesPrefix || "") + "/" + relPathOrCid + tail;
    return "https://raw.githubusercontent.com/" + c.owner + "/" + c.repo
      + "/" + (c.branch || "main") + "/" + relPathOrCid + tail;
  }
  return trimSlash(c.urlPrefix || "") + "/" + relPathOrCid + tail;
}

function parseKuboAdd(ndjson, dirName) {
  if (!ndjson) return "";
  var lines = ndjson.split("\n"), last = "";
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    try {
      var o = JSON.parse(line);
      if (o.Name === dirName) return o.Hash || "";
      if (o.Hash) last = o.Hash;
    } catch (e) { }
  }
  return (dirName == null || dirName === "") ? last : "";
}

function githubContentsBody(bytes, message, branch) {
  return JSON.stringify({message: message || "atelier upload", content: Buffer.from(bytes).toString("base64"), branch: branch || "main"});
}
module.exports = { slug, fillTemplate, ts36, rand4, trimSlash, publicUrl, parseKuboAddResponse: parseKuboAdd, githubContentsBody };
