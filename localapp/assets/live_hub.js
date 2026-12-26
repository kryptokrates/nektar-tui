import {
  state,
  esc,
  formatAge,
  renderMarkdownSafe,
  apiFetch,
  showToast,
  switchTab,
  openOverflowView,
  openNewFragmentModal,
  refreshAll,
  syncShellSpaceControls,
  isSyntheticTestSpace,
} from "./app.js";
import { extractReadableTitle } from "./memory_view.js";
import {
  KNOWN_AGENT_LABELS,
  normAgentID,
  friendlyActorLabel,
  getVerifiedConnections,
  getNeedsRepairConnections,
  getAvailableConnections,
  collectConnectedAgents,
  runLiveConnectionProbe,
  repairAndTestConnection,
} from "./connections.js";

export { collectConnectedAgents };

const liveState = {
  lens: "all", // "all" | "memories" | "checks"
  agentFilter: "", // "" = All verified AIs, or agent id ("codex", "claude", etc.)
  spaceFilter: "", // "" = All projects (excludes synthetic test spaces)
  fragments: [],
  selectedItemKey: "",
  selectedKind: "", // "memory" | "check"
  selectedSpace: "",
  selectedSeq: 0,
  explore: null,
  historyNodes: [],
  historyKey: "",
  historyExpandedVer: 0,
  recordOpen: false,
  navStack: [],
  navIndex: -1,
  listScrollTop: 0,
  lastFingerprint: "",
  loadingSeq: 0,
};

function isInternalSystemMeta(raw) {
  const s = String(raw || "").trim();
  if (!s) return false;
  return s.startsWith("__") || s.startsWith("shard:__") || /(?:^|[\s:/|#])__[a-z0-9_]+__/i.test(s);
}

function isProbeNoise(rawWhy, rawPrefix) {
  const combined = `${rawWhy || ""} ${rawPrefix || ""}`.toLowerCase();
  return combined.includes("self_test") || combined.includes("connprobe");
}

function shortHash(val, len = 16) {
  const s = String(val || "").trim();
  if (!s) return "";
  return s.length > len ? `${s.slice(0, len)}...` : s;
}

function parseStructuredLine(line) {
  const t = String(line || "").trim();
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
  return { kind, topic, pairs };
}

function renderCleanFragmentProse(rawText) {
  const lines = String(rawText || "").replace(/\r\n/g, "\n").split("\n");
  const cards = [];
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
        cards.push(st);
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

  const cardsHTML = cards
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

function isRuledOutItem(f) {
  return Boolean(f && (f.class === "ruled_out" || String(f.text || "").includes("::EXCLUDE{")));
}

async function callMemoryRPC(payload) {
  const res = await apiFetch("/api/memory/v1/rpc", { method: "POST", body: payload });
  return res && typeof res.result === "object" && res.result !== null ? res.result : res;
}

function collectFragmentAgentTouches(space, seq, includeSpaceLevel = false) {
  const touches = [];
  const seen = new Set();
  for (const a of state.accessLog || []) {
    const aShard = String(a.shard || "");
    const aSeq = Number(a.seq || 0);
    if (aShard !== String(space || "")) continue;
    if (aSeq !== Number(seq || 0) && !(includeSpaceLevel && aSeq === 0)) continue;
    const ag = normAgentID(a.client);
    if (!ag) continue;
    const op = String(a.op || "read").toLowerCase();
    const verb = op === "write" ? "Saved by" : "Recalled by";
    const key = `${ag}|${verb}`;
    if (seen.has(key)) continue;
    seen.add(key);
    touches.push({
      agentId: ag,
      label: KNOWN_AGENT_LABELS[ag] || ag,
      verb,
      op,
      tsSec: Number(a.ts || 0),
      tsMs: Number(a.ts || 0) > 1e11 ? Number(a.ts) : Number(a.ts || 0) * 1000,
    });
  }
  touches.sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0));
  return touches;
}

function fragmentMatchesAgentFilter(frag, agentId) {
  if (!agentId) return true;
  if (normAgentID(frag.author) === agentId || normAgentID(frag.authorLabel) === agentId) return true;
  for (const a of state.accessLog || []) {
    if (normAgentID(a.client) !== agentId) continue;
    if (String(a.shard || "") === String(frag.space || "") && (!a.seq || Number(a.seq) === Number(frag.seq))) {
      return true;
    }
  }
  return false;
}

function friendlyToolClassLabel(tc) {
  const low = String(tc || "").toLowerCase();
  if (low === "shell" || low === "cmd") return "Shell command";
  if (low === "write" || low === "file_write") return "File edit";
  if (low === "read" || low === "file_read") return "File read";
  if (low === "delete" || low === "file_delete") return "File delete";
  if (low === "network") return "Network request";
  if (low === "mcp") return "MCP tool call";
  if (low === "door" || low === "door_unlock") return "Vault handle access";
  return low ? `${low.charAt(0).toUpperCase() + low.slice(1)} action` : "Tool action";
}

function cleanTargetPreview(rawTarget, maxLen = 46) {
  let s = String(rawTarget || "").trim().replace(/^["'`]+|["'`]+$/g, "").trim();
  if (!s) return "";
  s = s.replace(/\s+/g, " ");
  if (/^[a-z]:\\/i.test(s) || s.startsWith("/")) {
    const parts = s.split(/[\\/]/).filter(Boolean);
    if (parts.length >= 2) {
      s = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    }
  }
  return s.length > maxLen ? `${s.slice(0, maxLen)}...` : s;
}

function parseRuleCheckPresentation(rawWhy, decision, toolClass, rawPrefix) {
  const blocked = decision === "Blocked";
  const held = decision === "Held";
  const s = String(rawWhy || "").trim();
  let noun = friendlyToolClassLabel(toolClass);
  let target = cleanTargetPreview(rawPrefix);
  let cleanReason = s;

  const mProven = s.match(/^(PROVEN|DENIED|UNPROVABLE)\s*\(\s*([a-z0-9_-]+)\s+on\s+([^)]+)\)$/i);
  if (mProven) {
    noun = friendlyToolClassLabel(mProven[2]);
    if (!target) target = cleanTargetPreview(mProven[3]);
    cleanReason = blocked
      ? `Blocked by active Rules for ${noun.toLowerCase()}.`
      : held
        ? `Held by active Rules pending confirmation.`
        : `Checked against active Rules and permitted.`;
  }

  const mFence = s.match(/self-protection fence blocked access to .*?\(([^)]+)\)/i);
  if (mFence && mFence[1]) {
    target = cleanTargetPreview(mFence[1]);
    return {
      noun: "Protected file",
      target,
      title: `Protected file blocked: ${target}`,
      reason: "Nektar self-protection keeps daemon credentials, hooks, and active Rules tamper-proof.",
    };
  }

  const mDenied = s.match(/DENIED by Rules? (?:"([^"]*)" )?for ([a-z0-9_-]+)\("([^"]+)"\)/i);
  if (mDenied) {
    const ruleSpace = mDenied[1] || "";
    noun = friendlyToolClassLabel(mDenied[2]);
    target = cleanTargetPreview(mDenied[3]);
    return {
      noun,
      target,
      title: target ? `${noun} blocked: ${target}` : `${noun} blocked`,
      reason: ruleSpace
        ? `Active Rule in "${ruleSpace}" forbids this ${noun.toLowerCase()}.`
        : `Active Rule forbids this ${noun.toLowerCase()}.`,
    };
  }

  const baseTitle = blocked
    ? `${noun} blocked`
    : held
      ? `${noun} held for approval`
      : `${noun} allowed`;

  const title = target && (blocked || held || target.length <= 28)
    ? `${baseTitle}: ${target}`
    : baseTitle;

  if (!cleanReason) {
    cleanReason = blocked
      ? "Blocked deterministically outside the AI model before execution."
      : held
        ? "Paused outside the AI model waiting for your decision."
        : "Checked deterministically outside the AI model and allowed.";
  }

  return { noun, target, title, reason: cleanReason };
}

function buildRuleCheckItems(spaceFilter, agentFilter) {
  const rawChecks = [];
  const seen = new Set();

  for (const g of state.host.gate || []) {
    if (isInternalSystemMeta(g.why) || isInternalSystemMeta(g.ruleSpace)) continue;
    if (isProbeNoise(g.why, g.prefix)) continue;
    const gSpace = String(g.ruleSpace || "").trim();
    if (spaceFilter && gSpace && gSpace !== spaceFilter) continue;
    const rawDec = String(g.decision || "").toUpperCase();
    const decision = rawDec === "BLOCKED" || rawDec === "DENIED" ? "Blocked" : rawDec === "ESCALATED" ? "Held" : "Allowed";
    const agId = normAgentID(g.agent);
    if (agentFilter && agId !== agentFilter) continue;
    const tsMs = Number(g.atUnix || 0) * 1000;
    const dedupeKey = `${tsMs}|${agId}|${g.toolClass || ""}|${g.prefix || ""}|${g.why || ""}|${decision}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const pres = parseRuleCheckPresentation(g.why, decision, g.toolClass, g.prefix);
    rawChecks.push({
      rawKey: dedupeKey,
      tsMs,
      agentId: agId,
      agentLabel: agId ? (KNOWN_AGENT_LABELS[agId] || agId) : friendlyActorLabel(g.agent),
      decision,
      tone: decision === "Blocked" ? "bad" : decision === "Held" ? "warn" : "ok",
      title: pres.title,
      actionNoun: pres.noun,
      target: pres.target || cleanTargetPreview(g.prefix, 80),
      reason: pres.reason,
      rawDetail: String(g.why || ""),
      space: gSpace || "safety",
      toolClass: String(g.toolClass || ""),
      receipt: String(g.receipt || ""),
      seq: Number(g.seq || 0),
      hdp: String(g.hdp || ""),
      rawGate: g,
    });
  }

  for (const ev of state.liveEvents || []) {
    if (ev.source !== "gate" && ev.source !== "judge") continue;
    if (isInternalSystemMeta(ev.label) || isInternalSystemMeta(ev.topic)) continue;
    if (isProbeNoise(ev.label, "")) continue;
    const badge = String(ev.badge || "").toUpperCase();
    if (!["DENIED", "BLOCKED", "PROVEN", "ESCALATED", "UNPROVABLE"].includes(badge)) continue;
    const decision = (badge === "DENIED" || badge === "BLOCKED") ? "Blocked" : (badge === "ESCALATED" || badge === "UNPROVABLE") ? "Held" : "Allowed";
    const agId = normAgentID(ev.agent);
    if (agentFilter && agId !== agentFilter) continue;
    const tsMs = Number(ev.ts || 0);
    const dedupeKey = `${tsMs}|${agId}|${ev.label || ""}|${decision}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const pres = parseRuleCheckPresentation(ev.label, decision, "", "");
    rawChecks.push({
      rawKey: dedupeKey,
      tsMs,
      agentId: agId,
      agentLabel: agId ? (KNOWN_AGENT_LABELS[agId] || agId) : "Local check",
      decision,
      tone: decision === "Blocked" ? "bad" : decision === "Held" ? "warn" : "ok",
      title: pres.title,
      actionNoun: pres.noun,
      target: pres.target,
      reason: pres.reason,
      rawDetail: String(ev.label || ""),
      space: spaceFilter || "safety",
      toolClass: "",
      receipt: String(ev.receipt || ""),
      seq: 0,
      hdp: "",
      rawGate: null,
    });
  }

  rawChecks.sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0));

  // Collapse repetitive routine "Allowed" bursts by (agentId, actionNoun, title) so 70 routine
  // checks never drown out high-signal Blocked verdicts or shared Memory updates.
  const grouped = [];
  const allowedBuckets = new Map();

  for (const c of rawChecks) {
    if (c.decision === "Allowed") {
      const bucketKey = `${c.agentId}|${c.actionNoun}|${c.title}|${c.space}`;
      const existing = allowedBuckets.get(bucketKey);
      if (existing) {
        existing.repeatCount += 1;
        if (!existing.receipt && c.receipt) existing.receipt = c.receipt;
        continue;
      }
      const entry = Object.assign({}, c, {
        repeatCount: 1,
        itemKey: `chk:allow:${bucketKey}`,
      });
      allowedBuckets.set(bucketKey, entry);
      grouped.push(entry);
    } else {
      const prev = grouped[grouped.length - 1];
      if (
        prev &&
        prev.decision === c.decision &&
        prev.agentId === c.agentId &&
        prev.title === c.title &&
        Math.abs((prev.tsMs || 0) - (c.tsMs || 0)) < 120_000
      ) {
        prev.repeatCount += 1;
        if (!prev.receipt && c.receipt) prev.receipt = c.receipt;
        continue;
      }
      grouped.push(
        Object.assign({}, c, {
          repeatCount: 1,
          itemKey: `chk:${c.decision.toLowerCase()}:${c.tsMs}:${c.agentId}:${c.title}`,
        })
      );
    }
  }

  return grouped.slice(0, 60).map((check) => ({
    kind: "check",
    itemKey: check.itemKey,
    tsMs: check.tsMs,
    check,
  }));
}

