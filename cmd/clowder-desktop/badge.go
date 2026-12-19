package main

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"runtime"
	"strconv"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type desktopBadgeController interface {
	SetCount(count int) error
}

type trayBadgeTarget interface {
	SetLabel(label string)
	SetTooltip(tooltip string)
}

type platformDockBadge interface {
	SetLabel(label string) error
	Close()
}

// formatBadgeLabel formats a non-negative unread count for Dock / taskbar /
// menu-bar badges. Zero or negative values return an empty string (hidden).
func formatBadgeLabel(count int) string {
	if count <= 0 {
		return ""
	}
	if count > 99 {
		return "99+"
	}
	return strconv.Itoa(count)
}

func formatTrayTooltip(count int) string {
	if count <= 0 {
		return "Clowder AI"
	}
	if currentDesktopLocale() == "en" {
		if count == 1 {
			return "Clowder AI · 1 unread"
		}
		return fmt.Sprintf("Clowder AI · %d unread", count)
	}
	return fmt.Sprintf("Clowder AI · %d 条待读", count)
}

func supportsTrayTextBadgeForOS(goos string) bool {
	return goos == "darwin"
}

type wailsBadgeController struct {
	mu       sync.Mutex
	count    int
	hasState bool
	closed   bool

	goos     string
	tray     trayBadgeTarget
	platform platformDockBadge
}

func newWailsBadgeController(win *application.WebviewWindow, tray trayBadgeTarget) *wailsBadgeController {
	return &wailsBadgeController{
		goos:     runtime.GOOS,
		tray:     tray,
		platform: newPlatformDockBadge(win),
	}
}

func (c *wailsBadgeController) SetCount(count int) error {
	if count < 0 {
		count = 0
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	if c.hasState && c.count == count {
		c.mu.Unlock()
		return nil
	}
	c.count = count
	c.hasState = true
	platform := c.platform
	tray := c.tray
	goos := c.goos
	c.mu.Unlock()

	return applyBadgeState(count, goos, platform, tray)
}

// Reapply re-applies the last non-zero badge state (used on Windows when the
// main window is restored from hidden/tray state so taskbar overlays refresh).
func (c *wailsBadgeController) Reapply() {
	c.mu.Lock()
	if c.closed || !c.hasState || c.count <= 0 {
		c.mu.Unlock()
		return
	}
	count := c.count
	platform := c.platform
	tray := c.tray
	goos := c.goos
	c.mu.Unlock()

	_ = applyBadgeState(count, goos, platform, tray)
}

// RefreshLocale refreshes the tray tooltip (and Windows taskbar overlay description)
// after the active desktop locale changes.
func (c *wailsBadgeController) RefreshLocale() {
	c.mu.Lock()
	if c.closed || !c.hasState {
		c.mu.Unlock()
		return
	}
	count := c.count
	platform := c.platform
	tray := c.tray
	goos := c.goos
	c.mu.Unlock()

	_ = applyBadgeState(count, goos, platform, tray)
}

func (c *wailsBadgeController) Close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.count = 0
	platform := c.platform
	c.mu.Unlock()

	if platform != nil {
		platform.Close()
	}
}

func applyBadgeState(count int, goos string, platform platformDockBadge, tray trayBadgeTarget) error {
	label := formatBadgeLabel(count)
	var err error
	if platform != nil {
		err = platform.SetLabel(label)
	}
	if tray != nil {
		if supportsTrayTextBadgeForOS(goos) {
			tray.SetLabel(label)
		}
		tray.SetTooltip(formatTrayTooltip(count))
	}
	return err
}

// 5x7 crisp bitmap glyphs for digits 0-9 and '+', used for Windows taskbar
// overlay icons without requiring external font packages or OS font files.
var badgeGlyphs5x7 = map[rune][7]uint8{
	'0': {0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110},
	'1': {0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110},
	'2': {0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111},
	'3': {0b01110, 0b10001, 0b00001, 0b00110, 0b00001, 0b10001, 0b01110},
	'4': {0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010},
	'5': {0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110},
	'6': {0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110},
	'7': {0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000},
	'8': {0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110},
	'9': {0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100},
	'+': {0b00000, 0b00100, 0b00100, 0b11111, 0b00100, 0b00100, 0b00000},
}

