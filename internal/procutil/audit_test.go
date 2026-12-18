package procutil

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func repoRootDir(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	// internal/procutil -> repo root
	root := filepath.Clean(filepath.Join(wd, "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("failed to locate repo root from %s: %v", wd, err)
	}
	return root
}

func isUnixOnlyGoFile(path string) bool {
	base := filepath.Base(path)
	return strings.HasSuffix(base, "_unix.go") ||
		strings.HasSuffix(base, "_darwin.go") ||
		strings.HasSuffix(base, "_linux.go")
}

// nonConsoleOrUnixExecLiterals lists literal binary names that either only execute
// on Unix or are Windows GUI-subsystem binaries that never allocate a console window.
var nonConsoleOrUnixExecLiterals = map[string]bool{
	"open":           true,
	"osascript":      true,
	"xdg-open":       true,
	"zenity":         true,
	"kdialog":        true,
	"gdbus":          true,
	"launchctl":      true,
	"systemctl":      true,
	"pgrep":          true,
	"pkill":          true,
	"/usr/sbin/lsof": true,
	"xattr":          true,
	"codesign":       true,
	"hdiutil":        true,
	"/bin/sh":        true,
	"explorer":       true,
	"explorer.exe":   true,
	"rundll32":       true,
	"rundll32.exe":   true,
}

// allowedDynamicExecFuncs lists specific functions whose dynamic exec.Command
// target is a GUI executable (desktop app / OS file opener / Linux browser) rather
// than a background console subprocess on Windows.
var allowedDynamicExecFuncs = map[string]bool{
	"cmd/clowder-desktop/main.go:launchDesktopSuccessor": true,
	"internal/updater/retire.go:LaunchDesktopBeside":     true,
	"internal/updater/desktop.go:launchDesktopAppOS":     true,
	"internal/server/file_actions_other.go:openExternalURLPlatform": true,
	"internal/server/file_actions.go:revealPathOS":       true,
	"internal/server/file_actions.go:openPathDefaultOS":  true,
	"internal/browser/open.go:OpenChromeExtensions":      true, // macOS/Linux branches; Windows branch uses HideWindow
	"internal/server/server.go:pickLocalFolderOS":        true, // macOS/Linux branches; Windows uses native IFileOpenDialog COM
	"internal/updater/desktop.go:buildDesktopFromSource": true, // macOS/Linux branches; Windows branch uses HideWindow
}

// TestWindowsCompatSubprocessHideAudit is a structural enforcement guard:
// every background exec.Command / exec.CommandContext call reachable on Windows
// must either use procutil.Command* / procutil.HideWindow or configureProcessGroup /
// configureDetachedServer so GUI desktop builds never flash console black windows.
func TestWindowsCompatSubprocessHideAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()

	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "webdist" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			rel := filepath.ToSlash(mustRel(t, root, path))
			if strings.HasPrefix(rel, "internal/procutil/") || isUnixOnlyGoFile(path) {
				return nil
			}

			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				t.Errorf("parse %s: %v", rel, err)
				return nil
			}

			for _, decl := range file.Decls {
				fn, ok := decl.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				auditFuncExecCalls(t, fset, rel, fn.Name.Name, fn.Body)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", top, err)
		}
	}
}

func auditFuncExecCalls(t *testing.T, fset *token.FileSet, rel, funcName string, body *ast.BlockStmt) {
	t.Helper()
	var execCalls []*ast.CallExpr
	hasHideGuard := false

	ast.Inspect(body, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		switch fun := call.Fun.(type) {
		case *ast.SelectorExpr:
			if id, ok := fun.X.(*ast.Ident); ok {
				if id.Name == "exec" && (fun.Sel.Name == "Command" || fun.Sel.Name == "CommandContext") {
					execCalls = append(execCalls, call)
				}
				if id.Name == "procutil" && (fun.Sel.Name == "HideWindow" || fun.Sel.Name == "Command" || fun.Sel.Name == "CommandContext") {
					hasHideGuard = true
				}
			}
		case *ast.Ident:
			if fun.Name == "configureProcessGroup" || fun.Name == "configureDetachedServer" {
				hasHideGuard = true
			}
		}
		return true
	})

	if len(execCalls) == 0 || hasHideGuard {
		return
	}
	if allowedDynamicExecFuncs[rel+":"+funcName] {
		return
	}

	for _, call := range execCalls {
		nameArgIdx := 0
		if sel, ok := call.Fun.(*ast.SelectorExpr); ok && sel.Sel.Name == "CommandContext" {
			nameArgIdx = 1
		}
		if len(call.Args) > nameArgIdx {
			if lit, ok := call.Args[nameArgIdx].(*ast.BasicLit); ok && lit.Kind == token.STRING {
				val := strings.Trim(lit.Value, "\"`")
				if nonConsoleOrUnixExecLiterals[val] {
					continue
				}
			}
		}
		pos := fset.Position(call.Pos())
		t.Errorf("%s:%d (%s): exec.Command* without procutil.HideWindow / procutil.Command* (will flash a console window on Windows)",
			rel, pos.Line, funcName)
	}
}

