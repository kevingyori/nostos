package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net"
	"time"
)

type benchTab struct {
	ID           int     `json:"id"`
	WindowID     int     `json:"windowId"`
	Index        int     `json:"index"`
	Active       bool    `json:"active"`
	Pinned       bool    `json:"pinned"`
	GroupID      *int    `json:"groupId"`
	Muted        bool    `json:"muted"`
	Audible      bool    `json:"audible"`
	Discarded    bool    `json:"discarded"`
	Title        string  `json:"title"`
	URL          string  `json:"url"`
	FavIconURL   string  `json:"favIconUrl"`
	LastAccessed float64 `json:"lastAccessed"`
}

type benchGroup struct {
	ID        int    `json:"id"`
	WindowID  int    `json:"windowId"`
	Title     string `json:"title"`
	Color     string `json:"color"`
	Collapsed bool   `json:"collapsed"`
}

type benchSnapshot struct {
	Type        string       `json:"type"`
	SourceID    string       `json:"sourceId"`
	ProfileID   string       `json:"profileId"`
	Revision    int          `json:"revision"`
	GeneratedAt float64      `json:"generatedAt"`
	ActiveTabID int          `json:"activeTabId"`
	Groups      []benchGroup `json:"groups"`
	Tabs        []benchTab   `json:"tabs"`
}

func buildSnapshot(tabCount int) []byte {
	snapshot := benchSnapshot{
		Type:        "tabs-snapshot",
		SourceID:    "source-1",
		ProfileID:   "profile-1",
		Revision:    7,
		GeneratedAt: 1,
		ActiveTabID: 1,
		Groups: []benchGroup{
			{ID: 4, WindowID: 1, Title: "Work", Color: "blue"},
			{ID: 5, WindowID: 2, Title: "Reading — articles & docs", Color: "purple", Collapsed: true},
		},
	}
	half := tabCount / 2
	if half < 1 {
		half = 1
	}
	for tabIndex := 0; tabIndex < tabCount; tabIndex++ {
		windowID := 1
		index := tabIndex
		if tabIndex >= half {
			windowID = 2
			index = tabIndex - half
		}
		var groupID *int
		if windowID == 1 && index%3 == 0 && index > 0 {
			id := 4
			groupID = &id
		}
		if windowID == 2 && index%4 == 0 && index > 0 {
			id := 5
			groupID = &id
		}
		url := fmt.Sprintf("https://example.com/docs/%d", tabIndex)
		if tabIndex == 1 {
			url = "https://user:pass@accounts.example.com:8443/inbox?q=1#frag"
		}
		snapshot.Tabs = append(snapshot.Tabs, benchTab{
			ID:           tabIndex + 1,
			WindowID:     windowID,
			Index:        index,
			Active:       tabIndex == 0,
			Pinned:       tabIndex < 2,
			GroupID:      groupID,
			Muted:        tabIndex%7 == 0,
			Audible:      tabIndex%11 == 0,
			Discarded:    tabIndex%13 == 0,
			Title:        fmt.Sprintf("Document %d — notes \"quoted\" & <tagged>", tabIndex),
			URL:          url,
			FavIconURL:   fmt.Sprintf("https://example.com/favicon-%d.ico", tabIndex),
			LastAccessed: float64(1000 - tabIndex),
		})
	}
	data, err := json.Marshal(snapshot)
	if err != nil {
		panic(err)
	}
	return data
}

// Each connection gets a fresh fixture: mutations never leak between runs.
type fakeApp struct {
	listener net.Listener
	snapshot []byte
	initial  benchSnapshot
	hello    []byte
}

func startFakeApp(path string, snapshot []byte) (*fakeApp, error) {
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	a := &fakeApp{listener: l, snapshot: snapshot}
	if err := json.Unmarshal(snapshot, &a.initial); err != nil {
		l.Close()
		return nil, err
	}
	a.hello, _ = json.Marshal(map[string]any{"type": "hello-result", "ok": true, "version": 1, "hubVersion": "4.6.0", "limits": map[string]any{"maxLineBytes": 8388608, "maxInFlightCommands": 64}, "source": map[string]any{"sourceId": a.initial.SourceID, "profileId": a.initial.ProfileID, "extensionVersion": "4.6.0", "revision": a.initial.Revision, "commands": commands}})
	a.hello = append(a.hello, '\n')
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go a.handle(c)
		}
	}()
	return a, nil
}

var commands = []string{"activate-tab", "close-tabs", "update-tabs", "move-tabs", "create-group", "add-to-group", "ungroup-tabs", "update-group", "move-group"}

