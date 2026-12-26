import { renderLiveView } from "./live_hub.js";
import { renderMemoryView } from "./memory_view.js";
import { clearVaultReveal, openNewVaultSecretModal } from "./vault_view.js";
import { renderLawView, RULE_TEMPLATES, renderTemplateSelectOptions } from "./law_view.js";
import { renderProofsView, renderOverflowView } from "./proofs_market.js";
import { syncConnectionsState, runLiveConnectionProbe } from "./connections.js";

function resolveBootConfig() {
  const injected = window.__NEKTAR_BOOT__ || {};
  let session = injected.session || "";
  let initialTab = injected.initialSheet || "";
  if (window.location.hash && window.location.hash.length > 1) {
    const params = new URLSearchParams(window.location.hash.slice(1));
    if (params.get("s")) session = params.get("s");
    if (params.get("tab")) initialTab = params.get("tab");
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {}
  }
  return { session, initialTab };
}

const boot = resolveBootConfig();

export const state = {
  host: {},
  judge: { online: false },
  memory: { online: false },
  wallet: { summary: {}, payments: [], selling: [], mounts: [], hasPaidMounts: false },
  walletStatus: {},
  networkProfile: {},
  spaces: [],
  hygiene: {},
  defenseDigest: {},
  activeLaw: { activeLaw: [], authority: [] },
  customRules: [],
  ruleOverview: [],
  doorsHall: { doors: {} },
  todos: [],
  clients: [],
  connections: [],
  connectionProbesById: {},
  connectionsTesting: false,
  connectionsTestingClient: "",
  connectionsLastTestedMs: 0,
  initialProbeDone: false,
  grants: {},
  escalations: [],
  ruleDrafts: [],
  undoQueue: [],
  accessLog: [],
  activeSpace: "personal",
  spaceUserSelected: false,
  activeTab: "live",
  liveSpaceFilter: "",
  memorySubtab: "notes",
  memorySpaceFilter: "",
  overflowView: "",
  overflowSubtab: "",
  memoryOpts: {},
  lawOpts: {},
  proofsOpts: {},
  lastPulseAgent: "",
  lastPulseAt: 0,
  lastPulseByAgent: {},
  lastPulseZoneAt: {},
  lastPulseLawAt: 0,
  lastPulseLawKind: "",
  liveEvents: [],
};

export function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatSats(n) {
  return `${Number(n || 0).toLocaleString("en-US")} sats`;
}

export function formatAge(unixSecOrMs) {
  if (!unixSecOrMs) return "";
  const ms = unixSecOrMs > 1e11 ? unixSecOrMs : unixSecOrMs * 1000;
  const diff = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export function isSyntheticTestSpace(raw) {
  const low = String(raw || "").trim().toLowerCase();
  if (!low) return false;
  return (
    low.startsWith("live-verify-") ||
    low.startsWith("proof-") ||
    low.startsWith("__") ||
    low.startsWith("smoke-test-") ||
    low.startsWith("e2e-test-") ||
    low.startsWith("test-space-") ||
    low.endsWith("-mcp-smoke") ||
    low.includes("-mcp-smoke-")
  );
}

export function groupSpaces(spaces, cwdSpace) {
  const pinned = [], projects = [], archive = [];
  const cwdLow = String(cwdSpace || "").toLowerCase();
  for (const sp of spaces || []) {
    const low = String(sp.repo || sp.name || "").toLowerCase();
    if (!low || low.startsWith("__") || isSyntheticTestSpace(low)) continue;
    const st = String(sp.state || "active").toLowerCase();
    const isArch = st === "paused" || st === "archived";
    if ((cwdLow && low === cwdLow) || low === "personal") pinned.push(sp);
    else if (isArch) archive.push(sp);
    else projects.push(sp);
  }
  pinned.sort((a, b) => (String(a.repo || a.name).toLowerCase() === cwdLow ? -1 : 1));
  return { pinned, projects, archive };
}

function inlineFormat(s) {
  return esc(s)
    .replace(/\[🔒 SEALED LOCKED VAULT SPAN\]/g, `<span class="lock-chip">🔒 Sealed in Vault</span>`)
    .replace(/\[SEALED IN LOCKED VAULT\]/g, `<span class="lock-chip">🔒 Sealed in Vault</span>`)
    .replace(/\{\{NEKTAR_LOCK:[^}]+\}\}/g, `<span class="lock-chip">🔒 Sealed Vault Span</span>`)
    .replace(/\{\{([A-Z0-9_]{3,})\}\}/g, `<span class="door-chip">🔑 {{$1}}</span>`)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

export function renderMarkdownSafe(raw) {
  const lines = String(raw || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inCode = false, codeBuf = [];
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      if (inCode) { out.push(`<pre>${esc(codeBuf.join("\n"))}</pre>`); codeBuf = []; inCode = false; }
      else inCode = true;
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith("### ")) out.push(`<h3>${inlineFormat(t.slice(4))}</h3>`);
    else if (t.startsWith("## ")) out.push(`<h2>${inlineFormat(t.slice(3))}</h2>`);
    else if (t.startsWith("# ")) out.push(`<h1>${inlineFormat(t.slice(2))}</h1>`);
    else if (t.startsWith("- [x] ") || t.startsWith("- [X] ")) out.push(`<p>☑ <s>${inlineFormat(t.slice(6))}</s></p>`);
    else if (t.startsWith("- [ ] ")) out.push(`<p>☐ ${inlineFormat(t.slice(6))}</p>`);
    else if (t.startsWith("- ") || t.startsWith("* ")) out.push(`<p>• ${inlineFormat(t.slice(2))}</p>`);
    else if (t.startsWith("> [!LOCK]")) out.push(`<p><span class="lock-chip">🔒 [!LOCK] Vault Span</span> ${inlineFormat(t.slice(9))}</p>`);
    else if (t.startsWith("> ")) out.push(`<p class="section-sub">│ ${inlineFormat(t.slice(2))}</p>`);
    else if (t.startsWith("::")) out.push(`<p><code class="mono">${esc(t)}</code></p>`);
    else out.push(`<p>${inlineFormat(line)}</p>`);
  }
  if (inCode && codeBuf.length) out.push(`<pre>${esc(codeBuf.join("\n"))}</pre>`);
  return `<div class="md-body">${out.join("\n")}</div>`;
}

