import {
  state,
  esc,
  formatSats,
  formatAge,
  apiFetch,
  showToast,
  openModal,
  closeModal,
  switchTab,
  openOverflowView,
  applyTheme,
  getThemePref,
  refreshAll,
  isSyntheticTestSpace,
} from "./app.js";
import { renderQRCodeSVG } from "./qr.js";
import { freshnessBadgeClass, formatFreshnessVerdict, renderFreshnessUTXOPanel } from "./memory_view.js";
import {
  getInstalledConnections,
  getTopUninstalledConnections,
  getOtherUninstalledConnections,
  runLiveConnectionProbe,
  repairAndTestConnection,
} from "./connections.js";
import { renderWalletView } from "./wallet_view.js";

const NON_DERIVATION_ATTESTATION =
  "Signed operator non-derivation attestation (requires full JSON Rules snapshot for independent replay)";

const HONESTY_SCOPE_LINE =
  "Proves this record was signed at that step and never altered, not whether external claims are true in the real world.";

const proofsState = {
  space: "",
  scope: "space",      // "space" | "all"
  trailItems: [],      // deduplicated signed transitions + signed proof tokens
  trailSig: "",
  allSpacesCount: 0,
  selectedId: "",      // active item id in trailItems, "__external__", or "__sign_fragment__"
  externalResult: null,
  pendingFragment: null, // { space, seq, label, rawText, signing }
  verifyCache: {},     // token -> normalized inspection object
  freshCache: {},      // cacheKey -> { checking, checked, entries, note, error }
  pinnedProofs: [],    // note proofs passed from Memory tab via switchTab("proofs", { token })
  checkInput: "",
  checking: false,
  exportingToken: "",
  historyOpen: false,
  cryptoOpen: false,
  rawOpen: false,
  railScrollTop: 0,
};

function normalizeSpaceSlug(sp) {
  return String(sp || "").trim().toLowerCase().replace(/\//g, "-");
}

function sameSpaceName(a, b) {
  const la = String(a || "").trim().toLowerCase();
  const lb = String(b || "").trim().toLowerCase();
  if (!la || !lb) return false;
  return la === lb || normalizeSpaceSlug(la) === normalizeSpaceSlug(lb);
}

function extractRuleSpace(g, fallbackSpace = "") {
  const direct = String(g.ruleSpace || g.space || g.shard || "").trim();
  if (direct) return direct;
  const why = String(g.why || "");
  const m = why.match(/\bon\s+([a-z0-9._/-]+)\)?\s*$/i);
  if (m && m[1]) return m[1];
  return fallbackSpace;
}

function humanizeRuleSummary(raw, verdictLabel, toolClass) {
  const s = String(raw || "").trim();
  if (!s) {
    if (verdictLabel === "Blocked") return "Action blocked by rule";
    if (verdictLabel === "Unproven") return "Action held (unproven)";
    return "Action checked and allowed";
  }

  const mProven = s.match(/^(PROVEN|DENIED|UNPROVABLE)\s*\(\s*([a-z0-9_-]+)\s+on\s+([^)]+)\)$/i);
  if (mProven) {
    const tool = mProven[2].toLowerCase();
    const noun =
      tool === "shell" || tool === "cmd" ? "Shell command" :
      tool === "write" ? "File edit" :
      tool === "read" ? "File read" :
      tool === "mcp" ? "MCP tool call" :
      `${tool} action`;
    if (verdictLabel === "Blocked") return `${noun} blocked`;
    if (verdictLabel === "Unproven") return `${noun} unproven`;
    return `${noun} allowed`;
  }

  const mFence = s.match(/self-protection fence blocked access to .*?\(([^)]+)\)/i);
  if (mFence && mFence[1]) {
    return `Protected file blocked: ${mFence[1]}`;
  }

  const mAtom = s.match(/^([a-z0-9_]+)\((.+)\)$/i);
  if (mAtom) {
    const rawPred = mAtom[1].toLowerCase();
    const rawArgs = mAtom[2]
      .split(",")
      .map((p) => p.trim().replace(/^"+|"+$/g, ""))
      .filter(Boolean);
    const arg = rawArgs.length > 1 ? rawArgs[rawArgs.length - 1] : (rawArgs[0] || "");
    const predMap = {
      allow_cmd: "Command",
      forbid_cmd: "Command",
      allow_tool: "Tool action",
      forbid_tool: "Tool action",
      allow_write: "File edit",
      forbid_write: "File edit",
      allow_read: "File read",
      forbid_read: "File read",
      allow_mcp: "MCP tool",
      forbid_mcp: "MCP tool",
      allow_memory_op: "Memory access",
      forbid_memory_op: "Memory access",
      allow_door: "Vault door",
      forbid_door: "Vault door",
    };
    const label = predMap[rawPred] || rawPred.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
    if (!arg) return label;
    if (rawPred.startsWith("forbid_") || verdictLabel === "Blocked") return `${label} blocked: ${arg}`;
    if (rawPred.startsWith("allow_") && verdictLabel === "Allowed") return `${label} allowed: ${arg}`;
    return `${label}: ${arg}`;
  }

  if (toolClass && s.length < 4) return `${toolClass} check`;
  return s;
}

function shortHex(val, lead = 10, tail = 6) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= lead + tail + 3) return s;
  return `${s.slice(0, lead)}…${s.slice(-tail)}`;
}

async function copyTextSafe(txt) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(txt);
      return true;
    } catch {}
  }
  const ta = document.createElement("textarea");
  ta.value = txt;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  document.body.removeChild(ta);
  return ok;
}

function readFilePayload(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read file"));
    reader.onload = () => {
      const buf = reader.result;
      const bytes = new Uint8Array(buf);
      let bin = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      const b64 = btoa(bin);
      let text = "";
      try {
        text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      } catch {}
      resolve({ base64: b64, text });
    };
    reader.readAsArrayBuffer(file);
  });
}

function tryParseJSON(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {}
    }
    return null;
  }
}