func (a *fakeApp) handle(c net.Conn) {
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	reader := bufio.NewReader(c)
	line, err := reader.ReadBytes('\n')
	if err != nil {
		return
	}
	var hello map[string]any
	if json.Unmarshal(line, &hello) != nil || hello["type"] != "hello" {
		return
	}
	s := a.initial
	s.Tabs = append([]benchTab(nil), s.Tabs...)
	s.Groups = append([]benchGroup(nil), s.Groups...)
	send := func(v any) bool {
		b, err := json.Marshal(v)
		if err != nil {
			return false
		}
		_, err = c.Write(append(b, '\n'))
		return err == nil
	}
	if _, err := c.Write(a.hello); err != nil {
		return
	}
	if _, err := c.Write(a.snapshot); err != nil {
		return
	}
	if _, err := c.Write([]byte{'\n'}); err != nil {
		return
	}
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			return
		}
		var m map[string]any
		if json.Unmarshal(line, &m) != nil {
			return
		}
		id, _ := m["requestId"].(string)
		kind, _ := m["type"].(string)
		if id == "" || m["sourceId"] != s.SourceID {
			return
		}
		result, ok := mutate(&s, kind, m)
		response := map[string]any{"type": "command-result", "requestId": id, "command": kind, "sourceId": s.SourceID, "ok": ok, "result": result}
		if !ok {
			response["error"] = map[string]any{"code": "unsupported-command", "message": "Fixture does not support this command", "retryable": false}
		}
		if !send(response) {
			return
		}
		if ok {
			s.Revision++
			if !send(s) {
				return
			}
		}
	}
}
func number(v any) int { n, _ := v.(float64); return int(n) }
func mutate(s *benchSnapshot, kind string, m map[string]any) (map[string]any, bool) {
	ids := map[int]bool{}
	rawIDs, _ := m["tabIds"].([]any)
	for _, id := range rawIDs {
		ids[number(id)] = true
	}
	changes, _ := m["changes"].(map[string]any)
	destination, _ := m["destination"].(map[string]any)
	items := []any{}
	switch kind {
	case "activate-tab":
		s.ActiveTabID = number(m["tabId"])
		for i := range s.Tabs {
			s.Tabs[i].Active = s.Tabs[i].ID == s.ActiveTabID
		}
		return map[string]any{}, true
	case "close-tabs", "update-tabs", "move-tabs", "ungroup-tabs", "add-to-group":
		// Preserve request ordering in the result, independently of snapshot order.
		for _, id := range rawIDs {
			item := map[string]any{"tabId": id, "ok": true}
			for i := range s.Tabs {
				t := &s.Tabs[i]
				if t.ID != number(id) {
					continue
				}
				switch kind {
				case "update-tabs":
					if v, ok := changes["pinned"].(bool); ok {
						t.Pinned = v
					}
					if v, ok := changes["muted"].(bool); ok {
						t.Muted = v
					}
					item["changed"] = true
				case "ungroup-tabs":
					t.GroupID = nil
					item["changed"] = true
					item["groupId"] = nil
				case "add-to-group":
					g := number(m["groupId"])
					t.GroupID = &g
					item["changed"] = true
					item["groupId"] = g
				case "move-tabs":
					if v, ok := destination["windowId"]; ok {
						t.WindowID = number(v)
					}
					if v, ok := destination["index"]; ok {
						t.Index = number(v)
					}
					t.GroupID = nil
					item["observed"] = map[string]any{"windowId": t.WindowID, "index": t.Index, "groupId": nil, "pinned": t.Pinned}
				}
			}
			items = append(items, item)
		}
		if kind == "close-tabs" {
			tabs := []benchTab{}
			for _, t := range s.Tabs {
				if !ids[t.ID] {
					tabs = append(tabs, t)
				}
			}
			s.Tabs = tabs
		}
		return map[string]any{"tabs": items}, true
	case "create-group":
		groups := []any{}
		for _, window := range []int{1, 2} {
			members := []int{}
			gid := 100 + window
			for i := range s.Tabs {
				t := &s.Tabs[i]
				if ids[t.ID] && t.WindowID == window {
					t.GroupID = &gid
					members = append(members, t.ID)
				}
			}
			if len(members) == 0 {
				continue
			}
			title, _ := m["title"].(string)
			color, _ := m["color"].(string)
			if color == "" {
				color = "grey"
			}
			s.Groups = append(s.Groups, benchGroup{ID: gid, WindowID: window, Title: title, Color: color})
			groups = append(groups, map[string]any{"groupId": gid, "windowId": window, "tabIds": members, "ok": true})
		}
		return map[string]any{"groups": groups}, true
	case "update-group":
		for i := range s.Groups {
			g := &s.Groups[i]
			if g.ID != number(m["groupId"]) {
				continue
			}
			if v, ok := changes["title"].(string); ok {
				g.Title = v
			}
			if v, ok := changes["color"].(string); ok {
				g.Color = v
			}
			if v, ok := changes["collapsed"].(bool); ok {
				g.Collapsed = v
			}
		}
		return map[string]any{}, true
	case "move-group":
		index := number(m["index"])
		window := number(m["expectedWindowId"])
		for i := range s.Tabs {
			t := &s.Tabs[i]
			if t.GroupID != nil && *t.GroupID == number(m["groupId"]) {
				t.Index = index
				index++
			}
		}
		return map[string]any{"groupId": m["groupId"], "windowId": window, "index": m["index"], "changed": true}, true
	}
	return map[string]any{}, false
}