const heldETagCache = new Map();
const MAX_HELD_ETAG_ENTRIES = 128;

export async function apiFetch(path, opts = {}) {
  const method = String(opts.method || "GET").toUpperCase();
  const isGet = method === "GET";
  const headers = Object.assign({}, opts.headers || {}, { "X-Nektar-App-Session": boot.session || "" });
  if (opts.body && typeof opts.body !== "string") {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(opts.body);
  }
  const cached = isGet ? heldETagCache.get(path) : null;
  if (cached && cached.etag && !headers["If-None-Match"]) {
    headers["If-None-Match"] = cached.etag;
  }
  const resp = await fetch(path, Object.assign({}, opts, { headers }));
  if (resp.status === 304 && cached) {
    try { return cached.rawText ? JSON.parse(cached.rawText) : {}; } catch { return { raw: cached.rawText }; }
  }
  const text = await resp.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!resp.ok) {
    const err = new Error(data.error || data.reason || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  if (isGet) {
    const etag = resp.headers.get("ETag") || "";
    if (etag) {
      if (!heldETagCache.has(path) && heldETagCache.size >= MAX_HELD_ETAG_ENTRIES) {
        const oldestKey = heldETagCache.keys().next().value;
        if (oldestKey !== undefined) heldETagCache.delete(oldestKey);
      }
      heldETagCache.set(path, { etag, rawText: text });
    }
  } else if (!/^\/api\/judge\/v1\/(rules\/(analyze|sets\/analyze|simulate|explain)|ilang\/typeahead)\b/.test(path)) {
    heldETagCache.clear();
  }
  return data;
}

let toastTimer = null;
export function showToast(msg, isErr = false) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = String(msg || "");
  el.className = isErr ? "toast err" : "toast";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
}

export function openModal(title, html, onMount) {
  document.getElementById("modal-title").textContent = title;
  const body = document.getElementById("modal-body");
  body.innerHTML = html;
  document.getElementById("modal-backdrop").classList.remove("hidden");
  if (onMount) onMount(body);
}

export function closeModal() {
  document.getElementById("modal-backdrop").classList.add("hidden");
  document.getElementById("modal-body").innerHTML = "";
}

async function safeGet(path, fallback = {}) {
  try { return await apiFetch(path); } catch { return fallback; }
}

export async function refreshAll() {
  const sp = state.activeSpace || "personal";
  const [host, jSt, wStat, netProf, wPay, escRes, draftRes, mHealth, spRes, hygRes, defRes, lawRes, overviewRes, customLawRes, doorsRes, tdRes, clRes, connRes, grRes, graceRes, accRes, roCandRes] =
    await Promise.all([
      safeGet("/api/host/state", {}),
      safeGet("/api/judge/v1/status", { offline: true }),
      safeGet("/api/judge/v1/wallet", {}),
      safeGet("/api/judge/v1/network/profile", {}),
      safeGet("/api/judge/v1/wallet/payments?limit=30", {}),
      safeGet("/api/judge/v1/escalations", {}),
      safeGet("/api/judge/v1/rules/drafts?status=pending", { drafts: [] }),
      safeGet("/api/memory/v1/health", { offline: true }),
      safeGet("/api/memory/v1/spaces", {}),
      safeGet("/api/memory/v1/hygiene/summary", {}),
      safeGet(`/api/memory/v1/hygiene/defense-digest?space=${encodeURIComponent(sp)}`, {}),
      safeGet(`/api/memory/v1/spaces/${encodeURIComponent(sp)}/active-law`, {}),
      safeGet(`/api/judge/v1/rules/overview?space=${encodeURIComponent(sp)}`, null),
      safeGet(`/api/judge/v1/ilang/custom-rules?shard=${encodeURIComponent(sp)}`, { rules: [] }),
      safeGet(`/api/memory/v1/doors/${encodeURIComponent(sp)}`, {}),
      safeGet("/api/memory/v1/todos", {}),
      safeGet("/api/memory/v1/dock/clients", {}),
      safeGet("/api/judge/v1/connections", null),
      safeGet("/api/memory/v1/dock/grants", {}),
      safeGet("/api/memory/v1/grace", {}),
      safeGet("/api/memory/v1/access-log?limit=200", {}),
      safeGet(`/api/memory/v1/spaces/${encodeURIComponent(sp)}/ruled-out/candidates?limit=4`, {}),
    ]);

  state.host = host || {};
  state.judge = Object.assign({ online: !jSt.offline && Boolean(jSt.network || jSt.ok || jSt.identityPub) }, jSt);
  state.memory = Object.assign({ online: !mHealth.offline && Boolean(mHealth.ok) }, mHealth);
  state.walletStatus = wStat || {};
  state.networkProfile = netProf || {};
  state.wallet = {
    summary: wPay.summary || {},
    payments: wPay.payments || [],
    selling: wPay.selling || [],
    mounts: wPay.mounts || [],
    hasPaidMounts: Boolean(wPay.hasPaidMounts),
    lowAlertSats: Number(wPay.lowAlertSats || 0),
  };
  state.spaces = spRes.spaces || [];
  state.hygiene = hygRes.summary || hygRes || {};
  state.defenseDigest = defRes || {};
  state.activeLaw = lawRes || { activeLaw: [], authority: [] };
  state.ruleOverview = (overviewRes && Array.isArray(overviewRes.items)) ? overviewRes.items : null;
  state.ruleSets = (overviewRes && Array.isArray(overviewRes.ruleSets)) ? overviewRes.ruleSets : [];
  state.customRules = ((customLawRes && customLawRes.rules) || []).filter((r) => !r.revoked);
  state.doorsHall = (doorsRes && doorsRes.hall) || { doors: {} };
  state.todos = tdRes.todos || [];
  state.clients = clRes.clients || [];
  syncConnectionsState(connRes, state.clients);
  state.grants = grRes.grants || {};
  state.escalations = (escRes.escalations || []).filter((e) => !e.status || e.status === "pending");
  state.ruleDrafts = (draftRes.drafts || []).filter((d) => !d.status || d.status === "pending");
  state.undoQueue = graceRes.items || graceRes.pending || [];
  state.accessLog = accRes.entries || accRes.records || [];
  state.ruledOutCandidates = roCandRes.candidates || [];

  const firstReal = state.spaces.find((s) => {
    const name = String(s.repo || s.name || "");
    return name && !isSyntheticTestSpace(name);
  });
  const fallbackRealSpace = firstReal ? (firstReal.repo || firstReal.name) : "personal";

  if (!state.spaceUserSelected) {
    const cwdSp = !isSyntheticTestSpace(state.host.cwdSpace) ? (state.host.cwdSpace || "personal") : "personal";
    const match = state.spaces.find((s) => {
      const name = String(s.repo || s.name || "");
      return !isSyntheticTestSpace(name) && name.toLowerCase() === cwdSp.toLowerCase();
    });
    state.activeSpace = match ? (match.repo || match.name) : (firstReal ? fallbackRealSpace : cwdSp);
  } else if (isSyntheticTestSpace(state.activeSpace)) {
    state.activeSpace = fallbackRealSpace;
    if (isSyntheticTestSpace(state.liveSpaceFilter)) state.liveSpaceFilter = "";
    if (isSyntheticTestSpace(state.memorySpaceFilter)) state.memorySpaceFilter = "";
  }

  renderShellChrome();
  renderCurrentView(false);

  if (!state.initialProbeDone && state.judge.online && state.memory.online) {
    state.initialProbeDone = true;
    void runLiveConnectionProbe({
      silent: true,
      onUpdate: () => renderCurrentView(false),
    });
  }
}

