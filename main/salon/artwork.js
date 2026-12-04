"use strict";
const sax = require("sax");

const SVG_PREFIX = "data:image/svg+xml;base64,";
const SVG_NS = "http://www.w3.org/2000/svg";
const reject = () => { throw Error("Invalid SVG artwork."); };

function svgSize(bytes) {
  if (!bytes.length || bytes.length > 1_000_000) return null;
  const head = bytes.subarray(0, 300).toString("utf8").trimStart();
  if (!head.startsWith("<svg") && !head.startsWith("<?xml") && !head.startsWith("<!--")) return null;
  try {
    const xml = new TextDecoder("utf-8", {fatal: true}).decode(bytes);
    const parser = sax.parser(true);
    let root, elements = 0, depth = 0;
    parser.ondoctype = parser.onsgmldeclaration = parser.onerror = reject;
    parser.onprocessinginstruction = pi => { if (pi.name !== "xml" || root) reject(); };
    parser.onopentag = tag => {
      if (++elements > 8000 || ++depth > 64 || /^(?:.*:)?(?:script|foreignObject)$/i.test(tag.name)) reject();
      if (!root) {
        if (tag.name !== "svg" || tag.attributes.xmlns !== SVG_NS) reject();
        root = tag.attributes;
      } else if (depth === 1) reject();
      for (const [name, value] of Object.entries(tag.attributes)) {
        if (/^(?:.*:)?on/i.test(name)) reject();
        if (/^(?:.*:)?href$/i.test(name) && !value.startsWith("#") &&
          !(tag.name === "image" && /^data:image\/(?:jpeg|png|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(value))) reject();
      }
    };
    parser.onclosetag = () => { depth--; };
    parser.write(xml).close();
    if (!root) return null;
    const viewBox = (root.viewBox || "").trim().split(/[\s,]+/).map(Number);
    const length = value => /^\d*\.?\d+(?:px)?$/.test(value) ? parseFloat(value) : 0;
    const width = length(root.width), height = length(root.height);
    let size = width && height ? [width, height] : viewBox.length === 4 ? viewBox.slice(2) : [420, 420];
    if (!size.every(n => Number.isFinite(n) && n > 0)) return null;
    // Keep a natural image size and the source aspect ratio, within Android ImageLoader's full-view bound.
    const scale = Math.min(1, 1800 / Math.max(...size));
    return size.map(n => Math.max(1, Math.round(n * scale)));
  } catch { return null; }
}

function svgResponse(bytes) {
  const size = svgSize(bytes);
  if (!size) return null;
  const [w, h] = size;
  // Browser SVG image mode is also enforced on direct navigation. The only document we serve is this
  // fixed wrapper. User bytes are exclusively the base64 source of its inert image element.
  const body = '<svg xmlns="' + SVG_NS + '" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h +
    '"><image width="100%" height="100%" href="' + SVG_PREFIX + bytes.toString("base64") + '"/></svg>';
  return new Response(body, { headers: {
    "Content-Type": "image/svg+xml",
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=90"
  } });
}

module.exports = {SVG_PREFIX, svgSize, svgResponse};
