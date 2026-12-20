package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

var githubURL = regexp.MustCompile("^(?:https://github[.]com/|git@github[.]com:|ssh://git@github[.]com/)([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+?)(?:[.]git)?/?$")
var gitOID = regexp.MustCompile("^[0-9a-f]{40}$")

func githubOrigin(ctx context.Context, path string) string {
	out, err := runGit(ctx, path, "remote", "get-url", "origin")
	if err != nil {
		return ""
	}
	m := githubURL.FindStringSubmatch(strings.TrimSpace(string(out)))
	if m == nil {
		return ""
	}
	return m[1]
}

func (v projectWorktreesView) prKey(w worktreeEntryView) storage.PRKey {
	if w.Lifecycle != "unmerged" || v.owner == "" || w.IsMain || w.Prunable || !gitOID.MatchString(w.Head) {
		return storage.PRKey{}
	}
	return storage.PRKey{Repo: v.RepoPath, Owner: v.owner, Base: v.MainBranch, Head: w.Head}
}

func ancestor(ctx context.Context, k storage.PRKey, oid string) bool {
	if !gitOID.MatchString(oid) || k.Base == "" {
		return false
	}
	_, err := runGit(ctx, k.Repo, "merge-base", "--is-ancestor", oid, "refs/heads/"+k.Base)
	return err == nil
}

type githubCommit struct {
	OID                    string
	AssociatedPullRequests struct {
		Nodes []struct {
			Number                  int
			Merged                  bool
			BaseRepository          struct{ NameWithOwner string }
			BaseRefName, HeadRefOid string
			MergeCommit             struct{ OID string }
		}
	}
}

func decodeProofs(ctx context.Context, raw []byte, keys []storage.PRKey) (map[storage.PRKey]storage.Proof, error) {
	var response struct {
		Data   struct{ Repository map[string]*githubCommit }
		Errors []json.RawMessage
	}
	if err := json.Unmarshal(raw, &response); err != nil {
		return nil, err
	}
	if len(response.Errors) > 0 || len(response.Data.Repository) != len(keys) {
		return nil, errors.New("incomplete GitHub response")
	}
	proofs := map[storage.PRKey]storage.Proof{}
	for i, k := range keys {
		commit, present := response.Data.Repository[fmt.Sprintf("c%d", i)]
		// GitHub returns an explicit null for a commit that was never pushed.
		if present && commit == nil {
			continue
		}
		if !present || commit.OID != k.Head {
			return nil, errors.New("missing commit")
		}
		for _, pr := range commit.AssociatedPullRequests.Nodes {
			if pr.Number > 0 && pr.Merged && strings.EqualFold(pr.BaseRepository.NameWithOwner, k.Owner) && pr.BaseRefName == k.Base && pr.HeadRefOid == k.Head && ancestor(ctx, k, pr.MergeCommit.OID) {
				proofs[k] = storage.Proof{Number: pr.Number, MergeOID: pr.MergeCommit.OID}
				break
			}
		}
	}
	return proofs, nil
}

func queryPRs(ctx context.Context, bin string, keys []storage.PRKey) (map[storage.PRKey]storage.Proof, error) {
	owner, name, _ := strings.Cut(keys[0].Owner, "/")
	var q strings.Builder
	fmt.Fprintf(&q, "{repository(owner:%q,name:%q){", owner, name)
	for i, k := range keys {
		fmt.Fprintf(&q, "c%d:object(oid:%q){... on Commit{oid associatedPullRequests(first:20){nodes{number merged baseRepository{nameWithOwner} baseRefName headRefOid mergeCommit{oid}}}}}", i, k.Head)
	}
	q.WriteString("}}")
	body, err := json.Marshal(map[string]string{"query": q.String()})
	if err != nil {
		return nil, err
	}
	cmd := procutil.CommandContext(ctx, bin, "api", "graphql", "--input", "-")
	cmd.Env = feedbackGHCommandEnv()
	cmd.Stdin = bytes.NewReader(body)
	out, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	return decodeProofs(ctx, out, keys)
}

func isGHAuthError(err error) bool {
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		return false
	}
	msg := strings.ToLower(string(exit.Stderr))
	return exit.ExitCode() == 4 || strings.Contains(msg, "gh auth login") || strings.Contains(msg, "http 401") || strings.Contains(msg, "bad credentials")
}

func verifyPRs(ctx context.Context, keys []storage.PRKey) storage.Verification {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	v := storage.Verification{Proofs: map[storage.PRKey]storage.Proof{}}
	groups := map[string][]storage.PRKey{}
	counts := map[storage.PRKey]int{}
	for _, k := range keys {
		if k.Owner == "" || !gitOID.MatchString(k.Head) {
			continue
		}
		if counts[k] == 0 {
			groups[k.Repo] = append(groups[k.Repo], k)
		}
		counts[k]++
	}
	if len(groups) == 0 {
		return v
	}
	bin, ok := runtime.ResolveCLIBinary("gh")
	if !ok {
		v.PRVerifyHint = "gh_missing"
		v.PRUnverifiedCount = len(keys)
		return v
	}
	for _, group := range groups {
		for len(group) > 0 {
			n := min(len(group), 40)
			proofs, err := queryPRs(ctx, bin, group[:n])
			if err != nil {
				v.PRVerifyHint = "unavailable"
				if ctx.Err() == nil && isGHAuthError(err) {
					v.PRVerifyHint = "auth_required"
				}
				for _, k := range group {
					v.PRUnverifiedCount += counts[k]
				}
				break
			}
			for k, p := range proofs {
				v.Proofs[k] = p
			}
			group = group[n:]
		}
	}
	return v
}

func applyProof(ctx context.Context, v projectWorktreesView, w *worktreeEntryView, k storage.PRKey, p storage.Proof) bool {
	if p.Number <= 0 || k.Owner == "" || w.Head != k.Head || v.RepoPath != k.Repo || v.MainBranch != k.Base || w.IsMain || w.Prunable {
		return false
	}
	if v.prKey(*w) != k || !ancestor(ctx, k, p.MergeOID) {
		return false
	}
	w.PRNumber = p.Number
	w.Lifecycle = "merged"
	w.Removable = true
	return true
}

func (s *Server) handleVerifyWorktrees(w http.ResponseWriter, r *http.Request) {
	if !localStorageRequest(r) {
		writeErr(w, 403, errors.New("仅本机支持核验"))
		return
	}
	var body struct{ ProjectID, RepoPath string }
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err)
		return
	}
	tp, err := s.store.GetTopic(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, 404, err)
		return
	}
	repos := s.inspectRepos(r.Context(), tp.Projects, tp.ID)
	for _, v := range repos {
		if v.ProjectID != body.ProjectID || v.RepoPath != body.RepoPath {
			continue
		}
		var keys []storage.PRKey
		for _, wt := range v.Worktrees {
			if k := v.prKey(wt); k.Owner != "" {
				keys = append(keys, k)
			}
		}
		result := verifyPRs(r.Context(), keys)
		for i, wt := range v.Worktrees {
			if p, ok := result.Proofs[v.prKey(wt)]; ok {
				v.Worktrees[i].PRNumber = p.Number
				v.Worktrees[i].Lifecycle = "merged"
				v.Worktrees[i].Removable = true
			}
		}
		writeJSON(w, 200, struct {
			Repos []projectWorktreesView `json:"repos"`
			storage.PRHint
		}{repos, result.PRHint})
		return
	}
	writeErr(w, 400, errors.New("repository not attached"))
}
