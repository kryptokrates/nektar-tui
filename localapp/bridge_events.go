package localapp

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

func (b *bridgeServer) withSessionQuery(fn http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !strings.EqualFold(strings.TrimSpace(r.Host), b.hostPort) {
			writeBridgeErr(w, http.StatusForbidden, errors.New("forbidden host"))
			return
		}
		got := strings.TrimSpace(r.Header.Get(sessionHeaderName))
		if got == "" {
			got = strings.TrimSpace(r.URL.Query().Get("s"))
		}
		if len(got) != len(b.sessionTok) || subtle.ConstantTimeCompare([]byte(got), []byte(b.sessionTok)) != 1 {
			writeBridgeErr(w, http.StatusUnauthorized, errors.New("invalid local app session"))
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		fn(w, r)
	}
}

func (b *bridgeServer) handleHostMemoryEvents(w http.ResponseWriter, r *http.Request) {
	ep := b.resolveEndpoints()
	b.proxyNormalizedSSE(w, r, ep.MemoryURL, ep.MemoryToken, "/events")
}

func (b *bridgeServer) handleHostJudgeEvents(w http.ResponseWriter, r *http.Request) {
	ep := b.resolveEndpoints()
	b.proxyNormalizedSSE(w, r, ep.JudgeURL, ep.JudgeToken, "/events")
}

// proxyNormalizedSSE relays a loopback daemon SSE stream while flattening named `event: <topic>`
// frames into unnamed `data: {...}` frames so browser EventSource.onmessage captures 100% of events.
func (b *bridgeServer) proxyNormalizedSSE(w http.ResponseWriter, r *http.Request, baseURL, token, relPath string) {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if !strings.HasPrefix(base, "http://127.0.0.1:") && !strings.HasPrefix(base, "http://localhost:") {
		writeBridgeErr(w, http.StatusBadGateway, fmt.Errorf("refusing non-loopback upstream %q", base))
		return
	}
	upReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, base+relPath, nil) //nolint:gosec // G704: strictly loopback daemon URL verified above
	if err != nil {
		writeBridgeErr(w, http.StatusBadRequest, err)
		return
	}
	upReq.Header.Set("Accept", "text/event-stream")
	if token != "" {
		upReq.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := b.streamCli.Do(upReq) //nolint:gosec // G704: strictly loopback daemon URL verified above
	if err != nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"ok": false, "offline": true, "error": "daemon offline"})
		return
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		writeBridgeJSON(w, resp.StatusCode, map[string]any{"ok": false, "error": "event stream unavailable"})
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeBridgeErr(w, http.StatusInternalServerError, errors.New("streaming unsupported"))
		return
	}
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)
	flusher.Flush()

	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 16*1024), 512*1024)
	var curEvent string
	var dataLines []string
	flushFrame := func() {
		if len(dataLines) == 0 {
			curEvent = ""
			return
		}
		raw := strings.Join(dataLines, "\n")
		dataLines = nil
		topic := curEvent
		curEvent = ""
		out := normalizeSSEPayload(topic, raw)
		_, _ = fmt.Fprintf(w, "data: %s\n\n", out)
		flusher.Flush()
	}
	for sc.Scan() {
		line := sc.Text()
		if line == "" {
			flushFrame()
			continue
		}
		if strings.HasPrefix(line, ":") {
			_, _ = fmt.Fprintf(w, "%s\n\n", line)
			flusher.Flush()
			continue
		}
		if after, ok := strings.CutPrefix(line, "event:"); ok {
			curEvent = strings.TrimSpace(after)
			continue
		}
		if after, ok := strings.CutPrefix(line, "data:"); ok {
			dataLines = append(dataLines, strings.TrimSpace(after))
		}
	}
	flushFrame()
}

func normalizeSSEPayload(topic, rawData string) string {
	var obj map[string]any
	if err := json.Unmarshal([]byte(rawData), &obj); err == nil && obj != nil {
		if topic != "" {
			if _, exists := obj["topic"]; !exists {
				obj["topic"] = topic
			}
		}
		if b, mErr := json.Marshal(obj); mErr == nil {
			return string(b)
		}
	}
	b, _ := json.Marshal(map[string]any{"topic": topic, "data": rawData})
	return string(b)
}