async function fetchLiveFragments(spaceFilter) {
  const mapItem = (c) => ({
    space: c.space || spaceFilter || "personal",
    seq: Number(c.seq || 0),
    hdp: c.hdp || "",
    zone: c.zone === "public" || c.zoneLabel === "Public" ? "Public" : "Context",
    domain: c.domain || "default",
    epoch: Number(c.epoch || 1),
    text: c.text || "",
    createdAt: Number(c.createdAt || 0),
    anchorTxid: c.anchorTxid || "",
    version: Number(c.version || 1),
    hasHistory: Boolean(c.hasHistory || Number(c.version || 1) > 1),
    author: c.author || "",
    authorLabel: c.authorLabel || "",
    isAuthority: Boolean(c.isHumanTruth),
    epistemicBasis: c.epistemicBasis || (c.isHumanTruth ? "owner_asserted" : ""),
    freshnessStatus: c.freshnessStatus || "",
  });

  try {
    const res = await callMemoryRPC({
      op: "memory.feed",
      spaces: spaceFilter ? [spaceFilter] : [],
      zones: ["context", "public"],
      search: "",
      limit: 120,
    });
    const rawItems = Array.isArray(res && res.items) ? res.items : [];
    const filtered = spaceFilter
      ? rawItems
      : rawItems.filter((x) => !isSyntheticTestSpace(x.space));
    return filtered.map(mapItem);
  } catch {
    return [];
  }
}

function buildLiveMemoryItems(frags, agentFilter) {
  const visible = frags.filter((f) => fragmentMatchesAgentFilter(f, agentFilter));

  // Track which fragment is newest in each space so space-level AI recall queries (seq === 0)
  // enrich that project's top memory instead of creating empty un-inspectable rows.
  const newestSeqBySpace = new Map();
  for (const f of visible) {
    const cur = newestSeqBySpace.get(f.space) || 0;
    if (f.seq > cur) newestSeqBySpace.set(f.space, f.seq);
  }

  // Collapse identical duplicate text clones within the same project space so repeated automated
  // test writes (e.g. 23 identical notes in one space) render as one crisp card with repeatCount.
  const dedupedByContent = new Map();
  for (const f of visible) {
    const normText = String(f.text || "").trim().replace(/\s+/g, " ");
    const contentKey = `${f.space}::${f.zone}::${normText}`;
    const existing = dedupedByContent.get(contentKey);
    if (existing) {
      existing.similarCount += 1;
      if (f.seq > existing.frag.seq) {
        existing.frag = f;
      }
      continue;
    }
    dedupedByContent.set(contentKey, { frag: f, similarCount: 1 });
  }

  const items = [];
  for (const { frag, similarCount } of dedupedByContent.values()) {
    const isTopInSpace = newestSeqBySpace.get(frag.space) === frag.seq;
    const touches = collectFragmentAgentTouches(frag.space, frag.seq, isTopInSpace);
    const latestRecall = touches.find((t) => t.op !== "write") || null;
    const createdMs = Number(frag.createdAt || 0) * 1000;
    const recallNewer = Boolean(latestRecall && latestRecall.tsMs > createdMs);
    const tsMs = Math.max(createdMs, latestRecall ? latestRecall.tsMs : 0);

    items.push({
      kind: "memory",
      itemKey: `mem:${frag.space}#${frag.seq}`,
      tsMs,
      space: frag.space,
      seq: frag.seq,
      frag,
      similarCount,
      latestRecall: recallNewer ? latestRecall : null,
      touches,
    });
  }

  items.sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0) || b.seq - a.seq);
  return items;
}

async function fetchSelectedStory(space, seq, forceHistory = false) {
  if (!space || seq <= 0) {
    liveState.explore = null;
    liveState.historyNodes = [];
    liveState.historyKey = "";
    return;
  }
  const key = `${space}#${seq}`;
  const encSp = encodeURIComponent(space);
  const expPromise = apiFetch(`/api/memory/v1/spaces/${encSp}/fragments/${seq}/explore`).catch(async () => {
    const lin = await apiFetch(`/api/memory/v1/spaces/${encSp}/fragments/${seq}/lineage`).catch(() => null);
    if (!lin) return null;
    return {
      space,
      seq,
      root: { space, seq, commitHash: lin.commitHash || "" },
      ancestors: [],
      descendants: [],
      backlinks: [],
      freshness: lin.freshness || null,
      epistemicBasis: lin.epistemicBasis || "",
      decayRemainingSec: lin.decayRemainingSec || 0,
      commitHash: lin.commitHash || "",
    };
  });

  const needHist = forceHistory || liveState.historyKey !== key;
  const histPromise = needHist
    ? callMemoryRPC({ op: "memory.history", space, seq }).catch(() => ({ history: [] }))
    : Promise.resolve(null);

  const [expData, histRes] = await Promise.all([expPromise, histPromise]);
  liveState.explore = expData;
  if (histRes) {
    const list = Array.isArray(histRes.history)
      ? histRes.history
      : (Array.isArray(histRes.versions) ? histRes.versions : []);
    liveState.historyNodes = list;
    liveState.historyKey = key;
    if (!liveState.historyExpandedVer || !list.some((n) => Number(n.version) === Number(liveState.historyExpandedVer))) {
      liveState.historyExpandedVer = list.length ? Number(list[list.length - 1].version || list.length) : 0;
    }
  }
}

