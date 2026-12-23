//go:build windows

package updater

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

func readMandatoryLabelSDDL(path string) (string, error) {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.LABEL_SECURITY_INFORMATION)
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if sd == nil {
		return "", nil
	}
	return sd.String(), nil
}

func isLowMandatoryIntegrity(path string) (bool, error) {
	sddl, err := readMandatoryLabelSDDL(path)
	if err != nil {
		return false, err
	}
	return hasLowMandatoryLabel(sddl), nil
}

func hasCappingMandatoryIntegrity(path string) (bool, error) {
	sddl, err := readMandatoryLabelSDDL(path)
	if err != nil {
		return false, err
	}
	return hasCappingMandatoryLabel(sddl), nil
}

const (
	securityMandatoryMediumRID uint32 = 0x2000
	securityMandatoryHighRID   uint32 = 0x3000
)

func currentProcessIntegrityRID() uint32 {
	var bufSize uint32
	tok := windows.GetCurrentProcessToken()
	_ = windows.GetTokenInformation(tok, windows.TokenIntegrityLevel, nil, 0, &bufSize)
	if bufSize == 0 {
		return securityMandatoryMediumRID
	}
	buf := make([]byte, bufSize)
	if err := windows.GetTokenInformation(tok, windows.TokenIntegrityLevel, &buf[0], bufSize, &bufSize); err != nil {
		return securityMandatoryMediumRID
	}
	label := (*windows.Tokenmandatorylabel)(unsafe.Pointer(&buf[0]))
	if label.Label.Sid == nil {
		return securityMandatoryMediumRID
	}
	count := label.Label.Sid.SubAuthorityCount()
	if count == 0 {
		return securityMandatoryMediumRID
	}
	return label.Label.Sid.SubAuthority(uint32(count - 1))
}

func setMandatoryIntegrityLabel(path string, isDir bool, trustee string) error {
	sddl := fmt.Sprintf("S:(ML;;NW;;;%s)", trustee)
	if isDir {
		sddl = fmt.Sprintf("S:(ML;OICI;NW;;;%s)", trustee)
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	sacl, _, err := sd.SACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.LABEL_SECURITY_INFORMATION, nil, nil, nil, sacl)
}

func clearMandatoryIntegrity(path string, isDir bool) error {
	// Clearing the explicit Mandatory Label SACL lets Windows inherit the
	// caller's integrity level naturally (Medium for standard UAC users,
	// High for Administrator/UAC-disabled sessions matching explorer.exe).
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.LABEL_SECURITY_INFORMATION, nil, nil, nil, nil); err != nil {
		return err
	}
	stillCapping, checkErr := hasCappingMandatoryIntegrity(path)
	if checkErr != nil {
		return checkErr
	}
	if !stillCapping {
		return nil
	}
	// An ancestor directory above the install folder still propagates a
	// capping label (Low or Medium). Try protecting the SACL first so no
	// inherited capping label is left behind.
	if protErr := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.LABEL_SECURITY_INFORMATION|windows.PROTECTED_SACL_SECURITY_INFORMATION, nil, nil, nil, nil); protErr == nil {
		stillCapping, checkErr = hasCappingMandatoryIntegrity(path)
		if checkErr != nil {
			return checkErr
		}
		if !stillCapping {
			return nil
		}
	}
	stillLow, checkErr := isLowMandatoryIntegrity(path)
	if checkErr != nil {
		return checkErr
	}
	procIL := currentProcessIntegrityRID()
	if !stillLow && procIL < securityMandatoryHighRID {
		// An inherited Medium label (from an ancestor folder or the OS default)
		// is not capping relative to a standard UAC (Medium) Explorer: explorer.exe
		// runs at Medium too, so leaving it inherited is correct. A non-Low process
		// cannot out-stamp an inherited Medium label anyway. Low is always capping
		// and must still be repaired below.
		return nil
	}
	// Fallback: stamp an explicit label at the caller's own IL and verify the
	// result. Below High the target is Medium itself, so the only failure left
	// to check is a residual Low label; at High the label must no longer cap.
	if procIL < securityMandatoryHighRID {
		if err := setMandatoryIntegrityLabel(path, isDir, "ME"); err != nil {
			return err
		}
		stillLow, checkErr = isLowMandatoryIntegrity(path)
		if checkErr != nil {
			return checkErr
		}
		if stillLow {
			return fmt.Errorf("low mandatory integrity label on %s is still set after repair", path)
		}
		return nil
	}
	if err := setMandatoryIntegrityLabel(path, isDir, "HI"); err != nil {
		return err
	}
	stillCapping, checkErr = hasCappingMandatoryIntegrity(path)
	if checkErr != nil {
		return checkErr
	}
	if stillCapping {
		return fmt.Errorf("failed to clear capping mandatory integrity label on %s", path)
	}
	return nil
}

func ensurePathIntegrity(path string, isDir bool) error {
	p := strings.TrimSpace(path)
	if p == "" {
		return nil
	}
	capping, err := hasCappingMandatoryIntegrity(p)
	if err != nil {
		return err
	}
	if !capping {
		return nil
	}
	if err := clearMandatoryIntegrity(p, isDir); err != nil {
		return fmt.Errorf("检测到 %s 带有显式低/中 Mandatory Integrity Level 且自动清除失败，请移除其强制完整性标签后重试: %w", p, err)
	}
	return nil
}

// EnsureWindowsInstallIntegrity checks target binaries and their parent directories
// for explicit Windows Mandatory Integrity Labels at or below Medium (Low/Untrusted
// breaks COM/Wails startup, and explicit Medium caps elevated sessions below
// High-IL Explorer so UIPI blocks tray icons and taskbar badges) and clears them
// so executables naturally inherit the caller's integrity level.
func EnsureWindowsInstallIntegrity(targets ...string) error {
	seenDirs := make(map[string]struct{}, len(targets))
	for _, t := range targets {
		trimmed := strings.TrimSpace(t)
		if trimmed == "" {
			continue
		}
		dir := filepath.Dir(trimmed)
		if dir == "" || dir == "." {
			continue
		}
		key := procutil.PathKey(dir)
		if _, ok := seenDirs[key]; ok {
			continue
		}
		seenDirs[key] = struct{}{}
		fi, err := os.Stat(dir)
		if err != nil || !fi.IsDir() {
			continue
		}
		if err := ensurePathIntegrity(dir, true); err != nil {
			return err
		}
	}

	seenFiles := make(map[string]struct{}, len(targets))
	for _, t := range targets {
		trimmed := strings.TrimSpace(t)
		if trimmed == "" {
			continue
		}
		key := procutil.PathKey(trimmed)
		if _, ok := seenFiles[key]; ok {
			continue
		}
		seenFiles[key] = struct{}{}
		fi, err := os.Stat(trimmed)
		if err != nil || fi.IsDir() {
			continue
		}
		if err := ensurePathIntegrity(trimmed, false); err != nil {
			return err
		}
	}
	return nil
}
