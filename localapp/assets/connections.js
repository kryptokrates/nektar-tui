import { state, apiFetch, showToast, refreshAll } from "./app.js";

export const KNOWN_AGENT_LABELS = {
  claude: "Claude Code",
  "claude-desktop": "Claude Desktop",
  cursor: "Cursor",
  codex: "Codex",
  devin: "Devin",
  gemini: "Gemini CLI",
  antigravity: "Antigravity",
  hermes: "Hermes",
  openclaw: "OpenClaw",
  openbot: "OpenBot",
  vscode: "VS Code (Copilot)",
  windsurf: "Windsurf",
  zed: "Zed",
  kiro: "Kiro",
  opencode: "OpenCode",
  goose: "Goose",
  copilot: "GitHub Copilot CLI",
  cline: "Cline",
  "roo-code": "Roo Code",
  continue: "Continue",
};

const TOP_TIER_IDS = new Set([
  "claude-desktop",
  "claude",
  "codex",
  "hermes",
  "cursor",
  "antigravity",
  "vscode",
  "devin",
  "windsurf",
  "gemini",
  "openclaw",
  "openbot",
]);

const DEFAULT_LAYERS = {
  "claude-desktop": "Desktop App",
  claude: "Terminal CLI",
  codex: "Desktop & CLI",
  hermes: "24/7 Assistant",
  cursor: "AI IDE",
  antigravity: "AI IDE",
  vscode: "AI IDE",
  devin: "Desktop & CLI",
  windsurf: "AI IDE",
  gemini: "Terminal CLI",
  openclaw: "24/7 Assistant",
  openbot: "Desktop App",
  zed: "AI IDE",
  kiro: "AI IDE",
  copilot: "Terminal CLI",
  cline: "AI IDE",
  "roo-code": "AI IDE",
  goose: "Desktop & CLI",
  opencode: "Terminal CLI",
  continue: "AI IDE",
};

const NON_AGENT_ACTORS = new Set([
  "",
  "gate",
  "judge",
  "memory",
  "owner",
  "human",
  "you",
  "http",
  "cli",
  "local",
  "local-browser",
  "browser",
  "obsidian",
  "owner:obsidian",
  "share",
  "system",
  "agent",
  "mcp",
  "ui",
  "api",
  "desktop",
  "nektar",
  "nektar-memory",
]);

export function normAgentID(raw) {
  let s = String(raw || "").toLowerCase().trim();
  if (!s) return "";
  if (s.startsWith("owner:") || s.startsWith("local-") || s.startsWith("browser:")) {
    return "";
  }
  s = s.replace(/^(mcp|dock|hook|http|local|cli)[:/]+/, "");
  if (NON_AGENT_ACTORS.has(s)) return "";
  const slug = s.replace(/[\s_]+/g, "-");
  if (NON_AGENT_ACTORS.has(slug)) return "";
  if (["claude", "claude-code", "claudecode"].includes(slug)) return "claude";
  if (["claude-desktop", "claudedesktop"].includes(slug)) return "claude-desktop";
  if (["codex", "codex-cli", "codexcli", "codex-desktop"].includes(slug)) return "codex";
  if (["devin", "devin-cli", "devin-desktop"].includes(slug)) return "devin";
  if (["gemini", "gemini-cli", "geminicli"].includes(slug)) return "gemini";
  if (["antigravity", "agy"].includes(slug)) return "antigravity";
  if (["hermes", "hermes-agent", "hermesagent", "hermes-desktop"].includes(slug)) return "hermes";
  if (["openclaw", "open-claw"].includes(slug)) return "openclaw";
  if (["openbot", "open-bot"].includes(slug) || slug.startsWith("openbot-(")) return "openbot";
  if (["cursor", "cursor-ide"].includes(slug)) return "cursor";
  if (["vscode", "vs-code"].includes(slug)) return "vscode";
  if (["copilot", "github-copilot-cli"].includes(slug)) return "copilot";
  if (["kiro", "kiro-ide"].includes(slug)) return "kiro";
  return slug;
}

export function isNonAgentActor(raw) {
  return normAgentID(raw) === "";
}

