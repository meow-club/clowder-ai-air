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
}

// allowedDynamicExecFuncs lists specific functions whose dynamic exec.Command
// target is a GUI executable (desktop app / OS file opener / Linux browser) rather
// than a background console subprocess on Windows.
var allowedDynamicExecFuncs = map[string]bool{
	"cmd/clowder-desktop/main.go:launchDesktopSuccessor": true,
	"internal/updater/retire.go:LaunchDesktopBeside":     true,
	"internal/updater/desktop.go:launchDesktopAppOS":     true,
	"internal/server/server.go:pickLocalFolderOS":        true, // macOS/Linux branches; Windows uses native IFileOpenDialog COM
}

// TestWindowsCompatSubprocessHideAudit is a structural enforcement guard:
// every background exec.Command / exec.CommandContext call reachable on Windows
// must either use procutil.Command* or pass its bound command variable to
// procutil.HideWindow / configureProcessGroup / configureDetachedServer in the
// same function, so GUI desktop builds never flash console black windows.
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
	if allowedDynamicExecFuncs[rel+":"+funcName] {
		return
	}
	for _, pos := range findUnhiddenExecCalls(body) {
		p := fset.Position(pos)
		t.Errorf("%s:%d (%s): exec.Command* without procutil.HideWindow / procutil.Command* (will flash a console window on Windows)",
			rel, p.Line, funcName)
	}
}

var execHideVarGuards = map[string]bool{
	"configureProcessGroup":   true,
	"configureDetachedServer": true,
}

func isExecCommandCall(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	id, ok := sel.X.(*ast.Ident)
	return ok && id.Name == "exec" && (sel.Sel.Name == "Command" || sel.Sel.Name == "CommandContext")
}

func isExemptExecLiteral(call *ast.CallExpr) bool {
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok {
		return false
	}
	nameArgIdx := 0
	if sel.Sel.Name == "CommandContext" {
		nameArgIdx = 1
	}
	if len(call.Args) <= nameArgIdx {
		return false
	}
	lit, ok := call.Args[nameArgIdx].(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return false
	}
	return nonConsoleOrUnixExecLiterals[strings.Trim(lit.Value, "\"`")]
}

type execAuditScope struct {
	pending map[string]token.Pos
	parent  *execAuditScope
}

func newExecAuditScope(parent *execAuditScope) *execAuditScope {
	return &execAuditScope{pending: map[string]token.Pos{}, parent: parent}
}

func isExecGuardCall(call *ast.CallExpr) bool {
	if len(call.Args) == 0 {
		return false
	}
	switch fun := call.Fun.(type) {
	case *ast.SelectorExpr:
		id, ok := fun.X.(*ast.Ident)
		return ok && id.Name == "procutil" && fun.Sel.Name == "HideWindow"
	case *ast.Ident:
		return execHideVarGuards[fun.Name]
	}
	return false
}

func clearExecAuditPending(sc *execAuditScope, name string) {
	for s := sc; s != nil; s = s.parent {
		if _, ok := s.pending[name]; ok {
			delete(s.pending, name)
			return
		}
	}
}

func recordExecBinding(sc *execAuditScope, name string, pos token.Pos, violations *[]token.Pos, searchParents bool) {
	target := sc
	if searchParents {
		for s := sc; s != nil; s = s.parent {
			if _, ok := s.pending[name]; ok {
				target = s
				break
			}
		}
	}
	if prev, ok := target.pending[name]; ok {
		*violations = append(*violations, prev)
		delete(target.pending, name)
	}
	target.pending[name] = pos
}

func flushExecAuditScope(sc *execAuditScope, violations *[]token.Pos) {
	for _, pos := range sc.pending {
		*violations = append(*violations, pos)
	}
	sc.pending = map[string]token.Pos{}
}

