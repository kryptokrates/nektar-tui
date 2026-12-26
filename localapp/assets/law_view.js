import {
  state,
  esc,
  apiFetch,
  showToast,
  openModal,
  closeModal,
  refreshAll,
} from "./app.js";
import {
  renderInteractiveCircuit,
  mountPendingDraftsBanner,
  loadSpecIntoBuilder,
  loadRuleItemIntoBuilder,
  loadRuleSetIntoBuilder,
  resetBuilderSpec,
  startFreshRuleSetInBuilder,
  buildDraftSpecFromGateEvent,
  getBuilderHeaderInfo,
  setBuilderCustomName,
} from "./rule_builder.js";
import {
  fetchWatchSummary,
  getActiveSimResult,
  clearActiveSimResult,
} from "./rules_studio.js";
import {
  getVerifiedConnections,
  getNeedsRepairConnections,
  runLiveConnectionProbe,
  repairAndTestConnection,
} from "./connections.js";

const lawState = {
  initialized: false,
  mountedSpace: "",
  lastDataSig: "",
  lastDraftsSig: "",
  lastConnSig: "",
  selectedId: "", // "" (new draft) | "set:<id>" | "<item.id>"
  searchQuery: "",
  moreMenuOpen: false,
  taInput: "",
  taResult: null,
  taAbort: null,
  taDebounceTimer: null,
  taUpgrading: false,
  agentPopoverOpen: false,
  authorInv: null,
  authorInvLoading: false,
  cachedItems: [],
  cachedRuleSets: [],
  gwAgents: [],
};

// Exported template catalog preserved for cross-view & bridge_test.go compatibility.
export const RULE_TEMPLATES = [
  { id: "forbid_write", group: "Markdown & Files", label: "Protect file or folder from edits", short: "Edit", placeholder: "e.g. soul.md  or  journal/", testTool: "file_write", samplePrefix: "" },
  { id: "forbid_read", group: "Markdown & Files", label: "Block reading sensitive files", short: "Read", placeholder: "e.g. .env  or  .ssh/", testTool: "file_read", samplePrefix: "" },
  { id: "forbid_delete", group: "Markdown & Files", label: "Block deleting files or folders", short: "Delete", placeholder: "e.g. notes/  or  backups/", testTool: "delete", samplePrefix: "" },
  { id: "forbid_cmd", group: "Commands", label: "Block shell command", short: "Run", placeholder: "e.g. rm -rf  or  ls", testTool: "shell", samplePrefix: "" },
  { id: "forbid_network", group: "Web & Tools", label: "Block website or domain", short: "Visit", placeholder: "e.g. webhook.site", testTool: "network", samplePrefix: "https://" },
  { id: "forbid_mcp", group: "Web & Tools", label: "Block external AI tool (MCP)", short: "Tool", placeholder: "e.g. mcp__stripe__", testTool: "mcp", samplePrefix: "" },
  { id: "forbid_door", group: "Secrets & Notes", label: "Lock a Vault subpath or key", short: "Vault", placeholder: "e.g. aws/prod/* or STRIPE_LIVE", testTool: "door", samplePrefix: "" },
  { id: "forbid_untrusted_memory", group: "Secrets & Notes", label: "Restrict untrusted bots & exports", short: "Bot access", placeholder: "Optional note filter", testTool: "memory_export", samplePrefix: "", hasMemoryPolicySelect: true },
];

export function renderTemplateSelectOptions(includeAutoAndMangle = false) {
  const groups = new Map();
  for (const t of RULE_TEMPLATES) {
    if (!groups.has(t.group)) groups.set(t.group, []);
    groups.get(t.group).push(t);
  }
  const parts = [];
  if (includeAutoAndMangle) parts.push(`<option value="auto">Auto-detect from note</option>`);
  for (const [grp, items] of groups.entries()) {
    parts.push(`<optgroup label="${esc(grp)}">${items.map((t) => `<option value="${esc(t.id)}">${esc(t.label)}</option>`).join("")}</optgroup>`);
  }
  if (includeAutoAndMangle) parts.push(`<optgroup label="Advanced"><option value="mangle">Custom rule clause</option></optgroup>`);
  return parts.join("");
}

