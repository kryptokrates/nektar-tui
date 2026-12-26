import {
  state,
  esc,
  formatAge,
  renderMarkdownSafe,
  apiFetch,
  showToast,
  openModal,
  closeModal,
  switchTab,
  openNewFragmentModal,
  openNewRuledOutModal,
  openPromoteToLawModal,
  refreshAll,
  syncShellSpaceControls,
  isSyntheticTestSpace,
} from "./app.js";
import {
  renderVaultInsideMemory,
  clearVaultReveal,
  getVaultTotalCount,
} from "./vault_view.js";
import {
  KNOWN_AGENT_LABELS,
  getVerifiedConnections,
  getInstalledConnections,
} from "./connections.js";

const AGENT_LABELS = Object.assign(
  {
    "claude-code": "Claude Code",
  },
  KNOWN_AGENT_LABELS
);

const memoryState = {
  spaceFilter: "", // "" = All projects unified feed
  space: "",
  viewerKind: "owner",
  viewerClient: "",
  viewerKeyring: "",
  query: "",
  since: "",
  domain: "",
  zone: "",
  ruledOutOnly: false,
  whyOpen: false,
  selectedSpace: "",
  selectedSeq: 0,
  editingInline: false,
  editDraftText: "",
  historyOpen: null, // null = auto (open when version > 1), boolean = explicit user toggle
  historyLoading: false,
  historyKey: "",
  historyNodes: [],
  historyExpandedVer: 0,
  recordOpen: false,
  moreOpen: false,
  fragMenuOpen: false,
  feedSpaces: [],
  vaultTotal: 0,
  keyrings: [],
  viewRes: null,
  viewError: "",
  recallExplain: null,
  explore: null,
  exploreFallback: false,
  exploreError: "",
  navStack: [],
  navIndex: -1,
  pinnedJump: false,
  listScrollTop: 0,
  lastPaintedFingerprint: "",
  freshVerdicts: {},
};

let searchDebounceTimer = null;
let outsideMenuBound = false;

export function freshnessBadgeClass(badge) {
  if (badge === "green") return "pill-ok";
  if (badge === "red") return "pill-bad";
  if (badge === "orange") return "pill-warn";
  return "";
}

export function formatFreshnessVerdict(v) {
  const statusLabels = {
    CURRENT_AT_TIP: "Current",
    LATEST_BATCH_UNSPENT: "Latest batch (unspent)",
    SUPERSEDED: "Outdated",
    CONTRADICTED: "Outdated",
    FORGOTTEN: "Outdated",
    NEW_BATCHES_UNWITNESSED: "Newer batch unverified",
    EQUIVOCATION_DETECTED: "Fork conflict",
    UNCHECKED_SNAPSHOT: "Snapshot",
  };
  const badgeFallback = { green: "Current", red: "Outdated", orange: "Newer batches", gray: "Snapshot" };
  return {
    label: statusLabels[v.status] || badgeFallback[v.badge] || v.status || "Snapshot",
    badge: v.badge || "gray",
    status: v.status || "UNCHECKED_SNAPSHOT",
    summary: v.summary || "",
    latestUtxo: v.latestUtxo || null,
  };
}

export function renderFreshnessUTXOPanel(fv) {
  if (!fv || !fv.latestUtxo) return "";
  const u = fv.latestUtxo;
  const shortHex = (s) => (s && s.length > 16 ? `${s.slice(0, 12)}...${s.slice(-4)}` : (s || "none"));
  const stateLabel = u.unspent ? "UNSPENT" : "SPENT";
  const hopNote = u.hops > 0 ? ` · ${u.hops} hop(s)` : "";
  const extra = u.closedOrReanchored ? " · closed/reanchored" : (u.truncated ? " · truncated" : "");
  return `
    <details class="spine-bar" style="margin-top:8px">
      <summary class="section-sub" style="cursor:pointer">
        <strong>Latest on-chain output:</strong> ${esc(shortHex(u.txid))}:${Number(u.outputIndex || 0)} · ${esc(stateLabel)}${esc(hopNote)}${esc(extra)} (N=${Number(u.n || 0)}, size=${Number(u.size || 0)})
      </summary>
      <div class="section-sub mono" style="padding-top:6px;line-height:1.5;word-break:break-all">
        <div>txid: ${esc(u.txid || "none")}:${Number(u.outputIndex || 0)}</div>
        <div>owner: ${esc(shortHex(u.ownerPub))} · N=${Number(u.n || 0)} · size=${Number(u.size || 0)}</div>
        <div>R: ${esc(shortHex(u.R))} · StateHash: ${esc(shortHex(u.stateHash))} · MmrRoot: ${esc(shortHex(u.mmrRoot))}</div>
        <div style="font-family:inherit;margin-top:3px">Hashes and counters only, zero plaintext on-chain. Fragment status uses the blinded SMT proof when available.</div>
      </div>
    </details>`;
}

function bindGlobalOutsideMenuClose() {
  if (outsideMenuBound) return;
  outsideMenuBound = true;
  document.addEventListener("click", () => {
    let changed = false;
    if (memoryState.moreOpen) {
      memoryState.moreOpen = false;
      changed = true;
    }
    if (memoryState.fragMenuOpen) {
      memoryState.fragMenuOpen = false;
      changed = true;
    }
    if (changed) {
      const pop1 = document.getElementById("br-more-pop");
      if (pop1) pop1.classList.add("hidden");
      const pop2 = document.getElementById("br-frag-pop");
      if (pop2) pop2.classList.add("hidden");
    }
  });
}

function pushNavEntry(space, seq) {
  const sp = String(space || "").trim();
  const n = Number(seq || 0);
  if (!sp || n <= 0) return;
  const cur = memoryState.navStack[memoryState.navIndex];
  if (cur && cur.space === sp && cur.seq === n) return;
  const next = memoryState.navStack.slice(0, memoryState.navIndex + 1);
  next.push({ space: sp, seq: n });
  if (next.length > 32) next.shift();
  memoryState.navStack = next;
  memoryState.navIndex = next.length - 1;
}

function captureListScroll(root) {
  const listEl = root && root.querySelector(".mem-list");
  if (listEl) memoryState.listScrollTop = listEl.scrollTop;
}

function restoreListScroll(root) {
  const listEl = root && root.querySelector(".mem-list");
  if (listEl && memoryState.listScrollTop > 0) {
    listEl.scrollTop = memoryState.listScrollTop;
  }
}

function computeStateFingerprint() {
  const vr = memoryState.viewRes || {};
  const frags = vr.fragments || [];
  const head = frags
    .slice(0, 40)
    .map((f) => `${f.space}#${f.seq}:${f.version || 1}:${f.accessZone}:${f.freshnessStatus || ""}:${f.isAuthority ? 1 : 0}:${f.paused ? 1 : 0}:${f.visible ? 1 : 0}`)
    .join("|");
  const exp = memoryState.explore;
  const expSig = exp
    ? `${exp.space}#${exp.seq}:${(exp.ancestors || []).length}:${(exp.descendants || []).length}:${(exp.backlinks || []).length}:${exp.commitHash || ""}`
    : "none";
  return [
    memoryState.spaceFilter,
    memoryState.viewerKind,
    memoryState.viewerClient,
    memoryState.viewerKeyring,
    memoryState.query,
    memoryState.since,
    memoryState.zone,
    memoryState.ruledOutOnly ? "ro" : "all",
    memoryState.selectedSpace,
    memoryState.selectedSeq,
    frags.length,
    head,
    expSig,
    memoryState.historyNodes.length,
    memoryState.viewError,
  ].join("::");
}

export async function renderMemoryView(opts = {}) {
  bindGlobalOutsideMenuClose();
  const root = document.getElementById("view-memory");
  if (!root) return;

  if (opts.subtab === "vault" || String(opts.zone || "").toLowerCase().includes("vault")) {
    state.memorySubtab = "vault";
  } else if (
    opts.subtab === "notes" ||
    opts.zone !== undefined ||
    opts.selectSeq ||
    opts.seq ||
    opts.viewer
  ) {
    state.memorySubtab = "notes";
    clearVaultReveal();
  }

  if (opts.space !== undefined) {
    memoryState.spaceFilter = opts.space || "";
    state.memorySpaceFilter = memoryState.spaceFilter;
    if (opts.space) state.activeSpace = opts.space;
    memoryState.editingInline = false;
    memoryState.historyOpen = null;
    memoryState.historyNodes = [];
    memoryState.historyKey = "";
    memoryState.listScrollTop = 0;
  } else if (state.memorySpaceFilter !== memoryState.spaceFilter) {
    memoryState.spaceFilter = state.memorySpaceFilter || "";
  }

  syncShellSpaceControls();

  if (state.memorySubtab === "vault") {
    const notesTotalFallback = collectProjectChips().reduce((acc, c) => acc + Number(c.totalCount || 0), 0) ||
      (Number(state.hygiene?.publicNotes || 0) + Number(state.hygiene?.workingMemoryNotes || 0));
    await renderVaultInsideMemory(
      root,
      Object.assign({}, opts, { space: memoryState.spaceFilter }),
      {
        renderHeaderHTML: (vaultChips, vaultTotal) =>
          renderUnifiedMemorySubnavHTML("vault", vaultChips, notesTotalFallback, vaultTotal),
        bindHeaderEvents: (r) => bindUnifiedSubnavEvents(r),
        onSelectProject: (nextSp) => applySharedProjectSelection(nextSp),
      }
    );
    return;
  }

  // Background 5s refresh guard: never disrupt active inline editing, open menus, or active text selection.
  if (opts.background) {
    if (memoryState.editingInline || memoryState.moreOpen || memoryState.fragMenuOpen) return;
    const selText = window.getSelection ? String(window.getSelection() || "") : "";
    if (selText.length > 0) return;
  }

  captureListScroll(root);

  if (opts.viewer) {
    memoryState.viewerKind = opts.viewer;
    memoryState.viewerClient = opts.clientId || "claude";
    memoryState.viewerKeyring = opts.clearanceRoot || "";
  }
  if (opts.zone !== undefined && !String(opts.zone).toLowerCase().includes("vault")) {
    memoryState.zone = opts.zone;
    memoryState.ruledOutOnly = false;
  }
  const selSeqOpt = opts.selectSeq || opts.seq;
  if (selSeqOpt) {
    const targetSp = opts.selectSpace || opts.space || memoryState.spaceFilter || state.activeSpace || "personal";
    memoryState.selectedSpace = targetSp;
    memoryState.selectedSeq = Number(selSeqOpt);
    memoryState.pinnedJump = true;
    memoryState.editingInline = false;
    memoryState.historyOpen = null;
    if (!opts.skipNavPush) {
      pushNavEntry(targetSp, memoryState.selectedSeq);
    }
  }

  const activeSp = memoryState.spaceFilter || memoryState.selectedSpace || state.activeSpace || "personal";
  memoryState.space = activeSp;
  await loadMemoryData(activeSp);

  if (opts.background) {
    const nextFp = computeStateFingerprint();
    if (nextFp === memoryState.lastPaintedFingerprint && root.children.length > 0) {
      return;
    }
  }

  paintMemoryStage(root, memoryState.selectedSpace || activeSp, Boolean(opts.preserveSearchInput));
}

async function callMemoryRPC(payload) {
  const res = await apiFetch("/api/memory/v1/rpc", {
    method: "POST",
    body: payload,
  });
  return res && typeof res.result === "object" && res.result !== null ? res.result : res;
}

async function fetchFragmentExplore(sp, seq) {
  const encSp = encodeURIComponent(sp);
  try {
    const data = await apiFetch(`/api/memory/v1/spaces/${encSp}/fragments/${seq}/explore`);
    return { data, fallback: false, error: "" };
  } catch (err) {
    if (err && err.status === 404) {
      try {
        const lin = await apiFetch(`/api/memory/v1/spaces/${encSp}/fragments/${seq}/lineage`);
        return {
          data: {
            space: sp,
            seq,
            root: { space: sp, seq, commitHash: lin.commitHash || "" },
            ancestors: [],
            descendants: [],
            edges: [],
            receipts: [],
            backlinks: [],
            vertices: lin.vertices || [],
            freshness: lin.freshness || null,
            epistemicBasis: lin.epistemicBasis || "",
            decayRemainingSec: lin.decayRemainingSec || 0,
            commitHash: lin.commitHash || "",
          },
          fallback: true,
          error: "",
        };
      } catch (lErr) {
        return { data: null, fallback: true, error: String(lErr?.message || "Could not load memory connections.") };
      }
    }
    return { data: null, fallback: false, error: String(err?.message || "Could not load memory details.") };
  }
}