// findUnhiddenExecCalls returns every exec.Command / exec.CommandContext call in
// body that is not literal-exempt and is not guarded by
// procutil.HideWindow / configureProcessGroup / configureDetachedServer after its
// binding in the same lexical scope. Statements are walked in source order and
// each block, branch, closure and closure body keeps its own pending bindings, so
// same-named variables in sibling branches, shadowed inner scopes or closures
// cannot mask an unguarded command. Calls not assigned to a single variable (for
// example chained directly into .Run()) are reported as violations.
func findUnhiddenExecCalls(body *ast.BlockStmt) []token.Pos {
	var violations []token.Pos
	if body == nil {
		return violations
	}
	sc := newExecAuditScope(nil)
	walkExecAuditStmts(body.List, sc, &violations)
	flushExecAuditScope(sc, &violations)
	return violations
}

func walkExecAuditBlock(block *ast.BlockStmt, parent *execAuditScope, violations *[]token.Pos) {
	if block == nil {
		return
	}
	sc := newExecAuditScope(parent)
	walkExecAuditStmts(block.List, sc, violations)
	flushExecAuditScope(sc, violations)
}

func walkExecAuditStmts(stmts []ast.Stmt, sc *execAuditScope, violations *[]token.Pos) {
	for _, stmt := range stmts {
		walkExecAuditStmt(stmt, sc, violations)
	}
}

func walkExecAuditStmt(stmt ast.Stmt, sc *execAuditScope, violations *[]token.Pos) {
	switch s := stmt.(type) {
	case nil, *ast.EmptyStmt, *ast.BranchStmt:
		return
	case *ast.BlockStmt:
		walkExecAuditBlock(s, sc, violations)
	case *ast.LabeledStmt:
		walkExecAuditStmt(s.Stmt, sc, violations)
	case *ast.ExprStmt:
		inspectExecAuditExpr(s.X, sc, violations, nil)
	case *ast.AssignStmt:
		auditExecAssign(s, sc, violations)
	case *ast.DeclStmt:
		auditExecDecl(s, sc, violations)
	case *ast.ReturnStmt:
		for _, res := range s.Results {
			inspectExecAuditExpr(res, sc, violations, nil)
		}
	case *ast.GoStmt:
		inspectExecAuditExpr(s.Call, sc, violations, nil)
	case *ast.DeferStmt:
		inspectExecAuditExpr(s.Call, sc, violations, nil)
	case *ast.SendStmt:
		inspectExecAuditExpr(s.Chan, sc, violations, nil)
		inspectExecAuditExpr(s.Value, sc, violations, nil)
	case *ast.IncDecStmt:
		inspectExecAuditExpr(s.X, sc, violations, nil)
	case *ast.IfStmt:
		child := newExecAuditScope(sc)
		if s.Init != nil {
			walkExecAuditStmt(s.Init, child, violations)
		}
		inspectExecAuditExpr(s.Cond, child, violations, nil)
		walkExecAuditBlock(s.Body, child, violations)
		if s.Else != nil {
			walkExecAuditStmt(s.Else, child, violations)
		}
		flushExecAuditScope(child, violations)
	case *ast.ForStmt:
		child := newExecAuditScope(sc)
		if s.Init != nil {
			walkExecAuditStmt(s.Init, child, violations)
		}
		inspectExecAuditExpr(s.Cond, child, violations, nil)
		if s.Post != nil {
			walkExecAuditStmt(s.Post, child, violations)
		}
		walkExecAuditBlock(s.Body, child, violations)
		flushExecAuditScope(child, violations)
	case *ast.RangeStmt:
		child := newExecAuditScope(sc)
		inspectExecAuditExpr(s.X, child, violations, nil)
		walkExecAuditBlock(s.Body, child, violations)
		flushExecAuditScope(child, violations)
	case *ast.SwitchStmt:
		child := newExecAuditScope(sc)
		if s.Init != nil {
			walkExecAuditStmt(s.Init, child, violations)
		}
		inspectExecAuditExpr(s.Tag, child, violations, nil)
		walkExecAuditSwitchBody(s.Body, child, violations)
		flushExecAuditScope(child, violations)
	case *ast.TypeSwitchStmt:
		child := newExecAuditScope(sc)
		if s.Init != nil {
			walkExecAuditStmt(s.Init, child, violations)
		}
		if s.Assign != nil {
			walkExecAuditStmt(s.Assign, child, violations)
		}
		walkExecAuditSwitchBody(s.Body, child, violations)
		flushExecAuditScope(child, violations)
	case *ast.SelectStmt:
		child := newExecAuditScope(sc)
		if s.Body != nil {
			for _, st := range s.Body.List {
				cc, ok := st.(*ast.CommClause)
				if !ok {
					walkExecAuditStmt(st, child, violations)
					continue
				}
				cl := newExecAuditScope(child)
				if cc.Comm != nil {
					walkExecAuditStmt(cc.Comm, cl, violations)
				}
				walkExecAuditStmts(cc.Body, cl, violations)
				flushExecAuditScope(cl, violations)
			}
		}
		flushExecAuditScope(child, violations)
	case *ast.CaseClause:
		cl := newExecAuditScope(sc)
		for _, e := range s.List {
			inspectExecAuditExpr(e, cl, violations, nil)
		}
		walkExecAuditStmts(s.Body, cl, violations)
		flushExecAuditScope(cl, violations)
	case *ast.CommClause:
		cl := newExecAuditScope(sc)
		if s.Comm != nil {
			walkExecAuditStmt(s.Comm, cl, violations)
		}
		walkExecAuditStmts(s.Body, cl, violations)
		flushExecAuditScope(cl, violations)
	}
}