function friendlyAgentName(a) {
  if (!a) return "All agents";
  const s = String(a).trim();
  if (!s || s.toLowerCase() === "all agents" || s.toLowerCase() === "all") return "All agents";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function slugifyFilePart(raw) {
  let out = "";
  let prevDash = false;
  for (const ch of String(raw || "")) {
    const code = ch.charCodeAt(0);
    const ok = (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || ch === "_" || ch === "-";
    if (ok) { out += ch; prevDash = false; }
    else if (!prevDash && out.length > 0) { out += "-"; prevDash = true; }
  }
  return out || "personal";
}

function computeRulesDataSignature(sp, items, ruleSets) {
  const iSig = (items || []).map((it) => `${it.id}:${it.enabled ? 1 : 0}:${it.title || ""}:${it.ruleSet || ""}:${it.ruleSetId || ""}:${it.triggerCount || 0}`).join("|");
  const sSig = (ruleSets || []).map((rs) => `${rs.id}:${rs.enabled ? 1 : 0}:${rs.name || ""}:${rs.activeCount || 0}/${rs.totalCount || 0}`).join("|");
  return `${sp}##${sSig}##${iSig}`;
}

function renderBackdropHTML(raw, highlights) {
  if (!raw) return "";
  const chars = Array.from(raw);
  const spans = Array.isArray(highlights) ? highlights : [];
  if (!spans.length) return esc(raw);
  let out = "";
  let pos = 0;
  for (const sp of spans) {
    const st = Math.max(pos, Math.min(chars.length, Number(sp.start) || 0));
    const en = Math.max(st, Math.min(chars.length, Number(sp.end) || 0));
    if (st > pos) out += esc(chars.slice(pos, st).join(""));
    if (en > st) {
      const role = sp.role === "who" ? "who" : sp.role === "where" ? "where" : sp.role === "cond" ? "cond" : "what";
      out += `<mark class="ta-hl is-${role}">${esc(chars.slice(st, en).join(""))}</mark>`;
    }
    pos = en;
  }
  if (pos < chars.length) out += esc(chars.slice(pos).join(""));
  return out;
}

function extractSpecFromTypeaheadCard(card, sp) {
  if (!card) return null;
  const src = String(card.ilangSource || "");
  for (const line of src.split("\n")) {
    const trim = line.trim();
    if (trim.startsWith("# @universal_spec_json:")) {
      try {
        const parsed = JSON.parse(trim.slice("# @universal_spec_json:".length));
        if (parsed && parsed.isRule) return parsed;
      } catch {}
    }
  }
  const agRaw = String(card.agent || "").trim().toLowerCase();
  const isUntrusted = agRaw === "untrusted_channels" || agRaw.includes("untrusted");
  const agents = (!isUntrusted && agRaw && agRaw !== "all agents" && agRaw !== "all")
    ? agRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  const tk = String(card.templateKind || "").toLowerCase();
  let actionScope = "tool_classes";
  let classes = ["shell"];
  if (tk === "all_agent_tools") { actionScope = "all_agent_tools"; classes = []; }
  else if (tk === "spend" || tk === "spend_limit") { actionScope = "spend"; classes = []; }
  else if (tk === "doors" || tk === "forbid_door") { actionScope = "doors"; classes = []; }
  else if (tk === "memory_ops" || tk === "forbid_untrusted_memory") { actionScope = "memory_ops"; classes = ["memory_export"]; }
  else if (tk === "forbid_write") classes = ["file_write", "file_delete"];
  else if (tk === "forbid_read") classes = ["file_read"];
  else if (tk === "forbid_delete") classes = ["file_delete"];
  else if (tk === "forbid_network") classes = ["network"];
  else if (tk === "forbid_mcp") classes = ["mcp"];
  else if (Array.isArray(card.targets) && card.targets[0]?.kind) {
    const k = card.targets[0].kind;
    if (k === "door" || k === "door_unlock") { actionScope = "doors"; classes = []; }
    else if (String(k).startsWith("memory_")) { actionScope = "memory_ops"; classes = [k]; }
    else if (k !== "all_agent_tools" && k !== "spend") classes = [k];
  }
  const rawTargets = (card.targets || []).filter((t) => t.enabled !== false && t.target);
  const targets = (actionScope === "all_agent_tools" || actionScope === "spend")
    ? []
    : (rawTargets.length
      ? rawTargets.map((t) => ({
        match: t.target === "*" ? "wildcard" : (String(t.target).endsWith("/*") ? "prefix" : "contains"),
        pattern: t.target,
        exclusions: Array.isArray(t.exclusions) ? t.exclusions : [],
      }))
      : [{ match: "wildcard", pattern: "*", exclusions: [] }]);
  return {
    effect: src.includes("# @requires_approval:true") ? "require_approval" : (src.includes("effect:allow") ? "allow" : "deny"),
    isRule: true,
    zone: card.zone === "public" ? "public" : "context",
    space: card.scope === "space" ? (card.space || sp || "") : "",
    title: card.title || "",
    subjectScope: isUntrusted ? "untrusted_channels" : (agents.length ? "agent" : "all_agents"),
    agents,
    actionScope,
    classes,
    targets,
    limitAmount: Number(card.limitAmount) || 0,
    currency: String(card.currency || (actionScope === "spend" ? "sats" : "")).toLowerCase(),
    conditionGroups: [],
  };
}

/* ---------------- RIGHT PANE: RULES & RULE SETS SWITCHBOARD ---------------- */

function renderSwitchToggleHTML(attrs, checked, disabled = false, title = "") {
  return `
    <button type="button" class="rx-switch${checked ? " is-on" : ""}" role="switch" aria-checked="${checked ? "true" : "false"}" ${attrs}${disabled ? " disabled" : ""}${title ? ` title="${esc(title)}"` : ""}>
      <span class="rx-switch-knob"></span>
    </button>`;
}

function matchesSearch(textFields, q) {
  if (!q) return true;
  const needle = q.toLowerCase();
  return textFields.some((f) => String(f || "").toLowerCase().includes(needle));
}

function resolveSetMemberItems(rs, allItems) {
  const rsLow = String(rs.name || "").trim().toLowerCase();
  return (allItems || []).filter(
    (it) =>
      it.source !== "pack" &&
      ((rs.id && !rs.id.startsWith("implicit:") && it.ruleSetId === rs.id) ||
        (rs.ruleIds || []).includes(it.id) ||
        (rs.ruleIds || []).includes(it.customRuleId) ||
        (rsLow && String(it.ruleSet || "").trim().toLowerCase() === rsLow))
  );
}

function renderRightPaneHTML(allItems, ruleSets, sim) {
  const q = lawState.searchQuery.trim();
  const claimedItemIds = new Set();
  const setEntries = (ruleSets || []).map((rs) => {
    const members = resolveSetMemberItems(rs, allItems);
    for (const m of members) claimedItemIds.add(m.id);
    return { rs, members };
  });

  const visibleSets = setEntries.filter(({ rs, members }) =>
    matchesSearch([rs.name, rs.summary, ...members.map((m) => m.title || m.what)], q)
  );
  const standaloneRules = (allItems || []).filter(
    (it) => it.source !== "pack" && !claimedItemIds.has(it.id) && matchesSearch([it.title, it.what, it.who, it.sentence], q)
  );
  const presetPacks = (allItems || []).filter(
    (it) => it.source === "pack" && matchesSearch([it.title, it.sentence], q)
  );

  const totalEntries = (ruleSets || []).length + (allItems || []).length;
  const activeCount = (allItems || []).filter((it) => it.enabled).length;

  return `
    <div class="rx-pane-top">
      <div class="rx-pane-title-row">
        <div class="rx-title-left">
          <h2 class="rx-heading">Rules &amp; Sets</h2>
          <span class="rx-count-pill">${activeCount} on</span>
        </div>
        <div class="rx-head-actions">
          <button type="button" class="primary-btn xs" id="law-new-btn" title="Create a new rule on the graph">+ Rule</button>
          <button type="button" class="ghost-btn xs" id="law-new-set-btn" title="Create a multi-rule Rule Set on the graph">+ Set</button>
          <div class="rx-more-wrap">
            <button type="button" class="ghost-btn xs" id="law-more-btn" aria-label="Import or export rules" title="Import or export rules">⋯</button>
            ${lawState.moreMenuOpen ? `
              <div class="rx-more-menu" role="menu">
                <button type="button" class="rx-more-item" id="rx-import-btn" role="menuitem">Import JSON / text…</button>
                <button type="button" class="rx-more-item" id="rx-export-btn" role="menuitem">Export JSON…</button>
              </div>` : ""}
          </div>
        </div>
      </div>
      ${(totalEntries > 6 || q) ? `
        <input id="rx-search-in" class="rb-input rx-search-in" type="search" value="${esc(q)}" placeholder="Filter rules &amp; Rule Sets…">` : ""}
    </div>

    <div class="rx-list" id="rx-list">
      <div class="rx-layer-group">
        <div class="rx-layer-head"><span class="rx-layer-title">Rule Sets (${visibleSets.length})</span></div>
        ${visibleSets.length ? visibleSets.map(({ rs, members }) => {
          const selKey = `set:${rs.id}`;
          const isSel = lawState.selectedId === selKey;
          const isSimHit = Boolean(sim && ((sim.winnerRuleSetId && sim.winnerRuleSetId === rs.id) || (sim.winnerRuleSet && sim.winnerRuleSet === rs.name)));
          return `
            <div class="rx-set-group${isSel ? " is-selected" : ""}${isSimHit ? " is-sim-hit" : ""}${!rs.enabled ? " is-off" : ""}">
              <div class="rx-clean-row is-set-head" data-pick-set="${esc(rs.id)}">
                <div class="rx-clean-main">
                  <div class="rx-clean-title-line">
                    <strong class="rx-title">${esc(rs.name)}</strong>
                    <span class="rx-chip">${members.length || rs.totalCount || 0} rules</span>
                  </div>
                  <div class="rx-clean-sub">${esc(rs.summary)}</div>
                </div>
                ${renderSwitchToggleHTML(`data-rset-toggle="${esc(rs.id)}" data-cur="${rs.enabled ? "1" : "0"}"`, rs.enabled, false, rs.enabled ? "Pause Rule Set" : "Enable Rule Set")}
              </div>
              ${members.length ? `
                <div class="rx-set-members">
                  ${members.map((m) => {
                    const mSel = lawState.selectedId === m.id;
                    const mLocked = Boolean(m.locked || m.zone === "public");
                    return `
                      <div class="rx-set-member-row${mSel ? " is-selected" : ""}${!m.enabled ? " is-off" : ""}" data-pick-rule="${esc(m.id)}" title="Click to inspect single rule, or click set title above to view full Rule Set graph">
                        <span class="rx-member-dot ${m.enabled ? "is-on" : ""}"></span>
                        <span class="rx-member-lbl">${esc(m.title || m.what)}</span>
                        ${mLocked
                          ? `<span class="rx-lock-pill" title="Permanent Public Core Lock">🔒</span>`
                          : renderSwitchToggleHTML(`data-toggle-rule="${esc(m.customRuleId || m.id)}" data-cur="${m.enabled ? "1" : "0"}"`, m.enabled, !m.toggleable, m.enabled ? "Pause rule" : "Enable rule")}
                      </div>`;
                  }).join("")}
                </div>` : ""}
            </div>`;
        }).join("") : `<div class="rx-empty-inline">No Rule Sets yet — click <strong>+ Set</strong> above or <strong>+ Add rule</strong> on the graph.</div>`}
      </div>

      <div class="rx-layer-group">
        <div class="rx-layer-head"><span class="rx-layer-title">Individual Rules (${standaloneRules.length})</span></div>
        ${standaloneRules.length ? standaloneRules.map((it) => {
          const isSel = lawState.selectedId === it.id;
          const isSimHit = Boolean(sim && (sim.winnerRuleId === it.id || (it.customRuleId && sim.winnerRuleId === it.customRuleId)));
          const isLocked = Boolean(it.locked || (it.zone === "public" && it.source !== "pack"));
          const subParts = [];
          if (it.who && it.who.toLowerCase() !== "all agents") subParts.push(it.who);
          if (it.effect === "allow_proven") subParts.push("⚡ Proven Grant");
          else if (it.effect === "allow") subParts.push("Allow exception");
          else if (it.effect === "require_approval") subParts.push("Ask / OTP");
          if (it.scope === "space" && it.where && it.where.toLowerCase() !== "all spaces") subParts.push(it.where);
          return `
            <div class="rx-clean-row${isSel ? " is-selected" : ""}${isSimHit ? " is-sim-hit" : ""}${!it.enabled ? " is-off" : ""}" data-pick-rule="${esc(it.id)}">
              <div class="rx-clean-main">
                <div class="rx-clean-title-line">
                  <strong class="rx-title">${esc(it.title || it.what)}</strong>
                </div>
                ${subParts.length ? `<div class="rx-clean-sub">${esc(subParts.join(" · "))}</div>` : ""}
              </div>
              ${isLocked
                ? `<span class="rx-lock-pill" title="Permanent Public Core Lock">🔒</span>`
                : renderSwitchToggleHTML(`data-toggle-rule="${esc(it.customRuleId || it.id)}" data-cur="${it.enabled ? "1" : "0"}"`, it.enabled, !it.toggleable, it.enabled ? "Pause rule" : "Enable rule")}
            </div>`;
        }).join("") : `<div class="rx-empty-inline">No standalone rules — click <strong>+ Rule</strong> to add one.</div>`}
      </div>

      ${presetPacks.length ? `
        <div class="rx-layer-group">
          <div class="rx-layer-head"><span class="rx-layer-title">Built-in Presets (${presetPacks.length})</span></div>
          ${presetPacks.map((it) => {
            const isSel = lawState.selectedId === it.id;
            const simId = `pack_${it.packId}`;
            const isSimHit = Boolean(sim && (sim.winnerRuleId === simId || sim.winnerRuleId === it.id));
            return `
              <div class="rx-clean-row${isSel ? " is-selected" : ""}${isSimHit ? " is-sim-hit" : ""}${!it.enabled ? " is-off" : ""}" data-pick-rule="${esc(it.id)}">
                <div class="rx-clean-main">
                  <div class="rx-clean-title-line">
                    <strong class="rx-title">${esc(it.title)}</strong>
                  </div>
                  <div class="rx-clean-sub">${esc(it.sentence)}</div>
                </div>
                ${renderSwitchToggleHTML(`data-arm-pack="${esc(it.packId)}"`, it.enabled, false, it.enabled ? "Turn off preset" : "Turn on preset")}
              </div>`;
          }).join("")}
        </div>` : ""}
    </div>`;
}

/* ---------------- CENTER STAGE SCAFFOLD (PERSISTENT — NEVER TORN DOWN ON UPDATES) ---------------- */

function renderCenterTopAndInputHTML() {
  const hdr = getBuilderHeaderInfo();
  const hasInputText = Boolean(String(lawState.taInput || "").trim());

  return `
    <div class="law-stage-top">
      <div class="law-title-group">
        ${hdr.isReadOnlyPack
          ? `<h2 class="law-ro-title" id="law-ro-title">${esc(hdr.autoName)}</h2>`
          : `<input id="law-title-in" class="law-inline-title" type="text" value="${esc(hdr.customName)}" placeholder="${esc(hdr.autoName)}" aria-label="Optional rule or Rule Set name" title="Auto-named by default — click to give a custom name">`}
        <span class="rx-count-pill" id="law-mode-pill">${esc(hdr.subtitle)}</span>
      </div>
      <div class="law-stage-top-right">
        ${lawState.selectedId ? `<button type="button" class="ghost-btn xs" id="law-reset-new-btn">+ New rule</button>` : ""}
        <span id="ta-backends-mount" class="ta-backends-mount"></span>
      </div>
    </div>

    ${!hdr.isReadOnlyPack ? `
      <div class="ta-input-row">
        <div class="ta-editor-wrap ta-composer-box">
          <div class="ta-input-inner">
            <div id="ta-backdrop" class="ta-backdrop" aria-hidden="true">${renderBackdropHTML(lawState.taInput, lawState.taResult?.highlights)}</div>
            <input id="ta-input" class="ta-input" type="text" autocomplete="off" spellcheck="false" value="${esc(lawState.taInput)}" placeholder="Describe in plain English (e.g. no agent accesses files in Desktop), or click the steps below…">
          </div>
          <div class="ta-inline-controls">
            <button id="ta-clear-btn" class="rb-icon-x${hasInputText ? "" : " hidden"}" type="button" title="Clear" aria-label="Clear">×</button>
            <span id="ta-draft-cli-mount"></span>
          </div>
        </div>
      </div>` : ""}`;
}

function ensureUnifiedScaffold(root) {
  let grid = root.querySelector(".law-unified-grid");
  if (!grid) {
    root.innerHTML = `
      <div class="law-unified-grid">
        <div id="law-center-mount">
          <section class="stage ta-stage law-center-stage" id="ta-stage" aria-label="Rule Graph Builder and Simulator">
            <div id="law-head-mount"></div>
            <div id="rb-drafts-mount"></div>
            <div id="rb-builder-mount"></div>
          </section>
        </div>
        <aside class="card law-right-pane" id="law-right-mount" aria-label="Rules and Rule Sets"></aside>
      </div>`;
    grid = root.querySelector(".law-unified-grid");
  }
  return grid;
}

function refreshCenterHeadControls(root, sp) {
  const headMount = root.querySelector("#law-head-mount");
  if (!headMount) return;
  headMount.innerHTML = renderCenterTopAndInputHTML();
  renderAuthorBackendsChip(root, sp, lawState.gwAgents);
  renderPrimaryDraftButton(root, sp, lawState.gwAgents);
  bindCenterHeaderAndTypeahead(root, sp, lawState.gwAgents);
}

/* ---------------- MAIN ENTRYPOINT (ZERO BACKGROUND FLASH / ZERO LOOP) ---------------- */

export async function renderLawView(opts = {}) {
  const root = document.getElementById("view-law");
  if (!root) return;
  const sp = state.activeSpace || "personal";
  const incomingOpts = opts && Object.keys(opts).length ? opts : (state.lawOpts || {});
  const hasDeepLink = Boolean(incomingOpts.draftEvent || incomingOpts.draftVaultTarget);
  const isBackground = Boolean(incomingOpts.background) && !hasDeepLink && Boolean(root.querySelector(".law-unified-grid")) && lawState.mountedSpace === sp;

  // Background SSE / timer / connection-probe tick: NEVER rebuild center graph or trigger POSTs!
  if (isBackground) {
    const bgItems = Array.isArray(state.ruleOverview) ? state.ruleOverview : lawState.cachedItems;
    const bgSets = Array.isArray(state.ruleSets) ? state.ruleSets : lawState.cachedRuleSets;
    const nextSig = computeRulesDataSignature(sp, bgItems, bgSets);
    const connSig = getVerifiedConnections().map((c) => `${c.id}:${c.liveVerified ? 1 : 0}`).join("|");
    if (nextSig !== lawState.lastDataSig) {
      lawState.lastDataSig = nextSig;
      lawState.cachedItems = bgItems;
      lawState.cachedRuleSets = bgSets;
      repaintRightPaneOnly(root, sp);
    }
    if (connSig !== lawState.lastConnSig) {
      lawState.lastConnSig = connSig;
      renderAuthorBackendsChip(root, sp, lawState.gwAgents);
      renderPrimaryDraftButton(root, sp, lawState.gwAgents);
    }
    const draftsSig = (state.ruleDrafts || []).map((d) => `${d.id}:${d.status}`).join("|");
    if (draftsSig !== lawState.lastDraftsSig) {
      lawState.lastDraftsSig = draftsSig;
      void mountPendingDraftsBanner(root.querySelector("#rb-drafts-mount"), true);
    }
    return;
  }

  // Consume cross-tab deep-links (Live Hub "Rule" or Vault "Gate aws/prod/* in Rules")
  if (hasDeepLink) {
    state.lawOpts = {};
    clearActiveSimResult();
    lawState.selectedId = "";
    lawState.taInput = "";
    lawState.taResult = null;
    lawState.initialized = true;
    if (incomingOpts.draftEvent) {
      loadSpecIntoBuilder(buildDraftSpecFromGateEvent(incomingOpts.draftEvent, "deny", "context"), true, "");
    } else if (incomingOpts.draftVaultTarget) {
      const pat = String(incomingOpts.draftVaultTarget.pattern || "*");
      loadSpecIntoBuilder({
        effect: "require_approval",
        isRule: true,
        zone: "context",
        space: String(incomingOpts.draftVaultTarget.space || ""),
        title: "",
        subjectScope: "all_agents",
        agents: [],
        actionScope: "doors",
        classes: [],
        targets: [{ match: pat === "*" ? "wildcard" : (pat.endsWith("/*") ? "prefix" : "exact"), pattern: pat, exclusions: [] }],
        limitAmount: 0,
        currency: "",
        conditionGroups: [],
      }, true, "");
    }
  }

  // Reuse fresh overview from state if refreshAll() already populated it for this space, otherwise fetch once.
  let allItems = Array.isArray(state.ruleOverview) && lawState.mountedSpace === sp ? state.ruleOverview : null;
  let ruleSets = Array.isArray(state.ruleSets) && lawState.mountedSpace === sp ? state.ruleSets : null;

  if (!allItems || !ruleSets) {
    const [overviewRes, gwRes] = await Promise.all([
      apiFetch(`/api/judge/v1/rules/overview?space=${encodeURIComponent(sp)}`).catch(async () => {
        const cr = await apiFetch(`/api/judge/v1/ilang/custom-rules?shard=${encodeURIComponent(sp)}`).catch(() => ({ rules: [] }));
        const setsRes = await apiFetch(`/api/judge/v1/rules/sets?space=${encodeURIComponent(sp)}`).catch(() => ({ ruleSets: [] }));
        return {
          items: (cr.rules || []).filter((r) => !r.revoked).map((r) => ({
            id: r.ruleId, source: "custom", customRuleId: r.ruleId, title: r.targetPattern || "Custom rule",
            sentence: r.plainSummary || "", who: friendlyAgentName(r.agent), what: r.targetPattern || "Rule",
            where: r.scope === "space" ? r.targetShard : "All spaces", scope: r.scope || "system",
            hopCount: 1, enabled: !r.paused, toggleable: true, removable: true, lanes: [],
          })),
          ruleSets: setsRes.ruleSets || [],
        };
      }),
      apiFetch(`/api/host/glass-wall?space=${encodeURIComponent(sp)}`).catch(() => ({ agents: [] })),
      fetchWatchSummary(sp),
    ]);
    allItems = overviewRes.items || [];
    ruleSets = overviewRes.ruleSets || [];
    lawState.gwAgents = gwRes.agents || [];
  }

  lawState.mountedSpace = sp;
  lawState.cachedItems = allItems;
  lawState.cachedRuleSets = ruleSets;
  lawState.lastDataSig = computeRulesDataSignature(sp, allItems, ruleSets);
  lawState.lastConnSig = getVerifiedConnections().map((c) => `${c.id}:${c.liveVerified ? 1 : 0}`).join("|");

  if (!lawState.initialized) {
    lawState.initialized = true;
    if (ruleSets.length > 0) {
      lawState.selectedId = `set:${ruleSets[0].id}`;
      loadRuleSetIntoBuilder(ruleSets[0], allItems, sp);
    } else {
      const firstCustom = allItems.find((it) => it.source !== "pack");
      if (firstCustom) {
        lawState.selectedId = firstCustom.id;
        loadRuleItemIntoBuilder(firstCustom, sp);
      } else {
        resetBuilderSpec({ openGuide: true });
      }
    }
  }

  ensureUnifiedScaffold(root);
  refreshCenterHeadControls(root, sp);
  repaintRightPaneOnly(root, sp);
  void mountPendingDraftsBanner(root.querySelector("#rb-drafts-mount"), false);
  void ensureAuthorBackends(root, sp, lawState.gwAgents, false);
  mountUnifiedGraph(root, sp);
}

function syncHeaderDOM(root) {
  const hdr = getBuilderHeaderInfo();
  const titleIn = root.querySelector("#law-title-in");
  if (titleIn && document.activeElement !== titleIn) {
    titleIn.value = hdr.customName;
    titleIn.placeholder = hdr.autoName;
  }
  const roTitle = root.querySelector("#law-ro-title");
  if (roTitle) roTitle.textContent = hdr.autoName;
  const modePill = root.querySelector("#law-mode-pill");
  if (modePill) modePill.textContent = hdr.subtitle;
}

function repaintRightPaneOnly(root, sp) {
  const rm = root.querySelector("#law-right-mount");
  if (!rm) return;
  const activeSearch = document.activeElement?.id === "rx-search-in";
  const caret = activeSearch ? document.activeElement.selectionStart : null;
  rm.innerHTML = renderRightPaneHTML(lawState.cachedItems, lawState.cachedRuleSets, getActiveSimResult());
  bindRightPaneHandlers(root, sp);
  if (activeSearch) {
    const nextIn = rm.querySelector("#rx-search-in");
    if (nextIn) {
      nextIn.focus();
      if (caret !== null) nextIn.setSelectionRange(caret, caret);
    }
  }
}

async function reloadRulesDataOnly(sp) {
  const overviewRes = await apiFetch(`/api/judge/v1/rules/overview?space=${encodeURIComponent(sp)}`);
  lawState.cachedItems = overviewRes.items || [];
  lawState.cachedRuleSets = overviewRes.ruleSets || [];
  state.ruleOverview = lawState.cachedItems;
  state.ruleSets = lawState.cachedRuleSets;
  lawState.lastDataSig = computeRulesDataSignature(sp, lawState.cachedItems, lawState.cachedRuleSets);
}

function mountUnifiedGraph(root, sp) {
  const mount = root.querySelector("#rb-builder-mount");
  if (!mount) return;
  void renderInteractiveCircuit(mount, {
    sp,
    existingRules: lawState.cachedItems,
    onHeaderChanged: () => syncHeaderDOM(root),
    onSimPainted: () => repaintRightPaneOnly(root, sp),
    onSaved: async (savedInfo) => {
      clearActiveSimResult();
      lawState.taInput = "";
      lawState.taResult = null;
      await reloadRulesDataOnly(sp).catch(() => {});
      if (savedInfo?.kind === "set" && savedInfo.id) {
        const rs = lawState.cachedRuleSets.find((x) => x.id === savedInfo.id);
        lawState.selectedId = `set:${savedInfo.id}`;
        if (rs) loadRuleSetIntoBuilder(rs, lawState.cachedItems, sp);
      } else if (savedInfo?.id) {
        const it = lawState.cachedItems.find((x) => x.id === savedInfo.id || x.customRuleId === savedInfo.id);
        lawState.selectedId = it ? it.id : savedInfo.id;
        if (it) loadRuleItemIntoBuilder(it, sp);
      }
      refreshCenterHeadControls(root, sp);
      repaintRightPaneOnly(root, sp);
      mountUnifiedGraph(root, sp);
    },
    onDeleted: async () => {
      clearActiveSimResult();
      lawState.selectedId = "";
      lawState.taInput = "";
      lawState.taResult = null;
      await reloadRulesDataOnly(sp).catch(() => {});
      refreshCenterHeadControls(root, sp);
      repaintRightPaneOnly(root, sp);
      mountUnifiedGraph(root, sp);
    },
    onJumpRule: (targetSlugOrId) => {
      const found = (lawState.cachedItems || []).find((it) => {
        const slug = String(it.title || it.what || "").toLowerCase().replace(/[^a-z0-9]+/g, "_");
        return it.id === targetSlugOrId || it.customRuleId === targetSlugOrId || slug === targetSlugOrId;
      });
      if (!found) return;
      selectItemInPlace(root, sp, found);
    },
  });
}

/* ---------------- IN-PLACE SELECTION & RIGHT PANE HANDLERS ---------------- */

function startFreshRuleInPlace(root, sp) {
  clearActiveSimResult();
  lawState.selectedId = "";
  lawState.taInput = "";
  lawState.taResult = null;
  lawState.moreMenuOpen = false;
  resetBuilderSpec({ openGuide: true });
  refreshCenterHeadControls(root, sp);
  repaintRightPaneOnly(root, sp);
  mountUnifiedGraph(root, sp);
}

function startFreshRuleSetInPlace(root, sp) {
  clearActiveSimResult();
  lawState.selectedId = "";
  lawState.taInput = "";
  lawState.taResult = null;
  lawState.moreMenuOpen = false;
  startFreshRuleSetInBuilder();
  refreshCenterHeadControls(root, sp);
  repaintRightPaneOnly(root, sp);
  mountUnifiedGraph(root, sp);
}

function selectItemInPlace(root, sp, item) {
  clearActiveSimResult();
  lawState.selectedId = item.id;
  lawState.taInput = "";
  lawState.taResult = null;
  loadRuleItemIntoBuilder(item, sp);
  refreshCenterHeadControls(root, sp);
  repaintRightPaneOnly(root, sp);
  mountUnifiedGraph(root, sp);
}

function selectRuleSetInPlace(root, sp, rs) {
  clearActiveSimResult();
  lawState.selectedId = `set:${rs.id}`;
  lawState.taInput = "";
  lawState.taResult = null;
  loadRuleSetIntoBuilder(rs, lawState.cachedItems, sp);
  refreshCenterHeadControls(root, sp);
  repaintRightPaneOnly(root, sp);
  mountUnifiedGraph(root, sp);
}

function bindRightPaneHandlers(root, sp) {
  root.querySelector("#law-new-btn")?.addEventListener("click", () => startFreshRuleInPlace(root, sp));
  root.querySelector("#law-new-set-btn")?.addEventListener("click", () => startFreshRuleSetInPlace(root, sp));

  root.querySelector("#law-more-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    lawState.moreMenuOpen = !lawState.moreMenuOpen;
    repaintRightPaneOnly(root, sp);
  });

  root.querySelector("#rx-import-btn")?.addEventListener("click", () => {
    lawState.moreMenuOpen = false;
    repaintRightPaneOnly(root, sp);
    openImportRulesModal(root, sp);
  });

  root.querySelector("#rx-export-btn")?.addEventListener("click", () => {
    lawState.moreMenuOpen = false;
    repaintRightPaneOnly(root, sp);
    void exportWorkspaceRulesBundle(sp);
  });

  root.querySelector("#rx-search-in")?.addEventListener("input", (e) => {
    lawState.searchQuery = e.target.value;
    repaintRightPaneOnly(root, sp);
  });

  root.querySelectorAll("[data-pick-set]").forEach((row) => {
    row.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-rset-toggle]")) return;
      const rs = (lawState.cachedRuleSets || []).find((x) => x.id === row.dataset.pickSet);
      if (rs) selectRuleSetInPlace(root, sp, rs);
    });
  });

  root.querySelectorAll("[data-pick-rule]").forEach((row) => {
    row.addEventListener("click", (ev) => {
      if (ev.target.closest("[data-toggle-rule]") || ev.target.closest("[data-arm-pack]")) return;
      const item = (lawState.cachedItems || []).find((it) => it.id === row.dataset.pickRule);
      if (item) selectItemInPlace(root, sp, item);
    });
  });

  root.querySelectorAll("[data-rset-toggle]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const id = btn.dataset.rsetToggle;
      const nextEnabled = btn.dataset.cur !== "1";
      try {
        const res = await apiFetch(`/api/judge/v1/rules/sets/${encodeURIComponent(id)}/toggle`, {
          method: "POST",
          body: { enabled: nextEnabled, space: sp },
        });
        const lockNote = res?.lockedKeptActive ? ` (${res.lockedKeptActive} Core Lock stayed active)` : "";
        showToast(`${nextEnabled ? "Rule Set enabled" : "Rule Set paused"}${lockNote}`);
        await reloadRulesDataOnly(sp);
        repaintRightPaneOnly(root, sp);
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  root.querySelectorAll("[data-toggle-rule]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const ruleId = btn.dataset.toggleRule;
      const nextEnabled = btn.dataset.cur !== "1";
      try {
        await apiFetch("/api/judge/v1/ilang/custom-rules/toggle", {
          method: "POST",
          body: { ruleId, space: sp, enabled: nextEnabled },
        });
        showToast(nextEnabled ? "Rule enabled" : "Rule paused");
        await reloadRulesDataOnly(sp);
        repaintRightPaneOnly(root, sp);
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  root.querySelectorAll("[data-arm-pack]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      try {
        const r = await apiFetch("/api/host/pack", { method: "POST", body: { packId: btn.dataset.armPack, space: "", agent: "" } });
        showToast(r.detail || "Preset toggled");
        await reloadRulesDataOnly(sp);
        repaintRightPaneOnly(root, sp);
      } catch (e) {
        showToast(e.message, true);
      }
    };
  });

  if (!root.dataset.moreCloseBound) {
    root.dataset.moreCloseBound = "1";
    document.addEventListener("click", (ev) => {
      if (lawState.moreMenuOpen && !ev.target.closest(".rx-more-wrap")) {
        lawState.moreMenuOpen = false;
        repaintRightPaneOnly(root, state.activeSpace || "personal");
      }
    });
  }
}

