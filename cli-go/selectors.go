package main

import (
	"cmp"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

func ordered(tabs []tab, mru bool) []tab {
	out := slices.Clone(tabs)
	if !mru {
		slices.SortStableFunc(out, func(a, b tab) int {
			return cmp.Or(cmp.Compare(a.WindowID, b.WindowID), cmp.Compare(a.Index, b.Index))
		})
	}
	return out
}
func resolve(tabs []tab, selector string, id bool) (tab, error) {
	selector = strings.TrimSpace(selector)
	if selector == "" {
		return tab{}, failure("invalid-message", "Empty selector")
	}
	numeric := strings.IndexFunc(selector, func(r rune) bool { return r < '0' || r > '9' }) < 0
	if id && !numeric {
		return tab{}, failure("invalid-message", "Expected a numeric tab id")
	}
	if numeric {
		n, err := strconv.ParseInt(selector, 10, 64)
		if err == nil {
			if !id && n > 0 && n <= int64(len(tabs)) {
				return tabs[n-1], nil
			}
			for _, t := range tabs {
				if t.ID == n {
					return t, nil
				}
			}
		}
		return tab{}, failure("tab-not-found", "No tab "+selector)
	}
	needle := strings.ToLower(selector)
	var found []tab
	for _, t := range tabs {
		if strings.Contains(strings.ToLower(t.Title+"\n"+t.URL), needle) {
			found = append(found, t)
		}
	}
	if len(found) == 0 {
		return tab{}, failure("tab-not-found", "No tab matches "+selector)
	}
	if len(found) > 1 {
		return tab{}, failure("ambiguous-match", fmt.Sprintf("%q matches %d tabs; use a list number, --id, or narrower text", selector, len(found)))
	}
	return found[0], nil
}
func resolveGroup(groups []group, selector string, window *int64) (group, error) {
	selector = strings.TrimSpace(selector)
	if selector == "" {
		return group{}, failure("invalid-message", "Empty group selector")
	}
	n, err := strconv.ParseInt(selector, 10, 64)
	if err == nil {
		for _, g := range groups {
			if g.ID == n {
				if window != nil && g.WindowID != *window {
					return group{}, failure("stale-window", "Group is in another window")
				}
				return g, nil
			}
		}
	}
	var found []group
	for _, g := range groups {
		if (window == nil || g.WindowID == *window) && strings.Contains(strings.ToLower(g.Title), strings.ToLower(selector)) {
			found = append(found, g)
		}
	}
	if len(found) == 0 {
		return group{}, failure("group-not-found", "No group matches "+selector)
	}
	if len(found) > 1 {
		return group{}, failure("ambiguous-match", "Multiple groups match; use a group id")
	}
	return found[0], nil
}
func host(s string) string {
	u, err := url.Parse(s)
	if err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return s
}
func clean(s string) string { return strings.Join(strings.Fields(s), " ") }