async function fetchHistoryForSelected(sp, seq, forceFetch = false) {
  const key = `${sp}#${seq}`;
  if (!sp || seq <= 0) {
    memoryState.historyNodes = [];
    memoryState.historyKey = "";
    return;
  }
  if (!forceFetch && memoryState.historyKey === key && memoryState.historyNodes.length > 0) {
    return;
  }
  try {
    const res = await callMemoryRPC({ op: "memory.history", space: sp, seq });
    const list = Array.isArray(res.history) ? res.history : (Array.isArray(res.versions) ? res.versions : []);
    memoryState.historyNodes = list;
    memoryState.historyKey = key;
    if (!memoryState.historyExpandedVer || !list.some((n) => Number(n.version) === Number(memoryState.historyExpandedVer))) {
      memoryState.historyExpandedVer = list.length ? Number(list[list.length - 1].version || list.length) : 0;
    }
  } catch {
    memoryState.historyNodes = [];
    memoryState.historyKey = key;
  }
}

function mapRPCCardToFragment(c) {
  const zLabel = c.zone === "public" || c.zoneLabel === "Public" ? "Public" : "Context";
  return {
    space: c.space,
    seq: Number(c.seq),
    hdp: c.hdp || "",
    zone: c.zone || (zLabel === "Public" ? "public" : "context"),
    accessZone: zLabel,
    domain: c.domain || "default",
    epoch: c.epoch || 1,
    previewText: c.text || "",
    createdAt: c.createdAt || 0,
    anchorTxid: c.anchorTxid || "",
    version: Number(c.version || 1),
    hasHistory: Boolean(c.hasHistory || Number(c.version || 1) > 1),
    author: c.author || "",
    authorLabel: c.authorLabel || "",
    isHumanTruth: Boolean(c.isHumanTruth),
    isAuthority: Boolean(c.isHumanTruth),
    epistemicBasis: c.epistemicBasis || (c.isHumanTruth ? "owner_asserted" : ""),
    freshnessStatus: c.freshnessStatus || "",
    canEdit: c.canEdit !== false,
    canMakePublic: c.canMakePublic !== false,
    publicBlockReason: c.publicBlockReason || "",
    visible: true,
  };
}

function filterBySince(frags, sinceCode) {
  if (!sinceCode) return frags;
  const secMap = { "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400 };
  const win = secMap[sinceCode];
  if (!win) return frags;
  const cutoffSec = Math.floor(Date.now() / 1000) - win;
  return frags.filter((f) => {
    const raw = Number(f.createdAt || 0);
    if (!raw) return true;
    const sec = raw > 1e11 ? Math.floor(raw / 1000) : raw;
    return sec >= cutoffSec;
  });
}

async function loadSelectedFragmentDetails(sp, selFrag) {
  if (!selFrag || selFrag.seq <= 0 || !sp) {
    memoryState.explore = null;
    memoryState.exploreFallback = false;
    memoryState.exploreError = "";
    memoryState.historyNodes = [];
    memoryState.historyKey = "";
    return;
  }
  const wantHist =
    memoryState.viewerKind === "owner" &&
    selFrag.visible !== false &&
    (Boolean(selFrag.hasHistory) || Number(selFrag.version || 1) > 1 || memoryState.historyOpen === true);

  const [expRes] = await Promise.all([
    fetchFragmentExplore(sp, selFrag.seq),
    wantHist ? fetchHistoryForSelected(sp, selFrag.seq, false) : Promise.resolve(),
  ]);
  memoryState.explore = expRes.data;
  memoryState.exploreFallback = expRes.fallback;
  memoryState.exploreError = expRes.error;

  const rootVer = Number(expRes.data?.root?.version || selFrag.version || 1);
  if (!wantHist && memoryState.viewerKind === "owner" && (rootVer > 1 || memoryState.historyOpen === true)) {
    await fetchHistoryForSelected(sp, selFrag.seq, false);
  } else if (!wantHist && rootVer <= 1 && memoryState.historyOpen !== true) {
    memoryState.historyNodes = [];
    memoryState.historyKey = "";
  }
}

async function loadMemoryData(sp) {
  memoryState.viewError = "";
  const krSpace = memoryState.spaceFilter || sp || "personal";
  const krPromise = apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(krSpace)}/keyrings`).catch(() => ({ keyrings: [] }));

  let viewRes = null;
  if (memoryState.viewerKind === "owner") {
    const zonesReq = memoryState.zone
      ? [memoryState.zone.toLowerCase() === "public" ? "public" : "context"]
      : ["context", "public"];
    const rpcRes = await callMemoryRPC({
      op: "memory.feed",
      spaces: memoryState.spaceFilter ? [memoryState.spaceFilter] : [],
      zones: zonesReq,
      search: memoryState.query,
      limit: 120,
    }).catch((err) => {
      memoryState.viewError = String(err?.message || "Could not load memories.");
      return null;
    });
    if (rpcRes && Array.isArray(rpcRes.items)) {
      const rawSpaces = Array.isArray(rpcRes.spaces) ? rpcRes.spaces : [];
      memoryState.feedSpaces = rawSpaces.filter(
        (s) => s && s.name && (!isSyntheticTestSpace(s.name) || s.name === memoryState.spaceFilter)
      );
      memoryState.vaultTotal = Number(rpcRes.vaultTotal || 0);
      const rawItems = memoryState.spaceFilter
        ? rpcRes.items
        : rpcRes.items.filter((it) => !isSyntheticTestSpace(it.space));
      const frags = filterBySince(rawItems.map(mapRPCCardToFragment), memoryState.since);
      viewRes = {
        fragments: frags,
        visibleCount: frags.length,
        sealedCount: memoryState.vaultTotal,
      };
    } else {
      viewRes = { fragments: [], visibleCount: 0, sealedCount: 0 };
    }
  } else {
    const simSp = memoryState.spaceFilter || sp || "personal";
    viewRes = await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(simSp)}/view-as`, {
      method: "POST",
      body: {
        space: simSp,
        viewerKind: memoryState.viewerKind,
        clientId: memoryState.viewerClient,
        clearanceRoot: memoryState.viewerKeyring,
        query: memoryState.query,
        domain: memoryState.domain,
        zone: memoryState.zone,
        limit: 120,
      },
    }).catch((err) => {
      memoryState.viewError = String(err?.message || "Could not load simulated view.");
      return { fragments: [], currentEpoch: 1, activeLawCount: 0, visibleCount: 0, sealedCount: 0 };
    });
    viewRes.fragments = filterBySince(
      (viewRes.fragments || [])
        .map((f) => Object.assign({}, f, { space: f.space || simSp, accessZone: zoneLabelFromItem(f) }))
        .filter((f) => f.accessZone !== "Vault"),
      memoryState.since
    );
  }

  const krRes = await krPromise;
  memoryState.keyrings = krRes.keyrings || [];
  memoryState.viewRes = viewRes;

  if (memoryState.query && memoryState.whyOpen) {
    memoryState.recallExplain = await apiFetch("/api/memory/v1/recall", {
      method: "POST",
      body: {
        space: memoryState.spaceFilter || "",
        query: memoryState.query,
        domain: memoryState.domain,
        since: memoryState.since,
        explain: true,
        ownerView: memoryState.viewerKind === "owner",
        limit: 20,
      },
    }).catch(() => null);
  } else {
    memoryState.recallExplain = null;
  }

  const allFrags = viewRes.fragments || [];
  const visiblePool = memoryState.ruledOutOnly ? allFrags.filter(isRuledOutFrag) : allFrags;
  const matchesSelected = (f) =>
    f.seq === memoryState.selectedSeq &&
    (!memoryState.selectedSpace || !f.space || f.space === memoryState.selectedSpace);

  if (!memoryState.selectedSeq || (!memoryState.pinnedJump && !visiblePool.some(matchesSelected))) {
    if (visiblePool.length) {
      memoryState.selectedSeq = visiblePool[0].seq;
      memoryState.selectedSpace = visiblePool[0].space || sp;
    } else {
      memoryState.selectedSeq = 0;
    }
  }

  const expSpace = memoryState.selectedSpace || sp;
  const selObj =
    visiblePool.find(matchesSelected) ||
    (memoryState.selectedSeq > 0 ? { space: expSpace, seq: memoryState.selectedSeq, visible: true } : null);
  await loadSelectedFragmentDetails(expSpace, selObj);
}

/* ---------------- HUMAN-FIRST TEXT & STRUCTURED BLOCK FORMATTERS ---------------- */

function isRuledOutFrag(f) {
  return Boolean(f && (f.class === "ruled_out" || String(f.previewText || "").includes("::EXCLUDE{")));
}

function parseStructuredLine(line) {
  const t = String(line || "").trim();
  // Match ::KIND @topic{...} or ::KIND{...}
  const m = t.match(/^::([A-Z_]+)(?:\s+@([a-zA-Z0-9_./-]+))?\s*\{([\s\S]*)\}$/);
  if (!m) return null;
  const kind = m[1].toUpperCase();
  const topic = m[2] || "";
  const inner = m[3].trim();
  const pairs = [];
  const sep = inner.includes("|") ? "|" : ",";
  for (const part of inner.split(sep)) {
    const idx = part.indexOf(":");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim().replace(/^"(.*)"$/, "$1");
      if (k && v) pairs.push({ k, v });
    }
  }
  return { kind, topic, pairs, raw: t };
}

