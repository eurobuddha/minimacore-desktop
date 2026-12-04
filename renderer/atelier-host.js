/* The opaque atroom frame receives a private MessagePort. It has no wallet or file path API. */
"use strict";
const AtelierArt = (() => {
  const data64 = /^[A-Za-z0-9+/]+={0,2}$/;
  const svgTags = new Set("svg g defs use circle ellipse image line linearGradient radialGradient clipPath path pattern polygon polyline rect stop".split(" "));
  const attrs = new Set("xmlns xmlns:xlink viewBox x y x1 x2 y1 y2 r rx ry cx cy d fill fill-opacity fill-rule height width clip-path clip-rule href xlink:href id offset opacity patternUnits patternTransform points shape-rendering stop-color stop-opacity stroke stroke-dasharray stroke-linecap stroke-linejoin stroke-opacity stroke-width transform transform-origin gradientTransform gradientUnits fx fy preserveAspectRatio".split(" "));
  function base64(value, limit) {
    return typeof value === "string" && value.length > 0 && value.length <= limit && value.length % 4 === 0 && data64.test(value);
  }
  function jpeg(value, limit) {
    return base64(value, limit) && value.startsWith("/9j/") && atob(value).endsWith("\xff\xd9");
  }
  // Accept only art.js drawing primitives. The painted photo pack embeds one local JPEG.
  function drawing(value) {
    if (!base64(value, 16000)) return false;
    const source = atob(value);
    if (!source.startsWith("<svg ") || /[<!][!?]|&/.test(source)) return false;
    const doc = new DOMParser().parseFromString(source, "image/svg+xml");
    if (doc.documentElement.localName !== "svg") return false;
    const elements = Array.from(doc.getElementsByTagName("*"));
    if (elements.length > 2000) return false;
    return elements.every(node => node.namespaceURI === "http://www.w3.org/2000/svg" && svgTags.has(node.tagName) &&
      [...node.attributes].every(attr => {
        const { name, value: v } = attr;
        if (!attrs.has(name)) return false;
        if (name === "xmlns") return v === "http://www.w3.org/2000/svg";
        if (name === "xmlns:xlink") return v === "http://www.w3.org/1999/xlink";
        if (name === "href" || name === "xlink:href") return /^#[\w.-]+$/.test(v) ||
          (node.tagName === "image" && v.startsWith("data:image/jpeg;base64,") && jpeg(v.slice(23), 8600));
        if (["stroke", "fill", "clip-path", "stop-color"].includes(name)) return /^(?:#[0-9A-Fa-f]{3,8}|[a-zA-Z]+|url\(#[\w.-]+\))$/.test(v);
        return /^[\w\s.,+()%-]*$/.test(v);
      }));
  }
  function traits(value) {
    return Array.isArray(value) && value.length <= 20 && value.every(row => row && ["trait_type", "value"].every(key =>
      typeof row[key] === "string" && row[key].length > 0 && row[key].length <= 100 && !/[\u0000-\u001f<>]/.test(row[key])));
  }
  function collection(value) {
    if (!value || !Array.isArray(value.images) || value.images.length < 2 || value.images.length > 20 ||
      !value.traits || typeof value.traits !== "object" || Object.keys(value.traits).length !== value.images.length) return false;
    return value.images.every((image, index) => drawing(image) && traits(value.traits[index + 1])) &&
      (value.icon === "" || jpeg(value.icon, 6000) || (value.icon === value.images[0] && value.icon.length <= 6000));
  }
  function open(host, options = {}) {
    if (!["generative", "photo", "filtr"].includes(options.lane)) throw new Error("Unknown Atelier art room");
    if (typeof options.walletId !== "string" || !/^0x[0-9a-f]{64}$/i.test(options.walletId))
      throw Error("The node wallet changed. Review the action again.");
    const draftKey = "pandamonium.atelier.art.v1." + options.walletId.toLowerCase();
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.title = options.lane === "filtr" ? "FILTR" : "Atelier";
    frame.style.cssText = "display:block;width:100%;height:100%;min-height:480px;border:0";
    frame.src = "atroom://studio/index.html";
    const channel = new MessageChannel();
    let closed = false, saveLink = null, objectUrl = "";
    function clearDownload() {
      if (saveLink) saveLink.remove();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      saveLink = null; objectUrl = "";
    }
    function close() {
      if (closed) return;
      closed = true;
      channel.port1.close(); clearDownload(); frame.remove();
    }
    function prepareDownload(data) {
      const types = { "image/png": "png", "image/jpeg": "jpg", "image/svg+xml": "svg" };
      if (!(data.blob instanceof Blob) || data.blob.size === 0 || data.blob.size > 70 * 1024 * 1024 || !Object.hasOwn(types, data.blob.type)) return;
      const ext = types[data.blob.type];
      void (async () => {
        if (ext === "svg" && (data.blob.size > 12000 || !drawing(btoa(await data.blob.text())))) return;
        const bytes = new Uint8Array(await data.blob.slice(0, 8).arrayBuffer());
        if (ext === "jpg" && (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)) return;
        if (ext === "png" && ![137,80,78,71,13,10,26,10].every((n,i) => bytes[i] === n)) return;
        if (closed) return;
        clearDownload(); objectUrl = URL.createObjectURL(data.blob); saveLink = document.createElement("a");
        const name = typeof data.name === "string" ? data.name.slice(0, 100).replace(/\.[^.]*$/, "").replace(/[^\w-]/g, "_") : "";
        saveLink.href = objectUrl; saveLink.download = (name || "atelier") + "." + ext; saveLink.textContent = saveLink.download;
        host.insertBefore(saveLink, frame); saveLink.focus();
      })().catch(() => {});
    }
    channel.port1.onmessage = ({data}) => {
      if (closed || !data || typeof data !== "object") return;
      switch (data.type) {
        case "close": close(); if (options.onClose) options.onClose(); break;
        case "lane":
          if (data.lane === "photo" && options.onLane) options.onLane("photo");
          break;
        case "draft":
          if (typeof data.json === "string" && data.json.length <= 180000) {
            try { const draft = JSON.parse(data.json); if (draft && typeof draft.seed === "string" && draft.cfgs) localStorage.setItem(draftKey, data.json); } catch {}
          }
          break;
        case "nft": if (jpeg(data.image, 9000) && options.onNft) options.onNft(data.image); break;
        case "collection": if (collection(data.value) && options.onCollection) options.onCollection(data.value); break;
        case "download": prepareDownload(data); break;
      }
    };
    frame.addEventListener("load", () => {
      if (closed) return;
      let draft = ""; try { draft = localStorage.getItem(draftKey) || ""; } catch {}
      frame.contentWindow.postMessage({type: "atelier-open", lane: options.lane, draft: draft.slice(0, 180000),
        language: options.language || window.I18N?.lang() || "en", theme: options.theme || document.documentElement.dataset.theme || "light",
        imageBudget: Number.isSafeInteger(options.imageBudget) ? Math.min(16000, Math.max(0, options.imageBudget)) : 16000}, "*", [channel.port2]);
    }, {once:true});
    host.replaceChildren(frame);
    return { close };
  }
  return { open };
})();
window.AtelierArt = AtelierArt;
