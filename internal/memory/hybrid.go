package memory

import (
	"context"
	"database/sql"
	"encoding/json"
	"hash/fnv"
	"math"
	"sort"
	"strings"
	"unicode"
)

const localVectorModel = "local-hash-v1"
const localVectorDim = 48

// tokenize emits lower-case words plus Chinese unigram/bigram tokens. The same
// tokenizer drives FTS, local sparse/dense vectors and dream similarity.
func tokenize(s string) []string {
	s = strings.ToLower(s)
	var out []string
	var word, han []rune
	flushWord := func() {
		if len(word) > 0 {
			out = append(out, string(word))
			word = word[:0]
		}
	}
	flushHan := func() {
		for i := range han {
			out = append(out, string(han[i]))
			if i+1 < len(han) {
				out = append(out, string(han[i:i+2]))
			}
		}
		han = han[:0]
	}
	for _, r := range s {
		switch {
		case unicode.Is(unicode.Han, r):
			flushWord()
			han = append(han, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			flushHan()
			word = append(word, r)
		default:
			flushWord()
			flushHan()
		}
	}
	flushWord()
	flushHan()
	return out
}

func sparseOf(tokens []string) map[string]float64 {
	m := make(map[string]float64, len(tokens))
	for _, t := range tokens {
		m[t]++
	}
	return m
}

func denseOf(tokens []string) []float32 {
	v := make([]float64, localVectorDim)
	for _, t := range tokens {
		h := fnv.New32a()
		_, _ = h.Write([]byte(t))
		sum := h.Sum32()
		idx := int(sum % localVectorDim)
		sign := 1.0
		if (sum>>16)&1 == 1 {
			sign = -1
		}
		v[idx] += sign
	}
	var norm float64
	for _, x := range v {
		norm += x * x
	}
	if norm > 0 {
		norm = math.Sqrt(norm)
		for i := range v {
			v[i] /= norm
		}
	}
	out := make([]float32, localVectorDim)
	for i, x := range v {
		out[i] = float32(x)
	}
	return out
}

func cosineMaps(a, b map[string]float64) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	var na, nb float64
	for _, v := range a {
		na += v * v
	}
	for _, v := range b {
		nb += v * v
	}
	if na == 0 || nb == 0 {
		return 0
	}
	if len(a) > len(b) {
		a, b = b, a
	}
	var dot float64
	for k, v := range a {
		dot += v * b[k]
	}
	return math.Max(0, math.Min(1, dot/math.Sqrt(na*nb)))
}

func cosineText(x, y string) float64 {
	return cosineMaps(sparseOf(tokenize(x)), sparseOf(tokenize(y)))
}

func cosineDense(x, y []float32) float64 {
	if len(x) == 0 || len(x) != len(y) {
		return 0
	}
	var dot, nx, ny float64
	for i, v := range x {
		a, b := float64(v), float64(y[i])
		dot += a * b
		nx += a * a
		ny += b * b
	}
	if nx == 0 || ny == 0 || math.IsNaN(dot) || math.IsInf(dot, 0) {
		return 0
	}
	return math.Max(0, math.Min(1, dot/math.Sqrt(nx*ny)))
}

func ftsQuery(query string) string {
	seen := map[string]bool{}
	var quoted []string
	for _, t := range tokenize(query) {
		if len(quoted) >= 32 {
			break
		}
		if len([]rune(t)) == 1 && len(query) > len(t) && strings.Contains("的了吗我这有个在是要与和来", t) {
			continue
		}
		if seen[t] {
			continue
		}
		seen[t] = true
		quoted = append(quoted, `"`+strings.ReplaceAll(t, `"`, `""`)+`"`)
	}
	return strings.Join(quoted, " OR ")
}

func insertMany(ctx context.Context, tx *sql.Tx, head string, cols int, rows [][]any) error {
	if len(rows) == 0 {
		return nil
	}
	var b strings.Builder
	b.WriteString(head)
	args := make([]any, 0, len(rows)*cols)
	for i, row := range rows {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('(')
		for j, v := range row {
			if j > 0 {
				b.WriteByte(',')
			}
			b.WriteByte('?')
			args = append(args, v)
		}
		b.WriteByte(')')
	}
	_, err := tx.ExecContext(ctx, b.String(), args...)
	return err
}

func entitiesOf(m Memory) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, e := range append(append([]string{}, m.Entities...), m.Tags...) {
		e = strings.TrimSpace(e)
		if e != "" && !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	sort.Strings(out)
	return out
}

