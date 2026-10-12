package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const fixture = `{"type":"tabs-snapshot","sourceId":"source-1","profileId":"profile-1","revision":7,"generatedAt":1,"activeTabId":42,"groups":[{"id":4,"windowId":1,"title":"Work","color":"blue","collapsed":false}],"tabs":[{"id":99,"windowId":2,"index":0,"title":"Other","url":"https://other.test","active":false,"pinned":false,"lastAccessed":5},{"id":42,"windowId":1,"index":0,"title":"Inbox","url":"https://accounts.example.com/inbox","active":true,"pinned":false,"groupId":4,"lastAccessed":4},{"id":3,"windowId":1,"index":1,"title":"Docs","url":"https://docs.test","active":false,"pinned":false,"lastAccessed":3}]}`

type fakeOptions struct {
	snapshot   []byte
	delay      time.Duration
	noRefresh  bool
	noResult   bool
	noHello    bool
	noSnapshot bool
	reject     bool
	check      func(command) error
}

func fakeApp(t *testing.T, o fakeOptions) string {
	t.Helper()
	// /tmp keeps Unix socket paths short even under long test names.
	dir, err := os.MkdirTemp("/tmp", "nostos-idiomatic-")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "app.sock")
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var connections []net.Conn
	done := make(chan struct{})
	acceptDone := make(chan struct{})
	t.Cleanup(func() {
		close(done)
		l.Close()
		<-acceptDone
		mu.Lock()
		for _, c := range connections {
			c.Close()
		}
		mu.Unlock()
		wg.Wait()
		os.RemoveAll(dir)
	})
	go func() {
		defer close(acceptDone)
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			connections = append(connections, c)
			mu.Unlock()
			wg.Add(1)
			go func() { defer wg.Done(); defer c.Close(); serveFake(t, c, o, done) }()
		}
	}()
	return path
}