function renderShellChrome() {
  const online = state.judge.online && state.memory.online;
  const partial = state.judge.online || state.memory.online;
  const dot = document.getElementById("status-dot");
  dot.className = "dot " + (state.host.booting ? "dot-boot" : online ? "dot-ok" : partial ? "dot-warn" : "dot-bad");
  document.getElementById("power-label").textContent = partial ? "Stop Nektar" : "Start Nektar";

  const h = state.hygiene || {};
  const memFrags = Number(h.publicNotes || 0) + Number(h.workingMemoryNotes || 0);
  const bBadge = document.getElementById("badge-memory");
  if (bBadge) {
    if (memFrags > 0) {
      bBadge.textContent = String(memFrags);
      bBadge.title = `${memFrags} Context & Public note(s) across projects`;
      bBadge.classList.remove("hidden");
    } else bBadge.classList.add("hidden");
  }

  const overviewOn = Array.isArray(state.ruleOverview) ? state.ruleOverview.filter((it) => it.enabled).length : null;
  const lawCnt = (overviewOn !== null ? overviewOn : ((state.activeLaw && state.activeLaw.activeLaw) || []).length + (state.customRules || []).length) + (state.ruleDrafts || []).length;
  const lBadge = document.getElementById("badge-law");
  if (lawCnt > 0) { lBadge.textContent = String(lawCnt); lBadge.classList.remove("hidden"); }
  else lBadge.classList.add("hidden");

  const wBal = Number(state.walletStatus?.balanceSats ?? state.judge.balanceSats ?? 0);
  const wKill = Boolean(state.walletStatus?.killSwitch ?? state.judge.killSwitch);
  const wDot = document.getElementById("wallet-alert-dot");
  if (wDot) wDot.classList.toggle("hidden", !wKill);
  const wPill = document.getElementById("wallet-menu-pill");
  if (wPill) {
    if (wKill) {
      wPill.textContent = "paused";
      wPill.className = "pill mono pill-bad";
    } else if (wBal > 0) {
      wPill.textContent = wBal >= 1_000_000 ? `${(wBal / 1_000_000).toFixed(2)}M` : wBal >= 10_000 ? `${Math.round(wBal / 1000)}k` : `${wBal}`;
      wPill.className = "pill mono";
    } else {
      wPill.textContent = "";
      wPill.className = "pill mono hidden";
    }
  }

  const banner = document.getElementById("engine-banner");
  if (online) {
    banner.classList.add("hidden");
  } else {
    banner.classList.remove("hidden");
    banner.innerHTML = state.host.booting
      ? `<span>Starting local Memory &amp; Rules engines…</span>`
      : `<span>${esc(state.host.bootError || "Local engines stopped")}</span><button id="banner-start-btn" class="primary-btn sm" type="button">Start Nektar</button>`;
    const sb = banner.querySelector("#banner-start-btn");
    if (sb) sb.onclick = startEngines;
  }

  syncShellSpaceControls();
}

export function syncShellSpaceControls() {
  const sel = document.getElementById("space-select");
  const pillWrap = sel ? sel.closest(".space-pill-wrap") : null;
  if (pillWrap) {
    pillWrap.classList.toggle("hidden", Boolean(state.overflowView));
  }
  const isLiveTab = !state.overflowView && state.activeTab === "live";
  const isMemoryTab = !state.overflowView && state.activeTab === "memory";
  const supportsAllProjects = isLiveTab || isMemoryTab;
  if (sel) {
    const { pinned, projects, archive } = groupSpaces(state.spaces, state.host.cwdSpace);
    const cleanActive = !isSyntheticTestSpace(state.activeSpace) ? (state.activeSpace || "personal") : "personal";
    const selectedSpace = isLiveTab
      ? (state.liveSpaceFilter || "")
      : isMemoryTab
        ? (state.memorySpaceFilter || "")
        : cleanActive;
    const optHTML = [];
    if (supportsAllProjects) {
      optHTML.push(`<option value=""${selectedSpace === "" ? " selected" : ""}>All projects</option>`);
    }
    const seenNames = new Set();
    const pushOpt = (sp) => {
      const name = String(sp.repo || sp.name || "");
      if (!name || seenNames.has(name)) return;
      seenNames.add(name);
      const star = name === state.host.cwdSpace && !isSyntheticTestSpace(name) ? " ★" : "";
      optHTML.push(`<option value="${esc(name)}"${name === selectedSpace ? " selected" : ""}>${esc(name)}${star}</option>`);
    };
    if (pinned.length) pinned.forEach(pushOpt);
    else if (!supportsAllProjects && state.activeSpace) {
      pushOpt({ name: state.activeSpace });
    }
    if (projects.length) { optHTML.push(`<optgroup label="Projects">`); projects.forEach(pushOpt); optHTML.push(`</optgroup>`); }
    if (archive.length) { optHTML.push(`<optgroup label="Archive">`); archive.forEach(pushOpt); optHTML.push(`</optgroup>`); }
    if (selectedSpace && !seenNames.has(selectedSpace)) {
      optHTML.push(`<option value="${esc(selectedSpace)}" selected>${esc(selectedSpace)}</option>`);
    }
    sel.innerHTML = optHTML.join("");
  }

  const ctaBtn = document.getElementById("new-fragment-btn");
  const ctaLbl = document.getElementById("new-fragment-label");
  const inVaultSubtab = isMemoryTab && state.memorySubtab === "vault";
  if (ctaLbl) ctaLbl.textContent = inVaultSubtab ? "+ Secret" : "+ Fragment";
  else if (ctaBtn) ctaBtn.textContent = inVaultSubtab ? "+ Secret" : "+ Fragment";
}

