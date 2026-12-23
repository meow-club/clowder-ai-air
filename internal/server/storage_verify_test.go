package server

import (
	"os"
	"testing"
)

func BenchmarkStorageStatus(b *testing.B) {
	path := os.Getenv("STATUS_SAMPLE")
	if path == "" {
		b.Skip("set STATUS_SAMPLE to git status --porcelain=v2 -z output")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	for b.Loop() {
		parseGitPorcelainV2Z(".", raw)
	}
}

func TestStorageStatusUnknownOrTruncated(t *testing.T) {
	for _, raw := range []string{"! bin/\x00x unknown\x00", "! bin/", "1 broken\x00", "2 broken\x00"} {
		if !parseGitPorcelainV2Z(".", []byte(raw)).invalid {
			t.Fatal("accepted malformed status", raw)
		}
	}
}