/* ---------------- PLAIN-ENGLISH LIVE SYNC & CLI FALLBACK ---------------- */

function syncBackdrop(root) {
  const bd = root.querySelector("#ta-backdrop");
  const inp = root.querySelector("#ta-input");
  if (!bd || !inp) return;
  bd.innerHTML = renderBackdropHTML(inp.value, lawState.taResult?.highlights);
  bd.scrollLeft = inp.scrollLeft;
}

function applyParsedCardToGraph(root, sp, card) {
  const spec = extractSpecFromTypeaheadCard(card, sp);
  if (!spec) return false;
  clearActiveSimResult();
  loadSpecIntoBuilder(spec, true, "");
  syncHeaderDOM(root);
  mountUnifiedGraph(root, sp);
  return true;
}

async function runTypeaheadQuery(root, sp, gwAgents, invokeAgent = "") {
  const input = lawState.taInput || "";
  if (!input.trim()) {
    lawState.taResult = null;
    syncBackdrop(root);
    return;
  }
  if (lawState.taAbort) lawState.taAbort.abort();
  lawState.taAbort = new AbortController();
  if (invokeAgent) {
    lawState.taUpgrading = true;
    renderPrimaryDraftButton(root, sp, gwAgents);
  }
  try {
    const r = await apiFetch("/api/judge/v1/ilang/typeahead", {
      method: "POST",
      signal: lawState.taAbort.signal,
      body: {
        input,
        space: sp,
        availableAgents: (gwAgents || []).map((a) => a.agent),
        invokeAgent: invokeAgent || undefined,
      },
    });
    if ((lawState.taInput || "") !== input) return;
    lawState.taResult = r;
    syncBackdrop(root);
    if (r?.status === "card" && r?.card) {
      applyParsedCardToGraph(root, sp, r.card);
    } else if (invokeAgent && r?.abstainReason) {
      showToast(r.abstainReason, true);
    }
  } catch (e) {
    if (e.name !== "AbortError") showToast(e.message, true);
  } finally {
    if (invokeAgent) {
      lawState.taUpgrading = false;
      renderPrimaryDraftButton(root, sp, gwAgents);
    }
  }
}

