package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"text/tabwriter"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// os.Stdout is unbuffered; without this, tabwriter issues a syscall per cell.
	out := bufio.NewWriter(os.Stdout)
	code := run(ctx, os.Args[1:], out, os.Stderr)
	if err := out.Flush(); err != nil && !errors.Is(err, syscall.EPIPE) && code == 0 {
		code = 1
	}
	os.Exit(code)
}
func run(ctx context.Context, args []string, out, stderr io.Writer) int {
	o, err := parse(args)
	reported := false
	if err == nil {
		reported, err = execute(ctx, o, out, stderr)
	}
	if errors.Is(err, syscall.EPIPE) {
		return 0
	}
	if err == nil {
		return 0
	}
	if slices.Contains(args, "--json") && !reported {
		_ = printJSON(out, struct {
			OK    bool           `json:"ok"`
			Error *protocolError `json:"error"`
		}{false, errorCode(err)})
	} else {
		fmt.Fprintln(stderr, "nostos:", err)
	}
	return 1
}
func printJSON(out io.Writer, v any) error {
	if err := json.MarshalWrite(out, v, jsontext.WithIndent("  "), json.Deterministic(true)); err != nil {
		return err
	}
	_, err := io.WriteString(out, "\n")
	return err
}
func execute(ctx context.Context, o options, out, stderr io.Writer) (bool, error) {
	switch o.name {
	case "help":
		_, err := io.WriteString(out, help)
		return false, err
	case "version":
		_, err := fmt.Fprintf(out, "nostos %s (protocol 1)\n", version)
		return false, err
	}
	b, err := connect(ctx)
	if err != nil {
		return false, err
	}
	defer b.conn.Close()
	stop := context.AfterFunc(ctx, func() { b.conn.Close() })
	defer stop()
	if o.name == "status" {
		return false, printStatus(out, b.hello, o.json)
	}
	if err := b.initial(); err != nil {
		return false, err
	}
	switch o.name {
	case "list":
		if o.json {
			return false, printSnapshot(out, b)
		}
		return false, printTabs(out, b.snapshot, o.mru)
	case "groups":
		return false, printGroups(out, b.snapshot, o.json)
	}
	c, selected, err := prepare(o, b.snapshot)
	if err != nil {
		return false, err
	}
	m, raw, err := b.command(&c)
	if err != nil {
		return false, err
	}
	if o.json {
		if err := printJSON(out, raw); err != nil {
			return true, err
		}
	} else {
		if err := printResult(out, stderr, o, m, selected); err != nil {
			return false, err
		}
	}
	if !m.OK {
		if m.Error != nil {
			return o.json, m.Error
		}
		return o.json, failure("command-failed", "Command failed without details")
	}
	return o.json, nil
}
func printStatus(out io.Writer, h message, asJSON bool) error {
	type chrome struct {
		Connected bool `json:"connected"`
		*source   `json:",inline"`
	}
	status := struct {
		CLI      string `json:"cli"`
		Protocol int    `json:"protocol"`
		App      struct {
			Running    bool    `json:"running"`
			HubVersion *string `json:"hubVersion"`
		} `json:"app"`
		Chrome chrome `json:"chrome"`
	}{CLI: version, Protocol: 1, Chrome: chrome{h.Source != nil, h.Source}}
	status.App.Running, status.App.HubVersion = true, h.HubVersion
	if asJSON {
		return printJSON(out, status)
	}
	hub := ""
	if h.HubVersion != nil {
		hub = " (hub " + *h.HubVersion + ")"
	}
	_, err := fmt.Fprintf(out, "nostos %s (protocol 1)\nNostos app: running%s\nChrome: connected=%t\n", version, hub, h.Source != nil)
	if err != nil || h.Source == nil {
		return err
	}
	s := h.Source
	for _, field := range []struct {
		name  string
		value *string
	}{{"source", s.SourceID}, {"profile", s.ProfileID}, {"extension", s.ExtensionVersion}} {
		if field.value != nil {
			if _, err = fmt.Fprintf(out, "  %s: %s\n", field.name, *field.value); err != nil {
				return err
			}
		}
	}
	if s.Revision != nil {
		if _, err = fmt.Fprintf(out, "  revision: %d\n", *s.Revision); err != nil {
			return err
		}
	}
	if s.Commands != nil {
		_, err = fmt.Fprintf(out, "  commands: %v\n", *s.Commands)
	}
	return err
}
func printSnapshot(out io.Writer, b *bridge) error {
	positions := make(map[int64]int, len(b.snapshot.Tabs))
	for i, t := range ordered(b.snapshot.Tabs, false) {
		positions[t.ID] = i + 1
	}
	// Stream the snapshot through once, adding "position" before each tab
	// object closes, so unknown fields and key order survive untouched.
	dec := jsontext.NewDecoder(bytes.NewReader(b.raw))
	enc := jsontext.NewEncoder(out, jsontext.WithIndent("  "))
	tab := 0
	for {
		if dec.PeekKind() == '}' && dec.StackDepth() == 3 && strings.HasPrefix(string(dec.StackPointer()), "/tabs/") {
			id := b.snapshot.Tabs[tab].ID
			if err := enc.WriteToken(jsontext.String("position")); err != nil {
				return err
			}
			if err := enc.WriteToken(jsontext.Int(int64(positions[id]))); err != nil {
				return err
			}
			tab++
		}
		tok, err := dec.ReadToken()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		if err := enc.WriteToken(tok); err != nil {
			return err
		}
	}
}
func printTabs(out io.Writer, s snapshot, mru bool) error {
	w := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	groups := make(map[int64]group)
	for _, g := range s.Groups {
		groups[g.ID] = g
	}
	var window int64 = -1
	for i, t := range ordered(s.Tabs, mru) {
		if !mru && window != t.WindowID {
			fmt.Fprintf(w, "Window %d\n", t.WindowID)
			window = t.WindowID
		}
		markers := ""
		if s.ActiveTabID != nil && *s.ActiveTabID == t.ID {
			markers += "*"
		}
		if t.Pinned {
			markers += " pinned"
		}
		if t.Muted {
			markers += " muted"
		}
		if t.Audible {
			markers += " audible"
		}
		if t.Discarded {
			markers += " discarded"
		}
		if t.GroupID != nil {
			g := groups[*t.GroupID]
			markers += fmt.Sprintf(" [%s, %s, collapsed=%t]", clean(g.Title), g.Color, g.Collapsed)
		}
		title := clean(t.Title)
		if title == "" {
			title = "(untitled)"
		}
		fmt.Fprintf(w, "%d\t%s\t%s\t%s\n", i+1, title, host(t.URL), markers)
	}
	return w.Flush()
}
func printGroups(out io.Writer, s snapshot, asJSON bool) error {
	type entry struct {
		group  `json:",inline"`
		TabIDs []int64 `json:"tabIds"`
	}
	groups := slices.Clone(s.Groups)
	slices.SortStableFunc(groups, func(a, b group) int {
		return cmp.Or(cmp.Compare(a.WindowID, b.WindowID), cmp.Compare(a.ID, b.ID))
	})
	tabs := ordered(s.Tabs, false)
	entries := make([]entry, 0, len(groups))
	for _, g := range groups {
		e := entry{g, []int64{}}
		for _, t := range tabs {
			if t.GroupID != nil && *t.GroupID == g.ID {
				e.TabIDs = append(e.TabIDs, t.ID)
			}
		}
		entries = append(entries, e)
	}
	if asJSON {
		return printJSON(out, entries)
	}
	for _, e := range entries {
		if _, err := fmt.Fprintf(out, "%d  %s (%s, %d tabs, window %d, collapsed=%t)\n", e.ID, clean(e.Title), e.Color, len(e.TabIDs), e.WindowID, e.Collapsed); err != nil {
			return err
		}
	}
	return nil
}

