package stacks

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"dash.cha.sh/internal/action"
	"dash.cha.sh/internal/stackproto"
)

// Fixes from the Stacks UX review's last pass (findings 5 to 9, 12 to 14).

// deployMedia sets db_password and deploys media twice, so it has an
// earlier commit to look at. It returns that commit.
func deployMedia(t *testing.T, h *hubEnv) string {
	t.Helper()
	for name, value := range map[string]string{"db_password": secretValue, "vpn_password": otherValue} {
		if w := h.do("PUT", "/api/stacks/secrets/"+name, map[string]string{"value": value}); w.Code != 204 {
			t.Fatalf("set %s: %d", name, w.Code)
		}
	}
	target := Target("local", "media")
	h.saveDraft("media", good)
	if _, task := h.run(ActionDeploy, target, ""); task.State != action.StateSucceeded {
		t.Fatalf("first deploy: %+v", task.Error)
	}
	h.saveDraft("media", strings.Replace(good, "nginx:1.27", "nginx:1.28", 1))
	if _, task := h.run(ActionDeploy, target, ""); task.State != action.StateSucceeded {
		t.Fatalf("second deploy: %+v", task.Error)
	}
	d := decode[StackDetail](t, h.do("GET", "/api/stacks/local/media", nil))
	return d.History[len(d.History)-1].Commit
}

// Validating an earlier commit plans the node's own file, so a node that
// lies about it gets only the secrets granted to that stack: another
// stack's is planned with a placeholder and marked not_granted. The same
// holds for a re-deploy of the committed file.
func TestValidateAtSendsOnlyGrantedSecrets(t *testing.T) {
	h := newHub(t)
	first := deployMedia(t, h)
	h.addForeignSecret(stackproto.VerbGet)
	h.caller.mu.Lock()
	h.caller.sent = nil
	h.caller.mu.Unlock()

	v := decode[Validation](t, h.do("POST", "/api/stacks/local/media/validate", map[string]string{"at": first[:7]}))
	if got := h.sentWith(otherValue); len(got) != 0 {
		t.Fatalf("another stack's secret went to the node with %v", got)
	}
	if got := h.sentWith(secretValue); !slices.Contains(got, "stack.plan") {
		t.Fatalf("the stack's own granted secret should still be sent to plan: %v", got)
	}
	if v.Plan == nil || !v.OK {
		t.Fatalf("the earlier file still plans: %+v", v)
	}
	vpn := slices.IndexFunc(v.Secrets, func(s SecretState) bool { return s.Name == "vpn_password" })
	if vpn < 0 || !v.Secrets[vpn].NotGranted {
		t.Fatalf("vpn_password isn't marked not granted: %+v", v.Secrets)
	}
	if !slices.ContainsFunc(v.Messages, func(m stackproto.Message) bool {
		return m.Severity == stackproto.SeverityWarning && strings.Contains(m.Message, "vpn_password was never deployed to media")
	}) {
		t.Fatalf("no warning names it: %+v", v.Messages)
	}

	// Force re-deploy with no draft plans the committed file from the node.
	_, _ = h.eng.Plan(t.Context(), sam, action.PlanRequest{Action: ActionRedeploy, Target: Target("local", "media")})
	if got := h.sentWith(otherValue); len(got) != 0 {
		t.Fatalf("a re-deploy plan sent another stack's secret with %v", got)
	}
	plan, problem := h.svc.planDraft(t.Context(), "local", "media", good+"# ${secret:vpn_password}\n", true)
	if plan != nil || !strings.Contains(problem, `"vpn_password"`) {
		t.Fatalf("the node's file with an ungranted secret: %v %q", plan, problem)
	}
	if got := h.sentWith(otherValue); len(got) != 0 {
		t.Fatalf("planDraft sent another stack's secret with %v", got)
	}
}

// A secret used only by a deployed stack on a node that's offline, or too
// old to name its file's secrets, still counts as in use: the delete
// answers 409.
func TestDeleteASecretUsedOnAnOfflineNode(t *testing.T) {
	h := newHub(t)
	deployMedia(t, h)

	h.online = false
	w := h.do("DELETE", "/api/stacks/secrets/db_password", nil)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "media on jupiter") {
		t.Fatalf("offline: %d %s", w.Code, w.Body)
	}
	if db := findSecret(t, decode[secretsList](t, h.do("GET", "/api/stacks/secrets", nil)), "db_password"); len(db.UsedBy) != 1 {
		t.Errorf("offline list: %+v", db)
	}

	// Online, but an older node that leaves secret_names out.
	h.online = true
	h.caller.mu.Lock()
	h.caller.tamper = func(verb string, _, reply json.RawMessage) json.RawMessage {
		if verb != stackproto.VerbList {
			return reply
		}
		var l stackproto.ListResponse
		_ = json.Unmarshal(reply, &l)
		for i := range l.Stacks {
			l.Stacks[i].SecretNames = nil
		}
		b, _ := json.Marshal(l)
		return b
	}
	h.caller.mu.Unlock()
	if w := h.do("DELETE", "/api/stacks/secrets/db_password", nil); w.Code != http.StatusConflict {
		t.Fatalf("older node: %d %s", w.Code, w.Body)
	}
	// vpn_password was never sent to a stack: it deletes at once.
	if w := h.do("DELETE", "/api/stacks/secrets/vpn_password", nil); w.Code != http.StatusNoContent {
		t.Fatalf("unused: %d %s", w.Code, w.Body)
	}
}