function pushStoryNav(space, seq) {
  const sp = String(space || "").trim();
  const n = Number(seq || 0);
  if (!sp || n <= 0) return;
  const cur = liveState.navStack[liveState.navIndex];
  if (cur && cur.space === sp && cur.seq === n) return;
  const next = liveState.navStack.slice(0, liveState.navIndex + 1);
  next.push({ space: sp, seq: n });
  if (next.length > 24) next.shift();
  liveState.navStack = next;
  liveState.navIndex = next.length - 1;
}

function computeLiveFingerprint(verified, repairs, available, memoryItems, checkItems) {
  const connSig = [...verified, ...repairs, ...available]
    .map((c) => `${c.id}:${c.status}:${c.liveVerified ? 1 : 0}:${c.mcpToolsCount}:${c.hot ? 1 : 0}`)
    .join("|");
  const memSig = memoryItems
    .slice(0, 25)
    .map((m) => `${m.itemKey}:${m.frag.version}:${m.frag.zone}:${m.tsMs}`)
    .join("|");
  const checkSig = checkItems
    .slice(0, 20)
    .map((c) => `${c.itemKey}:${c.tsMs}:${c.check.repeatCount}`)
    .join("|");
  return [
    liveState.spaceFilter,
    state.connectionsTesting ? "testing" : "idle",
    state.connectionsLastTestedMs,
    liveState.lens,
    liveState.agentFilter,
    liveState.selectedItemKey,
    liveState.selectedSpace,
    liveState.selectedSeq,
    liveState.historyNodes.length,
    liveState.historyExpandedVer,
    (state.escalations || []).length,
    (state.undoQueue || []).length,
    (state.ruledOutCandidates || []).length,
    connSig,
    memSig,
    checkSig,
  ].join("::");
}

export async function renderLiveView(opts = {}) {
  const root = document.getElementById("view-live");
  if (!root) return;

  const isBackground = Boolean(opts && opts.background);
  if (isBackground) {
    const selText = typeof window.getSelection === "function" ? String(window.getSelection() || "") : "";
    if (selText.length > 0) return;
  }

  const streamEl = root.querySelector(".live-stream");
  if (streamEl) liveState.listScrollTop = streamEl.scrollTop;

  const spaceFilter = state.liveSpaceFilter || "";
  const spaceChanged = liveState.spaceFilter !== spaceFilter;
  liveState.spaceFilter = spaceFilter;
  if (spaceChanged) {
    liveState.selectedItemKey = "";
    liveState.selectedKind = "";
    liveState.selectedSeq = 0;
    liveState.selectedSpace = "";
    liveState.navStack = [];
    liveState.navIndex = -1;
    liveState.listScrollTop = 0;
  }

  const reqToken = ++liveState.loadingSeq;
  const frags = await fetchLiveFragments(spaceFilter);
  if (reqToken !== liveState.loadingSeq) return;
  liveState.fragments = frags;

  const nowMs = Date.now();
  const verified = getVerifiedConnections(nowMs);
  const repairs = getNeedsRepairConnections(nowMs);
  const available = getAvailableConnections(nowMs);

  if (liveState.agentFilter && !verified.some((a) => a.id === liveState.agentFilter)) {
    liveState.agentFilter = "";
  }

  const memoryItems = buildLiveMemoryItems(frags, liveState.agentFilter);
  const checkItems = buildRuleCheckItems(spaceFilter, liveState.agentFilter);
  const allItems = [...memoryItems, ...checkItems].sort((a, b) => (b.tsMs || 0) - (a.tsMs || 0));

  const activeItems =
    liveState.lens === "memories"
      ? memoryItems
      : liveState.lens === "checks"
        ? checkItems
        : allItems;

  const hasPinnedNav = liveState.selectedKind === "memory" && liveState.navStack.length > 1 && liveState.selectedSeq > 0;
  let selItem = activeItems.find((it) => it.itemKey === liveState.selectedItemKey) || null;
  if (!selItem && !hasPinnedNav) {
    selItem = activeItems[0] || null;
    if (selItem) {
      liveState.selectedItemKey = selItem.itemKey;
      liveState.selectedKind = selItem.kind;
      if (selItem.kind === "memory") {
        liveState.selectedSpace = selItem.space;
        liveState.selectedSeq = selItem.seq;
      } else {
        liveState.selectedSpace = "";
        liveState.selectedSeq = 0;
      }
    } else {
      liveState.selectedItemKey = "";
      liveState.selectedKind = "";
      liveState.selectedSpace = "";
      liveState.selectedSeq = 0;
    }
  }

  if (liveState.selectedKind === "memory" && liveState.selectedSeq > 0) {
    await fetchSelectedStory(liveState.selectedSpace || spaceFilter || "personal", liveState.selectedSeq, false);
    if (reqToken !== liveState.loadingSeq) return;
  }

  if (isBackground && root.children.length > 0) {
    const nextFp = computeLiveFingerprint(verified, repairs, available, memoryItems, checkItems);
    if (nextFp === liveState.lastFingerprint) return;
  }

  paintLiveView(root, spaceFilter, verified, repairs, available, allItems, memoryItems, checkItems, activeItems);
}

function paintLiveView(root, spaceFilter, verified, repairs, available, allItems, memoryItems, checkItems, activeItems) {
  root.innerHTML = `
    <div class="live-shell">
      ${renderConnectionsStripHTML(verified, repairs, available)}
      ${renderActionableDecisionsHTML()}
      ${renderLiveWorkspaceHTML(spaceFilter, verified, allItems, memoryItems, checkItems, activeItems)}
    </div>`;

  liveState.lastFingerprint = computeLiveFingerprint(verified, repairs, available, memoryItems, checkItems);
  bindLiveEvents(root, spaceFilter, activeItems);

  const nextStream = root.querySelector(".live-stream");
  if (nextStream && liveState.listScrollTop > 0) {
    nextStream.scrollTop = liveState.listScrollTop;
  }
}

/* ---------------- 1. VERIFIED AI CONNECTIONS STRIP (ZERO FALSE POSITIVES) ---------------- */

function renderConnectionsStripHTML(verified, repairs, available) {
  const testing = Boolean(state.connectionsTesting);
  const testedAge = state.connectionsLastTestedMs ? formatAge(state.connectionsLastTestedMs) : "";

  let pillsHTML = "";
  if (verified.length > 0) {
    const allActive = liveState.agentFilter === "";
    pillsHTML += `<button type="button" class="live-ai-pill${allActive ? " is-active" : ""}" data-live-agent="">
      <span>All AIs</span>
      <span class="live-ai-count num">${verified.length}</span>
    </button>`;

    for (const a of verified) {
      const isAct = liveState.agentFilter === a.id;
      const surfNote = Array.isArray(a.surfaces) && a.surfaces.length ? ` [${a.surfaces.join(" + ")}]` : "";
      const tip = a.liveVerified
        ? `${a.label}${surfNote}: live handshake & tool call verified (${a.mcpToolsCount || 9} MCP tools, ${a.mcpLatencyMs || 0}ms)`
        : `${a.label}${surfNote}: configured, click Test connections to run live handshake`;
      pillsHTML += `<button type="button" class="live-ai-pill${isAct ? " is-active" : ""}${a.hot ? " is-hot" : ""}" data-live-agent="${esc(a.id)}" title="${esc(tip)}">
        <span class="live-ai-dot ${a.liveVerified ? "is-verified" : "is-configured"}"></span>
        <span>${esc(a.shortLabel || a.label)}</span>
      </button>`;
    }
  } else if (!repairs.length) {
    if (available.length > 0) {
      pillsHTML = `<span class="live-conn-empty">${available.length} installed AI tool(s) ready to connect: ${esc(available.map((x) => x.label).join(", "))}.</span>`;
    } else {
      pillsHTML = `<span class="live-conn-empty">No supported AI tools connected on this machine yet.</span>`;
    }
  }

  const repairPillsHTML = repairs
    .map(
      (r) => `<div class="live-repair-chip" title="${esc(r.summary || "Connection check failed")}">
        <span class="live-ai-dot is-repair"></span>
        <span>${esc(r.label)} needs repair</span>
        <button type="button" class="live-inline-link" data-repair-agent="${esc(r.id)}"${testing ? " disabled" : ""}>Repair &amp; test</button>
      </div>`
    )
    .join("");

  const statusMeta = testing
    ? "Testing live connections..."
    : testedAge
      ? `Tested ${testedAge} ago`
      : "";

  return `
    <section class="live-conn-bar" aria-label="Verified AI connections">
      <div class="live-conn-left">
        ${pillsHTML}
        ${repairPillsHTML}
        ${!verified.length && available.length > 0 ? `<button type="button" class="primary-btn sm" id="live-connect-avail"${testing ? " disabled" : ""}>Connect &amp; test</button>` : ""}
      </div>
      <div class="live-conn-right">
        ${statusMeta ? `<span class="live-conn-meta num">${esc(statusMeta)}</span>` : ""}
        <button type="button" class="live-quiet-action" id="live-test-conns"${testing ? " disabled" : ""}>
          ${testing ? "Testing..." : "Test connections"}
        </button>
        <button type="button" class="live-quiet-action" id="live-manage-conns">Manage</button>
      </div>
    </section>`;
}