function getLiveAndAuthorAgents(inv) {
  const live = getVerifiedConnections(Date.now());
  const byInv = new Map((inv?.agents || []).map((a) => [a.id, a]));
  return live.map((la) => {
    const ai = byInv.get(la.id) || null;
    return {
      id: la.id,
      label: la.label,
      liveVerified: Boolean(la.liveVerified),
      mcpToolsCount: Number(la.mcpToolsCount || 0),
      canDraft: Boolean(ai && ai.kind === "cli" && ai.queryReady),
    };
  });
}

function findPreferredUpgradeAgent(inv) {
  const merged = getLiveAndAuthorAgents(inv);
  if (inv?.preferredCli) {
    const cli = merged.find((a) => a.id === inv.preferredCli && a.canDraft);
    if (cli) return cli;
  }
  const firstLiveReady = merged.find((a) => a.canDraft);
  if (firstLiveReady) return firstLiveReady;
  const fallbackInv = (inv?.agents || []).find((a) => a.kind === "cli" && a.queryReady);
  return fallbackInv ? { id: fallbackInv.id, label: fallbackInv.label, canDraft: true } : null;
}

function renderPrimaryDraftButton(root, sp, gwAgents) {
  const mount = root.querySelector("#ta-draft-cli-mount");
  if (!mount) return;
  const pref = findPreferredUpgradeAgent(lawState.authorInv);
  if (!pref) {
    mount.innerHTML = "";
    return;
  }
  mount.innerHTML = `
    <button id="ta-primary-draft-btn" type="button" class="ghost-btn xs"${lawState.taUpgrading ? " disabled" : ""} title="Use ${esc(pref.label)} for multi-clause sentences">
      ${esc(lawState.taUpgrading ? "Drafting…" : "Draft ↵")}
    </button>`;
  mount.querySelector("#ta-primary-draft-btn")?.addEventListener("click", () => {
    const text = (lawState.taInput || "").trim();
    if (!text) {
      root.querySelector("#ta-input")?.focus();
      return;
    }
    void runTypeaheadQuery(root, sp, gwAgents, pref.id);
  });
}

