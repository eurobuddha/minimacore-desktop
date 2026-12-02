/*
 * updater.js — minimaCore Desktop learns about its own updates from a one-app store feed.
 *
 * The feed is a single manifest-only JSON (the PandaApps convention: metadata in the feed, binaries on
 * GitHub Releases, sha256 per file), served from the eurobuddha.com store host:
 *   https://eurobuddha.com/pandaapps/minimacore-desktop.json
 *   { "app": "minimaCore Desktop", "version": "0.16.27", "date": "…", "notes": "…",
 *     "platforms": { "mac-arm64": { "file": "https://github.com/eurobuddha/minimacore-desktop/releases/download/v0.16.27/minimaCore-0.16.27-arm64.dmg", "sha256": "…", "size": 154786107 }, "win-x64": {…}, "linux-x64": {…} } }
 * check(): GET the feed (host-pinned, 20 s, never an error to the user), compare with app.getVersion().
 * download(): fetch the platform's file to ~/Downloads, verify sha256 + size, reveal it. No silent install —
 * the user drags the signed DMG (or runs the installer) exactly as for a fresh install.
 *
 * TRANSPORT RULES: https on EVERY hop (a redirect is re-checked, so one 302 can't downgrade the channel to
 * http), and the sha256 is MANDATORY — a feed that omits it makes the update unavailable rather than
 * unverified. Only loopback may use http, for a self-hosted feed on this machine.
 * config.updateFeed overrides the URL for a self-hosted feed.
 */
const { app, shell } = require("electron");
const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("./config");
const flavor = require("./flavor");

// A flavour that does not update itself (main/flavor.js `updates`), and a TEST profile, NEVER read a feed: not at
// start, not when asked, and nothing is downloaded. The feed names the RELEASED app's installer; offered here it
// would be installed by a user who believes it is this app's update. Refused in every entry point of this file.
const OFF = !flavor.updates || flavor.test || !flavor.updateFeed;
const OFF_WHY = flavor.productName + " does not update itself. A newer build is installed by hand.";

// The flavour's OWN feed (main/flavor.js updateFeed, 0.20.34): minimaCore's for the released app, Pandamonium Desktop's
// for that flavour. Never a shared feed: each names only its own app's installers.
const DEFAULT_FEED = flavor.updateFeed || "";
const CHECK_EVERY_MS = 6 * 3600_000;

let status = { checkedAt: 0, available: false, version: "", notes: "", date: "", file: "", sha256: "", size: 0, error: "", downloaded: "" };
let timer = null;

