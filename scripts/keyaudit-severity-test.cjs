/*
 * keyaudit-severity-test.cjs — the Keys panel's reuse verdict (renderer/app.js runKeyAudit), run against stand-ins: no node, no network.
 * 0.18.390: one re-use is enough to forge (a matured FutureCash stake was stolen one block after payout from a leaf re-used
 * once, 2026-12-16), so ANY confirmed re-use is red; a key signed in 2+ blocks is amber, never green.
 * Run: node --test scripts/keyaudit-severity-test.cjs
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const app = fs.readFileSync(path.join(__dirname, "..", "renderer", "app.js"), "utf8");
const start = app.indexOf("\nasync function runKeyAudit(");
assert.ok(start >= 0, "runKeyAudit is in renderer/app.js");
const src = app.slice(start + 1, app.indexOf("\n}", start) + 2);

/** keys: [{ pk, uses, sigs, reused, count }] → { status: { className, textContent }, chips: [{ className, textContent }] } */
async function audit(keys) {
  const chips = keys.map(() => ({ className: "", textContent: "" }));
  const rows = keys.map((k, i) => ({ dataset: { pk: k.pk, uses: String(k.uses) }, querySelector: () => chips[i] }));
  const status = { className: "", textContent: "" };
  const api = {
    keyAudit: async () => ({ keys: keys.map(k => ({ publickey: k.pk, address: "0xA" + k.pk, spend_blocks: k.sigs })) }),
    keyReuse: async () => ({ results: keys.map(k => ({ address: "0xA" + k.pk, reused: !!k.reused, reuse_count: k.count || 0 })) })
  };
  const document = { querySelectorAll: () => rows };
  const el = (id) => (id === "kuAuditStatus" ? status : null);
  const run = new Function("el", "document", "api", "let KU_AUDIT_AT = 0, KU_AUDITING = false; const KU_AUDIT_GAP = 60000;\n" + src + "\nreturn runKeyAudit;")(el, document, api);
  await run(true);
  return { status, chips };
}

test("any confirmed re-use is red, whatever its count (R1)", async () => {
  for (const count of [0, 1, 2, 3, 4, 50]) {
    const r = await audit([{ pk: "0x01", uses: 10, sigs: 3, reused: true, count }, { pk: "0x02", uses: 10, sigs: 1 }]);
    const shown = Math.max(1, count);
    assert.deepEqual(r.chips[0], { className: "ku-verdict ku-v--risk", textContent: "RE-USED ×" + shown }, "count " + count);
    assert.equal(r.status.className, "status status--err");
    assert.ok(r.status.textContent.startsWith("⛔ Key re-use detected — move these funds now (worst case: " + shown + " uses)."), r.status.textContent);
    assert.ok(r.status.textContent.includes("One re-use is enough to forge") && r.status.textContent.includes("public in block-explorer archives"));
    assert.ok(!/pruned|latent|not an immediate loss|reduces? (the|its) security margin/i.test(r.status.textContent));
  }
  assert.ok(!/reuseCount > 3|maxReuse > 3/.test(app), "no re-use threshold is left");
});

test("a key signed in 2+ blocks with no confirmed re-use is amber 'USED ×N', never green; 1 or 0 stays OK (R2)", async () => {
  const r = await audit([{ pk: "0x01", uses: 10, sigs: 2 }, { pk: "0x02", uses: 10, sigs: 1 }, { pk: "0x03", uses: 10, sigs: 0 }]);
  assert.deepEqual(r.chips.map(c => [c.className, c.textContent]),
    [["ku-verdict ku-v--warn", "USED ×2"], ["ku-verdict ku-v--ok", "OK · 1 on-chain"], ["ku-verdict ku-v--ok", "OK · 0 on-chain"]]);
  assert.equal(r.status.className, "status status--warn");
  assert.ok(r.status.textContent.startsWith("⚠ Address signed more than once — not proven safe. Keys here that signed in 2 or more blocks: 1."), r.status.textContent);
  assert.ok(r.status.textContent.includes("nothing before Aug 2024") && r.status.textContent.includes("treat it as re-used"));
  const clean = await audit([{ pk: "0x01", uses: 10, sigs: 1 }]);
  assert.equal(clean.status.className, "status status--ok"); assert.ok(clean.status.textContent.startsWith("✓ No reuse detected."));
});

test("precedence: confirmed re-use (red) > chain ahead of the node counter (red) > 2+ signatures (amber) (R3)", async () => {
  const behind = await audit([{ pk: "0x01", uses: 1, sigs: 3 }, { pk: "0x02", uses: 10, sigs: 4 }]);
  assert.deepEqual(behind.chips.map(c => c.className), ["ku-verdict ku-v--risk", "ku-verdict ku-v--warn"]);
  assert.equal(behind.chips[0].textContent, "AT RISK · chain 3 > node 1");
  assert.equal(behind.status.className, "status status--err"); assert.ok(behind.status.textContent.startsWith("⚠ Some keys are at risk"));
  const both = await audit([{ pk: "0x01", uses: 1, sigs: 3 }, { pk: "0x02", uses: 10, sigs: 4, reused: true, count: 1 }]);
  assert.equal(both.status.className, "status status--err"); assert.ok(both.status.textContent.startsWith("⛔ Key re-use detected"));
});
