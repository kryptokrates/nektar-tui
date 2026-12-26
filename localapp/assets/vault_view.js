import {
  state,
  esc,
  formatAge,
  apiFetch,
  showToast,
  openModal,
  closeModal,
  switchTab,
  refreshAll,
} from "./app.js";

const vaultState = {
  spaceFilter: "",
  subpathFilter: "",
  kindFilter: "all", // "all" | "door" | "lock"
  search: "",
  items: [],
  spaces: [],
  error: "",
  selectedId: "",
  revealedId: "",
  revealedValue: "",
  revealSecondsLeft: 0,
  rotatingId: "",
  rotateShowPlain: false,
  rotateDraft: "",
  confirmShredId: "",
  historyOpen: null, // null = auto (open when version > 1), boolean = explicit user toggle
  historyLoading: false,
  historyId: "",
  historyVersions: [],
  historyAudit: [],
  recordOpen: false,
  menuOpen: false,
  listScrollTop: 0,
  lastFingerprint: "",
};

let revealInterval = null;
let searchDebounce = null;
let outsideDocBound = false;

function bindVaultOutsideMenuClose() {
  if (outsideDocBound) return;
  outsideDocBound = true;
  document.addEventListener("click", () => {
    if (!vaultState.menuOpen) return;
    vaultState.menuOpen = false;
    const pop = document.getElementById("vt-item-pop");
    if (pop) pop.classList.add("hidden");
  });
}

export function clearVaultReveal() {
  if (revealInterval) {
    clearInterval(revealInterval);
    revealInterval = null;
  }
  vaultState.revealedId = "";
  vaultState.revealedValue = "";
  vaultState.revealSecondsLeft = 0;
}

function startRevealCountdown(root, onExpireRepaint) {
  if (revealInterval) clearInterval(revealInterval);
  vaultState.revealSecondsLeft = 30;
  revealInterval = setInterval(() => {
    vaultState.revealSecondsLeft -= 1;
    const stillInVault = state.activeTab === "memory" && state.memorySubtab === "vault" && !state.overflowView;
    if (vaultState.revealSecondsLeft <= 0 || !stillInVault) {
      clearVaultReveal();
      if (stillInVault && onExpireRepaint) onExpireRepaint();
      return;
    }
    const timerEl = root && root.querySelector("#vault-reveal-timer");
    if (timerEl) timerEl.textContent = `${vaultState.revealSecondsLeft}s`;
    const btnEl = root && root.querySelector("#vt-act-reveal");
    if (btnEl) btnEl.textContent = `Hide (${vaultState.revealSecondsLeft}s)`;
  }, 1000);
}

async function callVaultRPC(payload) {
  const res = await apiFetch("/api/memory/v1/rpc", {
    method: "POST",
    body: payload,
  });
  return res && typeof res.result === "object" && res.result !== null ? res.result : res;
}

function normalizeDisplaySpace(raw) {
  const s = String(raw || "").trim();
  if (!s || s.toLowerCase() === "brain") return "personal";
  return s;
}

function humanizeRawVaultTitle(it) {
  if (it.title && !/^fragment-[0-9a-f]+#__lock_/i.test(it.title)) {
    return String(it.title);
  }
  const nm = String(it.name || "").trim();
  if (!nm) {
    return it.seq ? `Locked note #${Number(it.seq)}` : "Unnamed secret";
  }
  const mSyn = nm.match(/^fragment-[0-9a-f]+#__lock_(\d+)$/i);
  if (mSyn) {
    const idx = Number(mSyn[1] || 0);
    return idx > 0 ? `Locked passage #${Number(it.seq || 0)} (block ${idx + 1})` : `Locked passage #${Number(it.seq || 0)}`;
  }
  const lockIdx = nm.indexOf("#__lock_");
  if (lockIdx > 0) {
    const base = nm.slice(0, lockIdx);
    const blk = Number(nm.slice(lockIdx + 8) || 0);
    return blk > 0 ? `${base} (locked block ${blk + 1})` : `${base} (locked block)`;
  }
  return nm;
}

function formatBreakableHeading(raw) {
  return String(raw || "")
    .split("/")
    .map((slashPart) =>
      slashPart
        .split("_")
        .map((seg) => esc(seg))
        .join("_<wbr>")
    )
    .join("/<wbr>");
}

function inferItemSubpath(it) {
  if (it.subpath) return String(it.subpath).trim();
  if (it.kind !== "door") return "";
  const nm = String(it.name || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const idx = nm.lastIndexOf("/");
  return idx > 0 ? nm.slice(0, idx).toLowerCase() : "";
}

function collectVaultSubpathPrefixes(items) {
  const set = new Set();
  for (const it of items || []) {
    const sub = inferItemSubpath(it);
    if (!sub) continue;
    const parts = sub.split("/").filter(Boolean);
    let cur = "";
    for (const p of parts) {
      cur = cur ? `${cur}/${p}` : p;
      set.add(cur);
    }
  }
  return Array.from(set).sort();
}

function matchesSubpathFilter(it, pref) {
  if (!pref) return true;
  const sub = inferItemSubpath(it);
  if (!sub) return false;
  return sub === pref || sub.startsWith(`${pref}/`);
}

function shortHash(val, len = 16) {
  const s = String(val || "").trim();
  if (!s) return "";
  return s.length > len ? `${s.slice(0, len)}...` : s;
}

function collectModalSpaces() {
  const set = new Set();
  for (const s of state.spaces || []) {
    const n = String(s.repo || s.name || "").trim();
    if (n && !n.startsWith("__") && !n.startsWith("proof-") && n.toLowerCase() !== "brain") set.add(n);
  }
  for (const sp of vaultState.spaces || []) {
    if (sp.name && !sp.name.startsWith("__") && sp.name.toLowerCase() !== "brain") set.add(sp.name);
  }
  if (!set.size) set.add(state.activeSpace || "personal");
  return Array.from(set).sort();
}

export function getVaultProjectChips() {
  if (vaultState.spaces.length) {
    return vaultState.spaces.map((s) => ({
      name: s.name,
      totalCount: Number(s.totalCount || 0),
    }));
  }
  const bySpace = new Map();
  for (const s of state.spaces || []) {
    const n = String(s.repo || s.name || "").trim();
    if (n && !n.startsWith("__") && !n.startsWith("proof-") && n.toLowerCase() !== "brain") {
      bySpace.set(n, 0);
    }
  }
  for (const it of vaultState.items || []) {
    const sp = normalizeDisplaySpace(it.space);
    bySpace.set(sp, (bySpace.get(sp) || 0) + 1);
  }
  return Array.from(bySpace.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, totalCount]) => ({ name, totalCount }));
}

export function getVaultTotalCount() {
  if (vaultState.spaces.length) {
    return vaultState.spaces.reduce((acc, s) => acc + Number(s.totalCount || 0), 0);
  }
  const h = state.hygiene || {};
  const fallback = Number(h.lockedVaultNotes || 0) + Object.keys((state.doorsHall && state.doorsHall.doors) || {}).length;
  return vaultState.items.length || fallback;
}

