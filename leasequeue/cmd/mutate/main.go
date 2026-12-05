// Command mutate removes one guard at a time in a scratch copy of the module and checks that the tests go red
// for each. The real files are never touched. Run it from the leasequeue directory:
//
//	go run ./cmd/mutate
//
// It prints one CAUGHT or MISSED line per mutant and ends with `mutants caught: N of N`. It exits 1 when the
// unmutated copy does not pass, when a mutant does not compile (a bad mutant is not a caught one), when a
// mutation anchor is not found exactly once (a stale anchor), or when any mutant survives.
//
// Two kinds of mutant. The in-memory kind breaks memory.go or fenced/fenced.go and runs the tests with no
// database. The SQL kind breaks one WHERE clause or option in pgstore/pgstore.go and runs the Postgres tests, so
// it needs DATABASE_URL; without it those mutants are listed as SKIPPED, their anchors are still checked, and the
// count line says how many were skipped.
package main

import (
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type mutant struct {
	name string
	file string
	from string
	to   string
	sql  bool
}

var mutants = []mutant{
	// the in-memory store
	{name: "Complete accepts any token", file: "memory.go", from: `if j.State != StateRunning || j.Token != l.Token {`, to: `if j.State != StateRunning {`},
	{name: "Complete accepts a job that is not running", file: "memory.go", from: `if j.State != StateRunning || j.Token != l.Token {`, to: `if j.Token != l.Token {`},
	{name: "Complete does not store the result", file: "memory.go", from: `j.Result = slices.Clone(result)`, to: `_ = result`},
	{name: "Heartbeat accepts any token", file: "memory.go", from: `if j.Token != l.Token || j.State != StateRunning {`, to: `if j.State != StateRunning {`},
	{name: "Heartbeat does not extend the lease", file: "memory.go", from: `j.LeaseExpires = m.clock.Now().Add(ttl) // heartbeat extends the lease`, to: `_ = ttl`},
	{name: "Fail accepts any token", file: "memory.go", from: `if l.Token != j.Token || j.State != StateRunning {`, to: `if j.State != StateRunning {`},
	{name: "the token is not incremented on a reclaim after expiry", file: "memory.go", from: "\t\tj.Token++\n", to: "\t\tif j.State == StateQueued {\n\t\t\tj.Token++\n\t\t}\n"},
	{name: "Claim hands out a job whose lease has not expired", file: "memory.go", from: `case j.State == StateRunning && !now.Before(j.LeaseExpires) && j.Attempts < m.cfg.MaxAttempts:`, to: `case j.State == StateRunning && j.Attempts < m.cfg.MaxAttempts:`},
	{name: "Claim ignores the retry backoff", file: "memory.go", from: `case j.State == StateQueued && !now.Before(j.AvailableAt):`, to: `case j.State == StateQueued:`},
	{name: "an expired job with no attempts left is not dead lettered", file: "memory.go", from: `!now.Before(j.LeaseExpires) && j.Attempts >= m.cfg.MaxAttempts {`, to: `!now.Before(j.LeaseExpires) && j.Attempts >= m.cfg.MaxAttempts && false {`},
	{name: "Fail never dead letters after MaxAttempts", file: "memory.go", from: "if j.Attempts >= m.cfg.MaxAttempts {\n\t\tj.State = StateDead", to: "if false {\n\t\tj.State = StateDead"},
	{name: "Fail sets no retry backoff", file: "memory.go", from: `j.AvailableAt = m.clock.Now().Add(m.cfg.Backoff(j.Attempts)) // retry backoff`, to: `j.AvailableAt = m.clock.Now()`},
	{name: "Enqueue is not idempotent on the key", file: "memory.go", from: `if id, ok := m.byKey[key]; ok {`, to: `if id, ok := m.byKey[key]; ok && false {`},
	// the demonstrator resource
	{name: "the resource has no fencing check", file: "fenced/fenced.go", from: `if r.fencing && token < r.highest[key] {`, to: `if false {`},
	{name: "the resource refuses an equal token", file: "fenced/fenced.go", from: `if r.fencing && token < r.highest[key] {`, to: `if r.fencing && token <= r.highest[key] {`},
	{name: "the resource forgets the highest token it saw", file: "fenced/fenced.go", from: `r.highest[key] = max(r.highest[key], token)`, to: `_ = token`},
	// the Postgres store
	{name: "SQL: the claim does not add one to the token", file: "pgstore/pgstore.go", from: `SET token = j.token + 1,`, to: `SET token = j.token,`, sql: true},
	{name: "SQL: the claim ignores lease expiry", file: "pgstore/pgstore.go", from: `OR (state = 'running' AND lease_expires <= now() AND attempts < $3)`, to: `OR (state = 'running' AND attempts < $3)`, sql: true},
	{name: "SQL: the claim waits for locked rows instead of skipping them", file: "pgstore/pgstore.go", from: `LIMIT 1
    FOR UPDATE SKIP LOCKED`, to: `LIMIT 1
    FOR UPDATE`, sql: true},
	{name: "SQL: the reaper never dead letters an expired job", file: "pgstore/pgstore.go", from: `WHERE state = 'running' AND lease_expires <= now() AND attempts >= $1`, to: `WHERE state = 'running' AND lease_expires <= now() AND attempts >= $1 AND false`, sql: true},
	{name: "SQL: Complete matches any token", file: "pgstore/pgstore.go", from: "SET state = 'done', result = $3, lease_owner = NULL, lease_expires = NULL\nWHERE id = $1 AND token = $2 AND state = 'running'", to: "SET state = 'done', result = $3, lease_owner = NULL, lease_expires = NULL\nWHERE id = $1 AND $2::bigint > 0 AND state = 'running'", sql: true},
	{name: "SQL: Heartbeat matches any token", file: "pgstore/pgstore.go", from: "WHERE id = $1 AND token = $2 AND state = 'running'\nRETURNING COALESCE(lease_owner, ''), lease_expires", to: "WHERE id = $1 AND $2::bigint > 0 AND state = 'running'\nRETURNING COALESCE(lease_owner, ''), lease_expires", sql: true},
	{name: "SQL: Heartbeat does not move the expiry", file: "pgstore/pgstore.go", from: "SET lease_expires = now() + $3::bigint * interval '1 millisecond'\nWHERE id = $1", to: "SET lease_expires = lease_expires + $3::bigint * interval '0 millisecond'\nWHERE id = $1", sql: true},
	{name: "SQL: Fail matches any token", file: "pgstore/pgstore.go", from: "last_error = $3, lease_owner = NULL, lease_expires = NULL\nWHERE id = $1 AND token = $2 AND state = 'running'\nRETURNING state", to: "last_error = $3, lease_owner = NULL, lease_expires = NULL\nWHERE id = $1 AND $2::bigint > 0 AND state = 'running'\nRETURNING state", sql: true},
	{name: "SQL: Fail never dead letters", file: "pgstore/pgstore.go", from: `SET state = CASE WHEN attempts >= $4 THEN 'dead' ELSE 'queued' END,`, to: `SET state = CASE WHEN attempts >= $4 + 1000 THEN 'dead' ELSE 'queued' END,`, sql: true},
	{name: "SQL: Enqueue overwrites an existing key", file: "pgstore/pgstore.go", from: `ON CONFLICT (key) DO NOTHING`, to: `ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload`, sql: true},
}

func main() {
	root, err := os.Getwd()
	if err != nil {
		fmt.Fprintln(os.Stderr, "mutate:", err)
		os.Exit(1)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		fmt.Fprintln(os.Stderr, "mutate: read no go.mod in", root, "but expected to run from the leasequeue directory")
		os.Exit(1)
	}
	dbURL := os.Getenv("DATABASE_URL")
	nSQL := 0
	for _, m := range mutants {
		if m.sql {
			nSQL++
		}
	}
	runSQL := dbURL != ""
	fmt.Printf("# %s  %d mutants (%d in memory, %d SQL), one removed guard each in a scratch copy of the module\n",
		time.Now().UTC().Format("2006-01-02T15:04:05Z"), len(mutants), len(mutants)-nSQL, nSQL)
	fmt.Println("# " + goVersion())
	if !runSQL {
		fmt.Println("# DATABASE_URL is not set: the SQL mutants will be SKIPPED")
	}

	if status, out := runCopy(root, nil, ""); status != "pass" {
		fmt.Println("BASELINE FAIL  go test ./... on the unmutated copy (no database)")
		fmt.Println(out)
		os.Exit(1)
	}
	fmt.Println("BASELINE PASS  go test ./... on the unmutated copy (no database)")
	if runSQL {
		if status, out := runCopy(root, nil, dbURL); status != "pass" {
			fmt.Println("BASELINE FAIL  go test ./... on the unmutated copy (with the database)")
			fmt.Println(out)
			os.Exit(1)
		}
		fmt.Println("BASELINE PASS  go test ./... on the unmutated copy (with the database)")
	}

	type result struct{ status, first string }
	results := make([]result, len(mutants))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i := range mutants {
		if mutants[i].sql {
			continue
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			status, out := runCopy(root, &mutants[i], "")
			results[i] = result{status, firstRed(out)}
		}(i)
	}
	wg.Wait()
	// The SQL mutants run one after another: they share one database.
	for i := range mutants {
		if !mutants[i].sql {
			continue
		}
		if !runSQL {
			status, out := checkAnchor(root, &mutants[i])
			if status != "ok" {
				results[i] = result{"invalid", out}
			} else {
				results[i] = result{"skipped", ""}
			}
			continue
		}
		status, out := runCopy(root, &mutants[i], dbURL)
		results[i] = result{status, firstRed(out)}
	}

	caught, bad, skipped, run := 0, 0, 0, 0
	for i, m := range mutants {
		r := results[i]
		switch r.status {
		case "fail":
			run++
			caught++
			fmt.Printf("CAUGHT  %s\n          first red: %s\n", m.name, r.first)
		case "pass":
			run++
			fmt.Printf("MISSED  %s\n          every test still passed\n", m.name)
		case "skipped":
			skipped++
			fmt.Printf("SKIPPED %s\n          anchor found once, tests not run (no DATABASE_URL)\n", m.name)
		default:
			bad++
			fmt.Printf("INVALID %s\n          %s\n", m.name, r.first)
		}
	}
	fmt.Printf("\nmutants caught: %d of %d\n", caught, run)
	if skipped > 0 {
		fmt.Printf("mutants skipped: %d (no DATABASE_URL)\n", skipped)
	}
	if caught != run || bad > 0 {
		os.Exit(1)
	}
}

func goVersion() string {
	out, err := exec.Command("go", "version").Output()
	if err != nil {
		return "go version unknown"
	}
	return strings.TrimSpace(string(out))
}

// checkAnchor reads the real file and confirms the mutant's anchor occurs exactly once.
func checkAnchor(root string, m *mutant) (string, string) {
	data, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(m.file)))
	if err != nil {
		return "invalid", err.Error()
	}
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	if n := strings.Count(text, m.from); n != 1 {
		return "invalid", fmt.Sprintf("stale anchor: found %d times in %s, expected exactly once: %q", n, m.file, m.from)
	}
	return "ok", ""
}

