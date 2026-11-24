package stacks

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"dash.cha.sh/internal/auth"
	"dash.cha.sh/internal/authz"
	"dash.cha.sh/internal/stackproto"
)

const fakeHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE"

// The sync's routes: follow, the step-ups, the read-only editor, test,
// check now, resume and take over, and unfollow.
func TestSyncRoutes(t *testing.T) {
	e := newSyncEnv(t)
	base := "/api/stacks/local/media/sync"
	follow := map[string]any{"url": remoteURL, "branch": "main", "auth": map[string]any{"kind": "none"}, "mode": "ask"}

	if v := decode[struct{ Sync *SyncView }](t, e.do("GET", base, nil)); v.Sync != nil {
		t.Fatalf("no sync yet: %+v", v.Sync)
	}
	for _, bad := range []map[string]any{
		{"url": "https://sam:FAKE-token@git.lab.example/ops/stacks.git", "branch": "main"},
		{"url": "git@git.lab.example:ops/stacks.git", "branch": "main"},
		{"url": "file:///srv/stacks.git", "branch": "main"},
		{"url": remoteURL, "branch": "-main"},
		{"url": remoteURL, "branch": "main", "path": "../etc/passwd"},
		{"url": remoteURL, "branch": "main", "poll_seconds": 5},
		{"url": remoteURL, "branch": "main", "auth": map[string]any{"kind": "ssh", "secret": "FAKE-KEY"}},
		{"url": "ssh://git.lab.example/ops/stacks.git", "branch": "main", "auth": map[string]any{"kind": "ssh", "secret": "FAKE-KEY"}},
		{"url": remoteURL, "branch": "main", "auth": map[string]any{"kind": "https"}},
	} {
		if w := e.do("PUT", base, bad); w.Code != 422 {
			t.Errorf("%v: %d %s", bad, w.Code, w.Body)
		}
	}

	// Follow, in draft-and-ask mode: no step-up.
	w := e.do("PUT", base, follow)
	if w.Code != 201 {
		t.Fatalf("follow: %d %s", w.Code, w.Body)
	}
	v := decode[struct{ Sync SyncView }](t, w).Sync
	if v.Path != "media/compose.yaml" || v.PollSeconds != DefaultPollSeconds || v.Mode != ModeAsk || v.Owner == nil || v.Owner.ID != "u_sam" || v.State != StateActive {
		t.Fatalf("sync %+v", v)
	}

	// The editor is read-only: saving or discarding a draft is refused with
	// where to edit instead.
	for _, method := range []string{"PUT", "DELETE"} {
		path := "/api/stacks/local/media"
		var body any = map[string]any{"content": good, "revision": 0}
		if method == "DELETE" {
			path, body = path+"/draft", nil
		}
		w := e.do(method, path, body)
		if w.Code != 409 || !strings.Contains(w.Body.String(), `"synced"`) ||
			!strings.Contains(w.Body.String(), "Edit media/compose.yaml on main in "+remoteURL+".") {
			t.Fatalf("%s draft of a synced stack: %d %s", method, w.Code, w.Body)
		}
	}

	// Deploy on push needs a step-up; so does another URL.
	follow["mode"] = "deploy"
	if w := e.do("PUT", base, follow); w.Code != 403 || !strings.Contains(w.Body.String(), "step_up_required") {
		t.Fatalf("deploy without a step-up: %d %s", w.Code, w.Body)
	}
	e.actor.StepUpUntil = time.Now().Add(time.Minute)
	if w := e.do("PUT", base, follow); w.Code != 200 {
		t.Fatalf("deploy with a step-up: %d %s", w.Code, w.Body)
	}
	e.actor.StepUpUntil = time.Time{}
	follow["url"] = "https://git.lab.example/ops/other.git"
	if w := e.do("PUT", base, follow); w.Code != 403 {
		t.Fatalf("a new URL without a step-up: %d %s", w.Code, w.Body)
	}
	// The same remote spelled another way isn't a new URL.
	follow["url"] = "HTTPS://Git.Lab.Example:443/ops/stacks/"
	if w := e.do("PUT", base, follow); w.Code != 200 {
		t.Fatalf("the same remote respelled: %d %s", w.Code, w.Body)
	}

	// Test: the node's answer, with the SSH host key to pin.
	e.remote.push("ssh://git.lab.example/ops/stacks.git", "main", sha1, "media/compose.yaml", good)
	e.remote.hostKey = fakeHostKey
	w = e.do("POST", base+"/check", map[string]any{"url": "ssh://git.lab.example/ops/stacks.git", "auth": map[string]any{"kind": "ssh", "secret": "FAKE-PRIVATE-KEY"}})
	chk := decode[struct {
		SHA     string  `json:"sha"`
		HostKey *string `json:"host_key"`
	}](t, w)
	if w.Code != 200 || chk.SHA != sha1 || chk.HostKey == nil || *chk.HostKey != fakeHostKey {
		t.Fatalf("check: %d %s", w.Code, w.Body)
	}
	if w := e.do("POST", base+"/check", map[string]any{"branch": "nope"}); w.Code != 404 {
		t.Fatalf("check a missing branch: %d %s", w.Code, w.Body)
	}

	// SSH with the key pinned and a credential saved; the secret never comes back.
	e.actor.StepUpUntil = time.Now().Add(time.Minute)
	ssh := map[string]any{"url": "ssh://git.lab.example/ops/stacks.git", "branch": "main", "host_key": fakeHostKey, "mode": "deploy",
		"auth": map[string]any{"kind": "ssh", "secret": "FAKE-PRIVATE-KEY-VALUE"}}
	w = e.do("PUT", base, ssh)
	if w.Code != 200 || strings.Contains(w.Body.String(), "FAKE-PRIVATE-KEY-VALUE") {
		t.Fatalf("ssh: %d %s", w.Code, w.Body)
	}
	v = decode[struct{ Sync SyncView }](t, w).Sync
	if !v.Auth.SecretSet || v.Auth.Kind != "ssh" || v.HostKey == nil {
		t.Fatalf("ssh sync %+v", v)
	}
	// Leaving the secret out keeps the saved one.
	delete(ssh["auth"].(map[string]any), "secret")
	if w := e.do("PUT", base, ssh); w.Code != 200 || !decode[struct{ Sync SyncView }](t, w).Sync.Auth.SecretSet {
		t.Fatalf("keep the secret: %d %s", w.Code, w.Body)
	}
	if c, _ := e.svc.credentialOf(t.Context(), v.ID); c.Secret != "FAKE-PRIVATE-KEY-VALUE" {
		t.Fatal("the saved credential was lost")
	}
	e.actor.StepUpUntil = time.Time{}

	// Check now isn't possible while the syncer isn't running.
	if w := e.do("POST", base+"/now", nil); w.Code != 503 {
		t.Fatalf("now: %d %s", w.Code, w.Body)
	}

	// kim takes it over by resuming it: a step-up, and it's hers.
	e.actor = authz.Actor{Kind: authz.KindUser, ID: "u_kim", Name: "kim", Role: auth.RoleAdmin, Session: "s_2"}
	if w := e.do("POST", base+"/resume", nil); w.Code != 403 {
		t.Fatalf("take over without a step-up: %d %s", w.Code, w.Body)
	}
	e.actor.StepUpUntil = time.Now().Add(time.Minute)
	w = e.do("POST", base+"/resume", nil)
	if v := decode[struct{ Sync SyncView }](t, w).Sync; w.Code != 200 || v.Owner == nil || v.Owner.Username != "kim" {
		t.Fatalf("take over: %d %s", w.Code, w.Body)
	}

	// Unfollow: the stack is a normal one again.
	if w := e.do("DELETE", base, nil); w.Code != 204 {
		t.Fatalf("unfollow: %d %s", w.Code, w.Body)
	}
	if c, _ := e.svc.credentialOf(t.Context(), v.ID); c.Secret != "" {
		t.Fatal("unfollowing kept the credential")
	}
	if w := e.do("PUT", "/api/stacks/local/media", map[string]any{"content": good, "revision": 0}); w.Code != 200 {
		t.Fatalf("draft after unfollowing: %d %s", w.Code, w.Body)
	}
	if w := e.do("DELETE", base, nil); w.Code != 404 {
		t.Fatalf("unfollow twice: %d %s", w.Code, w.Body)
	}
}

