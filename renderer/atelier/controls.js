/* Atelier generative studio — the artBox merge. ES5, matching the family
 * style. art.js draws (18 deterministic SVG style packs), engine.js mints,
 * service.js keeps minting in the background. Loaded after app.js: reuses
 * its $() and toast(); app.js drives artStudioBoot()/artStudioEnter(). */

/* per-style configs live in ART_STUDIO.cfgs; ART_CFG points at the active one */
var ART_STUDIO = { style: "mandala", seed: "atelier-genesis", cfgs: {}, preview: 12 };
var ART_CFG = null;
var ART_SEED = ART_STUDIO.seed;

function artPreviewCount() {
  var n = parseInt(ART_STUDIO.preview, 10) || 12;
  return Math.max(2, Math.min(20, n));
}

function artActivateStyle(styleKey) {
  if (!ART_STYLES[styleKey]) { styleKey = "mandala"; }
  if (ART_STUDIO.style === "photo" && styleKey !== "photo") photoGeneration++;
  ART_STUDIO.style = styleKey;
  if (!ART_STUDIO.cfgs[styleKey]) { ART_STUDIO.cfgs[styleKey] = artDefaultConfig(styleKey); }
  ART_CFG = ART_STUDIO.cfgs[styleKey];
}
artActivateStyle(ART_STUDIO.style);
var ART_MAX_MINT = 20;
var ART_EMBED_BUDGET = 16000; // base64 bytes per item — IMG_BUDGET's on-chain
                              // proof (rides twice per transfer under the 64KB
                              // TxPoW; image-budget-spike 2026-08-05). The 18
                              // generative packs stay test-swept at 8192; the
                              // photo pack uses the headroom.
var ART_REDRAW_TIMER = null;
var ART_PHOTO_MAXRAW = 0;   // photo trace valve; set per-envelope by artSetPhotoValve (0 = pack default)

function artSetStatus(id, msg, cls) {
  var el = $(id);
  el.innerText = msg || "";
  el.className = "modal-status" + (cls ? " " + cls : "");
}

function b64bytes(rawLen) { return Math.ceil(rawLen / 3) * 4; }

/* ---------- style picker ---------- */

var STYLE_THUMBS = {};   // styleKey -> data URI (generated once)

function artStyleThumb(styleKey) {
  if (!STYLE_THUMBS[styleKey]) {
    var item = artGenerate("artbox-style-card", "1",
                           artDefaultConfig(styleKey));
    STYLE_THUMBS[styleKey] = item
      ? "data:image/svg+xml;base64," + btoa(item.svg) : "";
  }
  return STYLE_THUMBS[styleKey];
}

function artRenderStylePicker() {
  var host = $("art-style-picker");
  host.innerHTML = "";
  for (var sk in ART_STYLES) {
    if (!ART_STYLES.hasOwnProperty(sk)) { continue; }
    (function (styleKey) {
      var card = document.createElement("div");
      card.tabIndex = 0;
      card.setAttribute("role", "button");
      card.onkeydown = roomActivateKey;
      card.className = "style-card" +
        (styleKey === ART_STUDIO.style ? " active" : "");
      var img = document.createElement("img");
      img.src = artStyleThumb(styleKey);
      card.appendChild(img);
      var lab = document.createElement("div");
      lab.className = "style-label";
      lab.innerText = ART_STYLES[styleKey].label;
      card.appendChild(lab);
      card.onclick = function () {
        artActivateStyle(styleKey);
        artSaveStudio();
        artRenderStylePicker();
        artRenderSlots();
        artRenderPreview();
      };
      host.appendChild(card);
    })(sk);
  }
}

/* ---------- photo intake (pack: photo — your photo as flat vector art) ----------
 * The picked photo is center-cropped onto a 96x96 canvas, quantized to 8
 * flat colors on-device (photo.js) and handed to artSetPhoto (art.js).
 * Only the cartoon SVG is ever minted; the photo never leaves the page. */

function artPhotoSync() {
  $("photo-section").classList.toggle("hidden", ART_STUDIO.style !== "photo");
  if (!ART_PHOTO_SRC) {
    $("photo-hint").innerText = "+ choose photo";
    $("photo-drop").style.backgroundImage = "";
  }
}