/* ---------------- 2. CONDITIONAL HUMAN DECISIONS (ZERO CLUTTER AT REST) ---------------- */

function renderActionableDecisionsHTML() {
  const rows = [];
  const dismissed = state.host.dismissed || {};

  for (const e of state.escalations || []) {
    if (e.kind === "gate_strict" || e.escalationKind === "gate_strict") {
      const ag = String(e.agent || "agent").trim();
      const tc = String(e.toolClass || "shell").trim();
      const pref = String(e.prefix || "").trim();
      const sp = String(e.space || e.shard || state.activeSpace).trim();
      const summary = String(e.destSummary || (pref ? `${ag} · ${tc}: ${pref}` : `${ag} · ${tc}`) || e.id).replace(/:\s*$/, "");
      rows.push(`<div class="live-decision-row" data-esc-row="${esc(e.id)}">
        <div class="live-decision-copy">
          <strong>Action held for your approval:</strong> ${esc(summary)}
          <label class="live-decision-check">
            <input type="checkbox" data-esc-allproj="${esc(e.id)}"> Apply across all projects
          </label>
        </div>
        <div class="live-decision-btns">
          <button class="ghost-btn sm" data-esc="${esc(e.id)}" data-act="approve" type="button">Allow once</button>
          ${pref ? `<button class="primary-btn sm" data-esc-always="${esc(e.id)}" data-esc-ag="${esc(ag)}" data-esc-tc="${esc(tc)}" data-esc-sp="${esc(sp)}" data-esc-pref="${esc(pref)}" type="button">Allow always</button>` : ""}
          <button class="ghost-btn sm" data-esc="${esc(e.id)}" data-act="deny" type="button">Deny</button>
        </div>
      </div>`);
      continue;
    }
    rows.push(`<div class="live-decision-row">
      <div class="live-decision-copy"><strong>Confirmation needed:</strong> ${esc(e.summary || e.escalationReason || e.command || e.id)}</div>
      <div class="live-decision-btns">
        <button class="primary-btn sm" data-esc="${esc(e.id)}" data-act="approve" type="button">Allow</button>
        <button class="ghost-btn sm" data-esc="${esc(e.id)}" data-act="deny" type="button">Deny</button>
      </div>
    </div>`);
  }

  for (const u of (state.undoQueue || []).slice(0, 2)) {
    rows.push(`<div class="live-decision-row">
      <div class="live-decision-copy"><strong>Recently auto-saved memory #${esc(u.seq || "")}:</strong> <span class="num">${esc(u.remainingSec || 0)}s</span> left to undo before batch anchoring.</div>
      <button class="ghost-btn sm" data-undo="${esc(u.id || "")}" type="button">Undo save</button>
    </div>`);
  }

  for (const cand of (state.ruledOutCandidates || []).slice(0, 2)) {
    const key = `ro:${cand.sessionId}`;
    if (dismissed[key]) continue;
    rows.push(`<div class="live-decision-row">
      <div class="live-decision-copy"><strong>Failed attempt noticed:</strong> ${esc(cand.rejected)}</div>
      <div class="live-decision-btns">
        <button class="primary-btn sm" data-ro-sid="${esc(cand.sessionId)}" data-ro-sp="${esc(cand.space || state.activeSpace)}" type="button">Save as ruled out</button>
        <button class="ghost-btn sm" data-ro-dismiss="${esc(key)}" type="button">Dismiss</button>
      </div>
    </div>`);
  }

  if (!rows.length) return "";
  return `<section class="live-decisions" aria-label="Items waiting for your decision">${rows.join("")}</section>`;
}

/* ---------------- 3. UNIFIED REAL-TIME ACTIVITY WORKSPACE (ZERO DUPLICATES WITH MEMORY TAB) ---------------- */

function renderLiveWorkspaceHTML(spaceFilter, verified, allItems, memoryItems, checkItems, activeItems) {
  const activeAgentObj = liveState.agentFilter ? verified.find((a) => a.id === liveState.agentFilter) : null;
  const agName = activeAgentObj ? (activeAgentObj.shortLabel || activeAgentObj.label) : "";

  let headingText = "Live activity";
  if (agName && spaceFilter) headingText = `Live activity · ${agName} in ${spaceFilter}`;
  else if (agName) headingText = `Live activity · ${agName}`;
  else if (spaceFilter) headingText = `Live activity in ${spaceFilter}`;

  const resetScopeHTML = spaceFilter
    ? `<button type="button" class="live-scope-reset" id="live-reset-all-projects">Show all projects</button>`
    : "";

  const lensToggleHTML = `
    <div class="seg-control" role="tablist" aria-label="Filter live activity">
      <button type="button" class="seg-btn${liveState.lens === "all" ? " active" : ""}" role="tab" aria-selected="${liveState.lens === "all" ? "true" : "false"}" data-live-lens="all">
        All${allItems.length ? ` <span class="num">${allItems.length}</span>` : ""}
      </button>
      <button type="button" class="seg-btn${liveState.lens === "memories" ? " active" : ""}" role="tab" aria-selected="${liveState.lens === "memories" ? "true" : "false"}" data-live-lens="memories">
        Memories${memoryItems.length ? ` <span class="num">${memoryItems.length}</span>` : ""}
      </button>
      <button type="button" class="seg-btn${liveState.lens === "checks" ? " active" : ""}" role="tab" aria-selected="${liveState.lens === "checks" ? "true" : "false"}" data-live-lens="checks">
        Rule checks${checkItems.length ? ` <span class="num">${checkItems.length}</span>` : ""}
      </button>
    </div>`;

  const bodyHTML = renderUnifiedStageHTML(spaceFilter, activeItems, activeAgentObj);

  return `
    <section class="live-workspace">
      <header class="live-ws-head">
        <div class="live-ws-title-group">
          <h2 class="live-ws-title">${esc(headingText)}</h2>
          ${resetScopeHTML}
        </div>
        ${lensToggleHTML}
      </header>
      ${bodyHTML}
    </section>`;
}

function renderStreamRowHTML(item, isSelected, showSpaceName) {
  if (item.kind === "check") {
    const c = item.check;
    const age = c.tsMs ? `${formatAge(c.tsMs)} ago` : "";
    const metaBits = [esc(c.agentLabel)];
    if (showSpaceName && c.space) metaBits.push(`<span class="mono">${esc(c.space)}</span>`);
    if (age) metaBits.push(`<span class="num">${esc(age)}</span>`);
    if (c.repeatCount > 1) metaBits.push(`<span class="num">×${c.repeatCount}</span>`);

    const rowAccent = c.decision === "Blocked" ? " is-blocked-row" : c.decision === "Held" ? " is-held-row" : "";
    return `<button type="button" class="live-row${isSelected ? " is-selected" : ""}${rowAccent}" data-live-item="${esc(item.itemKey)}">
      <span class="live-row-title">${esc(c.title)}</span>
      <span class="live-row-sub">
        <span>${metaBits.join(" · ")}</span>
        <span class="live-state-word is-${esc(c.tone)}">${esc(c.decision)}</span>
      </span>
    </button>`;
  }

  const f = item.frag;
  const title = extractReadableTitle(f.text, `Memory #${f.seq}`);
  const who = item.latestRecall
    ? `${item.latestRecall.label} recalled`
    : (() => {
        const w = friendlyActorLabel(f.authorLabel || f.author);
        return w.charAt(0).toUpperCase() + w.slice(1);
      })();

  const metaBits = [esc(who)];
  if (showSpaceName && f.space) metaBits.push(`<span class="mono">${esc(f.space)}</span>`);
  if (item.tsMs) metaBits.push(`<span class="num">${esc(formatAge(item.tsMs))} ago</span>`);
  if (Number(f.version || 1) > 1) metaBits.push(`<span class="num">v${Number(f.version)}</span>`);

  let stateWord = `<span class="live-state-word is-muted">Memory</span>`;
  if (isRuledOutItem(f)) stateWord = `<span class="live-state-word is-bad">Ruled out</span>`;
  else if (f.freshnessStatus === "drifted" || f.freshnessStatus === "stale") stateWord = `<span class="live-state-word is-warn">Code changed</span>`;
  else if (item.latestRecall) stateWord = `<span class="live-state-word is-cond">Recalled</span>`;
  else if (f.zone === "Public") stateWord = `<span class="live-state-word is-ok">Public</span>`;
  else if (Number(f.version || 1) > 1) stateWord = `<span class="live-state-word is-warn">Updated</span>`;

  return `<button type="button" class="live-row${isSelected ? " is-selected" : ""}" data-live-item="${esc(item.itemKey)}">
    <span class="live-row-title">${esc(title)}</span>
    <span class="live-row-sub">
      <span>${metaBits.join(" · ")}</span>
      ${stateWord}
    </span>
  </button>`;
}