function filteredVaultItems() {
  const q = vaultState.search.trim().toLowerCase();
  return (vaultState.items || []).filter((it) => {
    if (vaultState.kindFilter !== "all" && it.kind !== vaultState.kindFilter) return false;
    if (!matchesSubpathFilter(it, vaultState.subpathFilter)) return false;
    if (!q) return true;
    const title = humanizeRawVaultTitle(it).toLowerCase();
    return (
      title.includes(q) ||
      String(it.name || "").toLowerCase().includes(q) ||
      String(it.subpath || "").toLowerCase().includes(q) ||
      String(it.handle || "").toLowerCase().includes(q) ||
      String(it.space || "").toLowerCase().includes(q) ||
      String(it.why || "").toLowerCase().includes(q)
    );
  });
}

function computeVaultFingerprint(visible) {
  const head = visible
    .slice(0, 40)
    .map((it) => `${it.id}:${it.version || 1}:${it.ehShort || ""}:${it.top ? 1 : 0}:${it.stale ? 1 : 0}:${(it.linkedMemories || []).length}`)
    .join("|");
  return [
    vaultState.spaceFilter,
    vaultState.kindFilter,
    vaultState.subpathFilter,
    vaultState.search,
    vaultState.selectedId,
    visible.length,
    head,
    vaultState.historyVersions.length,
    vaultState.historyAudit.length,
    vaultState.error,
  ].join("::");
}

function captureVaultListScroll(root) {
  const listEl = root && root.querySelector(".mem-list");
  if (listEl) vaultState.listScrollTop = listEl.scrollTop;
}

function restoreVaultListScroll(root) {
  const listEl = root && root.querySelector(".mem-list");
  if (listEl && vaultState.listScrollTop > 0) {
    listEl.scrollTop = vaultState.listScrollTop;
  }
}

async function fetchSelectedVaultHistory(sel, force = false) {
  if (!sel) {
    vaultState.historyId = "";
    vaultState.historyVersions = [];
    vaultState.historyAudit = [];
    return;
  }
  if (!force && vaultState.historyId === sel.id && (vaultState.historyVersions.length || vaultState.historyAudit.length)) {
    return;
  }
  const verCount = Number(sel.version || 1);
  const wantLoad = force || vaultState.historyOpen === true || verCount > 1 || Boolean(sel.hasHistory);
  if (!wantLoad) {
    vaultState.historyId = sel.id;
    vaultState.historyVersions = [];
    vaultState.historyAudit = [];
    return;
  }
  try {
    const res = await callVaultRPC({
      op: "vault.history",
      kind: sel.kind,
      space: sel.space,
      name: sel.name,
      seq: sel.seq || 0,
    });
    vaultState.historyId = sel.id;
    vaultState.historyVersions = Array.isArray(res.versions) ? res.versions : [];
    vaultState.historyAudit = Array.isArray(res.audit) ? res.audit : [];
  } catch {
    vaultState.historyId = sel.id;
    vaultState.historyVersions = [];
    vaultState.historyAudit = [];
  }
}

function openVaultTargetInRules(space, pattern) {
  clearVaultReveal();
  switchTab("law", {
    draftVaultTarget: {
      space: space || vaultState.spaceFilter || "",
      pattern: pattern || "*",
    },
  });
}

/* ---------------- + SECRET MODAL (NAMED HANDLE OR LOCKED NOTE) ---------------- */

export function openNewVaultSecretModal(opts = {}) {
  const spaces = collectModalSpaces();
  const initialSpace = opts.space || vaultState.spaceFilter || state.activeSpace || spaces[0] || "personal";
  const defaultPrefix = opts.subpath ? `${opts.subpath}/` : (vaultState.subpathFilter ? `${vaultState.subpathFilter}/` : "");

  openModal(
    `Seal a secret in Vault`,
    `<form id="vt-create-form" class="form-stack">
      <div class="section-sub">Stored encrypted on your machine and excluded from AI prompts, search, and shared packs.</div>
      <div class="mid-grid">
        <div>
          <label class="field-label" for="vtc-space">Project</label>
          <select id="vtc-space" class="select-input">
            ${spaces.map((sp) => `<option value="${esc(sp)}"${sp === initialSpace ? " selected" : ""}>${esc(sp)}</option>`).join("")}
          </select>
        </div>
        <div>
          <label class="field-label">Secret type</label>
          <div class="seg-control" style="width:100%;display:flex">
            <button type="button" class="seg-btn active" style="flex:1" data-vtc-kind="door">Key or token</button>
            <button type="button" class="seg-btn" style="flex:1" data-vtc-kind="lock">Locked note</button>
          </div>
        </div>
      </div>

      <div id="vtc-name-wrap">
        <label class="field-label" for="vtc-name">Handle name (supports folders like <code>aws/prod/STRIPE_KEY</code>)</label>
        <input id="vtc-name" class="text-input mono" type="text" value="${esc(defaultPrefix)}" placeholder="e.g. STRIPE_API_KEY or aws/prod/DB_URL" autocomplete="off" spellcheck="false">
        <div class="section-sub" style="margin-top:4px">AI agents only ever see <code>bsecret://project/NAME</code> when permitted by your Rules.</div>
      </div>

      <div id="vtc-door-val-wrap">
        <div class="section-head" style="margin-bottom:4px">
          <label class="field-label" for="vtc-val" style="margin:0">Secret value</label>
          <button id="vtc-toggle-vis" type="button" class="mem-quiet-btn">Show</button>
        </div>
        <input id="vtc-val" class="text-input mono" type="password" autocomplete="off" placeholder="Paste API key, token, or password...">
      </div>

      <div id="vtc-lock-val-wrap" class="hidden">
        <label class="field-label" for="vtc-lock-ta">Private note or recovery codes</label>
        <textarea id="vtc-lock-ta" class="textarea-input" rows="5" placeholder="Paste recovery codes, PINs, or private credentials..."></textarea>
      </div>

      <div id="vtc-why-wrap">
        <label class="field-label" for="vtc-why">Purpose note (optional, visible without revealing secret)</label>
        <input id="vtc-why" class="text-input" type="text" autocomplete="off" placeholder="e.g. Production billing webhook key">
      </div>

      <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:4px">
        <button type="button" class="ghost-btn sm" id="vtc-cancel">Cancel</button>
        <button type="submit" class="primary-btn sm">Seal in Vault</button>
      </div>
    </form>`,
    (mroot) => {
      let curKind = "door";
      const nameWrap = mroot.querySelector("#vtc-name-wrap");
      const doorValWrap = mroot.querySelector("#vtc-door-val-wrap");
      const lockValWrap = mroot.querySelector("#vtc-lock-val-wrap");
      const whyWrap = mroot.querySelector("#vtc-why-wrap");
      const nameInp = mroot.querySelector("#vtc-name");
      const valInp = mroot.querySelector("#vtc-val");
      const lockTa = mroot.querySelector("#vtc-lock-ta");
      const visBtn = mroot.querySelector("#vtc-toggle-vis");

      mroot.querySelector("#vtc-cancel").onclick = closeModal;

      visBtn.onclick = () => {
        const nextType = valInp.type === "password" ? "text" : "password";
        valInp.type = nextType;
        visBtn.textContent = nextType === "password" ? "Show" : "Hide";
      };

      mroot.querySelectorAll("[data-vtc-kind]").forEach((btn) => {
        btn.onclick = () => {
          curKind = btn.dataset.vtcKind;
          mroot.querySelectorAll("[data-vtc-kind]").forEach((b) => b.classList.toggle("active", b === btn));
          const isDoor = curKind === "door";
          nameWrap.classList.toggle("hidden", !isDoor);
          doorValWrap.classList.toggle("hidden", !isDoor);
          whyWrap.classList.toggle("hidden", !isDoor);
          lockValWrap.classList.toggle("hidden", isDoor);
          if (isDoor) nameInp.focus();
          else lockTa.focus();
        };
      });

      mroot.querySelector("#vt-create-form").onsubmit = async (ev) => {
        ev.preventDefault();
        const sp = mroot.querySelector("#vtc-space").value || "personal";
        if (curKind === "door") {
          const nm = nameInp.value.trim();
          const vl = valInp.value;
          const why = mroot.querySelector("#vtc-why").value.trim();
          if (!nm || !vl) {
            showToast("Enter both a handle name and secret value", true);
            return;
          }
          try {
            const res = await callVaultRPC({ op: "vault.add", space: sp, name: nm, value: vl, reason: why });
            closeModal();
            showToast(`Sealed ${res.name || nm} in Vault`);
            await refreshAll();
            switchTab("vault", { space: vaultState.spaceFilter, selectId: `door:${sp}:${res.name || nm}` });
          } catch (err) {
            showToast(err.message, true);
          }
        } else {
          const txt = lockTa.value.trim();
          if (!txt) {
            showToast("Enter content to seal in Vault", true);
            return;
          }
          try {
            const res = await callVaultRPC({ op: "vault.add", space: sp, value: txt });
            closeModal();
            showToast(`Sealed locked note ${sp}#${res.seq}`);
            await refreshAll();
            switchTab("vault", { space: vaultState.spaceFilter, selectSeq: res.seq, selectSpace: sp });
          } catch (err) {
            showToast(err.message, true);
          }
        }
      };

      setTimeout(() => nameInp.focus(), 20);
    }
  );
}