export function extractReadableTitle(text, fallback) {
  const lines = String(text || "")
    .replace(/^\[⚠[^\]]+\]\s*/g, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const raw of lines) {
    const st = parseStructuredLine(raw);
    if (st) {
      const byKey = Object.fromEntries(st.pairs.map((p) => [p.k.toLowerCase(), p.v]));
      if (st.kind === "EXCLUDE") {
        const target = byKey.rejected || byKey.target || byKey.what || st.pairs[0]?.v || "";
        if (target) return `Avoid: ${target}`.slice(0, 88);
      }
      if (st.kind === "DECIDE") {
        const choice = byKey.choice || byKey.value || st.pairs[0]?.v || "";
        const key = byKey.key || st.topic || "";
        if (choice) return (key ? `${key}: ${choice}` : `Decision: ${choice}`).slice(0, 88);
      }
      if (st.kind === "BOUNDARY") {
        const rule = byKey.never || byKey.must || byKey.rule || st.pairs[0]?.v || "";
        if (rule) return (byKey.never ? `Never ${rule}` : rule).slice(0, 88);
      }
      if (st.pairs.length) {
        return st.pairs.map((p) => `${p.k}: ${p.v}`).join(" · ").slice(0, 88);
      }
    }
    const clean = raw.replace(/^[#>*\-\s]+/, "").replace(/`+/g, "").trim();
    if (clean && !clean.startsWith("{{NEKTAR_LOCK:") && clean !== "[🔒 Moved to Vault]") {
      return clean.slice(0, 88);
    }
  }
  return fallback;
}

function renderFriendlyMemoryBody(rawText) {
  const lines = String(rawText || "").replace(/\r\n/g, "\n").split("\n");
  const structuredCards = [];
  const proseLines = [];
  let inCode = false;

  for (const ln of lines) {
    const t = ln.trim();
    if (t.startsWith("```")) {
      inCode = !inCode;
      proseLines.push(ln);
      continue;
    }
    if (!inCode && t.startsWith("::")) {
      const st = parseStructuredLine(t);
      if (st && st.pairs.length > 0) {
        structuredCards.push(st);
        continue;
      }
    }
    proseLines.push(ln);
  }

  const kindMeta = {
    EXCLUDE: { title: "Ruled out", tone: "is-bad" },
    DECIDE: { title: "Decision", tone: "is-amber" },
    BOUNDARY: { title: "Boundary", tone: "is-amber" },
    FACT: { title: "Fact", tone: "is-ok" },
    RULE: { title: "Rule", tone: "is-ok" },
  };
  const keyFriendly = {
    rejected: "Avoid",
    why: "Reason",
    reason: "Reason",
    use_instead: "Use instead",
    instead: "Use instead",
    choice: "Chosen",
    key: "Topic",
    never: "Never",
    id: "Scope",
  };

  const cardsHTML = structuredCards
    .map((st) => {
      const meta = kindMeta[st.kind] || { title: st.kind.charAt(0) + st.kind.slice(1).toLowerCase(), tone: "" };
      const topicNote = st.topic ? ` · ${esc(st.topic)}` : "";
      const rows = st.pairs
        .map((p) => {
          const kLabel = keyFriendly[p.k.toLowerCase()] || (p.k.charAt(0).toUpperCase() + p.k.slice(1).replace(/_/g, " "));
          return `<div class="mem-struct-row"><span class="mem-struct-k">${esc(kLabel)}</span><span class="mem-struct-v">${esc(p.v)}</span></div>`;
        })
        .join("");
      return `<div class="mem-struct-block ${meta.tone}">
        <div class="mem-struct-head">${esc(meta.title)}${topicNote}</div>
        ${rows}
      </div>`;
    })
    .join("");

  const remaining = proseLines.join("\n").trim();
  const proseHTML = remaining ? renderMarkdownSafe(remaining) : "";
  return `${cardsHTML}${proseHTML}`;
}

function humanizeSealReason(raw) {
  const s = String(raw || "").trim();
  if (!s) return "Hidden from this viewer";
  const low = s.toLowerCase();
  if (low.includes("vault") || low.includes("level 80")) return "Stored separately in Vault";
  if (low.includes("domain")) return "Outside this key's allowed topics";
  if (low.includes("epoch")) return "Saved after this key's time window";
  if (low.includes("untrusted") || low.includes("stranger")) return "Private to your local AI agents";
  if (low.includes("paused")) return "Paused for AI agents";
  return s;
}

function zoneLabelFromItem(item) {
  const raw = String(item?.zone || item?.accessZone || "").trim();
  const low = raw.toLowerCase();
  if (raw === "Public" || low === "public") return "Public";
  if (raw === "Vault" || low === "vault" || low.includes("lock") || low.includes("secret")) return "Vault";
  if (raw === "Context" || low === "context") return "Context";
  const hasLevel = item && item.level !== undefined && item.level !== null && item.level !== "";
  if (hasLevel) {
    const lvl = Number(item.level);
    if (lvl >= 80) return "Vault";
    if (lvl === 0) return "Public";
  }
  return "Context";
}

function hasExplicitZone(item) {
  if (!item) return false;
  if (item.zone || item.accessZone) return true;
  return item.level !== undefined && item.level !== null && item.level !== "";
}

function shortHash(val, len = 14) {
  const s = String(val || "").trim();
  if (!s) return "";
  return s.length > len ? `${s.slice(0, len)}...` : s;
}

function friendlyAuthor(sel, expRoot) {
  const raw = String(sel.authorLabel || expRoot.authorLabel || sel.author || expRoot.author || "").trim();
  if (!raw || raw.toLowerCase() === "owner" || raw.toLowerCase() === "local" || raw.toLowerCase() === "human") {
    return "you";
  }
  if (raw.toLowerCase().startsWith("you")) return raw;
  const low = raw.toLowerCase();
  return AGENT_LABELS[low] || raw;
}

function resolveSelectedFragment(sp, frags) {
  const hit = frags.find(
    (f) => f.seq === memoryState.selectedSeq && (!memoryState.selectedSpace || !f.space || f.space === memoryState.selectedSpace)
  );
  if (hit) return hit;
  if (
    memoryState.pinnedJump &&
    memoryState.selectedSeq > 0 &&
    memoryState.explore &&
    memoryState.explore.seq === memoryState.selectedSeq &&
    memoryState.explore.root
  ) {
    const r = memoryState.explore.root;
    const zone = zoneLabelFromItem(r);
    const isOwner = memoryState.viewerKind === "owner";
    const isVault = zone === "Vault";
    return {
      space: r.space || memoryState.selectedSpace || sp,
      seq: r.seq || memoryState.selectedSeq,
      accessZone: zone,
      domain: r.domain || "default",
      epoch: r.epoch || 1,
      hdp: r.hdp || "",
      leaf: r.leaf || "",
      path: r.path || "",
      class: r.class || "",
      anchorTxid: r.anchorTxid || "",
      version: Number(r.version || 1),
      hasHistory: Boolean(r.hasHistory || Number(r.version || 1) > 1),
      author: r.author || "",
      authorLabel: r.authorLabel || "",
      previewText: isOwner && !isVault ? (r.text || "") : "",
      visible: isOwner && !isVault && !r.dangling,
      sealReason: r.dangling
        ? "Missing memory reference"
        : isVault
          ? "Stored separately in Vault"
          : r.forgotten
            ? "Removed memory"
            : "Hidden from this viewer",
      dangling: Boolean(r.dangling),
      forgotten: Boolean(r.forgotten),
      syntheticFromExplore: true,
    };
  }
  return null;
}

/* ---------------- MAIN RENDER: AIRY TOP BAR + 2-PANE READER ---------------- */

function collectProjectChips() {
  if (memoryState.feedSpaces.length) return memoryState.feedSpaces;
  return (state.spaces || [])
    .map((s) => ({ name: s.repo || s.name, totalCount: Number(s.noteCount || 0) }))
    .filter((s) => s.name && (!isSyntheticTestSpace(s.name) || s.name === memoryState.spaceFilter) && String(s.name).toLowerCase() !== "brain");
}

function renderUnifiedMemorySubnavHTML(activeSubtab, projectChips, notesTotal, vaultTotal) {
  const activeTotal = projectChips.reduce((acc, c) => acc + Number(c.totalCount || 0), 0);
  const showProjects = projectChips.length > 1 || Boolean(memoryState.spaceFilter);
  const projectsHTML = showProjects
    ? `<div class="mem-projects" role="navigation" aria-label="Filter by project">
        <button type="button" class="mem-proj-chip${memoryState.spaceFilter === "" ? " is-active" : ""}" data-space-pill="">All projects${activeTotal ? ` <span class="num">${activeTotal}</span>` : ""}</button>
        ${projectChips
          .map(
            (c) =>
              `<button type="button" class="mem-proj-chip${memoryState.spaceFilter === c.name ? " is-active" : ""}" data-space-pill="${esc(c.name)}">${esc(c.name)}${c.totalCount ? ` <span class="num">${c.totalCount}</span>` : ""}</button>`
          )
          .join("")}
      </div>`
    : "";

  return `
    <div class="mem-subnav-row">
      <div class="mem-subtabs" role="tablist" aria-label="Memory sections">
        <button type="button" class="mem-subtab${activeSubtab === "notes" ? " is-active" : ""}" role="tab" aria-selected="${activeSubtab === "notes" ? "true" : "false"}" data-mem-subtab="notes">
          <span>Memories</span>${notesTotal ? `<span class="mem-subtab-num num">${notesTotal}</span>` : ""}
        </button>
        <button type="button" class="mem-subtab is-vault-tab${activeSubtab === "vault" ? " is-active" : ""}" role="tab" aria-selected="${activeSubtab === "vault" ? "true" : "false"}" data-mem-subtab="vault">
          <span>Vault</span>${vaultTotal ? `<span class="mem-subtab-num num">${vaultTotal}</span>` : ""}
        </button>
      </div>
      ${projectsHTML}
    </div>`;
}

function applySharedProjectSelection(nextSp) {
  const clean = nextSp || "";
  memoryState.spaceFilter = clean;
  state.memorySpaceFilter = clean;
  memoryState.selectedSeq = 0;
  memoryState.selectedSpace = clean;
  memoryState.pinnedJump = false;
  memoryState.editingInline = false;
  memoryState.historyOpen = null;
  memoryState.listScrollTop = 0;
  if (clean) {
    state.activeSpace = clean;
    state.liveSpaceFilter = clean;
    state.spaceUserSelected = true;
  } else {
    state.liveSpaceFilter = "";
  }
  syncShellSpaceControls();
  void renderMemoryView({ space: clean });
}

function bindUnifiedSubnavEvents(root) {
  root.querySelectorAll("[data-mem-subtab]").forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.memSubtab === "vault" ? "vault" : "notes";
      if (state.memorySubtab === next) return;
      if (next !== "vault") clearVaultReveal();
      state.memorySubtab = next;
      memoryState.lastPaintedFingerprint = "";
      syncShellSpaceControls();
      void renderMemoryView({ subtab: next, space: memoryState.spaceFilter });
    };
  });
  root.querySelectorAll("[data-space-pill]").forEach((b) => {
    b.onclick = () => applySharedProjectSelection(b.dataset.spacePill || "");
  });
}

function paintMemoryStage(root, sp, onlyUpdateWorkspace = false) {
  const vr = memoryState.viewRes || { fragments: [] };
  const allFrags = vr.fragments || [];
  const frags = memoryState.ruledOutOnly ? allFrags.filter(isRuledOutFrag) : allFrags;
  const sel = resolveSelectedFragment(sp, frags);
  const selSpace = (sel && sel.space) || memoryState.spaceFilter || sp;
  const spObj = state.spaces.find((s) => (s.repo || s.name) === selSpace) || { state: "active" };
  const spPaused = spObj.state === "paused";

  if (onlyUpdateWorkspace && root.querySelector("#mem-workspace-mount")) {
    const wsMount = root.querySelector("#mem-workspace-mount");
    wsMount.innerHTML = renderWorkspaceHTML(selSpace, frags, sel);
    const clearBtn = root.querySelector("#br-q-clear");
    if (clearBtn) clearBtn.classList.toggle("hidden", !memoryState.query);
    bindWorkspaceEvents(root, selSpace, sel);
    restoreListScroll(root);
    memoryState.lastPaintedFingerprint = computeStateFingerprint();
    return;
  }

  const viewerVal =
    memoryState.viewerKind === "agent"
      ? `agent:${memoryState.viewerClient}`
      : memoryState.viewerKind === "keyring"
        ? `keyring:${memoryState.viewerKeyring}`
        : memoryState.viewerKind;

  const lensMode = memoryState.ruledOutOnly ? "ruled_out" : (memoryState.zone || "all");

  const liveVerifiedAgents = getVerifiedConnections();
  const liveInstalledAgents = getInstalledConnections();
  const dynamicAgents = (liveVerifiedAgents.length ? liveVerifiedAgents : liveInstalledAgents).map((c) => [
    c.id,
    c.connected ? `${c.label} (connected)` : c.label,
  ]);
  if (
    memoryState.viewerKind === "agent" &&
    memoryState.viewerClient &&
    !dynamicAgents.some(([id]) => id === memoryState.viewerClient)
  ) {
    dynamicAgents.push([memoryState.viewerClient, AGENT_LABELS[memoryState.viewerClient] || memoryState.viewerClient]);
  }
  const agentListForSelect = dynamicAgents.length
    ? dynamicAgents
    : [
        ["claude", "Claude Code"],
        ["codex", "Codex"],
        ["antigravity", "Antigravity"],
        ["hermes", "Hermes"],
      ];
  const agentOpts = agentListForSelect
    .map(([id, label]) => `<option value="agent:${esc(id)}"${viewerVal === `agent:${id}` ? " selected" : ""}>View: ${esc(label)}</option>`)
    .join("");

  const krOpts = memoryState.keyrings
    .map((k) => {
      const root8 = String(k.clearanceRoot || "").slice(0, 8);
      const st = k.revokedUnix > 0 ? "revoked" : `Epoch ${k.minEpoch}..${k.maxEpoch}`;
      const val = `keyring:${k.clearanceRoot}`;
      return `<option value="${esc(val)}"${viewerVal === val ? " selected" : ""}>View: Key ${esc(k.label || root8)} (${st})</option>`;
    })
    .join("");

  const projectChips = collectProjectChips();
  const totalMemories = projectChips.reduce((acc, c) => acc + Number(c.totalCount || 0), 0);
  const totalVault = memoryState.vaultTotal || getVaultTotalCount();
  const subnavRowHTML = renderUnifiedMemorySubnavHTML("notes", projectChips, totalMemories, totalVault);

  const moreOpenCls = memoryState.moreOpen ? "" : " hidden";

  root.innerHTML = `
    <header class="mem-header">
      ${subnavRowHTML}
      <div class="mem-bar">
        <div class="mem-search-wrap">
          <svg class="mem-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input id="br-q" class="mem-search-input" type="text" value="${esc(memoryState.query)}" placeholder="Search memories..." autocomplete="off" spellcheck="false" aria-label="Search memories">
          <button id="br-q-clear" class="rb-icon-x${memoryState.query ? "" : " hidden"}" type="button" title="Clear search" aria-label="Clear search">×</button>
        </div>

        <div class="seg-control mem-lens-seg" role="group" aria-label="Memory visibility filter">
          <button type="button" class="seg-btn${lensMode === "all" ? " active" : ""}" data-mem-lens="all">All</button>
          <button type="button" class="seg-btn${lensMode === "Context" ? " active" : ""}" data-mem-lens="Context">Context</button>
          <button type="button" class="seg-btn${lensMode === "Public" ? " active" : ""}" data-mem-lens="Public">Public</button>
          <button type="button" class="seg-btn${lensMode === "ruled_out" ? " active" : ""}" data-mem-lens="ruled_out">Ruled out</button>
        </div>

        <div class="mem-bar-right">
          <select id="br-viewas" class="select-input mem-viewas-select" aria-label="Simulate who is reading">
            <option value="owner"${viewerVal === "owner" ? " selected" : ""}>View: You</option>
            ${agentOpts}
            <option value="untrusted"${viewerVal === "untrusted" ? " selected" : ""}>View: Stranger (Web)</option>
            ${krOpts}
          </select>

          <div class="menu-wrap">
            <button id="br-more-btn" class="icon-btn" type="button" title="Memory tools and filters" aria-label="Memory tools and filters">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="14" y2="18"/></svg>
            </button>
            <div id="br-more-pop" class="popover${moreOpenCls}" style="min-width:244px">
              <div style="padding:6px 10px 8px">
                <label class="field-label" for="br-since">Saved time</label>
                <select id="br-since" class="select-input">
                  <option value=""${memoryState.since === "" ? " selected" : ""}>Any time</option>
                  <option value="24h"${memoryState.since === "24h" ? " selected" : ""}>Past 24 hours</option>
                  <option value="7d"${memoryState.since === "7d" ? " selected" : ""}>Past 7 days</option>
                  <option value="30d"${memoryState.since === "30d" ? " selected" : ""}>Past 30 days</option>
                </select>
              </div>
              <div class="pop-sep"></div>
              <button id="br-ro-new" class="pop-item" type="button"><span>Rule out a dead end...</span></button>
              <button id="br-why-btn" class="pop-item" type="button"><span>${memoryState.whyOpen ? "Hide match reasons" : "Show why results matched"}</span></button>
              <button id="br-keys-btn" class="pop-item" type="button"><span>Shared read keys (${esc(selSpace)})</span><span class="num section-sub">${memoryState.keyrings.length}</span></button>
              <button id="br-triage-btn" class="pop-item" type="button"><span>Check duplicates and conflicts</span></button>
              <div class="pop-sep"></div>
              <button id="br-pause-sp" class="pop-item" type="button"><span>${spPaused ? `Resume ${esc(selSpace)} for AI` : `Pause ${esc(selSpace)} for AI`}</span></button>
            </div>
          </div>
        </div>
      </div>
    </header>

    <div id="mem-workspace-mount">
      ${renderWorkspaceHTML(selSpace, frags, sel)}
    </div>`;

  bindTopBarEvents(root, selSpace, spPaused);
  bindWorkspaceEvents(root, selSpace, sel);
  restoreListScroll(root);
  memoryState.lastPaintedFingerprint = computeStateFingerprint();
}

