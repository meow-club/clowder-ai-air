//go:build !darwin || ios || purego

package main

func newPlatformQuickBrowserChromeHost() quickBrowserChromeHost {
	return nil
}
