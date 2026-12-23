/*
 * preload.js — the ONLY bridge between the sandboxed renderer and the main process.
 *
 * Exposes a minimal, explicit API on window.mcd. The renderer can run node commands (routed through the
 * main-process RPC proxy — it never learns the RPC password or the port), read/save config, drive the node
 * lifecycle, and subscribe to status/log pushes. contextIsolation is on; no Node globals leak.
 */
const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Only a genuine OS drop inside this Salon editor grants the isolated preload a one-use file.
let salonDrop = null;
if (typeof window !== "undefined") window.addEventListener("drop", event => {
  salonDrop=null;
  const target=event.target?.closest?.("#salonBody [data-salon-drop]");
  const files=event.dataTransfer?.files;
  if (!event.isTrusted || !target || files?.length!==1) return;
  const path=webUtils.getPathForFile(files[0]);
  if (path) salonDrop={path,slot:target.dataset.salonDrop,until:Date.now()+3000};
},true);
function uploadDroppedSalonFile(wallet,revision,kind,host) {
  const file=salonDrop;
  salonDrop=null;
  if (!file || file.until<Date.now() || !(file.slot===kind || file.slot==="gallery" && ["image","audio","video"].includes(kind)))
    return Promise.reject(Error("Choose one media file."));
  return ipcRenderer.invoke("mcd:salon:droppedFile",wallet,revision,kind,host,file.path);
}

function hostingBridge(appId) {
  const host = "mcd:" + appId + ":hosting:";
  return {
    ...(appId==="atelier" ? {backupWallet:id=>ipcRenderer.invoke(host+"backupWallet",id)} : {nostrIdentity:()=>ipcRenderer.invoke(host+"nostrIdentity")}),
    list: () => ipcRenderer.invoke(host+"list"),
    save: profile => ipcRenderer.invoke(host+"save", profile),
    remove: (id,revision) => ipcRenderer.invoke(host+"remove", id, revision),
    setDefault: id => ipcRenderer.invoke(host+"setDefault", id),
    test: id => ipcRenderer.invoke(host+"test", id),
    putFile: (id,file) => ipcRenderer.invoke(host+"putFile", id, file),
    putSequence: (id,dir,files) => ipcRenderer.invoke(host+"putSequence", id, dir, files)
  };
}

