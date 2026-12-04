"use strict";
const $ = id => document.getElementById(id);
let roomPort, roomBudget = 16000, roomPlates, roomLanguage = "en";
var NFT_ART = "", ARTIMAGE_BUDGET = 9000;
const ICON_BUDGET = 6000;
function roomActivateKey(event) {
  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); this.click(); }
}
function tell(type, detail = {}) { if (roomPort) roomPort.postMessage({type, ...detail}); }
function toast(message) { $("notice").textContent = roomText(message, roomLanguage); }
function show() {} // The standalone editor calls these hooks when handing off flattened art.
function studioShow(mode) {
  if (mode === "art") { showLane("photo"); tell("lane", {lane:"photo"}); }
}
function artStudioEnter() {}
function nftArtShow() { tell("nft", {image:NFT_ART}); }
function downloadBlob(name, data, mime) {
  const blob = data instanceof Blob ? data : new Blob([data], {type:mime});
  tell("download", {name, blob}); toast("Choose the download link above the studio");
}
function artSaveStudio() {
  tell("draft", {json:JSON.stringify(ART_STUDIO)});
}
function restoreDraft(json) {
  if (!json || typeof json !== "string" || json.length > 180000) return;
  try {
    const draft = JSON.parse(json);
    if (!draft || typeof draft.seed !== "string" || !Object.hasOwn(ART_STYLES, draft.style)) return;
    ART_STUDIO.seed = draft.seed.slice(0, 128) || "atelier-genesis";
    ART_SEED = ART_STUDIO.seed;
    ART_STUDIO.preview = Math.max(2, Math.min(20, Number(draft.preview) || 12));
    for (const style of Object.keys(ART_STYLES)) {
      const cfg = draft.cfgs?.[style];
      if (!cfg || cfg.style !== style || !Array.isArray(cfg.slots) || cfg.slots.length > 30 ||
        !cfg.slots.every(s => s && typeof s.key === "string" && Array.isArray(s.variants) && s.variants.length <= 100 &&
          s.variants.every(v => v && typeof v.name === "string" && Number.isInteger(v.weight) && v.weight >= 0 && v.weight <= 100))) continue;
      ART_STUDIO.cfgs[style] = artMigrateConfig(cfg);
    }
    artActivateStyle(draft.style);
  } catch {}
}
// The phone previews with a placeholder title. The collection wizard gates the user's final metadata again.
function editionTraits(items) {
  const traits = {};
  for (const item of items) traits[item.idx] = artSealedTraits(ART_STUDIO.style, item.traits)
    .map(trait => ({trait_type:trait.label, value:trait.value}));
  return traits;
}
function plateRoom(items, icon = "") {
  const metadata = {name:"collection-name-placeholder-40chars....", description:"", mode:"embed", size:items.length};
  if (icon) metadata.url = "<artimage>" + icon;
  metadata.traits = editionTraits(items);
  const length = JSON.stringify(metadata).replaceAll("/", "\\/").length;
  return length > 8367 ? 0 : Math.max(0, Math.min(roomBudget, 19500 - 533 - 8400 - length));
}
function roomPaintBudget() {
  const cfg = ART_STUDIO.cfgs.photo || artDefaultConfig("photo");
  const sample = artCollection(ART_SEED, artPreviewCount(), cfg);
  return sample.error ? roomBudget : plateRoom(sample.items);
}
function clearSheet() {
  roomPlates = null;
  $("art-sheet").hidden = true;
  $("handoff").disabled = true;
  $("art-pv-stats").textContent = "";
  $("plate-count").textContent = "";
  $("art-preview-grid").replaceChildren();
}
function artRenderPreview() {
  const count = artPreviewCount();
  ART_PHOTO_MAXRAW = Math.max(1, Math.floor((roomBudget - 8) * 3 / 4));
  let set = artCollection(ART_SEED, count, ART_CFG);
  let budget = set.error ? 0 : plateRoom(set.items);
  if (ART_STUDIO.style === "photo" && !set.error && set.items.some(item => b64bytes(item.bytes) > budget)) {
    ART_PHOTO_MAXRAW = Math.max(1, Math.floor((budget - 8) * 3 / 4));
    set = artCollection(ART_SEED, count, ART_CFG); budget = plateRoom(set.items);
  }
  roomPlates = set;
  $("art-sheet").hidden = !set.items.length;
  $("plate-count").textContent = set.items.length ? set.items.length + " " + roomText("plates", roomLanguage) : "";
  if (set.error) toast(set.error);
  $("art-pv-n").value = count;
  const grid = $("art-preview-grid"); grid.replaceChildren();
  for (const item of set.items) grid.appendChild(artCard(item));
  const needPhoto = ART_STUDIO.style === "photo" && !ART_PHOTO_SRC;
  const largest = Math.max(0, ...set.items.map(item => b64bytes(item.bytes)));
  $("art-pv-stats").textContent = set.error || (needPhoto ? roomText("Choose a photo to use these editions", roomLanguage) :
    (largest > budget ? roomText("Largest plate", roomLanguage) + " " + largest.toLocaleString() + " / " + budget.toLocaleString() + " B" : ""));
  $("handoff").disabled = !!set.error || needPhoto || largest > budget;
}
function handoff() {
  if (!roomPlates || $("handoff").disabled) return;
  const images = roomPlates.items.map(it => btoa(it.svg));
  const items = roomPlates.items, traits = editionTraits(items), largest = Math.max(...images.map(image => image.length));
  const fits = icon => icon.length <= ICON_BUDGET && largest <= plateRoom(items, icon);
  const send = icon => tell("collection", {value:{images, traits, icon:fits(icon) ? icon : ""}});
  if (fits(images[0])) send(images[0]);
  else svgToIconB64(items[0].svg, icon => send(icon.length <= 2000 ? icon : ""), 2000);
}
function showLane(lane) {
  const editor = lane === "filtr";
  $("studio").hidden = editor; $("view-filtr").classList.toggle("hidden", !editor);
  document.body.dataset.lane = lane;
  if (editor) { filtrEnter(); return; }
  if (lane === "photo") artActivateStyle("photo");
  $("art-seed").value = ART_SEED;
  $("art-pv-n").value = artPreviewCount();
  artRenderStylePicker(); artRenderSlots(); clearSheet();
}
function askValue(label, value, apply) {
  const dialog = $("room-input"), field = $("input-value"); $("input-label").textContent = roomText(label, roomLanguage);
  field.value = value; $("input-ok").onclick = () => { dialog.close(); apply(field.value); };
  $("input-cancel").onclick = () => dialog.close(); dialog.showModal(); field.focus(); field.select();
}
function setupFiltrDialogs() {
  // The FILTR donor uses native prompt, which Chromium disables in this sandbox.
  $("filtr-resize").onclick = () => {
    if (!FILTR.full) return;
    askValue("Longest edge in pixels", Math.max(FILTR.full.width, FILTR.full.height), value => {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 64 || n > FILTR_MAX_FULL) return;
      filtrMapBoth(cv => filtrScaled(cv, n));
    });
  };
  $("filtr-overlay").addEventListener("dblclick", event => {
    if (!event.target.closest(".filtr-ann") || !FILTR.ann[FILTR.sel]) return;
    event.stopPropagation();
    const annotation = FILTR.ann[FILTR.sel];
    askValue("Text", annotation.text, text => { annotation.text = text.slice(0, 1000); filtrPush(); filtrDrawAnn(); filtrAnnPanel(); });
  }, true);
}
window.addEventListener("message", event => {
  const msg = event.data;
  if (roomPort || event.source !== window.parent || window.parent === window || !msg || msg.type !== "atelier-open" ||
      !["generative", "photo", "filtr"].includes(msg.lane) || event.ports.length !== 1) return;
  roomPort = event.ports[0]; roomPort.start();
  roomLanguage = ["en", "ru", "uk", "zh"].includes(msg.language) ? msg.language : "en";
  document.documentElement.lang = roomLanguage; document.documentElement.dataset.theme = "light";
  if (Number.isInteger(msg.imageBudget) && msg.imageBudget >= 0 && msg.imageBudget <= 16000) roomBudget = msg.imageBudget;
  restoreDraft(msg.draft); setupFiltrDialogs(); showLane(msg.lane); roomTranslate(roomLanguage);
  if (roomLanguage === "en") {
    const intro = document.querySelector(".native-intro");
    const [first,last] = intro.textContent.split("byte-for-byte");
    const phrase = document.createElement("span");
    phrase.style.whiteSpace = "nowrap";
    phrase.textContent = "byte-for-byte";
    intro.replaceChildren(first, phrase, last);
  }
});
$("art-regen").onclick = artRenderPreview;
$("art-pv-n").oninput = function () { ART_STUDIO.preview = Number(this.value) || 12; artSaveStudio(); clearSheet(); };
$("handoff").onclick = handoff;