function renderCurrentView(forceInteractiveReset = false) {
  const activeTag = document.activeElement ? document.activeElement.tagName : "";
  if (!forceInteractiveReset && (activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT")) {
    return;
  }
  const views = ["live", "memory", "law", "proofs", "overflow"];
  for (const v of views) {
    const sec = document.getElementById(`view-${v}`);
    if (sec) sec.classList.toggle("hidden", (state.overflowView ? "overflow" : state.activeTab) !== v);
  }
  document.querySelectorAll(".pill-tab").forEach((b) => {
    b.classList.toggle("on", !state.overflowView && b.dataset.tab === state.activeTab);
  });
  syncShellSpaceControls();

  if (state.overflowView) {
    renderOverflowView({ background: !forceInteractiveReset });
    return;
  }
  switch (state.activeTab) {
    case "memory": {
      const hasExplicitOpts = state.memoryOpts && Object.keys(state.memoryOpts).length > 0;
      const mOpts = hasExplicitOpts ? state.memoryOpts : (forceInteractiveReset ? {} : { background: true });
      state.memoryOpts = {};
      renderMemoryView(mOpts);
      break;
    }
    case "law": {
      const hasExplicitLawOpts = state.lawOpts && Object.keys(state.lawOpts).length > 0;
      const lOpts = hasExplicitLawOpts ? state.lawOpts : (forceInteractiveReset ? {} : { background: true });
      state.lawOpts = {};
      renderLawView(lOpts);
      break;
    }
    case "proofs": {
      const hasExplicitProofOpts = state.proofsOpts && Object.keys(state.proofsOpts).length > 0;
      const pOpts = hasExplicitProofOpts ? state.proofsOpts : (forceInteractiveReset ? {} : { background: true });
      state.proofsOpts = {};
      renderProofsView(pOpts);
      break;
    }
    default:
      renderLiveView({ background: !forceInteractiveReset });
  }
}

export function switchTab(tab, opts = {}) {
  const rawTab = String(tab || "").toLowerCase();
  const wantVault =
    rawTab === "vault" ||
    rawTab === "secrets" ||
    opts.subtab === "vault" ||
    String(opts.zone || "").toLowerCase().includes("vault");

  const map = {
    now: "live",
    live: "live",
    memory: "memory",
    brain: "memory",
    vault: "memory",
    secrets: "memory",
    rules: "law",
    law: "law",
    receipts: "proofs",
    proofs: "proofs",
  };
  if (rawTab === "wallet" || rawTab === "market" || rawTab === "store" || rawTab === "sell" || rawTab === "oracles") {
    clearVaultReveal();
    openOverflowView("wallet", opts);
    return;
  }
  if (rawTab === "agents" || rawTab === "settings") {
    clearVaultReveal();
    openOverflowView(rawTab, opts);
    return;
  }

  state.overflowView = "";
  state.activeTab = map[rawTab] || "live";

  if (state.activeTab === "memory") {
    if (wantVault) {
      state.memorySubtab = "vault";
      state.memoryOpts = Object.assign({}, opts, { subtab: "vault" });
    } else {
      if (opts.subtab === "notes" || opts.zone || opts.selectSeq || opts.seq || opts.viewer) {
        state.memorySubtab = "notes";
      }
      if (state.memorySubtab !== "vault") clearVaultReveal();
      state.memoryOpts = opts;
    }
  } else {
    clearVaultReveal();
    if (state.activeTab === "law") state.lawOpts = opts;
    if (state.activeTab === "proofs") state.proofsOpts = opts;
  }
  renderCurrentView(true);
}

export function openOverflowView(kind, opts = {}) {
  state.overflowView = kind;
  state.overflowSubtab = opts.subtab || "";
  renderCurrentView(true);
}

export async function startEngines() {
  try {
    showToast("Starting Memory & Rules…");
    await apiFetch("/api/host/start-engines", { method: "POST", body: {} });
    await refreshAll();
  } catch (e) { showToast(e.message, true); }
}

/* ---------------- + FRAGMENT MODAL (PLAIN-ENGLISH, FRAGMENT-FIRST, ZERO FILE PATHS) ---------------- */
export function openNewFragmentModal(opts = {}) {
  const sp = opts.space || state.activeSpace || "personal";
  const supSeq = Number(opts.supersedes || 0);
  const refineEdge = opts.refines && opts.refines.targetHdp && opts.refines.targetLeaf ? opts.refines : null;
  const initText = opts.initialText || "";
  const modalTitle = supSeq > 0
    ? `Update memory ${sp}#${supSeq}`
    : refineEdge
      ? `Add follow-up to ${opts.refinesLabel || `${sp}#${refineEdge.targetSeq}`}`
      : `Save a memory · ${sp}`;
  openModal(
    modalTitle,
    `<form id="frag-create-form" class="form-stack">
      ${refineEdge ? `<div class="section-sub">Links to <code>${esc(opts.refinesLabel || `${sp}#${refineEdge.targetSeq}`)}</code> while keeping the original memory active.</div>` : ""}
      <div class="mid-grid">
        <div>
          <label class="field-label" for="fc-zone">Who can read this</label>
          <select id="fc-zone" class="select-input">
            <option value="context" selected>Context (private to your local AI agents)</option>
            <option value="public">Public (safe to share)</option>
          </select>
        </div>
        <div>
          <label class="field-label" for="fc-domain">Topic (optional)</label>
          <input id="fc-domain" class="text-input mono" type="text" value="${esc(opts.domain || "default")}" placeholder="default, auth, billing, infra...">
        </div>
      </div>
      <div>
        <div class="section-head" style="margin-bottom:5px">
          <label class="field-label" for="fc-text" style="margin:0">Memory note (wrap secrets in <code>&gt; [!LOCK]</code>)</label>
          <div class="seg-control">
            <button type="button" class="seg-btn active" data-fc-mode="write">Write</button>
            <button type="button" class="seg-btn" data-fc-mode="preview">Preview</button>
          </div>
        </div>
        <textarea id="fc-text" class="textarea-input" required placeholder="We use passkeys for sign-in and SQLite WAL for local queues so jobs survive restarts.&#10;&#10;&gt; [!LOCK]&#10;&gt; RECOVERY_PIN=9941-2208">${esc(initText)}</textarea>
        <div id="fc-md-preview" class="card hidden" style="min-height:118px;max-height:220px;overflow-y:auto"></div>
      </div>
      <div id="fc-dryrun-out" class="banner banner-info hidden"></div>
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <button type="button" class="ghost-btn sm" id="fc-dryrun-btn">Check for secrets</button>
        <div style="display:flex;gap:8px">
          <button type="button" class="ghost-btn sm" id="fc-cancel">Cancel</button>
          <button type="submit" class="primary-btn sm">${supSeq > 0 ? `Save new version` : `Save memory`}</button>
        </div>
      </div>
    </form>`,
    (root) => {
      root.querySelector("#fc-cancel").onclick = closeModal;
      const ta = root.querySelector("#fc-text");
      const pv = root.querySelector("#fc-md-preview");
      root.querySelectorAll("[data-fc-mode]").forEach((btn) => {
        btn.onclick = () => {
          root.querySelectorAll("[data-fc-mode]").forEach((b) => b.classList.toggle("active", b === btn));
          const isPrev = btn.dataset.fcMode === "preview";
          ta.classList.toggle("hidden", isPrev);
          pv.classList.toggle("hidden", !isPrev);
          if (isPrev) pv.innerHTML = renderMarkdownSafe(ta.value);
        };
      });
      const buildPayload = (dryRun) => {
        const zone = root.querySelector("#fc-zone").value;
        return {
          space: sp,
          domain: root.querySelector("#fc-domain").value.trim() || "default",
          text: ta.value.trim(),
          public: zone === "public",
          level: zone === "public" ? 0 : zone === "vault" ? 80 : 25,
          supersedes: supSeq > 0 ? supSeq : undefined,
          refines: refineEdge ? [refineEdge] : undefined,
          clientId: "owner",
          dryRun,
        };
      };
      root.querySelector("#fc-dryrun-btn").onclick = async () => {
        const out = root.querySelector("#fc-dryrun-out");
        if (!ta.value.trim()) return;
        out.classList.remove("hidden");
        out.textContent = "Checking for secrets and rule conflicts (nothing saved yet)...";
        try {
          const r = await apiFetch("/api/memory/v1/remember", { method: "POST", body: buildPayload(true) });
          const doors = (r.secretDoorPlaceholders || []).join(", ") || "none";
          out.innerHTML = `<div>
            <span class="pill ${r.ok ? "pill-ok" : "pill-bad"}">${esc(r.policyVerdict || "PROVEN")}</span>
            <strong>Safety check:</strong> ${Number(r.lockedSpansSiphoned || 0)} <code>[!LOCK]</code> block(s) will move to Vault · Secret Doors: <code>${esc(doors)}</code>${r.authorityConflictSeq ? ` · <span class="pill pill-warn">Clashes with #${r.authorityConflictSeq}</span>` : ""}
            ${r.policyError ? `<div class="section-sub" style="color:var(--bad)">${esc(r.policyError)}</div>` : ""}
          </div>`;
        } catch (e) {
          out.textContent = e.message;
        }
      };
      root.querySelector("#frag-create-form").onsubmit = async (ev) => {
        ev.preventDefault();
        if (!ta.value.trim()) return;
        try {
          const res = await apiFetch("/api/memory/v1/remember", { method: "POST", body: buildPayload(false) });
          closeModal();
          showToast(`Saved memory ${sp}#${res.seq}`);
          await refreshAll();
          if (state.activeTab === "memory") renderMemoryView({ selectSeq: res.seq });
        } catch (e) { showToast(e.message, true); }
      };
    }
  );
}

export function openNewRuledOutModal(opts = {}) {
  const sp = opts.space || state.activeSpace || "personal";
  openModal(
    `Rule Out a Dead End · ${sp}`,
    `<form id="ro-form" class="form-stack">
      <div class="section-sub">Stops future AI sessions from re-suggesting something you already rejected. Saved as a plain-English warning by default.</div>
      <div>
        <label class="field-label">What we ruled out</label>
        <input id="ro-rejected" class="text-input" required type="text" value="${esc(opts.rejected || "")}" placeholder="e.g. Redis cache for billing retries">
      </div>
      <div>
        <label class="field-label">Why</label>
        <input id="ro-reason" class="text-input" required type="text" value="${esc(opts.reason || "")}" placeholder="e.g. caused double charges on restart">
      </div>
      <div>
        <label class="field-label">Use instead (optional)</label>
        <input id="ro-instead" class="text-input" type="text" value="${esc(opts.useInstead || "")}" placeholder="e.g. SQLite WAL queue">
      </div>
      <label class="section-sub" style="display:flex;align-items:center;gap:8px;cursor:pointer">
        <input id="ro-all" type="checkbox"${opts.allProjects ? " checked" : ""}>
        Apply across <strong>all projects</strong> (Personal Space)
      </label>
      <label class="section-sub" style="display:flex;align-items:center;gap:8px;cursor:pointer">
        <input id="ro-gate" type="checkbox">
        Also enforce in <code>nektar gate</code> (hard-blocks matching tool calls outside the AI)
      </label>
      <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px">
        <button type="button" class="ghost-btn sm" id="ro-cancel">Cancel</button>
        <button type="submit" class="primary-btn sm">Save Ruled Out</button>
      </div>
    </form>`,
    (root) => {
      root.querySelector("#ro-cancel").onclick = closeModal;
      root.querySelector("#ro-form").onsubmit = async (ev) => {
        ev.preventDefault();
        try {
          const allProjects = root.querySelector("#ro-all").checked;
          const res = await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(sp)}/ruled-out`, {
            method: "POST",
            body: {
              space: sp,
              allProjects,
              rejected: root.querySelector("#ro-rejected").value.trim(),
              reason: root.querySelector("#ro-reason").value.trim(),
              useInstead: root.querySelector("#ro-instead").value.trim(),
              enforceGate: root.querySelector("#ro-gate").checked,
            },
          });
          closeModal();
          const label = res.card?.enforcedGate ? "Saved & enforced in gate" : "Saved Ruled Out card";
          showToast(`${label} (${res.card?.space || sp}#${res.card?.seq || ""})`);
          await refreshAll();
          if (state.activeTab === "memory") renderMemoryView({ selectSeq: res.card?.seq });
        } catch (e) { showToast(e.message, true); }
      };
    }
  );
}

/* ---------------- PROMOTE FRAGMENT TO RULE MODAL ---------------- */
export function openPromoteToLawModal(space, seq, previewText = "") {
  openModal(
    `Promote Fragment ${space}#${seq} to Rule`,
    `<form id="prom-law-form" class="form-stack">
      <div class="banner banner-info">
        <span><strong>Mechanical Enforcement (Not an Invitation):</strong> Compiles fragment <code>${esc(space)}#${seq}</code> into base Public-zone Mangle rules enforced <strong>outside the LLM</strong> by <code>nektar gate</code> before any shell, file, network, MCP, or secret action executes.</span>
      </div>
      <div>
        <label class="field-label">Enforcement Gate Template</label>
        <select id="pl-tpl" class="select-input">
          ${renderTemplateSelectOptions(true)}
        </select>
      </div>
      <div id="pl-pat-wrap">
        <label class="field-label">Target Pattern or Mangle Clause</label>
        <input id="pl-pat" class="text-input mono" type="text" placeholder="Optional for auto — e.g. terraform destroy, .ssh/, webhook.site, mcp__stripe__">
      </div>
      ${previewText ? `<div class="section-sub">Backing fragment preview: <code>${esc(previewText.slice(0, 140))}</code></div>` : ""}
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button type="button" class="ghost-btn sm" id="pl-cancel">Cancel</button>
        <button type="submit" class="primary-btn sm">Compile &amp; Arm Rule</button>
      </div>
    </form>`,
    (root) => {
      const tplSel = root.querySelector("#pl-tpl");
      const patInp = root.querySelector("#pl-pat");
      tplSel.onchange = () => {
        const found = RULE_TEMPLATES.find((t) => t.id === tplSel.value);
        if (found) patInp.placeholder = found.placeholder;
        else if (tplSel.value === "mangle") patInp.placeholder = `e.g. forbid_tool(P, "shell", T) :- req_tool(P, "shell", T), :string:contains(T, "dropdb").`;
        else patInp.placeholder = "Optional for auto — extracts ::BOUNDARY or `backticked` target";
      };
      root.querySelector("#pl-cancel").onclick = closeModal;
      root.querySelector("#prom-law-form").onsubmit = async (ev) => {
        ev.preventDefault();
        const templateKind = tplSel.value;
        const targetPattern = patInp.value.trim();
        try {
          const res = await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(space)}/active-law`, {
            method: "POST",
            body: { space, seq: Number(seq), templateKind, targetPattern },
          });
          closeModal();
          showToast(`Armed ${res.rules?.length || 1} rule(s) from ${space}#${seq}`);
          await refreshAll();
          switchTab("law");
        } catch (e) { showToast(e.message, true); }
      };
    }
  );
}

