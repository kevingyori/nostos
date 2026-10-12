package main

import (
	"flag"
	"fmt"
	"io"
	"slices"
	"strings"
)

type changes struct {
	Pinned    *bool   `json:"pinned,omitempty"`
	Muted     *bool   `json:"muted,omitempty"`
	Title     *string `json:"title,omitempty"`
	Color     *string `json:"color,omitempty"`
	Collapsed *bool   `json:"collapsed,omitempty"`
}
type destination struct {
	WindowID *int64 `json:"windowId,omitempty"`
	Index    *int64 `json:"index,omitempty"`
}
type command struct {
	Type             string       `json:"type"`
	RequestID        string       `json:"requestId"`
	SourceID         string       `json:"sourceId"`
	TabID            *int64       `json:"tabId,omitempty"`
	WindowID         *int64       `json:"windowId,omitempty"`
	FocusWindow      *bool        `json:"focusWindow,omitempty"`
	TabIDs           []int64      `json:"tabIds,omitempty"`
	GroupID          *int64       `json:"groupId,omitempty"`
	ExpectedWindowID *int64       `json:"expectedWindowId,omitempty"`
	Index            *int64       `json:"index,omitempty"`
	Destination      *destination `json:"destination,omitempty"`
	Changes          *changes     `json:"changes,omitempty"`
	Title            *string      `json:"title,omitempty"`
	Color            *string      `json:"color,omitempty"`
	WindowPolicy     string       `json:"windowPolicy,omitempty"`
}
type options struct {
	name                                 string
	args                                 []string
	json, id, mru, focus, add, collapsed bool
	window, index                        int64
	title, color                         string
	set                                  map[string]bool
}

const help = `Nostos tab switcher

Usage: nostos <command> [flags] [selectors...]
  list [--mru] [--json]       List tabs (default command)
  switch [--id] [--mru] [--focus] <selector>
  close / pin / unpin / mute / unmute / ungroup [--id] [--json] <selectors...>
  move [--window <id>] [--index <n>] [--id] [--json] <selectors...>
  group [--color <color>] [--id] [--json] <name> <selectors...>
  group --add [--id] [--json] <name|id> <selectors...>
  update-group [--title <t>] [--color <c>] [--collapsed] [--json] <name|id>
  move-group --index <n> [--json] <name|id>
  groups / status [--json]
  --version / --help

Selectors: a 1-based list number, a tab id outside the list range, or a
case-insensitive title/URL substring. Use --id for ids from list --json.
Switch activates without raising Chrome; --focus raises it.
Colors: grey, blue, red, yellow, green, pink, purple, cyan, orange.
Flags may precede or follow selectors. Use -- before literal flag-like names.
`

