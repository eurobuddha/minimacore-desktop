"use strict";
// Native Salon and Atelier hosting screens share the same desktop store, transports and masked credential API.
const AtelierHosts = (() => {
  const providers = {
    salon: ["keets", "blossom", "sftp", "webdav", "kubo", "pinata", "github"],
    atelier: ["sftp", "webdav", "kubo", "pinata", "github", "arweave"]
  };
  const names = {keets:"Host on this device", blossom:"Blossom", sftp:"SFTP", webdav:"WebDAV", kubo:"IPFS node", pinata:"Pinata", github:"GitHub", arweave:"Arweave"};
  const secretFields = new Set(["password", "privateKey", "jwt", "token", "jwk"]);
  const multiFields = new Set(["privateKey", "jwk"]);
  const notes = {
    "empty": "No destinations yet. Add one — SFTP uploads straight to your own server.",
    "atelierEmpty": "No destinations yet. Add one and Atelier can upload photos and fill every hosted URL for you.\n\nNo server? Create a free Pinata account, paste the JWT, and your art pins to IPFS with public links.",
    "stored": "•••••• (stored — type to replace)",
    "storedPaste": "•••••• (stored — paste to replace)",
    "atelierKey": "Private key (paste PEM — begins -----BEGIN … PRIVATE KEY-----)",
    "keyHelp": "Paste an OpenSSH/PEM private key (e.g. the contents of ~/.ssh/your_key). Passphrase-protected keys aren't supported yet — use an unencrypted key. This is how your shell already logs in.",
    "passwordHelp": "Tap 👁 to reveal the password and check the on-screen keyboard didn't change it (a single wrong character reads to the server as a failed login).",
    "remoteHelp": "Remote folder and URL prefix must point at the SAME place — the web root. Don't add a subfolder: Atelier creates its own atelier/… path under both. e.g. /var/www/html/ ↔ https://eurobuddha.com/ . First connect asks you to confirm the server's fingerprint.",
    "kubo": "If your kubo RPC uses HTTP Basic authentication, enter the username and password in these fields.",
    "github": "Set-up (once):\n1. Make a PUBLIC repo on github.com (e.g. 'salon'). Owner = your username, Repo = its name.\n2. Settings → Developer settings → Personal access tokens → Fine-grained → Generate. Give it Contents: Read and write on that repo. Paste it as Token (PAT).\n3. Serve via 'raw' works instantly (raw.githubusercontent.com). For 'pages': in the repo Settings → Pages, enable Pages from your branch, then set Pages prefix to https://<owner>.github.io/<repo>/.\nBranch 'main' is fine. Then Save & test.",
    "blossom": "Free public file hosting on the nostr network — no account, no password, no server of your own. Files are signed with a key derived from your Salon messaging identity and stored by content hash, so your page stays viewable in any web browser and every republish gets a fresh URL (Salon re-announces it automatically).\n\nThe default server (blossom.primal.net) accepts your page AND media for free. Media-only servers like blossom.band can't host the page itself. Free servers cap file size (typically tens of MB) — large video/audio belongs on SFTP/IPFS/GitHub.",
    "jwtHint": "eyJ… (free-tier key)",
    "pinata": "No server needed — a free Pinata account pins your art to IPFS with public links.",
    "arweave": "Permanent storage via ArDrive Turbo. Your wallet is your identity; no separate account is needed. Upload costs and free limits depend on the provider. Check or fund your wallet at https://turbo.ar.io. Uploaded files cannot be deleted or overwritten. New URLs may take several minutes to become available.",
    "keets": "Host your public profile and media on this device through Keets. No hosting account needed. Keep your node running and connected for others to view it. Copies held by other users may remain available while you are offline.\n\nViewable in Salon and compatible Keets apps, not ordinary browsers. Photos sent privately are not uploaded here.\n\n24 MB total per profile, including media. Existing external links stay with their current hosts."
};
  function el(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function open(host, options) {
    const salon = options.app === "salon";
    const api = salon ? window.mcd.slnHosts : window.mcd.atlHosts;
    const view = el("section", salon ? "salon-host-screen" : "atelier-host-screen");
    host.replaceChildren(view);
    const status = el("output", "host-status");
    status.setAttribute("aria-live", "polite");
    let page, backAction, sequence = 0, disposed = false, busy = false;
    const message = error => I18N.t(typeof ipcRaw === "function" ? ipcRaw(error) : error.message);
    function button(label, action, style = "") {
      const b = el("button", "host-button " + style, I18N.t(label));
      b.type = "button";
      b.onclick = async () => {
        if (busy || disposed) return;
        busy = true;
        b.disabled = true;
        try { await action(); }
        catch (error) { if (!disposed) status.textContent = message(error); }
        finally { busy = false; b.disabled = false; }
      };
      return b;
    }
    function layout(title, back) {
      backAction = back;
      view.replaceChildren();
      status.textContent = "";
      if (salon) {
        view.innerHTML = window.SalonView.shell(title, "settings", '<div class="host-body"></div>', options);
        page = view.querySelector(".host-body");
        const mast = view.querySelector(".sl-mast");
        const backButton = button("Back", back, "host-back host-system-back");
        backButton.setAttribute("aria-label", I18N.t("Back"));
        backButton.textContent = "‹";
        mast.prepend(backButton);
      } else {
        page = window.AtelierGallery.frame(view, {title:I18N.t(title), back, onManage:options.onManage});
        page.classList.add("host-body");
      }
      page.append(status);
    }
    async function test(id) {
      status.textContent = I18N.t("Testing…");
      const result = await api.test(id);
      if (disposed) return;
      const key = result.ready ? "Keets is ready" : result.verified ? "Uploaded and verified" :
        result.receipt ? "Turbo receipt received" : "Uploaded. Public URL verification is pending.";
      status.textContent = I18N.t(key) + (result.url ? "\n" + result.url : "");
    }
    async function list() {
      const ticket = ++sequence;
      const rows = await api.list();
      if (disposed || ticket !== sequence) return;
      layout("Hosting", options.onClose);
      if (salon) page.append(button("Host on this device · 24 MB", async () => {
        const result = await window.mcd.salon("quickHost", options.walletId, "keets");
        if (disposed || result.cancelled) return;
        await list();
        status.textContent = I18N.t("Keets is ready");
      }, "host-primary"));
      if (!rows.length) {
        const card = el("article", "host-card");
        card.append(el("p", "host-note", I18N.t(salon ? notes.empty : notes.atelierEmpty)));
        page.append(card);
      }
      for (const row of rows) {
        const card = el("article", "host-card");
        const heading = el("div", "host-card-title");
        heading.append(el("strong", "", row.name || I18N.t("(unnamed)")), el("span", "host-badge", row.type));
        if (row.def) heading.append(el("span", "host-badge host-default", I18N.t("Default")));
        const actions = el("div", "host-actions host-list-actions");
        actions.append(button("Test", () => test(row.id)), button("Edit", () => edit(row)), button("Delete", async () => {
          if (!window.confirm(I18N.t("Delete this hosting destination?"))) return;
          await api.remove(row.id, row.revision);
          await list();
        }));
        card.append(heading, actions);
        if (!row.def) card.append(button("Make default", async () => { await api.setDefault(row.id); await list(); }));
        page.append(card);
      }
      page.append(button("Add destination", () => edit(null), "host-primary host-add"));
    }
    function edit(existing) {
      ++sequence;
      let row = existing;
      let kind = row?.type || (salon ? "blossom" : "sftp");
      const drafts = new Map();
      let target;
      layout(row ? "Edit destination" : "Add destination", list);
      const form = el("form", salon ? "host-card host-form" : "host-form");
      page.append(form);
      const name = el("input");
      name.name = "name";
      name.value = row?.name || "";
      name.placeholder = I18N.t(salon ? "my server" : "e.g. my server");
      function labeled(parent, label, input) {
        const wrapper = el("label", "host-field");
        wrapper.append(el("span", "host-label", I18N.t(label)), input);
        parent.append(wrapper);
        return wrapper;
      }
      labeled(form, "Name", name);
      function chips(parent, label, choices, selected, change, locked = false) {
        const group = el("fieldset", "host-choice");
        group.append(el("legend", "", I18N.t(label)));
        const strip = el("div", "host-chips");
        for (const [value, caption] of choices) {
          const b = el("button", "host-chip", I18N.t(caption));
          b.type = "button";
          b.disabled = locked && value !== selected;
          b.setAttribute("aria-pressed", String(value === selected));
          b.onclick = () => {
            if (busy || disposed || b.getAttribute("aria-pressed") === "true") return;
            for (const chip of strip.children) chip.setAttribute("aria-pressed", String(chip === b));
            change(value);
          };
          strip.append(b);
        }
        group.append(strip);
        parent.append(group);
      }
      chips(form, "Type", providers[options.app].map(k => [k, names[k]]), kind, value => {
        kind = value;
        if (salon) view.querySelector(".sl-mast h1").textContent = I18N.t("Edit destination");
        draw();
      }, !!row);
      target = el("div", "host-provider");
      form.append(target);
      function draw() {
        const cfg = row?.[kind] || {};
        if (!drafts.has(kind)) drafts.set(kind, {...cfg});
        const draft = drafts.get(kind);
        target.replaceChildren();
        status.textContent = "";
        const note = key => target.append(el("p", "host-note", I18N.t(key)));
        const cleared = draft.cleared || (draft.cleared = new Set());
        function field(key, label, hint = "") {
          const secret = secretFields.has(key);
          const multi = multiFields.has(key);
          const saved = row?.type === kind && row.savedSecrets?.includes(key);
          const input = el(multi ? "textarea" : "input");
          input.name = key;
          if (multi) input.rows = 4;
          if (secret) {
            input.autocomplete = "off";
            input.spellcheck = false;
            if (!multi) input.type = "password";
          }
          input.value = draft[key] ?? "";
          input.placeholder = saved ? I18N.t(multi ? notes.storedPaste : notes.stored) : I18N.t(hint);
          if (key === "port") input.inputMode = "numeric";
          input.oninput = () => { draft[key] = input.value; };
          const labelNode = labeled(target, label, input);
          if (secret && !multi) {
            const line = el("div", "host-secret");
            labelNode.after(line);
            input.id = "host-field-" + key;
            labelNode.htmlFor = input.id;
            const eye = el("button", "host-eye", "👁");
            eye.type = "button";
            eye.setAttribute("aria-label", I18N.t("Show password"));
            eye.setAttribute("aria-pressed", "false");
            eye.onclick = () => {
              const reveal = input.type === "password";
              const start = input.selectionStart, end = input.selectionEnd;
              input.type = reveal ? "text" : "password";
              input.setSelectionRange(start, end);
              eye.setAttribute("aria-label", I18N.t(reveal ? "Hide password" : "Show password"));
              eye.setAttribute("aria-pressed", String(reveal));
            };
            line.append(input, eye);
          }
          if (saved) {
            const clear = el("input");
            clear.type = "checkbox";
            clear.checked = cleared.has(key);
            clear.onchange = () => {
              if (clear.checked) cleared.add(key); else cleared.delete(key);
              input.disabled = clear.checked;
            };
            input.disabled = clear.checked;
            labeled(target, "Remove saved credential", clear).classList.add("host-check");
          }
          return input;
        }
        function publicValue(parent, label, value) {
          if (!value) return;
          const caption = el("div", "host-copy-label", I18N.t(label));
          const button = el("button", "host-copy", value);
          button.type = "button";
          button.dataset.copy = value;
          button.title = I18N.t("Click to copy");
          parent.append(caption, button);
        }
        switch (kind) {
          case "sftp":
            field("host", "Host", salon ? "31.125.188.214" : "eurobuddha.com");
            field("port", "Port", "22");
            field("user", "User", "root");
            chips(target, "Authentication", [["password","Password"],["key","Private key"]], draft.auth || "password", value => { draft.auth = value; draw(); target.querySelector("[name=" + (value === "key" ? "privateKey" : "password") + "]").focus(); });
            if (draft.auth === "key") {
              field("privateKey", salon ? "Private key (paste PEM)" : notes.atelierKey);
              if (!salon) note(notes.keyHelp);
            } else {
              field("password", "Password", "••••••");
              if (!salon) note(notes.passwordHelp);
            }
            field("remoteRoot", salon ? "Remote root (server dir)" : "Remote folder (web ROOT)", salon ? "/var/www/html/salon" : "/var/www/html/");
            field("urlPrefix", "Public URL prefix", salon ? "http://31.125.188.214/salon/" : "https://eurobuddha.com/");
            if (!salon) note(notes.remoteHelp);
            if (cfg.hostKeyFp) publicValue(target, "SSH host-key fingerprint", cfg.hostKeyFp);
            break;
          case "webdav":
            field("endpoint", salon ? "Write endpoint" : "WebDAV write endpoint", "https://dav.example.com/files/");
            field("user", "User"); field("password", "Password", "••••••");
            field("urlPrefix", "Public URL prefix", "https://example.com/files/");
            break;
          case "kubo": {
            field("apiUrl", "kubo RPC API", "https://api-ipfs.eurobuddha.com");
            field("user", "API user (HTTP Basic — optional)", "ipfs");
            field("password", "API password (HTTP Basic — optional)", "••••••");
            field("gateway", "Public gateway", "https://ipfs.eurobuddha.com");
            note(notes.kubo);
            const pin = el("input");
            pin.type = "checkbox";
            pin.checked = draft.pin !== false;
            pin.onchange = () => { draft.pin = pin.checked; };
            labeled(target, "Pin uploaded content", pin).classList.add("host-check");
            break;
          }
          case "pinata":
            field("jwt", "Pinata JWT", salon ? "••••••" : notes.jwtHint);
            field("gateway", salon ? "Gateway" : "Gateway (optional)", "https://gateway.pinata.cloud");
            if (!salon) note(notes.pinata);
            break;
          case "github":
            if (salon) note(notes.github);
            field("owner", salon ? "Owner (GitHub username)" : "Owner", salon ? "" : "eurobuddha");
            field("repo", salon ? "Repo name" : "Repo", salon ? "salon" : "nft-assets");
            field("branch", "Branch", "main");
            field("token", salon ? "Token (PAT — Contents: read & write)" : "Personal access token", salon ? "••••••" : "ghp_…");
            field("serve", "Serve via (raw / pages)", "raw");
            field("pagesPrefix", salon ? "Pages prefix (only if serve=pages)" : "Pages prefix (if pages)", salon ? "https://you.github.io/salon/" : "https://you.github.io/nft-assets/");
            break;
          case "blossom": {
            note(notes.blossom);
            draft.endpoint ??= "https://blossom.primal.net";
            field("endpoint", "Blossom server", "https://blossom.primal.net");
            const info = el("div", "host-identity");
            info.append(el("h3", "host-kicker", I18N.t("Your nostr identity")));
            target.append(info);
            api.nostrIdentity().then(identity => {
              if (!info.isConnected) return;
              publicValue(info, "public key (hex)", identity.hex);
              publicValue(info, "npub", identity.npub);
            }).catch(error => { if (info.isConnected) info.append(el("p", "host-note", message(error))); });
            break;
          }
          case "keets": {
            note(notes.keets);
            const usage = options.keetsUsage;
            if (Number.isSafeInteger(usage?.bytes)) {
              const mb = usage.bytes / (1024 * 1024);
              const size = mb >= 10 ? String(Math.round(mb)) : (Math.round(mb * 10) / 10).toFixed(1);
              target.append(el("p", "host-note", I18N.t("Profile usage: {size} MB / 24 MB", {size})));
            } else if (usage?.error) note(usage.error);
            break;
          }
          case "arweave":
            note(notes.arweave);
            if (cfg.address) {
              publicValue(target, "Wallet address (tap to copy — fund it here)", cfg.address);
              target.append(button("Back up wallet", async () => {
                if ((await api.backupWallet(row.id)).saved) status.textContent = I18N.t("Wallet backup saved");
              }));
            } else {
              target.append(button("Generate wallet", () => save(false, true), "host-primary"));
            }
            field("jwk", "Arweave wallet (JWK JSON — paste to import)", '{"kty":"RSA","n":"…","e":"AQAB","d":"…"}');
            field("endpoint", "Turbo upload endpoint", "https://upload.ardrive.io");
            field("gateway", "Gateway", "https://arweave.net");
            break;
        }
        const templateBase = salon ? "salon" : "atelier";
        const pathTemplate = row?.pathTemplate || templateBase + "/{collection}/{name}-{ts}{ext}";
        const dirTemplate = row?.dirTemplate || templateBase + "/{collection}-{ts}";
        if (!salon) {
          const advanced = el("details", "host-advanced");
          advanced.append(el("summary", "", I18N.t("File path template")));
          for (const [key, label, fallback] of [["pathTemplate", "File path template", pathTemplate], ["dirTemplate", "Directory template", dirTemplate]]) {
            const control = el("input");
            control.name = key; control.value = draft[key] ?? fallback;
            control.oninput = () => { draft[key] = control.value; };
            labeled(advanced, label, control);
          }
          target.append(advanced);
        }
        async function save(andTest, generate = false) {
          if (!salon && !name.value.trim() && !generate) throw Error("Give the destination a name");
          const {cleared, pathTemplate: filePath, dirTemplate: directoryPath, ...config} = draft;
          // Leave stored secrets in the main process. Omitting a blank input retains the stored value.
          for (const key of secretFields) {
            if (cleared.has(key)) config[key] = "";
            else if (!config[key]) delete config[key];
          }
          if (generate) config.generateWallet = true;
          form.inert = true;
          let saved;
          try { saved = await api.save({id:row?.id, revision:row?.revision, type:kind, name:name.value || (generate ? "Arweave" : kind), [kind]:config,
            pathTemplate:filePath ?? pathTemplate, dirTemplate:directoryPath ?? dirTemplate}); } finally { form.inert = false; }
          if (disposed) return;
          if (!andTest && !generate) { await list(); return; }
          edit(saved);
          if (generate) { status.textContent = I18N.t("Wallet created"); return; }
          const testedForm = page.querySelector("form");
          testedForm.inert = true;
          try { await test(saved.id); }
          finally {
            testedForm.inert = false;
            // The first SFTP verification may pin a key and advance the saved revision.
            if (!disposed) {
              const tested = (await api.list()).find(p => p.id === saved.id);
              if (tested && tested.revision !== saved.revision) {
                const result = status.textContent;
                edit(tested);
                status.textContent = result;
              }
            }
          }
        }
        const actions = el("div", "host-actions");
        const saveButton = button("Save", () => save(false), "host-primary");
        actions.append(saveButton, button("Save & test", () => save(true)));
        target.append(status, actions);
        form.onsubmit = event => { event.preventDefault(); saveButton.click(); };
      }
      draw();
    }
    view.addEventListener("keydown", event => {
      if (!(event.key === "Escape" || (event.altKey && event.key === "ArrowLeft")) || event.defaultPrevented || busy) return;
      event.preventDefault();
      backAction?.();
    });
    list().catch(error => {
      if (disposed) return;
      layout("Hosting", options.onClose);
      status.textContent = message(error);
    });
    return {close() { disposed = true; ++sequence; view.remove(); }};
  }
  return {open};
})();
window.AtelierHosts = AtelierHosts;