// TestWindowsCompatNoFilepathOnStaticURLAudit prevents regressing the Windows
// white-screen bug where filepath.Clean converted URL '/' into '\' before fs.Stat.
func TestWindowsCompatNoFilepathOnStaticURLAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()
	serverDir := filepath.Join(root, "internal", "server")

	entries, err := os.ReadDir(serverDir)
	if err != nil {
		t.Fatalf("readdir %s: %v", serverDir, err)
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		full := filepath.Join(serverDir, e.Name())
		file, err := parser.ParseFile(fset, full, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", e.Name(), err)
		}
		for _, decl := range file.Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || fn.Body == nil {
				continue
			}
			usesFSStat := false
			usesURLPath := false
			var badFilepathPos []token.Pos
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				sel, ok := n.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if id, ok := sel.X.(*ast.Ident); ok {
					if id.Name == "fs" && sel.Sel.Name == "Stat" {
						usesFSStat = true
					}
					if id.Name == "filepath" && (sel.Sel.Name == "Clean" || sel.Sel.Name == "Join") {
						badFilepathPos = append(badFilepathPos, sel.Pos())
					}
				}
				if sel.Sel.Name == "Path" {
					if inner, ok := sel.X.(*ast.SelectorExpr); ok && inner.Sel.Name == "URL" {
						usesURLPath = true
					}
				}
				return true
			})
			if usesFSStat && usesURLPath && len(badFilepathPos) > 0 {
				pos := fset.Position(badFilepathPos[0])
				t.Errorf("internal/server/%s:%d (%s): do not use filepath.Clean/Join on r.URL.Path before fs.Stat (use path.Clean so Windows does not turn '/' into '\\')",
					e.Name(), pos.Line, fn.Name.Name)
			}
		}
	}
}

// TestWindowsCompatNoIgnoredSymlinkAudit forbids `_ = os.Symlink(...)` in
// cross-platform code; Windows without Developer Mode fails symlinks and must
// handle the error (e.g. fall back to copy).
func TestWindowsCompatNoIgnoredSymlinkAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()

	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "webdist" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") || isUnixOnlyGoFile(path) {
				return nil
			}
			rel := filepath.ToSlash(mustRel(t, root, path))
			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				t.Errorf("parse %s: %v", rel, err)
				return nil
			}
			ast.Inspect(file, func(n ast.Node) bool {
				assign, ok := n.(*ast.AssignStmt)
				if !ok || len(assign.Lhs) != 1 || len(assign.Rhs) != 1 {
					return true
				}
				lhs, ok := assign.Lhs[0].(*ast.Ident)
				if !ok || lhs.Name != "_" {
					return true
				}
				call, ok := assign.Rhs[0].(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if id, ok := sel.X.(*ast.Ident); ok && id.Name == "os" && sel.Sel.Name == "Symlink" {
					pos := fset.Position(call.Pos())
					t.Errorf("%s:%d: ignoring os.Symlink error breaks Windows without Developer Mode; check error and fall back to copy", rel, pos.Line)
				}
				return true
			})
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", top, err)
		}
	}
}

// TestWindowsCompatNoRawSyscallErrnoAudit forbids hardcoded numeric syscall.Errno(...)
// literals (e.g. syscall.Errno(10054)) in non-test Go code; platform-specific error
// numbers must use named constants (syscall.WSAECONNRESET, windows.WSAEADDRINUSE, etc.)
// isolated in *_windows.go / *_unix.go files.
func TestWindowsCompatNoRawSyscallErrnoAudit(t *testing.T) {
	root := repoRootDir(t)
	fset := token.NewFileSet()

	for _, top := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, top), func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() {
				if d.Name() == "webdist" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			rel := filepath.ToSlash(mustRel(t, root, path))
			file, err := parser.ParseFile(fset, path, nil, 0)
			if err != nil {
				t.Errorf("parse %s: %v", rel, err)
				return nil
			}
			for _, pos := range findRawSyscallErrnoLiterals(file) {
				p := fset.Position(pos)
				t.Errorf("%s:%d: do not hardcode numeric syscall.Errno(...); use named platform constants in *_windows.go / *_unix.go files", rel, p.Line)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", top, err)
		}
	}
}

func findRawSyscallErrnoLiterals(file *ast.File) []token.Pos {
	var hits []token.Pos
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || sel.Sel.Name != "Errno" {
			return true
		}
		id, ok := sel.X.(*ast.Ident)
		if !ok || id.Name != "syscall" {
			return true
		}
		if lit, ok := call.Args[0].(*ast.BasicLit); ok && lit.Kind == token.INT {
			hits = append(hits, call.Pos())
		}
		return true
	})
	return hits
}

func TestFindRawSyscallErrnoLiteralsDetectsMagicNumbers(t *testing.T) {
	fset := token.NewFileSet()
	src := `package sample
import (
	"errors"
	"syscall"
)
func bad(err error) bool {
	return errors.Is(err, syscall.Errno(10054)) || errors.Is(err, syscall.Errno(0x2746))
}
func good(err error) bool {
	return errors.Is(err, syscall.ECONNRESET)
}
`
	file, err := parser.ParseFile(fset, "sample.go", src, 0)
	if err != nil {
		t.Fatalf("parse sample: %v", err)
	}
	if hits := findRawSyscallErrnoLiterals(file); len(hits) != 2 {
		t.Fatalf("hits = %d, want 2", len(hits))
	}
}

func mustRel(t *testing.T, base, target string) string {
	t.Helper()
	rel, err := filepath.Rel(base, target)
	if err != nil {
		t.Fatalf("rel(%s, %s): %v", base, target, err)
	}
	return rel
}
