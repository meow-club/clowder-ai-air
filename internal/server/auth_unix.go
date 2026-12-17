//go:build !windows

package server

import "os"

func restrictToken(f *os.File) error { return f.Chmod(0600) }