function resolveSelectedMemoryFromState(defaultSpace, activeItems) {
  const hitItem = activeItems.find((it) => it.kind === "memory" && it.space === liveState.selectedSpace && it.seq === liveState.selectedSeq);
  if (hitItem) return { frag: hitItem.frag, item: hitItem };

  const hitFrag = (liveState.fragments || []).find(
    (f) => f.seq === liveState.selectedSeq && (!liveState.selectedSpace || f.space === liveState.selectedSpace)
  );
  if (hitFrag) return { frag: hitFrag, item: null };

  if (liveState.selectedSeq > 0 && liveState.explore && liveState.explore.root) {
    const r = liveState.explore.root;
    return {
      frag: {
        space: r.space || liveState.selectedSpace || defaultSpace || "personal",
        seq: Number(r.seq || liveState.selectedSeq),
        hdp: r.hdp || "",
        zone: String(r.zone || r.accessZone || "").toLowerCase() === "public" ? "Public" : "Context",
        domain: r.domain || "default",
        epoch: Number(r.epoch || 1),
        text: r.text || "",
        createdAt: Number(r.createdAt || 0),
        anchorTxid: r.anchorTxid || "",
        version: Number(r.version || 1),
        hasHistory: Boolean(r.hasHistory || Number(r.version || 1) > 1),
        author: r.author || "",
        authorLabel: r.authorLabel || "",
        isAuthority: Boolean(r.isHumanTruth),
        epistemicBasis: liveState.explore.epistemicBasis || "owner_asserted",
        freshnessStatus: "",
      },
      item: null,
    };
  }
  return { frag: null, item: null };
}

function renderUnifiedStageHTML(spaceFilter, activeItems, activeAgentObj) {
  const selItem = activeItems.find((it) => it.itemKey === liveState.selectedItemKey) || null;
  const memResolved = liveState.selectedKind === "memory"
    ? resolveSelectedMemoryFromState(spaceFilter, activeItems)
    : { frag: null, item: null };

  if (!activeItems.length && !memResolved.frag) {
    const scopeLabel = spaceFilter ? ` in ${esc(spaceFilter)}` : "";
    const emptyTitle = activeAgentObj
      ? `No live activity recorded with ${esc(activeAgentObj.label)}${scopeLabel} yet`
      : liveState.lens === "checks"
        ? `No pre-tool rule checks recorded${scopeLabel} yet`
        : `No live AI activity recorded${scopeLabel} yet`;
    const emptyCopy = activeAgentObj
      ? `Use ${esc(activeAgentObj.label)} to recall or save a memory or run a tool, or clear the AI filter above to view all live activity.`
      : spaceFilter
        ? "Switch back to All projects to watch live recalls, memory updates, and rule checks across every workspace."
        : "When your connected AIs recall or update memories or run tools checked by your Rules, each event streams here in real time.";

    return `
      <div class="live-empty-stage">
        <h3 class="live-empty-title">${emptyTitle}</h3>
        <p class="live-empty-copy">${emptyCopy}</p>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          ${activeAgentObj ? `<button type="button" class="primary-btn" id="live-clear-agent">Show all AIs</button>` : ""}
          ${spaceFilter ? `<button type="button" class="primary-btn" id="live-empty-all-projects">Show all projects</button>` : `<button type="button" class="primary-btn" id="live-empty-new">+ Save a memory</button>`}
        </div>
      </div>`;
  }

  const showSpaceName = !spaceFilter;
  const streamHTML = activeItems
    .map((it) => {
      const isSel =
        it.itemKey === liveState.selectedItemKey ||
        (liveState.selectedKind === "memory" && it.kind === "memory" && it.space === liveState.selectedSpace && it.seq === liveState.selectedSeq);
      return renderStreamRowHTML(it, isSel, showSpaceName);
    })
    .join("");

  const rightPaneHTML =
    selItem && selItem.kind === "check"
      ? renderRuleCheckStoryHTML(selItem.check)
      : renderFragmentStoryHTML(spaceFilter || "personal", memResolved.frag, memResolved.item);

  return `
    <div class="live-stage">
      <nav class="live-stream" aria-label="Real-time AI activity stream">${streamHTML}</nav>
      <article class="live-reader" id="live-story-pane">${rightPaneHTML}</article>
    </div>`;
}

/* ---------------- RIGHT PANE A: MEMORY EVOLUTION & VERIFIABLE RECORD (arXiv:2506.13246v1) ---------------- */

function renderFragmentStoryHTML(defaultSpace, sel, streamItem = null) {
  if (!sel) {
    return `<div class="live-reader-empty">Select any live event on the left to inspect its details and history.</div>`;
  }

  const sp = sel.space || defaultSpace;
  const exp = liveState.explore && Number(liveState.explore.seq) === Number(sel.seq) ? liveState.explore : null;
  const expRoot = (exp && exp.root) || {};
  const who = friendlyActorLabel(sel.authorLabel || expRoot.authorLabel || sel.author || expRoot.author);
  const verCount = Math.max(Number(sel.version || 1), Number(expRoot.version || 1), liveState.historyNodes.length || 1);
  const basis = (exp && exp.epistemicBasis) || sel.epistemicBasis || "owner_asserted";
  const isPublic = sel.zone === "Public";

  const canBack = liveState.navIndex > 0;
  const navTrailHTML = liveState.navStack.length > 1
    ? `<div class="live-crumb-bar">
        <button type="button" class="live-quiet-action" id="live-nav-back"${canBack ? "" : " disabled"}>← Previous memory</button>
        <span class="live-crumb-path mono">${esc(sp)}#${sel.seq}</span>
      </div>`
    : "";

  const verb = basis === "agent_unverified" ? "Drafted by" : verCount > 1 ? "Updated by" : "Saved by";
  const provParts = [];
  if (streamItem && streamItem.latestRecall) {
    const recAge = streamItem.latestRecall.tsMs ? ` ${formatAge(streamItem.latestRecall.tsMs)} ago` : "";
    provParts.push(`<strong class="live-recall-lead">Recalled by ${esc(streamItem.latestRecall.label)}${esc(recAge)}</strong>`);
  }
  provParts.push(`<strong>${verb} ${esc(who)}</strong>`);
  if (sp) provParts.push(`<span class="mono">${esc(sp)}</span>`);
  if (sel.createdAt) provParts.push(`<span class="num">${esc(formatAge(sel.createdAt))} ago</span>`);
  provParts.push(isPublic ? `<span class="live-pub-label">Public (shareable)</span>` : `<span>Private to your AIs</span>`);
  if (sel.isAuthority) provParts.push(`<span class="live-pin-label">Pinned by you</span>`);

  const fr = (exp && exp.freshness) || {};
  let driftNotice = "";
  if (fr.driftedFiles && fr.driftedFiles.length > 0) {
    driftNotice = `<div class="live-calm-notice is-warn">Workspace code changed since this memory was saved (<code>${esc(fr.driftedFiles.join(", "))}</code>).</div>`;
  } else if (fr.missingFiles && fr.missingFiles.length > 0) {
    driftNotice = `<div class="live-calm-notice is-warn">Referenced code file was moved or removed (<code>${esc(fr.missingFiles.join(", "))}</code>).</div>`;
  } else if (sel.freshnessStatus === "drifted" || sel.freshnessStatus === "stale") {
    driftNotice = `<div class="live-calm-notice is-warn">Workspace code changed since this memory was saved.</div>`;
  }

  const evolutionHTML = renderEvolutionSectionHTML(sp, sel, verCount);
  const connectionsHTML = renderConnectionsAndRecallsHTML(sp, sel, exp);
  const recordHTML = renderVerifiableRecordHTML(sp, sel, exp, basis);

  return `
    ${navTrailHTML}
    <header class="live-story-head">
      <div class="live-prov-line">${provParts.join(` <span class="mem-dot-sep">·</span> `)}</div>
      <button type="button" class="live-quiet-action" id="live-open-in-memory">Open in Memory →</button>
    </header>
    ${driftNotice}
    <div class="live-prose">${renderCleanFragmentProse(sel.text)}</div>
    ${evolutionHTML}
    ${connectionsHTML}
    ${recordHTML}`;
}