function renderWorkspaceHTML(sp, frags, sel) {
  const vr = memoryState.viewRes || { fragments: [] };
  const activeViewerName =
    memoryState.viewerKind === "agent"
      ? (AGENT_LABELS[memoryState.viewerClient] || memoryState.viewerClient)
      : memoryState.viewerKind === "untrusted"
        ? "a stranger's webpage"
        : memoryState.viewerKind === "keyring"
          ? "a shared read key"
          : "you";

  const viewAsBanner =
    memoryState.viewerKind !== "owner"
      ? `<div class="mem-lens-notice">
          <span>Seeing what <strong>${esc(activeViewerName)}</strong> can read: <strong class="num">${vr.visibleCount || 0}</strong> open, <strong class="num">${vr.sealedCount || 0}</strong> hidden by privacy scope.</span>
          <button id="br-reset-owner" class="link-inline-btn" type="button">Back to your view</button>
        </div>`
      : "";

  const errBanner = memoryState.viewError
    ? `<div class="banner banner-bad">
        <div><strong>Could not load memories:</strong> ${esc(memoryState.viewError)}</div>
        <button id="br-retry-load" class="ghost-btn sm" type="button">Retry</button>
      </div>`
    : "";

  let whyBanner = "";
  if (memoryState.whyOpen && memoryState.recallExplain) {
    const sup = memoryState.recallExplain.suppressed || {};
    const supParts = [
      sup.lockedWithheld ? `${sup.lockedWithheld} secret(s) kept in Vault` : "",
      sup.paused ? `${sup.paused} paused` : "",
      sup.superseded ? `${sup.superseded} older version(s) skipped` : "",
      sup.timeFiltered ? `${sup.timeFiltered} outside date filter` : "",
      sup.domainFiltered ? `${sup.domainFiltered} in another topic` : "",
      sup.authorityDemoted ? `${sup.authorityDemoted} clashing note(s) ranked lower` : "",
    ].filter(Boolean);
    whyBanner = `<div class="mem-lens-notice is-calm">
      <span>Matched by exact words, code links, and pinned truth (zero AI guessing). ${esc(supParts.join(" · ") || "Nothing hidden.")}</span>
      <button id="br-hide-why" class="link-inline-btn" type="button">Hide</button>
    </div>`;
  }

  if (!frags.length && !sel) {
    const hasFilters = Boolean(memoryState.query || memoryState.zone || memoryState.ruledOutOnly || memoryState.since);
    return `
      ${errBanner}
      ${viewAsBanner}
      ${whyBanner}
      <section class="mem-empty-canvas">
        <h2 class="mem-empty-heading">${hasFilters ? "No memories match this filter" : "Shared memory for all your AI agents"}</h2>
        <p class="mem-empty-copy">${
          hasFilters
            ? "Try clearing your search or switching back to all projects."
            : "Save a decision or project note once. Claude Code, Cursor, Codex, and Hermes recall it automatically, and edits keep a full version trail without losing past history."
        }</p>
        <div class="mem-empty-actions">
          ${
            hasFilters
              ? `<button id="br-clear-filters" class="primary-btn" type="button">Clear filters</button>`
              : `<button id="br-empty-add-main" class="primary-btn" type="button">+ Save a memory</button>`
          }
        </div>
      </section>`;
  }

  const listHTML = frags.map((f) => renderMemoryListItemHTML(sp, f, sel)).join("");

  return `
    ${errBanner}
    ${viewAsBanner}
    ${whyBanner}
    <div class="mem-grid">
      <nav class="mem-list" aria-label="Memories">${listHTML}</nav>
      <article class="mem-sheet" id="br-detail-stage">${renderSelectedSheetHTML(sp, sel)}</article>
    </div>`;
}

function renderMemoryListItemHTML(defaultSpace, f, sel) {
  const fSp = f.space || defaultSpace;
  const isSel = Boolean(sel && sel.seq === f.seq && (sel.space || defaultSpace) === fSp);
  const ruledOut = isRuledOutFrag(f);
  const title = f.visible
    ? extractReadableTitle(f.previewText, `Memory #${f.seq}`)
    : humanizeSealReason(f.sealReason);

  const metaParts = [];
  if (!memoryState.spaceFilter && fSp) metaParts.push(esc(fSp));
  if (f.accessZone === "Public") metaParts.push(`<span class="mem-pub-word">Public</span>`);
  if (Number(f.version || 1) > 1) metaParts.push(`<span class="num">v${Number(f.version)}</span>`);
  const age = formatAge(f.createdAt);
  if (age) metaParts.push(`<span class="num">${esc(age)}</span>`);

  let exceptionHTML = "";
  if (!f.visible) {
    exceptionHTML = `<span class="mem-state-tag is-muted">Sealed</span>`;
  } else if (f.authorityConflictSeq) {
    exceptionHTML = `<span class="mem-state-tag is-bad"><span class="mem-dot is-bad"></span>Clashes with #${Number(f.authorityConflictSeq)}</span>`;
  } else if (ruledOut) {
    exceptionHTML = `<span class="mem-state-tag is-bad"><span class="mem-dot is-bad"></span>Ruled out</span>`;
  } else if (f.freshnessStatus === "drifted" || f.freshnessStatus === "stale") {
    exceptionHTML = `<span class="mem-state-tag is-warn"><span class="mem-dot is-warn"></span>Code changed</span>`;
  } else if (f.paused) {
    exceptionHTML = `<span class="mem-state-tag is-warn"><span class="mem-dot is-warn"></span>Paused</span>`;
  } else if (f.epistemicBasis === "agent_unverified") {
    exceptionHTML = `<span class="mem-state-tag is-cond"><span class="mem-dot is-cond"></span>AI draft</span>`;
  }

  const exp = memoryState.recallExplain?.explanations?.[`${fSp}#${f.seq}`];
  const whyHint =
    memoryState.whyOpen && exp && Array.isArray(exp.signals) && exp.signals.length
      ? `<div class="mem-item-why">Matched via ${esc(exp.signals.slice(0, 2).map((s) => s.kind.replace(/_/g, " ")).join(", "))}</div>`
      : "";

  return `
    <button type="button" class="mem-item${isSel ? " is-selected" : ""}${!f.visible && memoryState.viewerKind !== "owner" ? " is-sealed" : ""}" data-frag-space="${esc(fSp)}" data-frag-seq="${f.seq}">
      <div class="mem-item-title">${esc(title)}</div>
      <div class="mem-item-sub">
        <span>${metaParts.join(" · ")}</span>
        ${exceptionHTML}
      </div>
      ${whyHint}
    </button>`;
}

/* ---------------- RIGHT PANE: AIRY DOCUMENT SHEET, TIMELINE & CONNECTIONS ---------------- */

