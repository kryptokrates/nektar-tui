import { esc, formatSats, formatAge } from "./app.js";
import { renderQRCodeSVG } from "./qr.js";

function shortHex(val, lead = 10, tail = 6) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= lead + tail + 3) return s;
  return `${s.slice(0, lead)}...${s.slice(-tail)}`;
}

function metaRow(label, value, opts = {}) {
  const valStr = value === undefined || value === null || value === "" ? "Not set" : String(value);
  const copyVal = opts.copy !== undefined ? String(opts.copy || "") : (value ? String(value) : "");
  const mono = opts.mono !== false;
  return `
    <div class="wal-meta-row">
      <div class="wal-meta-key">${esc(label)}</div>
      <div class="wal-meta-val ${mono ? "mono" : ""}">${opts.html ? opts.html : esc(valStr)}</div>
      <div class="wal-meta-act">
        ${opts.extraBtn || ""}
        ${copyVal ? `<button type="button" class="ghost-btn xs" data-wal-copy="${esc(copyVal)}">Copy</button>` : ""}
      </div>
    </div>`;
}

export function buildSanitizedMetadataSnapshot(w, walletUI, activeSpace) {
  const c = walletUI.connData || {};
  const ck = walletUI.ctxKeyData || null;
  const wireUrl = c.wireUrl || `http://127.0.0.1:${w.network === "testnet" ? 18430 : 18420}/v1/brc100/wire`;
  return {
    network: w.network,
    originator: c.originator || w.originator || "nektar.run",
    handle: {
      claimed: Boolean(w.handle?.claimed),
      acct: w.handle?.acct || "",
      derivedAcct: w.handle?.derivedAcct || "",
      domain: w.handle?.domain || "nektar.run",
      resolveUrl: w.handle?.resolveUrl || "",
      fingerTxId: w.handle?.fingerTxId || "",
      messagebox: w.handle?.messagebox || "",
      pinnedHandle: c.pinnedHandle || "",
    },
    keysAndAddresses: {
      brc100IdentityPub: w.identityPub || "",
      p2pkhFundAddress: w.fundAddress || "",
      bitcoinUri: w.fundAddress ? `bitcoin:${w.fundAddress}` : "",
      borgPrincipalRoot: c.borgPrincipalPub || "",
      spaceContextKey: ck ? { space: ck.space || activeSpace, label: ck.label, protocol: ck.protocol, publicKey: ck.publicKey } : null,
    },
    lightbsvStack: {
      inboundWirewalletUrl: wireUrl,
      externalWallet: c.externalWallet || null,
      desktopDetected: c.desktopDetected || null,
      localBheaderd: c.localBheader || null,
      hasHeaderTracker: Boolean(c.hasHeaderTracker),
      broadcaster: c.broadcaster || "",
      hasChainView: Boolean(c.hasChainView),
      feeRateSatPerKB: Number(c.feeRateSatPerKB || w.feeRateSatPerKB || 100),
      protocols: Array.isArray(c.protocols) ? c.protocols : [],
    },
    accounting: {
      spendableSats: w.balanceSats,
      spendableUtxos: w.utxos,
      internalizedBrc29Sats: w.internalizedSats,
      internalizedBrc29Utxos: w.internalizedCount,
      internalizedLifetimeSats: w.internalizedLifetimeSats,
      internalizedActionCount: w.internalizedActionCount,
      directFundingSats: w.fundingSats,
      directFundingUtxos: w.fundingCount,
      importedLifetimeSats: w.importedLifetimeSats,
      confirmedSats: w.confirmedSats,
      unprovenZeroConfSats: w.unprovenSats,
      maxUnprovenDepth: w.maxUnprovenDepth,
      depthCappedSats: w.depthCappedSats,
      reservedSats: w.reservedSats,
      baskets: {
        defaultSats: w.defaultSats,
        defaultCount: w.defaultCount,
        fuelSats: w.fuelSats,
        fuelCount: w.fuelCount,
        reserveSats: w.reserveSats,
        reserveCount: w.reserveCount,
        customCovenantSats: w.customSats,
        customCovenantCount: w.customCount,
      },
    },
  };
}