type resultItem struct {
	TabID    int64          `json:"tabId"`
	GroupID  int64          `json:"groupId"`
	WindowID int64          `json:"windowId"`
	TabIDs   []int64        `json:"tabIds"`
	OK       bool           `json:"ok"`
	Error    *protocolError `json:"error"`
}

func printResult(out, stderr io.Writer, o options, m message, selected []tab) error {
	if o.name == "switch" && m.OK {
		_, err := fmt.Fprintf(out, "Switched to %s (%s)\n", clean(selected[0].Title), host(selected[0].URL))
		return err
	}
	var result struct {
		Tabs   []resultItem `json:"tabs"`
		Groups []resultItem `json:"groups"`
	}
	if len(m.Result) > 0 {
		if err := json.Unmarshal(m.Result, &result); err != nil {
			return err
		}
	}
	succeeded := 0
	for _, item := range result.Tabs {
		if item.OK {
			succeeded++
		} else {
			fmt.Fprintf(stderr, "nostos: tab %d: %v\n", item.TabID, item.Error)
		}
	}
	for _, item := range result.Groups {
		if item.OK {
			if _, err := fmt.Fprintf(out, "Created group %d %q (%s, %d tabs, window %d)\n", item.GroupID, o.args[0], o.color, len(item.TabIDs), item.WindowID); err != nil {
				return err
			}
		} else {
			fmt.Fprintf(stderr, "nostos: window %d: %v\n", item.WindowID, item.Error)
		}
	}
	if succeeded > 0 {
		_, err := fmt.Fprintf(out, "%s: %d tabs succeeded.\n", o.name, succeeded)
		return err
	}
	if m.OK && o.name != "group" {
		_, err := fmt.Fprintf(out, "%s: completed.\n", o.name)
		return err
	}
	return nil
}