function renderSelectedSheetHTML(sp, sel) {
  if (!sel) {
    return `<div class="mem-empty-sheet">
      <p class="section-sub">Select a memory on the left to read its full note and version history.</p>
    </div>`;
  }

  const selSp = sel.space || sp;
  const exp = memoryState.explore && memoryState.explore.seq === sel.seq ? memoryState.explore : null;
  const expRoot = (exp && exp.root) || {};
  const isVault = sel.accessZone === "Vault";
  const isPublic = sel.accessZone === "Public" || sel.zone === "public";
  const basis = (exp && exp.epistemicBasis) || sel.epistemicBasis || "owner_asserted";
  const author = friendlyAuthor(sel, expRoot);
  const verCount = Math.max(Number(sel.version || 1), Number(expRoot.version || 1), memoryState.historyNodes.length || 1);
  const hasMultiVersion = Boolean(sel.hasHistory || expRoot.hasHistory || verCount > 1);
  const isHistoryVisible = memoryState.historyOpen === null ? hasMultiVersion : Boolean(memoryState.historyOpen);

  // 1. Optional Navigation Trail (only shown when user traversed across connected memories)
  const canBack = memoryState.navIndex > 0;
  const canFwd = memoryState.navIndex >= 0 && memoryState.navIndex < memoryState.navStack.length - 1;
  const trailHTML =
    memoryState.navStack.length > 1
      ? `<div class="mem-trail">
          <div class="mem-trail-btns">
            <button id="br-exp-back" class="mem-quiet-btn" type="button"${canBack ? "" : " disabled"}>← Back</button>
            <button id="br-exp-fwd" class="mem-quiet-btn" type="button"${canFwd ? "" : " disabled"}>Forward →</button>
          </div>
          <div class="mem-trail-crumbs">
            ${memoryState.navStack
              .slice(-6)
              .map((c, idx, arr) => {
                const realIdx = memoryState.navStack.length - arr.length + idx;
                const active = realIdx === memoryState.navIndex;
                return `${idx > 0 ? `<span class="mem-crumb-sep">/</span>` : ""}<button type="button" class="mem-crumb${active ? " is-current" : ""}" data-nav-idx="${realIdx}">${esc(c.space)}#${c.seq}</button>`;
              })
              .join("")}
          </div>
        </div>`
      : "";

  // 2. Check if viewing an older replaced version directly
  const replacedByNode = ((exp && exp.descendants) || []).find(
    (d) => (d.relation === "superseded_by" || d.relation === "supersedes") && d.seq > 0 && !d.forgotten
  );
  const replacedNoticeHTML = replacedByNode
    ? `<div class="mem-notice is-warn">
        <span>This is an earlier snapshot (<code>#${sel.seq}</code>). A newer version exists.</span>
        <button type="button" class="link-inline-btn" data-explore-space="${esc(replacedByNode.space || selSp)}" data-explore-seq="${replacedByNode.seq}">Jump to #${replacedByNode.seq} →</button>
      </div>`
    : "";

  // 3. Calm Provenance Line & Compact Action Controls
  const whoVerb = basis === "agent_unverified" ? "Drafted by" : verCount > 1 && author === "you" ? "Edited by" : "Saved by";
  const provBits = [`<strong>${whoVerb} ${esc(author)}</strong>`];
  if (sel.createdAt) provBits.push(`<span class="num">${esc(formatAge(sel.createdAt))} ago</span>`);
  provBits.push(isPublic ? `<span class="mem-pub-word">Public</span>` : `<span>Private to your AI</span>`);
  const domVal = expRoot.domain || sel.domain || "default";
  if (domVal && domVal !== "default" && domVal !== "general") {
    provBits.push(`<span>Topic: ${esc(domVal)}</span>`);
  }
  if (sel.isAuthority || exp?.isAuthority) {
    provBits.push(`<span class="mem-pin-word" title="Protected: AI agents cannot overwrite or contradict this memory">Pinned</span>`);
  }

  const nextZoneLabel = isPublic ? "Move to Context (private)" : "Make Public (shareable)";
  const publicBlocked = !isPublic && sel.canMakePublic === false;
  const canMutate = sel.visible && !isVault && !sel.syntheticFromExplore && memoryState.viewerKind === "owner";

  const actionsHTML = canMutate && !memoryState.editingInline
    ? `<div class="mem-sheet-actions">
        <button id="br-act-edit" class="primary-btn sm" type="button">Edit</button>
        <button id="br-act-hist" class="ghost-btn sm${isHistoryVisible ? " is-active-new" : ""}" type="button" title="Inspect non-destructive version history">
          History${verCount > 1 ? ` · v${verCount}` : ""}
        </button>
        <div class="menu-wrap">
          <button id="br-frag-menu-btn" class="icon-btn sm" type="button" aria-label="More actions for this memory" title="More actions">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>
          </button>
          <div id="br-frag-pop" class="popover${memoryState.fragMenuOpen ? "" : " hidden"}" style="min-width:236px">
            ${
              basis === "agent_unverified" || sel.authorityConflictSeq
                ? `<button id="br-act-confirm" class="pop-item" type="button"><span>Keep as verified memory</span></button>`
                : ""
            }
            <button id="br-act-zone" class="pop-item" type="button" title="${esc(publicBlocked ? sel.publicBlockReason : "")}">
              <span>${esc(nextZoneLabel)}</span>${publicBlocked ? `<span class="section-sub">Locked</span>` : ""}
            </button>
            <button id="br-act-auth" class="pop-item" type="button">
              <span>${sel.isAuthority ? "Unpin protection" : "Pin so AI cannot overwrite"}</span>
            </button>
            <button id="br-act-followup" class="pop-item" type="button">
              <span>Add follow-up memory...</span>
            </button>
            <button id="br-act-law" class="pop-item" type="button">
              <span>Turn into a Rule...</span>
            </button>
            <button id="br-act-refute" class="pop-item" type="button">
              <span>Rule out as dead end...</span>
            </button>
            <button id="br-act-pause" class="pop-item" type="button">
              <span>${sel.paused ? "Resume for AI recall" : "Pause for AI recall"}</span>
            </button>
            <div class="pop-sep"></div>
            <button id="br-act-del" class="pop-item danger" type="button">
              <span>Remove from active memory</span>
            </button>
          </div>
        </div>
      </div>`
    : "";

  // 4. Conditional Health / Drift / Decay Notice (ZERO banners when healthy!)
  const notices = [];
  const fr = (exp && exp.freshness) || {};
  if (fr.driftedFiles?.length) {
    notices.push(`<div class="mem-notice is-warn"><span>Code changed since this was saved (<code>${esc(fr.driftedFiles.join(", "))}</code>).</span></div>`);
  } else if (fr.missingFiles?.length) {
    notices.push(`<div class="mem-notice is-warn"><span>Referenced file was moved or deleted (<code>${esc(fr.missingFiles.join(", "))}</code>).</span></div>`);
  } else if (sel.freshnessStatus === "drifted" || sel.freshnessStatus === "stale") {
    notices.push(`<div class="mem-notice is-warn"><span>Workspace code changed since this memory was saved.</span></div>`);
  }

  const conflictSeq = Number(sel.authorityConflictSeq || exp?.authorityConflictSeq || 0);
  if (conflictSeq > 0) {
    notices.push(`<div class="mem-notice is-bad">
      <span>Clashes with your pinned memory <code>#${conflictSeq}</code>.</span>
      <button type="button" class="link-inline-btn" data-explore-space="${esc(selSp)}" data-explore-seq="${conflictSeq}">View #${conflictSeq}</button>
    </div>`);
  }

  if (basis === "agent_unverified" && canMutate) {
    const days = exp && exp.decayRemainingSec ? Math.max(1, Math.ceil(exp.decayRemainingSec / 86400)) : 14;
    notices.push(`<div class="mem-notice is-calm">
      <span>Unverified AI note. Fades from search in <strong class="num">${days}d</strong> unless kept.</span>
      <button id="br-inline-confirm" type="button" class="link-inline-btn">Keep memory</button>
    </div>`);
  }

  // 5. Main Prose or Inline Editor
  let bodyHTML = "";
  if (memoryState.editingInline && sel.visible && !isVault) {
    bodyHTML = `<div class="mem-editor-box">
      <textarea id="br-inline-edit-ta" class="textarea-input mem-edit-ta" rows="8">${esc(memoryState.editDraftText)}</textarea>
      <div class="mem-editor-foot">
        <span class="section-sub">Saves as version <strong class="num">v${verCount + 1}</strong> without erasing earlier history, and pins it as your truth.</span>
        <div style="display:flex;gap:8px">
          <button id="br-inline-cancel" class="ghost-btn sm" type="button">Cancel</button>
          <button id="br-inline-save" class="primary-btn sm" type="button">Save version</button>
        </div>
      </div>
    </div>`;
  } else if (!sel.visible) {
    bodyHTML = `<div class="mem-sealed-sheet">
      <strong>${esc(humanizeSealReason(sel.sealReason))}</strong>
      <p class="section-sub">${
        isVault
          ? "Secrets live in your separated Vault section and never enter the AI memory feed."
          : "This viewer cannot decrypt this memory under your current privacy scope."
      }</p>
      ${isVault ? `<button id="br-open-vault-item" class="primary-btn sm" type="button">Open Vault</button>` : ""}
    </div>`;
  } else {
    bodyHTML = `<div class="mem-prose">${renderFriendlyMemoryBody(sel.previewText)}</div>`;
  }

  // 6. Non-Destructive Version Timeline + Connected Knowledge Graph + Record Disclosure
  const timelineHTML = isHistoryVisible ? renderVersionTimelineHTML(selSp, sel, verCount, canMutate) : "";
  const connectionsHTML = renderConnectedMemoriesHTML(selSp, sel, exp);
  const recordFooterHTML = renderRecordDisclosureHTML(selSp, sel, exp, basis, fr);

  return `
    ${trailHTML}
    ${replacedNoticeHTML}
    <div class="mem-sheet-head">
      <div class="mem-prov-line">${provBits.join(` <span class="mem-dot-sep">·</span> `)}</div>
      ${actionsHTML}
    </div>
    ${notices.join("")}
    ${bodyHTML}
    ${timelineHTML}
    ${connectionsHTML}
    ${recordFooterHTML}`;
}

/* ---------------- VERSION TIMELINE (arXiv:2506.13246v1 NON-DESTRUCTIVE LINEAGE) ---------------- */

function cleanDiffLines(lines) {
  return (Array.isArray(lines) ? lines : []).filter((ln) => {
    const s = String(ln || "");
    return !s.startsWith("---") && !s.startsWith("+++") && !s.startsWith("@@");
  });
}

function renderVersionTimelineHTML(sp, sel, verCount, canMutate) {
  const nodes = memoryState.historyNodes || [];
  if (memoryState.historyLoading) {
    return `<section class="mem-section">
      <div class="mem-sec-head"><h3 class="mem-sec-title">Version history</h3></div>
      <div class="section-sub">Loading version chain...</div>
    </section>`;
  }

  if (!nodes.length) {
    return `<section class="mem-section">
      <div class="mem-sec-head">
        <div>
          <h3 class="mem-sec-title">Version history</h3>
          <p class="mem-sec-sub">Original version (<code>v1</code>). Future edits will append <code>v2</code> here without overwriting <code>v1</code>.</p>
        </div>
      </div>
    </section>`;
  }

  const ordered = [...nodes].sort((a, b) => Number(b.version || 0) - Number(a.version || 0));
  const stepsHTML = ordered
    .map((n) => {
      const ver = Number(n.version || 1);
      const isExpanded = Number(memoryState.historyExpandedVer) === ver;
      const who = n.authorLabel || n.author || "You";
      const age = n.createdAt ? `${formatAge(n.createdAt)} ago` : "";
      const summary = n.reason && n.reason !== "edited by human"
        ? n.reason
        : (n.diffSummary || (ver === 1 ? "Original memory" : "Updated"));
      const diffs = cleanDiffLines(n.diffLines);

      const diffBlock =
        isExpanded && diffs.length
          ? `<div class="mem-diff-box" aria-label="Changes in version ${ver}">
              ${diffs
                .slice(0, 24)
                .map((ln) => {
                  const s = String(ln || "");
                  const cls = s.startsWith("+") ? "is-add" : s.startsWith("-") ? "is-del" : "";
                  return `<div class="mem-diff-line ${cls}">${esc(s)}</div>`;
                })
                .join("")}
            </div>`
          : "";

      const snapshotBlock = isExpanded
        ? `<div class="mem-vstep-body">
            ${diffBlock}
            ${
              !n.isActive
                ? `<div class="mem-vstep-snap">
                    <div class="mem-vstep-snap-text">${esc(n.text || "")}</div>
                    <div class="mem-vstep-snap-foot">
                      <span class="section-sub">Immutable snapshot <code>${esc(sp)}#${Number(n.seq)}</code></span>
                      ${canMutate && n.text ? `<button type="button" class="ghost-btn xs" data-restore-ver="${ver}">Restore as v${verCount + 1}</button>` : ""}
                    </div>
                  </div>`
                : `<div class="section-sub">Currently active version (<code>${esc(sp)}#${Number(n.seq)}</code>).</div>`
            }
          </div>`
        : "";

      return `
        <div class="mem-vstep${isExpanded ? " is-open" : ""}${n.isActive ? " is-current" : ""}">
          <div class="mem-vrail"><span class="mem-vnode"></span></div>
          <div class="mem-vcontent">
            <button type="button" class="mem-vhead" data-hist-ver="${ver}" aria-expanded="${isExpanded ? "true" : "false"}">
              <span class="mem-vnum num">v${ver}</span>
              <strong class="mem-vwho">${esc(who)}</strong>
              ${n.isActive ? `<span class="mem-vtag">Current</span>` : ""}
              <span class="mem-vsum">${esc(summary)}</span>
              ${age ? `<span class="mem-vage num">${esc(age)}</span>` : ""}
            </button>
            ${snapshotBlock}
          </div>
        </div>`;
    })
    .join("");

  return `
    <section class="mem-section" aria-label="Version history">
      <div class="mem-sec-head">
        <div>
          <h3 class="mem-sec-title">Version history</h3>
          <p class="mem-sec-sub">Updates append a new version so past states stay verifiable.</p>
        </div>
      </div>
      <div class="mem-vlist">${stepsHTML}</div>
    </section>`;
}

/* ---------------- CONNECTED MEMORIES (AORG KNOWLEDGE DAG, ZERO EMPTY NOISE) ---------------- */

function renderConnectedMemoriesHTML(sp, sel, exp) {
  if (!exp) return "";

  // Collect seqs already represented in the linear supersede history so we never duplicate them here.
  const linearSeqs = new Set();
  for (const hn of memoryState.historyNodes || []) {
    if ((!hn.space || hn.space === sp) && hn.seq > 0) linearSeqs.add(`${sp}#${hn.seq}`);
  }

  const buckets = {
    buildsOn: [],
    confirmedBy: [],
    clashesWith: [],
    referencedBy: [],
    vaultLocks: [],
  };
  const seen = new Set([`${sp}#${sel.seq}`]);

  const pushConn = (bucketName, node, verb) => {
    const nSp = node.space || sp;
    const nSeq = Number(node.seq || 0);
    const key = `${nSp}#${nSeq}|${bucketName}`;
    if (seen.has(key)) return;
    seen.add(key);
    buckets[bucketName].push({ space: nSp, seq: nSeq, node, verb });
  };

  for (const a of exp.ancestors || []) {
    const rel = String(a.relation || "").toLowerCase();
    const targetKey = `${a.space || sp}#${a.seq || 0}`;
    if (rel === "supersedes" && (linearSeqs.has(targetKey) || (a.space || sp) === sp && Number(a.depth || 1) >= 1 && (sel.hasHistory || Number(sel.version || 1) > 1))) {
      continue;
    }
    if (rel === "inline_lock" || zoneLabelFromItem(a) === "Vault") {
      pushConn("vaultLocks", a, "Sealed secret");
    } else if (rel === "contradicts") {
      pushConn("clashesWith", a, "Contradicts");
    } else if (rel === "corroborates") {
      pushConn("confirmedBy", a, "Confirms");
    } else if (rel === "supersedes") {
      pushConn("buildsOn", a, "Replaces");
    } else if (rel === "derived_from") {
      pushConn("buildsOn", a, "Derived from");
    } else if (rel === "qualifies") {
      pushConn("buildsOn", a, "Qualifies");
    } else {
      pushConn("buildsOn", a, "Builds on");
    }
  }

  for (const d of exp.descendants || []) {
    const rel = String(d.relation || "").toLowerCase();
    const targetKey = `${d.space || sp}#${d.seq || 0}`;
    if ((rel === "superseded_by" || rel === "supersedes") && linearSeqs.has(targetKey)) {
      continue;
    }
    if (rel === "contradicted_by" || rel === "contradicts") {
      pushConn("clashesWith", d, "Challenged by");
    } else if (rel === "corroborated_by" || rel === "corroborates") {
      pushConn("confirmedBy", d, "Confirmed by");
    } else if (rel === "superseded_by" || rel === "supersedes") {
      pushConn("referencedBy", d, "Replaced by");
    } else {
      pushConn("referencedBy", d, "Refined by");
    }
  }

  for (const b of exp.backlinks || []) {
    const bSp = b.space || sp;
    pushConn("referencedBy", { space: bSp, seq: b.seq || 0, snippet: b.snippet || "" }, bSp !== sp ? `Cited in ${bSp}` : "Cited by");
  }

  const groupDefs = [
    ["clashesWith", "Clashes with"],
    ["buildsOn", "Builds on"],
    ["confirmedBy", "Confirmed by"],
    ["referencedBy", "Referenced by"],
    ["vaultLocks", "Separated secrets"],
  ];

  const nonEmpty = groupDefs.filter(([k]) => buckets[k].length > 0);
  if (!nonEmpty.length) return "";

  const groupsHTML = nonEmpty
    .map(([key, label]) => {
      const rows = buckets[key]
        .map(({ space: nSp, seq: nSeq, node, verb }) => {
          const isVault = key === "vaultLocks" || (hasExplicitZone(node) && zoneLabelFromItem(node) === "Vault");
          if (isVault) {
            return `<button type="button" class="mem-conn-row" data-open-vault-space="${esc(nSp)}" data-open-vault-seq="${nSeq}">
              <div class="mem-conn-main">
                <span class="mem-conn-title">Sealed block in Vault (${esc(nSp)}#${nSeq})</span>
                <span class="mem-conn-meta">Isolated from AI memory feed</span>
              </div>
              <span class="mem-conn-arrow">Vault →</span>
            </button>`;
          }
          const canJump = Boolean(nSp && nSeq > 0 && !node.dangling);
          const snippetTitle = node.dangling
            ? `Missing reference (${nSp}#${nSeq})`
            : extractReadableTitle(node.snippet || node.text || "", `${nSp}#${nSeq}`);
          const loc = nSp !== sp ? `${nSp}#${nSeq}` : `#${nSeq}`;
          return `<button type="button" class="mem-conn-row" data-explore-space="${esc(nSp)}" data-explore-seq="${nSeq}"${canJump ? "" : " disabled"}>
            <div class="mem-conn-main">
              <span class="mem-conn-title">${esc(snippetTitle)}</span>
              <span class="mem-conn-meta">${esc(verb)} · <span class="mono">${esc(loc)}</span>${node.reason ? ` · ${esc(node.reason)}` : ""}</span>
            </div>
            ${canJump ? `<span class="mem-conn-arrow">→</span>` : ""}
          </button>`;
        })
        .join("");

      return `<div class="mem-conn-group">
        <div class="mem-conn-label">${esc(label)}</div>
        <div class="mem-conn-list">${rows}</div>
      </div>`;
    })
    .join("");

  return `
    <section class="mem-section" aria-label="Connected memories">
      <div class="mem-sec-head">
        <h3 class="mem-sec-title">Connected memories</h3>
      </div>
      <div class="mem-conn-groups">${groupsHTML}</div>
    </section>`;
}