// 4x7 compact glyphs used when rendering 3-character labels such as "99+".
var badgeGlyphs4x7 = map[rune][7]uint8{
	'0': {0b0110, 0b1001, 0b1001, 0b1001, 0b1001, 0b1001, 0b0110},
	'1': {0b0100, 0b1100, 0b0100, 0b0100, 0b0100, 0b0100, 0b1110},
	'2': {0b0110, 0b1001, 0b0001, 0b0110, 0b1000, 0b1000, 0b1111},
	'3': {0b1110, 0b0001, 0b0001, 0b0110, 0b0001, 0b0001, 0b1110},
	'4': {0b0010, 0b0110, 0b1010, 0b1010, 0b1111, 0b0010, 0b0010},
	'5': {0b1111, 0b1000, 0b1110, 0b0001, 0b0001, 0b1001, 0b0110},
	'6': {0b0110, 0b1000, 0b1110, 0b1001, 0b1001, 0b1001, 0b0110},
	'7': {0b1111, 0b0001, 0b0010, 0b0100, 0b0100, 0b0100, 0b0100},
	'8': {0b0110, 0b1001, 0b1001, 0b0110, 0b1001, 0b1001, 0b0110},
	'9': {0b0110, 0b1001, 0b1001, 0b0111, 0b0001, 0b0010, 0b1100},
	'+': {0b0000, 0b0100, 0b0100, 0b1110, 0b0100, 0b0100, 0b0000},
}

// renderBadgePNG draws a 32x32 antialiased red circular badge with crisp white
// digits suitable for Windows taskbar overlay icons.
func renderBadgePNG(label string) ([]byte, error) {
	const size = 32
	img := image.NewNRGBA(image.Rect(0, 0, size, size))

	// Red matching macOS system badge (#FF3B30).
	const (
		bgR = 255
		bgG = 59
		bgB = 48
	)
	cx, cy := float64(size-1)/2.0, float64(size-1)/2.0
	radius := float64(size)/2.0 - 0.5
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			dx := float64(x) - cx
			dy := float64(y) - cy
			dist := math.Hypot(dx, dy)
			if dist <= radius-0.6 {
				img.SetNRGBA(x, y, color.NRGBA{R: bgR, G: bgG, B: bgB, A: 255})
			} else if dist < radius+0.6 {
				alpha := uint8(math.Round((radius + 0.6 - dist) / 1.2 * 255))
				img.SetNRGBA(x, y, color.NRGBA{R: bgR, G: bgG, B: bgB, A: alpha})
			}
		}
	}

	runes := []rune(label)
	if len(runes) > 3 {
		runes = []rune("99+")
	}

	white := color.NRGBA{R: 255, G: 255, B: 255, A: 255}
	if len(runes) == 0 {
		// Solid inner white dot fallback if ever called with empty label.
		for y := 0; y < size; y++ {
			for x := 0; x < size; x++ {
				if math.Hypot(float64(x)-cx, float64(y)-cy) <= 4.0 {
					img.SetNRGBA(x, y, white)
				}
			}
		}
	} else {
		glyphW := 5
		scale := 3
		gap := 2
		useCompact := false
		switch len(runes) {
		case 1:
			glyphW, scale, gap = 5, 3, 0
		case 2:
			glyphW, scale, gap = 5, 2, 2
		default:
			glyphW, scale, gap = 4, 2, 1
			useCompact = true
		}

		totalW := len(runes)*glyphW*scale + (len(runes)-1)*gap
		totalH := 7 * scale
		startX := (size - totalW) / 2
		startY := (size - totalH) / 2

		for i, ch := range runes {
			var rows [7]uint8
			var ok bool
			if useCompact {
				rows, ok = badgeGlyphs4x7[ch]
			} else {
				rows, ok = badgeGlyphs5x7[ch]
			}
			if !ok {
				continue
			}
			ox := startX + i*(glyphW*scale+gap)
			for ry := 0; ry < 7; ry++ {
				rowBits := rows[ry]
				for rx := 0; rx < glyphW; rx++ {
					bit := uint8(1) << uint(glyphW-1-rx)
					if rowBits&bit == 0 {
						continue
					}
					for sy := 0; sy < scale; sy++ {
						for sx := 0; sx < scale; sx++ {
							px := ox + rx*scale + sx
							py := startY + ry*scale + sy
							if px >= 0 && px < size && py >= 0 && py < size {
								img.SetNRGBA(px, py, white)
							}
						}
					}
				}
			}
		}
	}

	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}
