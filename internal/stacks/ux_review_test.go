package stacks

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"dash.cha.sh/internal/action"
	"dash.cha.sh/internal/nodeproto"
	"dash.cha.sh/internal/nodes"
	"dash.cha.sh/internal/stackproto"
)

// Tests for the Settings → Stacks review (2026-11-23): unset secrets warn
// instead of failing the file, the secrets list names who uses each one,
// a delete in use asks first, Remove and Move say plainly what they do and
// what Undo does, the git check finds the branch and the file, and the
// node's policy refuses ahead of time.

type secretsList struct {
	Secrets []SecretItem `json:"secrets"`
}

func findSecret(t *testing.T, l secretsList, name string) SecretItem {
	t.Helper()
	for _, s := range l.Secrets {
		if s.Name == name {
			return s
		}
	}
	t.Fatalf("%s isn't listed: %+v", name, l.Secrets)
	return SecretItem{}
}

// An unset secret is a warning, not an error: the file is valid and still
// plans, with a placeholder in the secret's place. Deploying it is
// refused with a sentence that names where to set it.
func TestValidateWithAnUnsetSecret(t *testing.T) {
	h := newHub(t)
	v := decode[Validation](t, h.do("POST", "/api/stacks/local/media/validate", map[string]string{"content": good}))
	if !v.OK || v.Plan == nil || len(v.Diff) == 0 {
		t.Fatalf("an unset secret keeps the file valid and planned: %+v", v)
	}
	if !slices.Equal(v.Secrets, []SecretState{{Name: "db_password", Set: false}}) {
		t.Fatalf("secrets %+v", v.Secrets)
	}
	var warned int
	for _, m := range v.Messages {
		if m.Severity == stackproto.SeverityError {
			t.Errorf("an unset secret isn't an error: %+v", m)
		}
		if m.Severity == stackproto.SeverityWarning && m.Message == "db_password isn't set yet. Deploy needs it." {
			warned++
		}
	}
	if warned != 1 {
		t.Fatalf("one warning per unset secret: %+v", v.Messages)
	}
	if got := h.sentWith(stackproto.SecretPlaceholder); !slices.Equal(got, []string{stackproto.VerbPlan}) {
		t.Fatalf("the placeholder went with %v; want the plan only", got)
	}

	// The deploy is refused when planned, saying where to set it.
	h.saveDraft("media", good)
	_, err := h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionDeploy, Target: Target("local", "media")})
	if refusal(err) != "precondition" || !strings.Contains(err.Error(), `The secret "db_password" isn't set. Set it in Stack secrets on Settings → Stacks first.`) {
		t.Fatalf("deploy with an unset secret: %v", err)
	}
	// Set, it deploys with the real value, never the placeholder.
	if w := h.do("PUT", "/api/stacks/secrets/db_password", map[string]string{"value": secretValue}); w.Code != 204 {
		t.Fatalf("set: %d", w.Code)
	}
	if _, task := h.run(ActionDeploy, Target("local", "media"), ""); task.State != action.StateSucceeded {
		t.Fatalf("deploy: %+v", task.Error)
	}
	if got := h.docker.LastEnv()["web"]["DB_PASSWORD"]; got != secretValue {
		t.Fatalf("deployed with %q", got)
	}
}

