package main

import (
	"bytes"
	"testing"
)

func TestParityOnlyNormalizesRequestIDs(t *testing.T) {
	a := result{Stdout: []byte(`{"requestId":"01ARZ3NDEKTSV4RRFFQ69G5FAV","title":"01ARZ3NDEKTSV4RRFFQ69G5FAV"}`)}
	b := result{Stdout: []byte(`{"requestId":"01BX5ZZKBKACTAV9WEVGEMMVRZ","title":"01ARZ3NDEKTSV4RRFFQ69G5FAV"}`)}
	if !equal(a, b) {
		t.Fatal("per-run request IDs must normalize")
	}
	b.Stdout = bytes.ReplaceAll(b.Stdout, []byte(`"title":"01ARZ3NDEKTSV4RRFFQ69G5FAV"`), []byte(`"title":"01BX5ZZKBKACTAV9WEVGEMMVRZ"`))
	if equal(a, b) {
		t.Fatal("title differences must not normalize")
	}
	b = a
	b.Stderr = []byte("warning\n")
	if equal(a, b) {
		t.Fatal("stderr mismatch ignored")
	}
	b = a
	b.Code = 1
	if equal(a, b) {
		t.Fatal("exit mismatch ignored")
	}
	b = a
	b.Err = "start failed"
	if equal(a, b) {
		t.Fatal("launch failure ignored")
	}
}
func TestStatistics(t *testing.T) {
	s := summarize([]float64{4, 1, 3, 2})
	if s.Min != 1 || s.Median != 2.5 || s.Mean != 2.5 || s.P95 != 4 {
		t.Fatalf("unexpected summary: %+v", s)
	}
}