// runCopy copies the module to a scratch directory, applies the mutant if there is one, runs the tests and
// returns "pass", "fail" (a test went red) or "invalid" (the copy did not build, or the anchor was not found
// once). A run with a database URL runs only the Postgres package, the one place the SQL lives.
func runCopy(root string, m *mutant, dbURL string) (string, string) {
	dir, err := os.MkdirTemp("", "leasequeue-mutant-")
	if err != nil {
		return "invalid", err.Error()
	}
	defer os.RemoveAll(dir)
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		dst := filepath.Join(dir, rel)
		if d.IsDir() {
			return os.MkdirAll(dst, 0o755)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(dst, data, 0o644)
	})
	if err != nil {
		return "invalid", err.Error()
	}
	if m != nil {
		path := filepath.Join(dir, filepath.FromSlash(m.file))
		data, err := os.ReadFile(path)
		if err != nil {
			return "invalid", err.Error()
		}
		text := strings.ReplaceAll(string(data), "\r\n", "\n")
		if n := strings.Count(text, m.from); n != 1 {
			return "invalid", fmt.Sprintf("stale anchor: found %d times in %s, expected exactly once: %q", n, m.file, m.from)
		}
		if err := os.WriteFile(path, []byte(strings.Replace(text, m.from, m.to, 1)), 0o644); err != nil {
			return "invalid", err.Error()
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Minute)
	defer cancel()
	args := []string{"test", "-count=1", "./..."}
	if m != nil && m.sql {
		args = []string{"test", "-count=1", "./pgstore/"}
	}
	cmd := exec.CommandContext(ctx, "go", args...)
	cmd.Dir = dir
	env := os.Environ()
	filtered := env[:0:0]
	for _, e := range env {
		if !strings.HasPrefix(e, "DATABASE_URL=") {
			filtered = append(filtered, e)
		}
	}
	if dbURL != "" {
		filtered = append(filtered, "DATABASE_URL="+dbURL)
	}
	cmd.Env = filtered
	var buf bytes.Buffer
	cmd.Stdout, cmd.Stderr = &buf, &buf
	err = cmd.Run()
	out := buf.String()
	switch {
	case err == nil:
		return "pass", out
	case strings.Contains(out, "[build failed]") || strings.Contains(out, "[setup failed]"):
		return "invalid", "the mutant did not compile: " + firstLine(out)
	case strings.Contains(out, "--- FAIL"):
		return "fail", out
	default:
		return "invalid", "go test failed without a red test: " + firstLine(out)
	}
}

func firstLine(s string) string {
	for _, l := range strings.Split(s, "\n") {
		if l = strings.TrimSpace(l); l != "" {
			return l
		}
	}
	return ""
}

// firstRed is the first failing test and the first line of what it said.
func firstRed(out string) string {
	lines := strings.Split(out, "\n")
	for i, l := range lines {
		if strings.HasPrefix(strings.TrimSpace(l), "--- FAIL") {
			name := strings.TrimSpace(l)
			if i+1 < len(lines) {
				if msg := strings.TrimSpace(lines[i+1]); msg != "" {
					name += " | " + msg
				}
			}
			if len(name) > 220 {
				name = name[:220] + "..."
			}
			return name
		}
	}
	return firstLine(out)
}