/* ---- AI cartoonizer: AnimeGAN (facepaint.onnx) via onnxruntime wasm.
 * Lazy singleton; any failure falls back to the direct quantize+trace. */

var ART_AI_SESSION = null;
var ART_AI_STATE = "";   // "" | "loading" | "ready" | "failed"

var ART_AI_LOADING = null;
function artAiSession(cb) {
  if (ART_AI_SESSION) { cb(ART_AI_SESSION); return; }
  if (ART_AI_STATE === "failed" || typeof ort === "undefined") { cb(null); return; }
  if (!ART_AI_LOADING) {
    ART_AI_STATE = "loading";
    ART_AI_LOADING = Promise.resolve().then(function () {
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      ort.env.wasm.wasmPaths = new URL("./", document.baseURI).href;
      return fetch("facepaint.onnx");
    }).then(function (response) {
      if (!response.ok) throw new Error("model " + response.status);
      return response.arrayBuffer();
    }).then(function (buffer) {
      return ort.InferenceSession.create(buffer, {executionProviders:["wasm"]});
    }).then(function (session) {
      ART_AI_SESSION = session; ART_AI_STATE = "ready"; return session;
    }).catch(function () {
      ART_AI_STATE = "failed"; return null;
    });
  }
  ART_AI_LOADING.then(cb);
}

/* 512x512 canvas -> cb(cartoonized 512 canvas, or null on any failure) */
function artAiCartoonize(cv512, cb) {
  artAiSession(function (s) {
    if (!s) { cb(null); return; }
    try {
      var d = cv512.getContext("2d").getImageData(0, 0, 512, 512).data;
      var t = new ort.Tensor("float32", photoChw(d, 512), [1, 3, 512, 512]);
      s.run({ input: t }).then(function (res) {
        var rgba = photoRgbaFromChw(res.output.data, 512);
        var oc = document.createElement("canvas");
        oc.width = 512; oc.height = 512;
        oc.getContext("2d").putImageData(new ImageData(rgba, 512, 512), 0, 0);
        cb(oc);
      })["catch"](function () { cb(null); });
    } catch (e) { cb(null); }
  });
}

/* jpeg b64 of the painted canvas within the paint budget — largest rung
 * that fits wins. 7600 b64 chars of paint keeps the whole Painted plate
 * (~10.9K b64 in coin state) inside the 23000 joint transfer budget beside
 * an unsigned ~12K record — the 'Math' lesson, enforced by the engine. */
var ART_PAINT_BUDGET = 8600;  // painted plate ≈9.3K b64 — fits the PROVEN 19500 pair budget beside a light record
function artPaintB64(cv) {
  /* the floor rungs are the guarantee: paprika paintings measured 8.3-9.2K
   * at 208q50 — a ladder that can come back empty silently kills every
   * Painted plate (the vanished-paprika bug, 2026-08-10) */
  var dims = [384, 320, 256, 208, 176, 152, 128];
  var quals = [0.82, 0.72, 0.62, 0.5, 0.42];
  var budget = Math.min(ART_PAINT_BUDGET, Math.max(512, Math.floor((roomPaintBudget() - 1200) * 3 / 4)));
  for (var d = 0; d < dims.length; d++) {
    var oc = document.createElement("canvas");
    oc.width = dims[d]; oc.height = dims[d];
    oc.getContext("2d").drawImage(cv, 0, 0, 512, 512, 0, 0, dims[d], dims[d]);
    for (var q = 0; q < quals.length; q++) {
      var b64 = oc.toDataURL("image/jpeg", quals[q]).split(",")[1];
      if (b64.length <= budget) { return b64; }
    }
  }
  return "";
}

/* the shared intake core: a 512x512 square canvas in, the photo pack
 * loaded (AI cartoonize -> quantize -> paint) — used by the file picker
 * below AND by FILTR's "Send to Photo Cartoon" handoff */
