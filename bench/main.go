// Command bench measures N protocol-compatible CLIs against a deterministic app.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"syscall"
	"time"
)

type binFlags []string

func (b *binFlags) String() string     { return strings.Join(*b, ",") }
func (b *binFlags) Set(v string) error { *b = append(*b, v); return nil }

type binary struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Size int64  `json:"sizeBytes"`
	RSS  int64  `json:"peakRssBytes"`
}
type scenario struct {
	Name string
	Args []string
}

func scenarios() []scenario {
	args := [][]string{
		{"--version"}, {"--help"}, {"list"}, {"list", "--json"}, {"switch", "2"}, {"close", "2", "4", "--json"}, {"groups", "--json"}, {"status"},
		{"list", "--mru"}, {"switch", "2", "--focus"}, {"switch", "2", "--mru"}, {"switch", "2", "--id"}, {"switch", "accounts.example.com"}, {"status", "--json"},
		{"pin", "3", "--json"}, {"unpin", "2", "--json"}, {"mute", "2", "--json"}, {"unmute", "2", "--json"},
		{"move", "2", "--window", "2", "--index", "0", "--json"}, {"group", "Bench", "2", "4", "--color", "cyan", "--json"},
		{"group", "--add", "Work", "2", "--json"}, {"update-group", "Work", "--title", "Updated", "--collapsed", "--json"}, {"ungroup", "4", "--json"}, {"move-group", "Work", "--index", "0", "--json"},
	}
	out := []scenario{}
	for _, a := range args {
		out = append(out, scenario{strings.Join(a, " "), a})
	}
	return out
}

type result struct {
	Code           int
	Stdout, Stderr []byte
	Duration       time.Duration
	Err            string
	RSS            int64
}

func run(b binary, s scenario, socket string) result {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, b.Path, s.Args...)
	// Strip inherited diagnostics and overrides so all binaries see the same setup.
	env := []string{}
	for _, v := range os.Environ() {
		if !strings.HasPrefix(v, "NOSTOS_") {
			env = append(env, v)
		}
	}
	cmd.Env = append(env, "NOSTOS_SOCKET_PATH="+socket, "NOSTOS_TIMEOUT_MS=2000", "NOSTOS_REFRESH_TIMEOUT_MS=200")
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	start := time.Now()
	err := cmd.Run()
	r := result{Stdout: stdout.Bytes(), Stderr: stderr.Bytes(), Duration: time.Since(start)}
	if cmd.ProcessState != nil {
		r.Code = cmd.ProcessState.ExitCode()
		if usage, ok := cmd.ProcessState.SysUsage().(*syscall.Rusage); ok {
			r.RSS = usage.Maxrss
			if runtime.GOOS != "darwin" {
				r.RSS *= 1024
			}
		}
	}
	if err != nil {
		if _, ok := err.(*exec.ExitError); !ok {
			r.Err = err.Error()
			r.Code = -1
		}
	}
	if ctx.Err() != nil {
		r.Err = ctx.Err().Error()
	}
	return r
}

// Only requestId values are normalized; ULID-looking titles must still compare.
var compactRequestID = regexp.MustCompile(`("requestId"\s*:\s*")[0-9A-HJKMNP-TV-Z]{26}(")`)

func normalized(b []byte) []byte { return compactRequestID.ReplaceAll(b, []byte(`${1}ULID${2}`)) }
func equal(a, b result) bool {
	return a.Err == "" && b.Err == "" && a.Code == b.Code && bytes.Equal(normalized(a.Stdout), normalized(b.Stdout)) && bytes.Equal(normalized(a.Stderr), normalized(b.Stderr))
}
func diff(refName, name string, a, b result) {
	fmt.Printf("\nMismatch %s vs %s: exit %d/%d, launch error %q/%q\n", refName, name, a.Code, b.Code, a.Err, b.Err)
	for _, stream := range []struct {
		name string
		a, b []byte
	}{{"stdout", a.Stdout, b.Stdout}, {"stderr", a.Stderr, b.Stderr}} {
		if bytes.Equal(normalized(stream.a), normalized(stream.b)) {
			continue
		}
		x, y := strings.Split(string(normalized(stream.a)), "\n"), strings.Split(string(normalized(stream.b)), "\n")
		n := max(len(x), len(y))
		for i := 0; i < n; i++ {
			if i < len(x) && i < len(y) && x[i] == y[i] {
				continue
			}
			fmt.Printf("--- %s/%s\n+++ %s/%s\n@@ line %d @@\n", refName, stream.name, name, stream.name, i+1)
			for j := max(0, i-1); j < min(n, i+2); j++ {
				if j < i && j < len(x) {
					fmt.Printf(" %s\n", short(x[j]))
					continue
				}
				if j < len(x) {
					fmt.Printf("-%s\n", short(x[j]))
				}
				if j < len(y) {
					fmt.Printf("+%s\n", short(y[j]))
				}
			}
			break
		}
	}
}
func short(s string) string {
	r := []rune(s)
	if len(r) > 180 {
		return string(r[:180]) + "…"
	}
	return s
}