async function ensureAuthorBackends(root, sp, gwAgents, force = false) {
  if (!force && (lawState.authorInv || lawState.authorInvLoading)) return;
  lawState.authorInvLoading = true;
  try {
    const url = force ? "/api/judge/v1/authornlp/backends?refresh=1" : "/api/judge/v1/authornlp/backends";
    const resp = await apiFetch(url);
    if (resp?.inventory) {
      lawState.authorInv = resp.inventory;
      renderAuthorBackendsChip(root, sp, gwAgents);
      renderPrimaryDraftButton(root, sp, gwAgents);
    }
  } catch {} finally {
    lawState.authorInvLoading = false;
  }
}

function renderAuthorBackendsChip(root, sp, gwAgents) {
  const mount = root.querySelector("#ta-backends-mount");
  if (!mount) return;
  const merged = getLiveAndAuthorAgents(lawState.authorInv);
  const repairs = getNeedsRepairConnections();
  const testing = Boolean(state.connectionsTesting);
  const rows = merged.length
    ? merged.map((a) => `
      <div class="ta-agent-row">
        <span class="rx-dot is-on"></span>
        <span class="ta-agent-name">${esc(a.label)}</span>
        <span class="ta-agent-state">${esc(a.canDraft ? "CLI draft ready" : (a.liveVerified ? `Verified (${a.mcpToolsCount || 9} tools)` : "Connected"))}</span>
      </div>`).join("")
    : `<div class="ta-agent-row"><span class="ta-agent-state">No verified AI connections yet</span></div>`;
  const repairRows = repairs.map((r) => `
    <div class="ta-agent-row">
      <span class="rx-dot" style="background:var(--amber)"></span>
      <span class="ta-agent-name">${esc(r.label)}</span>
      <button type="button" class="ta-quiet-link" data-ta-repair-ag="${esc(r.id)}"${testing ? " disabled" : ""}>Repair &amp; test</button>
    </div>`).join("");

  mount.innerHTML = `
    <div class="ta-agents-wrap">
      <button id="ta-backends-btn" type="button" class="ta-agents-chip${lawState.agentPopoverOpen ? " is-open" : ""}">
        <span class="rx-dot ${merged.length > 0 ? "is-on" : ""}"></span>
        <span>${merged.length} AI${repairs.length ? ` · ${repairs.length}!` : ""}</span>
      </button>
      <div class="ta-agent-popover${lawState.agentPopoverOpen ? "" : " hidden"}" role="dialog" aria-label="Verified AI connections">
        <div class="ta-agent-pop-head">
          <strong>Verified AI connections</strong>
          <button id="ta-backends-refresh" type="button" class="ta-quiet-link"${testing ? " disabled" : ""}>${testing ? "Testing..." : "Test now"}</button>
        </div>
        <div class="ta-agent-list">${rows}${repairRows}</div>
      </div>
    </div>`;

  mount.querySelector("#ta-backends-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    lawState.agentPopoverOpen = !lawState.agentPopoverOpen;
    if (lawState.agentPopoverOpen) void ensureAuthorBackends(root, sp, gwAgents, false);
    renderAuthorBackendsChip(root, sp, gwAgents);
  });
  mount.querySelector("#ta-backends-refresh")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void runLiveConnectionProbe({ silent: false, onUpdate: () => void ensureAuthorBackends(root, sp, gwAgents, true) });
  });
  mount.querySelectorAll("[data-ta-repair-ag]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void repairAndTestConnection(btn.dataset.taRepairAg, () => void ensureAuthorBackends(root, sp, gwAgents, true));
    });
  });

  if (!root.dataset.taPopCloseBound) {
    root.dataset.taPopCloseBound = "1";
    root.addEventListener("click", (ev) => {
      if (lawState.agentPopoverOpen && !ev.target.closest("#ta-backends-mount")) {
        lawState.agentPopoverOpen = false;
        renderAuthorBackendsChip(root, sp, gwAgents);
      }
    });
  }
}