func walkExecAuditSwitchBody(body *ast.BlockStmt, parent *execAuditScope, violations *[]token.Pos) {
	if body == nil {
		return
	}
	for _, st := range body.List {
		cc, ok := st.(*ast.CaseClause)
		if !ok {
			walkExecAuditStmt(st, parent, violations)
			continue
		}
		cl := newExecAuditScope(parent)
		for _, e := range cc.List {
			inspectExecAuditExpr(e, cl, violations, nil)
		}
		walkExecAuditStmts(cc.Body, cl, violations)
		flushExecAuditScope(cl, violations)
	}
}

func auditExecAssign(s *ast.AssignStmt, sc *execAuditScope, violations *[]token.Pos) {
	skip := map[*ast.CallExpr]bool{}
	isShort := s.Tok == token.DEFINE
	if len(s.Lhs) == len(s.Rhs) {
		for i, rhs := range s.Rhs {
			call, ok := rhs.(*ast.CallExpr)
			if !ok || !isExecCommandCall(call) {
				continue
			}
			skip[call] = true
			if isExemptExecLiteral(call) {
				continue
			}
			id, ok := s.Lhs[i].(*ast.Ident)
			if !ok || id.Name == "_" {
				*violations = append(*violations, call.Pos())
				continue
			}
			recordExecBinding(sc, id.Name, call.Pos(), violations, !isShort)
		}
	}
	for _, rhs := range s.Rhs {
		inspectExecAuditExpr(rhs, sc, violations, skip)
	}
	for _, lhs := range s.Lhs {
		if _, ok := lhs.(*ast.Ident); !ok {
			inspectExecAuditExpr(lhs, sc, violations, skip)
		}
	}
}

func auditExecDecl(s *ast.DeclStmt, sc *execAuditScope, violations *[]token.Pos) {
	gen, ok := s.Decl.(*ast.GenDecl)
	if !ok || gen.Tok != token.VAR {
		return
	}
	for _, spec := range gen.Specs {
		vs, ok := spec.(*ast.ValueSpec)
		if !ok {
			continue
		}
		skip := map[*ast.CallExpr]bool{}
		if len(vs.Names) == len(vs.Values) {
			for i, val := range vs.Values {
				call, ok := val.(*ast.CallExpr)
				if !ok || !isExecCommandCall(call) {
					continue
				}
				skip[call] = true
				if isExemptExecLiteral(call) {
					continue
				}
				id := vs.Names[i]
				if id.Name == "_" {
					*violations = append(*violations, call.Pos())
					continue
				}
				recordExecBinding(sc, id.Name, call.Pos(), violations, false)
			}
		}
		for _, val := range vs.Values {
			inspectExecAuditExpr(val, sc, violations, skip)
		}
	}
}

