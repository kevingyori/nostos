package main

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestFixtureRefreshAndConnectionIsolation(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "nostos-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	app, err := startFakeApp(filepath.Join(dir, "app.sock"), buildSnapshot(8))
	if err != nil {
		t.Fatal(err)
	}
	defer app.listener.Close()
	connect := func() (net.Conn, *bufio.Reader) {
		t.Helper()
		c, err := net.Dial("unix", app.listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		c.SetDeadline(time.Now().Add(time.Second))
		c.Write([]byte("{\"type\":\"hello\"}\n"))
		return c, bufio.NewReader(c)
	}
	read := func(r *bufio.Reader) map[string]any {
		t.Helper()
		line, err := r.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(line, &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	c, r := connect()
	hello := read(r)
	if hello["source"] == nil {
		t.Fatal("missing connected source")
	}
	before := read(r)
	c.Write([]byte("{\"type\":\"close-tabs\",\"sourceId\":\"source-1\",\"requestId\":\"fixture-request\",\"tabIds\":[2,4]}\n"))
	result := read(r)
	if result["requestId"] != "fixture-request" || result["ok"] != true {
		t.Fatalf("uncorrelated result: %v", result)
	}
	after := read(r)
	if after["revision"].(float64) <= before["revision"].(float64) {
		t.Fatal("refresh revision did not advance")
	}
	if len(after["tabs"].([]any)) != 6 {
		t.Fatal("closed tabs remain in refresh")
	}
	_, r2 := connect()
	read(r2)
	fresh := read(r2)
	if len(fresh["tabs"].([]any)) != 8 || fresh["revision"] != before["revision"] {
		t.Fatal("mutation leaked into another run")
	}
}
