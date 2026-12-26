import {
  state,
  esc,
  formatSats,
  formatAge,
  apiFetch,
  showToast,
  switchTab,
  refreshAll,
} from "./app.js";
import { renderQRCodeSVG } from "./qr.js";
import { renderAdvancedWalletPane, buildSanitizedMetadataSnapshot } from "./wallet_advanced.js";

const BRC29_PACKET_KIND = "nektar-brc29-payment/v1";

const walletUI = {
  mode: "basic", // "basic" | "advanced"
  advTab: "metadata", // "metadata" | "pool" | "safety"
  qrMode: "payment", // "payment" | "handle"
  showIdentityQR: false,
  handleDraft: "",
  handleLookupState: null, // { query, acct, ok, identityKey, error, loading }
  desktopFlow: "add", // "add" | "withdraw"
  desktopAmount: "",
  importInput: "",
  impPrefix: "",
  impSuffix: "",
  impSender: "",
  impVout: "0",
  impDesc: "",
  lastImportResult: null,
  sendTo: "",
  sendSats: "",
  sendDesc: "",
  lastSendResult: null,
  sweepTo: "",
  sweepIncludeCarriers: false,
  sweepRevokeCarriers: false,
  lastSweepPreview: null,
  lastSweepBroadcast: null,
  consolidateBelow: "5000",
  consolidateMaxInputs: "128",
  fuelTarget: "24",
  fuelSats: "2000",
  connURL: "json+http://127.0.0.1:3321",
  connData: null,
  connLoading: false,
  topupSats: "",
  topupDesc: "",
  withdrawSats: "",
  withdrawDesc: "",
  ctxSpace: "",
  ctxKeyData: null,
  basketFilter: "all",
  basketsData: null,
  utxosData: null,
  actionsData: null,
  activityLoading: false,
  ledgerDirection: "all",
  ledgerSince: "",
  ledgerUntil: "",
  ledgerFiatRate: "",
  sgMaxDay: "",
  sgMaxFee: "",
  lowAlertInput: "",
  busy: false,
  lastSig: "",
};

function shortHex(val, lead = 10, tail = 6) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= lead + tail + 3) return s;
  return `${s.slice(0, lead)}...${s.slice(-tail)}`;
}

async function copyTextSafe(txt) {
  const val = String(txt || "");
  if (!val) return false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(val);
      return true;
    } catch {}
  }
  const ta = document.createElement("textarea");
  ta.value = val;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  document.body.removeChild(ta);
  return ok;
}

function downloadBlobFile(filename, content, mime = "application/json;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function readWalletFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read dropped file"));
    reader.onload = () => {
      const bytes = new Uint8Array(reader.result);
      let text = "";
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        text = "";
      }
      resolve({ bytes, text });
    };
    reader.readAsArrayBuffer(file);
  });
}

function parseImportPayload(rawInput, manual = {}) {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) throw new Error("Drop a .payment.json file or paste a transaction ID");

  const applyManual = (target) => {
    if (manual.derivationPrefix) target.derivationPrefix = manual.derivationPrefix;
    if (manual.derivationSuffix) target.derivationSuffix = manual.derivationSuffix;
    if (manual.senderIdentityKey) target.senderIdentityKey = manual.senderIdentityKey;
    if (manual.outputIndex > 0) target.outputIndex = manual.outputIndex;
    if (manual.description) target.description = manual.description;
    return target;
  };

  if (trimmed.startsWith("{")) {
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid JSON payment file");
    }
    const pkt = parsed.paymentPacket && typeof parsed.paymentPacket === "object" ? parsed.paymentPacket : parsed;
    if (pkt.kind === BRC29_PACKET_KIND || (pkt.beefHex && pkt.derivationPrefix && pkt.derivationSuffix && pkt.senderIdentityKey)) {
      return applyManual({ packet: pkt });
    }
    if (pkt.beefHex) {
      return applyManual({ beefHex: String(pkt.beefHex).trim() });
    }
    if (pkt.txid && /^[0-9a-fA-F]{64}$/.test(String(pkt.txid).trim())) {
      return { txid: String(pkt.txid).trim() };
    }
    throw new Error("JSON file does not contain a recognizable payment packet or txid");
  }

  const cleanHex = trimmed.replace(/\s+/g, "");
  if (/^[0-9a-fA-F]{64}$/.test(cleanHex)) {
    return { txid: cleanHex };
  }
  if (/^[0-9a-fA-F]+$/.test(cleanHex) && cleanHex.length > 64 && cleanHex.length % 2 === 0) {
    return applyManual({ beefHex: cleanHex });
  }
  throw new Error("Expected a .payment.json file, AtomicBEEF hex, or 64-character transaction ID");
}

function isLikelyHandleCandidate(raw) {
  const s = String(raw || "").trim();
  if (!s || s.startsWith("bitcoin:")) return false;
  if (/^(02|03)[0-9a-fA-F]{64}$/.test(s)) return false;
  if (s.startsWith("@") || s.includes("@")) return true;
  if (s.length <= 24 && /^[a-z0-9][a-z0-9._-]*$/.test(s)) return true;
  if (s.length <= 32 && /^[a-z0-9][a-z0-9._-]*$/.test(s) && /[._-]/.test(s)) return true;
  return false;
}

function normalizeHandlePreview(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith("@")) s = s.slice(1).trim();
  if (!s) return "";
  return s.includes("@") ? s.toLowerCase() : `${s.toLowerCase()}@nektar.run`;
}