function stripGitDiffHeaders(lines) {
  return (Array.isArray(lines) ? lines : []).filter((ln) => {
    const s = String(ln || "");
    return !s.startsWith("---") && !s.startsWith("+++") && !s.startsWith("@@");
  });
}

function renderEvolutionSectionHTML(sp, sel, verCount) {
  const nodes = liveState.historyNodes || [];
  if (nodes.length <= 1 && verCount <= 1) {
    return `
      <section class="live-story-sec" aria-label="How this memory evolved">
        <div class="live-origin-line">
          <strong>History:</strong> Original version (<span class="num">v1</span>). Future updates add <span class="num">v2</span> without overwriting <span class="num">v1</span>.
        </div>
      </section>`;
  }

  const ordered = [...nodes].sort((a, b) => Number(b.version || 0) - Number(a.version || 0));
  const stepsHTML = ordered
    .map((n) => {
      const ver = Number(n.version || 1);
      const isOpen = Number(liveState.historyExpandedVer) === ver;
      const who = friendlyActorLabel(n.authorLabel || n.author);
      const whoCap = who.charAt(0).toUpperCase() + who.slice(1);
      const age = n.createdAt ? `${formatAge(n.createdAt)} ago` : "";
      const summary = n.reason && n.reason !== "edited by human"
        ? n.reason
        : (n.diffSummary || (ver === 1 ? "Original memory" : "Updated note"));
      const diffs = stripGitDiffHeaders(n.diffLines);

      const diffHTML = isOpen && diffs.length > 0
        ? `<div class="mem-diff-box" aria-label="Changes in version ${ver}">
            ${diffs
              .slice(0, 20)
              .map((ln) => {
                const s = String(ln || "");
                const cls = s.startsWith("+") ? "is-add" : s.startsWith("-") ? "is-del" : "";
                return `<div class="mem-diff-line ${cls}">${esc(s)}</div>`;
              })
              .join("")}
          </div>`
        : "";

      const pastSnapHTML = isOpen && !n.isActive && n.text
        ? `<div class="live-past-snap">${esc(n.text)}</div>`
        : "";

      return `
        <div class="mem-vstep${isOpen ? " is-open" : ""}${n.isActive ? " is-current" : ""}">
          <div class="mem-vrail"><span class="mem-vnode"></span></div>
          <div class="mem-vcontent">
            <button type="button" class="mem-vhead" data-live-ver="${ver}" aria-expanded="${isOpen ? "true" : "false"}">
              <span class="mem-vnum num">v${ver}</span>
              <strong class="mem-vwho">${esc(whoCap)}</strong>
              ${n.isActive ? `<span class="mem-vtag">Current</span>` : ""}
              <span class="mem-vsum">${esc(summary)}</span>
              ${age ? `<span class="mem-vage num">${esc(age)}</span>` : ""}
            </button>
            ${isOpen && (diffHTML || pastSnapHTML) ? `<div class="mem-vstep-body">${diffHTML}${pastSnapHTML}</div>` : ""}
          </div>
        </div>`;
    })
    .join("");

  return `
    <section class="live-story-sec" aria-label="How this memory evolved">
      <div class="live-sec-head">
        <h3 class="live-sec-title">How this memory evolved</h3>
        <span class="live-sec-note">Updates add a new version instead of overwriting earlier history.</span>
      </div>
      <div class="mem-vlist">${stepsHTML}</div>
    </section>`;
}

function renderConnectionsAndRecallsHTML(sp, sel, exp) {
  const linearSeqs = new Set(
    (liveState.historyNodes || [])
      .filter((n) => (!n.space || n.space === sp) && n.seq > 0)
      .map((n) => `${sp}#${n.seq}`)
  );

  const links = [];
  const seen = new Set([`${sp}#${sel.seq}`]);
  const addLink = (node, verb) => {
    const nSp = node.space || sp;
    const nSeq = Number(node.seq || 0);
    if (!nSp || nSeq <= 0 || node.dangling) return;
    const key = `${nSp}#${nSeq}`;
    if (seen.has(key) || linearSeqs.has(key)) return;
    seen.add(key);
    const lowZone = String(node.zone || node.accessZone || "").toLowerCase();
    const isVault = String(node.relation || "").toLowerCase() === "inline_lock" || lowZone === "vault" || Number(node.level) >= 80;
    links.push({
      space: nSp,
      seq: nSeq,
      verb: isVault ? "Separated secret in Vault" : verb,
      isVault,
      title: isVault ? `Sealed secret (${nSp}#${nSeq})` : extractReadableTitle(node.snippet || node.text || "", `${nSp}#${nSeq}`),
    });
  };

  if (exp) {
    for (const a of exp.ancestors || []) {
      const rel = String(a.relation || "").toLowerCase();
      if (rel === "contradicts") addLink(a, "Clashes with");
      else if (rel === "corroborates") addLink(a, "Confirms");
      else if (rel === "supersedes") addLink(a, "Replaces");
      else addLink(a, "Builds on");
    }
    for (const d of exp.descendants || []) {
      const rel = String(d.relation || "").toLowerCase();
      if (rel === "contradicted_by" || rel === "contradicts") addLink(d, "Challenged by");
      else if (rel === "corroborated_by" || rel === "corroborates") addLink(d, "Confirmed by");
      else if (rel === "superseded_by" || rel === "supersedes") addLink(d, "Replaced by");
      else addLink(d, "Refined by");
    }
    for (const b of exp.backlinks || []) {
      addLink({ space: b.space || sp, seq: b.seq, snippet: b.snippet }, "Referenced by");
    }
  }

  const touches = collectFragmentAgentTouches(sp, sel.seq, false);
  if (!links.length && !touches.length) return "";

  const touchesLineHTML = touches.length > 0
    ? `<div class="live-touches-line">
        <strong>Recent AI activity:</strong>
        ${touches
          .slice(0, 4)
          .map((t) => `${esc(t.verb)} ${esc(t.label)}${t.tsSec ? ` <span class="num">${esc(formatAge(t.tsSec))} ago</span>` : ""}`)
          .join(" · ")}
      </div>`
    : "";

  const linksHTML = links.length > 0
    ? `<div class="live-links-list">
        ${links
          .slice(0, 6)
          .map((lk) =>
            lk.isVault
              ? `<button type="button" class="live-link-row" data-open-vault-sp="${esc(lk.space)}">
                  <span><strong>${esc(lk.verb)}:</strong> ${esc(lk.title)}</span>
                  <span class="live-link-arrow">Vault →</span>
                </button>`
              : `<button type="button" class="live-link-row" data-jump-frag-sp="${esc(lk.space)}" data-jump-frag-seq="${lk.seq}">
                  <span><strong>${esc(lk.verb)}:</strong> ${esc(lk.title)}</span>
                  <span class="live-link-arrow">→</span>
                </button>`
          )
          .join("")}
      </div>`
    : "";

  return `
    <section class="live-story-sec" aria-label="Connected memories and AI activity">
      ${touchesLineHTML}
      ${linksHTML}
    </section>`;
}