/* ---------------- PROGRESSIVE DISCLOSURE: CRYPTOGRAPHIC RECORD FOOTER ---------------- */

function renderRecordDisclosureHTML(sp, sel, exp, basis, fr) {
  const r = (exp && exp.root) || {};
  const zone = hasExplicitZone(r) ? zoneLabelFromItem(r) : sel.accessZone;
  const domain = r.domain || sel.domain || "default";
  const epoch = r.epoch || sel.epoch || 1;
  const hdp = r.hdp || sel.hdp || "";
  const leaf = r.leaf || sel.leaf || "";
  const commitHash = r.commitHash || (exp && exp.commitHash) || "";
  const anchorTxid = r.anchorTxid || sel.anchorTxid || "";
  const batchN = r.batchN !== undefined && r.batchN !== null && Number(r.batchN) >= 0 ? Number(r.batchN) : null;
  const receipts = (exp && exp.receipts) || [];

  const isAnchored = Boolean(anchorTxid || batchN !== null);
  const anchorSummary = isAnchored ? "Timestamped" : "Saved locally";

  const groundingText =
    basis === "grounded"
      ? (fr.driftedFiles?.length ? "Checked against code (files changed)" : "Checked against workspace code")
      : basis === "agent_unverified"
        ? "AI draft (14-day auto-expire unless kept)"
        : "Human-verified memory";

  const rows = [
    { k: "Memory ID", v: `${sp}#${sel.seq}`, mono: true },
    { k: "Privacy scope", v: `${zone} · Topic ${domain} · Key epoch ${epoch}` },
    { k: "Verification", v: groundingText },
    {
      k: "Timestamp status",
      v: anchorTxid
        ? `${ batchN !== null ? `Batch #${batchN} · ` : "" }Tx ${shortHash(anchorTxid, 18)}`
        : batchN !== null
          ? `Batch #${batchN}`
          : "Signed on device (queued for next batch)",
      mono: Boolean(anchorTxid),
      copy: anchorTxid || "",
    },
  ];
  if (hdp) rows.push({ k: "Content hash (HDP)", v: shortHash(hdp, 22), mono: true, copy: hdp });
  if (leaf) rows.push({ k: "Merkle leaf", v: shortHash(leaf, 22), mono: true, copy: leaf });
  if (commitHash) rows.push({ k: "Commit digest", v: shortHash(commitHash, 18), mono: true, copy: commitHash });

  return `
    <details class="mem-record"${memoryState.recordOpen ? " open" : ""}>
      <summary class="mem-record-summary">
        <span>Record <span class="mono">${esc(sp)}#${sel.seq}</span> · Epoch <span class="num">${esc(epoch)}</span> · ${esc(anchorSummary)}</span>
        <span class="mem-record-toggle">Record details</span>
      </summary>
      <div class="mem-record-body">
        <div class="mem-record-dl">
          ${rows
            .map(
              (row) => `<div class="mem-record-row">
                <span class="mem-record-k">${esc(row.k)}</span>
                <span class="mem-record-v${row.mono ? " mono" : ""}">
                  ${
                    row.copy
                      ? `<button type="button" class="mem-copy-hash mono" data-copy-val="${esc(row.copy)}" title="Click to copy full value">${esc(row.v)}</button>`
                      : esc(row.v)
                  }
                </span>
              </div>`
            )
            .join("")}
        </div>
        <div class="mem-record-foot">
          <span class="section-sub">${receipts.length ? `${receipts.length} signed proof(s) linked to this memory.` : "Create or check offline proofs in the Proofs tab."}</span>
          <button id="br-go-proofs-tab" type="button" class="link-inline-btn">Open in Proofs →</button>
        </div>
      </div>
    </details>`;
}

/* ---------------- FAST IN-PLACE NAVIGATION & EVENT BINDINGS ---------------- */

async function selectFragmentFast(root, targetSpace, targetSeq, pushHistory = false) {
  const sp = String(targetSpace || "").trim() || memoryState.space || state.activeSpace || "personal";
  const seq = Number(targetSeq || 0);
  if (seq <= 0) return;

  captureListScroll(root);
  if (pushHistory && memoryState.selectedSeq > 0) {
    pushNavEntry(memoryState.selectedSpace || sp, memoryState.selectedSeq);
  }
  if (pushHistory) {
    pushNavEntry(sp, seq);
  }

  memoryState.selectedSpace = sp;
  memoryState.selectedSeq = seq;
  memoryState.editingInline = false;
  memoryState.fragMenuOpen = false;
  memoryState.historyOpen = null;
  memoryState.historyExpandedVer = 0;

  // Immediate visual selection highlight in list while detail loads (<1ms perceived response)
  root.querySelectorAll("[data-frag-seq]").forEach((btn) => {
    const match = Number(btn.dataset.fragSeq) === seq && (btn.dataset.fragSpace || sp) === sp;
    btn.classList.toggle("is-selected", match);
  });

  const frags = (memoryState.viewRes && memoryState.viewRes.fragments) || [];
  const hit = frags.find((f) => f.seq === seq && (f.space || sp) === sp);
  memoryState.pinnedJump = !hit;

  await loadSelectedFragmentDetails(sp, hit || { space: sp, seq, visible: true });

  const sheet = root.querySelector("#br-detail-stage");
  if (sheet && hit) {
    sheet.innerHTML = renderSelectedSheetHTML(sp, hit);
    bindSheetEvents(root, sp, hit);
    memoryState.lastPaintedFingerprint = computeStateFingerprint();
  } else {
    paintMemoryStage(root, sp, true);
  }
}