function resolveWalletSnapshot() {
  const ws = state.walletStatus || {};
  const j = state.judge || {};
  const sg = ws.spendGuard || j.spendGuard || {};
  const rawHandle = ws.handle && typeof ws.handle === "object" ? ws.handle : {};
  const handleAcct = String(ws.handleAcct || rawHandle.acct || "").trim();
  return {
    network: String(ws.network || j.network || state.host?.network || "main").toLowerCase(),
    identityPub: String(ws.identityPub || j.identityPub || ""),
    fundAddress: String(ws.fundAddress || j.fundAddress || ""),
    handle: {
      claimed: Boolean(rawHandle.claimed || handleAcct),
      handle: String(rawHandle.handle || (handleAcct.includes("@") ? handleAcct.split("@")[0] : "")),
      domain: String(rawHandle.domain || "nektar.run"),
      acct: handleAcct,
      derivedAcct: String(rawHandle.derivedAcct || ""),
      resolveUrl: String(rawHandle.resolveUrl || "https://nektar.run/.well-known/bsvalias"),
      messagebox: String(rawHandle.messagebox || ""),
      fingerTxId: String(rawHandle.fingerTxId || ""),
    },
    balanceSats: Number(ws.balanceSats ?? j.balanceSats ?? 0),
    confirmedSats: Number(ws.confirmedSats ?? j.confirmedSats ?? 0),
    unprovenSats: Number(ws.unprovenSats ?? j.unprovenSats ?? 0),
    reservedSats: Number(ws.reservedSats ?? 0),
    depthCappedSats: Number(ws.depthCappedSats ?? 0),
    depthCappedCount: Number(ws.depthCappedCount ?? 0),
    internalizedSats: Number(ws.internalizedSats ?? j.internalizedSats ?? 0),
    internalizedCount: Number(ws.internalizedCount ?? j.internalizedCount ?? 0),
    internalizedLifetimeSats: Number(ws.internalizedLifetimeSats ?? j.internalizedLifetimeSats ?? 0),
    internalizedActionCount: Number(ws.internalizedActionCount ?? 0),
    importedLifetimeSats: Number(ws.importedLifetimeSats ?? 0),
    fundingSats: Number(ws.fundingSats ?? j.fundingSats ?? 0),
    fundingCount: Number(ws.fundingCount ?? 0),
    customSats: Number(ws.customSats ?? 0),
    customCount: Number(ws.customCount ?? 0),
    totalSats: Number(ws.totalSats ?? ws.balanceSats ?? j.balanceSats ?? 0),
    utxos: Number(ws.utxos ?? j.utxos ?? 0),
    fuelCount: Number(ws.fuelCount ?? 0),
    fuelSats: Number(ws.fuelSats ?? 0),
    reserveCount: Number(ws.reserveCount ?? 0),
    reserveSats: Number(ws.reserveSats ?? 0),
    defaultCount: Number(ws.defaultCount ?? 0),
    defaultSats: Number(ws.defaultSats ?? 0),
    maxUnprovenDepth: Number(ws.maxUnprovenDepth ?? 0),
    pendingTxCount: Number(ws.pendingTxCount ?? 0),
    feeRateSatPerKB: Number(ws.feeRateSatPerKB ?? 100),
    killSwitch: Boolean(ws.killSwitch ?? j.killSwitch),
    lowAlertSats: Number(ws.lowAlertSats ?? state.wallet?.lowAlertSats ?? 0),
    externalWalletUrl: String(ws.externalWalletUrl || ""),
    originator: String(ws.originator || "nektar.run"),
    spendGuard: {
      spentToday: Number(sg.spentToday ?? 0),
      maxPerDay: Number(sg.maxPerDay ?? 0),
      maxFee: Number(sg.maxFee ?? 0),
      txCount: Number(sg.txCount ?? 0),
    },
  };
}

function captureDraftInputs(root) {
  if (!root) return;
  const grab = (sel, key) => {
    const el = root.querySelector(sel);
    if (el) walletUI[key] = el.value;
  };
  const grabCheck = (sel, key) => {
    const el = root.querySelector(sel);
    if (el) walletUI[key] = Boolean(el.checked);
  };
  grab("#wal-handle-claim-in", "handleDraft");
  grab("#wal-desk-sats", "desktopAmount");
  grab("#wal-import-text", "importInput");
  grab("#wal-imp-prefix", "impPrefix");
  grab("#wal-imp-suffix", "impSuffix");
  grab("#wal-imp-sender", "impSender");
  grab("#wal-imp-vout", "impVout");
  grab("#wal-imp-desc", "impDesc");
  grab("#wal-send-to", "sendTo");
  grab("#wal-send-sats", "sendSats");
  grab("#wal-send-desc", "sendDesc");
  grab("#wal-sweep-to", "sweepTo");
  grabCheck("#wal-sweep-carriers", "sweepIncludeCarriers");
  grabCheck("#wal-sweep-revoke", "sweepRevokeCarriers");
  grab("#wal-cons-below", "consolidateBelow");
  grab("#wal-cons-max", "consolidateMaxInputs");
  grab("#wal-fuel-target", "fuelTarget");
  grab("#wal-fuel-sats", "fuelSats");
  grab("#wal-conn-url", "connURL");
  grab("#wal-topup-sats", "topupSats");
  grab("#wal-topup-desc", "topupDesc");
  grab("#wal-wd-sats", "withdrawSats");
  grab("#wal-wd-desc", "withdrawDesc");
  grab("#wal-ctx-space", "ctxSpace");
  grab("#wal-led-dir", "ledgerDirection");
  grab("#wal-led-since", "ledgerSince");
  grab("#wal-led-until", "ledgerUntil");
  grab("#wal-led-fiat", "ledgerFiatRate");
  grab("#wal-sg-day", "sgMaxDay");
  grab("#wal-sg-fee", "sgMaxFee");
  grab("#wal-low-alert", "lowAlertInput");
}

async function loadActivityDatasets(root, fullPool = false) {
  if (walletUI.activityLoading) return;
  walletUI.activityLoading = true;
  try {
    if (fullPool) {
      const bParam = encodeURIComponent(walletUI.basketFilter || "all");
      const [baskets, utxos, actions] = await Promise.all([
        apiFetch("/api/judge/v1/wallet/baskets").catch(() => ({ baskets: [], totalItems: 0, totalLockedSats: 0 })),
        apiFetch(`/api/judge/v1/wallet/utxos?basket=${bParam}&limit=100`).catch(() => ({ basket: walletUI.basketFilter, total: 0, utxos: [] })),
        apiFetch("/api/judge/v1/wallet/actions?limit=50").catch(() => ({ total: 0, actions: [] })),
      ]);
      walletUI.basketsData = baskets;
      walletUI.utxosData = utxos;
      walletUI.actionsData = actions;
    } else {
      walletUI.actionsData = await apiFetch("/api/judge/v1/wallet/actions?limit=15").catch(() => ({ total: 0, actions: [] }));
    }
  } finally {
    walletUI.activityLoading = false;
  }
  if (state.overflowView === "wallet") paintWalletView(root);
}

async function loadConnectionsDatasets(root, probe = true) {
  if (walletUI.connLoading) return;
  walletUI.connLoading = true;
  const sp = (walletUI.ctxSpace || state.activeSpace || "personal").trim();
  try {
    const [conn, ck] = await Promise.all([
      apiFetch(`/api/judge/v1/wallet/connections${probe ? "?probe=1" : ""}`).catch(() => null),
      apiFetch(`/api/judge/v1/wallet/context-key?space=${encodeURIComponent(sp)}`).catch(() => null),
    ]);
    if (conn) {
      walletUI.connData = conn;
      if (conn.externalWallet?.url && (!walletUI.connURL || walletUI.connURL === "json+http://127.0.0.1:3321")) {
        walletUI.connURL = conn.externalWallet.url;
      }
    }
    if (ck) walletUI.ctxKeyData = ck;
  } finally {
    walletUI.connLoading = false;
  }
  if (state.overflowView === "wallet") paintWalletView(root);
}