export function friendlyActorLabel(raw) {
  const s = String(raw || "").trim();
  const low = s.toLowerCase();
  if (!s || low === "owner" || low === "human" || low === "you" || low === "local" || low === "local-browser") {
    return "you";
  }
  if (low === "owner:obsidian" || low === "obsidian") {
    return "you (Obsidian)";
  }
  if (low === "http" || low === "cli" || low === "api") {
    return "local CLI";
  }
  const id = normAgentID(s);
  if (!id) return "you";
  return KNOWN_AGENT_LABELS[id] || s;
}

function normalizeTimestampMs(val) {
  const n = Number(val || 0);
  if (!n || Number.isNaN(n)) return 0;
  return n > 1e11 ? n : n * 1000;
}

// syncConnectionsState reconciles /api/judge/v1/connections records, cached live probe results,
// and /api/memory/v1/dock/clients fallback while enforcing strict zero-false-positive rules:
// uninstalled apps and broken/needs_repair configs are NEVER marked connected.
export function syncConnectionsState(connPayload, fallbackClients = []) {
  const probesById = state.connectionProbesById || {};
  const rawList = Array.isArray(connPayload && connPayload.connections) ? connPayload.connections : null;
  const out = [];

  if (rawList && rawList.length > 0) {
    for (const r of rawList) {
      const id = normAgentID(r.id) || String(r.id || "").toLowerCase();
      if (!id) continue;
      out.push(buildMergedRecord(id, r, probesById[id] || null));
    }
  } else {
    for (const c of fallbackClients || []) {
      const id = normAgentID(c.id) || String(c.id || "").toLowerCase();
      if (!id || ["openai", "open-webui", "postman"].includes(id)) continue;
      const hasIssues = Array.isArray(c.issues) && c.issues.length > 0;
      const badHealth = ["not_installed", "not_detected", "needs_repair", "disabled", "skill_only"].includes(String(c.health || ""));
      const appInstalled = c.appInstalled !== undefined
        ? Boolean(c.appInstalled)
        : Boolean(c.binaryFound || (c.detected && c.health !== "not_detected" && c.health !== "not_installed"));
      let status = "not_installed";
      if (appInstalled) {
        if (!c.docked) status = "available";
        else if (hasIssues || badHealth) status = "needs_repair";
        else if (Number(c.lastSeenAt || 0) > 0) status = "verified";
        else status = "configured";
      }
      const synthetic = {
        id,
        label: KNOWN_AGENT_LABELS[id] || c.label || id,
        layer: DEFAULT_LAYERS[id] || "AI Tool",
        topTier: TOP_TIER_IDS.has(id),
        status,
        connected: appInstalled && Boolean(c.docked) && !hasIssues && !badHealth,
        appInstalled,
        appBinaryPath: c.appBinaryPath || "",
        docked: Boolean(c.docked),
        configPath: c.configPath || "",
        requiresRestart: Boolean(c.requiresRestart),
        hooksSupported: c.hooksEnabled !== undefined,
        hooksConfigured: Boolean(c.hooksEnabled),
        hooksOk: Boolean(c.hooksEnabled) && !hasIssues,
        lastSeenAt: normalizeTimestampMs(c.lastSeenAt),
        calls: Number(c.calls || 0),
        issues: Array.isArray(c.issues) ? c.issues : [],
        summary: hasIssues ? c.issues[0] : (status === "available" ? "Installed on this machine, ready to connect" : ""),
      };
      out.push(buildMergedRecord(id, synthetic, probesById[id] || null));
    }
  }

  state.connections = out;
  return out;
}