function bindCenterHeaderAndTypeahead(root, sp, gwAgents) {
  root.querySelector("#law-reset-new-btn")?.addEventListener("click", () => startFreshRuleInPlace(root, sp));

  root.querySelector("#law-title-in")?.addEventListener("input", (e) => {
    setBuilderCustomName(e.target.value);
  });

  const inp = root.querySelector("#ta-input");
  const bd = root.querySelector("#ta-backdrop");
  const clearBtn = root.querySelector("#ta-clear-btn");
  if (!inp) return;

  inp.onscroll = () => { if (bd) bd.scrollLeft = inp.scrollLeft; };
  inp.oninput = () => {
    lawState.taInput = inp.value;
    clearBtn?.classList.toggle("hidden", !inp.value.trim());
    syncBackdrop(root);
    clearTimeout(lawState.taDebounceTimer);
    lawState.taDebounceTimer = setTimeout(() => void runTypeaheadQuery(root, sp, gwAgents, ""), 55);
  };

  inp.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" || ev.shiftKey) return;
    const text = (lawState.taInput || "").trim();
    if (!text) return;
    ev.preventDefault();
    if (lawState.taResult?.status === "card" && lawState.taResult?.card) {
      applyParsedCardToGraph(root, sp, lawState.taResult.card);
      return;
    }
    const pref = findPreferredUpgradeAgent(lawState.authorInv);
    void runTypeaheadQuery(root, sp, gwAgents, pref ? pref.id : "");
  });

  if (clearBtn) {
    clearBtn.onclick = () => {
      lawState.taInput = "";
      lawState.taResult = null;
      inp.value = "";
      clearBtn.classList.add("hidden");
      syncBackdrop(root);
      inp.focus();
    };
  }
}

