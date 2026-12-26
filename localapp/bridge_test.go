package localapp

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBridgeSessionAuthHostGuardAndLoopbackProxy(t *testing.T) {
	var gotJudgeBearer, gotMemBearer, gotMemEscapedPath string
	mockJudge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotJudgeBearer = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"network":"main"}`))
	}))
	defer mockJudge.Close()

	mockMem := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMemBearer = r.Header.Get("Authorization")
		gotMemEscapedPath = r.URL.EscapedPath()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"app":"nektar-memory"}`))
	}))
	defer mockMem.Close()

	curMode := ModeGuardrail
	b, err := newBridgeServer(Config{
		Version: "1.3.0-test",
		Network: "main",
		DataDir: t.TempDir(),
		CWD:     t.TempDir(),
		ResolveEndpoints: func() Endpoints {
			return Endpoints{
				JudgeURL:    mockJudge.URL,
				JudgeToken:  "judge-op-tok",
				MemoryURL:   mockMem.URL,
				MemoryToken: "mem-http-tok",
			}
		},
		LoadDiscipline: func() DisciplineInfo {
			return DisciplineInfo{RequireVerify: curMode == ModeStrict, TDD: curMode == ModeStrict}
		},
		SetMode: func(_ context.Context, m RuleMode, _ string) (string, error) {
			curMode = m
			return "ok", nil
		},
		VerifyPayload: func(_ context.Context, filename string, rawBytes []byte, textInput string) (string, error) {
			if len(rawBytes) > 0 {
				return "verified:" + filename, nil
			}
			return "verified:" + textInput, nil
		},
	})
	if err != nil {
		t.Fatalf("newBridgeServer: %v", err)
	}
	defer b.close()

	cli := &http.Client{}

	// 1. Static embedded index.html loads on exact loopback Host, rejects DNS-rebinding Host.
	respIndex, err := cli.Get(b.baseURL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	rawIndex, _ := io.ReadAll(respIndex.Body)
	_ = respIndex.Body.Close()
	if respIndex.StatusCode != http.StatusOK || !strings.Contains(string(rawIndex), "tab-memory") || !strings.Contains(string(rawIndex), "tab-law") || !strings.Contains(string(rawIndex), "/logo.svg") {
		t.Fatalf("expected Startpage-Unified Control Panel HTML, got code=%d len=%d", respIndex.StatusCode, len(rawIndex))
	}
	respFont, err := cli.Get(b.baseURL + "/fonts/plus-jakarta-sans-latin.woff2")
	if err != nil {
		t.Fatalf("GET offline WOFF2 font: %v", err)
	}
	fontBytes, _ := io.ReadAll(respFont.Body)
	_ = respFont.Body.Close()
	if respFont.StatusCode != http.StatusOK || len(fontBytes) < 20_000 {
		t.Fatalf("expected embedded offline WOFF2 font (>=20KB), got code=%d len=%d", respFont.StatusCode, len(fontBytes))
	}

	rebindReq, _ := http.NewRequest(http.MethodGet, b.baseURL+"/", nil)
	rebindReq.Host = "evil.attacker.invalid"
	respRebind, err := cli.Do(rebindReq)
	if err != nil {
		t.Fatalf("rebind req: %v", err)
	}
	_ = respRebind.Body.Close()
	if respRebind.StatusCode != http.StatusForbidden {
		t.Fatalf("SECURITY REGRESSION: expected 403 on DNS-rebinding Host header, got %d", respRebind.StatusCode)
	}

	// 2. /api/host/state without X-Nektar-App-Session MUST fail closed with 401.
	respNoAuth, err := cli.Get(b.baseURL + "/api/host/state")
	if err != nil {
		t.Fatal(err)
	}
	_ = respNoAuth.Body.Close()
	if respNoAuth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("SECURITY REGRESSION: expected 401 without session token, got %d", respNoAuth.StatusCode)
	}

	doAuth := func(method, path string, body any) (int, map[string]any) {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req, _ := http.NewRequest(method, b.baseURL+path, &buf)
		req.Header.Set(sessionHeaderName, b.sessionTok)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		r, rErr := cli.Do(req)
		if rErr != nil {
			t.Fatalf("%s %s: %v", method, path, rErr)
		}
		defer func() { _ = r.Body.Close() }()
		var out map[string]any
		_ = json.NewDecoder(r.Body).Decode(&out)
		return r.StatusCode, out
	}

	// 3. Authenticated state, persistent alert dismissal, mode switch, and loopback token injection.
	code, stOut := doAuth(http.MethodGet, "/api/host/state", nil)
	if code != http.StatusOK || stOut["mode"] != string(ModeGuardrail) {
		t.Fatalf("expected Guardrail state, got code=%d out=%+v", code, stOut)
	}
	code, _ = doAuth(http.MethodPost, "/api/host/dismiss", map[string]any{"key": "drifted", "fingerprint": "drifted:3"})
	if code != http.StatusOK {
		t.Fatalf("dismiss failed: %d", code)
	}
	code, modeOut := doAuth(http.MethodPost, "/api/host/mode", map[string]any{"mode": "Strict"})
	if code != http.StatusOK || modeOut["mode"] != string(ModeStrict) {
		t.Fatalf("mode switch failed: code=%d out=%+v", code, modeOut)
	}

	code, _ = doAuth(http.MethodGet, "/api/judge/v1/status", nil)
	if code != http.StatusOK || gotJudgeBearer != "Bearer judge-op-tok" {
		t.Fatalf("judge proxy failed to inject server-side bearer token: code=%d bearer=%q", code, gotJudgeBearer)
	}
	code, _ = doAuth(http.MethodGet, "/api/memory/v1/health", nil)
	if code != http.StatusOK || gotMemBearer != "Bearer mem-http-tok" {
		t.Fatalf("memory proxy failed to inject server-side bearer token: code=%d bearer=%q", code, gotMemBearer)
	}
	// Verify parameterless /api/memory/v1/rpc proxy works without URL parameters.
	code, _ = doAuth(http.MethodPost, "/api/memory/v1/rpc", map[string]any{"op": "memory.feed"})
	if code != http.StatusOK || gotMemEscapedPath != "/v1/rpc" {
		t.Fatalf("memory /v1/rpc proxy failed: code=%d got=%q", code, gotMemEscapedPath)
	}

	code, vOut := doAuth(http.MethodPost, "/api/host/verify", map[string]any{
		"filename":      "verdict.receipt.json",
		"payloadBase64": base64.StdEncoding.EncodeToString([]byte(`{"ok":true}`)),
	})
	if code != http.StatusOK || vOut["ok"] != true || vOut["detail"] != "verified:verdict.receipt.json" {
		t.Fatalf("expected in-memory /api/host/verify to succeed without path prompt, got code=%d out=%+v", code, vOut)
	}
}