// GET /api/stacks/secrets lists what the vault holds and what stacks
// reference but the vault lacks, each with the stacks using it (the
// committed file and drafts) and when it was set. Names only: never a
// value. A node that's offline still lists its drafts' secrets.
func TestSecretsListSaysWhoUsesThem(t *testing.T) {
	h := newHub(t)
	for name, value := range map[string]string{"db_password": secretValue, "spare": otherValue} {
		if w := h.do("PUT", "/api/stacks/secrets/"+name, map[string]string{"value": value}); w.Code != 204 {
			t.Fatalf("set %s: %d", name, w.Code)
		}
	}
	h.saveDraft("media", good)
	if _, task := h.run(ActionDeploy, Target("local", "media"), ""); task.State != action.StateSucceeded {
		t.Fatalf("deploy: %+v", task.Error)
	}
	h.saveDraft("books", "services:\n  app:\n    image: nginx:1.27\n    environment:\n      KEY: ${secret:api_key}\n")

	w := h.do("GET", "/api/stacks/secrets", nil)
	if strings.Contains(w.Body.String(), secretValue) || strings.Contains(w.Body.String(), otherValue) {
		t.Fatal("the list holds a value")
	}
	l := decode[secretsList](t, w)
	if names := func() (out []string) {
		for _, s := range l.Secrets {
			out = append(out, s.Name)
		}
		return
	}(); !slices.Equal(names, []string{"api_key", "db_password", "spare"}) {
		t.Fatalf("names %v", names)
	}
	db := findSecret(t, l, "db_password")
	if !db.Set || db.UpdatedAt == nil || !slices.Equal(db.UsedBy, []SecretUse{{Node: "local", NodeName: "jupiter", Stack: "media"}}) {
		t.Errorf("db_password %+v", db)
	}
	if sp := findSecret(t, l, "spare"); !sp.Set || sp.UsedBy == nil || len(sp.UsedBy) != 0 {
		t.Errorf("spare is set and unused: %+v", sp)
	}
	if ak := findSecret(t, l, "api_key"); ak.Set || ak.UpdatedAt != nil || !slices.Equal(ak.UsedBy, []SecretUse{{Node: "local", NodeName: "jupiter", Stack: "books"}}) {
		t.Errorf("api_key is referenced by the books draft and not set: %+v", ak)
	}
	// The list viewers read doesn't carry secret names.
	if strings.Contains(h.do("GET", "/api/stacks", nil).Body.String(), "secret_names") {
		t.Error("GET /api/stacks lists secret names")
	}

	// Offline: the committed file can't be read, so what deploys sent the
	// stack stands in; the drafts still count, and the list doesn't fail.
	h.online = false
	w = h.do("GET", "/api/stacks/secrets", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("offline list: %d %s", w.Code, w.Body)
	}
	l = decode[secretsList](t, w)
	if db := findSecret(t, l, "db_password"); !db.Set || !slices.Equal(db.UsedBy, []SecretUse{{Node: "local", NodeName: "jupiter", Stack: "media"}}) {
		t.Errorf("offline db_password %+v", db)
	}
	if ak := findSecret(t, l, "api_key"); len(ak.UsedBy) != 1 {
		t.Errorf("offline api_key %+v", ak)
	}
}