function buildMergedRecord(id, base, probe) {
  const shortLabel = KNOWN_AGENT_LABELS[id] || base.label || id;
  const label = (probe && probe.label) || base.label || shortLabel;
  const layer = (probe && probe.layer) || base.layer || DEFAULT_LAYERS[id] || "AI Tool";
  const topTier = probe && probe.topTier !== undefined
    ? Boolean(probe.topTier)
    : (base.topTier !== undefined ? Boolean(base.topTier) : TOP_TIER_IDS.has(id));
  const surfaces = (probe && Array.isArray(probe.surfaces) && probe.surfaces.length > 0)
    ? probe.surfaces
    : (Array.isArray(base.surfaces) ? base.surfaces : []);
  const appInstalled = probe ? Boolean(probe.appInstalled) : Boolean(base.appInstalled);
  const docked = probe ? Boolean(probe.docked) : Boolean(base.docked);
  const issues = (probe && Array.isArray(probe.issues) && probe.issues.length > 0)
    ? probe.issues
    : (Array.isArray(base.issues) ? base.issues : []);

  let status = base.status || "not_installed";
  let connected = Boolean(base.connected);
  let mcpTested = Boolean(base.mcpTested);
  let mcpOk = Boolean(base.mcpOk);
  let mcpToolCallOk = Boolean(base.mcpToolCallOk);
  let mcpToolsCount = Number(base.mcpToolsCount || 0);
  let mcpLatencyMs = Number(base.mcpLatencyMs || 0);
  let nativeCheckTested = Boolean(base.nativeCheckTested);
  let nativeCheckOk = Boolean(base.nativeCheckOk);
  let nativeCheckDetail = base.nativeCheckDetail || "";
  let hooksTested = Boolean(base.hooksTested);
  let hooksOk = Boolean(base.hooksOk);
  let gateTested = Boolean(base.gateTested);
  let gateOk = Boolean(base.gateOk);
  let testedAtUnixMs = Number(base.testedAtUnixMs || 0);
  let summary = base.summary || "";
  let checks = Array.isArray(base.checks) ? base.checks : [];

  if (probe && Boolean(probe.docked) === docked && Boolean(probe.appInstalled) === appInstalled) {
    status = probe.status || status;
    connected = Boolean(probe.connected && probe.status === "verified" && probe.mcpOk);
    mcpTested = Boolean(probe.mcpTested);
    mcpOk = Boolean(probe.mcpOk);
    mcpToolCallOk = Boolean(probe.mcpToolCallOk);
    mcpToolsCount = Number(probe.mcpToolsCount || mcpToolsCount);
    mcpLatencyMs = Number(probe.mcpLatencyMs || mcpLatencyMs);
    nativeCheckTested = Boolean(probe.nativeCheckTested);
    nativeCheckOk = Boolean(probe.nativeCheckOk);
    nativeCheckDetail = probe.nativeCheckDetail || nativeCheckDetail;
    hooksTested = Boolean(probe.hooksTested);
    hooksOk = Boolean(probe.hooksOk);
    gateTested = Boolean(probe.gateTested);
    gateOk = Boolean(probe.gateOk);
    testedAtUnixMs = Number(probe.testedAtUnixMs || testedAtUnixMs);
    summary = probe.summary || summary;
    if (Array.isArray(probe.checks) && probe.checks.length > 0) {
      checks = probe.checks;
    }
  }

  // Final fail-closed safety guard: never report connected if not installed, undocked, or carrying issues.
  if (!appInstalled) {
    status = "not_installed";
    connected = false;
  } else if (!docked) {
    status = "available";
    connected = false;
  } else if (issues.length > 0 || status === "needs_repair" || (mcpTested && !mcpOk) || (nativeCheckTested && !nativeCheckOk)) {
    status = "needs_repair";
    connected = false;
  }

  const lastSeenMs = Math.max(
    normalizeTimestampMs(base.lastSeenAt),
    normalizeTimestampMs(probe && probe.lastSeenAt),
    Number((state.lastPulseByAgent && state.lastPulseByAgent[id]) || 0)
  );
  const rawSession = (probe && probe.sessionState) || base.sessionState || "";
  const ageMs = lastSeenMs > 0 ? Math.max(0, Date.now() - lastSeenMs) : Infinity;
  const sessionState = ageMs <= 15000
    ? "active_turn"
    : (rawSession || (ageMs <= 900000 ? "idle_session" : (lastSeenMs > 0 && ageMs <= 86400000 ? "recent" : "inactive")));
  const configState = (probe && probe.configState) || base.configState || status;
  const boundRuleSpace = (probe && probe.boundRuleSpace) || base.boundRuleSpace || "";
  const hookBinarySha256 = (probe && probe.hookBinarySha256) || base.hookBinarySha256 || "";

  return {
    id,
    label,
    shortLabel,
    layer,
    topTier,
    surfaces,
    status,
    configState,
    sessionState,
    boundRuleSpace,
    hookBinarySha256,
    connected,
    liveVerified: Boolean(connected && mcpTested && mcpOk),
    appInstalled,
    appBinaryPath: (probe && probe.appBinaryPath) || base.appBinaryPath || "",
    docked,
    configPath: base.configPath || (probe && probe.configPath) || "",
    requiresRestart: Boolean(base.requiresRestart || (probe && probe.requiresRestart)),
    mcpTested,
    mcpOk,
    mcpToolCallOk,
    mcpCommand: (probe && probe.mcpCommand) || base.mcpCommand || "",
    mcpToolsCount,
    mcpLatencyMs,
    nativeCheckTested,
    nativeCheckOk,
    nativeCheckDetail,
    hooksSupported: Boolean(base.hooksSupported || (probe && probe.hooksSupported)),
    hooksConfigured: Boolean(base.hooksConfigured || (probe && probe.hooksConfigured)),
    hooksTested,
    hooksOk,
    gateTested,
    gateOk,
    armed: Boolean((base.hooksConfigured && hooksOk) || gateOk),
    calls: Math.max(Number(base.calls || 0), Number((probe && probe.calls) || 0)),
    lastSeenMs,
    issues,
    checks,
    summary,
    testedAtUnixMs,
  };
}