// reindex rebuilds every derived row (FTS, local vectors, graph entities/edges)
// inside the caller's write transaction. Archived memories keep only the
// canonical row so forgotten/duplicate/superseded they never appear in recall.
func reindex(ctx context.Context, tx *sql.Tx, m Memory) error {
	var rowid int64
	if err := tx.QueryRowContext(ctx, "SELECT rowid FROM memories WHERE id=?", m.ID).Scan(&rowid); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM memories_fts WHERE rowid=?", rowid); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM memory_entities WHERE memory_id=?", m.ID); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM memory_edges WHERE memory_id=?", m.ID); err != nil {
		return err
	}
	if m.Archived != "" {
		_, err := tx.ExecContext(ctx, "DELETE FROM memory_embeddings WHERE memory_id=?", m.ID)
		return err
	}
	fields := make([]string, 0, 2+len(m.Tags)+len(m.Entities))
	fields = append(fields, m.Text)
	fields = append(fields, m.Tags...)
	fields = append(fields, m.Entities...)
	tokens := tokenize(strings.Join(fields, " "))
	sparse, err := json.Marshal(sparseOf(tokens))
	if err != nil {
		return err
	}
	dense, err := json.Marshal(denseOf(tokens))
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO memory_embeddings(memory_id,sparse,model,dense) VALUES(?,?,?,?)
 ON CONFLICT(memory_id) DO UPDATE SET sparse=excluded.sparse,model=excluded.model,dense=excluded.dense`,
		m.ID, sparse, localVectorModel, dense); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO memories_fts(rowid,tokens) VALUES(?,?)", rowid, strings.Join(tokens, " ")); err != nil {
		return err
	}
	entities := entitiesOf(m)
	if len(entities) > 0 {
		rows := make([][]any, len(entities))
		for i, e := range entities {
			rows[i] = []any{m.ID, e}
		}
		if err = insertMany(ctx, tx, "INSERT OR IGNORE INTO memory_entities(memory_id,entity) VALUES", 2, rows); err != nil {
			return err
		}
	}
	if len(entities) > 1 {
		pairs := make([][]any, 0, len(entities)*(len(entities)-1)/2)
		for i := 0; i < len(entities); i++ {
			for j := i + 1; j < len(entities); j++ {
				pairs = append(pairs, []any{m.ID, entities[i], entities[j], m.Strength})
			}
		}
		if err = insertMany(ctx, tx, "INSERT OR REPLACE INTO memory_edges(memory_id,src,dst,weight) VALUES", 4, pairs); err != nil {
			return err
		}
	}
	return nil
}

const (
	ftsTop       = 64
	recentTop    = 96
	seedTop      = 4
	expandTop    = 20
	scoreFTS     = 0.55
	scoreDense   = 0.35
	scoreSparse  = 0.30
	seedMinScore = 0.08
)

type hybridHit struct {
	score    float64
	strength int
	updated  int64
	scope    string
	owner    string
}
type hitMap map[string]*hybridHit

func (h hitMap) add(id string, score float64, strength int, updated int64, scope, owner string) {
	if score <= 0 {
		return
	}
	if old := h[id]; old != nil {
		old.score += score
		return
	}
	h[id] = &hybridHit{score, strength, updated, scope, owner}
}

func marks(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func cloneArgs(args []any, extra ...any) []any {
	out := make([]any, 0, len(args)+len(extra))
	out = append(out, args...)
	return append(out, extra...)
}

// visibleCond builds the strict three-layer ACL predicate plus optional filters.
func visibleCond(a Actor, q Query) (string, []any) {
	vis := []string{"m.scope='global'"}
	args := []any{}
	if a.Project != "" {
		vis = append(vis, "(m.scope='project' AND m.owner=?)")
		args = append(args, a.Project)
	}
	if a.Agent != "" {
		vis = append(vis, "(m.scope='agent' AND m.owner=?)")
		args = append(args, a.Agent)
	}
	cond := "(" + strings.Join(vis, " OR ") + ") AND m.archived=''"
	if q.Scope != "" && q.Scope != "all" {
		cond += " AND m.scope=?"
		args = append(args, q.Scope)
	}
	if q.Kind != "" {
		cond += " AND m.kind=?"
		args = append(args, q.Kind)
	}
	for _, tag := range q.Tags {
		cond += " AND EXISTS (SELECT 1 FROM json_each(m.payload,'$.tags') WHERE value=?)"
		args = append(args, tag)
	}
	return cond, args
}

func addFTS(ctx context.Context, tx *sql.Tx, cond string, args []any, query string, hits hitMap) error {
	match := ftsQuery(query)
	if match == "" {
		return nil
	}
	rows, err := tx.QueryContext(ctx, `SELECT m.id,m.strength,m.updated,m.scope,m.owner,bm25(memories_fts)
 FROM memories_fts JOIN memories m ON m.rowid=memories_fts.rowid
 WHERE `+cond+` AND memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT ?`, cloneArgs(args, match, ftsTop)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	type row struct {
		id, scope, owner string
		strength         int
		updated          int64
		raw              float64
	}
	var list []row
	maxRaw := 0.0
	for rows.Next() {
		var r row
		var bm float64
		if err := rows.Scan(&r.id, &r.strength, &r.updated, &r.scope, &r.owner, &bm); err != nil {
			return err
		}
		if bm < 0 {
			r.raw = -bm
		}
		if r.raw > maxRaw {
			maxRaw = r.raw
		}
		list = append(list, r)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if maxRaw <= 0 {
		maxRaw = 1
		for i := range list {
			if list[i].raw <= 0 {
				list[i].raw = 1
			}
		}
	}
	for _, r := range list {
		hits.add(r.id, scoreFTS*r.raw/maxRaw, r.strength, r.updated, r.scope, r.owner)
	}
	return nil
}

func addRecent(ctx context.Context, tx *sql.Tx, cond string, args []any, querySparse map[string]float64, queryDense []float32, hits hitMap) error {
	rows, err := tx.QueryContext(ctx, `SELECT m.id,m.strength,m.updated,m.scope,m.owner,e.sparse,e.model,e.dense
 FROM memories m JOIN memory_embeddings e ON e.memory_id=m.id
 WHERE `+cond+` ORDER BY m.updated DESC,m.rowid DESC LIMIT ?`, cloneArgs(args, recentTop)...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, scope, owner, storedModel string
		var strength int
		var updated int64
		var sparseBlob, denseBlob []byte
		if err := rows.Scan(&id, &strength, &updated, &scope, &owner, &sparseBlob, &storedModel, &denseBlob); err != nil {
			return err
		}
		var memSparse map[string]float64
		_ = json.Unmarshal(sparseBlob, &memSparse)
		sparseScore := cosineMaps(memSparse, querySparse)
		denseScore := 0.0
		if storedModel == localVectorModel && len(denseBlob) > 0 {
			var vec []float32
			if json.Unmarshal(denseBlob, &vec) == nil && len(vec) == len(queryDense) {
				denseScore = cosineDense(queryDense, vec)
			}
		}
		hits.add(id, scoreDense*denseScore+scoreSparse*sparseScore, strength, updated, scope, owner)
	}
	return rows.Err()
}

// expand follows the entity graph for one bounded hop within the same ACL.
func expand(ctx context.Context, tx *sql.Tx, cond string, args []any, hits hitMap) error {
	type seed struct {
		id      string
		score   float64
		updated int64
	}
	var seeds []seed
	for id, h := range hits {
		if h.score >= seedMinScore {
			seeds = append(seeds, seed{id, h.score, h.updated})
		}
	}
	sort.Slice(seeds, func(i, j int) bool {
		if seeds[i].score != seeds[j].score {
			return seeds[i].score > seeds[j].score
		}
		if seeds[i].updated != seeds[j].updated {
			return seeds[i].updated > seeds[j].updated
		}
		return seeds[i].id < seeds[j].id
	})
	if len(seeds) > seedTop {
		seeds = seeds[:seedTop]
	}
	if len(seeds) == 0 {
		return nil
	}
	idArgs := make([]any, len(seeds))
	for i, s := range seeds {
		idArgs[i] = s.id
	}
	sqlText := `WITH seeds AS (
   SELECT DISTINCT a.entity,m.scope,m.owner
   FROM memory_entities a JOIN memories m ON m.id=a.memory_id
   WHERE a.memory_id IN (` + marks(len(idArgs)) + `)
 ), candidates AS (
   SELECT m.id,m.strength,m.updated,m.scope,m.owner,count(*) AS overlap
   FROM seeds s CROSS JOIN memory_entities a ON a.entity=s.entity
   JOIN memories m ON m.id=a.memory_id AND m.scope=s.scope AND m.owner=s.owner
   WHERE ` + cond + ` GROUP BY m.id ORDER BY overlap DESC,m.strength DESC,m.updated DESC LIMIT 64
 )
 SELECT c.id,c.strength,c.updated,c.scope,c.owner,c.overlap,coalesce(max(e.weight),0)
 FROM candidates c LEFT JOIN memory_edges e ON c.id=e.memory_id
 AND e.src IN (SELECT entity FROM seeds WHERE scope=c.scope AND owner=c.owner)
 AND e.dst IN (SELECT entity FROM seeds WHERE scope=c.scope AND owner=c.owner)
 GROUP BY c.id ORDER BY c.overlap DESC,c.strength DESC,c.updated DESC,c.id LIMIT ?`
	rows, err := tx.QueryContext(ctx, sqlText, append(append(idArgs, args...), expandTop+len(seeds))...)
	if err != nil {
		return err
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var id, scope, owner string
		var strength, overlap, weight int
		var updated int64
		if err := rows.Scan(&id, &strength, &updated, &scope, &owner, &overlap, &weight); err != nil {
			return err
		}
		if hits[id] != nil {
			continue
		}
		hits.add(id, 0.10*float64(min(overlap, 3))+0.02*float64(min(weight, 4))+0.01*float64(min(strength, 5)), strength, updated, scope, owner)
		n++
		if n >= expandTop {
			break
		}
	}
	return rows.Err()
}

func hybrid(ctx context.Context, tx *sql.Tx, a Actor, q Query) ([]Memory, error) {
	if q.Limit <= 0 {
		return []Memory{}, nil
	}
	cond, args := visibleCond(a, q)
	hits := hitMap{}
	if err := addFTS(ctx, tx, cond, args, q.Query, hits); err != nil {
		return nil, err
	}
	tokens := tokenize(q.Query)
	if err := addRecent(ctx, tx, cond, args, sparseOf(tokens), denseOf(tokens), hits); err != nil {
		return nil, err
	}
	if err := expand(ctx, tx, cond, args, hits); err != nil {
		return nil, err
	}
	if len(hits) == 0 {
		return []Memory{}, nil
	}
	ids := make([]string, 0, len(hits))
	for id := range hits {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		ha, hb := hits[ids[i]], hits[ids[j]]
		if ha.score != hb.score {
			return ha.score > hb.score
		}
		if ha.updated != hb.updated {
			return ha.updated > hb.updated
		}
		if ha.strength != hb.strength {
			return ha.strength > hb.strength
		}
		return ids[i] < ids[j]
	})
	if len(ids) > q.Limit {
		ids = ids[:q.Limit]
	}
	idArgs := make([]any, len(ids))
	for i, id := range ids {
		idArgs[i] = id
	}
	rows, err := tx.QueryContext(ctx, "SELECT m.id,m.payload FROM memories m WHERE "+cond+" AND m.id IN ("+marks(len(ids))+")", cloneArgs(args, idArgs...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := make(map[string]Memory, len(ids))
	for rows.Next() {
		var id string
		var payload []byte
		if err := rows.Scan(&id, &payload); err != nil {
			return nil, err
		}
		var m Memory
		if err := json.Unmarshal(payload, &m); err != nil {
			return nil, err
		}
		m.ProjectID, m.AgentID = scopeIDs(m.Scope, m.Owner)
		m.UpdatedAt = nowRFC3339(m.Updated)
		if m.Tags == nil {
			m.Tags = []string{}
		}
		if m.Entities == nil {
			m.Entities = []string{}
		}
		byID[id] = m
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]Memory, 0, len(ids))
	for _, id := range ids {
		if m, ok := byID[id]; ok {
			out = append(out, m)
		}
	}
	return out, nil
}

// recallMatches keeps injection-style recall strict: only direct matches and
// at most one graph-supported hit sharing an entity within the exact scope.
func recallMatches(query string, hits []Memory) []Memory {
	tokens := tokenize(query)
	terms := map[string]bool{}
	for _, t := range tokens {
		switch t {
		case "的", "我", "在", "吗", "了", "是", "什么", "怎么", "可以", "一下", "我们", "这个", "请问", "我的", "the", "is", "a", "i", "for", "in", "to", "of", "please", "how", "what", "can", "you", "and", "this", "it", "on", "my":
			continue
		}
		if len(tokens) == 1 || len([]rune(t)) > 1 {
			terms[t] = true
		}
	}
	if len(terms) == 0 {
		return nil
	}
	type mention struct{ scope, owner, entity string }
	seeds := map[mention]bool{}
	var direct, rest []Memory
	for _, m := range hits {
		found := false
		for _, t := range tokenize(m.Text + " " + strings.Join(m.Entities, " ")) {
			if terms[t] {
				found = true
				break
			}
		}
		if !found {
			rest = append(rest, m)
			continue
		}
		direct = append(direct, m)
		if len(direct) == 5 {
			return direct
		}
		for _, e := range m.Entities {
			seeds[mention{m.Scope, m.Owner, e}] = true
		}
	}
	for _, m := range rest {
		for _, e := range m.Entities {
			if seeds[mention{m.Scope, m.Owner, e}] {
				return append(direct, m)
			}
		}
	}
	return direct
}