func TestBridgeTestRuleWithToolAndEmbeddedEightTemplates(t *testing.T) {
	var gotTool, gotInput, gotSpace string
	b, err := newBridgeServer(Config{
		Version: "1.3.0-test",
		Network: "main",
		DataDir: t.TempDir(),
		CWD:     t.TempDir(),
		TestRuleWithTool: func(_ context.Context, space, tool, input string) (RuleTestResult, error) {
			gotSpace, gotTool, gotInput = space, tool, input
			return RuleTestResult{
				Input:   input,
				Tool:    tool,
				Space:   space,
				Verdict: "DENIED",
				Reason:  "Blocked MCP server stripe",
				Receipt: "nektarr1.test",
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("newBridgeServer: %v", err)
	}
	defer b.close()

	cli := &http.Client{}
	respJS, err := cli.Get(b.baseURL + "/law_view.js")
	if err != nil {
		t.Fatalf("GET /law_view.js: %v", err)
	}
	rawJS, _ := io.ReadAll(respJS.Body)
	_ = respJS.Body.Close()
	jsText := string(rawJS)
	for _, want := range []string{
		"forbid_cmd", "forbid_write", "forbid_read", "forbid_delete",
		"forbid_network", "forbid_mcp", "forbid_door", "forbid_untrusted_memory",
		"/api/judge/v1/ilang/custom-rules",
		"/api/judge/v1/ilang/custom-rules/toggle",
		"/api/judge/v1/rules/sets",
		"law-unified-grid",
		"Rule Sets",
	} {
		if !strings.Contains(jsText, want) {
			t.Fatalf("embedded law_view.js missing %q", want)
		}
	}
	if strings.Contains(jsText, "data-law-subtab") {
		t.Fatal("regression: law_view.js still renders split Create/Manage sub-tabs instead of unified graph window")
	}
	if strings.Contains(jsText, "action:${action}") {
		t.Fatal("regression: law_view.js still emits broken action:${action} in buildTemplateILang")
	}

	var buf bytes.Buffer
	_ = json.NewEncoder(&buf).Encode(map[string]any{
		"space": "project/nektar",
		"tool":  "mcp",
		"input": "mcp__stripe__create_refund",
	})
	req, _ := http.NewRequest(http.MethodPost, b.baseURL+"/api/host/test-rule", &buf)
	req.Header.Set(sessionHeaderName, b.sessionTok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := cli.Do(req)
	if err != nil {
		t.Fatalf("POST /api/host/test-rule: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK || gotTool != "mcp" || gotInput != "mcp__stripe__create_refund" || gotSpace != "project/nektar" {
		t.Fatalf("unexpected TestRuleWithTool dispatch: code=%d space=%q tool=%q input=%q", resp.StatusCode, gotSpace, gotTool, gotInput)
	}

	// Verify airy zero-duplication Proofs tab is embedded cleanly (pure offline verifier + signed causal trail; zero Memory note feed or unsigned gate noise).
	respProofs, err := cli.Get(b.baseURL + "/proofs_market.js")
	if err != nil {
		t.Fatalf("GET /proofs_market.js: %v", err)
	}
	rawProofs, _ := io.ReadAll(respProofs.Body)
	_ = respProofs.Body.Close()
	proofsJS := string(rawProofs)
	for _, want := range []string{"Verify a proof", "Signed proofs", "Save .receipt.json", "Check live freshness", "History in this chain", "payloadBase64", "humanizeRuleSummary"} {
		if !strings.Contains(proofsJS, want) {
			t.Fatalf("embedded proofs_market.js missing %q", want)
		}
	}
	for _, legacy := range []string{"Proof Card ·", "Recent Memory Activity", "Kept Private on Your Machine", "Verify a receipt", "Your receipts", "Get receipt", "Valid receipt", "loadSpaceNotesForProofs", "Local gate log", ".zip"} {
		if strings.Contains(proofsJS, legacy) {
			t.Fatalf("regression: embedded proofs_market.js still contains legacy %q", legacy)
		}
	}

	// Verify zero user-facing "receipt" or legacy "Working Memory" / "Locked Vault" labels remain across all embedded desktop UI assets.
	for _, asset := range []string{"/app.js", "/connections.js", "/live_hub.js", "/law_view.js", "/rule_builder.js", "/rule_flow_canvas.js", "/rules_studio.js", "/memory_view.js", "/vault_view.js", "/proofs_market.js", "/wallet_view.js"} {
		r, err := cli.Get(b.baseURL + asset)
		if err != nil {
			t.Fatalf("GET %s: %v", asset, err)
		}
		raw, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		body := string(raw)
		for _, legacy := range []string{
			"Check Receipt", "Copy Receipt", "Linked Receipts", "Verified receipt",
			"Copied receipt", "Verify a receipt", "Your receipts", "Get receipt",
			"Valid receipt", "Invalid receipt", "nektarr1.* receipts",
			"Working Memory", "Locked Vault",
			"Access Zone", "Handoff Key", "Memory-Pack", "Proof Card",
		} {
			if strings.Contains(body, legacy) {
				t.Fatalf("regression: %s still contains user-facing legacy string %q", asset, legacy)
			}
		}
	}

	// Verify offline XYFlow + Dagre interactive graph bundle and stylesheet are embedded and served cleanly.
	for _, vendorAsset := range []string{"/vendor/xyflow_dagre.js", "/vendor/xyflow.css"} {
		rv, err := cli.Get(b.baseURL + vendorAsset)
		if err != nil {
			t.Fatalf("GET %s: %v", vendorAsset, err)
		}
		vBytes, _ := io.ReadAll(rv.Body)
		_ = rv.Body.Close()
		if rv.StatusCode != http.StatusOK || len(vBytes) < 10_000 {
			t.Fatalf("expected embedded %s (>=10KB), got code=%d len=%d", vendorAsset, rv.StatusCode, len(vBytes))
		}
	}
}

func TestMemoryViewAiryLineageNoTabDuplicates(t *testing.T) {
	b, err := newBridgeServer(Config{
		Version: "1.3.0-test",
		Network: "main",
		DataDir: t.TempDir(),
		CWD:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("newBridgeServer: %v", err)
	}
	defer b.close()

	cli := &http.Client{}
	r, err := cli.Get(b.baseURL + "/memory_view.js")
	if err != nil {
		t.Fatalf("GET /memory_view.js: %v", err)
	}
	raw, _ := io.ReadAll(r.Body)
	_ = r.Body.Close()
	memJS := string(raw)

	// 1. Required exports, non-destructive arXiv:2506.13246v1 lineage timeline, AORG connections, and progressive record disclosure.
	for _, want := range []string{
		"export async function renderMemoryView",
		"export function freshnessBadgeClass",
		"export function formatFreshnessVerdict",
		"export function renderFreshnessUTXOPanel",
		"Version history",
		"Connected memories",
		"Record details",
		"Content hash (HDP)",
		"Merkle leaf",
		"Key epoch",
		"Open in Proofs",
		"Restore as v",
		"qIn.oninput",
	} {
		if !strings.Contains(memJS, want) {
			t.Fatalf("embedded memory_view.js missing expected airy/lineage contract %q", want)
		}
	}

	// 2. Zero cross-tab duplicates, zero raw JSON dumps, zero em-dashes, and zero empty explorer boilerplate.
	for _, banned := range []string{
		"active-law-strip",
		"Test Rules →",
		"br-go-vault-tab",
		"Linked Proofs",
		"No linked <code>nektarr1.*</code> proofs",
		"/api/judge/v1/freshness/check",
		"None recorded.",
		"JSON.stringify(",
		"\u2014",
		" \u2013 ",
	} {
		if strings.Contains(memJS, banned) {
			t.Fatalf("regression: embedded memory_view.js still contains duplicate or overflow pattern %q", banned)
		}
	}
}

func TestBridgeWalletOverflowReplacesOracles(t *testing.T) {
	b, err := newBridgeServer(Config{
		Version: "1.3.0-test",
		Network: "main",
		DataDir: t.TempDir(),
		CWD:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("newBridgeServer: %v", err)
	}
	defer b.close()

	cli := &http.Client{}
	fetchAsset := func(path string) string {
		t.Helper()
		r, rErr := cli.Get(b.baseURL + path)
		if rErr != nil {
			t.Fatalf("GET %s: %v", path, rErr)
		}
		raw, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: expected 200, got %d", path, r.StatusCode)
		}
		return string(raw)
	}

	indexHTML := fetchAsset("/")
	if !strings.Contains(indexHTML, `data-overflow="wallet"`) || !strings.Contains(indexHTML, `id="wallet-menu-pill"`) {
		t.Fatal("expected index.html overflow menu to expose data-overflow=\"wallet\" and #wallet-menu-pill")
	}
	if strings.Contains(indexHTML, `data-overflow="oracles"`) || strings.Contains(indexHTML, "Live Oracles") {
		t.Fatal("regression: index.html still exposes retired Creator / Live Oracles menu item")
	}

	walletJS := fetchAsset("/wallet_view.js")
	walletAdvJS := fetchAsset("/wallet_advanced.js")
	combinedWalletJS := walletJS + "\n" + walletAdvJS
	for _, want := range []string{
		"export async function renderWalletView",
		"export function renderAdvancedWalletPane",
		"Technical metadata",
		"@nektar.run",
		"/api/judge/v1/tools/handle",
		"nektar-brc29-payment/v1",
		"internalizedSats",
		"internalizedLifetimeSats",
		"/api/judge/v1/wallet/sync",
		"/api/judge/v1/wallet/import",
		"/api/judge/v1/wallet/send",
		"/api/judge/v1/wallet/sweep",
		"/api/judge/v1/wallet/consolidate",
		"/api/judge/v1/wallet/fuel",
		"/api/judge/v1/wallet/baskets",
		"/api/judge/v1/wallet/utxos",
		"/api/judge/v1/wallet/actions",
		"/api/judge/v1/wallet/ledger",
		"/api/judge/v1/wallet/spendguard",
		"/api/judge/v1/wallet/low-alert",
		"/api/judge/v1/wallet/connections",
		"/api/judge/v1/wallet/topup",
		"/api/judge/v1/wallet/withdraw",
		"/api/judge/v1/wallet/context-key",
		"json+http://127.0.0.1:3321",
		"walletfund.Pay",
		"walletfund.Remit",
		"bcommon/contextkey",
		"/api/judge/v1/automation/kill",
		"/api/judge/v1/network/switch",
		"renderQRCodeSVG",
	} {
		if !strings.Contains(combinedWalletJS, want) {
			t.Fatalf("embedded wallet UI modules missing required BRC-100 / @nektar.run parity contract %q", want)
		}
	}

	for _, mod := range []struct{ name, src string }{
		{"/wallet_view.js", walletJS},
		{"/wallet_advanced.js", walletAdvJS},
	} {
		for _, banned := range []string{"\u2014", " \u2013 "} {
			if strings.Contains(mod.src, banned) {
				t.Fatalf("regression: %s contains disallowed dash character %q", mod.name, banned)
			}
		}
	}

	for _, asset := range []string{"/", "/app.js", "/live_hub.js", "/proofs_market.js", "/wallet_view.js", "/wallet_advanced.js"} {
		body := fetchAsset(asset)
		for _, retired := range []string{"Live Oracles", "Creator Expansion", "BRC-105 Oracles"} {
			if strings.Contains(body, retired) {
				t.Fatalf("regression: %s still contains retired Live Oracles UI label %q", asset, retired)
			}
		}
	}
}

func TestVaultMergedUnderMemorySubtabAiryLineage(t *testing.T) {
	b, err := newBridgeServer(Config{
		Version: "1.3.0-test",
		Network: "main",
		DataDir: t.TempDir(),
		CWD:     t.TempDir(),
	})
	if err != nil {
		t.Fatalf("newBridgeServer: %v", err)
	}
	defer b.close()

	cli := &http.Client{}
	rIdx, err := cli.Get(b.baseURL + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	rawIdx, _ := io.ReadAll(rIdx.Body)
	_ = rIdx.Body.Close()
	idxHTML := string(rawIdx)
	if strings.Contains(idxHTML, `id="tab-vault"`) || strings.Contains(idxHTML, `id="view-vault"`) {
		t.Fatal("regression: Vault must be merged as a sub-tab under Memory rather than a duplicate topbar tab")
	}

	rVault, err := cli.Get(b.baseURL + "/vault_view.js")
	if err != nil {
		t.Fatalf("GET /vault_view.js: %v", err)
	}
	rawVault, _ := io.ReadAll(rVault.Body)
	_ = rVault.Body.Close()
	vaultJS := string(rawVault)

	for _, want := range []string{
		"export async function renderVaultInsideMemory",
		"export function clearVaultReveal",
		"export function openNewVaultSecretModal",
		"vault.history",
		"Version history",
		"Connected in Memory",
		"Record details",
		"Content hash (HDP)",
		"Ciphertext commitment",
		"Merkle leaf",
		"Key epoch",
		"Reveal 30s",
		"Rotate",
	} {
		if !strings.Contains(vaultJS, want) {
			t.Fatalf("embedded vault_view.js missing expected airy/lineage contract %q", want)
		}
	}

	for _, banned := range []string{
		"data-vspace",
		"window.confirm(",
		"JSON.stringify(",
		"\u2014",
		" \u2013 ",
	} {
		if strings.Contains(vaultJS, banned) {
			t.Fatalf("regression: embedded vault_view.js still contains duplicate space pills or anti-pattern %q", banned)
		}
	}
}

func TestLiveViewAiryFragmentsAndZeroFalsePositiveConnections(t *testing.T) {
	var gotProbePath, gotProbeBearer string
	mockJudge := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotProbePath = r.URL.RequestURI()
		gotProbeBearer = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"probed":true,"connections":[{"id":"codex","label":"Codex","status":"verified","connected":true,"appInstalled":true,"docked":true,"mcpTested":true,"mcpOk":true,"mcpToolsCount":9},{"id":"cursor","label":"Cursor","status":"not_installed","connected":false,"appInstalled":false,"docked":false}]}`))
	}))
	defer mockJudge.Close()

	b, err := newBridgeServer(Config{
		Version: "1.3.0-test",
		Network: "main",
		DataDir: t.TempDir(),
		CWD:     t.TempDir(),
		ResolveEndpoints: func() Endpoints {
			return Endpoints{
				JudgeURL:   mockJudge.URL,
				JudgeToken: "judge-probe-tok",
			}
		},
	})
	if err != nil {
		t.Fatalf("newBridgeServer: %v", err)
	}
	defer b.close()

	cli := &http.Client{}
	fetchAsset := func(path string) string {
		t.Helper()
		r, rErr := cli.Get(b.baseURL + path)
		if rErr != nil {
			t.Fatalf("GET %s: %v", path, rErr)
		}
		raw, _ := io.ReadAll(r.Body)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("GET %s: expected 200, got %d", path, r.StatusCode)
		}
		return string(raw)
	}

	connJS := fetchAsset("/connections.js")
	for _, want := range []string{
		"export function syncConnectionsState",
		"export function getVerifiedConnections",
		"export function collectConnectedAgents",
		"export function getTopUninstalledConnections",
		"export async function runLiveConnectionProbe",
		"export async function repairAndTestConnection",
		"claude-desktop",
		"devin",
		"hermes",
		"codex",
		"owner:obsidian",
		"local-browser",
		"/api/host/test-connections",
	} {
		if !strings.Contains(connJS, want) {
			t.Fatalf("embedded connections.js missing shared connection contract %q", want)
		}
	}

	proofsJS := fetchAsset("/proofs_market.js")
	for _, want := range []string{
		"Connected AI tools",
		"Test all",
		"Test connection",
		"Project access",
		"Preview memory as",
		"Supported AI tools not installed on this computer",
	} {
		if !strings.Contains(proofsJS, want) {
			t.Fatalf("embedded proofs_market.js Connected AI tools view missing %q", want)
		}
	}
	for _, banned := range []string{
		"ag-quick-strip",
		"BRC-104 Rules hook checks",
	} {
		if strings.Contains(proofsJS, banned) {
			t.Fatalf("regression: embedded proofs_market.js still contains duplicate grid or protocol jargon %q", banned)
		}
	}

	appJS := fetchAsset("/app.js")
	for _, want := range []string{
		"export function isSyntheticTestSpace",
		"live-verify-",
		"-mcp-smoke",
		"liveSpaceFilter",
		"All projects",
	} {
		if !strings.Contains(appJS, want) {
			t.Fatalf("embedded app.js missing cross-project Live scope or synthetic-space quarantine %q", want)
		}
	}

	liveJS := fetchAsset("/live_hub.js")
	for _, want := range []string{
		"export async function renderLiveView",
		"Live activity",
		`data-live-lens="all"`,
		`data-live-lens="memories"`,
		`data-live-lens="checks"`,
		"isSyntheticTestSpace",
		"How this memory evolved",
		"Verifiable record",
		"Content hash (HDP)",
		"Merkle leaf",
		"Commit digest",
		"Key epoch",
		"Test connections",
		"Repair &amp; test",
		"Open in Memory",
		"memory.history",
	} {
		if !strings.Contains(liveJS, want) {
			t.Fatalf("embedded live_hub.js missing airy arXiv:2506.13246v1 contract %q", want)
		}
	}

	for _, banned := range []string{
		"GLASS WALL",
		"Fragment Todos",
		"Agent Rule Draft",
		"Inspect iLang draft",
		"Trusted Mount Balance Low",
		"window.confirm(",
		"JSON.stringify(",
		"\u2014",
		" \u2013 ",
	} {
		if strings.Contains(liveJS, banned) || strings.Contains(connJS, banned) {
			t.Fatalf("regression: live_hub.js or connections.js still contains duplicate or overflow anti-pattern %q", banned)
		}
	}

	// Verify /api/host/test-connections proxies live handshake verification to Judge /v1/connections?probe=1.
	req, _ := http.NewRequest(http.MethodPost, b.baseURL+"/api/host/test-connections", bytes.NewBufferString(`{"clientId":"codex"}`))
	req.Header.Set(sessionHeaderName, b.sessionTok)
	req.Header.Set("Content-Type", "application/json")
	resp, err := cli.Do(req)
	if err != nil {
		t.Fatalf("POST /api/host/test-connections: %v", err)
	}
	rawProbe, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || gotProbePath != "/v1/connections?probe=1&client=codex" || gotProbeBearer != "Bearer judge-probe-tok" {
		t.Fatalf("unexpected /api/host/test-connections proxy: code=%d path=%q bearer=%q body=%s", resp.StatusCode, gotProbePath, gotProbeBearer, string(rawProbe))
	}
}