function decorateWithPulse(rec, nowMs) {
  const pulseAt = Number((state.lastPulseByAgent && state.lastPulseByAgent[rec.id]) || 0);
  const hot = nowMs - pulseAt < 4000;
  let sub = "Verified";
  if (rec.liveVerified) {
    sub = rec.mcpToolsCount > 0 ? `Verified · ${rec.mcpToolsCount} tools` : "Verified live";
  } else if (rec.status === "configured") {
    sub = "Configured";
  } else if (rec.status === "needs_repair") {
    sub = "Needs repair";
  } else if (rec.status === "available") {
    sub = "Ready to connect";
  }
  return Object.assign({}, rec, { hot, sub });
}

// getVerifiedConnections returns ONLY genuinely installed, passing AI connections.
export function getVerifiedConnections(nowMs = Date.now()) {
  const list = (state.connections || [])
    .filter((c) => c.appInstalled && c.connected && c.status !== "needs_repair" && c.status !== "not_installed")
    .map((c) => decorateWithPulse(c, nowMs));
  list.sort((a, b) => (Number(b.liveVerified) - Number(a.liveVerified)) || (b.lastSeenMs - a.lastSeenMs) || a.shortLabel.localeCompare(b.shortLabel));
  return list;
}

export function collectConnectedAgents(nowMs = Date.now()) {
  return getVerifiedConnections(nowMs);
}

export function getNeedsRepairConnections(nowMs = Date.now()) {
  return (state.connections || [])
    .filter((c) => c.appInstalled && c.status === "needs_repair")
    .map((c) => decorateWithPulse(c, nowMs))
    .sort((a, b) => a.shortLabel.localeCompare(b.shortLabel));
}

export function getAvailableConnections(nowMs = Date.now()) {
  return (state.connections || [])
    .filter((c) => c.appInstalled && !c.docked && c.status === "available")
    .map((c) => decorateWithPulse(c, nowMs))
    .sort((a, b) => a.shortLabel.localeCompare(b.shortLabel));
}

export function getInstalledConnections(nowMs = Date.now()) {
  return (state.connections || [])
    .filter((c) => c.appInstalled)
    .map((c) => decorateWithPulse(c, nowMs))
    .sort((a, b) => {
      const rank = (x) => (x.connected ? 0 : x.status === "needs_repair" ? 1 : 2);
      return (rank(a) - rank(b)) || a.shortLabel.localeCompare(b.shortLabel);
    });
}