func serveFake(t *testing.T, c net.Conn, o fakeOptions, done <-chan struct{}) {
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	reader := bufio.NewScanner(c)
	reader.Buffer(make([]byte, 64<<10), 8<<20)
	if !reader.Scan() {
		return
	}
	var h hello
	if err := json.Unmarshal(reader.Bytes(), &h); err != nil || h.Type != "hello" || h.Role != "cli" || h.Protocol.Min != 1 || h.Client.InstanceID == "" {
		t.Error("invalid hello")
		return
	}
	send := func(v any) bool { return json.NewEncoder(c).Encode(v) == nil }
	if o.noHello {
		<-done
		return
	}
	sourceID, profile, extension := "source-1", "profile-1", "4.6.0"
	rev := int64(7)
	commands := []string{"activate-tab", "close-tabs", "update-tabs", "move-tabs", "create-group", "add-to-group", "ungroup-tabs", "update-group", "move-group"}
	hub := "4.6.0"
	v := 1
	if !send(message{Type: "hello-result", OK: true, Version: &v, HubVersion: &hub, Source: &source{&sourceID, &profile, &extension, &rev, &commands}}) {
		return
	}
	data := o.snapshot
	if data == nil {
		data = []byte(fixture)
	}
	if !o.noSnapshot {
		if !send(json.RawMessage(data)) {
			return
		}
	}
	for reader.Scan() {
		var cmd command
		if err := json.Unmarshal(reader.Bytes(), &cmd); err != nil {
			t.Error(err)
			return
		}
		if cmd.RequestID == "" || cmd.SourceID != "source-1" {
			t.Error("invalid command envelope")
			return
		}
		if o.check != nil {
			if err := o.check(cmd); err != nil {
				t.Error(err)
				return
			}
		}
		if o.noResult {
			<-done
			return
		}
		result := json.RawMessage(`{"tabs":[{"tabId":42,"ok":true,"changed":true}],"groups":[{"groupId":101,"windowId":1,"tabIds":[42],"ok":true}],"futureResultField":{"nested":true}}`)
		m := struct {
			Type      string          `json:"type"`
			RequestID string          `json:"requestId"`
			Command   string          `json:"command"`
			SourceID  string          `json:"sourceId"`
			OK        bool            `json:"ok"`
			Result    json.RawMessage `json:"result"`
			Error     *protocolError  `json:"error,omitempty"`
		}{"command-result", cmd.RequestID, cmd.Type, cmd.SourceID, !o.reject, result, nil}
		if o.reject {
			m.Error = &protocolError{Code: "precondition-failed", Message: "Cannot pin grouped tab"}
		}
		// Unrelated results must never finish our request.
		unrelated := m
		unrelated.RequestID = "another-request"
		if !send(unrelated) || !send(m) {
			return
		}
		if !o.noRefresh && cmd.Type != "activate-tab" {
			if o.delay > 0 {
				select {
				case <-time.After(o.delay):
				case <-done:
					return
				}
			}
			var s map[string]json.RawMessage
			if err := json.Unmarshal(data, &s); err != nil {
				t.Error(err)
				return
			}
			s["revision"] = json.RawMessage("8")
			if !send(s) {
				return
			}
		}
	}
}
func invoke(t *testing.T, path string, args ...string) (int, string, string) {
	t.Helper()
	t.Setenv("NOSTOS_SOCKET_PATH", path)
	t.Setenv("NOSTOS_TIMEOUT_MS", "100")
	t.Setenv("NOSTOS_REFRESH_TIMEOUT_MS", "50")
	var out, stderr bytes.Buffer
	code := run(context.Background(), args, &out, &stderr)
	return code, out.String(), stderr.String()
}
func TestCommands(t *testing.T) {
	cases := []struct {
		args  string
		kind  string
		check func(command) bool
	}{
		{"switch 1 --focus", "activate-tab", func(c command) bool { return *c.TabID == 42 && *c.WindowID == 1 && *c.FocusWindow }},
		{"close 1 1 3 --json", "close-tabs", func(c command) bool { return reflect.DeepEqual(c.TabIDs, []int64{42, 99}) }},
		{"pin 2 --json", "update-tabs", func(c command) bool { return *c.Changes.Pinned }},
		{"unpin 2 --json", "update-tabs", func(c command) bool { return !*c.Changes.Pinned }},
		{"mute 2 --json", "update-tabs", func(c command) bool { return *c.Changes.Muted }},
		{"unmute 2 --json", "update-tabs", func(c command) bool { return !*c.Changes.Muted }},
		{"move 2 --window 2 --index -1 --json", "move-tabs", func(c command) bool { return *c.Destination.WindowID == 2 && *c.Destination.Index == -1 }},
		{"group Bench 2 --color cyan --json", "create-group", func(c command) bool {
			return *c.Title == "Bench" && *c.Color == "cyan" && c.WindowPolicy == "per-window"
		}},
		{"group --add Work 2 --json", "add-to-group", func(c command) bool { return *c.GroupID == 4 && *c.ExpectedWindowID == 1 }},
		{"update-group Work --title Updated --collapsed --json", "update-group", func(c command) bool {
			return *c.Changes.Title == "Updated" && *c.Changes.Collapsed && *c.ExpectedWindowID == 1
		}},
		{"ungroup 1 --json", "ungroup-tabs", func(c command) bool { return reflect.DeepEqual(c.TabIDs, []int64{42}) }},
		{"move-group Work --index 0 --json", "move-group", func(c command) bool { return *c.GroupID == 4 && *c.Index == 0 }},
	}
	for _, tc := range cases {
		t.Run(tc.args, func(t *testing.T) {
			var called atomic.Bool
			path := fakeApp(t, fakeOptions{check: func(c command) error {
				called.Store(true)
				if c.Type != tc.kind || !tc.check(c) {
					return fmt.Errorf("wrong payload: %+v", c)
				}
				return nil
			}})
			code, out, stderr := invoke(t, path, strings.Fields(tc.args)...)
			if code != 0 || stderr != "" || !called.Load() {
				t.Fatalf("code=%d out=%s stderr=%s called=%t", code, out, stderr, called.Load())
			}
			if strings.Contains(tc.args, "--json") {
				var m map[string]any
				if err := json.Unmarshal([]byte(out), &m); err != nil || m["command"] != tc.kind || m["ok"] != true {
					t.Fatalf("invalid result: %s", out)
				}
			}
		})
	}
	for _, args := range []string{"list", "list --mru", "list --json", "groups", "groups --json", "status", "status --json", "--version", "--help", ""} {
		t.Run(args, func(t *testing.T) {
			path := fakeApp(t, fakeOptions{})
			code, out, stderr := invoke(t, path, strings.Fields(args)...)
			if code != 0 || out == "" || stderr != "" {
				t.Fatalf("%d %s %s", code, out, stderr)
			}
		})
	}
}
func TestSelectors(t *testing.T) {
	var s snapshot
	if err := json.Unmarshal([]byte(fixture), &s); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		selector string
		id, mru  bool
		want     int64
		code     string
	}{
		{"1", false, false, 42, ""}, {"1", false, true, 99, ""}, {"3", true, false, 3, ""}, {"42", false, false, 42, ""}, {"inbox", false, false, 42, ""}, {"accounts.example.com", false, false, 42, ""}, {"test", false, false, 0, "ambiguous-match"}, {"absent", false, false, 0, "tab-not-found"}, {"999", true, false, 0, "tab-not-found"}, {"inbox", true, false, 0, "invalid-message"}, {"", false, false, 0, "invalid-message"},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprint(tc), func(t *testing.T) {
			got, err := resolve(ordered(s.Tabs, tc.mru), tc.selector, tc.id)
			if tc.code != "" {
				if err == nil || errorCode(err).Code != tc.code {
					t.Fatalf("%v", err)
				}
			} else if err != nil || got.ID != tc.want {
				t.Fatalf("%+v %v", got, err)
			}
		})
	}
	s.Groups = append(s.Groups, group{ID: 5, WindowID: 2, Title: "Work"})
	if _, err := resolveGroup(s.Groups, "work", nil); err == nil || errorCode(err).Code != "ambiguous-match" {
		t.Fatal(err)
	}
	window := int64(1)
	g, err := resolveGroup(s.Groups, "work", &window)
	if err != nil || g.ID != 4 {
		t.Fatal(g, err)
	}
	if _, err := resolveGroup(s.Groups, "5", &window); err == nil || errorCode(err).Code != "stale-window" {
		t.Fatal(err)
	}
}
func TestJSONShape(t *testing.T) {
	path := fakeApp(t, fakeOptions{})
	_, out, _ := invoke(t, path, "list", "--json")
	var got struct {
		Tabs []struct {
			ID           int64   `json:"id"`
			Position     int     `json:"position"`
			LastAccessed float64 `json:"lastAccessed"`
		}
		ProfileID string `json:"profileId"`
	}
	if err := json.Unmarshal([]byte(out), &got); err != nil {
		t.Fatal(err)
	}
	if got.ProfileID != "profile-1" || got.Tabs[0].ID != 99 || got.Tabs[0].Position != 3 || got.Tabs[0].LastAccessed != 5 {
		t.Fatal(out)
	}
	_, out, _ = invoke(t, path, "groups", "--json")
	var groups []struct {
		TabIDs []int64 `json:"tabIds"`
	}
	if err := json.Unmarshal([]byte(out), &groups); err != nil || !reflect.DeepEqual(groups[0].TabIDs, []int64{42}) {
		t.Fatal(out, err)
	}
	_, out, _ = invoke(t, path, "status", "--json")
	var status map[string]json.RawMessage
	if err := json.Unmarshal([]byte(out), &status); err != nil || len(status) != 4 {
		t.Fatal(out, err)
	}
}
func TestRefresh(t *testing.T) {
	for _, tc := range []struct {
		name, args string
		o          fakeOptions
		min, max   time.Duration
	}{
		{"wait", "close 1", fakeOptions{delay: 30 * time.Millisecond}, 25 * time.Millisecond, 200 * time.Millisecond},
		{"bounded", "close 1", fakeOptions{noRefresh: true}, 40 * time.Millisecond, 200 * time.Millisecond},
		{"activate skips", "switch 1", fakeOptions{noRefresh: true}, 0, 40 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := fakeApp(t, tc.o)
			start := time.Now()
			code, out, stderr := invoke(t, p, strings.Fields(tc.args)...)
			elapsed := time.Since(start)
			if code != 0 || elapsed < tc.min || elapsed > tc.max {
				t.Fatalf("%d %s %s elapsed=%v", code, out, stderr, elapsed)
			}
		})
	}
}
func TestFailures(t *testing.T) {
	for _, tc := range []struct {
		name, args, code string
		o                fakeOptions
	}{
		{"handshake", "list --json", "command-failed", fakeOptions{noHello: true}},
		{"snapshot", "list --json", "source-disconnected", fakeOptions{noSnapshot: true}},
		{"result", "close 1 --json", "outcome-unknown", fakeOptions{noResult: true}},
		{"rejected", "pin 1 --json", "precondition-failed", fakeOptions{reject: true}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := fakeApp(t, tc.o)
			code, out, _ := invoke(t, path, strings.Fields(tc.args)...)
			var doc struct {
				OK    bool
				Error protocolError
			}
			if err := json.Unmarshal([]byte(out), &doc); err != nil || code != 1 || doc.OK || doc.Error.Code != tc.code {
				t.Fatalf("%d %s %v", code, out, err)
			}
		})
	}
	code, out, _ := invoke(t, "/tmp/nostos-does-not-exist.sock", "list", "--json")
	if code != 1 || !strings.Contains(out, "app-not-running") {
		t.Fatal(code, out)
	}
	for _, args := range []string{"move 1", "move-group Work", "update-group Work", "group --add --color blue Work 1", "pin --bogus 1", "switch", "group", "move --index -2 1", "list positional"} {
		if _, err := parse(strings.Fields(args)); err == nil {
			t.Errorf("accepted %s", args)
		}
	}
}