func parse(args []string) (options, error) {
	o := options{name: "list", set: make(map[string]bool)}
	if len(args) > 0 {
		o.name = args[0]
		args = args[1:]
	}
	if slices.Contains([]string{"help", "--help", "-h"}, o.name) || slices.Contains(args, "--help") || slices.Contains(args, "-h") {
		o.name = "help"
		return o, nil
	}
	if slices.Contains([]string{"version", "--version", "-V"}, o.name) {
		o.name = "version"
		return o, nil
	}
	f := flag.NewFlagSet(o.name, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	boolean := func(name string, p *bool) { f.BoolVar(p, name, false, name) }
	switch o.name {
	case "list":
		boolean("json", &o.json)
		boolean("mru", &o.mru)
	case "status", "groups":
		boolean("json", &o.json)
	case "switch":
		boolean("id", &o.id)
		boolean("mru", &o.mru)
		boolean("focus", &o.focus)
	case "close", "pin", "unpin", "mute", "unmute", "ungroup", "move", "group":
		boolean("json", &o.json)
		boolean("id", &o.id)
		if o.name == "move" {
			f.Int64Var(&o.window, "window", 0, "destination window")
			f.Int64Var(&o.index, "index", 0, "destination index")
		}
		if o.name == "group" {
			boolean("add", &o.add)
			f.StringVar(&o.color, "color", "", "group color")
		}
	case "update-group":
		boolean("json", &o.json)
		boolean("collapsed", &o.collapsed)
		f.StringVar(&o.title, "title", "", "new title")
		f.StringVar(&o.color, "color", "", "group color")
	case "move-group":
		boolean("json", &o.json)
		f.Int64Var(&o.index, "index", 0, "destination index")
	default:
		return o, failure("invalid-message", "Unknown command: "+o.name)
	}
	// Collect flags first while respecting their arity and the explicit -- delimiter.
	var flags, positionals []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			positionals = append(positionals, args[i+1:]...)
			break
		}
		if strings.HasPrefix(a, "-") {
			flags = append(flags, a)
			name, _, hasValue := strings.Cut(strings.TrimLeft(a, "-"), "=")
			fl := f.Lookup(name)
			if fl == nil {
				return o, failure("invalid-message", "Unknown flag: "+a)
			}
			b, isBool := fl.Value.(interface{ IsBoolFlag() bool })
			if !hasValue && !(isBool && b.IsBoolFlag()) {
				i++
				if i == len(args) {
					return o, failure("invalid-message", "Missing value for "+a)
				}
				flags = append(flags, args[i])
			}
		} else {
			positionals = append(positionals, a)
		}
	}
	if err := f.Parse(append(append(flags, "--"), positionals...)); err != nil {
		return o, failure("invalid-message", err.Error())
	}
	f.Visit(func(f *flag.Flag) { o.set[f.Name] = true })
	o.args = f.Args()
	bad := func(message string) (options, error) { return o, failure("invalid-message", message) }
	n := len(o.args)
	switch o.name {
	case "list", "groups", "status":
		if n != 0 {
			return bad("Unexpected positional arguments")
		}
	case "switch", "update-group", "move-group":
		if n != 1 {
			return bad(o.name + " needs exactly one selector")
		}
	case "group":
		if n < 2 {
			return bad("group needs a name and tab selectors")
		}
	default:
		if n == 0 {
			return bad(o.name + " needs tab selectors")
		}
	}
	if o.set["index"] && o.index < -1 {
		return bad("--index must be -1 or greater")
	}
	if o.name == "move" && !o.set["window"] && !o.set["index"] {
		return bad("move needs --window or --index")
	}
	if o.name == "move-group" && !o.set["index"] {
		return bad("move-group needs --index")
	}
	if o.name == "update-group" && !o.set["title"] && !o.set["color"] && !o.collapsed {
		return bad("update-group needs a change")
	}
	if o.add && o.set["color"] {
		return bad("--add does not accept --color")
	}
	if o.set["color"] && !slices.Contains(strings.Fields("grey blue red yellow green pink purple cyan orange"), o.color) {
		return bad("Invalid group color: " + o.color)
	}
	return o, nil
}
func prepare(o options, s snapshot) (command, []tab, error) {
	c := command{}
	args := o.args
	var g group
	if o.name == "group" {
		args = args[1:]
	}
	var selected []tab
	seen := make(map[int64]bool)
	if o.name != "update-group" && o.name != "move-group" {
		tabs := ordered(s.Tabs, o.mru)
		for _, a := range args {
			t, err := resolve(tabs, a, o.id)
			if err != nil {
				return c, nil, err
			}
			if !seen[t.ID] {
				selected = append(selected, t)
				c.TabIDs = append(c.TabIDs, t.ID)
				seen[t.ID] = true
			}
		}
	}
	if o.name == "update-group" || o.name == "move-group" || (o.name == "group" && o.add) {
		var window *int64
		if o.add {
			window = &selected[0].WindowID
		}
		var err error
		g, err = resolveGroup(s.Groups, o.args[0], window)
		if err != nil {
			return c, nil, err
		}
		for _, t := range selected {
			if t.WindowID != g.WindowID {
				return c, nil, failure("command-failed", "Every selected tab must be in the group's window")
			}
		}
		c.GroupID, c.ExpectedWindowID = &g.ID, &g.WindowID
	}
	switch o.name {
	case "switch":
		c.Type = "activate-tab"
		c.TabIDs = nil
		c.TabID = &selected[0].ID
		c.WindowID = &selected[0].WindowID
		c.FocusWindow = &o.focus
	case "close":
		c.Type = "close-tabs"
	case "ungroup":
		c.Type = "ungroup-tabs"
	case "pin", "unpin", "mute", "unmute":
		c.Type = "update-tabs"
		c.Changes = &changes{}
		v := o.name == "pin" || o.name == "mute"
		if o.name == "pin" || o.name == "unpin" {
			c.Changes.Pinned = &v
		} else {
			c.Changes.Muted = &v
		}
	case "move":
		c.Type = "move-tabs"
		c.Destination = &destination{}
		if o.set["window"] {
			c.Destination.WindowID = &o.window
		}
		if o.set["index"] {
			c.Destination.Index = &o.index
		}
	case "group":
		if o.add {
			c.Type = "add-to-group"
		} else {
			c.Type = "create-group"
			c.Title = &o.args[0]
			c.WindowPolicy = "per-window"
			if o.set["color"] {
				c.Color = &o.color
			}
		}
	case "move-group":
		c.Type = "move-group"
		c.Index = &o.index
	case "update-group":
		c.Type = "update-group"
		c.Changes = &changes{}
		if o.set["title"] {
			c.Changes.Title = &o.title
		}
		if o.set["color"] {
			c.Changes.Color = &o.color
		}
		if o.collapsed {
			c.Changes.Collapsed = &o.collapsed
		}
	default:
		return c, nil, fmt.Errorf("cannot prepare %s", o.name)
	}
	return c, selected, nil
}