var photoGeneration = 0;
function artPhotoIntake(big) {
  var generation = ++photoGeneration;
  artSetPhoto(null);
  $("handoff").disabled = true;
  $("photo-hint").innerText = "cartoonizing…";
  artAiCartoonize(big, function (toon) {
    if (generation !== photoGeneration) return;
    var src = toon || big;

    var cv = document.createElement("canvas");
    cv.width = 96; cv.height = 96;
    var cx = cv.getContext("2d");
    cx.drawImage(src, 0, 0, 512, 512, 0, 0, 96, 96);
    var data;
    try { data = cx.getImageData(0, 0, 96, 96).data; }
    catch (e) { toast("could not read that image"); artPhotoSync(); return; }
    /* AI paintings are flat — they afford a richer 10-color trace; the
     * painting itself rides along for the Painted finish */
    var model = photoQuantize(data, 96, 96, toon ? 10 : 8);
    if (toon) {
      model.paint = artPaintB64(toon);
      if (!model.paint) {
        toast("painting won't fit on-chain — Painted plates will be vector");
      }
    }
    artSetPhoto(model);
    $("photo-drop").style.backgroundImage =
      "url(\"" + src.toDataURL("image/jpeg", 0.8) + "\")";
    $("photo-hint").innerText = "";
    delete STYLE_THUMBS.photo;   // style card now shows the cartoonized photo
    if (ART_STUDIO.style !== "photo") {
      artActivateStyle("photo");
      artSaveStudio();
    }
    artRenderStylePicker();
    artRenderSlots();
    artRenderPreview();
    toast(toon ? "photo AI-cartoonized on-device" : "AI engine unavailable — direct trace used");
  });
}

$("photo-file").onchange = function () {
  var f = this.files && this.files[0];
  this.value = "";   // re-picking the same file must re-fire
  if (!f) { return; }
  artSetPhoto(null); $("handoff").disabled = true;
  var selection = ++photoGeneration;
  var reader = new FileReader();
  reader.onload = function () {
    var img = new Image();
    img.onload = function () {
      if (selection !== photoGeneration) return;
      var side = Math.min(img.width, img.height);
      var sx = (img.width - side) / 2, sy = (img.height - side) / 2;
      var big = document.createElement("canvas");
      big.width = 512; big.height = 512;
      big.getContext("2d").drawImage(img, sx, sy, side, side, 0, 0, 512, 512);
      artPhotoIntake(big);
    };
    img.onerror = function () { toast("could not load that image"); };
    img.src = reader.result;
  };
  reader.readAsDataURL(f);
};

$("photo-clear").onclick = function () {
  photoGeneration++;
  artSetPhoto(null);
  delete STYLE_THUMBS.photo;
  artPhotoSync();
  artRenderStylePicker();
  artRenderPreview();
};

/* ---------- randomize controls ---------- */

/* random weights for every enabled variant */
function artShuffleRarity() {
  for (var i = 0; i < ART_CFG.slots.length; i++) {
    var vs = ART_CFG.slots[i].variants;
    for (var j = 0; j < vs.length; j++) {
      if (vs[j].on !== false) {
        vs[j].weight = 1 + Math.floor(Math.random() * 99);
      }
    }
  }
  artOnConfigChange();
  toast("rarity shuffled");
}

/* random on/off per slot (always >= 2 enabled) + random weights */
function artShufflePool() {
  for (var i = 0; i < ART_CFG.slots.length; i++) {
    var vs = ART_CFG.slots[i].variants;
    var onIdx = [];
    for (var j = 0; j < vs.length; j++) {
      vs[j].on = Math.random() > 0.35;
      vs[j].weight = 1 + Math.floor(Math.random() * 99);
      if (vs[j].on) { onIdx.push(j); }
    }
    while (onIdx.length < Math.min(2, vs.length)) {
      var pick = Math.floor(Math.random() * vs.length);
      if (vs[pick].on !== true) { vs[pick].on = true; onIdx.push(pick); }
    }
  }
  artOnConfigChange();
  toast("trait pool shuffled");
}

/* ---------- trait pool editor ---------- */

function artSlotEnabledCount(slot) {
  var n = 0;
  for (var i = 0; i < slot.variants.length; i++) {
    if (slot.variants[i].on !== false && slot.variants[i].weight > 0) { n++; }
  }
  return n;
}