function normalizeUnixSec(ts) {
  const n = Number(ts || 0);
  if (!n || Number.isNaN(n)) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

function mapFormalVerdict(rawVerdict, okFlag = true) {
  const v = String(rawVerdict || "").trim().toUpperCase();
  if (!okFlag) {
    return { code: "INVALID", label: "Invalid or tampered", tone: "bad" };
  }
  if (v === "DENIED" || v === "BLOCKED") {
    return { code: "DENIED", label: "Blocked", tone: "bad" };
  }
  if (v === "UNPROVABLE" || v === "UNPROVEN") {
    return { code: "UNPROVABLE", label: "Unproven", tone: "warn" };
  }
  if (v === "PROVEN" || v === "ALLOWED") {
    return { code: "PROVEN", label: "Allowed", tone: "ok" };
  }
  if (v === "GREEN" || v === "AMBER") {
    return { code: v, label: "Valid proof", tone: "ok" };
  }
  return { code: v || "VALID", label: "Verified", tone: "ok" };
}

function formatAbsoluteTime(unixSec) {
  const s = normalizeUnixSec(unixSec);
  if (!s) return "";
  try {
    return new Date(s * 1000).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function extractCitationsList(parsed, bundle) {
  const refs = [];
  const seen = new Set();
  const pushRef = (shard, seq, extra = {}) => {
    const sh = String(shard || "").trim();
    const sq = Number(seq || 0);
    if (!sh || sq <= 0) return;
    const key = `${sh}#${sq}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({
      key,
      shard: sh,
      seq: sq,
      unanchoredDraft: Boolean(extra.unanchoredDraft),
      anchorTxId: String(extra.anchorTxId || ""),
      blockHeight: Number(extra.blockHeight || 0),
      leaf: String(extra.leaf || ""),
      batchN: Number(extra.batchN ?? -1),
    });
  };

  if (bundle && bundle.citations && typeof bundle.citations === "object") {
    for (const ev of Object.values(bundle.citations)) {
      if (!ev) continue;
      const txid = ev.proof && ev.proof.anchor ? ev.proof.anchor.txid || ev.proof.anchor.TxID || "" : "";
      const batchN = ev.proof && ev.proof.anchor ? Number(ev.proof.anchor.n ?? ev.proof.anchor.N ?? -1) : -1;
      pushRef(ev.shard, ev.seq, {
        unanchoredDraft: ev.unanchoredDraft,
        anchorTxId: txid,
        leaf: ev.leaf || "",
        batchN,
      });
    }
  }
  const rcp = (bundle && bundle.receipt) || (parsed && parsed.receipt) || null;
  if (rcp && Array.isArray(rcp.fragmentRefs)) {
    for (const r of rcp.fragmentRefs) {
      pushRef(r.shard, r.seq);
    }
  }
  if (parsed && Array.isArray(parsed.citations)) {
    for (const c of parsed.citations) {
      pushRef(c.shard, c.seq, c);
    }
  }
  return refs;
}

function buildNormalizedInspection({
  ok,
  rawDetail,
  parsed,
  bundle,
  token,
  filename,
  fallbackTitle,
  fallbackTransition,
}) {
  const adj = (bundle && bundle.adjudication) || (parsed && parsed.adjudication) || fallbackTransition || null;
  const rcp = (bundle && bundle.receipt) || (parsed && parsed.receipt) || null;
  const rawVerdict =
    (adj && adj.verdict) ||
    (parsed && (parsed.adjudicationVerdict || (rcp && rcp.verdict) || parsed.verdict)) ||
    (bundle && bundle.receipt && bundle.receipt.verdict) ||
    "";
  const verdict = mapFormalVerdict(rawVerdict, ok);

  // Artifact kind detection for non-AuditBundle files (MemoryPacket, Rules snapshot, Markdown, DAG).
  let artifactKind = "proof";
  if (parsed && Array.isArray(parsed.embeddedReceipts)) {
    artifactKind = "markdown";
  } else if (parsed && (parsed.manifest || parsed.rulesRoot || Array.isArray(parsed.rules)) && !rcp && !adj && !bundle) {
    artifactKind = "lawbook";
  } else if (parsed && (parsed.headCommit || parsed.packetHash || parsed.fragmentCount !== undefined) && !rcp && !adj) {
    artifactKind = "memory_packet";
  } else if (parsed && parsed.headMmrRoot && parsed.vertexCount !== undefined) {
    artifactKind = "dag";
  }

  const queryAtom = String((adj && adj.queryAtom) || (parsed && parsed.queryAtom) || "").trim();
  const claimAnswer = String(
    (rcp && rcp.answer) ||
    (rcp && Array.isArray(rcp.groundedClaims) && rcp.groundedClaims[0] && rcp.groundedClaims[0].text) ||
    (parsed && parsed.answer) ||
    ""
  ).trim();

  let headline = fallbackTitle || "";
  if (!headline) {
    if (artifactKind === "lawbook") {
      headline = ok ? "Rules snapshot verified offline" : "Rules snapshot failed verification";
    } else if (artifactKind === "memory_packet") {
      headline = ok ? "MemoryPacket verified offline" : "MemoryPacket failed verification";
    } else if (artifactKind === "markdown") {
      const cnt = Array.isArray(parsed && parsed.embeddedReceipts) ? parsed.embeddedReceipts.length : 0;
      headline = ok ? `Markdown document verified (${cnt} embedded proof${cnt === 1 ? "" : "s"})` : "Markdown proof check failed";
    } else if (queryAtom) {
      headline = humanizeRuleSummary(queryAtom, verdict.label, "");
    } else if (claimAnswer && !claimAnswer.startsWith("[redacted")) {
      headline = claimAnswer.length > 96 ? `${claimAnswer.slice(0, 96)}…` : claimAnswer;
    } else if (filename) {
      headline = ok ? `Verified ${filename}` : `Could not verify ${filename}`;
    } else {
      headline = ok ? `${verdict.label} decision verified` : "Proof failed offline verification";
    }
  }

  const partiallyRedacted = Boolean(
    (bundle && bundle.partiallyRedacted) ||
    (parsed && parsed.partiallyRedacted) ||
    (rcp && rcp.privateCitations)
  );
  const attestationOnly = Boolean(
    verdict.code === "UNPROVABLE" ||
    (bundle && bundle.attestationOnly) ||
    (parsed && parsed.attestationOnly)
  );

  const signerHandle = String((bundle && bundle.signerHandle) || (parsed && parsed.signerHandle) || "").trim();
  const signerPub = String(
    (adj && adj.signerPub) ||
    (rcp && rcp.issuerPub) ||
    (bundle && bundle.signerIdentityPub) ||
    (parsed && (parsed.issuerPub || parsed.signerIdentityPub)) ||
    ""
  ).trim();
  const actorPub = String((adj && adj.actorPubHex) || "").trim();
  const principalLabel =
    (bundle && bundle.policyPrincipal && bundle.policyPrincipal.id) ||
    "";

  const issuerSeq = Number((adj && adj.issuerSeq) || 0);
  const shardSeq = Number((adj && adj.seq) || 0);
  const shard = String(
    (adj && adj.shard) ||
    (parsed && parsed.shard) ||
    (rcp && Array.isArray(rcp.fragmentRefs) && rcp.fragmentRefs[0] && rcp.fragmentRefs[0].shard) ||
    ""
  ).trim();

  const transparency = (parsed && parsed.transparency) || (parsed && parsed.verification && parsed.verification.transparency) || null;
  const hasSeqGap = Boolean(transparency && (transparency.partialDisclosureGap || transparency.equivocationDetected));

  const revocationRoot = String((adj && adj.revocationSmtRoot) || "").trim();
  const revocationsCount = Number(
    (parsed && parsed.revocationsVerified) ||
    (bundle && Array.isArray(bundle.revocationProofs) ? bundle.revocationProofs.length : 0) ||
    0
  );
  const rotationVerified = Boolean(
    (parsed && parsed.rotationVerified) ||
    (bundle && Array.isArray(bundle.rotationChain) && bundle.rotationChain.length > 0)
  );

  const citations = extractCitationsList(parsed, bundle);
  const chainSteps = Array.isArray(bundle && bundle.adjudicationChain) ? bundle.adjudicationChain : [];
  const causalLinks = Array.isArray(bundle && bundle.causalLinks) ? bundle.causalLinks : [];
  const delegationsCount = Number(
    (parsed && parsed.delegationsVerified) ||
    (adj && Array.isArray(adj.delegations) ? adj.delegations.length : 0) ||
    0
  );

  const consensusHeight = Number(
    (bundle && bundle.consensusHeight) ||
    (parsed && parsed.anchoredMaxHeight) ||
    (parsed && parsed.verification && parsed.verification.anchoredMaxHeight) ||
    0
  );
  const anchorTxId = String(
    (adj && adj.anchorTxid) ||
    (citations.find((c) => c.anchorTxId) && citations.find((c) => c.anchorTxId).anchorTxId) ||
    ""
  ).trim();
  const isDraft = Boolean(
    !anchorTxId && consensusHeight <= 0 ||
    (parsed && Number(parsed.citationsDraft || 0) > 0 && consensusHeight <= 0)
  );
  const createdUnix = normalizeUnixSec(
    (adj && (adj.timestamp || adj.createdAt)) ||
    (rcp && rcp.createdAt) ||
    (bundle && bundle.consensusTimeMs) ||
    0
  );

  const truthNote = String(
    (bundle && bundle.truthNote) ||
    (parsed && parsed.truthNote) ||
    HONESTY_SCOPE_LINE
  ).trim();

  const errorReason = !ok
    ? String((parsed && (parsed.reason || parsed.error)) || rawDetail || "Signature or digest mismatch.").trim()
    : "";

  return {
    ok,
    verdict,
    artifactKind,
    headline,
    queryAtom,
    claimAnswer,
    shard,
    shardSeq,
    issuerSeq,
    hasSeqGap,
    signerHandle,
    signerPub,
    actorPub,
    principalLabel,
    revocationRoot,
    revocationsCount,
    rotationVerified,
    partiallyRedacted,
    attestationOnly,
    citations,
    chainSteps,
    causalLinks,
    delegationsCount,
    consensusHeight,
    anchorTxId,
    isDraft,
    createdUnix,
    truthNote,
    errorReason,
    token: String(token || (bundle && bundle.receiptToken) || (parsed && parsed.receiptToken) || "").trim(),
    filename: String(filename || "").trim(),
    bundle: bundle || null,
    canDownloadBundle: Boolean(bundle && (bundle.receipt || bundle.adjudication || bundle.bundleHash)),
    hashes: {
      bundleHash: String((bundle && bundle.bundleHash) || (parsed && parsed.bundleHash) || ""),
      receiptHash: String((parsed && parsed.receiptHash) || (parsed && parsed.verification && parsed.verification.receiptHash) || ""),
      prevStateRoot: String((adj && adj.prevStateRoot) || ""),
      postStateRoot: String((adj && adj.postStateRoot) || ""),
      inputDigest: String((adj && adj.inputDigest) || ""),
      aboxRoot: String((adj && adj.aboxRoot) || (bundle && bundle.aboxRoot) || ""),
      rulesRoot: String((adj && adj.rulesRoot) || (bundle && bundle.rulesRoot) || ""),
      policyRoot: String((adj && adj.policyRoot) || (bundle && bundle.policyDagRoot) || ""),
      issuerLogRoot: String((adj && adj.issuerLogRoot) || ""),
      revocationSmtRoot: revocationRoot,
      anchorTxId,
    },
    rawJSON: rawDetail || (parsed ? JSON.stringify(parsed, null, 2) : ""),
  };
}

async function fetchTransitionsForScope(sp, scope) {
  const activeShard = normalizeSpaceSlug(sp);
  if (scope !== "all") {
    const res = await apiFetch(`/api/judge/v1/ledger/${encodeURIComponent(activeShard)}/transitions`).catch(() => ({ transitions: [] }));
    return [{ space: sp, shard: activeShard, transitions: Array.isArray(res.transitions) ? res.transitions : [] }];
  }
  const lb = await apiFetch("/api/judge/v1/lawbooks").catch(() => ({ shards: [] }));
  const rawShards = Array.isArray(lb && lb.shards) ? lb.shards : [];
  const shardSet = new Set([activeShard]);
  for (const s of rawShards) {
    const clean = String(s || "").trim();
    if (clean && !clean.startsWith("__")) shardSet.add(clean);
  }
  const targets = Array.from(shardSet).slice(0, 12);
  const fetched = await Promise.all(
    targets.map(async (sh) => {
      const res = await apiFetch(`/api/judge/v1/ledger/${encodeURIComponent(sh)}/transitions`).catch(() => ({ transitions: [] }));
      const matchingSpace =
        sameSpaceName(sh, sp) ? sp :
        ((state.spaces || []).map((x) => x.repo || x.name).find((n) => sameSpaceName(n, sh)) || sh);
      return { space: matchingSpace, shard: sh, transitions: Array.isArray(res.transitions) ? res.transitions : [] };
    })
  );
  return fetched;
}

async function loadSignedTrail(sp) {
  const groups = await fetchTransitionsForScope(sp, proofsState.scope);
  const byKey = new Map();

  // 1. Signed AdjudicationTransition records (canonical §3 / §16 ledger).
  for (const grp of groups) {
    for (const tr of grp.transitions || []) {
      const tok = String(tr.receiptToken || "").trim();
      const seq = Number(tr.seq || 0);
      const issuerSeq = Number(tr.issuerSeq || 0);
      const sig = String(tr.signatureHex || tr.signerPub || "").trim();
      if (!tok && !sig && seq <= 0) continue;
      const v = mapFormalVerdict(tr.verdict, true);
      const ts = normalizeUnixSec(tr.timestamp || tr.createdAt || 0);
      const key = tok || `tr:${grp.shard}#${seq || issuerSeq}`;
      byKey.set(key, {
        id: key,
        kind: "transition",
        verdict: v.label,
        tone: v.tone,
        formalCode: v.code,
        title: humanizeRuleSummary(tr.queryAtom, v.label, ""),
        queryAtom: String(tr.queryAtom || ""),
        space: grp.space,
        shard: grp.shard,
        seq,
        issuerSeq,
        receiptToken: tok,
        ts,
        transition: tr,
      });
    }
  }

  // 2. Signed gate events that carry an actual cryptographic nektarr1.* token (never unsigned local logs).
  let allSignedGateCount = 0;
  for (const g of state.host.gate || []) {
    const tok = String(g.receipt || g.receiptToken || "").trim();
    if (!tok) continue;
    allSignedGateCount++;
    const rSpace = extractRuleSpace(g, "");
    const inCurrent = sameSpaceName(rSpace, sp);
    if (proofsState.scope !== "all" && rSpace && !inCurrent) continue;
    const blocked = String(g.decision || "").toUpperCase() === "BLOCKED";
    const verdict = blocked ? "Blocked" : "Allowed";
    const friendly = humanizeRuleSummary(g.why || g.target || g.category, verdict, g.toolClass);
    if (byKey.has(tok)) {
      const existing = byKey.get(tok);
      if (friendly && (!existing.title || existing.title.startsWith("Action "))) {
        existing.title = friendly;
      }
      if (!existing.ts && g.atUnix) existing.ts = normalizeUnixSec(g.atUnix);
      continue;
    }
    byKey.set(tok, {
      id: tok,
      kind: "gate_proof",
      verdict,
      tone: blocked ? "bad" : "ok",
      formalCode: blocked ? "DENIED" : "PROVEN",
      title: friendly,
      queryAtom: String(g.why || ""),
      space: rSpace || sp,
      shard: normalizeSpaceSlug(rSpace || sp),
      seq: 0,
      issuerSeq: 0,
      receiptToken: tok,
      ts: normalizeUnixSec(g.atUnix || 0),
      transition: null,
    });
  }

  // 3. Pinned note proofs opened from Memory tab ("Linked Proofs -> Verify").
  for (const p of proofsState.pinnedProofs) {
    if (!p || !p.token) continue;
    if (proofsState.scope !== "all" && p.space && !sameSpaceName(p.space, sp)) continue;
    if (byKey.has(p.token)) continue;
    byKey.set(p.token, {
      id: p.token,
      kind: "note_proof",
      verdict: "Allowed",
      tone: "ok",
      formalCode: "PROVEN",
      title: p.label ? `Memory proof for ${p.label}` : "Signed memory proof",
      queryAtom: "",
      space: p.space || sp,
      shard: normalizeSpaceSlug(p.space || sp),
      seq: Number(p.seq || 0),
      issuerSeq: 0,
      receiptToken: p.token,
      ts: p.ts || Math.floor(Date.now() / 1000),
      transition: null,
    });
  }

  const list = Array.from(byKey.values()).sort((a, b) => {
    if ((b.ts || 0) !== (a.ts || 0)) return (b.ts || 0) - (a.ts || 0);
    if ((b.issuerSeq || 0) !== (a.issuerSeq || 0)) return (b.issuerSeq || 0) - (a.issuerSeq || 0);
    return (b.seq || 0) - (a.seq || 0);
  });

  proofsState.trailItems = list;
  proofsState.allSpacesCount = Math.max(list.length, allSignedGateCount);
}

async function verifyTokenOffline(tok, { fallbackTitle = "", fallbackTransition = null } = {}) {
  const cleanTok = String(tok || "").trim();
  if (!cleanTok) return null;
  if (proofsState.verifyCache[cleanTok]) {
    const cached = proofsState.verifyCache[cleanTok];
    if (fallbackTitle && !cached.headline) cached.headline = fallbackTitle;
    return cached;
  }

  const [hostRes, bundleRes] = await Promise.all([
    apiFetch("/api/host/verify", { method: "POST", body: { input: cleanTok } }).catch((e) => ({
      ok: false,
      detail: e.message || "Verification failed",
    })),
    cleanTok.startsWith("nektarr1.")
      ? apiFetch(`/api/judge/v1/verify/${encodeURIComponent(cleanTok)}?format=bundle`).catch(() => null)
      : Promise.resolve(null),
  ]);

  const parsed = tryParseJSON(hostRes && hostRes.detail);
  const ok = Boolean(hostRes && hostRes.ok && (!parsed || parsed.ok !== false));
  const bundle = bundleRes && (bundleRes.receipt || bundleRes.adjudication || bundleRes.bundleHash) ? bundleRes : null;

  const norm = buildNormalizedInspection({
    ok,
    rawDetail: (hostRes && hostRes.detail) || "",
    parsed,
    bundle,
    token: cleanTok,
    filename: "",
    fallbackTitle,
    fallbackTransition,
  });
  proofsState.verifyCache[cleanTok] = norm;
  return norm;
}

async function verifyFileOffline(file) {
  const { base64, text } = await readFilePayload(file);
  const localObj = tryParseJSON(text);
  const hostRes = await apiFetch("/api/host/verify", {
    method: "POST",
    body: { filename: file.name, payloadBase64: base64 },
  }).catch((e) => ({
    ok: false,
    detail: e.message || "Verification failed",
  }));

  const parsed = tryParseJSON(hostRes && hostRes.detail);
  const ok = Boolean(hostRes && hostRes.ok && (!parsed || parsed.ok !== false));
  const looksLikeAuditBundle = Boolean(
    localObj && (localObj.bundleHash || localObj.receiptToken || localObj.receipt || localObj.adjudication)
  );

  return buildNormalizedInspection({
    ok,
    rawDetail: (hostRes && hostRes.detail) || "",
    parsed: parsed || localObj,
    bundle: looksLikeAuditBundle ? localObj : null,
    token: String((localObj && localObj.receiptToken) || "").trim(),
    filename: file.name,
    fallbackTitle: "",
    fallbackTransition: null,
  });
}

function buildTransitionOnlyInspection(item) {
  return buildNormalizedInspection({
    ok: true,
    rawDetail: item.transition ? JSON.stringify(item.transition, null, 2) : "",
    parsed: null,
    bundle: null,
    token: item.receiptToken || "",
    filename: "",
    fallbackTitle: item.title,
    fallbackTransition: item.transition,
  });
}

async function runLiveFreshnessCheck(root, activeInfo) {
  if (!activeInfo) return;
  const cacheKey = activeInfo.token || activeInfo.hashes.bundleHash || activeInfo.headline;
  if (!cacheKey) return;
  proofsState.freshCache[cacheKey] = { checking: true, checked: false, entries: [], note: "", error: "" };
  paintProofsView(root);

  try {
    const entries = [];
    if (activeInfo.token && activeInfo.token.startsWith("nektarr1.")) {
      // Live GET without ?offline=1 triggers Overlay Hub + on-chain UTXO freshness check on cited fragments.
      const live = await apiFetch(`/api/judge/v1/verify/${encodeURIComponent(activeInfo.token)}`);
      if (live && live.freshness && typeof live.freshness === "object") {
        for (const [ref, rawV] of Object.entries(live.freshness)) {
          entries.push({ ref, fv: formatFreshnessVerdict(rawV || {}) });
        }
      }
    }
    if (entries.length === 0 && Array.isArray(activeInfo.citations) && activeInfo.citations.length > 0) {
      for (const c of activeInfo.citations) {
        if (!c.leaf || c.batchN < 0) continue;
        const rawV = await apiFetch("/api/judge/v1/freshness/check", {
          method: "POST",
          body: {
            shard: c.shard,
            oldBatchN: c.batchN,
            oldLeafHex: c.leaf,
            anchorTxid: c.anchorTxId || undefined,
            force: true,
          },
        }).catch(() => null);
        if (rawV) {
          entries.push({ ref: c.key, fv: formatFreshnessVerdict(rawV) });
        }
      }
    }
    const note =
      entries.length > 0
        ? ""
        : activeInfo.isDraft
          ? "Local unanchored proof: anchor this space to a Bitcoin block to publish live Overlay Hub freshness witnesses."
          : "No anchored memory fragments were cited by this proof, so there are no superseded fragment states to query.";
    proofsState.freshCache[cacheKey] = { checking: false, checked: true, entries, note, error: "" };
  } catch (e) {
    proofsState.freshCache[cacheKey] = {
      checking: false,
      checked: true,
      entries: [],
      note: "",
      error: e.message || "Could not reach live freshness service.",
    };
  }
  paintProofsView(root);
}

async function downloadReceiptBundle(root, activeInfo) {
  if (!activeInfo) return;
  let bundleObj = activeInfo.bundle;
  const tok = activeInfo.token;
  if (!bundleObj && tok && tok.startsWith("nektarr1.")) {
    proofsState.exportingToken = tok;
    paintProofsView(root);
    try {
      bundleObj = await apiFetch(`/api/judge/v1/verify/${encodeURIComponent(tok)}?format=bundle`);
      activeInfo.bundle = bundleObj;
      activeInfo.canDownloadBundle = true;
    } catch (e) {
      showToast(e.message || "Standalone .receipt.json bundle is only available for Rules ledger proofs", true);
      proofsState.exportingToken = "";
      paintProofsView(root);
      return;
    }
    proofsState.exportingToken = "";
    paintProofsView(root);
  }
  if (!bundleObj) return;
  const stepTag = activeInfo.issuerSeq > 0 ? `step-${activeInfo.issuerSeq}` : (activeInfo.shardSeq > 0 ? `seq-${activeInfo.shardSeq}` : shortHex(activeInfo.hashes.bundleHash || tok, 8, 0));
  const safeShard = normalizeSpaceSlug(activeInfo.shard || state.activeSpace || "nektar") || "nektar";
  const outName = `${safeShard}-${stepTag || "proof"}.receipt.json`;
  const blob = new Blob([`${JSON.stringify(bundleObj, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = outName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Saved ${outName}`);
}

function resolveActiveInspection() {
  if (proofsState.selectedId === "__external__" && proofsState.externalResult) {
    return { item: null, info: proofsState.externalResult };
  }
  const item = proofsState.trailItems.find((it) => it.id === proofsState.selectedId) || null;
  if (!item) return { item: null, info: null };
  if (item.receiptToken && proofsState.verifyCache[item.receiptToken]) {
    return { item, info: proofsState.verifyCache[item.receiptToken] };
  }
  return { item, info: buildTransitionOnlyInspection(item) };
}

function renderSignerLine(info) {
  const parts = [];
  if (info.signerHandle) {
    parts.push(`@${info.signerHandle.replace(/^@/, "")}`);
  } else if (info.principalLabel && info.principalLabel !== "verifier") {
    parts.push(info.principalLabel);
  } else if (info.signerPub) {
    parts.push(`Key ${shortHex(info.signerPub, 8, 6)}`);
  } else {
    parts.push("Local operator key");
  }
  if (info.actorPub && info.actorPub !== info.signerPub) {
    parts.push(`requested by ${shortHex(info.actorPub, 8, 6)}`);
  }
  if (info.ok) {
    if (info.rotationVerified) {
      parts.push("key rotation chain verified");
    } else if (info.revocationRoot || info.revocationsCount > 0 || info.signerPub) {
      parts.push("active key, not revoked");
    }
  }
  return parts.join(" · ");
}

function renderSequenceStepsForActive(item, info) {
  // Prefer embedded AuditBundle adjudicationChain when inspecting a standalone .receipt.json file.
  if (Array.isArray(info.chainSteps) && info.chainSteps.length > 0) {
    return info.chainSteps
      .slice()
      .sort((a, b) => Number(b.seq || 0) - Number(a.seq || 0))
      .map((st) => {
        const v = mapFormalVerdict(st.verdict, true);
        const stepNum = Number(st.issuerSeq || st.seq || 0);
        const isCurrent =
          (info.issuerSeq > 0 && Number(st.issuerSeq) === info.issuerSeq) ||
          (info.shardSeq > 0 && Number(st.seq) === info.shardSeq);
        return {
          stepLabel: stepNum > 0 ? `Step #${stepNum}` : "Step",
          verdict: v.label,
          tone: v.tone,
          title: humanizeRuleSummary(st.queryAtom, v.label, ""),
          ts: normalizeUnixSec(st.timestamp || st.createdAt || 0),
          isCurrent,
          trailId: st.receiptToken && proofsState.trailItems.some((t) => t.id === st.receiptToken) ? st.receiptToken : "",
        };
      });
  }

  // Otherwise show sibling steps from the same space shard in the signed trail so users can walk the history.
  const targetShard = (item && item.shard) || normalizeSpaceSlug(info.shard || "");
  if (!targetShard) return [];
  const peers = proofsState.trailItems.filter((t) => t.shard === targetShard);
  if (peers.length <= 1) return [];
  return peers.slice(0, 12).map((p) => {
    const stepNum = p.issuerSeq || p.seq || 0;
    return {
      stepLabel: stepNum > 0 ? `Step #${stepNum}` : "Signed proof",
      verdict: p.verdict,
      tone: p.tone,
      title: p.title,
      ts: p.ts,
      isCurrent: item ? p.id === item.id : false,
      trailId: p.id,
    };
  });
}

function renderProofSheetHTML(sp, item, info) {
  if (proofsState.checking) {
    return `
      <div class="pf-sheet-empty">
        <div class="pf-sheet-title">Checking proof offline…</div>
        <p class="pf-sheet-prose">Verifying cryptographic signature, hashes, and replay commitments on this machine.</p>
      </div>`;
  }

  if (proofsState.selectedId === "__sign_fragment__" && proofsState.pendingFragment) {
    const pf = proofsState.pendingFragment;
    return `
      <div class="pf-sheet-head">
        <div class="pf-status-line is-warn">
          <span class="pf-status-dot"></span>
          <span>Ready to sign · ${esc(pf.label || `${pf.space}#${pf.seq}`)}</span>
        </div>
        <h3 class="pf-sheet-title">Create a signed proof for ${esc(pf.label || `${pf.space}#${pf.seq}`)}</h3>
        <p class="pf-sheet-prose">Signs an immutable <code>nektarr1.*</code> proof over this memory fragment so anyone can verify offline that it was recorded and never altered.</p>
        <div class="pf-actions-bar">
          <button id="pf-sign-frag-btn" type="button" class="primary-btn sm" ${pf.signing ? "disabled" : ""}>${pf.signing ? "Signing…" : "Sign proof now"}</button>
          <button id="pf-back-to-mem" type="button" class="ghost-btn sm">Back to Memory</button>
        </div>
      </div>`;
  }

  if (!info) {
    return `
      <div class="pf-sheet-empty">
        <div class="pf-sheet-title">No signed proof selected yet</div>
        <p class="pf-sheet-prose">Paste a <code>nektarr1.*</code> token or drop a <code>.receipt.json</code> file above to check it offline, or open any memory fragment and click Open in Proofs.</p>
      </div>`;
  }

  const statusTone = !info.ok ? "is-bad" : info.verdict.tone === "bad" ? "is-bad" : info.verdict.tone === "warn" ? "is-warn" : "is-ok";
  const statusPrefix = info.ok ? "Verified offline" : "Verification failed";
  const statusText = `${statusPrefix} · ${info.verdict.label}`;

  let explanation = HONESTY_SCOPE_LINE;
  if (!info.ok) {
    explanation = info.errorReason || "This proof did not pass offline cryptographic verification.";
  } else if (info.attestationOnly) {
    explanation = NON_DERIVATION_ATTESTATION;
  } else if (info.partiallyRedacted) {
    explanation = `Private Vault and higher-zone facts stay sealed on this machine and are omitted from this proof. ${HONESTY_SCOPE_LINE}`;
  }

  const cacheKey = info.token || info.hashes.bundleHash || info.headline;
  const freshState = cacheKey ? proofsState.freshCache[cacheKey] : null;
  const canExportBundle = Boolean(
    info.canDownloadBundle ||
    (info.token && info.token.startsWith("nektarr1.") && (!item || item.kind !== "note_proof"))
  );
  const isExporting = Boolean(info.token && proofsState.exportingToken === info.token);

  const stepNumber = info.issuerSeq > 0 ? info.issuerSeq : info.shardSeq;
  const stepValueHTML = stepNumber > 0
    ? `Step #${stepNumber}${info.shard ? ` in ${esc(info.shard)}` : ""} · ${
        info.hasSeqGap
          ? `<span class="pf-inline-warn">Sequence gap detected; request adjacent steps</span>`
          : `Continuous sequence, no skipped steps`
      }`
    : info.artifactKind === "lawbook"
      ? "Standalone Rules snapshot"
      : info.artifactKind === "memory_packet"
        ? "Standalone MemoryPacket transfer"
        : "Signed single-claim proof";

  const citationsHTML = info.citations.length > 0
    ? `<div class="pf-cite-list">${info.citations
        .map(
          (c) =>
            `<button type="button" class="pf-cite-link" data-jump-space="${esc(c.shard)}" data-jump-seq="${c.seq}">${esc(c.key)}</button>`
        )
        .join("")}</div>`
    : "";

  const groundedParts = [];
  if (info.queryAtom) {
    groundedParts.push(`<span>${esc(humanizeRuleSummary(info.queryAtom, info.verdict.label, ""))}</span>`);
  } else if (info.claimAnswer && !info.claimAnswer.startsWith("[redacted")) {
    groundedParts.push(`<span>${esc(info.claimAnswer)}</span>`);
  } else if (!citationsHTML) {
    groundedParts.push(`<span>Active space rules</span>`);
  }
  if (info.delegationsCount > 0) {
    groundedParts.push(`<span class="pf-fact-sub">${info.delegationsCount} delegated sub-agent${info.delegationsCount === 1 ? "" : "s"}</span>`);
  }
  if (info.causalLinks.length > 0) {
    groundedParts.push(`<span class="pf-fact-sub">${info.causalLinks.length} parent causal link${info.causalLinks.length === 1 ? "" : "s"}</span>`);
  }

  const anchorSummary = info.consensusHeight > 0
    ? `Settled in Bitcoin block #${info.consensusHeight}`
    : info.anchorTxId
      ? `Broadcast transaction ${shortHex(info.anchorTxId, 10, 6)}`
      : "Local signed proof, not yet anchored to a block";
  const timeText = info.createdUnix ? ` · ${esc(formatAbsoluteTime(info.createdUnix))} (${formatAge(info.createdUnix)} ago)` : "";

  let freshnessInlineHTML = "";
  if (freshState && freshState.checking) {
    freshnessInlineHTML = `<div class="pf-fresh-line">Checking Overlay Hubs and latest on-chain state…</div>`;
  } else if (freshState && freshState.error) {
    freshnessInlineHTML = `<div class="pf-fresh-line is-warn">${esc(freshState.error)}</div>`;
  } else if (freshState && freshState.checked) {
    if (freshState.entries.length > 0) {
      freshnessInlineHTML = `<div class="pf-fresh-stack">${freshState.entries
        .map(
          ({ ref, fv }) => `
            <div class="pf-fresh-item">
              <div class="pf-fresh-line">
                <span class="mono">${esc(ref)}</span> · <strong>${esc(fv.label)}</strong>${fv.summary ? ` · ${esc(fv.summary)}` : ""}
              </div>
              ${renderFreshnessUTXOPanel(fv)}
            </div>`
        )
        .join("")}</div>`;
    } else if (freshState.note) {
      freshnessInlineHTML = `<div class="pf-fresh-line">${esc(freshState.note)}</div>`;
    }
  }

  const historySteps = renderSequenceStepsForActive(item, info);
  const historyDrawerHTML = historySteps.length > 1
    ? `<details id="pf-hist-drawer" class="pf-drawer" ${proofsState.historyOpen ? "open" : ""}>
        <summary class="pf-drawer-summary">History in this chain (${historySteps.length} steps)</summary>
        <div class="pf-history-list">
          ${historySteps
            .map((st) => {
              const rowInner = `
                <span class="pf-dot is-${esc(st.tone)}"></span>
                <span class="pf-hist-step">${esc(st.stepLabel)}</span>
                <span class="pf-hist-title">${esc(st.title)}</span>
                <span class="pf-hist-meta">${st.isCurrent ? "Current" : (st.ts ? `${formatAge(st.ts)} ago` : st.verdict)}</span>`;
              if (st.trailId && !st.isCurrent) {
                return `<button type="button" class="pf-history-row is-clickable" data-select-proof="${esc(st.trailId)}">${rowInner}</button>`;
              }
              return `<div class="pf-history-row ${st.isCurrent ? "is-current" : ""}">${rowInner}</div>`;
            })
            .join("")}
        </div>
      </details>`
    : "";

  const hashRows = [
    ["Proof token", info.token],
    ["Bundle hash", info.hashes.bundleHash],
    ["Proof hash", info.hashes.receiptHash],
    ["Input digest", info.hashes.inputDigest],
    ["Previous state root", info.hashes.prevStateRoot],
    ["Post state root", info.hashes.postStateRoot],
    ["Memory ABox root", info.hashes.aboxRoot],
    ["Rules root", info.hashes.rulesRoot],
    ["Policy root", info.hashes.policyRoot],
    ["Issuer log root", info.hashes.issuerLogRoot],
    ["Revocation SMT root", info.hashes.revocationSmtRoot],
    ["Anchor transaction", info.hashes.anchorTxId],
  ].filter(([, val]) => Boolean(val));

  return `
    <div class="pf-sheet-head">
      <div class="pf-status-line ${statusTone}">
        <span class="pf-status-dot"></span>
        <span>${esc(statusText)}</span>
        ${info.filename ? `<span class="pf-status-file">· ${esc(info.filename)}</span>` : ""}
      </div>
      <h3 class="pf-sheet-title">${esc(info.headline)}</h3>
      <p class="pf-sheet-prose">${esc(explanation)}</p>
      <div class="pf-actions-bar">
        ${
          canExportBundle
            ? `<button id="pf-dl-bundle" type="button" class="primary-btn sm" ${isExporting ? "disabled" : ""}>${isExporting ? "Preparing…" : "Save .receipt.json"}</button>`
            : info.token
              ? `<button id="pf-copy-active" type="button" class="primary-btn sm">Copy proof token</button>`
              : ""
        }
        ${canExportBundle && info.token ? `<button id="pf-copy-active" type="button" class="ghost-btn sm">Copy token</button>` : ""}
        ${info.ok ? `<button id="pf-check-fresh" type="button" class="ghost-btn sm" ${freshState && freshState.checking ? "disabled" : ""}>${freshState && freshState.checking ? "Checking…" : "Check live freshness"}</button>` : ""}
        ${proofsState.selectedId === "__external__" ? `<button id="pf-clear-external" type="button" class="ghost-btn sm">Close check</button>` : ""}
      </div>
    </div>

    <div class="pf-facts">
      <div class="pf-fact-row">
        <div class="pf-fact-label">Signed by</div>
        <div class="pf-fact-val">${esc(renderSignerLine(info))}</div>
      </div>
      <div class="pf-fact-row">
        <div class="pf-fact-label">Checked against</div>
        <div class="pf-fact-val">
          <div class="pf-grounded-wrap">
            ${groundedParts.join(" · ")}
            ${citationsHTML}
          </div>
        </div>
      </div>
      <div class="pf-fact-row">
        <div class="pf-fact-label">Ledger step</div>
        <div class="pf-fact-val">${stepValueHTML}</div>
      </div>
      <div class="pf-fact-row">
        <div class="pf-fact-label">Recorded &amp; freshness</div>
        <div class="pf-fact-val">
          <div>${esc(anchorSummary)}${timeText}</div>
          ${freshnessInlineHTML}
        </div>
      </div>
    </div>

    ${historyDrawerHTML}

    <details id="pf-crypto-drawer" class="pf-drawer" ${proofsState.cryptoOpen ? "open" : ""}>
      <summary class="pf-drawer-summary">Cryptographic details</summary>
      <div class="pf-crypto-grid">
        ${hashRows
          .map(
            ([k, v]) => `
            <div class="pf-crypto-row">
              <span class="pf-crypto-key">${esc(k)}</span>
              <code class="pf-crypto-val mono">${esc(v)}</code>
            </div>`
          )
          .join("")}
      </div>
      ${
        info.rawJSON
          ? `<details id="pf-raw-drawer" class="pf-raw-sub" ${proofsState.rawOpen ? "open" : ""}>
              <summary class="pf-raw-summary">Raw verifier output</summary>
              <pre class="pf-raw-pre mono">${esc(info.rawJSON)}</pre>
            </details>`
          : ""
      }
    </details>`;
}

function paintProofsView(root) {
  if (!root) return;
  const prevRail = root.querySelector(".pf-rail-list");
  if (prevRail) proofsState.railScrollTop = prevRail.scrollTop;
  const sp = state.activeSpace || "personal";
  const { item: activeItem, info: activeInfo } = resolveActiveInspection();

  const listHTML = proofsState.trailItems
    .map((it) => {
      const isSelected = proofsState.selectedId === it.id;
      const stepNum = it.issuerSeq > 0 ? `Step #${it.issuerSeq}` : (it.seq > 0 ? `#${it.seq}` : "");
      const showSpace = proofsState.scope === "all" && it.space;
      const metaParts = [it.verdict];
      if (stepNum) metaParts.push(stepNum);
      if (showSpace) metaParts.push(it.space);
      if (it.ts) metaParts.push(`${formatAge(it.ts)} ago`);
      return `
        <button type="button" class="pf-list-item ${isSelected ? "is-active" : ""}" data-select-proof="${esc(it.id)}">
          <div class="pf-list-top">
            <span class="pf-dot is-${esc(it.tone)}"></span>
            <span class="pf-list-title">${esc(it.title)}</span>
          </div>
          <div class="pf-list-meta">${esc(metaParts.join(" · "))}</div>
        </button>`;
    })
    .join("");

  const emptyTrailHTML =
    proofsState.trailItems.length === 0
      ? `<div class="pf-list-empty">
          <div>No signed proofs in <code>${esc(sp)}</code> yet.</div>
          ${
            proofsState.scope === "space" && proofsState.allSpacesCount > 0
              ? `<button type="button" class="link-inline-btn" id="pf-switch-all">View signed proofs across all spaces</button>`
              : `<div class="pf-list-hint">Signed rule decisions appear here automatically. To sign a proof for a saved note, open Memory and click + Sign proof.</div>`
          }
        </div>`
      : "";

  root.innerHTML = `
    <div class="pf-layout">
      <section id="pf-verify-card" class="card pf-verifier">
        <div class="pf-verifier-head">
          <h2 class="section-title">Verify a proof</h2>
          <p class="pf-verifier-sub">Paste a <code>nektarr1.*</code> or <code>nektarp1.*</code> token, or drop a <code>.receipt.json</code>, <code>MemoryPacket</code>, or Rules snapshot to check it offline.</p>
        </div>
        <form id="pf-token-form" class="pf-input-shell">
          <input id="pf-token-in" class="pf-token-input mono" type="text" value="${esc(proofsState.checkInput)}" placeholder="Paste proof token or drop a proof file anywhere in this box…">
          <input id="pf-file-in" type="file" accept=".json,.md,.markdown,.txt" class="hidden">
          ${proofsState.checkInput ? `<button id="pf-input-clear" class="pf-clear-x" type="button" title="Clear input" aria-label="Clear input">×</button>` : ""}
          <button id="pf-upload-btn" class="ghost-btn sm" type="button">Choose file</button>
          <button class="primary-btn sm" type="submit" ${proofsState.checking ? "disabled" : ""}>${proofsState.checking ? "Checking…" : "Verify"}</button>
        </form>
      </section>

      <div class="pf-stage">
        <aside class="card pf-rail" aria-label="Signed proofs">
          <div class="pf-rail-head">
            <h2 class="section-title">Signed proofs</h2>
            <div class="seg-control" role="group" aria-label="Space filter">
              <button type="button" class="seg-btn ${proofsState.scope === "space" ? "active" : ""}" data-scope="space">${esc(sp)}</button>
              <button type="button" class="seg-btn ${proofsState.scope === "all" ? "active" : ""}" data-scope="all">All spaces</button>
            </div>
          </div>
          <div class="pf-rail-list" role="listbox" aria-label="Signed proof history">
            ${listHTML || emptyTrailHTML}
          </div>
        </aside>

        <section class="card pf-sheet" aria-live="polite">
          ${renderProofSheetHTML(sp, activeItem, activeInfo)}
        </section>
      </div>
    </div>`;

  bindProofsEvents(root, sp, activeInfo);
  const nextRail = root.querySelector(".pf-rail-list");
  if (nextRail && proofsState.railScrollTop > 0) {
    nextRail.scrollTop = proofsState.railScrollTop;
  }
}

function selectTrailProof(root, id) {
  const item = proofsState.trailItems.find((it) => it.id === id);
  if (!item) return;
  proofsState.selectedId = item.id;
  paintProofsView(root);
  if (item.receiptToken && !proofsState.verifyCache[item.receiptToken]) {
    verifyTokenOffline(item.receiptToken, {
      fallbackTitle: item.title,
      fallbackTransition: item.transition,
    }).then(() => {
      if (state.activeTab === "proofs" && proofsState.selectedId === item.id) {
        paintProofsView(root);
      }
    });
  }
}

function bindProofsEvents(root, sp, activeInfo) {
  const verifyCard = root.querySelector("#pf-verify-card");
  const fileIn = root.querySelector("#pf-file-in");
  const tokIn = root.querySelector("#pf-token-in");

  if (tokIn) {
    tokIn.oninput = () => {
      proofsState.checkInput = tokIn.value;
    };
  }
  const clearInBtn = root.querySelector("#pf-input-clear");
  if (clearInBtn) {
    clearInBtn.onclick = () => {
      proofsState.checkInput = "";
      if (proofsState.selectedId === "__external__") {
        proofsState.externalResult = null;
        proofsState.selectedId = proofsState.trailItems[0] ? proofsState.trailItems[0].id : "";
      }
      paintProofsView(root);
    };
  }

  const runExternalToken = async (rawTok, label = "") => {
    const val = String(rawTok || "").trim();
    if (!val) return;
    proofsState.checkInput = val;
    const matching = proofsState.trailItems.find((it) => it.receiptToken === val || it.id === val);
    proofsState.checking = true;
    paintProofsView(root);
    try {
      const res = await verifyTokenOffline(val, {
        fallbackTitle: label || (matching ? matching.title : ""),
        fallbackTransition: matching ? matching.transition : null,
      });
      if (matching) {
        proofsState.selectedId = matching.id;
      } else {
        proofsState.externalResult = res;
        proofsState.selectedId = "__external__";
      }
    } finally {
      proofsState.checking = false;
      paintProofsView(root);
    }
  };

  const runExternalFile = async (file) => {
    if (!file) return;
    proofsState.checkInput = "";
    proofsState.checking = true;
    proofsState.selectedId = "__external__";
    paintProofsView(root);
    try {
      proofsState.externalResult = await verifyFileOffline(file);
    } finally {
      proofsState.checking = false;
      paintProofsView(root);
    }
  };

  root.querySelector("#pf-upload-btn").onclick = () => fileIn.click();
  fileIn.onchange = () => {
    if (fileIn.files && fileIn.files[0]) runExternalFile(fileIn.files[0]);
  };

  verifyCard.ondragover = (ev) => {
    ev.preventDefault();
    verifyCard.classList.add("drag-over");
  };
  verifyCard.ondragleave = () => verifyCard.classList.remove("drag-over");
  verifyCard.ondrop = (ev) => {
    ev.preventDefault();
    verifyCard.classList.remove("drag-over");
    const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
    if (file) runExternalFile(file);
  };

  root.querySelector("#pf-token-form").onsubmit = (ev) => {
    ev.preventDefault();
    runExternalToken(tokIn ? tokIn.value : proofsState.checkInput);
  };

  root.querySelectorAll("[data-scope]").forEach((btn) => {
    btn.onclick = async () => {
      const next = btn.dataset.scope;
      if (!next || next === proofsState.scope) return;
      proofsState.scope = next;
      await renderProofsView();
    };
  });

  const switchAllBtn = root.querySelector("#pf-switch-all");
  if (switchAllBtn) {
    switchAllBtn.onclick = async () => {
      proofsState.scope = "all";
      await renderProofsView();
    };
  }

  root.querySelectorAll("[data-select-proof]").forEach((btn) => {
    btn.onclick = () => selectTrailProof(root, btn.dataset.selectProof);
  });

  root.querySelectorAll("[data-jump-seq]").forEach((btn) => {
    btn.onclick = () => {
      const targetSpace = btn.dataset.jumpSpace || sp;
      const targetSeq = Number(btn.dataset.jumpSeq || 0);
      if (targetSeq > 0) {
        switchTab("memory", { space: targetSpace, seq: targetSeq });
      }
    };
  });

  const dlBtn = root.querySelector("#pf-dl-bundle");
  if (dlBtn) {
    dlBtn.onclick = () => downloadReceiptBundle(root, activeInfo);
  }

  const copyBtn = root.querySelector("#pf-copy-active");
  if (copyBtn && activeInfo && activeInfo.token) {
    copyBtn.onclick = async () => {
      await copyTextSafe(activeInfo.token);
      showToast("Copied proof token");
    };
  }

  const freshBtn = root.querySelector("#pf-check-fresh");
  if (freshBtn && activeInfo) {
    freshBtn.onclick = () => runLiveFreshnessCheck(root, activeInfo);
  }

  const closeExtBtn = root.querySelector("#pf-clear-external");
  if (closeExtBtn) {
    closeExtBtn.onclick = () => {
      proofsState.externalResult = null;
      proofsState.checkInput = "";
      proofsState.selectedId = proofsState.trailItems[0] ? proofsState.trailItems[0].id : "";
      paintProofsView(root);
    };
  }

  const histDrawer = root.querySelector("#pf-hist-drawer");
  if (histDrawer) histDrawer.ontoggle = () => { proofsState.historyOpen = histDrawer.open; };
  const cryptoDrawer = root.querySelector("#pf-crypto-drawer");
  if (cryptoDrawer) cryptoDrawer.ontoggle = () => { proofsState.cryptoOpen = cryptoDrawer.open; };
  const rawDrawer = root.querySelector("#pf-raw-drawer");
  if (rawDrawer) rawDrawer.ontoggle = () => { proofsState.rawOpen = rawDrawer.open; };

  const signFragBtn = root.querySelector("#pf-sign-frag-btn");
  if (signFragBtn && proofsState.pendingFragment) {
    signFragBtn.onclick = async () => {
      const pf = proofsState.pendingFragment;
      pf.signing = true;
      paintProofsView(root);
      try {
        const firstLine = String(pf.rawText || "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length >= 4);
        const claimTxt = (firstLine || `Fragment ${pf.space}#${pf.seq}`).slice(0, 200);
        const gr = await apiFetch("/api/memory/v1/ground", {
          method: "POST",
          body: {
            claims: [{ text: claimTxt, cites: [{ shard: pf.space, seq: Number(pf.seq) }] }],
            allowUnanchoredDraft: true,
          },
        });
        if (!gr || !gr.receiptToken) throw new Error("Could not sign proof for this fragment");
        const tok = String(gr.receiptToken).trim();
        await copyTextSafe(tok);
        showToast(`Signed proof for ${pf.space}#${pf.seq} and copied token`);
        proofsState.pendingFragment = null;
        await renderProofsView({ token: tok, label: `${pf.space}#${pf.seq}`, space: pf.space, seq: pf.seq });
      } catch (e) {
        pf.signing = false;
        showToast(e.message || "Could not sign proof", true);
        paintProofsView(root);
      }
    };
  }
  const backMemBtn = root.querySelector("#pf-back-to-mem");
  if (backMemBtn && proofsState.pendingFragment) {
    backMemBtn.onclick = () => {
      const pf = proofsState.pendingFragment;
      proofsState.pendingFragment = null;
      switchTab("memory", { space: pf.space, seq: pf.seq });
    };
  }
}

/* ---------------- 4. PROOFS TAB (OFFLINE VERIFIER + SIGNED CAUSAL TRAIL) ---------------- */
export async function renderProofsView(opts = {}) {
  const root = document.getElementById("view-proofs");
  if (!root) return;
  const isBackground = Boolean(opts && opts.background);
  if (isBackground) {
    if (proofsState.checking || proofsState.exportingToken) return;
    const selText = typeof window.getSelection === "function" ? String(window.getSelection() || "") : "";
    if (selText.length > 0) return;
  }

  const sp = state.activeSpace || "personal";
  const spaceChanged = proofsState.space !== sp;
  proofsState.space = sp;

  const incomingToken = opts && opts.token ? String(opts.token).trim() : "";
  const incomingSeq = opts && opts.seq ? Number(opts.seq) : 0;

  if (incomingToken) {
    proofsState.pendingFragment = null;
    if (!proofsState.pinnedProofs.some((p) => p.token === incomingToken)) {
      proofsState.pinnedProofs.unshift({
        token: incomingToken,
        label: opts.label || "",
        space: opts.space || sp,
        seq: incomingSeq,
        ts: Math.floor(Date.now() / 1000),
      });
    }
    proofsState.checkInput = incomingToken;
  } else if (!isBackground && incomingSeq > 0) {
    proofsState.pendingFragment = {
      space: opts.space || sp,
      seq: incomingSeq,
      label: opts.label || `${opts.space || sp}#${incomingSeq}`,
      rawText: String(opts.rawText || ""),
      signing: false,
    };
    proofsState.selectedId = "__sign_fragment__";
  }

  await loadSignedTrail(sp);
  const nextSig = proofsState.trailItems.map((i) => `${i.id}:${i.ts}`).join("|");
  if (isBackground && !spaceChanged && nextSig === proofsState.trailSig && root.children.length > 0) {
    return;
  }
  proofsState.trailSig = nextSig;

  if (incomingToken) {
    const matching = proofsState.trailItems.find((it) => it.receiptToken === incomingToken || it.id === incomingToken);
    proofsState.checking = true;
    paintProofsView(root);
    const res = await verifyTokenOffline(incomingToken, {
      fallbackTitle: opts.label ? `Memory proof for ${opts.label}` : "",
      fallbackTransition: matching ? matching.transition : null,
    });
    proofsState.checking = false;
    if (matching) {
      proofsState.selectedId = matching.id;
    } else {
      proofsState.externalResult = res;
      proofsState.selectedId = "__external__";
    }
    paintProofsView(root);
    return;
  }

  // Ensure a valid default selection without clobbering an active external or sign-fragment sheet.
  if (proofsState.selectedId !== "__external__" && proofsState.selectedId !== "__sign_fragment__") {
    const stillExists = proofsState.trailItems.some((it) => it.id === proofsState.selectedId);
    if (!stillExists || spaceChanged) {
      proofsState.selectedId = proofsState.trailItems[0] ? proofsState.trailItems[0].id : "";
    }
  }

  paintProofsView(root);

  // Quietly verify the auto-selected signed proof locally so its full cryptographic sheet populates.
  if (proofsState.selectedId && proofsState.selectedId !== "__external__") {
    const sel = proofsState.trailItems.find((it) => it.id === proofsState.selectedId);
    if (sel && sel.receiptToken && !proofsState.verifyCache[sel.receiptToken]) {
      verifyTokenOffline(sel.receiptToken, {
        fallbackTitle: sel.title,
        fallbackTransition: sel.transition,
      }).then(() => {
        if (state.activeTab === "proofs" && proofsState.selectedId === sel.id) {
          paintProofsView(root);
        }
      });
    }
  }
}

/* ---------------- OVERFLOW VIEWS: AGENTS · BRC-100 WALLET · SETTINGS ---------------- */
export async function renderOverflowView(opts = {}) {
  const root = document.getElementById("view-overflow");
  if (!root) return;
  if (state.overflowView === "agents") return renderAgentsView(root);
  if (state.overflowView === "wallet" || state.overflowView === "oracles") return renderWalletView(root, opts);
  return renderSettingsView(root);
}

const expandedAgentIds = new Set();

function humanizeCheckText(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  s = s.replace(/BRC-\d+\s+gate\s+credential\s*&\s*Judge\s+handshake\s+verified/gi, "Active before shell, file, and network actions");
  s = s.replace(/BRC-\d+\s+/gi, "");
  s = s.replace(/\bJudge handshake\b/gi, "local Rules engine check");
  s = s.replace(/(\d+)\s+tools\s*\+\s*live\s+tool\s+call\s+succeeded\s*\((\d+ms)\)/i, "$1 Memory & Rules tools responding ($2)");
  s = s.replace(/(\d+)\s+tools\s+listed\s*&\s*live\s+tool\s+call\s+verified\s*\((\d+ms)\)/i, "$1 Memory & Rules tools responding ($2)");
  return s;
}

function humanizeCheckLabel(raw) {
  const s = String(raw || "").trim();
  const low = s.toLowerCase();
  if (low === "installed surfaces") return "Detected app";
  if (low === "pre-tool rules hook") return "Rules guard";
  if (low === "mcp tool handshake") return "Memory & Rules tools";
  if (low.includes("native mcp check")) return "App config check";
  return s;
}

async function renderAgentsView(root) {
  const doc = await apiFetch("/api/judge/v1/tools/doctor", { method: "POST", body: {} }).catch(() => ({ checks: [] }));
  const workingSpaces = state.spaces
    .map((s) => String(s.repo || s.name || "").trim())
    .filter((name) => name && !name.startsWith("__") && !isSyntheticTestSpace(name));
  const installed = getInstalledConnections();
  const uninstalled = [...getTopUninstalledConnections(), ...getOtherUninstalledConnections()]
    .sort((a, b) => (a.shortLabel || a.label).localeCompare(b.shortLabel || b.label));
  const testing = Boolean(state.connectionsTesting);
  const testingClient = String(state.connectionsTestingClient || "");

  const connectedCount = installed.filter((c) => c.connected && c.status !== "needs_repair").length;
  const repairCount = installed.filter((c) => c.status === "needs_repair").length;
  const availableCount = installed.filter((c) => !c.docked && c.status !== "needs_repair").length;
  const needsBatchAction = repairCount > 0 || availableCount > 0;
  const batchWireLabel = repairCount > 0 ? "Fix all connections" : "Connect all";

  const summaryParts = [];
  if (connectedCount > 0) summaryParts.push(`${connectedCount} connected`);
  if (repairCount > 0) summaryParts.push(`${repairCount} ${repairCount === 1 ? "needs fix" : "need fix"}`);
  if (availableCount > 0) summaryParts.push(`${availableCount} ready to connect`);
  if (!summaryParts.length) summaryParts.push("No AI apps detected yet");

  const rowsHTML = installed.length
    ? `<div class="ag-list" role="list">
        ${installed
          .map((c) => {
            const g = state.grants[c.id];
            const scopedSpaces = Array.isArray(g?.spaces) ? g.spaces.filter((sp) => !isSyntheticTestSpace(sp)) : [];
            const projectLabel = scopedSpaces.length === 0
              ? "All projects"
              : scopedSpaces.length === 1
                ? scopedSpaces[0]
                : `${scopedSpaces.length} projects`;

            const isTestingThis = testing && (testingClient === c.id || testingClient === "" || testingClient === "__all__");
            const isBroken = c.status === "needs_repair";
            const isReadyToConnect = !c.docked && !isBroken;
            const isOpen = isBroken || expandedAgentIds.has(c.id);

            const dotCls = isBroken
              ? "is-repair"
              : c.connected
                ? (c.liveVerified ? "is-verified" : "is-configured")
                : "is-off";

            let statusText = "Ready to use";
            if (isTestingThis) {
              statusText = "Checking live connection...";
            } else if (isBroken) {
              statusText = humanizeCheckText(c.summary) || "Connection needs attention";
            } else if (isReadyToConnect) {
              statusText = "Installed on this computer, not connected yet";
            } else if (c.sessionState === "active_turn") {
              statusText = "Connected · Active right now";
            } else if (c.lastSeenMs > 0) {
              statusText = `Connected · Used ${formatAge(c.lastSeenMs)} ago`;
            } else if (c.requiresRestart) {
              statusText = "Connected · Restart app once if it was already open";
            } else {
              statusText = "Connected · Ready to use";
            }

            const checks = Array.isArray(c.checks) ? c.checks : [];
            const extraTechLines = [];
            if (c.boundRuleSpace) {
              extraTechLines.push(`<div class="ag-check-line is-ok"><span class="ag-check-icon">✓</span><span class="ag-check-name">Rules space</span><span class="ag-check-copy">${esc(c.boundRuleSpace)}</span></div>`);
            }
            const checksHTML = (checks.length || extraTechLines.length)
              ? `<div class="ag-drawer-checks">
                  ${checks
                    .map(
                      (chk) => `<div class="ag-check-line ${chk.ok ? "is-ok" : "is-bad"}">
                        <span class="ag-check-icon">${chk.ok ? "✓" : "×"}</span>
                        <span class="ag-check-name">${esc(humanizeCheckLabel(chk.label))}</span>
                        <span class="ag-check-copy">${esc(humanizeCheckText(chk.detail || ""))}</span>
                      </div>`
                    )
                    .join("")}
                  ${extraTechLines.join("")}
                </div>`
              : `<div class="ag-drawer-note">Click <strong>Test connection</strong> to run a live check on ${esc(c.shortLabel || c.label)}.</div>`;

            let primaryControlHTML = "";
            if (isReadyToConnect) {
              primaryControlHTML = `<button type="button" class="primary-btn sm" data-wire-ag="${esc(c.id)}"${testing ? " disabled" : ""}>${isTestingThis ? "Connecting..." : "Connect"}</button>`;
            } else if (isBroken) {
              primaryControlHTML = `<button type="button" class="primary-btn sm" data-wire-ag="${esc(c.id)}"${testing ? " disabled" : ""}>${isTestingThis ? "Fixing..." : "Fix connection"}</button>`;
            } else {
              primaryControlHTML = `<button type="button" class="ag-scope-btn" data-grant-ag="${esc(c.id)}" data-grant-lbl="${esc(c.shortLabel || c.label)}" title="Choose which projects ${esc(c.shortLabel || c.label)} can read">
                <span>${esc(projectLabel)}</span>
                <span class="ag-caret" aria-hidden="true">▾</span>
              </button>`;
            }

            return `<div class="ag-row${isBroken ? " is-broken" : ""}${isOpen ? " is-open" : ""}" id="ag-card-${esc(c.id)}" role="listitem">
              <div class="ag-row-main">
                <div class="ag-row-ident">
                  <span class="live-ai-dot ${dotCls}" aria-hidden="true"></span>
                  <div class="ag-row-copy">
                    <div class="ag-row-title-line">
                      <span class="ag-row-name">${esc(c.shortLabel || c.label)}</span>
                      <span class="ag-row-kind">${esc(c.layer || "AI Tool")}</span>
                    </div>
                    <div class="ag-row-status${isBroken ? " is-bad" : ""}">${esc(statusText)}</div>
                  </div>
                </div>
                <div class="ag-row-controls">
                  ${primaryControlHTML}
                  ${
                    c.docked
                      ? `<button type="button" class="ag-details-btn" data-toggle-ag="${esc(c.id)}" aria-expanded="${isOpen ? "true" : "false"}">${isOpen ? "Hide details" : "Details"}</button>`
                      : ""
                  }
                </div>
              </div>
              ${
                c.docked && isOpen
                  ? `<div class="ag-row-drawer">
                      ${checksHTML}
                      <div class="ag-drawer-actions">
                        <button type="button" class="ghost-btn sm" data-test-ag="${esc(c.id)}"${testing ? " disabled" : ""}>${isTestingThis ? "Testing..." : "Test connection"}</button>
                        <button type="button" class="ghost-btn sm" data-viewas-ag="${esc(c.id)}">Preview memory as ${esc(c.shortLabel || c.label)}</button>
                        <button type="button" class="ghost-btn sm" data-grant-ag="${esc(c.id)}" data-grant-lbl="${esc(c.shortLabel || c.label)}">Project access...</button>
                        <button type="button" class="ghost-btn sm" data-wire-ag="${esc(c.id)}"${testing ? " disabled" : ""}>Rewrite config</button>
                      </div>
                    </div>`
                  : ""
              }
            </div>`;
          })
          .join("")}
      </div>`
    : `<div class="empty-quiet">No supported AI apps found on this computer yet.</div>`;

  const uninstalledHTML = uninstalled.length
    ? `<details class="ag-more-details">
        <summary class="ag-more-summary">
          <span>Supported AI tools not installed on this computer (${uninstalled.length})</span>
          <span class="ag-more-hint">Show list</span>
        </summary>
        <div class="ag-more-body">
          <div class="ag-uninstalled-list">
            ${uninstalled
              .map(
                (c) => `<div class="ag-uninstalled-item">
                  <span class="ag-uninstalled-name">${esc(c.shortLabel || c.label)}</span>
                  <span class="ag-uninstalled-kind">${esc(c.layer || "")}</span>
                </div>`
              )
              .join("")}
          </div>
          <div class="ag-more-foot">
            <span>Install any tool above, then scan again to connect it.</span>
            <button type="button" class="ghost-btn sm" id="ag-rescan-uninstalled"${testing ? " disabled" : ""}>Scan again</button>
          </div>
        </div>
      </details>`
    : "";

  const rawHealthChecks = Array.isArray(doc.checks) ? doc.checks : [];
  const unhealthyChecks = rawHealthChecks.filter((c) => c.status && c.status !== "green");
  const healthSummaryText = rawHealthChecks.length === 0 || unhealthyChecks.length === 0
    ? `All ${rawHealthChecks.length || "local"} engine checks healthy`
    : `${unhealthyChecks.length} local engine check(s) need attention`;
  const healthRowsHTML =
    rawHealthChecks
      .map(
        (c) =>
          `<div class="ag-health-row">
            <span class="ag-check-icon ${c.status === "green" ? "is-ok" : "is-bad"}">${c.status === "green" ? "✓" : "!"}</span>
            <span class="ag-health-name">${esc(c.name)}</span>
            <span class="ag-health-det">${esc(c.detail || "")}</span>
          </div>`
      )
      .join("") || `<div class="ag-drawer-note">Memory store, Rules engine, and local signing keys are healthy.</div>`;

  root.innerHTML = `
    <div class="ag-page-stack">
      <div class="ag-back-bar">
        <button id="ag-back" class="ag-back-link" type="button">← Back to Live</button>
      </div>

      <section class="card ag-main-card">
        <div class="ag-head">
          <div class="ag-head-copy">
            <h2 class="ag-title">Connected AI tools</h2>
            <p class="ag-subtitle">Apps on this computer that share your Memory and follow your Rules. <span class="ag-summary-count num">${esc(summaryParts.join(" · "))}</span></p>
          </div>
          <div class="ag-head-actions">
            ${
              needsBatchAction
                ? `<button id="ag-wire-all" class="primary-btn sm" type="button"${testing ? " disabled" : ""}>${esc(batchWireLabel)}</button>`
                : ""
            }
            <button id="ag-test-all" class="ghost-btn sm" type="button"${testing ? " disabled" : ""}>${testing ? "Testing..." : "Test all"}</button>
          </div>
        </div>

        ${rowsHTML}
        ${uninstalledHTML}
      </section>

      <details class="card ag-health-card"${unhealthyChecks.length > 0 ? " open" : ""}>
        <summary class="ag-health-summary">
          <div class="ag-health-lead">
            <span class="live-ai-dot ${unhealthyChecks.length > 0 ? "is-repair" : "is-verified"}" aria-hidden="true"></span>
            <span class="ag-health-title">Local engine health</span>
            <span class="ag-health-meta num">${esc(healthSummaryText)}</span>
          </div>
          <span class="ag-more-hint">Inspect</span>
        </summary>
        <div class="ag-health-list">${healthRowsHTML}</div>
      </details>
    </div>`;

  root.querySelector("#ag-back").onclick = () => switchTab("live");
  root.querySelector("#ag-test-all").onclick = () => {
    void runLiveConnectionProbe({ silent: false, onUpdate: () => renderAgentsView(root) });
  };
  const wireAllBtn = root.querySelector("#ag-wire-all");
  if (wireAllBtn) {
    wireAllBtn.onclick = () => {
      void repairAndTestConnection("", () => renderAgentsView(root));
    };
  }
  const rescanBtn = root.querySelector("#ag-rescan-uninstalled");
  if (rescanBtn) {
    rescanBtn.onclick = () => {
      void runLiveConnectionProbe({ silent: false, onUpdate: () => renderAgentsView(root) });
    };
  }
  root.querySelectorAll("[data-toggle-ag]").forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.toggleAg;
      if (expandedAgentIds.has(id)) expandedAgentIds.delete(id);
      else expandedAgentIds.add(id);
      renderAgentsView(root);
    };
  });
  root.querySelectorAll("[data-test-ag]").forEach((b) => {
    b.onclick = () => {
      expandedAgentIds.add(b.dataset.testAg);
      void runLiveConnectionProbe({ clientId: b.dataset.testAg, silent: false, onUpdate: () => renderAgentsView(root) });
    };
  });
  root.querySelectorAll("[data-viewas-ag]").forEach((b) => {
    b.onclick = () => switchTab("memory", { viewer: "agent", clientId: b.dataset.viewasAg });
  });
  root.querySelectorAll("[data-wire-ag]").forEach((b) => {
    b.onclick = () => {
      void repairAndTestConnection(b.dataset.wireAg, () => renderAgentsView(root));
    };
  });
  root.querySelectorAll("[data-grant-ag]").forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.grantAg;
      const cur = new Set((state.grants[id]?.spaces || []).filter((sp) => !isSyntheticTestSpace(sp)));
      openModal(
        `Project access · ${b.dataset.grantLbl}`,
        `<form id="grant-form" class="form-stack">
          <div class="section-sub">Leave all unchecked to allow every active project, or tick specific projects to restrict ${esc(b.dataset.grantLbl)}. Vault secrets stay hidden from all AI tools.</div>
          <div class="stack-list">${workingSpaces.map((s) => `<label class="todo-item"><input type="checkbox" class="gr-cb" value="${esc(s)}" ${cur.has(s) ? "checked" : ""}><span>${esc(s)}</span></label>`).join("")}</div>
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button class="ghost-btn sm" type="button" id="grant-cancel">Cancel</button>
            <button class="primary-btn sm" type="submit">Save access</button>
          </div>
        </form>`,
        (m) => {
          const cancelBtn = m.querySelector("#grant-cancel");
          if (cancelBtn) cancelBtn.onclick = closeModal;
          m.querySelector("#grant-form").onsubmit = async (ev) => {
            ev.preventDefault();
            const spaces = Array.from(m.querySelectorAll(".gr-cb:checked")).map((c) => c.value);
            await apiFetch("/api/memory/v1/dock/grants", { method: "POST", body: { clientId: id, spaces } });
            closeModal();
            showToast(`Updated project access for ${b.dataset.grantLbl}`);
            await refreshAll();
            renderAgentsView(root);
          };
        }
      );
    };
  });
}

