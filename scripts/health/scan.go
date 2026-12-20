// Read a batch of Go sources from the workspace or historical Git blobs.
package main

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"go/types"
	"io"
	"log"
	"os"
	"strconv"
	"strings"
)

type function struct {
	Name, DisplayName       string
	Line, EndLine, Branches int
}

type analysis struct {
	ParseError string `json:",omitempty"`
	Imports    []string
	Functions  []function
}

func analyze(src string) analysis {
	var result analysis
	set := token.NewFileSet()
	// Historical revisions can be incomplete. Return the partial AST and diagnostic.
	file, err := parser.ParseFile(set, "", src, parser.SkipObjectResolution)
	if err != nil {
		result.ParseError = err.Error()
	}
	if file == nil {
		return result
	}
	for _, spec := range file.Imports {
		path, err := strconv.Unquote(spec.Path.Value)
		// The module path changed over time. Keep the internal/<package> boundary.
		if _, pkg, ok := strings.Cut(path, "/internal/"); ok && err == nil {
			result.Imports = append(result.Imports, "internal/"+strings.SplitN(pkg, "/", 2)[0])
		}
	}
	line := func(p token.Pos) int { return set.PositionFor(p, false).Line }
	ast.Inspect(file, func(n ast.Node) bool {
		var body *ast.BlockStmt
		var name, display string
		switch f := n.(type) {
		case *ast.FuncDecl:
			body, name, display = f.Body, f.Name.Name, f.Name.Name
			if f.Recv != nil && len(f.Recv.List) > 0 {
				recv := strings.TrimPrefix(types.ExprString(f.Recv.List[0].Type), "*")
				display = recv + "." + name
			}
		case *ast.FuncLit:
			body, name, display = f.Body, "func", "func@"+strconv.Itoa(line(f.Pos()))
		default:
			return true
		}
		if body == nil || line(body.End())-line(n.Pos())+1 < 100 {
			return false
		}
		fn := function{Name: name, DisplayName: display, Line: line(n.Pos()), EndLine: line(body.End())}
		ast.Inspect(body, func(stmt ast.Node) bool {
			switch stmt.(type) {
			case *ast.IfStmt, *ast.ForStmt, *ast.RangeStmt, *ast.CaseClause, *ast.SwitchStmt, *ast.TypeSwitchStmt:
				fn.Branches++
			}
			return true
		})
		result.Functions = append(result.Functions, fn)
		return true
	})
	return result
}

func main() {
	in, out := json.NewDecoder(os.Stdin), json.NewEncoder(os.Stdout)
	for {
		var src string
		if err := in.Decode(&src); err == io.EOF {
			return
		} else if err != nil {
			log.Fatal(err)
		}
		if err := out.Encode(analyze(src)); err != nil {
			log.Fatal(err)
		}
	}
}
