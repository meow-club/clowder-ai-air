package scheduler

import (
	"testing"
	"time"
)

func TestParseCronAndNext(t *testing.T) {
	sh, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}

	// Daily at 03:00
	c, err := ParseCron("0 3 * * *")
	if err != nil {
		t.Fatal(err)
	}
	got := c.Next(time.Date(2026, 12, 15, 2, 59, 59, 0, sh), sh)
	want := time.Date(2026, 12, 15, 3, 0, 0, 0, sh)
	if !got.Equal(want) {
		t.Fatalf("daily before: got %v want %v", got, want)
	}
	// Strictly after 03:00:00 -> next day
	got = c.Next(want, sh)
	wantNext := time.Date(2026, 12, 16, 3, 0, 0, 0, sh)
	if !got.Equal(wantNext) {
		t.Fatalf("daily exact: got %v want %v", got, wantNext)
	}

	// Non-divisible step */7 in minutes + every 2 hours
	c2, err := ParseCron("*/7 */2 * * *")
	if err != nil {
		t.Fatal(err)
	}
	got2 := c2.Next(time.Date(2026, 12, 15, 1, 59, 0, 0, sh), sh)
	want2 := time.Date(2026, 12, 15, 2, 0, 0, 0, sh)
	if !got2.Equal(want2) {
		t.Fatalf("step 1: got %v want %v", got2, want2)
	}
	got2b := c2.Next(time.Date(2026, 12, 15, 2, 55, 0, 0, sh), sh)
	want2b := time.Date(2026, 12, 15, 2, 56, 0, 0, sh)
	if !got2b.Equal(want2b) {
		t.Fatalf("step 56: got %v want %v", got2b, want2b)
	}

	// Weekday range MON-FRI + Sunday 7 alias
	c3, err := ParseCron("30 9 * * MON-FRI,7")
	if err != nil {
		t.Fatal(err)
	}
	// 2026-12-19 is Saturday -> skips to Sunday 2026-12-20
	sat := time.Date(2026, 12, 19, 10, 0, 0, 0, sh)
	got3 := c3.Next(sat, sh)
	want3 := time.Date(2026, 12, 20, 9, 30, 0, 0, sh)
	if !got3.Equal(want3) {
		t.Fatalf("dow sun: got %v want %v", got3, want3)
	}

	// Leap year Feb 29
	c4, err := ParseCron("0 0 29 2 *")
	if err != nil {
		t.Fatal(err)
	}
	got4 := c4.Next(time.Date(2026, 12, 15, 0, 0, 0, 0, sh), sh)
	want4 := time.Date(2028, 2, 29, 0, 0, 0, 0, sh)
	if !got4.Equal(want4) {
		t.Fatalf("leap year: got %v want %v", got4, want4)
	}

	// Impossible date Feb 31 -> zero time, no infinite loop
	c5, err := ParseCron("0 0 31 2 *")
	if err != nil {
		t.Fatal(err)
	}
	if got5 := c5.Next(time.Date(2026, 12, 15, 0, 0, 0, 0, sh), sh); !got5.IsZero() {
		t.Fatalf("expected zero time for Feb 31, got %v", got5)
	}

	// Presets
	if _, err := ParseCron("@daily"); err != nil {
		t.Fatalf("@daily: %v", err)
	}

	// Invalid expressions
	for _, bad := range []string{"", "* * *", "60 * * * *", "0 25 * * *", "0 0 * 13 *", "0 0 * * */0", "0 0 10-5 * *"} {
		if _, err := ParseCron(bad); err == nil {
			t.Errorf("expected error for invalid cron %q", bad)
		}
	}
}

func TestValidateTimezoneAndComputeNextRun(t *testing.T) {
	// Empty defaults to Asia/Shanghai
	tz, loc, err := ValidateTimezone("")
	if err != nil || tz != DefaultTimezone || loc == nil {
		t.Fatalf("empty timezone: tz=%q loc=%v err=%v", tz, loc, err)
	}
	tz, loc, err = ValidateTimezone("   ")
	if err != nil || tz != DefaultTimezone || loc == nil {
		t.Fatalf("whitespace timezone: tz=%q loc=%v err=%v", tz, loc, err)
	}

	// Standard IANA timezones
	for _, good := range []string{"UTC", "Asia/Shanghai", "America/New_York", "Europe/London"} {
		gotTZ, gotLoc, err := ValidateTimezone(good)
		if err != nil || gotTZ != good || gotLoc == nil {
			t.Fatalf("expected valid timezone %q, got tz=%q loc=%v err=%v", good, gotTZ, gotLoc, err)
		}
	}

	// Invalid / non-IANA timezones rejected
	for _, bad := range []string{"Mars/Phobos", "UTC+8", "GMT+8", "Local", "local", "../UTC", "/UTC"} {
		if _, _, err := ValidateTimezone(bad); err == nil {
			t.Errorf("expected ValidateTimezone(%q) to fail", bad)
		}
		if _, err := ComputeNextRun("0 3 * * *", bad, time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)); err == nil {
			t.Errorf("expected ComputeNextRun with invalid timezone %q to fail", bad)
		}
	}

	// Verify UTC vs Asia/Shanghai difference
	after := time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC)
	nextSH, err := ComputeNextRun("0 3 * * *", "Asia/Shanghai", after)
	if err != nil {
		t.Fatal(err)
	}
	wantSH := time.Date(2026, 12, 22, 19, 0, 0, 0, time.UTC)
	if !nextSH.Equal(wantSH) {
		t.Fatalf("Asia/Shanghai nextRunAt: got %v want %v", nextSH.UTC(), wantSH)
	}
	nextUTC, err := ComputeNextRun("0 3 * * *", "UTC", after)
	if err != nil {
		t.Fatal(err)
	}
	wantUTC := time.Date(2026, 12, 23, 3, 0, 0, 0, time.UTC)
	if !nextUTC.Equal(wantUTC) {
		t.Fatalf("UTC nextRunAt: got %v want %v", nextUTC.UTC(), wantUTC)
	}

	// LoadTimezone remains safe fallback for legacy DB records
	if fallback := LoadTimezone("Mars/Phobos"); fallback == nil {
		t.Fatal("expected LoadTimezone fallback to be non-nil")
	}
}