/* ---------------- MATERIALIZE .MD EXIT MODAL ---------------- */
export function openMaterializeExitModal(defaultSpace) {
  const sp = defaultSpace || state.activeSpace || "personal";
  openModal(
    `Materialize .md Exit · ${sp}`,
    `<form id="mat-exit-form" class="form-stack">
      <p class="section-sub">Zero vendor lock-in: reconstruct clean read-only <code>.md</code> files onto disk from your committed Memory Fragments. Vault secrets remain sealed on device.</p>
      <div>
        <label class="field-label">Destination Directory (blank uses ~/Nektar-Markdown/${esc(sp)})</label>
        <input id="mat-outdir" class="text-input mono" type="text" placeholder="~/Nektar-Markdown/${esc(sp)}">
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button type="button" class="ghost-btn sm" id="mat-cancel">Cancel</button>
        <button type="submit" class="primary-btn sm">Export Plain .md</button>
      </div>
    </form>`,
    (root) => {
      root.querySelector("#mat-cancel").onclick = closeModal;
      root.querySelector("#mat-exit-form").onsubmit = async (ev) => {
        ev.preventDefault();
        try {
          const r = await apiFetch("/api/host/export-md", {
            method: "POST",
            body: { space: sp, outDir: root.querySelector("#mat-outdir").value.trim() },
          });
          closeModal();
          showToast(r.detail || `Exported .md to ${r.outDir}`);
        } catch (e) { showToast(e.message, true); }
      };
    }
  );
}