async function renderSettingsView(root) {
  const pref = getThemePref();
  const disc = state.host.discipline || {};
  const freezeVal = Array.isArray(disc.freezePaths) ? disc.freezePaths.join(", ") : "";
  const online = state.judge.online || state.memory.online;
  const bak = await apiFetch("/api/judge/v1/ops/backup/status").catch(() => ({}));
  const bakSt = bak.status || bak || {};

  root.innerHTML = `
    <div class="card form-stack">
      <div class="section-head">
        <strong>Settings &amp; Brand Theme</strong>
        <button id="st-back" class="ghost-btn sm" type="button">← Live</button>
      </div>
      <div class="list-row">
        <div><strong>Appearance</strong><div class="section-sub">Unified Espresso &amp; Honey Dark (default) or Warm Parchment Light</div></div>
        <div class="seg-control">
          <button type="button" class="seg-btn ${pref === "dark" ? "active" : ""}" data-th="dark">Espresso Dark</button>
          <button type="button" class="seg-btn ${pref === "light" ? "active" : ""}" data-th="light">Warm Parchment</button>
          <button type="button" class="seg-btn ${pref === "auto" ? "active" : ""}" data-th="auto">System</button>
        </div>
      </div>
      <div class="list-row">
        <div><strong>Offline Mode</strong><div class="section-sub">Disable external Hub 32-byte Clock Anchoring</div></div>
        <button id="st-off" class="ghost-btn sm" type="button">${state.host.offline ? "Go Online" : "Go Offline"}</button>
      </div>
      <form id="st-frz" class="list-row">
        <div><strong>Freeze Edit Scopes</strong><div class="section-sub">Lock AI file edits to comma-separated folders</div></div>
        <div class="inline-form">
          <input id="st-frz-in" class="text-input mono" type="text" value="${esc(freezeVal)}" placeholder="internal/, cmd/">
          <button class="ghost-btn sm" type="submit">Save</button>
        </div>
      </form>
      <div class="list-row">
        <div><strong>Encrypted Local Backups</strong><div class="section-sub">${bakSt.totalBackups ? `${bakSt.totalBackups} saved · ${formatAge(bakSt.lastBackupAt)}` : "None yet"}</div></div>
        <button id="st-bak" class="ghost-btn sm" type="button">Backup Now</button>
      </div>
      <div class="list-row">
        <div><strong>Runtime</strong><div class="section-sub mono">v${esc(state.host.version || "")} · ${esc(state.host.network || "main")} · ${esc(state.host.dataDir || "")}</div></div>
        <button id="st-pwr" class="ghost-btn danger-subtle sm" type="button">${online ? "Stop Nektar" : "Start Nektar"}</button>
      </div>
    </div>`;

  root.querySelector("#st-back").onclick = () => switchTab("live");
  root.querySelectorAll("[data-th]").forEach((b) => {
    b.onclick = () => { applyTheme(b.dataset.th); renderSettingsView(root); };
  });
  root.querySelector("#st-off").onclick = async () => {
    try {
      const r = await apiFetch("/api/host/mode", { method: "POST", body: { mode: "Offline", arg: state.host.offline ? "online" : "offline" } });
      showToast(r.detail);
      refreshAll();
    } catch (e) { showToast(e.message, true); }
  };
  root.querySelector("#st-frz").onsubmit = async (ev) => {
    ev.preventDefault();
    const arg = root.querySelector("#st-frz-in").value.trim();
    try {
      await apiFetch("/api/host/mode", { method: "POST", body: { mode: arg ? "Freeze" : "Guardrail", arg } });
      showToast(arg ? `Frozen to ${arg}` : "Cleared freeze");
      refreshAll();
    } catch (e) { showToast(e.message, true); }
  };
  root.querySelector("#st-bak").onclick = async () => {
    try { await apiFetch("/api/judge/v1/ops/backup/now", { method: "POST", body: {} }); showToast("Encrypted backup saved"); renderSettingsView(root); }
    catch (e) { showToast(e.message, true); }
  };
  root.querySelector("#st-pwr").onclick = async () => {
    await apiFetch(online ? "/api/host/stop-engines" : "/api/host/start-engines", { method: "POST", body: {} });
    refreshAll();
  };
}