function renderBasicPane(w) {
  const addr = w.fundAddress;
  const h = w.handle;
  const c = walletUI.connData || {};
  const ext = c.externalWallet || null;
  const desk = c.desktopDetected || null;
  const linkedDesktop = Boolean((ext && ext.configured && ext.reachable) || w.externalWalletUrl);
  const dailyLeft = Math.max(0, Number(w.spendGuard.maxPerDay || 0) - Number(w.spendGuard.spentToday || 0));
  const actions = ((walletUI.actionsData && walletUI.actionsData.actions) || []).slice(0, 8);

  const onHandleQR = walletUI.qrMode === "handle" && h.claimed;
  const qrPayload = onHandleQR ? h.acct : (addr ? `bitcoin:${addr}` : "");
  const qrSVG = qrPayload ? renderQRCodeSVG(qrPayload, 156) : "";
  const copyTarget = onHandleQR ? h.acct : addr;
  const copyLabel = onHandleQR ? `Copy ${h.acct}` : "Copy payment address";

  const hl = walletUI.handleLookupState;
  const showHandleHint = isLikelyHandleCandidate(walletUI.sendTo);
  const previewAcct = showHandleHint ? normalizeHandlePreview(walletUI.sendTo) : "";

  const sr = walletUI.lastSendResult;
  const hasPkt = Boolean(sr && sr.paymentPacket);

  return `
    <div class="card wal-surface wal-basic-hero">
      <div class="wal-hero-grid">
        <div class="wal-hero-col">
          <h2 class="wal-h2">Available balance</h2>
          <div class="wal-balance-figure num">${esc(formatSats(w.balanceSats))}</div>
          <div class="wal-muted">
            Received from peers: <strong class="num">${esc(formatSats(w.internalizedSats))}</strong>
            · Pending confirmation: <strong class="num">${esc(formatSats(w.unprovenSats))}</strong>
            ${w.spendGuard.maxPerDay > 0 ? ` · Daily limit left: <strong class="num">${esc(formatSats(dailyLeft))}</strong>` : ""}
          </div>
          <div>
            <button type="button" class="live-inline-link" id="wal-jump-meta">All keys, protocols &amp; technical metadata →</button>
          </div>
        </div>

        <div class="wal-hero-col wal-hero-handle">
          <h2 class="wal-h2">Your @nektar.run handle</h2>
          ${h.claimed ? `
            <div class="wal-claimed-handle">
              <strong class="wal-handle-name mono">${esc(h.acct)}</strong>
              <div class="wal-btn-row">
                <button type="button" class="ghost-btn sm" data-wal-copy="${esc(h.acct)}">Copy handle</button>
                <button type="button" class="ghost-btn sm" id="wal-focus-handle-qr">Show QR</button>
              </div>
            </div>
            <p class="wal-muted">People and AI agents can pay <code>${esc(h.acct)}</code> directly by name instead of a long hex key.</p>
          ` : `
            <p class="wal-muted">Claim a memorable name on <code>${esc(h.domain || "nektar.run")}</code> so people can pay you without copying long addresses.${h.derivedAcct ? ` Default key handle: <code>${esc(h.derivedAcct)}</code>.` : ""}</p>
            <form id="wal-handle-claim-form" class="wal-handle-claim-bar">
              <div class="wal-handle-input-wrap">
                <input id="wal-handle-claim-in" class="wal-handle-input mono" type="text" maxlength="32" value="${esc(walletUI.handleDraft)}" placeholder="yourname" aria-label="Choose your @nektar.run handle">
                <span class="wal-handle-domain mono">@${esc(h.domain || "nektar.run")}</span>
              </div>
              <button type="submit" class="primary-btn sm" ${walletUI.busy ? "disabled" : ""}>Claim handle</button>
            </form>
          `}
        </div>
      </div>
    </div>

    <div class="mid-grid">
      <div class="card wal-surface">
        <div class="wal-sec-head">
          <div>
            <h2 class="wal-h2">Send</h2>
            <p class="wal-copy">Pay any <code>@nektar.run</code> handle or Bitcoin address.</p>
          </div>
        </div>

        ${sr ? `
          <div class="wal-status-note is-ok">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
              <span>Sent <strong>${esc(formatSats(sr.satoshis))}</strong>${sr.resolvedHandle ? ` to <code>${esc(sr.resolvedHandle)}</code>` : ""} (fee ${esc(formatSats(sr.feeSats))})</span>
              <div class="wal-btn-row">
                ${hasPkt ? `<button type="button" class="primary-btn xs" id="wal-save-pkt">Save payment file</button>` : ""}
                ${hasPkt ? `<button type="button" class="ghost-btn xs" id="wal-copy-pkt">Copy packet</button>` : ""}
                <button type="button" class="ghost-btn xs" data-wal-copy="${esc(sr.txid)}">Copy TxID</button>
                <button type="button" class="ghost-btn xs" id="wal-clear-send">Dismiss</button>
              </div>
            </div>
          </div>` : ""}

        <form id="wal-send-form" class="form-stack">
          <div>
            <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px">
              <label class="field-label" for="wal-send-to">To</label>
              <button type="button" class="live-inline-link ${showHandleHint ? "" : "hidden"}" id="wal-check-handle-btn" style="font-size:13px">${hl?.loading ? "Checking..." : `Verify ${esc(previewAcct)}`}</button>
            </div>
            <input id="wal-send-to" class="text-input" type="text" required value="${esc(walletUI.sendTo)}" placeholder="alice@nektar.run, @alice, or Bitcoin address">
            <div id="wal-handle-hint">${hl && hl.query === walletUI.sendTo.trim() && !hl.loading ? `
              <div class="wal-handle-lookup ${hl.ok ? "is-ok" : "is-warn"}">
                ${hl.ok
                  ? `Verified ${esc(hl.acct)} (${esc(shortHex(hl.identityKey, 10, 6))})`
                  : esc(hl.error || `Could not verify ${hl.acct}`)}
              </div>
            ` : (showHandleHint ? `<div class="wal-muted" style="margin-top:4px">Will resolve <code>${esc(previewAcct)}</code> via bfinger before sending.</div>` : "")}</div>
          </div>

          <div class="mid-grid">
            <div>
              <label class="field-label" for="wal-send-sats">Amount (sats)</label>
              <input id="wal-send-sats" class="text-input mono" type="number" min="1" step="1" required value="${esc(walletUI.sendSats)}" placeholder="1000">
            </div>
            <div>
              <label class="field-label" for="wal-send-desc">Note (optional)</label>
              <input id="wal-send-desc" class="text-input" type="text" value="${esc(walletUI.sendDesc)}" placeholder="Coffee or memory packet">
            </div>
          </div>

          <div style="display:flex;justify-content:flex-end">
            <button type="submit" class="primary-btn sm" ${walletUI.busy || w.killSwitch ? "disabled" : ""}>${w.killSwitch ? "Broadcasts paused" : "Send"}</button>
          </div>
        </form>
      </div>

      <div class="card wal-surface">
        <div class="wal-sec-head">
          <div>
            <h2 class="wal-h2">Receive</h2>
            <p class="wal-copy">Scan offline QR or drop a payment file to add funds.</p>
          </div>
          ${h.claimed ? `
            <div class="seg-control">
              <button type="button" class="seg-btn ${!onHandleQR ? "active" : ""}" data-wal-qr="payment">Payment QR</button>
              <button type="button" class="seg-btn ${onHandleQR ? "active" : ""}" data-wal-qr="handle">@nektar.run</button>
            </div>` : ""}
        </div>

        <div class="wal-qr-stage">
          ${qrSVG ? `<div class="qr-box" id="wal-qr-box">${qrSVG}</div>` : `<div class="wal-muted">Start Nektar engines to display your receive QR.</div>`}
          <div class="wal-muted">${onHandleQR ? `Share ${esc(h.acct)} with any Nektar or LightBSV peer` : (addr ? esc(shortHex(addr, 14, 10)) : "Offline")}</div>
          <button type="button" class="ghost-btn sm" data-wal-copy="${esc(copyTarget)}" ${copyTarget ? "" : "disabled"}>${esc(copyLabel)}</button>
        </div>

        <div class="wal-divider"></div>

        ${walletUI.lastImportResult ? `
          <div class="wal-status-note is-ok" style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <span>${esc(walletUI.lastImportResult.summary)}</span>
            <button type="button" class="ghost-btn xs" id="wal-clear-imp">Dismiss</button>
          </div>` : ""}

        <form id="wal-import-form" class="form-stack">
          <div id="wal-import-drop" class="dropzone wal-dropzone">
            <div><strong>Claim a payment file</strong></div>
            <div class="wal-muted" style="margin:2px 0 8px">Drop a <code>.payment.json</code> file here, or choose from disk.</div>
            <label class="ghost-btn sm" style="cursor:pointer">
              <span>Choose file...</span>
              <input id="wal-import-file" type="file" accept=".json,.beef,.txt,.hex" class="hidden">
            </label>
          </div>
          <div class="inline-form">
            <input id="wal-import-text" class="text-input" type="text" value="${esc(walletUI.importInput)}" placeholder="Or paste payment JSON or transaction ID...">
            <button type="submit" class="ghost-btn sm" ${walletUI.busy ? "disabled" : ""}>Claim</button>
          </div>
        </form>
      </div>
    </div>

    <div class="mid-grid">
      <div class="card wal-surface">
        <div class="wal-sec-head">
          <div>
            <h2 class="wal-h2">BSV Desktop wallet</h2>
            <p class="wal-copy">Add funds from BSV Desktop on this computer or withdraw sats back in one click.</p>
          </div>
          <div class="seg-control">
            <button type="button" class="seg-btn ${walletUI.desktopFlow !== "withdraw" ? "active" : ""}" data-wal-desk-flow="add">Add funds</button>
            <button type="button" class="seg-btn ${walletUI.desktopFlow === "withdraw" ? "active" : ""}" data-wal-desk-flow="withdraw">Withdraw</button>
          </div>
        </div>

        ${linkedDesktop ? `
          <div class="wal-muted">Connected to <code>${esc(ext?.url || w.externalWalletUrl)}</code>${ext?.height ? ` (tip #${ext.height})` : ""}.</div>
        ` : (desk && desk.reachable ? `
          <div class="wal-status-note is-ok" style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <span>BSV Desktop detected on <code>127.0.0.1:3321</code></span>
            <button type="button" class="primary-btn xs" id="wal-conn-quick-desktop">Connect BSV Desktop</button>
          </div>
        ` : `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
            <span class="wal-muted">Open BSV Desktop locally on port 3321 to link with one click.</span>
            <button type="button" class="ghost-btn sm" id="wal-conn-quick-desktop">Connect BSV Desktop</button>
          </div>
        `)}

        <form id="wal-basic-desktop-form" class="inline-form" style="flex-wrap:wrap">
          <input id="wal-desk-sats" class="text-input mono" style="flex:1;min-width:150px" type="number" min="1" required value="${esc(walletUI.desktopAmount)}" placeholder="${walletUI.desktopFlow === "withdraw" ? "5000 sats to withdraw" : "10000 sats to add"}">
          <button type="submit" class="primary-btn sm" ${walletUI.busy || (walletUI.desktopFlow === "withdraw" && w.killSwitch) ? "disabled" : ""}>
            ${walletUI.desktopFlow === "withdraw" ? "Withdraw to Desktop" : "Add funds"}
          </button>
        </form>

        <div>
          <button type="button" class="live-quiet-action" id="wal-jump-bridges">Custom wirewallet or remote WalletGate URL →</button>
        </div>
      </div>

      <div class="card wal-surface">
        <div class="wal-sec-head">
          <div>
            <h2 class="wal-h2">Recent activity</h2>
            <p class="wal-copy">Latest incoming and outgoing wallet transfers.</p>
          </div>
          <button type="button" class="live-inline-link" data-wal-ledger="csv">Download CSV</button>
        </div>

        <div class="wal-line-list">
          ${actions.length ? actions.map((a) => {
            const dirWord = a.isOutgoing ? "Sent" : "Received";
            const statusWord = a.status === "proven" || a.status === "completed" ? "Confirmed" : (a.status || "Pending");
            return `<div class="wal-line-item">
              <div style="min-width:0;flex:1">
                <div><strong>${dirWord} <span class="num">${esc(formatSats(Math.abs(Number(a.satoshis || 0))))}</span></strong> · <span class="wal-muted">${esc(statusWord)}${a.createdAt ? ` · ${esc(formatAge(a.createdAt))} ago` : ""}</span></div>
                <div class="wal-muted">${esc(a.description || (a.labels || []).join(", ") || "Wallet transfer")}</div>
              </div>
              ${a.txid ? `<button type="button" class="ghost-btn xs" data-wal-copy="${esc(a.txid)}">Copy TxID</button>` : ""}
            </div>`;
          }).join("") : `<div class="wal-muted">${walletUI.activityLoading ? "Loading recent activity..." : "No payments yet. Local Memory & Rules usage stays 100% free."}</div>`}
        </div>
      </div>
    </div>`;
}