function bindTopBarEvents(root, sp, spPaused) {
  bindUnifiedSubnavEvents(root);

  const qIn = root.querySelector("#br-q");
  const qClear = root.querySelector("#br-q-clear");
  if (qIn) {
    qIn.oninput = () => {
      const val = qIn.value;
      if (qClear) qClear.classList.toggle("hidden", !val);
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(async () => {
        memoryState.query = val.trim();
        memoryState.selectedSeq = 0;
        memoryState.pinnedJump = false;
        memoryState.listScrollTop = 0;
        await loadMemoryData(memoryState.spaceFilter || state.activeSpace || "personal");
        paintMemoryStage(root, memoryState.selectedSpace || sp, true);
      }, 120);
    };
    qIn.onkeydown = (e) => {
      if (e.key === "Escape" && qIn.value) {
        e.stopPropagation();
        qIn.value = "";
        memoryState.query = "";
        memoryState.selectedSeq = 0;
        void renderMemoryView({ preserveSearchInput: true });
      }
    };
  }
  if (qClear) {
    qClear.onclick = () => {
      if (qIn) {
        qIn.value = "";
        qIn.focus();
      }
      memoryState.query = "";
      memoryState.selectedSeq = 0;
      memoryState.pinnedJump = false;
      void renderMemoryView({ preserveSearchInput: true });
    };
  }

  root.querySelectorAll("[data-mem-lens]").forEach((btn) => {
    btn.onclick = () => {
      const mode = btn.dataset.memLens;
      if (mode === "ruled_out") {
        memoryState.ruledOutOnly = true;
        memoryState.zone = "";
      } else {
        memoryState.ruledOutOnly = false;
        memoryState.zone = mode === "all" ? "" : mode;
      }
      memoryState.selectedSeq = 0;
      memoryState.pinnedJump = false;
      memoryState.listScrollTop = 0;
      void renderMemoryView();
    };
  });

  const viewAsSel = root.querySelector("#br-viewas");
  if (viewAsSel) {
    viewAsSel.onchange = (e) => {
      const v = e.target.value;
      if (v.startsWith("agent:")) {
        memoryState.viewerKind = "agent";
        memoryState.viewerClient = v.slice(6);
        memoryState.viewerKeyring = "";
      } else if (v.startsWith("keyring:")) {
        memoryState.viewerKind = "keyring";
        memoryState.viewerKeyring = v.slice(8);
        memoryState.viewerClient = "";
      } else {
        memoryState.viewerKind = v;
        memoryState.viewerClient = "";
        memoryState.viewerKeyring = "";
      }
      void renderMemoryView();
    };
  }

  const moreBtn = root.querySelector("#br-more-btn");
  const morePop = root.querySelector("#br-more-pop");
  if (moreBtn && morePop) {
    moreBtn.onclick = (e) => {
      e.stopPropagation();
      memoryState.fragMenuOpen = false;
      const fPop = root.querySelector("#br-frag-pop");
      if (fPop) fPop.classList.add("hidden");
      memoryState.moreOpen = !memoryState.moreOpen;
      morePop.classList.toggle("hidden", !memoryState.moreOpen);
    };
    morePop.onclick = (e) => e.stopPropagation();
  }

  const sinceSel = root.querySelector("#br-since");
  if (sinceSel) {
    sinceSel.onchange = (e) => {
      memoryState.since = e.target.value;
      memoryState.moreOpen = false;
      void renderMemoryView();
    };
  }

  const roNew = root.querySelector("#br-ro-new");
  if (roNew) roNew.onclick = () => { memoryState.moreOpen = false; openNewRuledOutModal({ space: sp }); };
  const whyBtn = root.querySelector("#br-why-btn");
  if (whyBtn) whyBtn.onclick = () => { memoryState.moreOpen = false; memoryState.whyOpen = !memoryState.whyOpen; void renderMemoryView(); };
  const keysBtn = root.querySelector("#br-keys-btn");
  if (keysBtn) keysBtn.onclick = () => { memoryState.moreOpen = false; openHandoffKeysManagerModal(sp); };
  const triageBtn = root.querySelector("#br-triage-btn");
  if (triageBtn) triageBtn.onclick = () => { memoryState.moreOpen = false; void openHygieneTriageModal(sp); };
  const pauseSpBtn = root.querySelector("#br-pause-sp");
  if (pauseSpBtn) {
    pauseSpBtn.onclick = async () => {
      memoryState.moreOpen = false;
      try {
        await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(sp)}/state`, {
          method: "POST",
          body: { state: spPaused ? "active" : "paused" },
        });
        showToast(spPaused ? `${sp} resumed for AI` : `${sp} paused for AI`);
        await refreshAll();
        await renderMemoryView();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  }
}

function bindWorkspaceEvents(root, sp, sel) {
  const rst = root.querySelector("#br-reset-owner");
  if (rst) {
    rst.onclick = () => {
      memoryState.viewerKind = "owner";
      memoryState.viewerClient = "";
      memoryState.viewerKeyring = "";
      void renderMemoryView();
    };
  }
  const hideWhy = root.querySelector("#br-hide-why");
  if (hideWhy) {
    hideWhy.onclick = () => {
      memoryState.whyOpen = false;
      void renderMemoryView();
    };
  }
  const retry = root.querySelector("#br-retry-load");
  if (retry) retry.onclick = () => void renderMemoryView();

  const clearFilters = root.querySelector("#br-clear-filters");
  if (clearFilters) {
    clearFilters.onclick = () => {
      memoryState.query = "";
      memoryState.zone = "";
      memoryState.ruledOutOnly = false;
      memoryState.since = "";
      void renderMemoryView();
    };
  }
  const emptyAdd = root.querySelector("#br-empty-add-main");
  if (emptyAdd) emptyAdd.onclick = () => openNewFragmentModal({ space: sp });

  const items = Array.from(root.querySelectorAll("[data-frag-seq]"));
  items.forEach((btn, idx) => {
    btn.onclick = () => {
      const seq = Number(btn.dataset.fragSeq);
      const fSp = btn.dataset.fragSpace || sp;
      memoryState.navStack = [{ space: fSp, seq }];
      memoryState.navIndex = 0;
      void selectFragmentFast(root, fSp, seq, false);
    };
    btn.onkeydown = (ev) => {
      if (ev.key === "ArrowDown" && idx + 1 < items.length) {
        ev.preventDefault();
        items[idx + 1].focus();
        items[idx + 1].click();
      } else if (ev.key === "ArrowUp" && idx - 1 >= 0) {
        ev.preventDefault();
        items[idx - 1].focus();
        items[idx - 1].click();
      }
    };
  });

  bindSheetEvents(root, sp, sel);
}

function bindSheetEvents(root, sp, sel) {
  const sheet = root.querySelector("#br-detail-stage");
  if (!sheet || !sel) return;
  const selSp = sel.space || sp;

  sheet.querySelectorAll("#br-open-vault-item, [data-open-vault-space]").forEach((b) => {
    b.onclick = () =>
      switchTab("vault", {
        space: memoryState.spaceFilter || "",
        selectSpace: b.dataset.openVaultSpace || selSp,
        selectSeq: Number(b.dataset.openVaultSeq || sel.seq || 0),
      });
  });

  const goProofs = sheet.querySelector("#br-go-proofs-tab");
  if (goProofs) {
    goProofs.onclick = () => {
      state.activeSpace = selSp;
      const exp = memoryState.explore;
      const rcps = exp && Array.isArray(exp.receipts) ? exp.receipts : [];
      const firstRec = rcps.find((r) => r && String(r.token || "").trim());
      switchTab("proofs", {
        token: firstRec ? String(firstRec.token).trim() : "",
        label: `${selSp}#${sel.seq}`,
        space: selSp,
        seq: Number(sel.seq || 0),
        rawText: String(sel.previewText || sel.text || ""),
      });
    };
  }

  const recDetails = sheet.querySelector(".mem-record");
  if (recDetails) {
    recDetails.ontoggle = () => {
      memoryState.recordOpen = recDetails.open;
    };
  }

  sheet.querySelectorAll("[data-copy-val]").forEach((btn) => {
    btn.onclick = async () => {
      const val = btn.dataset.copyVal || "";
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        showToast("Copied to clipboard");
      } catch {
        showToast("Could not copy automatically", true);
      }
    };
  });

  // Trail & Connected Graph traversal
  sheet.querySelectorAll("[data-explore-seq]").forEach((btn) => {
    btn.onclick = () => {
      if (btn.disabled) return;
      const tSp = btn.dataset.exploreSpace || selSp;
      const tSeq = Number(btn.dataset.exploreSeq || 0);
      void selectFragmentFast(root, tSp, tSeq, true);
    };
  });

  const backBtn = sheet.querySelector("#br-exp-back");
  if (backBtn) {
    backBtn.onclick = () => {
      if (memoryState.navIndex <= 0) return;
      memoryState.navIndex--;
      const entry = memoryState.navStack[memoryState.navIndex];
      void selectFragmentFast(root, entry.space, entry.seq, false);
    };
  }
  const fwdBtn = sheet.querySelector("#br-exp-fwd");
  if (fwdBtn) {
    fwdBtn.onclick = () => {
      if (memoryState.navIndex < 0 || memoryState.navIndex >= memoryState.navStack.length - 1) return;
      memoryState.navIndex++;
      const entry = memoryState.navStack[memoryState.navIndex];
      void selectFragmentFast(root, entry.space, entry.seq, false);
    };
  }
  sheet.querySelectorAll("[data-nav-idx]").forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.navIdx);
      if (Number.isNaN(idx) || idx < 0 || idx >= memoryState.navStack.length) return;
      memoryState.navIndex = idx;
      const entry = memoryState.navStack[idx];
      void selectFragmentFast(root, entry.space, entry.seq, false);
    };
  });

  // Overflow actions popover on sheet
  const fragMenuBtn = sheet.querySelector("#br-frag-menu-btn");
  const fragPop = sheet.querySelector("#br-frag-pop");
  if (fragMenuBtn && fragPop) {
    fragMenuBtn.onclick = (e) => {
      e.stopPropagation();
      memoryState.moreOpen = false;
      const mPop = root.querySelector("#br-more-pop");
      if (mPop) mPop.classList.add("hidden");
      memoryState.fragMenuOpen = !memoryState.fragMenuOpen;
      fragPop.classList.toggle("hidden", !memoryState.fragMenuOpen);
    };
    fragPop.onclick = (e) => e.stopPropagation();
  }

  // Inline Edit
  const actEdit = sheet.querySelector("#br-act-edit");
  if (actEdit) {
    actEdit.onclick = () => {
      memoryState.editingInline = true;
      memoryState.fragMenuOpen = false;
      memoryState.editDraftText = sel.previewText || "";
      sheet.innerHTML = renderSelectedSheetHTML(selSp, sel);
      bindSheetEvents(root, selSp, sel);
      const ta = sheet.querySelector("#br-inline-edit-ta");
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    };
  }
  const inlineCancel = sheet.querySelector("#br-inline-cancel");
  if (inlineCancel) {
    inlineCancel.onclick = () => {
      memoryState.editingInline = false;
      sheet.innerHTML = renderSelectedSheetHTML(selSp, sel);
      bindSheetEvents(root, selSp, sel);
    };
  }
  const inlineSave = sheet.querySelector("#br-inline-save");
  if (inlineSave) {
    inlineSave.onclick = async () => {
      const ta = sheet.querySelector("#br-inline-edit-ta");
      const nextText = (ta ? ta.value : "").trim();
      if (!nextText) {
        showToast("Memory text cannot be empty", true);
        return;
      }
      try {
        const res = await callMemoryRPC({
          op: "memory.edit",
          space: selSp,
          seq: sel.seq,
          text: nextText,
        });
        memoryState.editingInline = false;
        memoryState.historyKey = "";
        const newSeq = Number((res.item && res.item.seq) || res.seq || sel.seq);
        memoryState.selectedSpace = selSp;
        memoryState.selectedSeq = newSeq;
        showToast(`Saved new version (${selSp}#${newSeq})`);
        await refreshAll();
        await renderMemoryView();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  }

  // History Timeline toggle & version inspection
  const actHist = sheet.querySelector("#br-act-hist");
  if (actHist) {
    actHist.onclick = async () => {
      const expRoot = (memoryState.explore && memoryState.explore.root) || {};
      const verCount = Math.max(Number(sel.version || 1), Number(expRoot.version || 1));
      const curOpen = memoryState.historyOpen === null ? verCount > 1 : Boolean(memoryState.historyOpen);
      if (curOpen) {
        memoryState.historyOpen = false;
        sheet.innerHTML = renderSelectedSheetHTML(selSp, sel);
        bindSheetEvents(root, selSp, sel);
        return;
      }
      memoryState.historyOpen = true;
      memoryState.historyLoading = true;
      sheet.innerHTML = renderSelectedSheetHTML(selSp, sel);
      await fetchHistoryForSelected(selSp, sel.seq, true);
      memoryState.historyLoading = false;
      sheet.innerHTML = renderSelectedSheetHTML(selSp, sel);
      bindSheetEvents(root, selSp, sel);
    };
  }

  sheet.querySelectorAll("[data-hist-ver]").forEach((btn) => {
    btn.onclick = () => {
      const ver = Number(btn.dataset.histVer || 0);
      memoryState.historyExpandedVer = memoryState.historyExpandedVer === ver ? 0 : ver;
      sheet.innerHTML = renderSelectedSheetHTML(selSp, sel);
      bindSheetEvents(root, selSp, sel);
    };
  });

  sheet.querySelectorAll("[data-restore-ver]").forEach((btn) => {
    btn.onclick = () => {
      const ver = Number(btn.dataset.restoreVer || 0);
      const node = (memoryState.historyNodes || []).find((n) => Number(n.version) === ver);
      if (!node || !node.text) return;
      memoryState.editingInline = true;
      memoryState.editDraftText = node.text;
      sheet.innerHTML = renderSelectedSheetHTML(selSp, sel);
      bindSheetEvents(root, selSp, sel);
      const ta = sheet.querySelector("#br-inline-edit-ta");
      if (ta) ta.focus();
    };
  });

  // Zone toggle (Context <-> Public)
  const actZone = sheet.querySelector("#br-act-zone");
  if (actZone) {
    actZone.onclick = async () => {
      memoryState.fragMenuOpen = false;
      const isPublic = sel.accessZone === "Public" || sel.zone === "public";
      if (!isPublic && sel.canMakePublic === false) {
        showToast(sel.publicBlockReason || "Cannot make Public: contains a secret or Vault block", true);
        return;
      }
      const nextZone = isPublic ? "context" : "public";
      try {
        const res = await callMemoryRPC({
          op: "memory.set_zone",
          space: selSp,
          seq: sel.seq,
          zone: nextZone,
        });
        memoryState.historyKey = "";
        const newSeq = Number((res.item && res.item.seq) || res.seq || sel.seq);
        memoryState.selectedSpace = selSp;
        memoryState.selectedSeq = newSeq;
        showToast(`Moved to ${nextZone === "public" ? "Public" : "Context"} (${selSp}#${newSeq})`);
        await refreshAll();
        await renderMemoryView();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  }

  // Confirm / Keep AI Draft
  sheet.querySelectorAll("#br-act-confirm, #br-inline-confirm").forEach((btn) => {
    btn.onclick = async () => {
      memoryState.fragMenuOpen = false;
      try {
        await apiFetch("/api/memory/v1/hygiene/confirm", { method: "POST", body: { space: selSp, seq: sel.seq } });
        showToast(`Kept ${selSp}#${sel.seq} as verified memory`);
        await renderMemoryView();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  // Pin / Unpin Human Truth
  const actAuth = sheet.querySelector("#br-act-auth");
  if (actAuth) {
    actAuth.onclick = async () => {
      memoryState.fragMenuOpen = false;
      try {
        await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(selSp)}/fragments/${sel.seq}/authority`, {
          method: "POST",
          body: { pinned: !sel.isAuthority },
        });
        showToast(sel.isAuthority ? `Unpinned ${selSp}#${sel.seq}` : `Pinned ${selSp}#${sel.seq} against AI overwrites`);
        await refreshAll();
        await renderMemoryView();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  }

  // Add Follow-up Note (cryptographic AORG Refines edge!)
  const actFollowup = sheet.querySelector("#br-act-followup");
  if (actFollowup) {
    actFollowup.onclick = () => {
      memoryState.fragMenuOpen = false;
      const expRoot = (memoryState.explore && memoryState.explore.root) || {};
      const hdp = expRoot.hdp || sel.hdp || "";
      const leaf = expRoot.leaf || sel.leaf || "";
      openNewFragmentModal({
        space: selSp,
        domain: expRoot.domain || sel.domain || "default",
        refines:
          hdp.length === 64 && leaf.length === 64
            ? { targetShard: selSp, targetSeq: sel.seq, targetHdp: hdp, targetLeaf: leaf, kind: "refines" }
            : null,
        refinesLabel: `${selSp}#${sel.seq}`,
      });
    };
  }

  // Turn into Rule
  const actLaw = sheet.querySelector("#br-act-law");
  if (actLaw) {
    actLaw.onclick = () => {
      memoryState.fragMenuOpen = false;
      openPromoteToLawModal(selSp, sel.seq, sel.previewText);
    };
  }

  // Rule Out / Refute
  const actRef = sheet.querySelector("#br-act-refute");
  if (actRef) {
    actRef.onclick = () => {
      memoryState.fragMenuOpen = false;
      openModal(
        `Rule out memory ${selSp}#${sel.seq}`,
        `<div class="form-stack">
          <div class="section-sub">Retires <code>${esc(selSp)}#${sel.seq}</code> while keeping its history auditable.</div>
          <div>
            <label class="field-label" for="rf-why">Why was this ruled out?</label>
            <input id="rf-why" class="text-input" type="text" value="Ruled out by you in Memory">
          </div>
          <label class="section-sub" style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input id="rf-ro" type="checkbox" checked>
            Save a warning card so future AI sessions do not retry it
          </label>
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button id="rf-cancel" type="button" class="ghost-btn sm">Cancel</button>
            <button id="rf-go" type="button" class="primary-btn sm">Rule out</button>
          </div>
        </div>`,
        (mroot) => {
          mroot.querySelector("#rf-cancel").onclick = closeModal;
          mroot.querySelector("#rf-go").onclick = async () => {
            const why = mroot.querySelector("#rf-why").value.trim() || "Ruled out by owner";
            const saveRO = mroot.querySelector("#rf-ro").checked;
            try {
              await apiFetch("/api/memory/v1/hygiene/supersede", {
                method: "POST",
                body: { space: selSp, seq: sel.seq, newText: "", reason: why },
              });
              if (saveRO) {
                await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(selSp)}/ruled-out`, {
                  method: "POST",
                  body: { space: selSp, rejected: extractReadableTitle(sel.previewText, `Memory #${sel.seq}`), reason: why },
                });
              }
              closeModal();
              showToast(saveRO ? `Ruled out ${selSp}#${sel.seq} and saved warning` : `Retired ${selSp}#${sel.seq}`);
              memoryState.selectedSeq = 0;
              await refreshAll();
              await renderMemoryView();
            } catch (e) {
              showToast(e.message, true);
            }
          };
        }
      );
    };
  }

  // Pause / Resume single memory
  const actPause = sheet.querySelector("#br-act-pause");
  if (actPause) {
    actPause.onclick = async () => {
      memoryState.fragMenuOpen = false;
      try {
        await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(selSp)}/fragments/${sel.seq}/pause`, {
          method: "POST",
          body: { paused: !sel.paused },
        });
        showToast(sel.paused ? `Resumed #${sel.seq} for AI` : `Paused #${sel.seq} for AI`);
        await renderMemoryView();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  }

  // Delete (non-destructive retire from active recall)
  const actDel = sheet.querySelector("#br-act-del");
  if (actDel) {
    actDel.onclick = async () => {
      memoryState.fragMenuOpen = false;
      try {
        await callMemoryRPC({ op: "memory.delete", space: selSp, seq: sel.seq });
        showToast(`Removed ${selSp}#${sel.seq} from active memory`);
        memoryState.selectedSeq = 0;
        memoryState.editingInline = false;
        memoryState.historyKey = "";
        await refreshAll();
        await renderMemoryView();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  }
}

/* ---------------- SHARED READ KEYS & DUPLICATE CHECK MODALS (PLAIN ENGLISH) ---------------- */

function openHandoffKeysManagerModal(space) {
  const rowsHTML = memoryState.keyrings.length
    ? memoryState.keyrings
        .map((k) => {
          const revoked = k.revokedUnix > 0;
          const root12 = String(k.clearanceRoot || "").slice(0, 12);
          return `<div class="list-row">
            <div style="min-width:0;flex:1">
              <div><strong>${esc(k.label || `Key ${root12}`)}</strong> <span class="pill ${revoked ? "pill-bad" : "pill-ok"}">${revoked ? "Revoked" : `Epochs ${k.minEpoch}..${k.maxEpoch}`}</span></div>
              <div class="section-sub">Zones: ${esc(k.allowedZonesJson || "Context, Public")} · Topics: ${esc(k.domainsJson || "default")}</div>
            </div>
            <div style="display:flex;gap:6px">
              <button type="button" class="ghost-btn sm" data-sim-kr="${esc(k.clearanceRoot)}">Preview view</button>
              ${!revoked ? `<button type="button" class="ghost-btn danger-subtle sm" data-rev-kr="${esc(k.clearanceRoot)}">Revoke</button>` : ""}
            </div>
          </div>`;
        })
        .join("")
    : `<div class="empty-quiet">No shared read keys created for <code>${esc(space)}</code> yet.</div>`;

  openModal(
    `Shared read keys · ${space}`,
    `<div class="form-stack">
      <div class="section-sub">Create a scoped read-only key for a teammate or auditor covering chosen topics and epochs. Your master key and Vault secrets remain unreachable.</div>
      <form id="mint-kr-form" class="form-stack" style="padding:12px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)">
        <div class="mid-grid">
          <div>
            <label class="field-label" for="mk-label">Recipient label</label>
            <input id="mk-label" class="text-input" type="text" placeholder="e.g. Security reviewer">
          </div>
          <div>
            <label class="field-label" for="mk-dom">Allowed topics</label>
            <input id="mk-dom" class="text-input mono" type="text" value="default" placeholder="default, auth, billing">
          </div>
        </div>
        <div class="mid-grid" style="align-items:end">
          <div>
            <label class="field-label" for="mk-pub">Visibility level</label>
            <select id="mk-pub" class="select-input">
              <option value="0">Context and Public</option>
              <option value="1">Public only</option>
            </select>
          </div>
          <button type="submit" class="primary-btn sm">Create and copy key</button>
        </div>
      </form>
      <div class="stack-list" style="max-height:220px;overflow-y:auto">${rowsHTML}</div>
      <div class="section-sub">Revoking blocks live queries immediately and advances <code>${esc(space)}</code> to the next key epoch so new memories stay unreadable to old keys.</div>
    </div>`,
    (mroot) => {
      mroot.querySelector("#mint-kr-form").onsubmit = async (ev) => {
        ev.preventDefault();
        const doms = mroot.querySelector("#mk-dom").value.split(",").map((s) => s.trim()).filter(Boolean);
        try {
          await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(space)}/keyring`, {
            method: "POST",
            body: {
              space,
              label: mroot.querySelector("#mk-label").value.trim(),
              publicOnly: mroot.querySelector("#mk-pub").value === "1",
              allowedDomains: doms.length ? doms : ["default"],
            },
          });
          await apiFetch("/api/host/handoff", { method: "POST", body: { space } }).catch(() => {});
          closeModal();
          showToast(`Created shared read key for ${space}`);
          void renderMemoryView();
        } catch (e) {
          showToast(e.message, true);
        }
      };
      mroot.querySelectorAll("[data-sim-kr]").forEach((b) => {
        b.onclick = () => {
          closeModal();
          memoryState.viewerKind = "keyring";
          memoryState.viewerKeyring = b.dataset.simKr;
          void renderMemoryView();
        };
      });
      mroot.querySelectorAll("[data-rev-kr]").forEach((b) => {
        b.onclick = async () => {
          try {
            const r = await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(space)}/keyrings/revoke`, {
              method: "POST",
              body: { clearanceRoot: b.dataset.revKr, rotateEpoch: true },
            });
            closeModal();
            showToast(`Revoked key and advanced ${space} to epoch ${r.newBrainEpoch || "next"}`);
            void renderMemoryView();
          } catch (e) {
            showToast(e.message, true);
          }
        };
      });
    }
  );
}

function formatTriageEntry(item, kindLabel) {
  if (!item || typeof item !== "object") return `<div class="list-row"><span>${esc(String(item || ""))}</span></div>`;
  const summary =
    item.reason ||
    item.detail ||
    item.summary ||
    item.key ||
    (Array.isArray(item.paths) ? item.paths.join(", ") : "") ||
    (Array.isArray(item.files) ? item.files.join(", ") : "") ||
    "Review overlapping statements";
  const where = item.path || item.file || (Array.isArray(item.seqs) ? item.seqs.map((s) => `#${s}`).join(", ") : "");
  return `<div class="list-row">
    <div style="min-width:0;flex:1">
      <div><strong>${esc(kindLabel)}</strong>${where ? ` · <span class="mono section-sub">${esc(where)}</span>` : ""}</div>
      <div class="section-sub">${esc(summary)}</div>
    </div>
  </div>`;
}

async function openHygieneTriageModal(space) {
  openModal(`Memory health check · ${space}`, `<div class="section-sub">Checking for duplicate notes and conflicting facts...</div>`);
  try {
    const rep = await apiFetch("/api/memory/v1/brain/consolidate", { method: "POST", body: { space } });
    const dups = Array.isArray(rep.duplicates) ? rep.duplicates : [];
    const confs = Array.isArray(rep.conflicts) ? rep.conflicts : [];
    const rows = [
      ...confs.map((c) => formatTriageEntry(c, "Conflicting fact")),
      ...dups.map((d) => formatTriageEntry(d, "Near-duplicate notes")),
    ];
    document.getElementById("modal-body").innerHTML = `<div class="form-stack">
      <div class="section-sub">Found <strong class="num">${confs.length}</strong> conflict(s) and <strong class="num">${dups.length}</strong> duplicate group(s) in <code>${esc(space)}</code>.</div>
      <div class="stack-list">${
        rows.join("") || `<div class="empty-quiet">Everything in <code>${esc(space)}</code> looks clean and consistent.</div>`
      }</div>
    </div>`;
  } catch (e) {
    document.getElementById("modal-body").innerHTML = `<div class="section-sub">${esc(e.message)}</div>`;
  }
}