function artRenderSlots() {
  var host = $("art-slots");
  host.innerHTML = "";
  for (var i = 0; i < ART_CFG.slots.length; i++) {
    (function (slot) {
      var div = document.createElement("div");
      div.className = "slot";
      var head = document.createElement("div");
      head.className = "slot-head";
      head.innerHTML = "<span class='name'></span><span class='count'></span>" +
                       "<span class='arrow'>&#9662;</span>";
      head.querySelector(".name").innerText = slot.label;
      head.querySelector(".count").innerText =
        artSlotEnabledCount(slot) + "/" + slot.variants.length + " on";
      head.tabIndex = 0; head.setAttribute("role", "button"); head.onkeydown = roomActivateKey;
      head.onclick = function () { div.classList.toggle("open"); };
      div.appendChild(head);

      var body = document.createElement("div");
      body.className = "slot-body";
      var total = 0;
      for (var j = 0; j < slot.variants.length; j++) {
        if (slot.variants[j].on !== false) { total += slot.variants[j].weight; }
      }
      for (var k = 0; k < slot.variants.length; k++) {
        (function (v) {
          var row = document.createElement("div");
          row.className = "variant-row";
          var on = v.on !== false;
          var pct = (on && total > 0) ? Math.round((v.weight / total) * 1000) / 10 : 0;
          row.innerHTML =
            "<label><input type='checkbox'" + (on ? " checked" : "") + "/>" +
            "<span></span></label>" +
            "<input type='range' min='0' max='100' step='1' value='" +
            Math.min(100, v.weight) + "'/>" +
            "<span class='pct'>" + pct + "%</span>";
          row.querySelector("label span").innerText = v.name;
          row.querySelector("input[type=range]").setAttribute("aria-label", slot.label + " · " + v.name);
          row.querySelector("input[type=checkbox]").onchange = function (e) {
            v.on = e.target.checked;
            artOnConfigChange();
          };
          /* slider: weight + % update live while dragging, redraw debounced */
          row.querySelector("input[type=range]").oninput = function (e) {
            v.weight = parseInt(e.target.value, 10) || 0;
            var tot = 0;
            for (var q = 0; q < slot.variants.length; q++) {
              if (slot.variants[q].on !== false) { tot += slot.variants[q].weight; }
            }
            row.querySelector(".pct").innerText = (v.on !== false && tot > 0
              ? Math.round((v.weight / tot) * 1000) / 10 : 0) + "%";
            /* save rides the same debounce as the redraw — keypair.set is a
             * node round-trip, far too heavy for every drag tick */
            if (ART_REDRAW_TIMER) { clearTimeout(ART_REDRAW_TIMER); }
            ART_REDRAW_TIMER = setTimeout(function () {
              artSaveStudio();
              artRenderSlots();
              artRenderPreview();
            }, 320);
          };
          body.appendChild(row);
        })(slot.variants[k]);
      }
      div.appendChild(body);
      host.appendChild(div);
    })(ART_CFG.slots[i]);
  }
  $("art-capacity").innerHTML = "trait space: <b>" +
    artCapacity(ART_CFG).toLocaleString() + "</b> distinct combinations";
  artPhotoSync();
}

function artOnConfigChange() {
  artRenderSlots();
  artSaveStudio();
  if (ART_REDRAW_TIMER) { clearTimeout(ART_REDRAW_TIMER); }
  ART_REDRAW_TIMER = setTimeout(artRenderPreview, 280);
}

$("art-reset-weights").onclick = function () {
  ART_STUDIO.cfgs[ART_STUDIO.style] = artDefaultConfig(ART_STUDIO.style);
  ART_CFG = ART_STUDIO.cfgs[ART_STUDIO.style];
  artOnConfigChange();
  toast("weights reset to defaults");
};

$("art-shuffle-rarity").onclick = artShuffleRarity;
$("art-shuffle-pool").onclick = artShufflePool;

$("art-seed").onchange = function () {
  ART_SEED = $("art-seed").value.trim() || "atelier";
  ART_STUDIO.seed = ART_SEED;
  artSaveStudio();
  artRenderPreview();
};

