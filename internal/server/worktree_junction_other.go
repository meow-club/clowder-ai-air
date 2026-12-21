//go:build !windows

package server

import "context"

func unlinkJunctions(context.Context, string, func() error) (bool, error) { return false, nil }