contextBridge.exposeInMainWorld("mcd", {
  atelierStudio: Object.fromEntries(["read","save","upload","uploadAsset","mint","recover"].map(op=>[op,(...args)=>ipcRenderer.invoke("mcd:atelierStudio:"+op,...args)])),
  atlHosts: hostingBridge("atelier"),
  salonUploadDrop: uploadDroppedSalonFile,
  onSalonInbox: fn => {
    const handler=()=>fn();ipcRenderer.on("mcd:salonInbox",handler);
    return ()=>ipcRenderer.removeListener("mcd:salonInbox",handler);
  },
  salon: (op, ...args) => ipcRenderer.invoke("mcd:salon", op, ...args),
  slnHosts: hostingBridge("salon"),
  // node command over RPC → { status, response } (same shape the Android NodeApi consumes)
  cmd: (command) => ipcRenderer.invoke("mcd:cmd", command),
  secretGate: (command, typed) => ipcRenderer.invoke("mcd:secretGate", command, typed),
  cmdKind: (command) => ipcRenderer.invoke("mcd:cmdKind", command),   // { kind, chain, write, shown, secretValues } as the main process reads the text (0.19.237)   // vault / seedrandom: the typed phrase and the system's prompt, for that one command (main/seedgate.js)
  revealSeed: (typed) => ipcRenderer.invoke("mcd:revealSeed", typed),
  firstRunSeed: () => ipcRenderer.invoke("mcd:firstRunSeed"),

  // reliable clipboard write via the MAIN process (the renderer's navigator.clipboard silently rejects when the
  // window isn't focused, leaving stale data on the clipboard while the UI still says "Copied"). Returns true on ok.
  clip: (text) => ipcRenderer.invoke("mcd:clip", text),
  clipSecret: (text) => ipcRenderer.invoke("mcd:clipSecret", text),   // cleared from the clipboard after a minute
  keyMode: () => ipcRenderer.invoke("mcd:keyMode"),
  recordKeyMode: (mode) => ipcRenderer.invoke("mcd:recordKeyMode", mode),
  restoreBackup: (o) => ipcRenderer.invoke("mcd:restoreBackup", o),
  // a backup (.bak) or a MegaMMR file chosen in the system's open dialog: { path, size } or null; the path is only shown and given back
  pickImport: (kind) => ipcRenderer.invoke("mcd:pickImport", kind),
  setupAudit: (seed, mode, migrate) => ipcRenderer.invoke("mcd:setupAudit",seed,mode,migrate),
  setupFloor: (ticket, number) => ipcRenderer.invoke("mcd:setupFloor",ticket,number),
  setupSnapshot: () => ipcRenderer.invoke("mcd:setupSnapshot"),
  setupSnapshotProgress: () => ipcRenderer.invoke("mcd:setupSnapshotProgress"),
  importMegammr: (file) => ipcRenderer.invoke("mcd:importMegammr", file),
  megammrOff: () => ipcRenderer.invoke("mcd:megammrOff"),
  megaKeep: () => ipcRenderer.invoke("mcd:megaKeep"),
  shutdownNotesOk: () => ipcRenderer.invoke("mcd:shutdownNotesOk"),
  megammrFileAge: (file) => ipcRenderer.invoke("mcd:megammrFileAge", file),
  copyRpcPassword: () => ipcRenderer.invoke("mcd:copyRpcPassword"),

  // language: the saved (or the system's) language as a plain string, known before the first screen is drawn; langSet saves a pick
  lang: (() => { try { const c = ipcRenderer.sendSync("mcd:langGet"); return typeof c === "string" ? c : "en"; } catch (e) { return "en"; } })(),
  langSet: (code) => ipcRenderer.invoke("mcd:langSet", code),

  // config
  getConfig: () => ipcRenderer.invoke("mcd:getConfig"),
  saveConfig: (patch) => ipcRenderer.invoke("mcd:saveConfig", patch),
  defaultDataFolder: () => ipcRenderer.invoke("mcd:defaultDataFolder"),
  pickFolder: () => ipcRenderer.invoke("mcd:pickFolder"),

  // node lifecycle
  nodeStatus: () => ipcRenderer.invoke("mcd:nodeStatus"),
  nodeStart: () => ipcRenderer.invoke("mcd:nodeStart"),
  rebuildChain: (host) => ipcRenderer.invoke("mcd:rebuildChain", host),
  nodeStop: (ack) => ipcRenderer.invoke("mcd:nodeStop", ack),
  freezeList: () => ipcRenderer.invoke("mcd:freezeList"),   // the frozen apps' ids (Apps tab)
  freezeSet: (id, on) => ipcRenderer.invoke("mcd:freezeSet", id, on),   // rejects with the reason when the app may not be frozen
  inFlight: (how, action) => ipcRenderer.invoke("mcd:inFlight", how, action),   // what a Shutdown ("shutdown") or a Quit ("quit") would interrupt: { title, message, any }
  nodeRestart: (ack, patch) => ipcRenderer.invoke("mcd:nodeRestart", ack, patch),   // ack: from inFlight, the warning was shown (0.19.268)
  nodeReclaim: (ack) => ipcRenderer.invoke("mcd:nodeReclaim", ack),
  nodeLogs: () => ipcRenderer.invoke("mcd:nodeLogs"),
  logsSave: () => ipcRenderer.invoke("mcd:logsSave"),   // Logs, Save to file: the log files on disk, redacted again in the main process; resolves the path or null
  portmapStatus: () => ipcRenderer.invoke("mcd:portmapStatus"),

  // Parlons account (the Parlons Node hosts it under this node's seed)
  parlonsStatus: () => ipcRenderer.invoke("mcd:parlonsStatus"),
  parlonsOpenExternal: () => ipcRenderer.invoke("mcd:parlonsOpenExternal"),
  setNodeKind: (kind, ack, patch) => ipcRenderer.invoke("mcd:setNodeKind", kind, ack, patch),

  // app updates from the minimaCore store feed
  flavor: () => ipcRenderer.invoke("mcd:flavor"),   // which app this is: { id, name, title, updates, loginItem, basePort }
  updateStatus: () => ipcRenderer.invoke("mcd:updateStatus"),
  updateCheck: () => ipcRenderer.invoke("mcd:updateCheck"),
  updateDownload: () => ipcRenderer.invoke("mcd:updateDownload"),
  onOpenUpdate: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:openUpdate", h); return () => ipcRenderer.removeListener("mcd:openUpdate", h); },
  // jar updater
  checkJarUpdate: () => ipcRenderer.invoke("mcd:checkJarUpdate"),
  applyJarUpdate: (rel) => ipcRenderer.invoke("mcd:applyJarUpdate", rel),

  // token icons (SSRF-guarded main-process fetch → data: URI) — CSP blocks remote fetch in the renderer
  tokenIcon: (url) => ipcRenderer.invoke("mcd:tokenIcon", url),

  // KeyUses reuse audit (host-pinned eurobuddha.com main-process fetch; null if unreachable)
  keyAudit: (publicKey) => ipcRenderer.invoke("mcd:keyAudit", publicKey),   // Web Wallet: one key's on-chain uses, when the send form opens → a whole number, or null when not read
  entropy: (kind, arg) => ipcRenderer.invoke("mcd:entropy", kind, arg),   // Entropy: the node's `random`, or the SHA3 of one roll worked out in main, never by the node (main/entropy.js)
  secureScreen: (on) => ipcRenderer.invoke("mcd:secureScreen", on === true),   // ask the system to keep the window out of screen captures while a seed phrase can be on screen → { on, platform }: what was set, not a promise
  explorer: (kind, arg) => ipcRenderer.invoke("mcd:explorer", kind, arg),   // Minima Explorer: one of seven node reads, built and checked in the main process (main/explorer.js)
  keyUsesAudit: () => ipcRenderer.invoke("mcd:keyUsesAudit"),   // the KeyUses app: the whole audit runs in the main process (main/keyuses.js)
  fc: (op, ...args) => ipcRenderer.invoke("mcd:fc", op, ...args),   // Future Cash Next: one named action of main/futurecash.js (main.js FC_OPS)

  // local transaction-history DB (SQLite; our own source of truth — survives node pruning + restarts)
  histGet: (limit) => ipcRenderer.invoke("mcd:histGet", limit),
  histAdd: (rows) => ipcRenderer.invoke("mcd:histAdd", rows),
  histImport: (rows) => ipcRenderer.invoke("mcd:histImport", rows),
  histClear: () => ipcRenderer.invoke("mcd:histClear"),
  histQuery: (filters) => ipcRenderer.invoke("mcd:histQuery", filters),
  histTokens: () => ipcRenderer.invoke("mcd:histTokens"),
  histStats: () => ipcRenderer.invoke("mcd:histStats"),
  histExplorerPage: (address, page) => ipcRenderer.invoke("mcd:histExplorerPage", address, page),   // 0.20.78: one block.minima.global search page

  // save a CSV via a native save dialog → written path or null
  exportCsv: (text, name) => ipcRenderer.invoke("mcd:exportCsv", text, name),
  // pick a JSON file via a native open dialog → its text, or null (History import)
  importJson: () => ipcRenderer.invoke("mcd:importJson"),

  appVersion: () => ipcRenderer.invoke("mcd:appVersion"),

  // faucet requester (main-process HTTPS GET → { status, message })
  faucet: (address) => ipcRenderer.invoke("mcd:faucet", address),

  // minimaMail (on-chain encrypted messaging; keys stay in main)
  mailInit: () => ipcRenderer.invoke("mcd:mailInit"),
  mailSetName: (n) => ipcRenderer.invoke("mcd:mailSetName", n),
  mailAddressWords: () => ipcRenderer.invoke("mcd:mailAddressWords"),
  mailResolveAddress: value => ipcRenderer.invoke("mcd:mailResolveAddress", value),
  mailResolveDetail: value => ipcRenderer.invoke("mcd:mailResolveDetail", value),
  mailConfirmRecipient: key => ipcRenderer.invoke("mcd:mailConfirmRecipient", key),
  mailPublishNotice: () => ipcRenderer.invoke("mcd:mailPublishNotice"),
  mailPublishAnswer: publish => ipcRenderer.invoke("mcd:mailPublishAnswer", publish),
  mailCheckOwnBeacon: () => ipcRenderer.invoke("mcd:mailCheckOwnBeacon"),
  mailPublishAddress: (key, enabled) => ipcRenderer.invoke("mcd:mailPublishAddress", key, enabled),
  mailSetTheme: theme => ipcRenderer.invoke("mcd:mailSetTheme", theme),
  mailPayOptions: () => ipcRenderer.invoke("mcd:mailPayOptions"),
  mailShare: () => ipcRenderer.invoke("mcd:mailShare"),
  mailThreads: () => ipcRenderer.invoke("mcd:mailThreads"),
  mailReadMessage: (hash, id) => ipcRenderer.invoke("mcd:mailReadMessage", hash, id),
  mailThread: (h) => ipcRenderer.invoke("mcd:mailThread", h),
  mailThreadWith: (peer, subject) => ipcRenderer.invoke("mcd:mailThreadWith", peer, subject),
  mailSend: (to, base) => ipcRenderer.invoke("mcd:mailSend", to, base),
  mailRetry: (hashref, randomid) => ipcRenderer.invoke("mcd:mailRetry", hashref, randomid),
  mailDiscard: (hashref, randomid) => ipcRenderer.invoke("mcd:mailDiscard", hashref, randomid),
  mailCancelWait: (hashref, randomid) => ipcRenderer.invoke("mcd:mailCancelWait", hashref, randomid),
  mailOutbox: () => ipcRenderer.invoke("mcd:mailOutbox"),
  mailSent: () => ipcRenderer.invoke("mcd:mailSent"),
  mailStatus: () => ipcRenderer.invoke("mcd:mailStatus"),
  mailBackfill: () => ipcRenderer.invoke("mcd:mailBackfill"),
  mailPay: (to, payaddr, amount, tokenid, tokenname, memo, subject) => ipcRenderer.invoke("mcd:mailPay", to, payaddr, amount, tokenid, tokenname, memo, subject),
  mailRequestPayaddr: (peer) => ipcRenderer.invoke("mcd:mailRequestPayaddr", peer),
  mailResolvePayaddr: (peer) => ipcRenderer.invoke("mcd:mailResolvePayaddr", peer),
  chatInit: () => ipcRenderer.invoke("mcd:chatInit"),
  chatContacts: () => ipcRenderer.invoke("mcd:chatContacts"),
  chatClearThread: (pk) => ipcRenderer.invoke("mcd:chatClearThread", pk),
  chatDeleteMessage: (id) => ipcRenderer.invoke("mcd:chatDeleteMessage", id),
  chatSendVoice: (to, bytes, mime, secs, wave) => ipcRenderer.invoke("mcd:chatSendVoice", to, bytes, mime, secs, wave),
  chatFileSend: (to) => ipcRenderer.invoke("mcd:chatFileSend", to),
  chatFileOffer: (peer, ref) => ipcRenderer.invoke("mcd:chatFileOffer", peer, ref),
  chatFileRun: (peer, ref, id) => ipcRenderer.invoke("mcd:chatFileRun", peer, ref, id),
  chatFilePause: (id) => ipcRenderer.invoke("mcd:chatFilePause", id),
  chatFileStatus: (id) => ipcRenderer.invoke("mcd:chatFileStatus", id),
  chatFileTransfers: (peer) => ipcRenderer.invoke("mcd:chatFileTransfers", peer),
  chatFileRemove: (id) => ipcRenderer.invoke("mcd:chatFileRemove", id),
  chatFileKeep: (id, on) => ipcRenderer.invoke("mcd:chatFileKeep", id, on),
  chatFileShareAgain: (id) => ipcRenderer.invoke("mcd:chatFileShareAgain", id),
  chatFileSave: (id) => ipcRenderer.invoke("mcd:chatFileSave", id),
  chatIdentity: () => ipcRenderer.invoke("mcd:chatIdentity"),
  chatSetName: (n) => ipcRenderer.invoke("mcd:chatSetName", n),
  chatThreads: () => ipcRenderer.invoke("mcd:chatThreads"),
  chatThread: (pk) => ipcRenderer.invoke("mcd:chatThread", pk),
  chatSend: (to, text) => ipcRenderer.invoke("mcd:chatSend", to, text),
  chatAddContact: (pk, name) => ipcRenderer.invoke("mcd:chatAddContact", pk, name),
  chatRenameContact: (pk, name) => ipcRenderer.invoke("mcd:chatRenameContact", pk, name),
  chatRemoveContact: (pk) => ipcRenderer.invoke("mcd:chatRemoveContact", pk),
  chatStatus: () => ipcRenderer.invoke("mcd:chatStatus"),
  chatMedia: (ref, force) => ipcRenderer.invoke("mcd:chatMedia", ref, force === true),
  chatSendPayment: (to, amount, token) => ipcRenderer.invoke("mcd:chatSendPayment", to, amount, token),
  // has this node found the payment a Mail or Chat message claims? "received" | "unverified" (main/payverify.js; reads only)
  payCheck: (txid, tokenid, amount, msgid) => ipcRenderer.invoke("mcd:payCheck", txid, tokenid, amount, msgid),   // msgid: a txid verifies only its first claiming message (0.19.238)
  chatRequestPayAddr: (to) => ipcRenderer.invoke("mcd:chatRequestPayAddr", to),
  chatPayAddr: (to) => ipcRenderer.invoke("mcd:chatPayAddr", to),
  chatSendImage: (to) => ipcRenderer.invoke("mcd:chatSendImage", to),
  chatExportBackup: (pass) => ipcRenderer.invoke("mcd:chatExportBackup", pass),
  chatOpenBackup: (pass) => ipcRenderer.invoke("mcd:chatOpenBackup", pass),
  chatApplyBackup: () => ipcRenderer.invoke("mcd:chatApplyBackup"),
  mailReceivingAddr: () => ipcRenderer.invoke("mcd:mailReceivingAddr"),
  mailContacts: () => ipcRenderer.invoke("mcd:mailContacts"),
  mailAddContact: (share, name) => ipcRenderer.invoke("mcd:mailAddContact", share, name),
  mailRenameContact: (peer, name) => ipcRenderer.invoke("mcd:mailRenameContact", peer, name),
  mailRemoveContact: (peer) => ipcRenderer.invoke("mcd:mailRemoveContact", peer),
  mailDeleteThread: (hashref) => ipcRenderer.invoke("mcd:mailDeleteThread", hashref),
  mailArchivedThreads: () => ipcRenderer.invoke("mcd:mailArchivedThreads"),
  mailSetArchived: (hashref, on) => ipcRenderer.invoke("mcd:mailSetArchived", hashref, on),
  mailExportBackup: (passphrase) => ipcRenderer.invoke("mcd:mailExportBackup", passphrase),
  mailImportBackup: (passphrase) => ipcRenderer.invoke("mcd:mailImportBackup", passphrase),
  mailScan: () => ipcRenderer.invoke("mcd:mailScan"),
  mailInvalidate: () => ipcRenderer.invoke("mcd:mailInvalidate"),
  onMail: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:mail", h); return () => ipcRenderer.removeListener("mcd:mail", h); },
  onChat: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:chat", h); return () => ipcRenderer.removeListener("mcd:chat", h); },
  onChatFocus: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:chat-focus", h); return () => ipcRenderer.removeListener("mcd:chat-focus", h); },

  // miniMall (shop / studio / orders)
  shopInit: () => ipcRenderer.invoke("mcd:shopInit"),
  shopVendorCard: () => ipcRenderer.invoke("mcd:shopVendorCard"),
  shopMyShops: () => ipcRenderer.invoke("mcd:shopMyShops"),
  shopSave: (cfg) => ipcRenderer.invoke("mcd:shopSave", cfg),
  shopDelete: (shopId) => ipcRenderer.invoke("mcd:shopDelete", shopId),
  shopOrders: () => ipcRenderer.invoke("mcd:shopOrders"),
  shopOrder: (ref) => ipcRenderer.invoke("mcd:shopOrder", ref),
  shopNewCount: () => ipcRenderer.invoke("mcd:shopNewCount"),
  shopPlaceOrder: (shopCfg, items, total, shipping, delivery, note) => ipcRenderer.invoke("mcd:shopPlaceOrder", shopCfg, items, total, shipping, delivery, note),
  shopRetryPay: (ref) => ipcRenderer.invoke("mcd:shopRetryPay", ref),
  shopNotSent: (ref) => ipcRenderer.invoke("mcd:shopNotSent", ref),
  shopScanState: () => ipcRenderer.invoke("mcd:shopScanState"),
  shopScanDismiss: () => ipcRenderer.invoke("mcd:shopScanDismiss"),
  shopAdvance: (ref, status) => ipcRenderer.invoke("mcd:shopAdvance", ref, status),
  shopVendorCheck: (ref) => ipcRenderer.invoke("mcd:shopVendorCheck", ref),
  shopReply: (ref, text) => ipcRenderer.invoke("mcd:shopReply", ref, text),
  shopScan: () => ipcRenderer.invoke("mcd:shopScan"),
  shopInvalidate: () => ipcRenderer.invoke("mcd:shopInvalidate"),
  shopExport: (json, name) => ipcRenderer.invoke("mcd:shopExport", json, name),
  shopImport: () => ipcRenderer.invoke("mcd:shopImport"),
  shopAdded: () => ipcRenderer.invoke("mcd:shopAdded"),
  shopAddShop: (cfg) => ipcRenderer.invoke("mcd:shopAddShop", cfg),
  shopRemoveAdded: (shopId, vendorPublicId) => ipcRenderer.invoke("mcd:shopRemoveAdded", shopId, vendorPublicId),
  shopEnquire: (cfg, text) => ipcRenderer.invoke("mcd:shopEnquire", cfg, text),
  shopNftState: (ref) => ipcRenderer.invoke("mcd:shopNftState", ref),
  shopNftSend: (ref, key) => ipcRenderer.invoke("mcd:shopNftSend", ref, key),
  shopNftNotSent: (ref, key) => ipcRenderer.invoke("mcd:shopNftNotSent", ref, key),
  shopNftWasSent: (ref, key) => ipcRenderer.invoke("mcd:shopNftWasSent", ref, key),
  shopNftRecordFirst: (ref, choose) => ipcRenderer.invoke("mcd:shopNftRecordFirst", ref, choose),
  shopNftAuto: (on) => ipcRenderer.invoke("mcd:shopNftAuto", on),
  shopCsv: () => ipcRenderer.invoke("mcd:shopCsv"),
  onShop: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:shop", h); return () => ipcRenderer.removeListener("mcd:shop", h); },

  // PandaPools (AMM)
  ppPools: () => ipcRenderer.invoke("mcd:ppPools"),
  ppMyPools: () => ipcRenderer.invoke("mcd:ppMyPools"),
  ppActivity: () => ipcRenderer.invoke("mcd:ppActivity"),
  ppStatement: () => ipcRenderer.invoke("mcd:ppStatement"),
  ppConsolidationCheck: () => ipcRenderer.invoke("mcd:ppConsolidationCheck"),
  reserveReleaseAll: () => ipcRenderer.invoke("mcd:reserveReleaseAll"),   // Settings, "Release all holds": { released, kept }
  reserved: () => ipcRenderer.invoke("mcd:reserved"),   // coins held by AtomiX, PandaPools, Dexicon: { coins:[{coinid, owner, why, state…}], funds:[{tokenid, held, free, why}] }
  ppFeed: () => ipcRenderer.invoke("mcd:ppFeed"),
  ppScan: () => ipcRenderer.invoke("mcd:ppScan"),
  ppQuote: (tok, minimaToToken, amount) => ipcRenderer.invoke("mcd:ppQuote", tok, minimaToToken, amount),
  ppPairInfo: (tok) => ipcRenderer.invoke("mcd:ppPairInfo", tok),
  ppAggregate: () => ipcRenderer.invoke("mcd:ppAggregate"),
  ppSwap: (quoteId) => ipcRenderer.invoke("mcd:ppSwap", quoteId),
  ppCreate: (tok, dec, x0, y0) => ipcRenderer.invoke("mcd:ppCreate", tok, dec, x0, y0),
  ppCreatePreview: (dec, x0, y0) => ipcRenderer.invoke("mcd:ppCreatePreview", dec, x0, y0),
  ppMarket: () => ipcRenderer.invoke("mcd:ppMarket"),
  ppCreateAnchor: () => ipcRenderer.invoke("mcd:ppCreateAnchor"),
  ppMarketToken: () => ipcRenderer.invoke("mcd:ppMarketToken"),
  ppDeposit: (addr, addM, addT) => ipcRenderer.invoke("mcd:ppDeposit", addr, addM, addT),
  ppClose: (addr) => ipcRenderer.invoke("mcd:ppClose", addr),
  ppMigrate: (addr, x0, y0) => ipcRenderer.invoke("mcd:ppMigrate", addr, x0, y0),
  ppCollect: () => ipcRenderer.invoke("mcd:ppCollect"),
  ppInvalidate: () => ipcRenderer.invoke("mcd:ppInvalidate"),
  ppBackup: () => ipcRenderer.invoke("mcd:ppBackup"),
  ppRestore: (json) => ipcRenderer.invoke("mcd:ppRestore", json),
  ppRecoverSaved: (addr) => ipcRenderer.invoke("mcd:ppRecoverSaved", addr),
  ppRetirePool: (addr, retired) => ipcRenderer.invoke("mcd:ppRetirePool", addr, retired),
  ppListRetired: () => ipcRenderer.invoke("mcd:ppListRetired"),
  ppPendingCollect: () => ipcRenderer.invoke("mcd:ppPendingCollect"),
  ppArchiveSettings: (url) => ipcRenderer.invoke("mcd:ppArchiveSettings", url),
  ppConfirmSigning: (opk, attested) => ipcRenderer.invoke("mcd:ppConfirmSigning", opk, attested),
  ppSaveBackup: (json) => ipcRenderer.invoke("mcd:ppSaveBackup", json),
  ppCompleteBackupRequired: () => ipcRenderer.invoke("mcd:ppCompleteBackupRequired"),
  ppStatus: () => ipcRenderer.invoke("mcd:ppStatus"),
  ppWhy: () => ipcRenderer.invoke("mcd:ppWhy"),
  ppLoadBackup: (password, extractNode) => ipcRenderer.invoke("mcd:ppLoadBackup", password, extractNode),
  onPandapools: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:pandapools", h); return () => ipcRenderer.removeListener("mcd:pandapools", h); },

  // AtomiX (atomic swaps)
  axStatus: () => ipcRenderer.invoke("mcd:axStatus"),
  axBook: () => ipcRenderer.invoke("mcd:axBook"),
  axQuote: (sell, amount, slip, basic) => ipcRenderer.invoke("mcd:axQuote", sell, amount, slip, basic),
  axSwapPreview: (sell, amount, slip, basic) => ipcRenderer.invoke("mcd:axSwapPreview", sell, amount, slip, basic),
  axSwap: (quoteId) => ipcRenderer.invoke("mcd:axSwap", quoteId),
  axSwaps: () => ipcRenderer.invoke("mcd:axSwaps"),
  axBasicActivity: hidden => ipcRenderer.invoke("mcd:axBasicActivity", hidden),
  axDeclines: () => ipcRenderer.invoke("mcd:axDeclines"),
  axRefundNow: (hash) => ipcRenderer.invoke("mcd:axRefundNow", hash),
  axExportSwaps: () => ipcRenderer.invoke("mcd:axExportSwaps"),
  axInspect: (hash) => ipcRenderer.invoke("mcd:axInspect", hash),
  axMarketHistory: () => ipcRenderer.invoke("mcd:axMarketHistory"),
  axWallet: (fees) => ipcRenderer.invoke("mcd:axWallet", fees),
  axCoins: () => ipcRenderer.invoke("mcd:axCoins"),
  axSendMax: (asset) => ipcRenderer.invoke("mcd:axSendMax", asset),
  axSendReview: (asset, to, amt) => ipcRenderer.invoke("mcd:axSendReview", asset, to, amt),
  axSend: (asset, to, amt, confirmRepeat) => ipcRenderer.invoke("mcd:axSend", asset, to, amt, confirmRepeat),
  axMakerCfg: () => ipcRenderer.invoke("mcd:axMakerCfg"),
  axMakerPreview: (cfg, manual) => ipcRenderer.invoke("mcd:axMakerPreview", cfg, manual),
  axMakerSave: (cfg, manual) => ipcRenderer.invoke("mcd:axMakerSave", cfg, manual),
  axMakerPublish: () => ipcRenderer.invoke("mcd:axMakerPublish"),
  axMakerWithdraw: () => ipcRenderer.invoke("mcd:axMakerWithdraw"),
  axSwitchCurrency: (key, idleOnly) => ipcRenderer.invoke("mcd:axSwitchCurrency", key, idleOnly),
  axOtc: () => ipcRenderer.invoke("mcd:axOtc"),
  axOtcGoLive: (sell, buy) => ipcRenderer.invoke("mcd:axOtcGoLive", sell, buy),
  axOtcWithdraw: () => ipcRenderer.invoke("mcd:axOtcWithdraw"),
  axOtcPropose: (lp, side, amount, price) => ipcRenderer.invoke("mcd:axOtcPropose", lp, side, amount, price),
  axOtcDeal: (ref, action, amount, price, side) => ipcRenderer.invoke("mcd:axOtcDeal", ref, action, amount, price, side),   // accept carries the terms the user confirmed (0.19.234)
  axInvalidate: () => ipcRenderer.invoke("mcd:axInvalidate"),
  onAtomix: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:atomix", h); return () => ipcRenderer.removeListener("mcd:atomix", h); },

  // ETH Wallet (standalone ERC20 wallet on the seed-derived address)
  ewStatus: () => ipcRenderer.invoke("mcd:ewStatus"),
  ewBalances: () => ipcRenderer.invoke("mcd:ewBalances"),
  ewTokens: () => ipcRenderer.invoke("mcd:ewTokens"),
  ewAddToken: (addr) => ipcRenderer.invoke("mcd:ewAddToken", addr),
  ewRemoveToken: (addr) => ipcRenderer.invoke("mcd:ewRemoveToken", addr),
  ewSendMax: (asset) => ipcRenderer.invoke("mcd:ewSendMax", asset),
  ewSendReview: (asset, to, amt) => ipcRenderer.invoke("mcd:ewSendReview", asset, to, amt),
  ewSend: (asset, to, amt, tier, confirmRepeat) => ipcRenderer.invoke("mcd:ewSend", asset, to, amt, tier, confirmRepeat),
  ewExportKey: (typed) => ipcRenderer.invoke("mcd:ewExportKey", typed),   // the typed phrase; the main process checks it and asks the system where it can
  ewSwaps: () => ipcRenderer.invoke("mcd:ewSwaps"),   // AtomiX swaps in flight on this same address: { known, swaps }
  ewSetRpc: (url) => ipcRenderer.invoke("mcd:ewSetRpc", url),
  onEthWallet: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:ethwallet", h); return () => ipcRenderer.removeListener("mcd:ethwallet", h); },

  // Dexicon (room 3, Exchange): read model + the command bridge ({ op: "cmd" | "sql" | "comms", … }, main/dexicon.js)
  dxStatus: () => ipcRenderer.invoke("mcd:dxStatus"),
  dxBasicHistory: () => ipcRenderer.invoke("mcd:dxBasicHistory"),
  dxBook: () => ipcRenderer.invoke("mcd:dxBook"),
  dxMine: () => ipcRenderer.invoke("mcd:dxMine"),
  dxFastCoins: (patch) => ipcRenderer.invoke("mcd:dxFastCoins", patch),
  dxCommand: (a) => ipcRenderer.invoke("mcd:dxCommand", a),
  dxSkipWarning: () => ipcRenderer.invoke("mcd:dxSkipWarning"),
  dxSkipCheck: () => ipcRenderer.invoke("mcd:dxSkipCheck"),
  engineSetAside: (which) => ipcRenderer.invoke("mcd:engineSetAside", which),
  onDexicon: (fn) => { const h = (_e, message) => fn(message); ipcRenderer.on("mcd:dexicon", h); return () => ipcRenderer.removeListener("mcd:dexicon", h); },

  // Vestr (token vesting)
  vestrStatus: () => ipcRenderer.invoke("mcd:vestrStatus"),
  vestrList: () => ipcRenderer.invoke("mcd:vestrList"),
  vestrTokens: () => ipcRenderer.invoke("mcd:vestrTokens"),
  vestrMyAddress: () => ipcRenderer.invoke("mcd:vestrMyAddress"),
  vestrCreate: (opts) => ipcRenderer.invoke("mcd:vestrCreate", opts),
  vestrCollect: (coinid, burn) => ipcRenderer.invoke("mcd:vestrCollect", coinid, burn),
  vestrCalculate: (amount, startMs, endMs, graceHours) => ipcRenderer.invoke("mcd:vestrCalculate", amount, startMs, endMs, graceHours),
  onVestr: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:vestr", h); return () => ipcRenderer.removeListener("mcd:vestr", h); },
  onFutureCash: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:futurecash", h); return () => ipcRenderer.removeListener("mcd:futurecash", h); },

  // Web Wallet (local, megammr-gated). Seed is passed to main for local signing only; never persisted.
  wwMegammr: () => ipcRenderer.invoke("mcd:wwMegammr"),
  wwDerive: (seed) => ipcRenderer.invoke("mcd:wwDerive", seed),
  nftCoins: () => ipcRenderer.invoke("mcd:nftCoins:coins"),
  nftPay: (id, opts) => ipcRenderer.invoke("mcd:nftCoins:pay", id, opts),
  nftDistribute: (id, opts) => ipcRenderer.invoke("mcd:nftCoins:distribute", id, opts),
  nftRecover: (id, job, action, opts) => ipcRenderer.invoke("mcd:nftJobs:recover", id, job, action, opts),
  nftJobs: () => ipcRenderer.invoke("mcd:nftJobs:status"),
  nftMint: (id, opts) => ipcRenderer.invoke("mcd:nftJobs:mint", id, opts),
  nftAirdropStatus: (wallet,token) => ipcRenderer.invoke("mcd:atelierAirdrop:status",wallet,token),
  nftAirdropStart: (wallet,token,mapping) => ipcRenderer.invoke("mcd:atelierAirdrop:start",wallet,token,mapping),
  nftAirdropAction: (wallet,token,id,action) => ipcRenderer.invoke("mcd:atelierAirdrop:action",wallet,token,id,action),
  nftBuryCollection: (id, token, coins) => ipcRenderer.invoke("mcd:nftWallet:buryCollection", id, token, coins),
  atelierArtwork: (action,name,bytes) => ipcRenderer.invoke("mcd:atelier:artwork",action,name,bytes),
  atelierDeparture: (wallet,token,coin) => ipcRenderer.invoke("mcd:atelier:departure",wallet,token,coin),
  atelierStatus: () => ipcRenderer.invoke("mcd:atelier:status"),
  atelierSurvey: (wallet,token) => ipcRenderer.invoke("mcd:atelier:survey",wallet,token),
  atelierEngineLog: (wallet,clear=false) => ipcRenderer.invoke("mcd:atelier:engineLog",wallet,clear),
  atelierGallery: (manual=false) => ipcRenderer.invoke("mcd:atelier:gallery",manual===true),
  atelierLink: (wallet,token,field) => ipcRenderer.invoke("mcd:atelier:link",wallet,token,field),
  atelierRecover: (wallet,job,action,options) => ipcRenderer.invoke("mcd:atelier:recover",wallet,job,action,options),
  atelierBury: (wallet,token,coins) => ipcRenderer.invoke("mcd:atelier:bury",wallet,token,coins),
  atelierTransfer: (coinid,to,wallet) => ipcRenderer.invoke("mcd:atelier:transfer",coinid,to,wallet),
  nftList: () => ipcRenderer.invoke("mcd:nftWallet:list"),
  nftTransfer: (coinid, to, id) => ipcRenderer.invoke("mcd:nftWallet:transfer", coinid, to, id),
  mwPortfolio: id => ipcRenderer.invoke("mcd:minimaWallet:portfolio", id),
  mwHome: id => ipcRenderer.invoke("mcd:minimaWallet:home", id),
  mwReview: (id, request) => ipcRenderer.invoke("mcd:minimaWallet:review", id, request),
  mwExecute: (id, request) => ipcRenderer.invoke("mcd:minimaWallet:execute", id, request),
  mwOpen: (id, index) => ipcRenderer.invoke("mcd:minimaWallet:open", id, index),
  mwReplace: (id, options) => ipcRenderer.invoke("mcd:minimaWallet:replace", id, options),
  mwAudit: (id, index) => ipcRenderer.invoke("mcd:minimaWallet:audit", id, index),
  mwSend: (id, index, payment) => ipcRenderer.invoke("mcd:minimaWallet:send", id, index, payment),
  wwRead: (address) => ipcRenderer.invoke("mcd:wwRead", address),
  wwKeyuses: (address) => ipcRenderer.invoke("mcd:wwKeyuses", address),
  wwAckKeyuses: (address, count) => ipcRenderer.invoke("mcd:wwAckKeyuses", address, count),
  wwSend: (opts) => ipcRenderer.invoke("mcd:wwSend", opts),
  onWebWallet: (fn) => { const h = () => fn(); ipcRenderer.on("mcd:webwallet", h); return () => ipcRenderer.removeListener("mcd:webwallet", h); },

  // pushes
  onStatus: (fn) => { const h = (_e, s) => fn(s); ipcRenderer.on("mcd:status", h); return () => ipcRenderer.removeListener("mcd:status", h); },
  onLog: (fn) => { const h = (_e, l) => fn(l); ipcRenderer.on("mcd:log", h); return () => ipcRenderer.removeListener("mcd:log", h); }
});
