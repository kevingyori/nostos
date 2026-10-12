package main

import (
	"bufio"
	"encoding/json/v2"
	"io"
	"os"
	"testing"
)

// BenchmarkHotPath exercises the per-command work at 2,000 tabs. Profile it
// with -cpuprofile; saving that as default.pgo enables PGO, which measured
// ~2.5% in-process and no end-to-end change, so it is not checked in.
func BenchmarkHotPath(b *testing.B) {
	line, err := os.ReadFile("snapshot-2000.json")
	if err != nil {
		b.Skip("snapshot-2000.json missing; dump it with bench/bin/bench -tabs 2000 -dump")
	}
	w := bufio.NewWriter(io.Discard)
	for b.Loop() {
		var v struct {
			message  `json:",inline"`
			snapshot `json:",inline"`
		}
		if err := json.Unmarshal(line, &v); err != nil {
			b.Fatal(err)
		}
		_ = printTabs(w, v.snapshot, false)
		_ = printSnapshot(w, &bridge{snapshot: v.snapshot, raw: line})
		_ = printGroups(w, v.snapshot, true)
		w.Flush()
	}
}