// Deleting a secret a stack uses answers 409 secret_in_use, naming the
// stacks, and deletes nothing; ?force=1 deletes it anyway. An unused one
// deletes at once.
func TestDeleteASecretInUse(t *testing.T) {
	h := newHub(t)
	for name, value := range map[string]string{"db_password": secretValue, "spare": otherValue} {
		if w := h.do("PUT", "/api/stacks/secrets/"+name, map[string]string{"value": value}); w.Code != 204 {
			t.Fatalf("set %s: %d", name, w.Code)
		}
	}
	h.saveDraft("media", good)

	w := h.do("DELETE", "/api/stacks/secrets/db_password", nil)
	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Stacks []map[string]string `json:"stacks"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || w.Code != http.StatusConflict {
		t.Fatalf("delete in use: %d %s", w.Code, w.Body)
	}
	if body.Error.Code != "secret_in_use" || body.Error.Message != "db_password is used by media on jupiter. Deleting it makes their next deploy, start or rollback fail until it's set again, and its value can't be recovered." {
		t.Errorf("error %+v", body.Error)
	}
	if len(body.Stacks) != 1 || body.Stacks[0]["node"] != "local" || body.Stacks[0]["stack"] != "media" {
		t.Errorf("stacks %+v", body.Stacks)
	}
	if !findSecret(t, decode[secretsList](t, h.do("GET", "/api/stacks/secrets", nil)), "db_password").Set {
		t.Fatal("a refused delete deleted it")
	}

	if w := h.do("DELETE", "/api/stacks/secrets/spare", nil); w.Code != http.StatusNoContent {
		t.Errorf("unused delete: %d %s", w.Code, w.Body)
	}
	if w := h.do("DELETE", "/api/stacks/secrets/db_password?force=1", nil); w.Code != http.StatusNoContent {
		t.Fatalf("forced delete: %d %s", w.Code, w.Body)
	}
	if db := findSecret(t, decode[secretsList](t, h.do("GET", "/api/stacks/secrets", nil)), "db_password"); db.Set {
		t.Fatalf("still set after a forced delete: %+v", db)
	}
}

func TestAndList(t *testing.T) {
	for in, want := range map[string]string{"": "", "a": "a", "a,b": "a and b", "a,b,c": "a, b and c"} {
		var parts []string
		if in != "" {
			parts = strings.Split(in, ",")
		}
		if got := andList(parts); got != want {
			t.Errorf("andList(%q) = %q, want %q", in, got, want)
		}
	}
}

// Remove's plan and Undo say what it deletes for good: the whole folder,
// with data git doesn't hold (a bind-mounted directory inside it), which
// Undo doesn't bring back. The stack's detail lists it too.
func TestRemoveSaysWhatItDeletesForGood(t *testing.T) {
	h := newHub(t)
	target := Target("local", "media")
	if w := h.do("PUT", "/api/stacks/secrets/db_password", map[string]string{"value": secretValue}); w.Code != 204 {
		t.Fatalf("set: %d", w.Code)
	}
	h.saveDraft("media", good)
	if _, task := h.run(ActionDeploy, target, ""); task.State != action.StateSucceeded {
		t.Fatalf("deploy: %+v", task.Error)
	}
	folder := filepath.Join(h.root, "media")
	if err := os.MkdirAll(filepath.Join(folder, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(folder, "data", "db.sqlite"), []byte("rows"), 0o600); err != nil {
		t.Fatal(err)
	}
	d := decode[StackDetail](t, h.do("GET", "/api/stacks/local/media", nil))
	if !slices.Equal(d.Untracked, []string{"data/"}) {
		t.Fatalf("untracked %v", d.Untracked)
	}
	p, err := h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionRemove, Target: target, Params: json.RawMessage(`{}`)})
	if err != nil {
		t.Fatal(err)
	}
	if !hasStep(p, "Delete "+folder+" and everything in it") || !hasStep(p, "Deleted for good, because git doesn't hold them: data/") ||
		!hasStep(p, "Undo brings back only what git holds") {
		t.Errorf("steps %+v", p.Steps)
	}
	if hasStep(p, "anything else kept there") {
		t.Error("the old, misleading step is still there")
	}
	if p.Undo == nil || p.Undo.Label != "Restore media's committed files and .env from "+short(d.History[0].Commit)+" (data/ stays deleted)" {
		t.Errorf("undo %+v", p.Undo)
	}
}

// Moving a project nobody managed: Undo stops managing it, and the plan says
// so. Moving a stack adopted in place: there's no Undo, since un-adopting
// would leave it less managed than before, and the plan says that too.
func TestMoveSaysWhatUndoDoes(t *testing.T) {
	h := newFleetHub(t, false)
	for _, name := range []string{"app", "kept"} {
		dir := filepath.Join(h.root, "..", "srv-"+name)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		file := filepath.Join(dir, "compose.yaml")
		if err := os.WriteFile(file, []byte("services:\n  app:\n    image: nginx:1.28\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		h.docker.AddProject(name, []string{file})
	}
	fileOf := func(name string) string {
		p, _ := filepath.Abs(filepath.Join(h.root, "..", "srv-"+name, "compose.yaml"))
		return filepath.Clean(p)
	}
	plan := func(name string) *action.Plan {
		t.Helper()
		p, err := h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionMove, Target: Target("local", name), Params: json.RawMessage(fmt.Sprintf(`{"from_path":%q}`, fileOf(name)))})
		if err != nil {
			t.Fatalf("plan move %s: %v", name, err)
		}
		return p
	}

	p := plan("app")
	if p.Undo == nil || p.Undo.Action != ActionUnadopt || !strings.Contains(p.Undo.Label, "Stop managing app") || !hasStep(p, "Undo doesn't move it back: Cha Dash stops managing app") {
		t.Errorf("unmanaged move: %+v %+v", p.Undo, p.Steps)
	}

	if _, task := h.run(ActionAdopt, Target("local", "kept"), ""); task.State != action.StateSucceeded {
		t.Fatalf("adopt in place: %+v", task.Error)
	}
	p = plan("kept")
	if p.Undo != nil || !hasStep(p, "There's no Undo") {
		t.Errorf("in-place move: %+v %+v", p.Undo, p.Steps)
	}
}

// The git check finds the branch on the remote and, given a path, the file
// at its tip; a missing branch or file is a plain refusal of its own.
func TestCheckSyncFindsBranchAndFile(t *testing.T) {
	e := newSyncEnv(t)
	e.remote.push(remoteURL, "main", sha1, "media/compose.yaml", good)
	base := "/api/stacks/local/media/sync/check"

	w := e.do("POST", base, map[string]any{"url": remoteURL, "branch": "main", "path": "media/compose.yaml"})
	var ok map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil || w.Code != 200 {
		t.Fatalf("check: %d %s", w.Code, w.Body)
	}
	if ok["sha"] != sha1 || ok["branch"] != "main" || ok["path"] != "media/compose.yaml" || strings.Contains(w.Body.String(), "DB_PASSWORD") {
		t.Errorf("check %s", w.Body)
	}
	// Without a path, only the branch.
	w = e.do("POST", base, map[string]any{"url": remoteURL, "branch": "main"})
	ok = nil
	if err := json.Unmarshal(w.Body.Bytes(), &ok); err != nil || w.Code != 200 || ok["branch"] != "main" || ok["path"] != nil {
		t.Errorf("branch only: %d %s", w.Code, w.Body)
	}

	type errBody struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	w = e.do("POST", base, map[string]any{"url": remoteURL, "branch": "mian", "path": "media/compose.yaml"})
	if b := decode[errBody](t, w); w.Code != 404 || b.Error.Code != "no_branch" || b.Error.Message != remoteURL+" has no branch mian." {
		t.Errorf("missing branch: %d %s", w.Code, w.Body)
	}
	w = e.do("POST", base, map[string]any{"url": remoteURL, "branch": "main", "path": "media/docker-compose.yml"})
	if b := decode[errBody](t, w); w.Code != 404 || b.Error.Code != "no_file" || b.Error.Message != "main has no media/docker-compose.yml at "+short(sha1)+"." {
		t.Errorf("missing file: %d %s", w.Code, w.Body)
	}
	if w := e.do("POST", base, map[string]any{"url": remoteURL, "branch": "main", "path": "/etc/passwd"}); w.Code != 422 {
		t.Errorf("a bad path: %d %s", w.Code, w.Body)
	}
}

// recordCaller is a Caller that is also the nodes hub's record lookup, as
// in production.
type recordCaller struct {
	*localCaller
	verbs []nodeproto.VerbInfo
}

func (c recordCaller) Get(_ context.Context, id string) (nodes.Record, error) {
	return nodes.Record{ID: id, Verbs: c.verbs}, nil
}

// What a node's policy refuses is in the stack's detail, with the sentence
// saying how to allow it, and the plan refuses it before any confirm. A
// node that never listed its verbs refuses nothing ahead of time.
func TestPolicyRefusesAheadOfTime(t *testing.T) {
	h := newHub(t)
	if w := h.do("PUT", "/api/stacks/secrets/db_password", map[string]string{"value": secretValue}); w.Code != 204 {
		t.Fatalf("set: %d", w.Code)
	}
	h.saveDraft("media", good)
	if _, task := h.run(ActionDeploy, Target("local", "media"), ""); task.State != action.StateSucceeded {
		t.Fatalf("deploy: %+v", task.Error)
	}
	if d := decode[StackDetail](t, h.do("GET", "/api/stacks/local/media", nil)); d.Refuses != nil {
		t.Fatalf("no verbs known, nothing refused: %+v", d.Refuses)
	}

	// The nodes hub's record says remove isn't allowed (the default policy).
	h.svc.caller = recordCaller{h.caller, []nodeproto.VerbInfo{
		{Name: stackproto.VerbDeploy, Policy: stackproto.PermDeploy, Allowed: true},
		{Name: stackproto.VerbRemove, Policy: stackproto.PermRemove, Allowed: false},
	}}
	want := "jupiter's policy doesn't allow stacks.remove. Add remove to stacks.allow in its policy.yaml to turn it on."
	d := decode[StackDetail](t, h.do("GET", "/api/stacks/local/media", nil))
	if len(d.Refuses) != 1 || d.Refuses[ActionRemove] != want {
		t.Fatalf("refuses %+v", d.Refuses)
	}
	_, err := h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionRemove, Target: Target("local", "media"), Params: json.RawMessage(`{}`)})
	if refusal(err) != "unavailable" || !strings.Contains(err.Error(), want) {
		t.Fatalf("plan remove: %v", err)
	}
	// What it allows still plans.
	if _, err := h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionRestart, Target: Target("local", "media")}); err != nil {
		t.Fatalf("restart: %v", err)
	}

	// Options.Verbs wins over the record, and an empty answer can't know.
	h.svc.verbs = func(context.Context, string) []nodeproto.VerbInfo { return nil }
	if d := decode[StackDetail](t, h.do("GET", "/api/stacks/local/media", nil)); d.Refuses != nil {
		t.Fatalf("unknown verbs: %+v", d.Refuses)
	}
}