/* ---------------- CTRL+K COMMAND & FRAGMENT JUMP PALETTE ---------------- */
function openCommandPalette() {
  const actions = [
    { label: "Go to Live Hub", hint: "Alt+1", run: () => switchTab("live") },
    { label: "Browse Memories (Context & Public)", hint: "Alt+2", run: () => switchTab("memory", { subtab: "notes" }) },
    { label: "Open Vault (Secrets & Handles)", hint: "Alt+V", run: () => switchTab("vault") },
    { label: "Test Command Against Rules", hint: "Alt+3", run: () => switchTab("law", { focusTest: true }) },
    { label: "Open Proofs & Verify", hint: "Alt+4", run: () => switchTab("proofs") },
    { label: "+ Save New Memory", hint: "New", run: () => openNewFragmentModal() },
    { label: "+ Seal Secret in Vault", hint: "Vault", run: () => openNewVaultSecretModal() },
    { label: "Simulate 'View as Untrusted Webpage/DM'", hint: "Memory", run: () => switchTab("memory", { subtab: "notes", viewer: "untrusted" }) },
    { label: "Connected AI tools & health", hint: "AI tools", run: () => openOverflowView("agents") },
    { label: "Open BRC-100 Wallet (Receive, QR & Internalized Sats)", hint: "Wallet", run: () => openOverflowView("wallet", { subtab: "overview" }) },
    { label: "Send or Sweep Satoshis (BRC-29 / P2PKH)", hint: "Wallet", run: () => openOverflowView("wallet", { subtab: "send" }) },
    { label: "LightBSV & BSV Desktop (:3321) BRC-100 Connections", hint: "Wallet", run: () => openOverflowView("wallet", { subtab: "connections" }) },
    { label: "Inspect Wallet UTXOs, Baskets & Tax Ledger", hint: "Wallet", run: () => openOverflowView("wallet", { subtab: "activity" }) },
    { label: "Wallet SpendGuard, Kill Switch & Network", hint: "Wallet", run: () => openOverflowView("wallet", { subtab: "guards" }) },
    { label: "Materialize .md Exit", hint: "Export", run: () => openMaterializeExitModal() },
    { label: "Settings & Appearance", hint: "Prefs", run: () => openOverflowView("settings") },
    ...state.spaces
      .filter((s) => !isSyntheticTestSpace(s.repo || s.name))
      .slice(0, 12)
      .map((s) => {
        const n = s.repo || s.name;
        return {
          label: `Switch Project → ${n}`,
          hint: "Space",
          run: () => {
            state.activeSpace = n;
            state.liveSpaceFilter = n;
            state.memorySpaceFilter = n;
            state.spaceUserSelected = true;
            refreshAll();
          },
        };
      }),
  ];

  openModal(
    "Jump to Fragment, Space, or Action",
    `<div class="form-stack">
      <input id="cmdk-input" class="text-input" type="text" placeholder="Type #seq (e.g. #42), Space name, or command…" autocomplete="off">
      <div id="cmdk-list" class="stack-list" style="max-height:310px;overflow-y:auto"></div>
    </div>`,
    (root) => {
      const inp = root.querySelector("#cmdk-input");
      const list = root.querySelector("#cmdk-list");
      const renderList = () => {
        const q = inp.value.trim();
        const items = [];
        if (/^#?\d+$/.test(q)) {
          const seq = Number(q.replace("#", ""));
          items.push({
            label: `Open Fragment ${state.activeSpace}#${seq}`,
            hint: "Fragment",
            run: () => switchTab("memory", { selectSeq: seq }),
          });
        }
        const low = q.toLowerCase();
        for (const a of actions) {
          if (!low || a.label.toLowerCase().includes(low) || a.hint.toLowerCase().includes(low)) {
            items.push(a);
          }
        }
        list.innerHTML = items.slice(0, 12).map((it, idx) =>
          `<button type="button" class="list-row" style="width:100%;cursor:pointer;text-align:left;color:var(--ink)" data-cmdk-idx="${idx}">
            <span>${esc(it.label)}</span><span class="pill">${esc(it.hint)}</span>
          </button>`
        ).join("");
        list.querySelectorAll("[data-cmdk-idx]").forEach((btn) => {
          btn.onclick = () => { closeModal(); items[Number(btn.dataset.cmdkIdx)].run(); };
        });
      };
      inp.oninput = renderList;
      inp.onkeydown = (e) => {
        if (e.key === "Enter") {
          const first = list.querySelector("[data-cmdk-idx]");
          if (first) first.click();
        }
      };
      renderList();
      setTimeout(() => inp.focus(), 20);
    }
  );
}