type sample struct {
	Scenario   string `json:"scenario"`
	Binary     string `json:"binary"`
	Iteration  int    `json:"iteration"`
	Order      int    `json:"order"`
	DurationNS int64  `json:"durationNs"`
	ExitCode   int    `json:"exitCode"`
	Pass       bool   `json:"pass"`
	Error      string `json:"error,omitempty"`
}
type summary struct{ Min, Median, Mean, P95 float64 }

func summarize(ds []float64) summary {
	sort.Float64s(ds)
	total := 0.0
	for _, d := range ds {
		total += d
	}
	median := ds[len(ds)/2]
	if len(ds)%2 == 0 {
		median = (ds[len(ds)/2-1] + median) / 2
	}
	return summary{ds[0], median, total / float64(len(ds)), ds[int(math.Ceil(.95*float64(len(ds))))-1]}
}
func fatal(err any) { fmt.Fprintln(os.Stderr, err); os.Exit(2) }
func main() {
	var bins binFlags
	flag.Var(&bins, "bin", "repeat name=path; first available binary is reference")
	refName := flag.String("ref", "", "reference binary name")
	tabs := flag.Int("tabs", 250, "fixture tab count (at least 8)")
	runs := flag.Int("runs", 30, "measured runs")
	warmup := flag.Int("warmup", 3, "warmup iterations")
	filter := flag.String("scenarios", "", "comma-separated exact scenario names or command names")
	dump := flag.String("dump", "", "write snapshot JSON and exit")
	jsonPath := flag.String("json", "", "write raw measured samples and metadata")
	flag.Parse()
	if *tabs < 8 || *runs < 1 || *warmup < 0 {
		fatal("require -tabs >= 8, -runs >= 1, -warmup >= 0")
	}
	if flag.NArg() > 0 {
		fatal("unexpected positional arguments")
	}
	fixture := buildSnapshot(*tabs)
	if *dump != "" {
		if err := os.WriteFile(*dump, fixture, 0644); err != nil {
			fatal(err)
		}
		return
	}
	bs := []binary{}
	names := map[string]bool{}
	for _, spec := range bins {
		name, path, ok := strings.Cut(spec, "=")
		if !ok || name == "" || path == "" {
			fatal("invalid -bin: " + spec)
		}
		if names[name] {
			fatal("duplicate binary name: " + name)
		}
		if strings.ContainsAny(name, "|\n\r") {
			fatal("invalid binary name")
		}
		names[name] = true
		path, err := filepath.Abs(path)
		if err != nil {
			fatal(err)
		}
		info, err := os.Stat(path)
		if os.IsNotExist(err) {
			fmt.Fprintf(os.Stderr, "warning: skipping missing binary %s (%s)\n", name, path)
			continue
		}
		if err != nil {
			fatal(err)
		}
		if !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
			fatal("binary is not an executable file: " + path)
		}
		bs = append(bs, binary{Name: name, Path: path, Size: info.Size()})
	}
	if len(bs) == 0 {
		fatal("no available binaries; specify -bin name=path")
	}
	ref := 0
	if *refName != "" {
		ref = -1
		for i, b := range bs {
			if b.Name == *refName {
				ref = i
			}
		}
		if ref < 0 {
			fatal("requested reference is unavailable: " + *refName)
		}
	}
	selected := []scenario{}
	filters := map[string]bool{}
	if *filter != "" {
		for _, v := range strings.Split(*filter, ",") {
			filters[strings.TrimSpace(v)] = false
		}
	}
	for _, s := range scenarios() {
		include := len(filters) == 0
		for f := range filters {
			if f == s.Name || f == s.Args[0] {
				include = true
				filters[f] = true
			}
		}
		if include {
			selected = append(selected, s)
		}
	}
	for f, matched := range filters {
		if !matched {
			fatal("unknown scenario filter: " + f)
		}
	}
	dir, err := os.MkdirTemp("/tmp", "nostos-bench-")
	if err != nil {
		fatal(err)
	}
	defer os.RemoveAll(dir)
	socket := filepath.Join(dir, "cli.sock")
	app, err := startFakeApp(socket, fixture)
	if err != nil {
		fatal(err)
	}
	defer app.listener.Close()
	fmt.Printf("## %d tabs (%.1f KiB), reference: %s\n\n%d measured runs, %d warmup iterations. Times include process startup, socket exchange and output capture.\n", *tabs, float64(len(fixture))/1024, bs[ref].Name, *runs, *warmup)
	passes := make([][]bool, len(selected))
	summaries := make([][]summary, len(selected))
	samples := []sample{}
	failures := 0
	for si, s := range selected {
		base := run(bs[ref], s, socket)
		passes[si] = make([]bool, len(bs))
		summaries[si] = make([]summary, len(bs))
		reported := make([]bool, len(bs))
		ds := make([][]float64, len(bs))
		for i := range bs {
			passes[si][i] = true
		}
		for iteration := -*warmup; iteration < *runs; iteration++ {
			for order := 0; order < len(bs); order++ {
				bi := ((iteration+*warmup)%len(bs) + order) % len(bs)
				r := run(bs[bi], s, socket)
				pass := equal(base, r)
				if !pass {
					passes[si][bi] = false
					if !reported[bi] {
						fmt.Printf("\nScenario: `%s`\n", s.Name)
						diff(bs[ref].Name, bs[bi].Name, base, r)
						reported[bi] = true
					}
				}
				if iteration >= 0 {
					ds[bi] = append(ds[bi], float64(r.Duration)/1e6)
					samples = append(samples, sample{s.Name, bs[bi].Name, iteration, order, int64(r.Duration), r.Code, pass, r.Err})
				}
			}
		}
		for bi := range bs {
			summaries[si][bi] = summarize(ds[bi])
			if !passes[si][bi] {
				failures++
			}
		}
	}
	fmt.Print("\n| Scenario |")
	for _, b := range bs {
		fmt.Printf(" %s median (ms) | speedup vs %s |", b.Name, bs[ref].Name)
	}
	fmt.Print("\n| --- |")
	for range bs {
		fmt.Print(" ---: | ---: |")
	}
	fmt.Println()
	for si, s := range selected {
		fmt.Printf("| `%s` |", s.Name)
		for bi := range bs {
			mark := ""
			if !passes[si][bi] {
				mark = " **FAIL**"
			}
			fmt.Printf(" %.3f%s | %.2fx |", summaries[si][bi].Median, mark, summaries[si][ref].Median/summaries[si][bi].Median)
		}
		fmt.Println()
	}
	fmt.Print("\nCorrectness (exit code, stdout, stderr; includes warmups and every measured run):\n\n| Scenario |")
	for _, b := range bs {
		fmt.Printf(" %s |", b.Name)
	}
	fmt.Print("\n| --- |")
	for range bs {
		fmt.Print(" --- |")
	}
	fmt.Println()
	for si, s := range selected {
		fmt.Printf("| `%s` |", s.Name)
		for bi := range bs {
			v := "PASS"
			if !passes[si][bi] {
				v = "FAIL"
			}
			fmt.Printf(" %s |", v)
		}
		fmt.Println()
	}
	fmt.Print("\n| Binary | File size (bytes) | Peak RSS, list --json (bytes) |\n| --- | ---: | ---: |\n")
	for i := range bs {
		r := run(bs[i], scenario{"list --json", []string{"list", "--json"}}, socket)
		bs[i].RSS = r.RSS
		rss := fmt.Sprint(r.RSS)
		if r.Err != "" || r.Code != 0 {
			rss = "unavailable"
		}
		fmt.Printf("| %s | %d | %s |\n", bs[i].Name, bs[i].Size, rss)
	}
	fmt.Print("\nTiming details (ms):\n\n| Scenario | Binary | min | median | mean | p95 |\n| --- | --- | ---: | ---: | ---: | ---: |\n")
	for si, s := range selected {
		for bi, b := range bs {
			st := summaries[si][bi]
			fmt.Printf("| `%s` | %s | %.3f | %.3f | %.3f | %.3f |\n", s.Name, b.Name, st.Min, st.Median, st.Mean, st.P95)
		}
	}
	if *jsonPath != "" {
		report := struct {
			Tabs          int      `json:"tabs"`
			SnapshotBytes int      `json:"snapshotBytes"`
			Reference     string   `json:"reference"`
			Runs          int      `json:"runs"`
			Warmup        int      `json:"warmup"`
			Binaries      []binary `json:"binaries"`
			Samples       []sample `json:"samples"`
		}{*tabs, len(fixture), bs[ref].Name, *runs, *warmup, bs, samples}
		data, err := json.MarshalIndent(report, "", "  ")
		if err != nil {
			fatal(err)
		}
		if err := os.WriteFile(*jsonPath, append(data, '\n'), 0644); err != nil {
			fatal(err)
		}
	}
	if failures > 0 {
		fmt.Printf("\n%d binary/scenario pairs failed parity.\n", failures)
		os.Exit(1)
	}
}