function renderVerifiableRecordHTML(sp, sel, exp, basis) {
  const r = (exp && exp.root) || {};
  const domain = r.domain || sel.domain || "default";
  const epoch = Number(r.epoch || sel.epoch || 1);
  const hdp = r.hdp || sel.hdp || "";
  const leaf = r.leaf || "";
  const commitHash = r.commitHash || (exp && exp.commitHash) || "";
  const anchorTxid = r.anchorTxid || sel.anchorTxid || "";
  const batchN = r.batchN !== undefined && r.batchN !== null && Number(r.batchN) >= 0 ? Number(r.batchN) : null;

  const anchorShort = anchorTxid || batchN !== null ? "Timestamped on-chain" : "Signed on device";
  const basisLabel =
    basis === "grounded"
      ? "Checked against workspace code"
      : basis === "agent_unverified"
        ? "AI draft (fades after 14 days unless kept)"
        : "Verified by you";

  const rows = [
    { k: "Fragment ID", v: `${sp}#${sel.seq}`, mono: true },
    { k: "Access scope", v: `${sel.zone} · Topic ${domain} · Key epoch ${epoch}` },
    { k: "Basis", v: basisLabel },
    {
      k: "Timestamp",
      v: anchorTxid
        ? `${batchN !== null ? `Batch #${batchN} · ` : ""}Tx ${shortHash(anchorTxid, 18)}`
        : batchN !== null
          ? `Batch #${batchN}`
          : "Signed locally, queued for next anchor batch",
      mono: Boolean(anchorTxid),
      copy: anchorTxid,
    },
  ];
  if (hdp) rows.push({ k: "Content hash (HDP)", v: shortHash(hdp, 22), mono: true, copy: hdp });
  if (leaf) rows.push({ k: "Merkle leaf", v: shortHash(leaf, 22), mono: true, copy: leaf });
  if (commitHash) rows.push({ k: "Commit digest", v: shortHash(commitHash, 20), mono: true, copy: commitHash });

  return `
    <details class="mem-record"${liveState.recordOpen ? " open" : ""}>
      <summary class="mem-record-summary">
        <span>Verifiable record · <span class="mono">${esc(sp)}#${sel.seq}</span> · Key epoch <span class="num">${epoch}</span> · ${esc(anchorShort)}</span>
        <span class="mem-record-toggle">Details</span>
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
                      ? `<button type="button" class="mem-copy-hash mono" data-copy-hash="${esc(row.copy)}" title="Click to copy full value">${esc(row.v)}</button>`
                      : esc(row.v)
                  }
                </span>
              </div>`
            )
            .join("")}
        </div>
      </div>
    </details>`;
}

/* ---------------- RIGHT PANE B: PLAIN-ENGLISH PRE-TOOL RULE VERDICT INSPECTOR ---------------- */

function renderRuleCheckStoryHTML(sel) {
  if (!sel) {
    return `<div class="live-reader-empty">Select any live event on the left to inspect its details.</div>`;
  }

  const explainSentence =
    sel.decision === "Blocked"
      ? "Nektar stopped this action outside the AI model before it could run."
      : sel.decision === "Held"
        ? "Nektar paused this action outside the AI model and is waiting for your approval."
        : "Nektar checked your active Rules outside the AI model and allowed this action.";

  const repeatBit = sel.repeatCount > 1
    ? `<span class="mem-dot-sep">·</span><span class="num">${sel.repeatCount} matching checks</span>`
    : "";

  const structRows = [
    { k: "AI connected", v: sel.agentLabel, mono: false },
    { k: "Action checked", v: sel.actionNoun || "Tool action", mono: false },
  ];
  if (sel.target) {
    structRows.push({ k: "Target", v: sel.target, mono: true });
  }
  structRows.push({ k: "Rules scope", v: sel.space || "safety", mono: true });
  structRows.push({ k: "Why", v: sel.reason, mono: false });

  const hasRecord = Boolean(sel.receipt || sel.hdp);
  const recordRows = [];
  if (sel.receipt) {
    recordRows.push({ k: "Signed proof token", v: shortHash(sel.receipt, 28), copy: sel.receipt, mono: true });
  }
  if (sel.hdp) {
    recordRows.push({ k: "Content hash (HDP)", v: shortHash(sel.hdp, 22), copy: sel.hdp, mono: true });
  }

  const recordHTML = hasRecord
    ? `<details class="mem-record"${liveState.recordOpen ? " open" : ""}>
        <summary class="mem-record-summary">
          <span>Verifiable record · <span class="mono">${esc(sel.space || "safety")}</span> · Signed outside AI model</span>
          <span class="mem-record-toggle">Details</span>
        </summary>
        <div class="mem-record-body">
          <div class="mem-record-dl">
            ${recordRows
              .map(
                (row) => `<div class="mem-record-row">
                  <span class="mem-record-k">${esc(row.k)}</span>
                  <span class="mem-record-v${row.mono ? " mono" : ""}">
                    <button type="button" class="mem-copy-hash mono" data-copy-hash="${esc(row.copy)}" title="Click to copy full value">${esc(row.v)}</button>
                  </span>
                </div>`
              )
              .join("")}
          </div>
        </div>
      </details>`
    : "";

  return `
    <header class="live-story-head">
      <div class="live-prov-line">
        <span class="live-state-word is-${esc(sel.tone)}">${esc(sel.decision)}</span>
        <span class="mem-dot-sep">·</span>
        <strong>${esc(sel.agentLabel)}</strong>
        ${sel.tsMs ? `<span class="mem-dot-sep">·</span><span class="num">${esc(formatAge(sel.tsMs))} ago</span>` : ""}
        ${repeatBit}
      </div>
      <div style="display:flex;gap:12px;flex-wrap:wrap">
        ${sel.receipt ? `<button type="button" class="live-quiet-action" data-verify-tok="${esc(sel.receipt)}">Verify proof →</button>` : ""}
        <button type="button" class="live-quiet-action" id="live-open-in-rules">Open in Rules →</button>
      </div>
    </header>
    <div class="live-check-hero">
      <h3 class="live-check-heading">${esc(sel.title)}</h3>
      <p class="live-check-explain">${esc(explainSentence)}</p>
    </div>
    <div class="mem-struct-block ${sel.decision === "Blocked" ? "is-bad" : sel.decision === "Held" ? "is-amber" : "is-ok"}">
      ${structRows
        .map(
          (r) => `<div class="mem-struct-row">
            <span class="mem-struct-k">${esc(r.k)}</span>
            <span class="mem-struct-v${r.mono ? " mono" : ""}">${esc(r.v)}</span>
          </div>`
        )
        .join("")}
    </div>
    ${recordHTML}`;
}

/* ---------------- INTERACTIONS & FAST IN-PLACE TRAVERSAL ---------------- */

function resetToAllProjects() {
  state.liveSpaceFilter = "";
  state.memorySpaceFilter = "";
  syncShellSpaceControls();
  void renderLiveView();
}

async function selectLiveFragmentInPlace(root, space, seq, pushNav = false, streamItem = null) {
  const sp = String(space || "").trim() || state.liveSpaceFilter || state.activeSpace || "personal";
  const n = Number(seq || 0);
  if (n <= 0) return;

  if (pushNav && liveState.selectedKind === "memory" && liveState.selectedSeq > 0) {
    pushStoryNav(liveState.selectedSpace || sp, liveState.selectedSeq);
  }
  if (pushNav) {
    pushStoryNav(sp, n);
  }

  liveState.selectedKind = "memory";
  liveState.selectedSpace = sp;
  liveState.selectedSeq = n;
  liveState.selectedItemKey = streamItem ? streamItem.itemKey : `mem:${sp}#${n}`;
  liveState.historyExpandedVer = 0;

  root.querySelectorAll("[data-live-item]").forEach((btn) => {
    btn.classList.toggle("is-selected", btn.dataset.liveItem === liveState.selectedItemKey);
  });

  await fetchSelectedStory(sp, n, false);
  const hit = (streamItem && streamItem.frag) || (liveState.fragments || []).find((f) => f.seq === n && f.space === sp) || null;
  const pane = root.querySelector("#live-story-pane");
  if (pane) {
    let target = hit;
    if (!target && liveState.explore && liveState.explore.root) {
      const r = liveState.explore.root;
      target = {
        space: r.space || sp,
        seq: n,
        hdp: r.hdp || "",
        zone: String(r.zone || r.accessZone || "").toLowerCase() === "public" ? "Public" : "Context",
        domain: r.domain || "default",
        epoch: Number(r.epoch || 1),
        text: r.text || "",
        createdAt: Number(r.createdAt || 0),
        anchorTxid: r.anchorTxid || "",
        version: Number(r.version || 1),
        hasHistory: Boolean(r.hasHistory || Number(r.version || 1) > 1),
        author: r.author || "",
        authorLabel: r.authorLabel || "",
        isAuthority: Boolean(r.isHumanTruth),
        epistemicBasis: liveState.explore.epistemicBasis || "owner_asserted",
        freshnessStatus: "",
      };
    }
    pane.innerHTML = renderFragmentStoryHTML(sp, target, streamItem);
    bindStoryPaneEvents(root, sp, target, null, streamItem);
  }
}

function selectLiveCheckInPlace(root, item) {
  if (!item || !item.check) return;
  liveState.selectedItemKey = item.itemKey;
  liveState.selectedKind = "check";
  liveState.selectedSpace = "";
  liveState.selectedSeq = 0;
  liveState.navStack = [];
  liveState.navIndex = -1;

  root.querySelectorAll("[data-live-item]").forEach((btn) => {
    btn.classList.toggle("is-selected", btn.dataset.liveItem === item.itemKey);
  });

  const pane = root.querySelector("#live-story-pane");
  if (pane) {
    pane.innerHTML = renderRuleCheckStoryHTML(item.check);
    bindStoryPaneEvents(root, item.check.space || "safety", null, item.check, null);
  }
}