func inspectExecAuditExpr(expr ast.Expr, sc *execAuditScope, violations *[]token.Pos, skip map[*ast.CallExpr]bool) {
	if expr == nil {
		return
	}
	ast.Inspect(expr, func(n ast.Node) bool {
		if n == nil {
			return false
		}
		switch x := n.(type) {
		case *ast.FuncLit:
			child := newExecAuditScope(sc)
			walkExecAuditStmts(x.Body.List, child, violations)
			flushExecAuditScope(child, violations)
			return false
		case *ast.CallExpr:
			if isExecGuardCall(x) {
				if arg, ok := x.Args[0].(*ast.Ident); ok {
					clearExecAuditPending(sc, arg.Name)
				}
			}
			if isExecCommandCall(x) && !isExemptExecLiteral(x) && !skip[x] {
				*violations = append(*violations, x.Pos())
			}
		}
		return true
	})
}

func TestFindUnhiddenExecCalls(t *testing.T) {
	cases := []struct {
		name    string
		src     string
		wantBad int
	}{
		{
			name: "hidden command variable passes",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func good() {
	cmd := exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "hidden sibling does not mask bare exec.Command",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd1 := exec.Command("go", "version")
	procutil.HideWindow(cmd1)
	cmd2 := exec.Command("go", "version")
	_ = cmd2
}`,
			wantBad: 1,
		},
		{
			name: "procutil.Command sibling does not mask bare exec.Command",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	_ = procutil.Command("go", "version")
	cmd2 := exec.Command("go", "version")
	_ = cmd2
}`,
			wantBad: 1,
		},
		{
			name: "chained exec.Command without variable flagged",
			src: `package sample
import "os/exec"
func bad() {
	_ = exec.Command("go", "version").Run()
}`,
			wantBad: 1,
		},
		{
			name: "process group guard passes",
			src: `package sample
import "os/exec"
func good() {
	cmd := exec.Command("go", "version")
	configureProcessGroup(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "detached server guard passes",
			src: `package sample
import "os/exec"
func good() {
	cmd := exec.Command("go", "version")
	configureDetachedServer(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "exempt literal passes",
			src: `package sample
import "os/exec"
func good() {
	_ = exec.Command("launchctl", "list").Run()
}`,
			wantBad: 0,
		},
		{
			name: "var decl then guard passes",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func good() {
	var cmd = exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd
}`,
			wantBad: 0,
		},
		{
			name: "same-name sibling branch without guard flagged",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad(flag bool) {
	if flag {
		cmd := exec.Command("go", "version")
		procutil.HideWindow(cmd)
		_ = cmd
	} else {
		cmd := exec.Command("go", "version")
		_ = cmd
	}
}`,
			wantBad: 1,
		},
		{
			name: "same-block reassignment without guard flagged",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd := exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd.Run()

	cmd = exec.Command("git", "status")
	_ = cmd.Run()
}`,
			wantBad: 1,
		},
		{
			name: "closure same-name binding not masked by outer guard",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad() {
	cmd := exec.Command("go", "version")
	procutil.HideWindow(cmd)
	_ = cmd
	f := func() {
		cmd := exec.Command("git", "status")
		_ = cmd
	}
	_ = f
}`,
			wantBad: 1,
		},
		{
			name: "switch sibling cases same-name guard does not mask",
			src: `package sample
import (
	"os/exec"
	"clowder/internal/procutil"
)
func bad(goos string) {
	switch goos {
	case "a":
		cmd := exec.Command("go", "version")
		procutil.HideWindow(cmd)
	case "b":
		cmd := exec.Command("go", "version")
		_ = cmd
	}
}`,
			wantBad: 1,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fset := token.NewFileSet()
			file, err := parser.ParseFile(fset, "sample.go", tc.src, 0)
			if err != nil {
				t.Fatalf("parse sample: %v", err)
			}
			var body *ast.BlockStmt
			for _, decl := range file.Decls {
				if fn, ok := decl.(*ast.FuncDecl); ok && fn.Body != nil {
					body = fn.Body
					break
				}
			}
			if body == nil {
				t.Fatal("sample function not found")
			}
			if got := len(findUnhiddenExecCalls(body)); got != tc.wantBad {
				t.Fatalf("findUnhiddenExecCalls = %d, want %d", got, tc.wantBad)
			}
		})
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