// A forced delete says so in the audit log, with the stacks it breaks.
func TestForcedSecretDeleteIsAudited(t *testing.T) {
	e := newSyncEnv(t)
	e.saveDraft("media", good)
	if w := e.do("DELETE", "/api/stacks/secrets/db_password?force=1", nil); w.Code != http.StatusNoContent {
		t.Fatalf("forced: %d %s", w.Code, w.Body)
	}
	ev, ok := lastEvent(t, e.hubEnv, "settings.stacks.secret.delete")
	var params map[string]any
	_ = json.Unmarshal(ev.Params, &params)
	if !ok || params["force"] != true || params["used_by"] != "media on jupiter" || params["name"] != "db_password" {
		t.Fatalf("forced delete audit: %s", ev.Params)
	}
	if w := e.do("PUT", "/api/stacks/secrets/spare", map[string]string{"value": otherValue}); w.Code != 204 {
		t.Fatal(w.Code)
	}
	if w := e.do("DELETE", "/api/stacks/secrets/spare", nil); w.Code != http.StatusNoContent {
		t.Fatal(w.Code)
	}
	ev, _ = lastEvent(t, e.hubEnv, "settings.stacks.secret.delete")
	params = nil
	_ = json.Unmarshal(ev.Params, &params)
	if params["name"] != "spare" || params["force"] != nil || params["used_by"] != nil {
		t.Fatalf("a plain delete: %s", ev.Params)
	}
}

// sync/check tells a missing branch or file from a remote it can't see or
// that is empty: those keep the node's own sentence.
func TestCheckSyncTellsTheFaultsApart(t *testing.T) {
	e := newSyncEnv(t)
	base := "/api/stacks/local/media/sync/check"
	type errBody struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	for _, c := range []struct{ why, sentence string }{
		{"no repository", "There's no repository at that address, or the credentials can't see it."},
		{"empty", "The remote repository is empty."},
	} {
		e.remote.mu.Lock()
		e.remote.fail = stackproto.Errorf(stackproto.CodeNotFound, "%s", c.sentence)
		e.remote.mu.Unlock()
		w := e.do("POST", base, map[string]any{"url": remoteURL, "branch": "main", "path": "media/compose.yaml"})
		if b := decode[errBody](t, w); w.Code != 404 || b.Error.Code != "not_found" || b.Error.Message != c.sentence {
			t.Errorf("%s: %d %s", c.why, w.Code, w.Body)
		}
	}
	e.remote.mu.Lock()
	e.remote.fail = nil
	e.remote.mu.Unlock()
	if w := e.do("POST", base, map[string]any{"url": remoteURL, "branch": "nope"}); w.Code != 404 || decode[errBody](t, w).Error.Code != "no_branch" {
		t.Errorf("missing branch: %d %s", w.Code, w.Body)
	}
}

// A check that leaves out the path uses the sync's own, as the doc says.
func TestCheckSyncTakesThePathFromTheSync(t *testing.T) {
	e := newSyncEnv(t)
	e.remote.push(remoteURL, "main", sha1, "media/compose.yaml", good)
	e.follow(ModeAsk)
	w := e.do("POST", "/api/stacks/local/media/sync/check", map[string]any{})
	var got map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 || got["path"] != "media/compose.yaml" {
		t.Fatalf("check: %d %s", w.Code, w.Body)
	}
}

// Starting to follow git over a draft saved in the editor records which
// revision it replaces; the syncer saves its drafts as "Follow git".
func TestFollowRecordsTheDraftItReplaces(t *testing.T) {
	e := newSyncEnv(t)
	e.saveDraft("media", good)
	follow := map[string]any{"url": remoteURL, "branch": "main", "path": "media/compose.yaml", "mode": "ask"}
	if w := e.do("PUT", "/api/stacks/local/media/sync", follow); w.Code != 201 {
		t.Fatalf("follow: %d %s", w.Code, w.Body)
	}
	ev, ok := lastEvent(t, e.hubEnv, "settings.stacks.sync.create")
	var params map[string]any
	_ = json.Unmarshal(ev.Params, &params)
	if !ok || params["replaces_draft"] != float64(1) || params["replaces_draft_by"] == nil {
		t.Fatalf("follow audit: %s", ev.Params)
	}
	if strings.Contains(string(ev.Params), "nginx") {
		t.Fatal("the audit record holds the file")
	}
	if GitAuthor != "Follow git" {
		t.Fatalf("GitAuthor %q", GitAuthor)
	}
}

// Deploy on push switches only the stacks the form left ticked.
func TestHookSwitchesOnlyTheChosenStacks(t *testing.T) {
	e := newSyncEnv(t)
	media := e.follow(ModeAsk)
	books := &Sync{ID: newID("syn_"), Node: "local", Stack: "books", URL: remoteURL, Branch: "main", Path: "books/compose.yaml",
		AuthKind: stackproto.AuthNone, Mode: ModeAsk, PollSeconds: 300, SecretsAllow: []string{}, OwnerID: "u_sam", State: StateActive}
	if err := e.svc.insertSync(t.Context(), books); err != nil {
		t.Fatal(err)
	}
	e.actor.StepUpUntil = time.Now().Add(time.Minute)
	req := map[string]any{"url": remoteURL, "branch": "main", "sender": SenderGitHub, "deploy_on_push": true,
		"only": []map[string]string{{"node": "local", "stack": "media"}}}
	w := e.do("POST", "/api/stacks/hooks", req)
	created := decode[struct{ Switched int }](t, w)
	if w.Code != 201 || created.Switched != 1 {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	if e.sync(media.ID).Mode != ModeDeploy || e.sync(books.ID).Mode != ModeAsk {
		t.Fatalf("media %s, books %s", e.sync(media.ID).Mode, e.sync(books.ID).Mode)
	}
}
