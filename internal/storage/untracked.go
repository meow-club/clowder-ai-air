package storage

import (
	"os"
	"path/filepath"
)

// ClassifyUntracked inspects an untracked entry strictly by its filesystem
// structure without following links or guessing from names or ages.
func ClassifyUntracked(path string, fi os.FileInfo) string {
	if fi == nil {
		return UntrackedNormal
	}
	if link(fi) {
		return UntrackedLinkShell
	}
	if !fi.IsDir() {
		return UntrackedNormal
	}
	items, err := os.ReadDir(path)
	if err != nil {
		return UntrackedNormal
	}
	if len(items) == 0 {
		return UntrackedEmptyDir
	}
	if len(items) != 1 {
		return UntrackedNormal
	}
	name := items[0].Name()
	childPath := filepath.Join(path, name)
	childInfo, err := os.Lstat(childPath)
	if err != nil {
		return UntrackedNormal
	}
	if name == "node_modules" {
		if link(childInfo) {
			return UntrackedLinkShell
		}
		if childInfo.IsDir() {
			return UntrackedDepsResidue
		}
		return UntrackedNormal
	}
	if name == "web" && childInfo.IsDir() && !link(childInfo) {
		webItems, err := os.ReadDir(childPath)
		if err != nil || len(webItems) != 1 || webItems[0].Name() != "node_modules" {
			return UntrackedNormal
		}
		nmInfo, err := os.Lstat(filepath.Join(childPath, "node_modules"))
		if err != nil {
			return UntrackedNormal
		}
		if link(nmInfo) {
			return UntrackedLinkShell
		}
		if nmInfo.IsDir() {
			return UntrackedDepsResidue
		}
	}
	return UntrackedNormal
}

// SameFileIdentity verifies that the entry's path still points to the same
// filesystem object (including links) observed at scan time.
func SameFileIdentity(e Entry) bool {
	if e.original == nil {
		return false
	}
	fi, err := os.Lstat(e.Path)
	if err != nil {
		return false
	}
	if link(e.original) {
		return link(fi) && os.SameFile(e.original, fi)
	}
	return !link(fi) && os.SameFile(e.original, fi)
}