$("art-reseed").onclick = function () {
  var chars = "abcdefghjkmnpqrstuvwxyz23456789";
  var s = "";
  for (var i = 0; i < 10; i++) {
    s += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  ART_SEED = "atelier-" + s;
  ART_STUDIO.seed = ART_SEED;
  $("art-seed").value = ART_SEED;
  artSaveStudio();
  artRenderPreview();
};

/* ---------- preview grid ---------- */

function artCard(item, titlePrefix) {
  var card = document.createElement("div");
  card.className = "art-card";
  card.tabIndex = 0; card.setAttribute("role", "button"); card.onkeydown = roomActivateKey;
  /* isolated <img> rendering: inline SVGs share the page id namespace, so
   * twelve cards with gradient defs would steal each other's colors */
  var img = document.createElement("img");
  img.src = "data:image/svg+xml;base64," + btoa(item.svg);
  card.appendChild(img);
  var meta = document.createElement("div");
  meta.className = "meta";
  meta.innerHTML = "<span></span><span class='score'></span>";
  meta.children[0].innerText = (titlePrefix || "#") + item.idx +
    " · " + item.bytes + "B";
  meta.children[1].innerText = "r" + item.score;
  card.appendChild(meta);
  card.onclick = function () { artOpenInspector(item); };
  return card;
}
var INSPECTED = null;

function artOpenInspector(item) {
  INSPECTED = item;
  $("art-insp-title").innerText = "Item #" + item.idx;
  $("art-insp-sub").innerText = item.bytes + " bytes raw · " +
    b64bytes(item.bytes) + " bytes on-chain · rarity score " + item.score;
  var src = item.imgSrc ||
            ("data:image/svg+xml;base64," + btoa(item.svg));
  $("art-insp-art").innerHTML = "";
  var big = document.createElement("img");
  big.src = src;
  $("art-insp-art").appendChild(big);
  $("art-insp-dl").style.display = item.svg ? "" : "none";
  var rows = "";
  for (var i = 0; i < item.traits.length; i++) {
    rows += "<tr><td></td><td></td><td></td></tr>";
  }
  var table = $("art-insp-traits");
  table.innerHTML = rows;
  for (var j = 0; j < item.traits.length; j++) {
    var tr = table.rows[j];
    tr.cells[0].innerText = item.traits[j].label;
    tr.cells[1].innerText = item.traits[j].value;
    tr.cells[2].innerText = item.traits[j].pct + "%";
  }
  $("art-insp-backdrop").classList.remove("hidden");
}

$("art-insp-close").onclick = function () {
  $("art-insp-backdrop").classList.add("hidden");
};
$("art-insp-backdrop").onclick = function (e) {
  if (e.target === $("art-insp-backdrop")) {
    $("art-insp-backdrop").classList.add("hidden");
  }
};
$("art-insp-dl").onclick = function () {
  if (!INSPECTED || !INSPECTED.svg) { return; }
  downloadBlob(("00" + INSPECTED.idx).slice(-3) + ".svg",
               INSPECTED.svg, "image/svg+xml");
};

/* rasterize an SVG to a wallet-icon JPEG base64 within the given budget
 * (default ICON_BUDGET): largest size/quality that fits wins */
function svgToIconB64(svg, cb, budget) {
  var target = budget || ICON_BUDGET;
  try {
    /* our SVGs are viewBox-only; WebKit/Firefox need explicit dimensions to
     * rasterize onto a canvas (else: blank icon -> wallet placeholder) */
    svg = svg.replace("<svg ", "<svg width='512' height='512' ");
    var img = new Image();
    img.onload = function () {
      try {
        var tries = [[200, 0.85], [200, 0.7], [160, 0.7], [128, 0.6], [96, 0.55], [72, 0.5]];
        var best = "";
        for (var i = 0; i < tries.length; i++) {
          var cv = document.createElement("canvas");
          cv.width = tries[i][0]; cv.height = tries[i][0];
          var cx = cv.getContext("2d");
          cx.drawImage(img, 0, 0, tries[i][0], tries[i][0]);
          var b64 = cv.toDataURL("image/jpeg", tries[i][1]).split(",")[1];
          best = b64;
          if (b64.length <= target) { cb(b64); return; }
        }
        cb(best);   // smallest attempt even if slightly over
      } catch (e) { cb(""); }
    };
    img.onerror = function () { cb(""); };
    img.src = "data:image/svg+xml;base64," + btoa(svg);
  } catch (e) { cb(""); }
}

var ART_SEALED_PHOTO_SLOTS = { palette: 1, finish: 1, render: 1, mode: 1 };
function artSealedTraits(styleKey, traits) {
  if (styleKey !== "photo") { return traits; }
  var out = [];
  for (var i = 0; i < traits.length; i++) {
    if (ART_SEALED_PHOTO_SLOTS[traits[i].slot]) { out.push(traits[i]); }
  }
  return out;
}
