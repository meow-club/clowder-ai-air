//go:build !windows

package main

func detectWebView2() bool { return true }

func openDefaultBrowser(string) error { return nil }