export function getTopUninstalledConnections() {
  return (state.connections || [])
    .filter((c) => !c.appInstalled && c.topTier)
    .sort((a, b) => a.shortLabel.localeCompare(b.shortLabel));
}

export function getOtherUninstalledConnections() {
  return (state.connections || [])
    .filter((c) => !c.appInstalled && !c.topTier)
    .sort((a, b) => a.shortLabel.localeCompare(b.shortLabel));
}

export function getNotInstalledConnections() {
  return (state.connections || [])
    .filter((c) => !c.appInstalled)
    .sort((a, b) => a.shortLabel.localeCompare(b.shortLabel));
}

let activeProbePromise = null;

// runLiveConnectionProbe executes real 4-stage verification (host surface check, MCP initialize +
// tools/list + live tools/call, native AI CLI check, and BRC-104 gate test) across installed AIs.
export async function runLiveConnectionProbe({ clientId = "", silent = false, onUpdate = null } = {}) {
  if (activeProbePromise && !clientId) {
    return activeProbePromise;
  }
  state.connectionsTesting = true;
  state.connectionsTestingClient = clientId || "";
  if (onUpdate) onUpdate();

  const task = (async () => {
    try {
      const resp = await apiFetch("/api/host/test-connections", {
        method: "POST",
        body: clientId ? { clientId } : {},
      });
      const list = Array.isArray(resp && resp.connections) ? resp.connections : [];
      const nextMap = Object.assign({}, state.connectionProbesById || {});
      for (const item of list) {
        const id = normAgentID(item.id) || String(item.id || "").toLowerCase();
        if (id) nextMap[id] = item;
      }
      state.connectionProbesById = nextMap;
      state.connectionsLastTestedMs = Number((resp && resp.checkedUnixMs) || Date.now());
      if (!clientId && list.length > 0) {
        syncConnectionsState(resp, state.clients);
      } else {
        syncConnectionsState({ connections: state.connections }, state.clients);
      }

      if (!silent) {
        if (clientId) {
          const hit = state.connections.find((c) => c.id === normAgentID(clientId));
          if (hit && !hit.appInstalled) {
            showToast(`${hit.shortLabel} is not installed on this computer`, true);
          } else if (hit && hit.connected) {
            showToast(`${hit.shortLabel || hit.label} is connected and responding${hit.mcpLatencyMs ? ` (${hit.mcpLatencyMs}ms)` : ""}`);
          } else if (hit) {
            showToast(`${hit.shortLabel || hit.label}: ${hit.summary || "Connection needs attention"}`, true);
          }
        } else {
          const okCnt = getVerifiedConnections().length;
          const repCnt = getNeedsRepairConnections().length;
          if (repCnt > 0) {
            showToast(`${okCnt} connected, ${repCnt} need attention`, true);
          } else if (okCnt > 0) {
            showToast(`All ${okCnt} installed AI tools are connected and working`);
          } else {
            showToast("No connected AI tools responded", true);
          }
        }
      }
      return resp;
    } catch (err) {
      if (!silent) {
        showToast(err.message || "Could not run live connection test", true);
      }
      return null;
    } finally {
      state.connectionsTesting = false;
      state.connectionsTestingClient = "";
      activeProbePromise = null;
      if (onUpdate) onUpdate();
    }
  })();

  if (!clientId) activeProbePromise = task;
  return task;
}

// repairAndTestConnection wires/repairs an installed AI client (pinning absolute binary paths across
// Desktop & CLI config files) and immediately executes a 4-stage live verification test.
export async function repairAndTestConnection(clientId = "", onUpdate = null) {
  state.connectionsTesting = true;
  state.connectionsTestingClient = clientId || "__all__";
  if (onUpdate) onUpdate();
  try {
    await apiFetch("/api/host/connect-agent", {
      method: "POST",
      body: { agentId: clientId || "" },
    });
    await refreshAll();
    await runLiveConnectionProbe({ clientId, silent: false, onUpdate });
  } catch (err) {
    state.connectionsTesting = false;
    state.connectionsTestingClient = "";
    showToast(err.message || "Could not repair connection", true);
    if (onUpdate) onUpdate();
  }
}