/* ---------------- MAIN RENDER INSIDE UNIFIED MEMORY TAB ---------------- */

export async function renderVaultView(opts = {}) {
  switchTab("vault", opts);
}

export async function renderVaultInsideMemory(root, opts = {}, hooks = {}) {
  bindVaultOutsideMenuClose();
  if (!root) return;

  if (opts.background) {
    if (
      vaultState.revealedId ||
      vaultState.rotatingId ||
      vaultState.confirmShredId ||
      vaultState.menuOpen
    ) {
      return;
    }
    const selText = window.getSelection ? String(window.getSelection() || "") : "";
    if (selText.length > 0) return;
  }

  captureVaultListScroll(root);

  if (opts.space !== undefined) {
    if (vaultState.spaceFilter !== (opts.space || "")) {
      clearVaultReveal();
      vaultState.subpathFilter = "";
      vaultState.rotatingId = "";
      vaultState.confirmShredId = "";
      vaultState.listScrollTop = 0;
    }
    vaultState.spaceFilter = opts.space || "";
  }
  if (opts.selectId) {
    vaultState.selectedId = String(opts.selectId);
  } else if (opts.selectSeq || opts.seq) {
    const sp = opts.selectSpace || opts.space || vaultState.spaceFilter || state.activeSpace || "personal";
    vaultState.selectedId = `lock:${sp}#${Number(opts.selectSeq || opts.seq)}`;
  }

  vaultState.error = "";
  try {
    const res = await callVaultRPC({
      op: "vault.list",
      space: vaultState.spaceFilter || "",
    });
    vaultState.items = (Array.isArray(res.items) ? res.items : []).map((it) =>
      Object.assign({}, it, { space: normalizeDisplaySpace(it.space) })
    );
    vaultState.spaces = Array.isArray(res.spaces) ? res.spaces : [];
  } catch (err) {
    vaultState.error = String(err?.message || "Could not load Vault secrets.");
    vaultState.items = [];
  }

  const subpaths = collectVaultSubpathPrefixes(vaultState.items);
  if (vaultState.subpathFilter && !subpaths.includes(vaultState.subpathFilter)) {
    vaultState.subpathFilter = "";
  }

  const visible = filteredVaultItems();
  if (!vaultState.selectedId || !visible.some((it) => it.id === vaultState.selectedId)) {
    if (opts.selectSeq || opts.seq) {
      const wantSeq = Number(opts.selectSeq || opts.seq);
      const bySeq = visible.find((it) => it.kind === "lock" && Number(it.seq) === wantSeq);
      vaultState.selectedId = bySeq ? bySeq.id : (visible[0]?.id || "");
    } else {
      vaultState.selectedId = visible[0]?.id || "";
    }
  }

  const sel = visible.find((it) => it.id === vaultState.selectedId) || null;
  await fetchSelectedVaultHistory(sel, false);

  if (opts.background) {
    const fp = computeVaultFingerprint(visible);
    if (fp === vaultState.lastFingerprint && root.children.length > 0) {
      return;
    }
  }

  paintVaultInsideMemory(root, visible, sel, subpaths, hooks, Boolean(opts.preserveSearchInput));
}