// Every change to a sync is audited, by name and host, never the credential.
func TestSyncRoutesAudit(t *testing.T) {
	e := newSyncEnv(t)
	base := "/api/stacks/local/media/sync"
	follow := map[string]any{"url": "https://git.lab.example/ops/stacks.git", "branch": "main", "mode": "ask",
		"auth": map[string]any{"kind": "https", "username": "sam", "secret": "FAKE-TOKEN-VALUE"}}
	steps := []struct {
		method, path string
		body         any
		status       int
		action       string
	}{
		{"PUT", base, follow, 201, "settings.stacks.sync.create"},
		{"PUT", base, follow, 200, "settings.stacks.sync.update"},
		{"POST", base + "/resume", nil, 200, "settings.stacks.sync.resume"},
	}
	for _, s := range steps {
		if w := e.do(s.method, s.path, s.body); w.Code != s.status {
			t.Fatalf("%s %s: %d %s", s.method, s.path, w.Code, w.Body)
		}
		ev, ok := lastEvent(t, e.hubEnv, s.action)
		if !ok || ev.Target != "stack:local/media" || strings.Contains(string(ev.Params), "FAKE-TOKEN-VALUE") || strings.Contains(string(ev.Params), "/ops/") {
			t.Fatalf("%s: %+v %s", s.action, ev, ev.Params)
		}
	}
	e.actor = authz.Actor{Kind: authz.KindUser, ID: "u_kim", Name: "kim", Role: auth.RoleAdmin, Session: "s_2", StepUpUntil: time.Now().Add(time.Minute)}
	if w := e.do("PUT", base, follow); w.Code != 200 {
		t.Fatalf("take over: %d %s", w.Code, w.Body)
	}
	if ev, ok := lastEvent(t, e.hubEnv, "settings.stacks.sync.takeover"); !ok || !strings.Contains(string(ev.Params), "u_sam") {
		t.Fatalf("takeover: %+v", ev)
	}
	// A refused step-up is audited too.
	e.actor.StepUpUntil = time.Time{}
	follow["mode"] = "deploy"
	_ = e.do("PUT", base, follow)
	if ev, _ := lastEvent(t, e.hubEnv, "settings.stacks.sync.update"); ev.Result != "refused" {
		t.Fatalf("refused step-up: %+v", ev)
	}
	if w := e.do("DELETE", base, nil); w.Code != 204 {
		t.Fatalf("unfollow: %d", w.Code)
	}
	if _, ok := lastEvent(t, e.hubEnv, "settings.stacks.sync.delete"); !ok {
		t.Fatal("no delete event")
	}
}