// handleHostGateEvents streams live `"gate"` frames directly from Judge's EventBus (`/events`)
// while reconciling local pre-network fence decisions (`LoadGateDecisions`) on a relaxed 10s fallback.
func (b *bridgeServer) handleHostGateEvents(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeBridgeErr(w, http.StatusInternalServerError, errors.New("streaming unsupported"))
		return
	}
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	_, _ = fmt.Fprintf(w, "data: {\"topic\":\"connected\",\"kind\":\"gate\"}\n\n")
	flusher.Flush()

	seenKey := func(d GateDecision) string {
		return fmt.Sprintf("%d|%s|%s|%s|%s", d.AtUnix, d.Agent, strings.ToUpper(d.Decision), d.RuleSpace, d.Receipt)
	}
	seen := make(map[string]bool)
	if b.cfg.LoadGateDecisions != nil {
		for _, d := range b.cfg.LoadGateDecisions() {
			seen[seenKey(d)] = true
		}
	}

	judgeCh := make(chan map[string]any, 32)
	go b.streamJudgeGateFrames(r.Context(), judgeCh)

	pollTicker := time.NewTicker(2 * time.Second)
	defer pollTicker.Stop()
	pingCount := 0
	rememberSeen := func(k string) bool {
		if seen[k] {
			return false
		}
		seen[k] = true
		if len(seen) > 2000 {
			seen = map[string]bool{k: true}
		}
		return true
	}

	for {
		select {
		case <-r.Context().Done():
			return
		case ev := <-judgeCh:
			atUnix, _ := ev["atUnix"].(float64)
			agent, _ := ev["agent"].(string)
			dec, _ := ev["decision"].(string)
			sp, _ := ev["ruleSpace"].(string)
			rcpt, _ := ev["receipt"].(string)
			k := fmt.Sprintf("%d|%s|%s|%s|%s", int64(atUnix), agent, strings.ToUpper(dec), sp, rcpt)
			if !rememberSeen(k) {
				continue
			}
			if raw, err := json.Marshal(ev); err == nil {
				_, _ = fmt.Fprintf(w, "data: %s\n\n", string(raw))
				flusher.Flush()
			}
		case <-pollTicker.C:
			pingCount++
			emitted := false
			if b.cfg.LoadGateDecisions != nil {
				cur := b.cfg.LoadGateDecisions()
				for i := len(cur) - 1; i >= 0; i-- {
					d := cur[i]
					if !rememberSeen(seenKey(d)) {
						continue
					}
					raw, err := json.Marshal(map[string]any{
						"topic":     "gate",
						"kind":      strings.ToLower(d.Decision),
						"agent":     d.Agent,
						"decision":  d.Decision,
						"category":  d.Category,
						"ruleSpace": d.RuleSpace,
						"toolClass": d.ToolClass,
						"why":       d.Why,
						"receipt":   d.Receipt,
						"atUnix":    d.AtUnix,
					})
					if err == nil {
						_, _ = fmt.Fprintf(w, "data: %s\n\n", string(raw))
						flusher.Flush()
						emitted = true
					}
				}
			}
			if !emitted && pingCount%15 == 0 {
				_, _ = fmt.Fprintf(w, ": keepalive\n\n")
				flusher.Flush()
			}
		}
	}
}

func (b *bridgeServer) streamJudgeGateFrames(ctx context.Context, out chan<- map[string]any) {
	for ctx.Err() == nil {
		b.consumeJudgeGateSSEOnce(ctx, out)
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}

func (b *bridgeServer) consumeJudgeGateSSEOnce(ctx context.Context, out chan<- map[string]any) {
	ep := b.resolveEndpoints()
	base := strings.TrimRight(strings.TrimSpace(ep.JudgeURL), "/")
	if !strings.HasPrefix(base, "http://127.0.0.1:") && !strings.HasPrefix(base, "http://localhost:") {
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/events", nil) //nolint:gosec // G704: loopback daemon URL verified above
	if err != nil {
		return
	}
	req.Header.Set("Accept", "text/event-stream")
	if ep.JudgeToken != "" {
		req.Header.Set("Authorization", "Bearer "+ep.JudgeToken)
	}
	resp, err := b.streamCli.Do(req) //nolint:gosec // G704: loopback daemon URL verified above
	if err != nil {
		return
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return
	}
	sc := bufio.NewScanner(resp.Body)
	sc.Buffer(make([]byte, 0, 16*1024), 256*1024)
	var curEvent string
	var dataLines []string
	flush := func() {
		if len(dataLines) == 0 {
			curEvent = ""
			return
		}
		raw := strings.Join(dataLines, "\n")
		dataLines = nil
		evTopic := curEvent
		curEvent = ""
		frame := extractGateFrameFromJudgeSSE(evTopic, raw)
		if frame == nil {
			return
		}
		select {
		case out <- frame:
		case <-ctx.Done():
		}
	}
	for sc.Scan() {
		ln := sc.Text()
		if ln == "" {
			flush()
			continue
		}
		if after, ok := strings.CutPrefix(ln, "event:"); ok {
			curEvent = strings.TrimSpace(after)
			continue
		}
		if after, ok := strings.CutPrefix(ln, "data:"); ok {
			dataLines = append(dataLines, strings.TrimSpace(after))
		}
	}
	flush()
}

func extractGateFrameFromJudgeSSE(eventTopic, rawData string) map[string]any {
	var env map[string]any
	if err := json.Unmarshal([]byte(rawData), &env); err != nil || env == nil {
		return nil
	}
	topic, _ := env["topic"].(string)
	if topic == "" {
		topic = eventTopic
	}
	if topic != "gate" {
		return nil
	}
	payload, _ := env["payload"].(map[string]any)
	if payload == nil {
		payload = env
	}
	kind, _ := env["kind"].(string)
	dec, _ := payload["decision"].(string)
	if dec == "" {
		dec = strings.ToUpper(kind)
	}
	if kind == "" {
		kind = strings.ToLower(dec)
	}
	return map[string]any{
		"topic":     "gate",
		"kind":      kind,
		"agent":     payload["agent"],
		"decision":  dec,
		"ruleSpace": payload["ruleSpace"],
		"toolClass": payload["toolClass"],
		"why":       payload["why"],
		"receipt":   payload["receipt"],
		"atUnix":    payload["atUnix"],
	}
}