function feedUrl() { const c = config.load(); return (c.updateFeed && String(c.updateFeed).trim()) || DEFAULT_FEED; }
function platformKey() {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return process.platform === "darwin" ? "mac-" + arch : process.platform === "win32" ? "win-" + arch : "linux-" + arch;
}
/** semver-ish compare on the numeric dotted part: 1 if a > b, -1 if a < b, 0 if equal. */
function cmpVersion(a, b) {
  const pa = String(a || "").split(/[.-]/).map(x => parseInt(x, 10)), pb = String(b || "").split(/[.-]/).map(x => parseInt(x, 10));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0, y = Number.isFinite(pb[i]) ? pb[i] : 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
/** https, or http ONLY to loopback (a self-hosted feed on this machine). Anything else is refused. */
function isLoopbackHttp(u) { return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"); }
/** https always; plain http ONLY to loopback, and only when the chain STARTED at a loopback feed (a self-hosted feed on
 *  this machine). 0.20.38: an https feed (or a hop of it) could otherwise 302 the automatic check to
 *  http://127.0.0.1:<a local node's RPC port>/<command> — a GET the node would run, with no user action. */
function schemeOk(u, loopbackOrigin) { return u.protocol === "https:" || (!!loopbackOrigin && isLoopbackHttp(u)); }

// 0.20.40: with a feed that is not loopback, the installer must be an asset of THIS app's GitHub release for the very
// version the feed offers (the released app tags v<ver>, a flavour <flavour id>-v<ver> (Pandamonium: pandamonium-v<ver>)). Before, only the file NAME was checked, so a row
// on https://evil.example/… or under another GitHub owner was offered and downloaded. Every row of the live feed matches.
const RELEASES = "https://github.com/eurobuddha/minimacore-desktop/releases/download/";
const TAG_PREFIX = (flavor.id ? flavor.id + "-v" : "v");
// The asset each platform row names, exactly as the feed writers write it: the released app's scripts/publish-desktop.sh
// (mac) + publish-desktop-platforms.sh (win, linux), a flavour's scripts/publish-pandamonium-feed.sh. A platform with no
// entry here is never offered.
const ASSET_SUFFIX = flavor.id ? { "mac-arm64": "-arm64.dmg", "win-x64": "-x64.exe", "linux-x64": "-x64.AppImage" }
                               : { "mac-arm64": "-arm64-notarized.dmg", "win-x64": "-x64.exe", "linux-x64": "-x64.AppImage" };
const ARTIFACT = flavor.artifact;
// 0.20.41: every download hop on a non-loopback feed goes to exactly these hosts, https, default port (GitHub serves a
// release asset from github.com, then 302s to one of its asset hosts). Checked before each hop connects.
const DOWNLOAD_HOSTS = ["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"];
/** The ONE URL the installer for `version` on platform `key` may have when the feed is not loopback, or "" when there is none. */
function releaseAssetUrl(version, key = platformKey()) {
  const v = String(version || ""), suffix = ASSET_SUFFIX[key];
  if (!suffix || !/^[0-9]+(\.[0-9]+)*$/.test(v)) return "";   // digits and dots only: nothing in it can move the path
  return RELEASES + TAG_PREFIX + v + "/" + ARTIFACT + "-" + v + suffix;
}
/** Where the installer may come from: a loopback feed may name https or loopback http (unchanged); any other feed exactly
 *  releaseAssetUrl(version, key) (0.20.41: was a prefix of the tag path, so any name under the tag passed). */
function fileAllowed(file, loopbackOrigin, version, key = platformKey()) {
  const raw = String(file || "");
  if (loopbackOrigin) { try { return schemeOk(new URL(raw), true); } catch (e) { return false; } }
  const want = releaseAssetUrl(version, key);
  return !!want && raw === want;   // the feed's own string, not a normalised one: "../", "%2e", a query or a fragment never match
}
function downloadHostOk(u) { return u.protocol === "https:" && u.port === "" && !u.username && !u.password && DOWNLOAD_HOSTS.includes(u.hostname); }

function get(url, { timeout = 20000, maxRedirects = 5, loopbackOrigin, maxBytes = 0, githubOnly = false } = {}) {
  return new Promise((resolve, reject) => {
    if (OFF) { reject(new Error(OFF_WHY)); return; }   // the one function every request of this file passes
    const u = new URL(url);
    if (loopbackOrigin === undefined) loopbackOrigin = isLoopbackHttp(u);   // decided ONCE, by the URL we were handed
    // The scheme was checked on the URL we were HANDED; a redirect is a new URL and gets the same check.
    // Without this, one 302 to http:// silently downgraded the whole transfer — and for the feed, which is
    // what tells the app a newer version exists and where to get it, that is the entire update channel.
    if (!schemeOk(u, loopbackOrigin)) { reject(new Error("refusing a non-https update URL: " + u.protocol + "//" + u.hostname)); return; }
    if (githubOnly && !downloadHostOk(u)) { reject(new Error("refusing a download hop that is not a GitHub release host: " + u.host)); return; }
    const mod = u.protocol === "http:" ? http : https;
    const req = mod.get(u, { headers: { "User-Agent": (flavor.id ? String(flavor.productName).replace(/\s+/g, "-") : "minimaCore-Desktop") + "/" + app.getVersion(), Accept: "*/*" }, timeout }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && maxRedirects > 0) {
        res.resume();
        // 0.20.40: a Location that does not parse (e.g. https://exa mple.com/x) threw a TypeError out of this response
        // callback: uncaught in the main process (Electron's error dialog) and check()/download() never settled.
        let next;
        try { next = new URL(res.headers.location, url).toString(); } catch (e) { reject(new Error("bad redirect from the update host")); return; }
        get(next, { timeout, maxRedirects: maxRedirects - 1, loopbackOrigin, maxBytes, githubOnly }).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error("HTTP " + res.statusCode)); }
      const chunks = []; let got = 0;
      res.on("data", c => { got += c.length; if (maxBytes > 0 && got > maxBytes) { req.destroy(new Error("larger than the feed says - refused")); return; } chunks.push(c); });
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

/** Read the feed and remember what it says. Never throws; the reason lands in status.error. */
async function check() {
  if (OFF) { status = Object.assign({}, status, { available: false, file: "", sha256: "", size: 0, error: "" }); return status; }
  try {
    const url = feedUrl();
    const u = new URL(url);
    if (!schemeOk(u, isLoopbackHttp(u))) throw new Error("the update feed must be https");
    const body = JSON.parse((await get(url, { maxBytes: 1024 * 1024 })).toString("utf8"));
    const p = (body.platforms || {})[platformKey()] || {};
    const newer = cmpVersion(body.version, app.getVersion()) > 0;
    // Require the hash HERE too, not just at download time: an update the download step will refuse is not
    // an available update, and offering it would put a dead "Update" button in front of the user.
    const hashed = /^[0-9a-f]{64}$/.test(String(p.sha256 || "").toLowerCase());
    // 0.20.34: the file must be THIS app's installer (its artifact name, main/flavor.js), whatever feed was read: a
    // config.updateFeed pointed at the other app's feed, or the wrong file copied on the server, must never put the
    // other app's installer behind this app's "Update" pill.
    let own = false;
    try { own = !!p.file && path.basename(new URL(String(p.file)).pathname).startsWith(flavor.artifact + "-"); } catch (e) { own = false; }
    if (p.file && !own) {   // cleared, not kept: a stale "available" from an earlier read must not survive this
      status = Object.assign({}, status, { checkedAt: Date.now(), available: false, file: "", sha256: "", size: 0, error: "the update feed names another app's installer: " + String(p.file) });
      return status;
    }
    let fileOk = false; try { fileOk = fileAllowed(p.file, isLoopbackHttp(u), body.version); } catch (e) { fileOk = false; }   // 0.20.38: a row the download would refuse is not offered
    status = { checkedAt: Date.now(), feedLoopback: isLoopbackHttp(u), available: newer && !!p.file && hashed && own && fileOk, version: String(body.version || ""), notes: String(body.notes || ""), date: String(body.date || ""),
               file: String(p.file || ""), sha256: String(p.sha256 || "").toLowerCase(), size: Number(p.size || 0), error: "", downloaded: status.downloaded && status.version === body.version ? status.downloaded : "" };
  } catch (e) {
    status = Object.assign({}, status, { checkedAt: Date.now(), error: (e && e.message) || String(e) });
  }
  return status;
}

/** Download the platform file to ~/Downloads, verify sha256, reveal it. Returns the path. */
async function download() {
  if (OFF) throw new Error(OFF_WHY);
  if (!status.available || !status.file) throw new Error("no update to download");
  const u = new URL(status.file);
  if (!fileAllowed(status.file, !!status.feedLoopback, status.version)) throw new Error("refusing a non-https download");
  // The hash is MANDATORY. `if (status.sha256)` meant a feed that simply omitted it got an unverified
  // installer written to ~/Downloads and revealed for the user to run. On macOS notarization is a second
  // line of defence; the Windows .exe and Linux .AppImage are unsigned, so there is nothing else at all.
  if (!/^[0-9a-f]{64}$/.test(status.sha256)) throw new Error("the feed carries no sha256 for this platform — refusing to download");
  const buf = await get(status.file, { timeout: 15 * 60_000, loopbackOrigin: !!status.feedLoopback, githubOnly: !status.feedLoopback, maxBytes: status.size > 0 ? status.size : 1024 * 1024 * 1024 });
  const got = crypto.createHash("sha256").update(buf).digest("hex");
  if (got !== status.sha256) throw new Error("sha256 mismatch — the download does not match the feed; not saved");
  if (status.size > 0 && buf.length !== status.size) throw new Error("size mismatch — the download does not match the feed; not saved");
  const dir = app.getPath("downloads");
  fs.mkdirSync(dir, { recursive: true });
  const name = path.basename(u.pathname) || (flavor.artifact + "-" + status.version);
  const dest = path.join(dir, name);
  fs.writeFileSync(dest + ".part", buf);
  fs.renameSync(dest + ".part", dest);
  status.downloaded = dest;
  shell.showItemInFolder(dest);   // revealed, not opened: the user installs it like a fresh download
  return dest;
}

function start() {
  if (OFF || timer) return;
  setTimeout(() => check().catch(() => {}), 8000);
  timer = setInterval(() => check().catch(() => {}), CHECK_EVERY_MS);
  if (timer.unref) timer.unref();
}
function current() { return Object.assign({ feed: OFF ? "" : feedUrl(), platform: platformKey(), running: app.getVersion(), off: OFF, offWhy: OFF ? OFF_WHY : "" }, status, OFF ? { available: false } : {}); }

module.exports = { check, download, start, current, cmpVersion, fileAllowed, releaseAssetUrl, DEFAULT_FEED, OFF };
