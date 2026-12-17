//go:build !windows

package fileguard

func expandShortName(p string) string { return p }