// GET /api/stacks/syncs answers every follow in one list: the per-stack
// view plus the node's name, sorted by node name then stack, never a
// credential, and still there while the node is offline.
func TestListSyncs(t *testing.T) {
	e := newSyncEnv(t)
	type list struct {
		Syncs []struct {
			SyncView
			NodeName string `json:"node_name"`
		}
	}
	w := e.do("GET", "/api/stacks/syncs", nil)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"syncs":[]`) {
		t.Fatalf("no syncs: %d %s", w.Code, w.Body)
	}
	follow := map[string]any{"url": remoteURL, "branch": "main", "mode": "ask",
		"auth": map[string]any{"kind": "https", "username": "sam", "secret": "FAKE-TOKEN-VALUE"}}
	if w := e.do("PUT", "/api/stacks/local/media/sync", follow); w.Code != 201 {
		t.Fatalf("follow: %d %s", w.Code, w.Body)
	}
	for _, y := range []*Sync{
		{Node: "mars", Stack: "books"},
		{Node: "local", Stack: "apps"},
	} {
		y.ID, y.URL, y.Branch, y.Path, y.AuthKind, y.Mode, y.PollSeconds, y.State, y.SecretsAllow =
			newID("syn_"), remoteURL, "main", y.Stack+"/compose.yaml", stackproto.AuthNone, ModeAsk, 300, StateActive, []string{}
		if err := e.svc.insertSync(t.Context(), y); err != nil {
			t.Fatal(err)
		}
	}
	e.online = false

	w = e.do("GET", "/api/stacks/syncs", nil)
	if w.Code != 200 || strings.Contains(w.Body.String(), "FAKE-TOKEN-VALUE") {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	got := decode[list](t, w).Syncs
	var order []string
	for _, y := range got {
		order = append(order, y.NodeName+"/"+y.Stack)
	}
	if strings.Join(order, " ") != "jupiter/apps jupiter/media mars/books" {
		t.Fatalf("order %v", order)
	}
	media := got[1]
	if media.Node != "local" || media.Auth.Kind != "https" || media.Auth.Username != "sam" || !media.Auth.SecretSet || media.Owner == nil || media.Owner.Username != "sam" {
		t.Fatalf("media %+v", media)
	}
	// The same fields as the per-stack route.
	one := decode[struct{ Sync SyncView }](t, e.do("GET", "/api/stacks/local/media/sync", nil)).Sync
	if one.ID != media.ID || one.URL != media.URL || one.Path != media.Path || one.Auth != media.Auth || one.Mode != media.Mode || one.State != media.State {
		t.Fatalf("list %+v, per stack %+v", media.SyncView, one)
	}
}

// URLs are compared normalized: the same remote with or without .git, a
// trailing / or the default port. The table is shared with the web's
// normalizeRemote (web/test/stack-git-ux.test.ts), so the two can't drift.
func TestNormalizeURL(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "testdata", "stacks", "remote-urls.json"))
	if err != nil {
		t.Fatal(err)
	}
	var table struct {
		Cases []struct {
			URL        string `json:"url"`
			Normalized string `json:"normalized"`
		} `json:"cases"`
		Different [][2]string `json:"different"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatal(err)
	}
	if len(table.Cases) < 10 || len(table.Different) == 0 {
		t.Fatalf("the table is short: %d cases, %d different", len(table.Cases), len(table.Different))
	}
	for _, c := range table.Cases {
		if got := normalizeURL(c.URL); got != c.Normalized {
			t.Errorf("%q → %q, want %q", c.URL, got, c.Normalized)
		}
	}
	for _, d := range table.Different {
		if normalizeURL(d[0]) == normalizeURL(d[1]) {
			t.Errorf("%q and %q matched", d[0], d[1])
		}
	}
}

// The vault names live outside stacks/, so a compose file can't reference
// them and the stack secrets list never shows them.
func TestSyncVaultNamesOutsideStackSecrets(t *testing.T) {
	for _, n := range []string{syncCredentialName("syn_x"), hookSecretName("whk_x")} {
		if strings.HasPrefix(n, secretPrefix) {
			t.Errorf("%s is in the stack secrets' namespace", n)
		}
	}
	if syncCredentialName("syn_x") != "stacksync/syn_x/credential" || hookSecretName("whk_x") != "stackhook/whk_x" {
		t.Error("vault names changed")
	}
	e := newSyncEnv(t)
	if w := e.do("PUT", "/api/stacks/local/media/sync", map[string]any{"url": remoteURL, "branch": "main",
		"auth": map[string]any{"kind": stackproto.AuthHTTPS, "secret": "FAKE-TOKEN-VALUE"}}); w.Code != 201 {
		t.Fatalf("follow: %d %s", w.Code, w.Body)
	}
	if w := e.do("GET", "/api/stacks/secrets", nil); strings.Contains(w.Body.String(), "stacksync") || strings.Contains(w.Body.String(), "credential") {
		t.Fatalf("secrets list: %s", w.Body)
	}
}
