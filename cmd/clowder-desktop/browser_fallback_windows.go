//go:build windows

package main

import (
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const webView2ClientGUID = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"

func detectWebView2() bool {
	for _, root := range []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE} {
		if k, err := registry.OpenKey(root, `SOFTWARE\Microsoft\EdgeUpdate\Clients\`+webView2ClientGUID, registry.READ|registry.WOW64_32KEY); err == nil {
			pv, _, err := k.GetStringValue("pv")
			_ = k.Close()
			if err == nil && pv != "" && pv != "0.0.0.0" {
				return true
			}
		}
	}
	return false
}

func openDefaultBrowser(rawURL string) error {
	return windows.ShellExecute(0, nil, windows.StringToUTF16Ptr(rawURL), nil, nil, windows.SW_SHOWNORMAL)
}