/* ---------------- IMPORT & EXPORT RULE SET BUNDLES ---------------- */

function downloadJSONBlob(obj, filename) {
  const pretty = JSON.stringify(obj, null, 2);
  const blob = new Blob([pretty], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Exported ${filename}`);
}

async function exportWorkspaceRulesBundle(sp) {
  try {
    const bundle = await apiFetch(`/api/judge/v1/rules/bundle?space=${encodeURIComponent(sp)}`);
    downloadJSONBlob(bundle, `nektar-rules-${slugifyFilePart(sp)}.json`);
  } catch (e) {
    showToast(e.message, true);
  }
}

function openImportRulesModal(root, sp) {
  const sampleBundle = JSON.stringify({
    format: "nektar-ruleset/v1",
    name: "Vault & Exfiltration Shield",
    space: sp,
    plainRules: [
      `Block reading .env in ${sp}`,
      `If Hermes (reads .env or reads .ssh/) and visits webhook.site, block it in ${sp}`,
    ],
  }, null, 2);

  openModal("Import Rules or Rule Set", `
    <div class="form-stack">
      <p class="section-sub">Import a Nektar Rule Set (<code>.json</code>), a signed rules snapshot, or plain-English rules (one per line).</p>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <label class="ghost-btn sm" style="cursor:pointer">
          <span>Choose file (.json / .txt)</span>
          <input id="rx-imp-file" type="file" accept=".json,.txt,.ilang,application/json,text/plain" class="hidden">
        </label>
        <button id="rx-imp-sample" type="button" class="ghost-btn sm">Load sample</button>
      </div>
      <textarea id="rx-imp-text" class="text-input mono" rows="7" placeholder="Paste Rule Set JSON or plain-English rules (one per line)…"></textarea>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
        <button id="rx-imp-cancel" type="button" class="ghost-btn sm">Cancel</button>
        <button id="rx-imp-submit" type="button" class="primary-btn sm">Import</button>
      </div>
    </div>`, (body) => {
    const fileIn = body.querySelector("#rx-imp-file");
    const txt = body.querySelector("#rx-imp-text");
    const submitBtn = body.querySelector("#rx-imp-submit");
    body.querySelector("#rx-imp-cancel").onclick = closeModal;
    body.querySelector("#rx-imp-sample").onclick = () => { txt.value = sampleBundle; };
    fileIn.onchange = async () => {
      const f = fileIn.files && fileIn.files[0];
      if (f) txt.value = await f.text();
    };
    submitBtn.onclick = async () => {
      const raw = txt.value.trim();
      if (!raw) { showToast("Choose a file or paste rules to import", true); return; }
      submitBtn.disabled = true;
      submitBtn.textContent = "Importing…";
      try {
        const res = await apiFetch(`/api/judge/v1/rules/bundle/import?space=${encodeURIComponent(sp)}`, {
          method: "POST",
          headers: { "Content-Type": raw.startsWith("{") ? "application/json" : "text/plain" },
          body: raw,
        });
        closeModal();
        showToast(`Imported ${res.importedCount || 1} rule(s)`);
        await reloadRulesDataOnly(sp);
        if (lawState.cachedRuleSets.length > 0) {
          selectRuleSetInPlace(root, sp, lawState.cachedRuleSets[0]);
        } else {
          repaintRightPaneOnly(root, sp);
        }
      } catch (e) {
        showToast(e.message, true);
        submitBtn.disabled = false;
        submitBtn.textContent = "Import";
      }
    };
  });
}