function renderMetadataSection(w, walletUI, activeSpace) {
  const c = walletUI.connData || {};
  const ext = c.externalWallet || null;
  const bh = c.localBheader || null;
  const protocols = Array.isArray(c.protocols) ? c.protocols : [];
  const ck = walletUI.ctxKeyData;
  const curSpace = walletUI.ctxSpace || activeSpace || "personal";
  const wireUrl = c.wireUrl || `http://127.0.0.1:${w.network === "testnet" ? 18430 : 18420}/v1/brc100/wire`;
  const h = w.handle || {};
  const idQR = walletUI.showIdentityQR && w.identityPub ? renderQRCodeSVG(w.identityPub, 144) : "";

  const extSummary = ext && ext.configured
    ? `${ext.url} (${ext.transport || "jsonwallet"}, ${ext.reachable ? "connected" : "unreachable"}${ext.height ? `, tip #${ext.height}` : ""})`
    : "No external BRC-100 app linked";
  const headerSummary = bh && bh.active
    ? `Local bheaderd at ${bh.url} (tip #${bh.height})`
    : (c.hasHeaderTracker ? "PoW header quorum armed (multi-source BUMP verification)" : "Local memory header tracker");
  const settleSummary = `${c.broadcaster || "arcade"} · ${Number(c.feeRateSatPerKB || w.feeRateSatPerKB || 100)} sat/kB · chain view ${c.hasChainView ? "connected" : "local"}`;

  return `
    <div class="card wal-surface">
      <div class="wal-sec-head">
        <div>
          <h2 class="wal-h2">Technical metadata</h2>
          <p class="wal-copy">All public keys, bfinger <code>@nektar.run</code> records, LightBSV wire endpoints, BRC-43 derivations, and raw engine counters in one place.</p>
        </div>
        <div class="wal-btn-row">
          <button type="button" class="ghost-btn sm" id="wal-conn-probe-btn" ${walletUI.connLoading ? "disabled" : ""}>${walletUI.connLoading ? "Probing..." : "Refresh probes"}</button>
          <button type="button" class="ghost-btn sm" id="wal-copy-all-meta">Copy metadata JSON</button>
        </div>
      </div>

      <div class="wal-meta-group">
        <h3 class="wal-h3">Identity &amp; @nektar.run (bfinger) addressing</h3>
        ${metaRow("Claimed @nektar.run handle", h.claimed ? h.acct : `Unclaimed (domain ${h.domain || "nektar.run"})`, { copy: h.claimed ? h.acct : "", mono: Boolean(h.claimed) })}
        ${h.derivedAcct ? metaRow("Key-derived bfinger handle", h.derivedAcct) : ""}
        ${h.resolveUrl ? metaRow("bfinger discovery endpoint", h.resolveUrl) : ""}
        ${h.fingerTxId ? metaRow("bfinger carrier txid", h.fingerTxId) : ""}
        ${h.messagebox ? metaRow("bbox messagebox office", h.messagebox) : ""}
        ${c.pinnedHandle ? metaRow("Pinned daemon handle", c.pinnedHandle) : ""}
        ${metaRow("BRC-100 identity public key", w.identityPub || "Offline", {
          copy: w.identityPub,
          extraBtn: w.identityPub ? `<button type="button" class="ghost-btn xs" id="wal-toggle-id-qr">${walletUI.showIdentityQR ? "Hide QR" : "Identity QR"}</button>` : "",
        })}
        ${idQR ? `<div class="wal-inline-qr"><div class="qr-box">${idQR}</div><span class="wal-muted">66-hex compressed secp256k1 BRC-100 identity key for BRC-29 peer payments</span></div>` : ""}
        ${metaRow("P2PKH funding address", w.fundAddress || "Offline", { copy: w.fundAddress })}
        ${metaRow("Bitcoin payment URI", w.fundAddress ? `bitcoin:${w.fundAddress}` : "Offline", { copy: w.fundAddress ? `bitcoin:${w.fundAddress}` : "" })}
        ${c.borgPrincipalPub ? metaRow("Borg v2 principal root (borg/principal/default)", c.borgPrincipalPub) : ""}
      </div>

      <div class="wal-meta-group">
        <div class="wal-sec-head wal-sec-head-compact">
          <div>
            <h3 class="wal-h3">Unlinkable per-Space context keys (bcommon/contextkey)</h3>
            <p class="wal-muted">Deterministic HMAC-derived secp256k1 public keys under <code>[2, "bstack context key"]</code> so Spaces cannot be correlated on-chain.</p>
          </div>
          <form id="wal-ctx-form" class="inline-form">
            <input id="wal-ctx-space" class="text-input mono" style="width:200px" type="text" value="${esc(curSpace)}" placeholder="personal or project/nektar">
            <button type="submit" class="ghost-btn sm">Derive key</button>
          </form>
        </div>
        ${ck ? `
          ${metaRow("Context path & protocol", `${ck.label} · ${ck.protocol}`, { copy: ck.label })}
          ${metaRow(`Derived public key (${ck.space || curSpace})`, ck.publicKey)}
        ` : `<div class="wal-muted">Deriving context key for ${esc(curSpace)}...</div>`}
      </div>

      <div class="wal-meta-group">
        <h3 class="wal-h3">LightBSV wire &amp; network stack</h3>
        ${metaRow(`Inbound wirewallet.Serve URL (originator ${c.originator || w.originator})`, wireUrl)}
        ${metaRow("External BRC-100 bridge", extSummary, { copy: ext?.configured ? ext.url : "", mono: Boolean(ext?.configured) })}
        ${ext?.identityPub ? metaRow("Connected BRC-100 peer identity key", ext.identityPub) : ""}
        ${metaRow("PoW header verification (bheader)", headerSummary, { copy: bh?.url || "", mono: false })}
        ${metaRow("Settlement & fee policy (feepolicy · nodeapi)", settleSummary, { copy: "", mono: false })}
        ${protocols.map((p) => metaRow(
          `${p.name}${p.basket ? ` (${p.basket})` : ""}`,
          `[${Number(p.securityLevel || 0)}, "${p.protocol}"] · ${p.purpose || ""}`,
          { copy: p.protocol, mono: false },
        )).join("")}
      </div>

      <div class="wal-meta-group">
        <h3 class="wal-h3">Raw accounting &amp; basket telemetry</h3>
        ${metaRow("Spendable balance", `${formatSats(w.balanceSats)} across ${w.utxos} UTXO(s)`, { copy: String(w.balanceSats), mono: false })}
        ${metaRow("Internalized BRC-29 peer coins", `${formatSats(w.internalizedSats)} (${w.internalizedCount} unspent) · Lifetime ${formatSats(w.internalizedLifetimeSats)} (${w.internalizedActionCount} actions)`, { copy: String(w.internalizedSats), mono: false })}
        ${metaRow("Direct P2PKH funding coins", `${formatSats(w.fundingSats)} (${w.fundingCount} unspent) · Lifetime imported ${formatSats(w.importedLifetimeSats)}`, { copy: String(w.fundingSats), mono: false })}
        ${metaRow("Confirmation maturity", `${formatSats(w.confirmedSats)} confirmed · ${formatSats(w.unprovenSats)} 0-conf (max depth ${w.maxUnprovenDepth}${w.depthCappedSats > 0 ? `, ${formatSats(w.depthCappedSats)} depth-capped` : ""})`, { copy: "", mono: false })}
        ${metaRow("Basket distribution", `Default ${formatSats(w.defaultSats)} (${w.defaultCount}) · Fuel ${formatSats(w.fuelSats)} (${w.fuelCount}) · Reserve ${formatSats(w.reserveSats)} (${w.reserveCount}) · Locked covenants ${formatSats(w.customSats)} (${w.customCount}) · Reserved ${formatSats(w.reservedSats)}`, { copy: "", mono: false })}
      </div>
    </div>`;
}