// TestRustSemantics is opt-in because the Rust binary and benchmark fixture
// are repository tools, not dependencies of this standalone Go module.
func TestRustSemantics(t *testing.T) {
	rust := os.Getenv("NOSTOS_SEMANTIC_RUST")
	goBin := os.Getenv("NOSTOS_SEMANTIC_GO")
	snapshotPath := os.Getenv("NOSTOS_SEMANTIC_SNAPSHOT")
	if rust == "" || goBin == "" || snapshotPath == "" {
		t.Skip("set NOSTOS_SEMANTIC_RUST, NOSTOS_SEMANTIC_GO, NOSTOS_SEMANTIC_SNAPSHOT")
	}
	data, err := os.ReadFile(snapshotPath)
	if err != nil {
		t.Fatal(err)
	}
	path := fakeApp(t, fakeOptions{snapshot: data})
	scenarios := []string{"list --json", "groups --json", "status --json", "close 2 4 --json", "pin 3 --json", "unpin 2 --json", "mute 2 --json", "unmute 2 --json", "move 2 --window 2 --index 0 --json", "group Bench 2 4 --color cyan --json", "group --add Work 2 --json", "update-group Work --title Updated --collapsed --json", "ungroup 4 --json", "move-group Work --index 0 --json"}
	for _, scenario := range scenarios {
		t.Run(scenario, func(t *testing.T) {
			outputs := []any{}
			for _, bin := range []string{rust, goBin} {
				cmd := exec.Command(bin, strings.Fields(scenario)...)
				cmd.Env = append(os.Environ(), "NOSTOS_SOCKET_PATH="+path, "NOSTOS_TIMEOUT_MS=2000", "NOSTOS_REFRESH_TIMEOUT_MS=100")
				out, err := cmd.Output()
				if err != nil {
					t.Fatalf("%s: %v", bin, err)
				}
				var v any
				if err := json.Unmarshal(out, &v); err != nil {
					t.Fatal(err)
				}
				if m, ok := v.(map[string]any); ok {
					delete(m, "requestId")
				}
				outputs = append(outputs, v)
			}
			if !reflect.DeepEqual(outputs[0], outputs[1]) {
				a, _ := json.Marshal(outputs[0])
				b, _ := json.Marshal(outputs[1])
				t.Fatalf("semantic difference\nrust=%s\ngo=%s", a, b)
			}
		})
	}
}

func TestCancellation(t *testing.T) {
	for _, o := range []fakeOptions{{noHello: true}, {noSnapshot: true}} {
		path := fakeApp(t, o)
		t.Setenv("NOSTOS_SOCKET_PATH", path)
		t.Setenv("NOSTOS_TIMEOUT_MS", "2000")
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		var out, stderr bytes.Buffer
		started := time.Now()
		code := run(ctx, []string{"list"}, &out, &stderr)
		cancel()
		if code != 1 || time.Since(started) > 500*time.Millisecond {
			t.Fatalf("cancellation code=%d elapsed=%v stderr=%s", code, time.Since(started), stderr.String())
		}
	}
}