function bindLiveEvents(root, spaceFilter, activeItems) {
  root.querySelectorAll("[data-live-agent]").forEach((btn) => {
    btn.onclick = () => {
      const next = btn.dataset.liveAgent || "";
      liveState.agentFilter = liveState.agentFilter === next && next !== "" ? "" : next;
      liveState.selectedItemKey = "";
      liveState.selectedSeq = 0;
      liveState.navStack = [];
      liveState.navIndex = -1;
      void renderLiveView();
    };
  });

  const testBtn = root.querySelector("#live-test-conns");
  if (testBtn) {
    testBtn.onclick = () => {
      void runLiveConnectionProbe({
        silent: false,
        onUpdate: () => void renderLiveView(),
      });
    };
  }

  const manageBtn = root.querySelector("#live-manage-conns");
  if (manageBtn) {
    manageBtn.onclick = () => openOverflowView("agents");
  }

  const connAvailBtn = root.querySelector("#live-connect-avail");
  if (connAvailBtn) {
    connAvailBtn.onclick = () => {
      void repairAndTestConnection("", () => void renderLiveView());
    };
  }

  root.querySelectorAll("[data-repair-agent]").forEach((btn) => {
    btn.onclick = () => {
      void repairAndTestConnection(btn.dataset.repairAgent, () => void renderLiveView());
    };
  });

  // Actionable human decisions
  root.querySelectorAll("[data-esc]").forEach((b) => {
    b.onclick = async () => {
      try {
        await apiFetch(`/api/judge/v1/escalations/${encodeURIComponent(b.dataset.esc)}/decide`, {
          method: "POST",
          body: { approve: b.dataset.act === "approve" },
        });
        showToast(b.dataset.act === "approve" ? "Allowed once" : "Denied action");
        await refreshAll();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  root.querySelectorAll("[data-esc-always]").forEach((b) => {
    b.onclick = async () => {
      const id = b.dataset.escAlways;
      const allProjects = Boolean(root.querySelector(`[data-esc-allproj="${id}"]`)?.checked);
      try {
        await apiFetch("/api/host/glass-wall/allow", {
          method: "POST",
          body: {
            agent: b.dataset.escAg,
            toolClass: b.dataset.escTc,
            space: b.dataset.escSp,
            allProjects,
            prefix: b.dataset.escPref,
            escalationId: id,
          },
        });
        showToast(`Saved "${b.dataset.escPref}" to Rules`);
        await refreshAll();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  root.querySelectorAll("[data-undo]").forEach((b) => {
    b.onclick = async () => {
      try {
        await apiFetch("/api/memory/v1/grace/undo", { method: "POST", body: { captureId: b.dataset.undo } });
        showToast("Undid auto-saved memory");
        await refreshAll();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  root.querySelectorAll("[data-ro-sid]").forEach((b) => {
    b.onclick = async () => {
      try {
        await apiFetch(`/api/memory/v1/spaces/${encodeURIComponent(b.dataset.roSp)}/ruled-out/from-session`, {
          method: "POST",
          body: { sessionId: b.dataset.roSid, reason: "Failed in prior session (confirmed in Live)" },
        });
        showToast("Saved ruled-out warning");
        await refreshAll();
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  root.querySelectorAll("[data-ro-dismiss]").forEach((b) => {
    b.onclick = () => {
      state.host.dismissed = { ...(state.host.dismissed || {}), [b.dataset.roDismiss]: true };
      void renderLiveView();
    };
  });

  // Lens segmented toggle ("all" | "memories" | "checks")
  root.querySelectorAll("[data-live-lens]").forEach((btn) => {
    btn.onclick = () => {
      const raw = btn.dataset.liveLens || "all";
      const next = raw === "checks" ? "checks" : raw === "memories" ? "memories" : "all";
      if (liveState.lens === next) return;
      liveState.lens = next;
      liveState.selectedItemKey = "";
      liveState.listScrollTop = 0;
      void renderLiveView();
    };
  });

  const resetAllBtn = root.querySelector("#live-reset-all-projects");
  if (resetAllBtn) resetAllBtn.onclick = resetToAllProjects;

  const emptyAllBtn = root.querySelector("#live-empty-all-projects");
  if (emptyAllBtn) emptyAllBtn.onclick = resetToAllProjects;

  const clearAg = root.querySelector("#live-clear-agent");
  if (clearAg) {
    clearAg.onclick = () => {
      liveState.agentFilter = "";
      void renderLiveView();
    };
  }

  const emptyNew = root.querySelector("#live-empty-new");
  if (emptyNew) {
    emptyNew.onclick = () =>
      openNewFragmentModal({
        space: spaceFilter || (!isSyntheticTestSpace(state.activeSpace) ? state.activeSpace : "personal"),
      });
  }

  // Unified chronological stream selection + keyboard Up/Down navigation
  const itemByKey = new Map(activeItems.map((it) => [it.itemKey, it]));
  const streamButtons = Array.from(root.querySelectorAll("[data-live-item]"));
  streamButtons.forEach((btn, idx) => {
    btn.onclick = () => {
      const it = itemByKey.get(btn.dataset.liveItem);
      if (!it) return;
      if (it.kind === "check") {
        selectLiveCheckInPlace(root, it);
      } else {
        liveState.navStack = [{ space: it.space, seq: it.seq }];
        liveState.navIndex = 0;
        void selectLiveFragmentInPlace(root, it.space, it.seq, false, it);
      }
    };
    btn.onkeydown = (ev) => {
      if (ev.key === "ArrowDown" && idx + 1 < streamButtons.length) {
        ev.preventDefault();
        streamButtons[idx + 1].focus();
        streamButtons[idx + 1].click();
      } else if (ev.key === "ArrowUp" && idx - 1 >= 0) {
        ev.preventDefault();
        streamButtons[idx - 1].focus();
        streamButtons[idx - 1].click();
      }
    };
  });

  const selItem = activeItems.find((it) => it.itemKey === liveState.selectedItemKey) || null;
  if (selItem && selItem.kind === "check") {
    bindStoryPaneEvents(root, selItem.check.space || "safety", null, selItem.check, null);
  } else {
    const memResolved = resolveSelectedMemoryFromState(spaceFilter || "personal", activeItems);
    bindStoryPaneEvents(root, spaceFilter || "personal", memResolved.frag, null, memResolved.item);
  }
}

function bindStoryPaneEvents(root, defaultSpace, selFrag, selCheck = null, streamItem = null) {
  const pane = root.querySelector("#live-story-pane");
  if (!pane) return;

  const openRules = pane.querySelector("#live-open-in-rules");
  if (openRules) {
    openRules.onclick = () => {
      if (selCheck && selCheck.rawGate) {
        switchTab("law", { draftEvent: selCheck.rawGate });
      } else {
        switchTab("law");
      }
    };
  }

  pane.querySelectorAll("[data-verify-tok]").forEach((btn) => {
    btn.onclick = () => switchTab("proofs", { token: btn.dataset.verifyTok });
  });

  const fSp = (selFrag && selFrag.space) || liveState.selectedSpace || defaultSpace;
  const fSeq = (selFrag && selFrag.seq) || liveState.selectedSeq;

  const openMem = pane.querySelector("#live-open-in-memory");
  if (openMem && fSeq > 0) {
    openMem.onclick = () => switchTab("memory", { space: fSp, selectSeq: fSeq });
  }

  const navBack = pane.querySelector("#live-nav-back");
  if (navBack) {
    navBack.onclick = () => {
      if (liveState.navIndex <= 0) return;
      liveState.navIndex--;
      const prev = liveState.navStack[liveState.navIndex];
      void selectLiveFragmentInPlace(root, prev.space, prev.seq, false, null);
    };
  }

  pane.querySelectorAll("[data-live-ver]").forEach((btn) => {
    btn.onclick = () => {
      const ver = Number(btn.dataset.liveVer || 0);
      liveState.historyExpandedVer = liveState.historyExpandedVer === ver ? 0 : ver;
      pane.innerHTML = renderFragmentStoryHTML(fSp, selFrag, streamItem);
      bindStoryPaneEvents(root, fSp, selFrag, null, streamItem);
    };
  });

  pane.querySelectorAll("[data-jump-frag-seq]").forEach((btn) => {
    btn.onclick = () => {
      const nextSp = btn.dataset.jumpFragSp || fSp;
      const nextSeq = Number(btn.dataset.jumpFragSeq || 0);
      void selectLiveFragmentInPlace(root, nextSp, nextSeq, true, null);
    };
  });

  pane.querySelectorAll("[data-open-vault-sp]").forEach((btn) => {
    btn.onclick = () => switchTab("vault", { space: btn.dataset.openVaultSp || fSp });
  });

  const rec = pane.querySelector(".mem-record");
  if (rec) {
    rec.ontoggle = () => {
      liveState.recordOpen = rec.open;
    };
  }

  pane.querySelectorAll("[data-copy-hash]").forEach((btn) => {
    btn.onclick = async () => {
      const val = btn.dataset.copyHash || "";
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        showToast("Copied to clipboard");
      } catch {
        showToast("Clipboard unavailable", true);
      }
    };
  });
}