function renderPoolAndBridgesSection(w, walletUI) {
  const c = walletUI.connData || {};
  const ext = c.externalWallet || null;
  const baskets = (walletUI.basketsData && walletUI.basketsData.baskets) || [];
  const utxos = (walletUI.utxosData && walletUI.utxosData.utxos) || [];
  const utxoTotal = Number((walletUI.utxosData && walletUI.utxosData.total) || utxos.length);
  const pv = walletUI.lastSweepPreview;
  const swDone = walletUI.lastSweepBroadcast;
  const basketChoices = [
    ["all", "All baskets"],
    ["default", "default"],
    ["nektar fund", "nektar fund"],
    ["fuel", "fuel"],
    ["reserve", "reserve"],
    ["nektar anchors", "nektar anchors"],
    ["nektar carriers", "nektar carriers"],
    ["nektar escrows", "nektar escrows"],
    ["nektar vaults", "nektar vaults"],
  ];

  return `
    <div class="card wal-surface">
      <div class="wal-sec-head">
        <div>
          <h2 class="wal-h2">Custom BRC-100 wallet bridge</h2>
          <p class="wal-copy">Connect BSV Desktop (<code>json+http://127.0.0.1:3321</code>), a local LightBSV <code>wirewallet</code>, or a pinned-TLS <code>auth+https://</code> <code>walletgate</code> (` + "`walletfund.Pay`" + ` and ` + "`walletfund.Remit`" + `).</p>
        </div>
        ${ext && ext.configured ? `<button type="button" class="ghost-btn danger-subtle sm" id="wal-conn-disconnect">Disconnect</button>` : ""}
      </div>

      <form id="wal-conn-form" class="form-stack">
        <div class="seg-control" style="align-self:flex-start">
          <button type="button" class="seg-btn ${walletUI.connURL === "json+http://127.0.0.1:3321" ? "active" : ""}" data-wal-preset="json+http://127.0.0.1:3321">BSV Desktop (:3321)</button>
          <button type="button" class="seg-btn ${walletUI.connURL === "http://127.0.0.1:3301" ? "active" : ""}" data-wal-preset="http://127.0.0.1:3301">Local WireWallet (:3301)</button>
          <button type="button" class="seg-btn ${walletUI.connURL.startsWith("auth+https://") ? "active" : ""}" data-wal-preset="auth+https://gate.example:8443/?identity=&key=#">Remote WalletGate</button>
        </div>
        <div class="inline-form" style="flex-wrap:wrap">
          <input id="wal-conn-url" class="text-input mono" style="flex:1;min-width:240px" type="text" value="${esc(walletUI.connURL)}" placeholder="json+http://127.0.0.1:3321 or auth+https://host:port/?identity=...&key=...#pin">
          <button type="submit" class="primary-btn sm" ${walletUI.busy ? "disabled" : ""}>Connect bridge</button>
        </div>
      </form>

      <div class="wal-divider"></div>

      <div class="mid-grid">
        <form id="wal-topup-form" class="form-stack">
          <h3 class="wal-h3">Top up from connected app (walletfund.Pay)</h3>
          <div class="mid-grid">
            <div>
              <label class="field-label" for="wal-topup-sats">Amount (sats)</label>
              <input id="wal-topup-sats" class="text-input mono" type="number" min="1" required value="${esc(walletUI.topupSats)}" placeholder="10000">
            </div>
            <div>
              <label class="field-label" for="wal-topup-desc">Note</label>
              <input id="wal-topup-desc" class="text-input" type="text" value="${esc(walletUI.topupDesc)}" placeholder="Fund Nektar pool">
            </div>
          </div>
          <div><button type="submit" class="ghost-btn sm" ${walletUI.busy ? "disabled" : ""}>Request top-up</button></div>
        </form>

        <form id="wal-withdraw-form" class="form-stack">
          <h3 class="wal-h3">Withdraw &amp; remit to connected app (walletfund.Remit)</h3>
          <div class="mid-grid">
            <div>
              <label class="field-label" for="wal-wd-sats">Amount (sats)</label>
              <input id="wal-wd-sats" class="text-input mono" type="number" min="1" required value="${esc(walletUI.withdrawSats)}" placeholder="5000">
            </div>
            <div>
              <label class="field-label" for="wal-wd-desc">Note</label>
              <input id="wal-wd-desc" class="text-input" type="text" value="${esc(walletUI.withdrawDesc)}" placeholder="Return sats to app">
            </div>
          </div>
          <div><button type="submit" class="ghost-btn sm" ${walletUI.busy || w.killSwitch ? "disabled" : ""}>Withdraw &amp; remit</button></div>
        </form>
      </div>
    </div>

    <div class="mid-grid">
      <div class="card wal-surface">
        <h2 class="wal-h2">Sweep &amp; UTXO pool maintenance</h2>
        <p class="wal-copy">Preview full-balance sweeps without broadcasting, consolidate small change, or pre-warm parallel 2,000-sat fuel coins.</p>

        <form id="wal-sweep-form" class="form-stack">
          <div>
            <label class="field-label" for="wal-sweep-to">Sweep destination (@nektar.run handle, address, or 66-hex key)</label>
            <input id="wal-sweep-to" class="text-input mono" type="text" required value="${esc(walletUI.sweepTo)}" placeholder="alice@nektar.run or Bitcoin address">
          </div>
          <label class="wal-check-line">
            <input id="wal-sweep-carriers" type="checkbox" ${walletUI.sweepIncludeCarriers ? "checked" : ""}>
            <span>Include net-positive carrier funding slots (&gt;20 sats)</span>
          </label>
          <label class="wal-check-line">
            <input id="wal-sweep-revoke" type="checkbox" ${walletUI.sweepRevokeCarriers ? "checked" : ""}>
            <span>Also spend 1-sat overlay announcement carriers (revokes live announcements)</span>
          </label>
          <div class="wal-btn-row">
            <button type="button" class="ghost-btn sm" id="wal-sweep-preview-btn" ${walletUI.busy ? "disabled" : ""}>Dry-run preview</button>
            <button type="submit" class="primary-btn sm" ${walletUI.busy || w.killSwitch ? "disabled" : ""}>Broadcast sweep</button>
          </div>
        </form>
        ${pv ? `<div class="wal-status-note">Dry-run: sweeps <strong>${esc(formatSats(pv.sweptSats))}</strong> across ${Number(pv.inputsSwept || 0)} input(s) in ${Number(pv.chunkCount || 0)} tx(s) · fee ${esc(formatSats(pv.totalFeeSats))} · protected covenants ${esc(formatSats(pv.lockedCovenantSats || 0))}</div>` : ""}
        ${swDone ? `<div class="wal-status-note is-ok">Sweep broadcasted: ${esc(formatSats(swDone.sweptSats))} (${esc((swDone.txids || []).join(", "))})</div>` : ""}

        <div class="wal-divider"></div>

        <form id="wal-consolidate-form" class="inline-form" style="flex-wrap:wrap;justify-content:space-between">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="wal-muted">Merge coins below</span>
            <input id="wal-cons-below" class="text-input mono" style="width:96px" type="number" min="21" value="${esc(walletUI.consolidateBelow)}">
            <span class="wal-muted">sats (max</span>
            <input id="wal-cons-max" class="text-input mono" style="width:76px" type="number" min="2" max="500" value="${esc(walletUI.consolidateMaxInputs)}">
            <span class="wal-muted">inputs)</span>
          </div>
          <button type="submit" class="ghost-btn sm" ${walletUI.busy || w.killSwitch ? "disabled" : ""}>Consolidate</button>
        </form>

        <form id="wal-fuel-form" class="inline-form" style="flex-wrap:wrap;justify-content:space-between">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="wal-muted">Target</span>
            <input id="wal-fuel-target" class="text-input mono" style="width:76px" type="number" min="1" max="512" value="${esc(walletUI.fuelTarget)}">
            <span class="wal-muted">fuel coins of</span>
            <input id="wal-fuel-sats" class="text-input mono" style="width:92px" type="number" min="500" value="${esc(walletUI.fuelSats)}">
            <span class="wal-muted">sats</span>
          </div>
          <button type="submit" class="ghost-btn sm" ${walletUI.busy || w.killSwitch ? "disabled" : ""}>Pre-warm fuel</button>
        </form>
      </div>

      <div class="card wal-surface">
        <h2 class="wal-h2">Manual raw BEEF &amp; tax ledger export</h2>
        <p class="wal-copy">Import raw AtomicBEEF hex with explicit BRC-29 derivation nonces, or export filtered accounting history.</p>

        <form id="wal-import-form" class="form-stack">
          <textarea id="wal-import-text" class="textarea-input mono" style="min-height:72px" placeholder="Paste nektar-brc29-payment/v1 JSON, AtomicBEEF hex, or 64-hex txid...">${esc(walletUI.importInput)}</textarea>
          <div class="mid-grid">
            <div>
              <label class="field-label" for="wal-imp-prefix">BRC-29 derivation prefix</label>
              <input id="wal-imp-prefix" class="text-input mono" type="text" value="${esc(walletUI.impPrefix)}" placeholder="base64 prefix">
            </div>
            <div>
              <label class="field-label" for="wal-imp-suffix">BRC-29 derivation suffix</label>
              <input id="wal-imp-suffix" class="text-input mono" type="text" value="${esc(walletUI.impSuffix)}" placeholder="base64 suffix">
            </div>
          </div>
          <div class="mid-grid">
            <div>
              <label class="field-label" for="wal-imp-sender">Sender identity key (66-hex)</label>
              <input id="wal-imp-sender" class="text-input mono" type="text" value="${esc(walletUI.impSender)}" placeholder="02... / 03...">
            </div>
            <div>
              <label class="field-label" for="wal-imp-vout">Output index (vout)</label>
              <input id="wal-imp-vout" class="text-input mono" type="number" min="0" value="${esc(walletUI.impVout || "0")}">
            </div>
          </div>
          <input id="wal-imp-desc" class="text-input" type="text" value="${esc(walletUI.impDesc)}" placeholder="Optional import description">
          <div><button type="submit" class="ghost-btn sm" ${walletUI.busy ? "disabled" : ""}>Import raw payload</button></div>
        </form>

        <div class="wal-divider"></div>

        <h3 class="wal-h3">Filtered tax &amp; Space anchor ledger</h3>
        <div class="wal-ledger-grid">
          <div>
            <label class="field-label" for="wal-led-dir">Direction</label>
            <select id="wal-led-dir" class="select-input">
              <option value="all" ${walletUI.ledgerDirection === "all" ? "selected" : ""}>All</option>
              <option value="in" ${walletUI.ledgerDirection === "in" ? "selected" : ""}>Incoming</option>
              <option value="out" ${walletUI.ledgerDirection === "out" ? "selected" : ""}>Outgoing</option>
              <option value="self" ${walletUI.ledgerDirection === "self" ? "selected" : ""}>Anchors / self</option>
            </select>
          </div>
          <div>
            <label class="field-label" for="wal-led-since">Since</label>
            <input id="wal-led-since" class="text-input mono" type="date" value="${esc(walletUI.ledgerSince)}">
          </div>
          <div>
            <label class="field-label" for="wal-led-until">Until</label>
            <input id="wal-led-until" class="text-input mono" type="date" value="${esc(walletUI.ledgerUntil)}">
          </div>
          <div>
            <label class="field-label" for="wal-led-fiat">USD / BSV rate</label>
            <input id="wal-led-fiat" class="text-input mono" type="number" min="0" step="0.01" value="${esc(walletUI.ledgerFiatRate)}" placeholder="55.00">
          </div>
        </div>
        <div class="wal-btn-row">
          <button type="button" class="ghost-btn sm" data-wal-ledger="json">Export JSON</button>
          <button type="button" class="primary-btn sm" data-wal-ledger="csv">Export CSV</button>
        </div>
      </div>
    </div>

    <div class="card wal-surface">
      <div class="wal-sec-head">
        <div>
          <h2 class="wal-h2">Unspent outputs (${utxoTotal}) &amp; stateful asset baskets (${baskets.length})</h2>
          <p class="wal-copy">Inspect individual BRC-29 internalized coins, P2PKH funding outputs, and protected covenant baskets.</p>
        </div>
        <div class="wal-btn-row">
          <select id="wal-basket-sel" class="select-input" style="width:auto;min-width:150px">
            ${basketChoices.map(([val, lbl]) => `<option value="${esc(val)}" ${walletUI.basketFilter === val ? "selected" : ""}>${esc(lbl)}</option>`).join("")}
          </select>
          <button type="button" class="ghost-btn sm" id="wal-act-refresh" ${walletUI.activityLoading ? "disabled" : ""}>${walletUI.activityLoading ? "Loading..." : "Refresh"}</button>
        </div>
      </div>
      ${baskets.length ? `<div class="wal-muted">${baskets.map((b) => `${esc(b.title || b.basket)}: ${Number(b.count || 0)} (${esc(formatSats(b.totalSats || 0))})`).join(" · ")}</div>` : ""}
      <div class="wal-line-list wal-scroll-list">
        ${utxos.length ? utxos.map((u) => {
          const outpoint = `${u.txid}:${u.vout}`;
          const kindLabel = u.keyKind === "brc29" ? "BRC-29 peer" : u.keyKind === "fund" ? "P2PKH fund" : (u.keyKind || "custom");
          return `<div class="wal-line-item">
            <div style="min-width:0;flex:1">
              <div><strong class="num">${esc(formatSats(u.satoshis))}</strong> · <span class="wal-muted">${esc(kindLabel)} · basket <code>${esc(u.basket || "default")}</code>${u.parentStatus ? ` · ${esc(u.parentStatus)}` : ""}${u.reserved ? " · reserved" : ""}</span></div>
              <div class="wal-muted mono">${esc(shortHex(u.txid, 14, 10))}:${u.vout}${u.outputDescription ? ` · ${esc(u.outputDescription)}` : ""}</div>
            </div>
            <button type="button" class="ghost-btn xs" data-wal-copy="${esc(outpoint)}">Copy outpoint</button>
          </div>`;
        }).join("") : `<div class="wal-muted">${walletUI.activityLoading ? "Loading UTXOs..." : "No unspent outputs in selected basket."}</div>`}
      </div>
    </div>`;
}

