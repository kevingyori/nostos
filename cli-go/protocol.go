package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

const version = "4.8.0"

type tab struct {
	ID        int64  `json:"id"`
	WindowID  int64  `json:"windowId"`
	Index     int64  `json:"index"`
	Active    bool   `json:"active"`
	Pinned    bool   `json:"pinned"`
	GroupID   *int64 `json:"groupId"`
	Muted     bool   `json:"muted"`
	Audible   bool   `json:"audible"`
	Discarded bool   `json:"discarded"`
	Title     string `json:"title"`
	URL       string `json:"url"`
}
type group struct {
	ID        int64  `json:"id"`
	WindowID  int64  `json:"windowId"`
	Title     string `json:"title"`
	Color     string `json:"color"`
	Collapsed bool   `json:"collapsed"`
}
type snapshot struct {
	SourceID    string  `json:"sourceId"`
	Revision    int64   `json:"revision"`
	ActiveTabID *int64  `json:"activeTabId"`
	Tabs        []tab   `json:"tabs"`
	Groups      []group `json:"groups"`
}
type source struct {
	SourceID         *string   `json:"sourceId,omitempty"`
	ProfileID        *string   `json:"profileId,omitempty"`
	ExtensionVersion *string   `json:"extensionVersion,omitempty"`
	Revision         *int64    `json:"revision,omitempty"`
	Commands         *[]string `json:"commands,omitempty"`
}
type protocolError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

func (e *protocolError) Error() string   { return e.Message + " (" + e.Code + ")" }
func failure(code, message string) error { return &protocolError{Code: code, Message: message} }

type message struct {
	Type       string         `json:"type"`
	OK         bool           `json:"ok"`
	Version    *int           `json:"version,omitempty"`
	HubVersion *string        `json:"hubVersion,omitempty"`
	Source     *source        `json:"source,omitempty"`
	RequestID  string         `json:"requestId,omitempty"`
	Error      *protocolError `json:"error,omitempty"`
	Result     jsontext.Value `json:"result,omitempty"`
}
type hello struct {
	Type     string `json:"type"`
	Role     string `json:"role"`
	Protocol struct {
		Min int `json:"min"`
		Max int `json:"max"`
	} `json:"protocol"`
	Client struct {
		Name       string `json:"name"`
		Version    string `json:"version"`
		InstanceID string `json:"instanceId"`
	} `json:"client"`
	Receive []string `json:"receive"`
}
type bridge struct {
	conn     net.Conn
	scanner  *bufio.Scanner
	hello    message
	snapshot snapshot
	raw      jsontext.Value
	timeout  time.Duration
}

func duration(name string, fallback time.Duration) time.Duration {
	n, err := strconv.ParseFloat(os.Getenv(name), 64)
	if err == nil && n >= 0 && n < 1e12 {
		return time.Duration(n * float64(time.Millisecond))
	}
	return fallback
}
func connect(ctx context.Context) (*bridge, error) {
	path := os.Getenv("NOSTOS_SOCKET_PATH")
	if path == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		path = filepath.Join(home, ".nostos-switcher-swift.sock")
	}
	timeout := duration("NOSTOS_TIMEOUT_MS", 3*time.Second)
	dialCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	dialer := net.Dialer{}
	var conn net.Conn
	for {
		var err error
		conn, err = dialer.DialContext(dialCtx, "unix", path)
		if err == nil {
			break
		}
		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, fmt.Errorf("connect %s: %w", path, err)
		}
		select {
		case <-dialCtx.Done():
			return nil, failure("app-not-running", fmt.Sprintf("Open the Nostos app: %v", err))
		case <-time.After(25 * time.Millisecond):
		}
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	b := &bridge{conn: conn, scanner: bufio.NewScanner(conn), timeout: timeout}
	b.scanner.Buffer(make([]byte, 64<<10), 8<<20)
	h := hello{Type: "hello", Role: "cli", Receive: []string{"tabs-snapshot"}}
	h.Protocol.Min, h.Protocol.Max = 1, 1
	h.Client.Name, h.Client.Version, h.Client.InstanceID = "nostos-cli", version, rand.Text()
	if err := b.send(h); err != nil {
		conn.Close()
		return nil, err
	}
	deadline := time.Now().Add(timeout)
	for {
		m, _, err := b.read(deadline)
		if err != nil {
			conn.Close()
			return nil, fmt.Errorf("handshake: %w", err)
		}
		if m.Type == "hello-result" {
			if !m.OK {
				conn.Close()
				if m.Error != nil {
					return nil, m.Error
				}
				return nil, failure("protocol-version-mismatch", "Handshake rejected")
			}
			b.hello = m
			return b, nil
		}
	}
}
func (b *bridge) send(v any) error {
	if err := b.conn.SetWriteDeadline(time.Now().Add(b.timeout)); err != nil {
		return err
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, err := b.conn.Write(append(data, '\n')); err != nil {
		return fmt.Errorf("send: %w", err)
	}
	return nil
}
func (b *bridge) read(deadline time.Time) (message, jsontext.Value, error) {
	if err := b.conn.SetReadDeadline(deadline); err != nil {
		return message{}, nil, err
	}
	for b.scanner.Scan() {
		line := b.scanner.Bytes()
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		// One pass decodes the envelope and, for snapshots, the tabs too.
		var v struct {
			message  `json:",inline"`
			snapshot `json:",inline"`
		}
		if err := json.Unmarshal(line, &v); err != nil {
			return v.message, nil, fmt.Errorf("decode message: %w", err)
		}
		raw := append(jsontext.Value(nil), line...)
		if v.Type == "tabs-snapshot" {
			b.snapshot, b.raw = v.snapshot, raw
		}
		return v.message, raw, nil
	}
	if err := b.scanner.Err(); err != nil {
		return message{}, nil, fmt.Errorf("read socket: %w", err)
	}
	return message{}, nil, io.EOF
}
func (b *bridge) initial() error {
	deadline := time.Now().Add(b.timeout)
	for b.raw == nil {
		if _, _, err := b.read(deadline); err != nil {
			return failure("source-disconnected", fmt.Sprintf("Chrome is not connected: %v", err))
		}
	}
	return nil
}
func (b *bridge) command(c *command) (message, jsontext.Value, error) {
	if b.snapshot.SourceID == "" {
		return message{}, nil, failure("command-failed", "Snapshot has no sourceId; update the Nostos app")
	}
	c.RequestID, c.SourceID = rand.Text(), b.snapshot.SourceID
	revision := b.snapshot.Revision
	if err := b.send(c); err != nil {
		return message{}, nil, failure("outcome-unknown", err.Error()+"; do not retry automatically")
	}
	deadline := time.Now().Add(b.timeout)
	for {
		m, raw, err := b.read(deadline)
		if err != nil {
			return m, nil, failure("outcome-unknown", err.Error()+"; do not retry automatically")
		}
		if m.Type != "command-result" || m.RequestID != c.RequestID {
			continue
		}
		if m.OK && c.Type != "activate-tab" {
			refresh := time.Now().Add(duration("NOSTOS_REFRESH_TIMEOUT_MS", 1500*time.Millisecond))
			for b.snapshot.SourceID != c.SourceID || b.snapshot.Revision <= revision {
				if _, _, err := b.read(refresh); err != nil {
					break
				}
			}
		}
		return m, raw, nil
	}
}
func errorCode(err error) *protocolError {
	var p *protocolError
	if errors.As(err, &p) {
		return p
	}
	return &protocolError{Code: "command-failed", Message: err.Error()}
}