function paintVaultInsideMemory(root, visible, sel, subpaths, hooks, onlyUpdateWorkspace = false) {
  if (onlyUpdateWorkspace && root.querySelector("#mem-workspace-mount")) {
    const wsMount = root.querySelector("#mem-workspace-mount");
    wsMount.innerHTML = renderVaultWorkspaceHTML(visible, sel);
    const clearBtn = root.querySelector("#vt-q-clear");
    if (clearBtn) clearBtn.classList.toggle("hidden", !vaultState.search);
    bindVaultWorkspaceEvents(root, visible, sel, subpaths, hooks);
    restoreVaultListScroll(root);
    vaultState.lastFingerprint = computeVaultFingerprint(visible);
    return;
  }

  const headerHTML = hooks.renderHeaderHTML ? hooks.renderHeaderHTML(getVaultProjectChips(), getVaultTotalCount()) : "";
  const subpathSelectHTML = subpaths.length
    ? `<select id="vt-subpath" class="select-input mem-viewas-select mono" aria-label="Filter by Vault folder">
        <option value=""${vaultState.subpathFilter === "" ? " selected" : ""}>All folders</option>
        ${subpaths.map((sp) => `<option value="${esc(sp)}"${vaultState.subpathFilter === sp ? " selected" : ""}>${esc(sp)}/*</option>`).join("")}
      </select>`
    : "";

  root.innerHTML = `
    <header class="mem-header">
      ${headerHTML}
      <div class="mem-bar">
        <div class="mem-search-wrap">
          <svg class="mem-search-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          <input id="vt-q" class="mem-search-input" type="text" value="${esc(vaultState.search)}" placeholder="Search secrets by name, folder, or handle..." autocomplete="off" spellcheck="false" aria-label="Search Vault secrets">
          <button id="vt-q-clear" class="rb-icon-x${vaultState.search ? "" : " hidden"}" type="button" title="Clear search" aria-label="Clear search">×</button>
        </div>

        <div class="seg-control mem-lens-seg" role="group" aria-label="Secret type filter">
          <button type="button" class="seg-btn${vaultState.kindFilter === "all" ? " active" : ""}" data-vt-kind="all">All</button>
          <button type="button" class="seg-btn${vaultState.kindFilter === "door" ? " active" : ""}" data-vt-kind="door">Handles</button>
          <button type="button" class="seg-btn${vaultState.kindFilter === "lock" ? " active" : ""}" data-vt-kind="lock">Locked notes</button>
        </div>

        <div class="mem-bar-right">
          ${subpathSelectHTML}
        </div>
      </div>
    </header>

    <div id="mem-workspace-mount">
      ${renderVaultWorkspaceHTML(visible, sel)}
    </div>`;

  if (hooks.bindHeaderEvents) hooks.bindHeaderEvents(root);
  bindVaultToolbarEvents(root, subpaths, hooks);
  bindVaultWorkspaceEvents(root, visible, sel, subpaths, hooks);
  restoreVaultListScroll(root);
  vaultState.lastFingerprint = computeVaultFingerprint(visible);
}

function renderVaultWorkspaceHTML(visible, sel) {
  const errBanner = vaultState.error
    ? `<div class="banner banner-bad">
        <div><strong>Could not load Vault:</strong> ${esc(vaultState.error)}</div>
        <button id="vt-retry-load" class="ghost-btn sm" type="button">Retry</button>
      </div>`
    : "";

  if (!visible.length) {
    const hasFilters = Boolean(vaultState.search || vaultState.kindFilter !== "all" || vaultState.subpathFilter || vaultState.spaceFilter);
    const totalAny = getVaultTotalCount();
    const showFilterReset = hasFilters && totalAny > 0;
    return `
      ${errBanner}
      <section class="mem-empty-canvas">
        <h2 class="mem-empty-heading">${showFilterReset ? "No secrets match this filter" : "Keep passwords and API keys out of AI prompts"}</h2>
        <p class="mem-empty-copy">${
          showFilterReset
            ? "Try clearing your search or switching back to all projects."
            : "Secrets saved here or wrapped in > [!LOCK] stay encrypted on your machine. Your AI agents never read the real values and only use safe bsecret:// handles when your Rules allow it."
        }</p>
        <div class="mem-empty-actions">
          ${
            showFilterReset
              ? `<button id="vt-clear-filters" class="primary-btn" type="button">Clear filters</button>`
              : `<button id="vt-empty-add" class="primary-btn" type="button">+ Seal a secret</button>`
          }
        </div>
      </section>`;
  }

  const listHTML = visible.map((it) => renderVaultListItemHTML(it, sel)).join("");
  return `
    ${errBanner}
    <div class="mem-grid">
      <nav class="mem-list" aria-label="Vault secrets">${listHTML}</nav>
      <article class="mem-sheet" id="vt-detail-stage">${renderVaultSheetHTML(sel)}</article>
    </div>`;
}

function renderVaultListItemHTML(it, sel) {
  const isSel = Boolean(sel && sel.id === it.id);
  const title = humanizeRawVaultTitle(it);
  const metaParts = [];
  if (!vaultState.spaceFilter && it.space) metaParts.push(esc(it.space));
  metaParts.push(it.kind === "door" ? "Handle" : "Locked note");
  if (Number(it.version || 1) > 1) metaParts.push(`<span class="num">v${Number(it.version)}</span>`);
  const age = formatAge(it.createdAt);
  if (age) metaParts.push(`<span class="num">${esc(age)}</span>`);

  let statusHTML = "";
  if (it.top) {
    statusHTML = `<span class="mem-state-tag is-warn"><span class="mem-dot is-warn"></span>Ask first</span>`;
  } else if (it.stale) {
    statusHTML = `<span class="mem-state-tag is-warn"><span class="mem-dot is-warn"></span>90d+ old</span>`;
  }

  return `
    <button type="button" class="mem-item is-vault-item${isSel ? " is-selected" : ""}" data-vt-id="${esc(it.id)}">
      <div class="mem-item-title">${esc(title)}</div>
      <div class="mem-item-sub">
        <span>${metaParts.join(" · ")}</span>
        ${statusHTML}
      </div>
    </button>`;
}

function renderVaultSheetHTML(sel) {
  if (!sel) {
    return `<div class="mem-empty-sheet">
      <p class="section-sub">Select a secret on the left to inspect its status, safe handle, or rotation history.</p>
    </div>`;
  }

  const title = humanizeRawVaultTitle(sel);
  const isRev = vaultState.revealedId === sel.id;
  const isRot = vaultState.rotatingId === sel.id;
  const isShredding = vaultState.confirmShredId === sel.id;
  const sub = inferItemSubpath(sel);
  const verCount = Math.max(Number(sel.version || 1), vaultState.historyVersions.length || 1);
  const hasHistory = Boolean(sel.hasHistory || verCount > 1 || vaultState.historyAudit.length > 0);
  const isHistoryVisible = vaultState.historyOpen === null ? verCount > 1 : Boolean(vaultState.historyOpen);
  const author = (sel.authorLabel || "you").toLowerCase() === "you" ? "you" : (sel.authorLabel || "you");

  const provBits = [`<strong>Sealed by ${esc(author)}</strong>`];
  if (sel.createdAt) provBits.push(`<span class="num">${esc(formatAge(sel.createdAt))} ago</span>`);
  provBits.push(`<span class="vault-scope-word">Hidden from AI</span>`);
  if (sub) provBits.push(`<span>Folder: <span class="mono">${esc(sub)}</span></span>`);
  if (sel.top) provBits.push(`<span class="mem-pin-word">Requires approval</span>`);

  const handleURI = sel.kind === "door" ? (sel.handle || `bsecret://${sel.space}/${sel.name}`) : "";

  const actionsHTML = `
    <div class="mem-sheet-actions">
      <button id="vt-act-reveal" class="primary-btn sm" type="button">${
        isRev ? `Hide (${vaultState.revealSecondsLeft}s)` : "Reveal 30s"
      }</button>
      <button id="vt-act-rotate" class="ghost-btn sm${isRot ? " is-active-new" : ""}" type="button">Rotate</button>
      <button id="vt-act-hist" class="ghost-btn sm${isHistoryVisible ? " is-active-new" : ""}" type="button" title="Inspect encrypted version and access history">
        History${verCount > 1 ? ` · v${verCount}` : (hasHistory ? "" : "")}
      </button>
      <div class="menu-wrap">
        <button id="vt-item-menu-btn" class="icon-btn sm" type="button" aria-label="More actions for this secret" title="More actions">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>
        </button>
        <div id="vt-item-pop" class="popover${vaultState.menuOpen ? "" : " hidden"}" style="min-width:236px">
          ${handleURI ? `<button id="vt-pop-copy-handle" class="pop-item" type="button"><span>Copy safe AI handle</span></button>` : ""}
          ${
            sel.kind === "door"
              ? `<button id="vt-pop-rule-item" class="pop-item" type="button"><span>Protect handle in Rules...</span></button>`
              : `<button id="vt-pop-rule-unseal" class="pop-item" type="button"><span>Protect Vault in Rules...</span></button>`
          }
          ${sub ? `<button id="vt-pop-rule-sub" class="pop-item" type="button"><span>Protect folder ${esc(sub)}/* in Rules...</span></button>` : ""}
          <div class="pop-sep"></div>
          <button id="vt-pop-shred" class="pop-item danger" type="button"><span>Permanently shred...</span></button>
        </div>
      </div>
    </div>`;

  const staleNoticeHTML = sel.stale
    ? `<div class="mem-notice is-warn">
        <span>This key has not been rotated in over 90 days.</span>
        <button id="vt-inline-rot-link" type="button" class="link-inline-btn">Rotate now</button>
      </div>`
    : "";

  const shredConfirmHTML = isShredding
    ? `<div class="mem-notice is-bad">
        <span>Permanently shred <strong>${esc(title)}</strong> from <code>${esc(sel.space)}</code>? This cannot be undone.</span>
        <div style="display:flex;gap:8px">
          <button id="vt-shred-cancel" type="button" class="ghost-btn xs">Cancel</button>
          <button id="vt-shred-confirm" type="button" class="primary-btn xs">Shred permanently</button>
        </div>
      </div>`
    : "";

  const secretStageHTML = isRev
    ? `<div class="vault-secret-box is-revealed">
        <div class="vault-secret-head">
          <span>Revealed in memory only · Auto-hides in <strong id="vault-reveal-timer" class="num">${vaultState.revealSecondsLeft}s</strong></span>
          <div style="display:flex;gap:8px">
            <button id="vt-copy-revealed" type="button" class="ghost-btn xs">Copy value</button>
            <button id="vt-hide-revealed" type="button" class="mem-quiet-btn">Hide</button>
          </div>
        </div>
        <pre class="vault-reveal-pre mono">${esc(vaultState.revealedValue)}</pre>
      </div>`
    : `<div class="vault-secret-box">
        <span class="vault-mask-dots mono">${esc(sel.masked || "••••••••••••")}</span>
        <span class="vault-mask-note">Encrypted on this machine. Never sent to AI prompts, search, or shared packs.</span>
      </div>`;

  const handleRowHTML = handleURI
    ? `<div class="vault-handle-row">
        <span class="vault-handle-label">Safe handle for AI</span>
        <code class="vault-handle-code mono">${esc(handleURI)}</code>
        <button id="vt-copy-handle-inline" type="button" class="link-inline-btn" data-handle="${esc(handleURI)}">Copy handle</button>
      </div>`
    : `<div class="vault-handle-row">
        <span class="vault-handle-label">Isolation</span>
        <span class="section-sub">Extracted from a <code>&gt; [!LOCK]</code> passage before indexing so AI agents never see or reference it.</span>
      </div>`;

  const rotateEditorHTML = isRot
    ? `<form id="vt-rotate-form" class="vault-rotate-box">
        <div class="section-head" style="margin-bottom:4px">
          <label class="field-label" for="vt-rot-input" style="margin:0">New secret value for ${esc(title)}</label>
          ${sel.kind === "door" ? `<button id="vt-rot-vis" type="button" class="mem-quiet-btn">${vaultState.rotateShowPlain ? "Hide" : "Show"}</button>` : ""}
        </div>
        ${
          sel.kind === "lock"
            ? `<textarea id="vt-rot-input" class="textarea-input mem-edit-ta" rows="4" required placeholder="Enter updated locked note or secret...">${esc(vaultState.rotateDraft)}</textarea>`
            : `<input id="vt-rot-input" class="text-input mono" type="${vaultState.rotateShowPlain ? "text" : "password"}" required autocomplete="off" value="${esc(vaultState.rotateDraft)}" placeholder="Paste rotated API key, token, or password...">`
        }
        <div class="mem-editor-foot">
          <span class="section-sub">Seals as version <strong class="num">v${verCount + 1}</strong> while keeping prior encrypted commitments verifiable.</span>
          <div style="display:flex;gap:8px">
            <button id="vt-rot-cancel" type="button" class="ghost-btn sm">Cancel</button>
            <button type="submit" class="primary-btn sm">Save rotated secret</button>
          </div>
        </div>
      </form>`
    : "";

  const connectedHTML = renderVaultConnectedMemoriesHTML(sel);
  const historyHTML = isHistoryVisible ? renderVaultHistorySectionHTML(sel) : "";
  const recordHTML = renderVaultRecordDisclosureHTML(sel, handleURI);

  return `
    <div class="mem-sheet-head">
      <div class="mem-prov-line">${provBits.join(` <span class="mem-dot-sep">·</span> `)}</div>
      ${actionsHTML}
    </div>
    ${staleNoticeHTML}
    ${shredConfirmHTML}
    <div class="vault-sheet-body">
      <div class="vault-title-block">
        <h2 class="vault-item-heading">${formatBreakableHeading(title)}</h2>
        ${sel.why ? `<p class="vault-item-why">${esc(sel.why)}</p>` : ""}
      </div>
      ${secretStageHTML}
      ${handleRowHTML}
      ${rotateEditorHTML}
    </div>
    ${connectedHTML}
    ${historyHTML}
    ${recordHTML}`;
}

function renderVaultConnectedMemoriesHTML(sel) {
  const links = Array.isArray(sel.linkedMemories) ? sel.linkedMemories : [];
  if (!links.length) return "";

  const rowsHTML = links
    .map((lk) => {
      const relLabel = lk.relation === "extracted_from" ? "Extracted from memory" : "Referenced by placeholder in";
      const loc = `${lk.space}#${lk.seq}`;
      return `
        <button type="button" class="mem-conn-row" data-vt-jump-space="${esc(lk.space)}" data-vt-jump-seq="${Number(lk.seq)}">
          <div class="mem-conn-main">
            <span class="mem-conn-title">${esc(lk.title || loc)}</span>
            <span class="mem-conn-meta">${esc(relLabel)} · <span class="mono">${esc(loc)}</span></span>
          </div>
          <span class="mem-conn-arrow">Read note →</span>
        </button>`;
    })
    .join("");

  return `
    <section class="mem-section" aria-label="Connected memories">
      <div class="mem-sec-head">
        <h3 class="mem-sec-title">Connected in Memory</h3>
      </div>
      <div class="mem-conn-list">${rowsHTML}</div>
    </section>`;
}

function renderVaultHistorySectionHTML(sel) {
  if (vaultState.historyLoading) {
    return `
      <section class="mem-section">
        <div class="mem-sec-head"><h3 class="mem-sec-title">Version history</h3></div>
        <div class="section-sub">Loading encrypted revision chain...</div>
      </section>`;
  }

  const versions = vaultState.historyVersions || [];
  const audit = vaultState.historyAudit || [];
  const orderedVers = [...versions].sort((a, b) => Number(b.version || 0) - Number(a.version || 0));

  const versionStepsHTML = orderedVers.length
    ? orderedVers
        .map((v) => {
          const ver = Number(v.version || 1);
          const who = v.authorLabel || "You";
          const age = v.createdAt ? `${formatAge(v.createdAt)} ago` : "";
          const fp = v.ehShort ? `Ciphertext ${v.ehShort}` : "";
          const ep = v.epoch ? `Epoch ${v.epoch}` : "";
          const ref = v.seq ? `${v.space || sel.space}#${v.seq}` : "";
          const metaBits = [v.summary || (ver === 1 ? "Initial sealed version" : "Rotated sealed version"), ref, ep, fp].filter(Boolean);
          return `
            <div class="mem-vstep${v.isActive ? " is-current" : ""}">
              <div class="mem-vrail"><span class="mem-vnode"></span></div>
              <div class="mem-vcontent">
                <div class="vault-vrow">
                  <span class="mem-vnum num">v${ver}</span>
                  <strong class="mem-vwho">${esc(who)}</strong>
                  ${v.isActive ? `<span class="mem-vtag">Current</span>` : ""}
                  <span class="mem-vsum">${esc(metaBits.join(" · "))}</span>
                  ${age ? `<span class="mem-vage num">${esc(age)}</span>` : ""}
                </div>
              </div>
            </div>`;
        })
        .join("")
    : `<div class="section-sub">Original sealed version (<code>v${Number(sel.version || 1)}</code>). Future rotations append a new encrypted version without exposing secret values.</div>`;

  const auditHTML = audit.length
    ? `<div class="vault-audit-block">
        <div class="mem-conn-label">Recent Vault activity</div>
        <div class="vault-audit-list">
          ${audit
            .slice(0, 6)
            .map((a) => {
              const age = a.createdAt ? `${formatAge(a.createdAt)} ago` : "";
              return `<div class="vault-audit-row">
                <span><strong>${esc(a.label)}</strong> · ${esc(a.actorLabel || "You")}${a.fingerprint ? ` · <span class="mono">${esc(a.fingerprint)}</span>` : ""}</span>
                <span class="section-sub num">${esc(age)}</span>
              </div>`;
            })
            .join("")}
        </div>
      </div>`
    : "";

  return `
    <section class="mem-section" aria-label="Version history">
      <div class="mem-sec-head">
        <div>
          <h3 class="mem-sec-title">Version history</h3>
          <p class="mem-sec-sub">Rotations append a new ciphertext commitment while keeping secret values hidden.</p>
        </div>
      </div>
      <div class="mem-vlist">${versionStepsHTML}</div>
      ${auditHTML}
    </section>`;
}

function renderVaultRecordDisclosureHTML(sel, handleURI) {
  const epoch = Number(sel.epoch || 1);
  const recordRef = sel.kind === "lock" && sel.seq ? `${sel.space}#${sel.seq}` : (handleURI || sel.name);
  const hasBatch = sel.batchN !== undefined && sel.batchN !== null && Number(sel.batchN) > 0;
  const isAnchored = Boolean(sel.anchorTxid || hasBatch);
  const anchorLabel = isAnchored ? "Timestamped" : "Sealed on device";

  const rows = [
    { k: "Record ID", v: recordRef, mono: true, copy: recordRef, full: String(recordRef || "").length > 30 },
    { k: "Privacy scope", v: `Vault · Project ${sel.space} · Key epoch ${epoch}` },
    { k: "AI visibility", v: sel.kind === "door" ? "Handle only (value never enters prompts)" : "Completely hidden from AI recall & exports" },
    { k: "Encryption", v: "ECDH + AES-256-GCM sealed on device (CLKA GGM lattice)" },
  ];

  const cipherCommit = sel.contentHash || sel.ehShort || "";
  if (cipherCommit) {
    rows.push({
      k: sel.kind === "lock" ? "Content hash (HDP)" : "Ciphertext commitment",
      v: shortHash(cipherCommit, 22),
      mono: true,
      copy: cipherCommit,
    });
  }
  if (sel.ehShort && sel.contentHash && sel.ehShort !== sel.contentHash.slice(0, sel.ehShort.length)) {
    rows.push({ k: "Envelope fingerprint", v: sel.ehShort, mono: true, copy: sel.ehShort });
  }
  if (sel.leaf) {
    rows.push({ k: "Merkle leaf", v: shortHash(sel.leaf, 22), mono: true, copy: sel.leaf });
  }
  if (sel.kind === "lock") {
    rows.push({
      k: "Timestamp status",
      v: sel.anchorTxid
        ? `${hasBatch ? `Batch #${Number(sel.batchN)} · ` : ""}Tx ${shortHash(sel.anchorTxid, 18)}`
        : "Signed on device (zero plaintext on-chain)",
      mono: Boolean(sel.anchorTxid),
      copy: sel.anchorTxid || "",
    });
  }

  return `
    <details class="mem-record"${vaultState.recordOpen ? " open" : ""}>
      <summary class="mem-record-summary">
        <span>Record <span class="mono">${esc(shortHash(recordRef, 32))}</span> · Epoch <span class="num">${epoch}</span> · ${esc(anchorLabel)}</span>
        <span class="mem-record-toggle">Record details</span>
      </summary>
      <div class="mem-record-body">
        <div class="mem-record-dl">
          ${rows
            .map(
              (row) => `<div class="mem-record-row${row.full ? " is-full" : ""}">
                <span class="mem-record-k">${esc(row.k)}</span>
                <span class="mem-record-v${row.mono ? " mono" : ""}">
                  ${
                    row.copy
                      ? `<button type="button" class="mem-copy-hash mono" data-vt-copy="${esc(row.copy)}" title="Click to copy full value">${esc(row.v)}</button>`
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

/* ---------------- FAST IN-PLACE SELECTION & EVENT HANDLERS ---------------- */

async function selectVaultItemFast(root, id, subpaths, hooks) {
  if (!id || id === vaultState.selectedId) return;
  clearVaultReveal();
  captureVaultListScroll(root);
  vaultState.selectedId = id;
  vaultState.rotatingId = "";
  vaultState.rotateDraft = "";
  vaultState.confirmShredId = "";
  vaultState.menuOpen = false;
  vaultState.historyOpen = null;

  root.querySelectorAll("[data-vt-id]").forEach((btn) => {
    btn.classList.toggle("is-selected", btn.dataset.vtId === id);
  });

  const visible = filteredVaultItems();
  const sel = visible.find((it) => it.id === id) || null;
  await fetchSelectedVaultHistory(sel, false);

  const sheet = root.querySelector("#vt-detail-stage");
  if (sheet && sel) {
    sheet.innerHTML = renderVaultSheetHTML(sel);
    bindVaultSheetEvents(root, visible, sel, subpaths, hooks);
    vaultState.lastFingerprint = computeVaultFingerprint(visible);
  } else {
    paintVaultInsideMemory(root, visible, sel, subpaths, hooks, true);
  }
}

function bindVaultToolbarEvents(root, subpaths, hooks) {
  const qIn = root.querySelector("#vt-q");
  const qClear = root.querySelector("#vt-q-clear");
  if (qIn) {
    qIn.oninput = () => {
      const val = qIn.value;
      if (qClear) qClear.classList.toggle("hidden", !val);
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(async () => {
        vaultState.search = val;
        vaultState.listScrollTop = 0;
        const visible = filteredVaultItems();
        if (!visible.some((it) => it.id === vaultState.selectedId)) {
          clearVaultReveal();
          vaultState.selectedId = visible[0]?.id || "";
        }
        const sel = visible.find((it) => it.id === vaultState.selectedId) || null;
        await fetchSelectedVaultHistory(sel, false);
        paintVaultInsideMemory(root, visible, sel, subpaths, hooks, true);
      }, 90);
    };
    qIn.onkeydown = (e) => {
      if (e.key === "Escape" && qIn.value) {
        e.stopPropagation();
        qIn.value = "";
        vaultState.search = "";
        const visible = filteredVaultItems();
        vaultState.selectedId = visible[0]?.id || "";
        paintVaultInsideMemory(root, visible, visible[0] || null, subpaths, hooks, true);
      }
    };
  }
  if (qClear) {
    qClear.onclick = () => {
      if (qIn) {
        qIn.value = "";
        qIn.focus();
      }
      vaultState.search = "";
      const visible = filteredVaultItems();
      vaultState.selectedId = visible[0]?.id || "";
      paintVaultInsideMemory(root, visible, visible[0] || null, subpaths, hooks, true);
    };
  }

  root.querySelectorAll("[data-vt-kind]").forEach((btn) => {
    btn.onclick = async () => {
      clearVaultReveal();
      vaultState.kindFilter = btn.dataset.vtKind || "all";
      vaultState.listScrollTop = 0;
      const visible = filteredVaultItems();
      if (!visible.some((it) => it.id === vaultState.selectedId)) {
        vaultState.selectedId = visible[0]?.id || "";
      }
      const sel = visible.find((it) => it.id === vaultState.selectedId) || null;
      await fetchSelectedVaultHistory(sel, false);
      paintVaultInsideMemory(root, visible, sel, subpaths, hooks, false);
    };
  });

  const subSel = root.querySelector("#vt-subpath");
  if (subSel) {
    subSel.onchange = async (e) => {
      clearVaultReveal();
      vaultState.subpathFilter = e.target.value || "";
      vaultState.listScrollTop = 0;
      const visible = filteredVaultItems();
      if (!visible.some((it) => it.id === vaultState.selectedId)) {
        vaultState.selectedId = visible[0]?.id || "";
      }
      const sel = visible.find((it) => it.id === vaultState.selectedId) || null;
      await fetchSelectedVaultHistory(sel, false);
      paintVaultInsideMemory(root, visible, sel, subpaths, hooks, false);
    };
  }
}

function bindVaultWorkspaceEvents(root, visible, sel, subpaths, hooks) {
  const retry = root.querySelector("#vt-retry-load");
  if (retry) retry.onclick = () => void renderVaultInsideMemory(root, {}, hooks);

  const clearBtn = root.querySelector("#vt-clear-filters");
  if (clearBtn) {
    clearBtn.onclick = () => {
      vaultState.search = "";
      vaultState.kindFilter = "all";
      vaultState.subpathFilter = "";
      if (hooks.onSelectProject) {
        hooks.onSelectProject("");
      } else {
        vaultState.spaceFilter = "";
        void renderVaultInsideMemory(root, { space: "" }, hooks);
      }
    };
  }

  const empAdd = root.querySelector("#vt-empty-add");
  if (empAdd) {
    empAdd.onclick = () => openNewVaultSecretModal({ space: vaultState.spaceFilter || state.activeSpace });
  }

  const items = Array.from(root.querySelectorAll("[data-vt-id]"));
  items.forEach((btn, idx) => {
    btn.onclick = () => void selectVaultItemFast(root, btn.dataset.vtId, subpaths, hooks);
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

  bindVaultSheetEvents(root, visible, sel, subpaths, hooks);
}

function bindVaultSheetEvents(root, visible, sel, subpaths, hooks) {
  const sheet = root.querySelector("#vt-detail-stage");
  if (!sheet || !sel) return;

  const repaintSheet = () => {
    sheet.innerHTML = renderVaultSheetHTML(sel);
    bindVaultSheetEvents(root, visible, sel, subpaths, hooks);
  };

  // Reveal 30s RAM-only
  const revBtn = sheet.querySelector("#vt-act-reveal");
  if (revBtn) {
    revBtn.onclick = async () => {
      if (vaultState.revealedId === sel.id) {
        clearVaultReveal();
        repaintSheet();
        return;
      }
      try {
        const res = await callVaultRPC({
          op: "vault.reveal",
          kind: sel.kind,
          space: sel.space,
          name: sel.name,
          seq: sel.seq || 0,
        });
        vaultState.revealedId = sel.id;
        vaultState.revealedValue = String(res.value || "");
        startRevealCountdown(root, () => {
          const curSheet = root.querySelector("#vt-detail-stage");
          if (curSheet) {
            curSheet.innerHTML = renderVaultSheetHTML(sel);
            bindVaultSheetEvents(root, visible, sel, subpaths, hooks);
          }
        });
        repaintSheet();
      } catch (err) {
        showToast(err.message, true);
      }
    };
  }

  const hideNow = sheet.querySelector("#vt-hide-revealed");
  if (hideNow) {
    hideNow.onclick = () => {
      clearVaultReveal();
      repaintSheet();
    };
  }

  const copyRev = sheet.querySelector("#vt-copy-revealed");
  if (copyRev) {
    copyRev.onclick = async () => {
      try {
        await navigator.clipboard.writeText(vaultState.revealedValue);
        showToast("Copied secret from RAM");
      } catch {
        showToast("Clipboard unavailable", true);
      }
    };
  }

  // Copy handle or hash
  const copyHandle = async (val, msg) => {
    try {
      await navigator.clipboard.writeText(val);
      showToast(msg);
    } catch {
      showToast("Clipboard unavailable", true);
    }
  };
  const inlineCopyHandle = sheet.querySelector("#vt-copy-handle-inline");
  if (inlineCopyHandle) {
    inlineCopyHandle.onclick = () => void copyHandle(inlineCopyHandle.dataset.handle, "Copied safe AI handle");
  }
  sheet.querySelectorAll("[data-vt-copy]").forEach((btn) => {
    btn.onclick = () => void copyHandle(btn.dataset.vtCopy, "Copied to clipboard");
  });

  // Rotate (supports BOTH Door handles and [!LOCK] notes!)
  const toggleRotate = () => {
    vaultState.menuOpen = false;
    vaultState.confirmShredId = "";
    vaultState.rotatingId = vaultState.rotatingId === sel.id ? "" : sel.id;
    vaultState.rotateDraft = "";
    vaultState.rotateShowPlain = false;
    repaintSheet();
    const inp = sheet.querySelector("#vt-rot-input");
    if (inp) inp.focus();
  };
  const rotBtn = sheet.querySelector("#vt-act-rotate");
  if (rotBtn) rotBtn.onclick = toggleRotate;
  const rotLink = sheet.querySelector("#vt-inline-rot-link");
  if (rotLink) rotLink.onclick = toggleRotate;

  const rotCancel = sheet.querySelector("#vt-rot-cancel");
  if (rotCancel) {
    rotCancel.onclick = () => {
      vaultState.rotatingId = "";
      vaultState.rotateDraft = "";
      repaintSheet();
    };
  }
  const rotVis = sheet.querySelector("#vt-rot-vis");
  if (rotVis) {
    rotVis.onclick = () => {
      const inp = sheet.querySelector("#vt-rot-input");
      if (inp) vaultState.rotateDraft = inp.value;
      vaultState.rotateShowPlain = !vaultState.rotateShowPlain;
      repaintSheet();
    };
  }
  const rotForm = sheet.querySelector("#vt-rotate-form");
  if (rotForm) {
    rotForm.onsubmit = async (ev) => {
      ev.preventDefault();
      const inp = sheet.querySelector("#vt-rot-input");
      const nextVal = inp ? inp.value.trim() : "";
      if (!nextVal) return;
      try {
        const res = await callVaultRPC({
          op: "vault.rotate",
          kind: sel.kind,
          space: sel.space,
          name: sel.name,
          seq: sel.seq || 0,
          value: nextVal,
        });
        vaultState.rotatingId = "";
        vaultState.rotateDraft = "";
        vaultState.historyId = "";
        vaultState.historyOpen = true;
        clearVaultReveal();
        const nextId = sel.kind === "lock" && res.seq ? `lock:${sel.space}#${Number(res.seq)}` : sel.id;
        showToast(`Rotated ${humanizeRawVaultTitle(sel)}`);
        await renderVaultInsideMemory(root, { selectId: nextId }, hooks);
      } catch (err) {
        showToast(err.message, true);
      }
    };
  }

  // History toggle
  const histBtn = sheet.querySelector("#vt-act-hist");
  if (histBtn) {
    histBtn.onclick = async () => {
      const verCount = Math.max(Number(sel.version || 1), vaultState.historyVersions.length || 1);
      const curOpen = vaultState.historyOpen === null ? verCount > 1 : Boolean(vaultState.historyOpen);
      if (curOpen) {
        vaultState.historyOpen = false;
        repaintSheet();
        return;
      }
      vaultState.historyOpen = true;
      vaultState.historyLoading = true;
      repaintSheet();
      await fetchSelectedVaultHistory(sel, true);
      vaultState.historyLoading = false;
      repaintSheet();
    };
  }

  // Overflow Menu (Rules deep-link + Shred)
  const menuBtn = sheet.querySelector("#vt-item-menu-btn");
  const menuPop = sheet.querySelector("#vt-item-pop");
  if (menuBtn && menuPop) {
    menuBtn.onclick = (e) => {
      e.stopPropagation();
      vaultState.menuOpen = !vaultState.menuOpen;
      menuPop.classList.toggle("hidden", !vaultState.menuOpen);
    };
    menuPop.onclick = (e) => e.stopPropagation();
  }

  const popCopy = sheet.querySelector("#vt-pop-copy-handle");
  if (popCopy) {
    popCopy.onclick = () => {
      vaultState.menuOpen = false;
      void copyHandle(sel.handle || `bsecret://${sel.space}/${sel.name}`, "Copied safe AI handle");
      repaintSheet();
    };
  }
  const popRuleItem = sheet.querySelector("#vt-pop-rule-item");
  if (popRuleItem) {
    popRuleItem.onclick = () => {
      vaultState.menuOpen = false;
      openVaultTargetInRules(sel.space, sel.name);
    };
  }
  const popRuleUnseal = sheet.querySelector("#vt-pop-rule-unseal");
  if (popRuleUnseal) {
    popRuleUnseal.onclick = () => {
      vaultState.menuOpen = false;
      openVaultTargetInRules(sel.space, "*");
    };
  }
  const popRuleSub = sheet.querySelector("#vt-pop-rule-sub");
  if (popRuleSub) {
    popRuleSub.onclick = () => {
      vaultState.menuOpen = false;
      const sub = inferItemSubpath(sel);
      openVaultTargetInRules(sel.space, sub ? `${sub}/*` : "*");
    };
  }
  const popShred = sheet.querySelector("#vt-pop-shred");
  if (popShred) {
    popShred.onclick = () => {
      vaultState.menuOpen = false;
      vaultState.rotatingId = "";
      vaultState.confirmShredId = sel.id;
      repaintSheet();
    };
  }

  const shredCancel = sheet.querySelector("#vt-shred-cancel");
  if (shredCancel) {
    shredCancel.onclick = () => {
      vaultState.confirmShredId = "";
      repaintSheet();
    };
  }
  const shredConfirm = sheet.querySelector("#vt-shred-confirm");
  if (shredConfirm) {
    shredConfirm.onclick = async () => {
      try {
        await callVaultRPC({
          op: "vault.shred",
          kind: sel.kind,
          space: sel.space,
          name: sel.name,
          seq: sel.seq || 0,
        });
        vaultState.confirmShredId = "";
        vaultState.selectedId = "";
        clearVaultReveal();
        showToast(`Shredded ${humanizeRawVaultTitle(sel)}`);
        await refreshAll();
        await renderVaultInsideMemory(root, {}, hooks);
      } catch (err) {
        showToast(err.message, true);
      }
    };
  }

  // Jump to Connected Memory note in Memories sub-tab
  sheet.querySelectorAll("[data-vt-jump-seq]").forEach((btn) => {
    btn.onclick = () => {
      clearVaultReveal();
      const targetSpace = btn.dataset.vtJumpSpace || sel.space;
      const targetSeq = Number(btn.dataset.vtJumpSeq || 0);
      if (targetSeq > 0) {
        switchTab("memory", { subtab: "notes", space: vaultState.spaceFilter ? targetSpace : "", selectSeq: targetSeq, selectSpace: targetSpace });
      }
    };
  });

  const recDetails = sheet.querySelector(".mem-record");
  if (recDetails) {
    recDetails.ontoggle = () => {
      vaultState.recordOpen = recDetails.open;
    };
  }
}