function renderSafetyAndNetworkSection(w, walletUI, state) {
  const sg = w.spendGuard;
  const maxDayVal = walletUI.sgMaxDay !== "" ? walletUI.sgMaxDay : String(sg.maxPerDay || 250000);
  const maxFeeVal = walletUI.sgMaxFee !== "" ? walletUI.sgMaxFee : String(sg.maxFee || 5000);
  const lowAlertVal = walletUI.lowAlertInput !== "" ? walletUI.lowAlertInput : String(w.lowAlertSats || 0);
  const prof = state.networkProfile || {};
  const curNet = String(prof.network || w.network || "main").toLowerCase();
  const isMain = curNet === "main" || curNet === "mainnet";
  const targetNet = isMain ? "testnet" : "main";
  const targetLabel = isMain ? "Testnet (:18430)" : "Mainnet (:18420)";
  const sib = prof.sibling || {};

  return `
    <div class="mid-grid">
      <div class="card wal-surface">
        <div class="wal-sec-head">
          <div>
            <h2 class="wal-h2">SpendGuard &amp; broadcast pause</h2>
            <p class="wal-copy">Mechanical spending limits enforced outside AI prompts before any signed transaction leaves your machine.</p>
          </div>
          <button type="button" class="${w.killSwitch ? "primary-btn" : "ghost-btn danger-subtle"} sm" id="wal-kill-btn">
            ${w.killSwitch ? "Resume broadcasts" : "Pause all broadcasts"}
          </button>
        </div>

        <div class="wal-muted">Spent today: <strong class="num">${esc(formatSats(sg.spentToday))}</strong> of <strong class="num">${esc(formatSats(sg.maxPerDay))}</strong> (${sg.txCount} tx today · max fee ${esc(formatSats(sg.maxFee))})</div>

        <form id="wal-sg-form" class="form-stack">
          <div class="mid-grid">
            <div>
              <label class="field-label" for="wal-sg-day">Daily spend limit (sats)</label>
              <input id="wal-sg-day" class="text-input mono" type="number" min="0" required value="${esc(maxDayVal)}">
            </div>
            <div>
              <label class="field-label" for="wal-sg-fee">Max miner fee per tx (sats)</label>
              <input id="wal-sg-fee" class="text-input mono" type="number" min="1" required value="${esc(maxFeeVal)}">
            </div>
          </div>
          <div class="wal-btn-row" style="justify-content:space-between">
            <button type="button" class="ghost-btn sm" id="wal-watchdog-reset">Reset autonomy breaker</button>
            <button type="submit" class="primary-btn sm">Save SpendGuard limits</button>
          </div>
        </form>

        <div class="wal-divider"></div>

        <form id="wal-alert-form" class="inline-form" style="justify-content:space-between;flex-wrap:wrap">
          <div>
            <h3 class="wal-h3">Low-balance reminder</h3>
            <div class="wal-muted">Show a quiet reminder on Live when balance drops below this threshold (0 turns off).</div>
          </div>
          <div class="inline-form">
            <input id="wal-low-alert" class="text-input mono" style="width:120px" type="number" min="0" value="${esc(lowAlertVal)}">
            <button type="submit" class="ghost-btn sm">Save</button>
          </div>
        </form>
      </div>

      <div class="card wal-surface">
        <h2 class="wal-h2">Network profile &amp; offline seed custody</h2>
        <p class="wal-copy">Mainnet and Testnet run in isolated directories (<code>~/.nektar/main</code> vs <code>~/.nektar/test</code>) with separate keys and ledgers.</p>

        <div class="wal-line-item">
          <div>
            <div><strong>Active profile: ${isMain ? "Mainnet (:18420)" : "Testnet (:18430)"}</strong></div>
            <div class="wal-muted mono">${esc(state.host?.dataDir || prof.url || "")}</div>
            ${sib.network ? `<div class="wal-muted">Sibling ${esc(sib.label || sib.network)} (:${Number(sib.port || 0)}) is ${sib.live ? "running" : "stopped"}</div>` : ""}
          </div>
          <button type="button" class="ghost-btn sm" id="wal-net-switch" data-target-net="${esc(targetNet)}">Switch to ${esc(targetLabel)}</button>
        </div>

        <div class="wal-divider"></div>

        <h3 class="wal-h3">Offline Shamir 2-of-3 root-seed backup</h3>
        <p class="wal-muted">Raw master keys and recovery shares never cross HTTP, MCP, or browser memory. Run locally in a terminal when Nektar is stopped:</p>
        <div class="wal-line-list">
          <div class="wal-line-item">
            <code class="mono" style="font-size:12.5px;word-break:break-all">nektar wallet recovery split --threshold 2 --shares 3</code>
            <button type="button" class="ghost-btn xs" data-wal-copy="nektar wallet recovery split --threshold 2 --shares 3">Copy</button>
          </div>
          <div class="wal-line-item">
            <code class="mono" style="font-size:12.5px;word-break:break-all">nektar wallet recovery combine &lt;share1&gt; &lt;share2&gt;</code>
            <button type="button" class="ghost-btn xs" data-wal-copy="nektar wallet recovery combine ">Copy</button>
          </div>
        </div>
      </div>
    </div>`;
}

export function renderAdvancedWalletPane(w, walletUI, state) {
  const sec = walletUI.advTab || "metadata";
  let body = "";
  if (sec === "pool") body = renderPoolAndBridgesSection(w, walletUI);
  else if (sec === "safety") body = renderSafetyAndNetworkSection(w, walletUI, state);
  else body = renderMetadataSection(w, walletUI, state.activeSpace || "personal");

  return `
    <div class="wal-adv-nav">
      <div class="seg-control">
        <button type="button" class="seg-btn ${sec === "metadata" ? "active" : ""}" data-wal-adv="metadata">Technical metadata</button>
        <button type="button" class="seg-btn ${sec === "pool" ? "active" : ""}" data-wal-adv="pool">Pool, bridges &amp; UTXOs</button>
        <button type="button" class="seg-btn ${sec === "safety" ? "active" : ""}" data-wal-adv="safety">Safety &amp; network</button>
      </div>
      <span class="wal-muted">${esc(formatAge(Math.floor(Date.now() / 1000)))} snapshot</span>
    </div>
    ${body}`;
}
