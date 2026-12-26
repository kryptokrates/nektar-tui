package localapp

import (
	"bufio"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestProxyLoopbackForwardsETagAndShortCircuits304(t *testing.T) {
	const wantETag = `"nkt-test-etag-123"`
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == wantETag {
			w.Header().Set("ETag", wantETag)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", wantETag)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true,"items":[1,2,3]}`))
	}))
	defer upstream.Close()

	b := &bridgeServer{
		httpClient: &http.Client{Timeout: 5 * time.Second},
		streamCli:  &http.Client{},
	}

	// 1. Cache miss returns 200 + ETag + full JSON payload.
	req1 := httptest.NewRequest(http.MethodGet, "/api/judge/v1/status", nil)
	rec1 := httptest.NewRecorder()
	b.proxyLoopback(rec1, req1, upstream.URL, "tok", "/v1/status", false)
	if rec1.Code != http.StatusOK || rec1.Header().Get("ETag") != wantETag {
		t.Fatalf("expected 200 with ETag %s, got code=%d etag=%q", wantETag, rec1.Code, rec1.Header().Get("ETag"))
	}
	if !strings.Contains(rec1.Body.String(), `"items":[1,2,3]`) {
		t.Fatalf("unexpected body on 200: %q", rec1.Body.String())
	}

	// 2. Conditional GET with matching If-None-Match returns 304 + ETag + empty body.
	req2 := httptest.NewRequest(http.MethodGet, "/api/judge/v1/status", nil)
	req2.Header.Set("If-None-Match", wantETag)
	rec2 := httptest.NewRecorder()
	b.proxyLoopback(rec2, req2, upstream.URL, "tok", "/v1/status", false)
	if rec2.Code != http.StatusNotModified || rec2.Header().Get("ETag") != wantETag {
		t.Fatalf("expected 304 with ETag %s, got code=%d etag=%q", wantETag, rec2.Code, rec2.Header().Get("ETag"))
	}
	if rec2.Body.Len() != 0 {
		t.Fatalf("expected empty body on 304, got %d bytes", rec2.Body.Len())
	}
}

func TestHandleHostGateEventsStreamsJudgeEventBusImmediately(t *testing.T) {
	judgeSSE := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fl, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("missing flusher")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: {\"topic\":\"connected\",\"kind\":\"judge\"}\n\n"))
		fl.Flush()
		_, _ = w.Write([]byte("data: {\"topic\":\"gate\",\"kind\":\"block\",\"payload\":{\"agent\":\"antigravity\",\"decision\":\"BLOCK\",\"ruleSpace\":\"safety\",\"toolClass\":\"shell\",\"atUnix\":1798291000}}\n\n"))
		fl.Flush()
		<-r.Context().Done()
	}))
	defer judgeSSE.Close()

	b := &bridgeServer{
		cfg: Config{
			ResolveEndpoints: func() Endpoints {
				return Endpoints{JudgeURL: judgeSSE.URL, JudgeToken: "tok"}
			},
		},
		httpClient: &http.Client{Timeout: 5 * time.Second},
		streamCli:  &http.Client{},
	}

	host := httptest.NewServer(http.HandlerFunc(b.handleHostGateEvents))
	defer host.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, host.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := host.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()

	sc := bufio.NewScanner(resp.Body)
	gotGateFrame := false
	for sc.Scan() {
		ln := sc.Text()
		if strings.Contains(ln, `"topic":"gate"`) && strings.Contains(ln, `"ruleSpace":"safety"`) && strings.Contains(ln, `"antigravity"`) {
			gotGateFrame = true
			break
		}
	}
	if !gotGateFrame {
		t.Fatal("expected live gate event streamed from Judge /events well under 2s without 10s poll wait")
	}
}
