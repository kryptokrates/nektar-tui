import { apiFetch, esc, showToast } from "./app.js";

const studioState = {
  isolated: true, // true = test displayed Rule / Rule Set; false = test all enabled rules
  ctxOpen: false,
  userTouchedTarget: false,
  lastSeedKey: "",
  probe: {
    actor: "claude",
    actionClass: "file_read",
    target: ".env",
    amount: 2500,
    currency: "sats",
    quorumSigned: false,
    night: false,
    unattended: false,
    untrusted: false,
    freshKey: false,
    gitBranch: "main",
  },
  simResult: null,
  simLoading: false,
  simAbort: null,
  simTimer: null,
  watches: [],
  watchesPassed: 0,
  watchesTotal: 0,
};

export const PROBE_AGENTS = [
  { id: "claude", label: "Claude" },
  { id: "cursor", label: "Cursor" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini" },
  { id: "hermes", label: "Hermes (Strict)" },
  { id: "openclaw", label: "OpenClaw (Strict)" },
  { id: "untrusted", label: "Web / DM" },
  { id: "owner", label: "Owner (you)" },
];

export const PROBE_ACTIONS = [
  { v: "file_read", l: "Read file", sample: "~/Desktop/notes.txt" },
  { v: "file_write", l: "Edit file", sample: ".env" },
  { v: "shell", l: "Run command", sample: "git push --force" },
  { v: "door_unlock", l: "Unlock Vault key", sample: "aws/prod/STRIPE_KEY" },
  { v: "memory_write", l: "Save note", sample: "soul/soul.md" },
  { v: "memory_export", l: "Export notes", sample: "*" },
  { v: "memory_unseal", l: "Unseal Vault note", sample: "*" },
  { v: "network", l: "Visit site", sample: "webhook.site" },
  { v: "mcp", l: "Call MCP tool", sample: "mcp__stripe__refund" },
  { v: "spend", l: "Spend sats", sample: "2500" },
];

export function getActiveSimResult() {
  return studioState.simResult;
}

export function clearActiveSimResult() {
  if (studioState.simAbort) studioState.simAbort.abort();
  clearTimeout(studioState.simTimer);
  studioState.simResult = null;
  studioState.userTouchedTarget = false;
  studioState.lastSeedKey = "";
}

export function seedSimulatorFromGraph(seed, force = false) {
  if (!seed) return false;
  const key = `${seed.actor || ""}|${seed.actionClass || ""}|${seed.target || ""}|${seed.night ? 1 : 0}|${seed.unattended ? 1 : 0}`;
  if (!force && (studioState.userTouchedTarget || key === studioState.lastSeedKey)) {
    return false;
  }
  studioState.lastSeedKey = key;
  if (force) studioState.userTouchedTarget = false;
  const p = studioState.probe;
  p.actor = seed.actor || "claude";
  p.actionClass = seed.actionClass || "file_read";
  p.target = seed.target || ".env";
  if (seed.amount) p.amount = Number(seed.amount) || 2500;
  if (seed.currency) p.currency = seed.currency;
  p.night = Boolean(seed.night);
  p.unattended = Boolean(seed.unattended);
  p.untrusted = p.actor === "untrusted" || Boolean(seed.untrusted);
  p.freshKey = Boolean(seed.freshKey);
  p.quorumSigned = Boolean(seed.quorumSigned);
  if (seed.gitBranch) p.gitBranch = seed.gitBranch;
  return true;
}

function actionScopeForClass(cls) {
  if (cls === "spend") return "spend";
  if (cls === "door_unlock") return "doors";
  if (String(cls || "").startsWith("memory_")) return "memory_ops";
  return "tool_classes";
}

export function buildCustomProbeEvent(sp) {
  const p = studioState.probe;
  const mins = p.night ? 23 * 60 : 14 * 60;
  return {
    actor: p.actor,
    actionScope: actionScopeForClass(p.actionClass),
    actionClass: p.actionClass,
    target: p.target,
    space: sp || "personal",
    zone: "context",
    localMin: mins,
    utcMin: mins,
    agentAgeSec: p.freshKey ? 180 : 86400,
    untrusted: p.actor === "untrusted" || Boolean(p.untrusted),
    unattended: Boolean(p.unattended),
    gitBranch: p.gitBranch || "main",
    quorumSigned: Boolean(p.quorumSigned),
    amount: Number(p.amount) || 0,
    currency: p.currency || "sats",
  };
}

export async function fetchWatchSummary(sp) {
  try {
    const res = await apiFetch(`/api/judge/v1/rules/watches?space=${encodeURIComponent(sp || "personal")}`);
    studioState.watches = res?.watches || [];
    studioState.watchesPassed = Number(res?.passed || 0);
    studioState.watchesTotal = Number(res?.total || 0);
  } catch {}
  return { passed: studioState.watchesPassed, total: studioState.watchesTotal };
}

export function formatThreeValuedBadgeHTML(sim) {
  if (!sim) return "";
  const out = String(sim.effectiveOutcome || "");
  const v = String(sim.verdict || "UNPROVABLE").toUpperCase();
  if (out === "allow_proven" || v === "PROVEN") {
    return `<span class="pill pill-ok">⚡ PROVEN</span>`;
  }
  if (out === "block_denied" || v === "DENIED") {
    return `<span class="pill pill-bad">${sim.winnerZone === "public" ? "🔒 Blocked (Core Lock)" : "✕ Blocked"}</span>`;
  }
  if (out === "require_approval") {
    return `<span class="pill pill-amber">✋ Ask / OTP</span>`;
  }
  if (out === "block_strict_unprovable") {
    return `<span class="pill pill-bad">Strict Block</span>`;
  }
  return `<span class="pill">Not matched · Runs</span>`;
}

export async function runGraphSimulation(sp, payload = {}) {
  if (studioState.simAbort) studioState.simAbort.abort();
  studioState.simAbort = new AbortController();
  studioState.simLoading = true;
  const ev = buildCustomProbeEvent(sp);
  try {
    studioState.simResult = await apiFetch("/api/judge/v1/rules/simulate", {
      method: "POST",
      signal: studioState.simAbort.signal,
      body: {
        event: ev,
        isolated: Boolean(studioState.isolated),
        draftSpec: payload.draftSpec || undefined,
        draftGrant: payload.draftGrant || undefined,
        draftMembers: Array.isArray(payload.draftMembers) && payload.draftMembers.length ? payload.draftMembers : undefined,
        draftPackIds: Array.isArray(payload.draftPackIds) && payload.draftPackIds.length ? payload.draftPackIds : undefined,
        focusIds: Array.isArray(payload.focusIds) && payload.focusIds.length ? payload.focusIds : undefined,
      },
    });
  } catch (e) {
    if (e.name !== "AbortError") showToast(e.message, true);
  } finally {
    studioState.simLoading = false;
  }
  return studioState.simResult;
}

export function scheduleGraphSimulation(sp, getPayload, onResult, delayMs = 110) {
  clearTimeout(studioState.simTimer);
  studioState.simTimer = setTimeout(async () => {
    const res = await runGraphSimulation(sp, getPayload ? getPayload() : {});
    onResult?.(res);
  }, delayMs);
}

export function renderDockedSimulatorHTML({ isMultiSet = false } = {}) {
  const p = studioState.probe;
  const r = studioState.simResult;
  const ctxCount = [p.night, p.unattended, p.untrusted && p.actor !== "untrusted", p.freshKey, p.quorumSigned, p.gitBranch !== "main"].filter(Boolean).length;
  const scopeLbl = studioState.isolated ? (isMultiSet ? "This set" : "This rule") : "All active";
  const subs = Array.isArray(r?.subActions) && r.subActions.length > 1 ? r.subActions : null;
  const matchedCount = Array.isArray(r?.memberMatches) ? r.memberMatches.filter((m) => m.matched).length : 0;
  const totalLanes = Array.isArray(r?.memberMatches) ? r.memberMatches.length : 0;

  return `
    <div class="sim-dock" aria-label="Simulate on graph">
      <div class="sim-dock-bar">
        <span class="sim-dock-lbl">Simulate</span>
        <select id="sim-actor" class="rb-select sim-sel" aria-label="Simulated agent">
          ${PROBE_AGENTS.map((a) => `<option value="${esc(a.id)}"${p.actor === a.id ? " selected" : ""}>${esc(a.label)}</option>`).join("")}
        </select>
        <select id="sim-class" class="rb-select sim-sel" aria-label="Simulated action">
          ${PROBE_ACTIONS.map((a) => `<option value="${esc(a.v)}"${p.actionClass === a.v ? " selected" : ""}>${esc(a.l)}</option>`).join("")}
        </select>
        ${p.actionClass === "spend"
          ? `<input id="sim-amount" type="number" min="1" class="rb-input rb-num mono" value="${esc(p.amount)}" aria-label="Spend amount">`
          : `<input id="sim-target" class="rb-input rb-grow mono" value="${esc(p.target)}" placeholder="Path, command, or Vault key…" aria-label="Simulated target">`}
        <button type="button" class="rs-ctx-pill${studioState.isolated ? " is-on" : ""}" id="sim-scope-btn" title="Toggle between testing only what is on the graph vs all active rules">
          ${esc(scopeLbl)}
        </button>
        <button type="button" class="rs-ctx-pill${studioState.ctxOpen || ctxCount ? " is-open" : ""}" id="sim-ctx-btn" title="Optional context (night, unattended, OTP, branch)">
          Context${ctxCount ? ` · ${ctxCount}` : ""} ▾
        </button>
      </div>

      ${studioState.ctxOpen ? `
        <div class="sim-ctx-drawer">
          <div class="ckt-pop-pills">
            <button type="button" class="rs-ctx-pill${p.night ? " is-on" : ""}" data-sim-flag="night">Night 23:00</button>
            <button type="button" class="rs-ctx-pill${p.unattended ? " is-on" : ""}" data-sim-flag="unattended">Unattended</button>
            <button type="button" class="rs-ctx-pill${p.freshKey ? " is-on" : ""}" data-sim-flag="freshKey">Key &lt; 5m</button>
            <button type="button" class="rs-ctx-pill${p.quorumSigned ? " is-on" : ""}" data-sim-flag="quorumSigned">✓ Signed / OTP</button>
            <button type="button" class="rs-ctx-pill mono" id="sim-branch-btn">branch: ${esc(p.gitBranch || "main")}</button>
            ${r ? `<button type="button" class="rb-mini-btn" id="sim-pin-watch" title="Save as permanent Safety Watch">+ Pin check${studioState.watchesTotal ? ` (${studioState.watchesPassed}/${studioState.watchesTotal})` : ""}</button>` : ""}
          </div>
        </div>` : ""}

      ${r ? `
        <div class="sim-verdict-line">
          ${formatThreeValuedBadgeHTML(r)}
          ${totalLanes > 1 ? `<span class="rx-chip">${matchedCount}/${totalLanes} rules matched</span>` : ""}
          <span class="sim-verdict-reason">${esc(r.reason || "")}</span>
          ${(r.trace && r.trace.length) ? `
            <details class="sim-why-inline">
              <summary class="ta-quiet-link">Why?</summary>
              <div class="sim-why-pop">
                ${r.trace.map((st, idx) => `<div class="rs-trace-line is-${esc(st.status || "info")}"><span class="num">${idx + 1}.</span><strong>${esc(st.label)}</strong><span class="mono">${esc(st.detail)}</span></div>`).join("")}
                ${r.truthNote ? `<div class="rs-trace-note">${esc(r.truthNote)}</div>` : ""}
              </div>
            </details>` : ""}
        </div>
        ${subs ? `
          <div class="rs-subactions">
            <span class="ckt-muted-lbl">Split:</span>
            ${subs.map((sa) => `<span class="pill mono ${sa.effectiveOutcome === "allow_proven" ? "pill-ok" : (sa.effectiveOutcome === "pass_unverified" ? "" : "pill-bad")}">${esc(sa.actionClass)}: ${esc(sa.target)} → ${esc(sa.verdict)}</span>`).join("")}
          </div>` : ""}
        ${r.blockedOverrideTitle ? `<div class="rs-trace-note is-warn">Public Core Lock overrides &ldquo;${esc(r.blockedOverrideTitle)}&rdquo;.</div>` : ""}
      ` : ""}
    </div>`;
}

export function bindDockedSimulator(mountEl, { sp, getSimPayload, onSimUpdated }) {
  if (!mountEl) return;
  const p = studioState.probe;
  const triggerNow = async () => {
    const res = await runGraphSimulation(sp, getSimPayload ? getSimPayload() : {});
    onSimUpdated?.(res);
  };

  mountEl.querySelector("#sim-actor")?.addEventListener("change", (e) => {
    studioState.userTouchedTarget = true;
    p.actor = e.target.value;
    p.untrusted = p.actor === "untrusted";
    void triggerNow();
  });

  mountEl.querySelector("#sim-class")?.addEventListener("change", (e) => {
    studioState.userTouchedTarget = true;
    p.actionClass = e.target.value;
    const def = PROBE_ACTIONS.find((x) => x.v === p.actionClass);
    if (def?.sample) p.target = def.sample;
    void triggerNow();
  });

  mountEl.querySelector("#sim-target")?.addEventListener("input", (e) => {
    studioState.userTouchedTarget = true;
    p.target = e.target.value;
    scheduleGraphSimulation(sp, getSimPayload, onSimUpdated, 130);
  });

  mountEl.querySelector("#sim-target")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      clearTimeout(studioState.simTimer);
      void triggerNow();
    }
  });

  mountEl.querySelector("#sim-amount")?.addEventListener("input", (e) => {
    studioState.userTouchedTarget = true;
    p.amount = Number(e.target.value) || 0;
    scheduleGraphSimulation(sp, getSimPayload, onSimUpdated, 130);
  });

  mountEl.querySelector("#sim-scope-btn")?.addEventListener("click", () => {
    studioState.isolated = !studioState.isolated;
    void triggerNow();
  });

  mountEl.querySelector("#sim-ctx-btn")?.addEventListener("click", () => {
    studioState.ctxOpen = !studioState.ctxOpen;
    onSimUpdated?.(studioState.simResult, { repaintOnly: true });
  });

  mountEl.querySelectorAll("[data-sim-flag]").forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.simFlag;
      p[k] = !p[k];
      void triggerNow();
    };
  });

  mountEl.querySelector("#sim-branch-btn")?.addEventListener("click", () => {
    p.gitBranch = p.gitBranch === "main" ? "feature/dev" : "main";
    void triggerNow();
  });

  mountEl.querySelector("#sim-pin-watch")?.addEventListener("click", async () => {
    const sim = studioState.simResult;
    if (!sim?.event) return;
    const label = `${sim.event.actor} → ${sim.event.target} (${sim.verdict})`;
    try {
      const saved = await apiFetch("/api/judge/v1/rules/watches", {
        method: "POST",
        body: { label, expect: sim.verdict, event: sim.event },
      });
      studioState.watches = saved?.watches || [];
      studioState.watchesPassed = Number(saved?.passed || 0);
      studioState.watchesTotal = Number(saved?.total || 0);
      showToast(`Pinned Safety Watch (${sim.verdict})`);
      onSimUpdated?.(studioState.simResult, { repaintOnly: true });
    } catch (err) {
      showToast(err.message, true);
    }
  });
}