async function runHandleLookup(root) {
  const query = String(walletUI.sendTo || "").trim();
  if (!isLikelyHandleCandidate(query)) return;
  const acct = normalizeHandlePreview(query);
  walletUI.handleLookupState = { query, acct, loading: true, ok: false, identityKey: "", error: "" };
  paintWalletView(root);
  try {
    const res = await apiFetch("/api/judge/v1/tools/handle", {
      method: "POST",
      body: { action: "resolve", handle: acct },
    });
    walletUI.handleLookupState = {
      query,
      acct: res.acct || acct,
      loading: false,
      ok: true,
      identityKey: res.identityKey || "",
      error: "",
    };
  } catch (e) {
    walletUI.handleLookupState = {
      query,
      acct,
      loading: false,
      ok: false,
      identityKey: "",
      error: e.message || `Handle ${acct} not found`,
    };
  }
  if (state.overflowView === "wallet") paintWalletView(root);
}

function bindWalletEvents(root, w) {
  const backBtn = root.querySelector("#wal-back-live");
  if (backBtn) backBtn.onclick = () => switchTab("live");

  root.querySelectorAll("[data-wal-mode]").forEach((btn) => {
    btn.onclick = () => {
      captureDraftInputs(root);
      walletUI.mode = btn.dataset.walMode;
      state.overflowSubtab = walletUI.mode === "advanced" ? walletUI.advTab : "basic";
      paintWalletView(root);
      if (walletUI.mode === "advanced") {
        if (!walletUI.connData) loadConnectionsDatasets(root, true);
        if (walletUI.advTab === "pool" && !walletUI.utxosData) loadActivityDatasets(root, true);
      }
    };
  });

  root.querySelectorAll("[data-wal-adv]").forEach((btn) => {
    btn.onclick = () => {
      captureDraftInputs(root);
      walletUI.advTab = btn.dataset.walAdv;
      state.overflowSubtab = walletUI.advTab;
      paintWalletView(root);
      if (walletUI.advTab === "metadata" && !walletUI.connData) loadConnectionsDatasets(root, true);
      if (walletUI.advTab === "pool" && !walletUI.utxosData) loadActivityDatasets(root, true);
    };
  });

  const jumpMeta = root.querySelector("#wal-jump-meta");
  if (jumpMeta) {
    jumpMeta.onclick = () => {
      captureDraftInputs(root);
      walletUI.mode = "advanced";
      walletUI.advTab = "metadata";
      state.overflowSubtab = "metadata";
      paintWalletView(root);
      loadConnectionsDatasets(root, true);
    };
  }

  const jumpBridges = root.querySelector("#wal-jump-bridges");
  if (jumpBridges) {
    jumpBridges.onclick = () => {
      captureDraftInputs(root);
      walletUI.mode = "advanced";
      walletUI.advTab = "pool";
      state.overflowSubtab = "pool";
      paintWalletView(root);
      if (!walletUI.utxosData) loadActivityDatasets(root, true);
    };
  }

  root.querySelectorAll("[data-wal-copy]").forEach((btn) => {
    btn.onclick = async () => {
      const txt = btn.dataset.walCopy;
      if (!txt) return;
      await copyTextSafe(txt);
      showToast("Copied to clipboard");
    };
  });

  const copyAllMeta = root.querySelector("#wal-copy-all-meta");
  if (copyAllMeta) {
    copyAllMeta.onclick = async () => {
      const snap = buildSanitizedMetadataSnapshot(w, walletUI, state.activeSpace || "personal");
      await copyTextSafe(`${JSON.stringify(snap, null, 2)}\n`);
      showToast("Copied technical metadata JSON");
    };
  }

  const toggleIdQR = root.querySelector("#wal-toggle-id-qr");
  if (toggleIdQR) {
    toggleIdQR.onclick = () => {
      captureDraftInputs(root);
      walletUI.showIdentityQR = !walletUI.showIdentityQR;
      paintWalletView(root);
    };
  }

  const focusHandleQR = root.querySelector("#wal-focus-handle-qr");
  if (focusHandleQR) {
    focusHandleQR.onclick = () => {
      captureDraftInputs(root);
      walletUI.qrMode = "handle";
      paintWalletView(root);
      root.querySelector("#wal-qr-box")?.scrollIntoView({ behavior: "smooth", block: "center" });
    };
  }

  const handleClaimForm = root.querySelector("#wal-handle-claim-form");
  if (handleClaimForm) {
    handleClaimForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      let rawName = String(walletUI.handleDraft || "").trim().toLowerCase();
      if (rawName.startsWith("@")) rawName = rawName.slice(1);
      if (rawName.endsWith("@nektar.run")) rawName = rawName.slice(0, -"@nektar.run".length);
      if (!rawName || !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(rawName)) {
        showToast("Choose a lowercase handle (letters, numbers, hyphens)", true);
        return;
      }
      walletUI.busy = true;
      paintWalletView(root);
      try {
        await apiFetch("/api/judge/v1/tools/handle", {
          method: "POST",
          body: { action: "claim", handle: rawName, domain: "nektar.run" },
        });
        walletUI.handleDraft = "";
        walletUI.qrMode = "handle";
        showToast(`Claimed ${rawName}@nektar.run`);
        await refreshAll();
      } catch (e) {
        showToast(e.message || "Could not claim @nektar.run handle", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const checkHandleBtn = root.querySelector("#wal-check-handle-btn");
  if (checkHandleBtn) {
    checkHandleBtn.onclick = () => {
      captureDraftInputs(root);
      void runHandleLookup(root);
    };
  }

  const sendToInp = root.querySelector("#wal-send-to");
  if (sendToInp) {
    sendToInp.oninput = () => {
      walletUI.sendTo = sendToInp.value;
      const q = walletUI.sendTo.trim();
      if (walletUI.handleLookupState && walletUI.handleLookupState.query !== q) {
        walletUI.handleLookupState = null;
      }
      const isH = isLikelyHandleCandidate(q);
      const acct = isH ? normalizeHandlePreview(q) : "";
      const btn = root.querySelector("#wal-check-handle-btn");
      if (btn) {
        btn.classList.toggle("hidden", !isH);
        if (isH) btn.textContent = `Verify ${acct}`;
      }
      const hint = root.querySelector("#wal-handle-hint");
      if (hint && !walletUI.handleLookupState) {
        hint.innerHTML = isH ? `<div class="wal-muted" style="margin-top:4px">Will resolve <code>${esc(acct)}</code> via bfinger before sending.</div>` : "";
      }
    };
    sendToInp.onblur = () => {
      walletUI.sendTo = sendToInp.value;
      const q = walletUI.sendTo.trim();
      if (isLikelyHandleCandidate(q) && (!walletUI.handleLookupState || walletUI.handleLookupState.query !== q)) {
        void runHandleLookup(root);
      }
    };
  }

  const syncBtn = root.querySelector("#wal-sync-btn");
  if (syncBtn) {
    syncBtn.onclick = async () => {
      captureDraftInputs(root);
      walletUI.busy = true;
      syncBtn.disabled = true;
      syncBtn.textContent = "Syncing...";
      try {
        const res = await apiFetch("/api/judge/v1/wallet/sync", { method: "POST", body: {} });
        showToast(`Synced wallet (+${Number(res.added || 0)} coins, ${Number(res.proved || 0)} confirmed)`);
        await refreshAll();
        await loadActivityDatasets(root, walletUI.mode === "advanced" && walletUI.advTab === "pool");
      } catch (e) {
        showToast(e.message || "Wallet sync failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const faucetBtn = root.querySelector("#wal-faucet-btn");
  if (faucetBtn) {
    faucetBtn.onclick = async () => {
      captureDraftInputs(root);
      walletUI.busy = true;
      faucetBtn.disabled = true;
      faucetBtn.textContent = "Funding...";
      try {
        const res = await apiFetch("/api/judge/v1/tools/node", {
          method: "POST",
          body: { action: "fund", faucet: true, sync: true },
        });
        showToast(res.faucetError ? `Faucet warning: ${res.faucetError}` : `Added test sats (${formatSats(res.balanceSats || 0)})`, Boolean(res.faucetError));
        await refreshAll();
      } catch (e) {
        showToast(e.message || "Testnet faucet failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  root.querySelectorAll("[data-wal-qr]").forEach((btn) => {
    btn.onclick = () => {
      captureDraftInputs(root);
      walletUI.qrMode = btn.dataset.walQr;
      paintWalletView(root);
    };
  });

  root.querySelectorAll("[data-wal-desk-flow]").forEach((btn) => {
    btn.onclick = () => {
      captureDraftInputs(root);
      walletUI.desktopFlow = btn.dataset.walDeskFlow;
      paintWalletView(root);
    };
  });

  const basicDeskForm = root.querySelector("#wal-basic-desktop-form");
  if (basicDeskForm) {
    basicDeskForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      const sats = Number(walletUI.desktopAmount || 0);
      if (sats <= 0) return showToast("Enter an amount in satoshis", true);
      const targetUrl = (w.externalWalletUrl || "json+http://127.0.0.1:3321").trim();
      const isWithdraw = walletUI.desktopFlow === "withdraw";
      walletUI.busy = true;
      try {
        const route = isWithdraw ? "/api/judge/v1/wallet/withdraw" : "/api/judge/v1/wallet/topup";
        const res = await apiFetch(route, {
          method: "POST",
          body: { url: targetUrl, sats, description: isWithdraw ? "Withdraw to BSV Desktop" : "Add funds from BSV Desktop" },
        });
        walletUI.desktopAmount = "";
        showToast(isWithdraw
          ? `Withdrew ${formatSats(res.satoshis)} to BSV Desktop`
          : `Added ${formatSats(res.satoshis)} from BSV Desktop`);
        await refreshAll();
        await loadActivityDatasets(root, false);
      } catch (e) {
        showToast(e.message || "BSV Desktop transfer failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const clearImp = root.querySelector("#wal-clear-imp");
  if (clearImp) clearImp.onclick = () => { walletUI.lastImportResult = null; paintWalletView(root); };

  const handleDroppedFile = async (file) => {
    if (!file) return;
    try {
      const { bytes, text } = await readWalletFile(file);
      const trimmed = String(text || "").trim();
      walletUI.importInput = trimmed && (trimmed.startsWith("{") || /^[0-9a-fA-F\s]+$/.test(trimmed))
        ? trimmed
        : bytesToHex(bytes);
      const inp = root.querySelector("#wal-import-text");
      if (inp) inp.value = walletUI.importInput;
      showToast(`Loaded ${file.name} (${bytes.length} bytes)`);
    } catch (e) {
      showToast(e.message || "Could not read file", true);
    }
  };

  const dropEl = root.querySelector("#wal-import-drop");
  if (dropEl) {
    dropEl.ondragover = (ev) => { ev.preventDefault(); dropEl.classList.add("drag-over"); };
    dropEl.ondragleave = () => dropEl.classList.remove("drag-over");
    dropEl.ondrop = (ev) => {
      ev.preventDefault();
      dropEl.classList.remove("drag-over");
      const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (f) void handleDroppedFile(f);
    };
  }
  const fileInp = root.querySelector("#wal-import-file");
  if (fileInp) {
    fileInp.onchange = () => {
      if (fileInp.files && fileInp.files[0]) void handleDroppedFile(fileInp.files[0]);
    };
  }

  const impForm = root.querySelector("#wal-import-form");
  if (impForm) {
    impForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      let body = null;
      try {
        body = parseImportPayload(walletUI.importInput, {
          derivationPrefix: walletUI.impPrefix.trim(),
          derivationSuffix: walletUI.impSuffix.trim(),
          senderIdentityKey: walletUI.impSender.trim(),
          outputIndex: Number(walletUI.impVout || 0),
          description: walletUI.impDesc.trim(),
        });
      } catch (e) {
        showToast(e.message, true);
        return;
      }
      walletUI.busy = true;
      try {
        const res = await apiFetch("/api/judge/v1/wallet/import", { method: "POST", body });
        const summary = res.protocol === "brc29"
          ? `Added ${formatSats(res.sats || 0)} to your available balance`
          : `Imported ${formatSats(res.import?.sats || 0)} (${shortHex(res.import?.txid || body.txid || "", 10, 6)})`;
        walletUI.lastImportResult = { protocol: res.protocol || "p2pkh", summary };
        walletUI.importInput = "";
        showToast(summary);
        await refreshAll();
        await loadActivityDatasets(root, walletUI.mode === "advanced");
      } catch (e) {
        showToast(e.message || "Could not claim payment", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const sendForm = root.querySelector("#wal-send-form");
  if (sendForm) {
    sendForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      const to = walletUI.sendTo.trim();
      const sats = Number(walletUI.sendSats || 0);
      if (!to || sats <= 0) {
        showToast("Enter a recipient and positive amount", true);
        return;
      }
      walletUI.busy = true;
      try {
        const res = await apiFetch("/api/judge/v1/wallet/send", {
          method: "POST",
          body: { to, sats, description: walletUI.sendDesc.trim() },
        });
        walletUI.lastSendResult = res;
        walletUI.sendSats = "";
        walletUI.sendDesc = "";
        showToast(`Sent ${formatSats(res.satoshis)}${res.resolvedHandle ? ` to ${res.resolvedHandle}` : ""}`);
        await refreshAll();
        await loadActivityDatasets(root, false);
      } catch (e) {
        showToast(e.message || "Send failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const clearSend = root.querySelector("#wal-clear-send");
  if (clearSend) clearSend.onclick = () => { walletUI.lastSendResult = null; paintWalletView(root); };

  const copyPkt = root.querySelector("#wal-copy-pkt");
  if (copyPkt && walletUI.lastSendResult?.paymentPacket) {
    copyPkt.onclick = async () => {
      await copyTextSafe(JSON.stringify(walletUI.lastSendResult.paymentPacket, null, 2));
      showToast("Copied payment packet JSON");
    };
  }
  const savePkt = root.querySelector("#wal-save-pkt");
  if (savePkt && walletUI.lastSendResult?.paymentPacket) {
    savePkt.onclick = () => {
      const pkt = walletUI.lastSendResult.paymentPacket;
      const fname = `nektar-${(pkt.txid || "payment").slice(0, 12)}.payment.json`;
      downloadBlobFile(fname, `${JSON.stringify(pkt, null, 2)}\n`);
      showToast(`Saved ${fname}`);
    };
  }

  const runSweep = async (dryRun) => {
    captureDraftInputs(root);
    const to = walletUI.sweepTo.trim();
    if (!to) return showToast("Enter a sweep destination", true);
    walletUI.busy = true;
    try {
      const res = await apiFetch("/api/judge/v1/wallet/sweep", {
        method: "POST",
        body: {
          to,
          dryRun,
          includeCarriers: walletUI.sweepIncludeCarriers,
          revokeCarriers: walletUI.sweepRevokeCarriers,
        },
      });
      if (dryRun) {
        walletUI.lastSweepPreview = res;
        showToast(`Dry-run: ${formatSats(res.sweptSats)} sweepable (fee ${formatSats(res.totalFeeSats)})`);
      } else {
        walletUI.lastSweepBroadcast = res;
        walletUI.lastSweepPreview = null;
        showToast(`Swept ${formatSats(res.sweptSats)}`);
        await refreshAll();
      }
    } catch (e) {
      showToast(e.message || "Sweep failed", true);
    } finally {
      walletUI.busy = false;
      paintWalletView(root);
    }
  };

  const sweepPrevBtn = root.querySelector("#wal-sweep-preview-btn");
  if (sweepPrevBtn) sweepPrevBtn.onclick = () => void runSweep(true);
  const sweepForm = root.querySelector("#wal-sweep-form");
  if (sweepForm) sweepForm.onsubmit = (ev) => { ev.preventDefault(); void runSweep(false); };

  const consForm = root.querySelector("#wal-consolidate-form");
  if (consForm) {
    consForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      walletUI.busy = true;
      try {
        const res = await apiFetch("/api/judge/v1/wallet/consolidate", {
          method: "POST",
          body: { belowSats: Number(walletUI.consolidateBelow || 5000), maxInputs: Number(walletUI.consolidateMaxInputs || 128) },
        });
        showToast(res.mergedCount > 0 ? `Consolidated ${res.mergedCount} coins` : "No small coins below threshold");
        await refreshAll();
      } catch (e) {
        showToast(e.message || "Consolidation failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const fuelForm = root.querySelector("#wal-fuel-form");
  if (fuelForm) {
    fuelForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      walletUI.busy = true;
      try {
        const res = await apiFetch("/api/judge/v1/wallet/fuel", {
          method: "POST",
          body: { target: Number(walletUI.fuelTarget || 24), sats: Number(walletUI.fuelSats || 2000) },
        });
        showToast(res.detail || `Pre-warmed ${res.minted || 0} fuel coins`);
        await refreshAll();
      } catch (e) {
        showToast(e.message || "Fuel warm-up failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const actRefresh = root.querySelector("#wal-act-refresh");
  if (actRefresh) actRefresh.onclick = () => void loadActivityDatasets(root, true);

  const probeBtn = root.querySelector("#wal-conn-probe-btn");
  if (probeBtn) probeBtn.onclick = () => void loadConnectionsDatasets(root, true);

  root.querySelectorAll("[data-wal-preset]").forEach((btn) => {
    btn.onclick = () => {
      captureDraftInputs(root);
      walletUI.connURL = btn.dataset.walPreset;
      paintWalletView(root);
      root.querySelector("#wal-conn-url")?.focus();
    };
  });

  const doConnectWallet = async (url, disconnect = false) => {
    captureDraftInputs(root);
    walletUI.busy = true;
    try {
      const res = await apiFetch("/api/judge/v1/wallet/connections", {
        method: "POST",
        body: disconnect ? { disconnect: true } : { url: String(url || "").trim() },
      });
      showToast(disconnect ? "Disconnected external wallet" : `Connected ${res.url || url}`);
      await refreshAll();
      await loadConnectionsDatasets(root, false);
    } catch (e) {
      showToast(e.message || "Wallet connection failed", true);
    } finally {
      walletUI.busy = false;
      paintWalletView(root);
    }
  };

  const quickDesk = root.querySelector("#wal-conn-quick-desktop");
  if (quickDesk) quickDesk.onclick = () => void doConnectWallet("json+http://127.0.0.1:3321", false);

  const discBtn = root.querySelector("#wal-conn-disconnect");
  if (discBtn) discBtn.onclick = () => void doConnectWallet("", true);

  const connForm = root.querySelector("#wal-conn-form");
  if (connForm) {
    connForm.onsubmit = (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      void doConnectWallet(walletUI.connURL, false);
    };
  }

  const topupForm = root.querySelector("#wal-topup-form");
  if (topupForm) {
    topupForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      const sats = Number(walletUI.topupSats || 0);
      if (sats <= 0) return showToast("Enter a positive amount", true);
      walletUI.busy = true;
      try {
        const res = await apiFetch("/api/judge/v1/wallet/topup", {
          method: "POST",
          body: { url: walletUI.connURL.trim(), sats, description: walletUI.topupDesc.trim() },
        });
        walletUI.topupSats = "";
        showToast(`Added ${formatSats(res.satoshis)}`);
        await refreshAll();
      } catch (e) {
        showToast(e.message || "Top-up failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const wdForm = root.querySelector("#wal-withdraw-form");
  if (wdForm) {
    wdForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      const sats = Number(walletUI.withdrawSats || 0);
      if (sats <= 0) return showToast("Enter a positive amount", true);
      walletUI.busy = true;
      try {
        const res = await apiFetch("/api/judge/v1/wallet/withdraw", {
          method: "POST",
          body: { url: walletUI.connURL.trim(), sats, description: walletUI.withdrawDesc.trim() },
        });
        walletUI.withdrawSats = "";
        showToast(res.remitted ? `Withdrew ${formatSats(res.satoshis)} to connected app` : `Sent ${formatSats(res.satoshis)} (${res.remitError || "remit warning"})`, !res.remitted);
        await refreshAll();
      } catch (e) {
        showToast(e.message || "Withdraw failed", true);
      } finally {
        walletUI.busy = false;
        paintWalletView(root);
      }
    };
  }

  const ctxForm = root.querySelector("#wal-ctx-form");
  if (ctxForm) {
    ctxForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      try {
        const sp = (walletUI.ctxSpace || state.activeSpace || "personal").trim();
        walletUI.ctxKeyData = await apiFetch(`/api/judge/v1/wallet/context-key?space=${encodeURIComponent(sp)}`);
        paintWalletView(root);
      } catch (e) {
        showToast(e.message || "Context key derivation failed", true);
      }
    };
  }

  const basketSel = root.querySelector("#wal-basket-sel");
  if (basketSel) {
    basketSel.onchange = () => {
      walletUI.basketFilter = basketSel.value;
      void loadActivityDatasets(root, true);
    };
  }

  root.querySelectorAll("[data-wal-ledger]").forEach((btn) => {
    btn.onclick = async () => {
      captureDraftInputs(root);
      const fmt = btn.dataset.walLedger;
      const params = new URLSearchParams({ format: fmt });
      if (walletUI.ledgerDirection && walletUI.ledgerDirection !== "all") params.set("direction", walletUI.ledgerDirection);
      if (walletUI.ledgerSince) {
        const ts = Math.floor(new Date(`${walletUI.ledgerSince}T00:00:00Z`).getTime() / 1000);
        if (ts > 0) params.set("since", String(ts));
      }
      if (walletUI.ledgerUntil) {
        const ts = Math.floor(new Date(`${walletUI.ledgerUntil}T23:59:59Z`).getTime() / 1000);
        if (ts > 0) params.set("until", String(ts));
      }
      if (walletUI.ledgerFiatRate && Number(walletUI.ledgerFiatRate) > 0) {
        params.set("fiat_rate", String(Number(walletUI.ledgerFiatRate)));
      }
      try {
        const res = await apiFetch(`/api/judge/v1/wallet/ledger?${params.toString()}`);
        const payload = typeof res.raw === "string" ? res.raw : `${JSON.stringify(res, null, 2)}\n`;
        const ext = fmt === "csv" ? "csv" : "json";
        downloadBlobFile(`nektar-wallet-ledger.${ext}`, payload, fmt === "csv" ? "text/csv;charset=utf-8" : "application/json;charset=utf-8");
        showToast(`Downloaded nektar-wallet-ledger.${ext}`);
      } catch (e) {
        showToast(e.message || "Ledger export failed", true);
      }
    };
  });

  const killBtn = root.querySelector("#wal-kill-btn");
  if (killBtn) {
    killBtn.onclick = async () => {
      captureDraftInputs(root);
      const next = !w.killSwitch;
      try {
        await apiFetch("/api/judge/v1/automation/kill", { method: "POST", body: { enabled: next } });
        showToast(next ? "Outbound broadcasts paused" : "Broadcasts resumed");
        await refreshAll();
        paintWalletView(root);
      } catch (e) {
        showToast(e.message || "Could not update broadcast pause", true);
      }
    };
  }

  const sgForm = root.querySelector("#wal-sg-form");
  if (sgForm) {
    sgForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      try {
        await apiFetch("/api/judge/v1/wallet/spendguard", {
          method: "POST",
          body: { maxPerDaySats: Number(walletUI.sgMaxDay || 0), maxFeePerTxSats: Number(walletUI.sgMaxFee || 0) },
        });
        walletUI.sgMaxDay = "";
        walletUI.sgMaxFee = "";
        showToast("Saved SpendGuard limits");
        await refreshAll();
        paintWalletView(root);
      } catch (e) {
        showToast(e.message || "Could not update SpendGuard", true);
      }
    };
  }

  const wdReset = root.querySelector("#wal-watchdog-reset");
  if (wdReset) {
    wdReset.onclick = async () => {
      try {
        await apiFetch("/api/judge/v1/autonomy/reset", { method: "POST", body: {} });
        showToast("Autonomy breaker reset");
        await refreshAll();
      } catch (e) {
        showToast(e.message || "Reset failed", true);
      }
    };
  }

  const alertForm = root.querySelector("#wal-alert-form");
  if (alertForm) {
    alertForm.onsubmit = async (ev) => {
      ev.preventDefault();
      captureDraftInputs(root);
      const sats = Math.max(0, Number(walletUI.lowAlertInput || 0));
      try {
        await apiFetch("/api/judge/v1/wallet/low-alert", { method: "POST", body: { sats } });
        walletUI.lowAlertInput = "";
        showToast(sats > 0 ? `Low-balance reminder set to ${formatSats(sats)}` : "Low-balance reminder turned off");
        await refreshAll();
        paintWalletView(root);
      } catch (e) {
        showToast(e.message || "Could not update reminder", true);
      }
    };
  }

  const netBtn = root.querySelector("#wal-net-switch");
  if (netBtn) {
    netBtn.onclick = async () => {
      const target = netBtn.dataset.targetNet;
      netBtn.disabled = true;
      netBtn.textContent = "Switching...";
      try {
        const res = await apiFetch("/api/judge/v1/network/switch", { method: "POST", body: { network: target } });
        showToast(`Switched profile to ${res.label || target}`);
        await refreshAll();
        paintWalletView(root);
      } catch (e) {
        showToast(e.message || "Network switch failed", true);
        netBtn.disabled = false;
      }
    };
  }
}

function applyOverflowDeepLink(sub) {
  const s = String(sub || "").toLowerCase();
  if (!s) return;
  if (s === "basic" || s === "overview" || s === "send") {
    walletUI.mode = "basic";
  } else if (s === "advanced" || s === "metadata" || s === "connections") {
    walletUI.mode = "advanced";
    walletUI.advTab = "metadata";
  } else if (s === "pool" || s === "activity") {
    walletUI.mode = "advanced";
    walletUI.advTab = "pool";
  } else if (s === "safety" || s === "guards") {
    walletUI.mode = "advanced";
    walletUI.advTab = "safety";
  }
}

function paintWalletView(root) {
  const w = resolveWalletSnapshot();
  const isTestnet = w.network === "testnet" || w.network === "test";
  const netWord = isTestnet ? "Testnet" : (w.network === "main" || w.network === "mainnet" ? "Mainnet" : w.network);

  const paneHTML = walletUI.mode === "advanced"
    ? renderAdvancedWalletPane(w, walletUI, state)
    : renderBasicPane(w);

  root.innerHTML = `
    <div id="wal-root" class="wal-shell">
      <header class="wal-masthead">
        <div class="wal-masthead-left">
          <h1 class="wal-title">Wallet</h1>
          <span class="wal-net-text ${isTestnet ? "is-test" : ""}">${esc(netWord)}</span>
          ${w.handle.claimed ? `<span class="wal-muted mono">· ${esc(w.handle.acct)}</span>` : ""}
          ${w.killSwitch ? `<span class="wal-pause-warn">· Broadcasts paused</span>` : `<span class="wal-muted">· Local Memory &amp; Rules stay $0 / 0 sats</span>`}
        </div>
        <div class="wal-masthead-right">
          <div class="seg-control" role="tablist" aria-label="Wallet mode">
            <button type="button" class="seg-btn ${walletUI.mode === "basic" ? "active" : ""}" data-wal-mode="basic">Basic</button>
            <button type="button" class="seg-btn ${walletUI.mode === "advanced" ? "active" : ""}" data-wal-mode="advanced">Advanced</button>
          </div>
          ${isTestnet ? `<button id="wal-faucet-btn" class="ghost-btn sm" type="button" ${walletUI.busy ? "disabled" : ""}>Get test sats</button>` : ""}
          <button id="wal-sync-btn" class="ghost-btn sm" type="button" ${walletUI.busy ? "disabled" : ""}>Sync</button>
          <button id="wal-back-live" class="ghost-btn sm" type="button">Back to Live</button>
        </div>
      </header>
      ${paneHTML}
    </div>`;

  walletUI.lastSig = `${w.network}|${w.handle.acct}|${w.balanceSats}|${w.internalizedSats}|${w.internalizedLifetimeSats}|${w.utxos}|${w.killSwitch}|${w.lowAlertSats}|${w.externalWalletUrl}|${w.spendGuard.spentToday}|${w.spendGuard.maxPerDay}|${walletUI.mode}|${walletUI.advTab}`;
  bindWalletEvents(root, w);
}

export async function renderWalletView(root, opts = {}) {
  if (!root) return;
  if (state.overflowSubtab) {
    applyOverflowDeepLink(state.overflowSubtab);
  }

  if (opts && opts.background && root.querySelector("#wal-root")) {
    if (walletUI.busy || walletUI.activityLoading || walletUI.connLoading) return;
    const sel = typeof window.getSelection === "function" ? String(window.getSelection() || "") : "";
    if (sel.length > 0) return;
    const w = resolveWalletSnapshot();
    const nextSig = `${w.network}|${w.handle.acct}|${w.balanceSats}|${w.internalizedSats}|${w.internalizedLifetimeSats}|${w.utxos}|${w.killSwitch}|${w.lowAlertSats}|${w.externalWalletUrl}|${w.spendGuard.spentToday}|${w.spendGuard.maxPerDay}|${walletUI.mode}|${walletUI.advTab}`;
    if (nextSig === walletUI.lastSig) return;
    captureDraftInputs(root);
  }

  paintWalletView(root);
  if (!opts || !opts.background) {
    if (!walletUI.actionsData) void loadActivityDatasets(root, walletUI.mode === "advanced" && walletUI.advTab === "pool");
    if (!walletUI.connData) void loadConnectionsDatasets(root, true);
  }
}