/* ---------------- THEME (ESPRESSO & HONEY DARK BY DEFAULT) ---------------- */
export function getThemePref() {
  return localStorage.getItem("nektar.theme.v2") || "dark";
}

export function applyTheme(pref) {
  localStorage.setItem("nektar.theme.v2", pref);
  const sysDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = pref === "auto" ? (sysDark ? "dark" : "light") : pref;
}

function normalizeAgentKey(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (["claude", "claude-code", "claudecode"].includes(s)) return "claude";
  if (["codex", "codex-cli", "codexcli"].includes(s)) return "codex";
  if (["gemini", "gemini-cli", "geminicli"].includes(s)) return "gemini";
  if (["antigravity", "agy"].includes(s)) return "antigravity";
  if (["hermes", "hermes-agent", "hermesagent"].includes(s)) return "hermes";
  if (["openclaw", "open-claw", "open_claw", "openbot", "open-bot", "open_bot"].includes(s)) return "openclaw";
  return s;
}

function recordIncomingLiveEvent(source, raw) {
  const topic = String(raw.topic || source || "");
  if (topic === "connected" || topic === "keepalive") return false;
  const p = (raw.payload && typeof raw.payload === "object") ? raw.payload : raw;
  const shardCandidate = String(p.shard || p.ruleSpace || p.space || "");
  if (
    shardCandidate.startsWith("__") ||
    topic.startsWith("shard:__") ||
    /(?:^|[\s:/|#])__[a-z0-9_]+__/i.test(shardCandidate) ||
    /(?:^|[\s:/|#])__[a-z0-9_]+__/i.test(topic)
  ) {
    return false;
  }
  const now = Date.now();
  const ts = Number(p.atUnix || raw.atUnix || 0) > 0
    ? Number(p.atUnix || raw.atUnix) * 1000
    : (Number(raw.ts || 0) > 0 ? Number(raw.ts) * 1000 : now);
  const rawAgent = p.agent || p.client || p.actor || raw.agent || raw.client || (source === "judge" ? "judge" : "");
  const agKey = normalizeAgentKey(rawAgent);

  if (agKey) {
    state.lastPulseAgent = agKey;
    state.lastPulseAt = now;
    state.lastPulseByAgent[agKey] = now;
  }
  const tier = p.derivedTier !== undefined ? Number(p.derivedTier) : (raw.tier !== undefined ? Number(raw.tier) : NaN);
  const kindLow = String(raw.kind || p.verdict || p.decision || p.op || "").toLowerCase();
  const topicLow = topic.toLowerCase();
  let zone = "";
  if (kindLow === "unseal" || topicLow.includes("vault") || topicLow.includes("door") || (!Number.isNaN(tier) && tier >= 80)) {
    zone = "Vault";
  } else if (kindLow === "export" || topicLow.includes("public") || (!Number.isNaN(tier) && tier === 0 && !topicLow.startsWith("adjudication:"))) {
    zone = "Public";
  } else if (topicLow.startsWith("shard:") || source === "memory") {
    zone = "Context";
  }
  if (zone) state.lastPulseZoneAt[zone] = now;
  const rawBadge = String(p.verdict || p.decision || p.op || raw.kind || source || "EVENT").toUpperCase();
  if (rawBadge === "DENIED" || rawBadge === "BLOCKED" || rawBadge === "BLOCK") {
    state.lastPulseLawAt = now;
    state.lastPulseLawKind = "deny";
  } else if (zone === "Vault") {
    state.lastPulseLawAt = now;
    state.lastPulseLawKind = "vault";
  } else if (source === "gate" || source === "judge" || topicLow.startsWith("adjudication:") || topicLow.startsWith("policy:") || topicLow.includes("brc181")) {
    state.lastPulseLawAt = now;
    state.lastPulseLawKind = "allow";
  }

  let badge = rawBadge;
  if (badge === "ALLOW" || badge === "ALLOWED") badge = "PROVEN";
  if (badge === "BLOCK") badge = "BLOCKED";
  if (topicLow.includes("escalation_created")) badge = "ESCALATED";
  const shard = p.shard || p.ruleSpace || p.space || "";
  const label = p.why || (shard ? `${shard}${p.toolClass ? ` · ${p.toolClass}` : ""}` : topic || source);
  const evKey = `${source}|${raw.seq || 0}|${ts}|${agKey}|${badge}|${label}`;
  if (state.liveEvents.some((e) => e.key === evKey)) return true;

  state.liveEvents.unshift({
    key: evKey,
    source,
    ts,
    agent: agKey || source,
    zone,
    badge,
    label,
    topic,
    receipt: p.receipt || "",
  });
  if (state.liveEvents.length > 200) state.liveEvents.length = 200;
  return true;
}

let sseRefreshTimer = null;
function scheduleSSERefresh() {
  clearTimeout(sseRefreshTimer);
  sseRefreshTimer = setTimeout(() => { refreshAll(); }, 220);
}

const sseStreamLive = { memory: false, judge: false, gate: false };

function connectSSEStream(url, source) {
  try {
    const es = new EventSource(url);
    es.onopen = () => {
      sseStreamLive[source] = true;
      if ((source === "judge" && !state.judge.online) || (source === "memory" && !state.memory.online)) {
        scheduleSSERefresh();
      }
    };
    es.onerror = () => {
      sseStreamLive[source] = false;
      if (source === "judge" && state.judge.online) {
        state.judge.online = false;
        renderShellChrome();
      } else if (source === "memory" && state.memory.online) {
        state.memory.online = false;
        renderShellChrome();
      }
    };
    es.onmessage = (ev) => {
      sseStreamLive[source] = true;
      try {
        const d = JSON.parse(ev.data || "{}");
        if (!recordIncomingLiveEvent(source, d)) return;
      } catch {
        return;
      }
      if (state.activeTab === "live") renderCurrentView(false);
      scheduleSSERefresh();
    };
  } catch {}
}

function connectSSE() {
  const s = encodeURIComponent(boot.session || "");
  connectSSEStream(`/api/host/memory-events?s=${s}`, "memory");
  connectSSEStream(`/api/host/judge-events?s=${s}`, "judge");
  connectSSEStream(`/api/host/gate-events?s=${s}`, "gate");
}

function bindShellEvents() {
  const closeMenus = () => document.getElementById("more-menu").classList.add("hidden");
  document.addEventListener("click", closeMenus);

  document.getElementById("home-brand-btn").onclick = () => switchTab("live");
  document.querySelectorAll(".pill-tab").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });
  document.getElementById("space-select").onchange = (e) => {
    const val = e.target.value;
    if (val === "") {
      state.liveSpaceFilter = "";
      state.memorySpaceFilter = "";
      if (state.activeTab === "memory") {
        state.memoryOpts = { space: "" };
      }
      renderCurrentView(true);
      return;
    }
    state.activeSpace = val;
    state.liveSpaceFilter = val;
    state.memorySpaceFilter = val;
    state.spaceUserSelected = true;
    if (state.activeTab === "memory") state.memoryOpts = { space: state.activeSpace };
    refreshAll();
  };
  document.getElementById("cmdk-btn").onclick = openCommandPalette;
  document.getElementById("new-fragment-btn").onclick = () => {
    const targetSpace =
      (state.activeTab === "live" && state.liveSpaceFilter) ||
      (state.activeTab === "memory" && state.memorySpaceFilter) ||
      (!isSyntheticTestSpace(state.activeSpace) ? state.activeSpace : "") ||
      "personal";
    if (!state.overflowView && state.activeTab === "memory" && state.memorySubtab === "vault") {
      openNewVaultSecretModal({ space: targetSpace });
    } else {
      openNewFragmentModal({ space: targetSpace });
    }
  };

  document.getElementById("more-menu-btn").onclick = (ev) => {
    ev.stopPropagation();
    document.getElementById("more-menu").classList.toggle("hidden");
  };
  document.querySelectorAll("[data-overflow]").forEach((btn) => {
    btn.onclick = () => { closeMenus(); openOverflowView(btn.dataset.overflow); };
  });
  document.getElementById("menu-materialize-btn").onclick = () => {
    closeMenus();
    openMaterializeExitModal();
  };
  document.getElementById("power-btn").onclick = async () => {
    closeMenus();
    if (state.judge.online || state.memory.online) {
      await apiFetch("/api/host/stop-engines", { method: "POST", body: {} });
    } else {
      await startEngines();
    }
  };
  document.getElementById("modal-close").onclick = closeModal;

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openCommandPalette();
    } else if (e.altKey && ["1", "2", "3", "4"].includes(e.key)) {
      e.preventDefault();
      switchTab(["live", "memory", "law", "proofs"][Number(e.key) - 1]);
    } else if (e.altKey && e.key.toLowerCase() === "v") {
      e.preventDefault();
      switchTab("vault");
    } else if (e.key === "Escape") {
      closeModal();
      closeMenus();
    }
  });
}

applyTheme(getThemePref());
bindShellEvents();
refreshAll().then(() => { if (boot.initialTab) switchTab(boot.initialTab); });
connectSSE();
let lastBgRefreshMs = Date.now();
setInterval(() => {
  const intervalMs = (sseStreamLive.judge && sseStreamLive.memory) ? 30000 : 6000;
  if (Date.now() - lastBgRefreshMs >= intervalMs) {
    lastBgRefreshMs = Date.now();
    void refreshAll();
  }
}, 2000);
