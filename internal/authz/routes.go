package authz

import (
	"errors"
	"log/slog"
	"net/http"
	"strings"

	"dash.cha.sh/internal/auth"
	"dash.cha.sh/internal/httpx"
	"dash.cha.sh/internal/msg"
)

// Access is what a route needs from the caller.
type Access int

const (
	// Public routes need no session: health, setup, signing in, the web app.
	Public Access = iota
	// SignedIn admits every role, household included.
	SignedIn
	// Viewer admits viewer, operator, admin and owner: everything but household.
	Viewer
	// Operator admits operator, admin and owner.
	Operator
	// Admin admits admin and owner.
	Admin
	// Owner admits the owner only.
	Owner
	// NodeKey routes are for chadash-node, not people: the node proves its
	// pinned Ed25519 key inside the channel and internal/nodes checks it
	// against the registry. Guard passes them through without a session,
	// like public routes, and no person's role ever satisfies one. What a
	// node may do on its host is its own policy file's business.
	NodeKey
	// Signature routes are for machines that sign each request, such as a
	// forge's webhook: the handler verifies the request itself. Guard
	// passes them through without a session, like NodeKey, and no person's
	// role ever satisfies one, so a session gains nothing. Every Signature
	// row is in TestSignatureRoutes' reviewed list.
	Signature
	// AgentToken routes answer agent tokens only (ADR-0017): POST /mcp.
	// Guard admits a Bearer agent token, never a session or a plain API
	// token, and an agent token is refused on every other route. No
	// person's role satisfies one. What the agent may read and propose
	// there is the policy's, per call.
	AgentToken
	// DisplayToken routes answer a display's credential only (wave 33):
	// its cookie, scoped to /api/display, or `Bearer cdd_…`. Guard admits
	// nothing else there, no session and no API token, and a display's
	// credential counts for nothing on any other route. No person's role
	// satisfies one. What the display reads is its one board's.
	DisplayToken
)

func (a Access) String() string {
	switch a {
	case Public:
		return "public"
	case SignedIn:
		return "signed in"
	case Viewer:
		return "viewer+"
	case Operator:
		return "operator+"
	case Admin:
		return "admin+"
	case Owner:
		return "owner"
	case NodeKey:
		return "node key"
	case Signature:
		return "signature"
	case AgentToken:
		return "agent token"
	case DisplayToken:
		return "display"
	}
	return "unknown"
}

// Allows reports whether a signed-in user with role passes a.
func (a Access) Allows(role string) bool {
	r := rank(role)
	switch a {
	case Public:
		return true
	case SignedIn:
		return r >= 0
	case Viewer:
		return r >= rank(auth.RoleViewer)
	case Operator:
		return r >= rank(auth.RoleOperator)
	case Admin:
		return r >= rank(auth.RoleAdmin)
	case Owner:
		return r >= rank(auth.RoleOwner)
	}
	return false // NodeKey, Signature, AgentToken, DisplayToken: never a person
}

func (a Access) refusal() msg.M {
	switch a {
	case Viewer:
		return msg.New("authz.viewer_refused")
	case Operator:
		return msg.New("authz.operator_only")
	case Admin:
		return msg.New("authz.admin_only")
	case Owner:
		return msg.New("authz.owner_only")
	}
	return msg.New("authz.refused")
}

// tokenRefusal is refusal for an API token, which acts as its user.
func (a Access) tokenRefusal() msg.M {
	switch a {
	case Viewer:
		return msg.New("authz.token_viewer_refused")
	case Operator:
		return msg.New("authz.token_operator_only")
	case Admin:
		return msg.New("authz.token_admin_only")
	case Owner:
		return msg.New("authz.token_owner_only")
	}
	return msg.New("authz.token_refused")
}

// Route is one row of the table.
type Route struct {
	// Pattern is exactly as registered with the ServeMux: "GET /api/boards/{id}/layout".
	Pattern string
	Access  Access
	// Optional rows may be missing from a router: mounted only in some
	// builds (dev-login), or added by a wave 7 track that hasn't merged yet.
	// The router test skips them when they're absent.
	Optional bool
	// Token is what an API token needs to call the route, on top of Access
	// (which a token's user must pass too): a read scope such as
	// ScopeGraphRead, or TokenAny when every token may (the action engine
	// then decides per action, or the handler narrows to the token's own).
	// Empty means session only: a token is refused with 403 session_only.
	// Signing in, step-up, passkeys, users, tokens and every setting are
	// session only, so a token can never mint a token or raise itself.
	Token string
	// PublicDemo marks an unsafe route (POST, PUT, PATCH, DELETE) the
	// public demo (CHADASH_DEMO_PUBLIC) still serves: signing a visitor in
	// and out, and the action engine, which there runs only the Demo
	// Home's actions against the simulator. Every other unsafe route is
	// refused there; see DemoRefuses.
	PublicDemo bool
}

// TokenAny marks a route every API token may call (subject to Access).
const TokenAny = "(any token)"

// Routes is every HTTP route the hub serves and who may call it. Guard
// refuses a route that isn't here, and the authz route test fails on one,
// so a new route needs a row before it can answer anyone.
//
// Settings → Security and handing over ownership are the owner's; users,
// integrations, boards edits, import and export, onboarding and the audit
// log are admin+; reads are open to viewers; boards and the realtime socket
// to every signed-in role, household included. Actions (plan, approve,
// tasks) are open to every signed-in role because the engine decides per
// action, through Policy.
var Routes = []Route{
	// Unauthenticated.
	{Pattern: "GET /healthz", Access: Public},
	// Prometheus scrapes, on a listener of their own (server.MetricsHandler,
	// CHADASH_METRICS_LISTEN): no session, an optional bearer token. The
	// hub's own listener doesn't serve it; there it gets the web app, like
	// any unknown path.
	{Pattern: "GET /metrics", Access: Public},
	{Pattern: "GET /api/setup", Access: Public},
	{Pattern: "POST /api/setup", Access: Public},
	{Pattern: "POST /api/auth/login", Access: Public},
	{Pattern: "POST /api/auth/logout", Access: Public, PublicDemo: true},
	{Pattern: "POST /api/auth/passkeys/login/begin", Access: Public},
	{Pattern: "POST /api/auth/passkeys/login/finish", Access: Public},
	{Pattern: "POST /api/auth/dev-login", Access: Public, Optional: true}, // -tags devlogin, loopback only
	{Pattern: "/api/", Access: Public},                                    // the API's 404
	{Pattern: "/", Access: Public},                                        // the web app; first paint checks the session itself
	// The public demo's sign-in: a visitor becomes the fixed demo operator,
	// rate-limited per address. Mounted only with CHADASH_DEMO_PUBLIC.
	{Pattern: "POST /api/auth/demo", Access: Public, Optional: true, PublicDemo: true},
	// Test automation (CHADASH_TEST_AUTOMATION; auth/automation.go): the key in
	// the data directory is the credential. Mounted only while it's on.
	{Pattern: "POST /api/auth/automation", Access: Public, Optional: true},
	{Pattern: "POST /api/auth/automation/step-up", Access: Public, Optional: true},
	// The test clock (CHADASH_TEST_CLOCK; auth/testclock.go): the same key.
	// Mounted only while both are on.
	{Pattern: "GET /api/test/clock", Access: Public, Optional: true},
	{Pattern: "POST /api/test/clock", Access: Public, Optional: true},
	// OIDC sign-in (wave 13): browser redirects to and from the provider.
	// Linking and step-up through them check the session themselves.
	{Pattern: "GET /api/auth/oidc/start", Access: Public},
	{Pattern: "GET /api/auth/oidc/callback", Access: Public},
	// The spec format's JSON Schema: the same for every hub of a version.
	{Pattern: "GET /api/specs/schema/v1beta1.json", Access: Public},
	{Pattern: "GET /api/specs/schema/v1alpha1.json", Access: Public},
	{Pattern: "GET /api/config/schema.json", Access: Public},
	// The API's OpenAPI document (internal/apidoc): generated from this
	// table, the same for every hub of a version. It holds no data.
	{Pattern: "GET /api/openapi.json", Access: Public},
	// Installed specs are the owner's: a spec runs code paths the hub
	// trusts. Installing one and turning its actions on need a step-up
	// (the handlers ask; internal/server's TestStepUpRoutes checks them).
	{Pattern: "GET /api/specs/installed", Access: Owner},
	{Pattern: "POST /api/specs/installed/preview", Access: Owner},
	{Pattern: "POST /api/specs/installed", Access: Owner},
	{Pattern: "DELETE /api/specs/installed/{id}", Access: Owner},
	{Pattern: "PUT /api/specs/installed/{id}/actions", Access: Owner},

	// chadash-node's channel: authenticated by the node's pinned key inside
	// mutual TLS, never by a session (internal/nodes).
	{Pattern: "GET /node", Access: NodeKey},

	// The signed-in user's own account, whatever the role.
	{Pattern: "GET /api/auth/session", Access: SignedIn},
	{Pattern: "GET /api/version", Access: SignedIn, Token: TokenAny},
	{Pattern: "POST /api/auth/passkeys/register/begin", Access: SignedIn},
	{Pattern: "POST /api/auth/passkeys/register/finish", Access: SignedIn},
	{Pattern: "GET /api/auth/passkeys", Access: SignedIn},
	{Pattern: "PATCH /api/auth/passkeys/{id}", Access: SignedIn},
	{Pattern: "DELETE /api/auth/passkeys/{id}", Access: SignedIn},
	{Pattern: "POST /api/auth/step-up/begin", Access: SignedIn},
	{Pattern: "POST /api/auth/step-up", Access: SignedIn},
	// Your own linked sign-ins (wave 13): every role lists and unlinks its
	// own, with a step-up (identities.go).
	{Pattern: "GET /api/auth/identities", Access: SignedIn},
	{Pattern: "DELETE /api/auth/identities/{issuer}/{subject}", Access: SignedIn},
	{Pattern: "POST /api/auth/identities/forward-auth", Access: SignedIn},

	// Boards and live data.
	{Pattern: "GET /api/boards", Access: SignedIn, Token: ScopeGraphRead},
	{Pattern: "GET /api/boards/{id}/layout", Access: SignedIn, Token: ScopeGraphRead},
	{Pattern: "GET /ws", Access: SignedIn},

	// Displays (wave 33): admins make and revoke them; a display reads its
	// one board through its own routes, under /api/display, where its
	// cookie is scoped. The claim takes the secret in its body and checks
	// it itself.
	{Pattern: "GET /api/displays", Access: Admin},
	{Pattern: "POST /api/displays", Access: Admin},
	{Pattern: "PATCH /api/displays/{id}", Access: Admin},
	{Pattern: "DELETE /api/displays/{id}", Access: Admin},
	{Pattern: "POST /api/displays/{id}/link", Access: Admin},
	{Pattern: "POST /api/display/claim", Access: Public},
	{Pattern: "GET /api/display", Access: DisplayToken},
	{Pattern: "GET /api/display/ws", Access: DisplayToken},
	{Pattern: "GET /api/display/icons/{id}", Access: DisplayToken},
	{Pattern: "GET /api/demo", Access: SignedIn, Token: ScopeGraphRead},
	// Demo mode only: the Demo Home's day and boards back to the start. Not
	// in the public demo, which restarts on its own every hour.
	{Pattern: "POST /api/demo/reset", Access: Admin},
	{Pattern: "GET /api/boards/{id}/discovery", Access: Viewer, Token: ScopeGraphRead},
	{Pattern: "PUT /api/boards/{id}/layout", Access: Admin},
	{Pattern: "POST /api/boards/{id}/home", Access: Admin},
	{Pattern: "POST /api/boards/{id}/discovery/dismiss", Access: Admin},
	{Pattern: "POST /api/boards/{id}/discovery/restore", Access: Admin},

	// Icons the hub cached for tiles (internal/icons): boards show them, so
	// every signed-in role. What gets fetched comes from the owner's tiles
	// and instances, never from these requests.
	{Pattern: "GET /api/icons", Access: SignedIn},
	{Pattern: "GET /api/icons/{id}", Access: SignedIn},

	// Actions: the engine authorizes each one (Policy), so the routes only
	// need a session. Added by the action engine track.
	{Pattern: "POST /api/actions/plan", Access: SignedIn, Token: TokenAny, PublicDemo: true},
	{Pattern: "POST /api/plans/{id}/approve", Access: SignedIn, Token: TokenAny, PublicDemo: true},
	{Pattern: "GET /api/tasks/{id}", Access: SignedIn, Token: TokenAny},
	// Cancelling: your own task, or anyone's with tasks.all (the engine asks
	// the policy). Listing what could be planned on a target: filtered by
	// the policy, per action.
	{Pattern: "POST /api/tasks/{id}/cancel", Access: SignedIn, Token: TokenAny, PublicDemo: true},
	{Pattern: "GET /api/actions", Access: SignedIn, Token: TokenAny},

	// Identity across sources: reads for viewers, decisions for admins.
	{Pattern: "GET /api/correlate/links", Access: Viewer, Token: ScopeGraphRead},
	{Pattern: "GET /api/correlate/suggestions", Access: Viewer, Token: ScopeGraphRead},
	{Pattern: "GET /api/correlate/decisions", Access: Viewer, Token: ScopeGraphRead},
	{Pattern: "POST /api/correlate/suggestions/{id}/confirm", Access: Admin},
	{Pattern: "POST /api/correlate/suggestions/{id}/reject", Access: Admin},
	{Pattern: "POST /api/correlate/decisions", Access: Admin},
	{Pattern: "DELETE /api/correlate/decisions/{id}", Access: Admin},

	// Settings → Integrations.
	{Pattern: "GET /api/integrations/catalog", Access: Admin},
	{Pattern: "GET /api/integrations/instances", Access: Admin},
	{Pattern: "POST /api/integrations/instances", Access: Admin},
	{Pattern: "GET /api/integrations/instances/{id}", Access: Admin},
	{Pattern: "PUT /api/integrations/instances/{id}", Access: Admin},
	{Pattern: "DELETE /api/integrations/instances/{id}", Access: Admin},
	{Pattern: "POST /api/integrations/test", Access: Admin},
	{Pattern: "POST /api/integrations/instances/{id}/test", Access: Admin},
	{Pattern: "POST /api/integrations/instances/{id}/refresh", Access: Viewer},
	{Pattern: "GET /api/integrations/instances/{id}/diagnostics", Access: Admin},
	// A camera's latest frame: whoever sees the board sees its cameras.
	{Pattern: "GET /api/integrations/instances/{id}/picture", Access: SignedIn, Token: ScopeGraphRead},
	// A log can hold anything a container prints, secrets included: operators
	// and up, as docker.container.logs is, in a session only.
	{Pattern: "GET /api/integrations/instances/{id}/logs", Access: Operator},
	{Pattern: "POST /api/integrations/authorize/{integration}", Access: Admin},
	{Pattern: "GET /api/integrations/authorize/{integration}/{id}", Access: Admin},

	// Import, export and the first-run wizard (which adds integrations).
	{Pattern: "POST /api/import/detect", Access: Admin},
	{Pattern: "POST /api/import/homepage", Access: Admin},
	{Pattern: "GET /api/import/homepage", Access: Admin},
	{Pattern: "POST /api/import/homarr", Access: Admin},
	{Pattern: "GET /api/import/homarr", Access: Admin},
	{Pattern: "POST /api/import/yaml", Access: Admin},
	{Pattern: "GET /api/import/yaml", Access: Admin},
	{Pattern: "POST /api/import/discovery", Access: Admin},
	{Pattern: "GET /api/import/discovery", Access: Admin},
	{Pattern: "GET /api/imports", Access: Admin},
	{Pattern: "GET /api/imports/{id}", Access: Admin},
	{Pattern: "POST /api/imports/{id}/revert", Access: Admin},
	{Pattern: "GET /api/export", Access: Admin},
	{Pattern: "POST /api/export", Access: Admin},
	{Pattern: "POST /api/import/chadash", Access: Admin},
	{Pattern: "GET /api/onboarding", Access: Admin},
	{Pattern: "PUT /api/onboarding", Access: Admin},
	{Pattern: "POST /api/onboarding/discover", Access: Admin},
	{Pattern: "POST /api/discover", Access: Admin},
	{Pattern: "GET /api/discover/dismissed", Access: Admin},
	{Pattern: "POST /api/discover/dismiss", Access: Admin},
	{Pattern: "POST /api/discover/restore", Access: Admin},

	// Settings → Security: the posture is shown to viewers; changing it, and
	// the step-up rule, is the owner's.
	{Pattern: "GET /api/settings/security", Access: Viewer},
	// Settings → Retention: the recording level, what history.db holds, clearing it.
	{Pattern: "GET /api/settings/history", Access: Admin},
	{Pattern: "PUT /api/settings/history", Access: Admin},
	{Pattern: "POST /api/settings/history/clear", Access: Admin},
	{Pattern: "PUT /api/settings/security", Access: Owner},
	// Settings → Sign-in (wave 13): OIDC, forward-auth and the
	// group mappings are the owner's; changing them needs a step-up.
	{Pattern: "GET /api/settings/sign-in", Access: Owner},
	{Pattern: "PUT /api/settings/sign-in", Access: Owner},
	{Pattern: "POST /api/settings/sign-in/test", Access: Owner},
	// Settings → Security → Agents (v0.4): the switch minting an agent
	// token needs. The owner's, session only, like every setting.
	{Pattern: "GET /api/settings/agents", Access: Owner},
	{Pattern: "PUT /api/settings/agents", Access: Owner},
	// Settings → Integrations → Dozzle (v0.4): the address a container's
	// sheet links its logs at. Every role that opens a container reads it;
	// setting it is admin+, like the integrations.
	{Pattern: "GET /api/settings/dozzle", Access: Viewer},
	{Pattern: "PUT /api/settings/dozzle", Access: Admin},
	// The MCP endpoint (wave 29, internal/mcp): agent tokens only, and only
	// while Agents is on (the handler answers 404 otherwise). An agent
	// reads and proposes there; it can call nothing else.
	{Pattern: "POST /mcp", Access: AgentToken},
	// Its other methods answer 405 to anyone: no stream, no session.
	{Pattern: "/mcp", Access: Public},

	// Settings → Users. An admin manages everyone but the owner (users.go);
	// handing over ownership is the owner's, and T3.
	{Pattern: "GET /api/users", Access: Admin},
	{Pattern: "POST /api/users", Access: Admin},
	{Pattern: "PUT /api/users/{id}", Access: Admin},
	{Pattern: "POST /api/users/{id}/transfer-ownership", Access: Owner},
	// Someone's linked sign-ins, read only, for support (wave 13).
	{Pattern: "GET /api/users/{id}/identities", Access: Admin},
	// Addresses banned after too many wrong passwords (Settings → Users).
	{Pattern: "GET /api/bans", Access: Admin},
	{Pattern: "DELETE /api/bans/{ip}", Access: Admin},

	// Nodes: the list is admin+, and so is revoking one (audited as
	// nodes.revoke) and regenerating the pairing secret (audited as
	// nodes.pairing.regenerate; the secret stays in the pairing file).
	{Pattern: "GET /api/nodes", Access: Admin},
	{Pattern: "POST /api/nodes/{id}/revoke", Access: Admin},
	{Pattern: "POST /api/nodes/pairing/regenerate", Access: Admin},
	// Remote nodes (wave 14a): join tokens are admin+ (audited as
	// nodes.token.create and nodes.token.revoke; the secret is shown once
	// and never stored). Approving a pending node is admin+ with a step-up
	// (T3, nodes.approve): the hub sends an approved node stack secrets.
	// Rejecting one is the revoke above.
	{Pattern: "GET /api/nodes/tokens", Access: Admin},
	{Pattern: "POST /api/nodes/tokens", Access: Admin},
	{Pattern: "DELETE /api/nodes/tokens/{id}", Access: Admin},
	{Pattern: "POST /api/nodes/{id}/approve", Access: Admin},
	// Settings → Stacks (track 9B). The list (names and status) is a read,
	// for viewers; a stack's files, history and drafts are admin+, because
	// compose files (adopted ones especially) often hold credentials in
	// plain text, and stacks are Settings in the Roles table. Deploying,
	// rolling back and adopting are actions, admin+ by authz.Decide.
	{Pattern: "GET /api/stacks", Access: Viewer, Token: ScopeGraphRead},
	{Pattern: "GET /api/stacks/secrets", Access: Admin},
	{Pattern: "PUT /api/stacks/secrets", Access: Admin},
	{Pattern: "PUT /api/stacks/secrets/{name}", Access: Admin},
	{Pattern: "DELETE /api/stacks/secrets/{name}", Access: Admin},
	{Pattern: "GET /api/stacks/{node}/{stack}", Access: Admin},
	// Its containers' logs, followed: operators and up, as a container's log is.
	{Pattern: "GET /api/stacks/{node}/{stack}/logs", Access: Operator},
	{Pattern: "PUT /api/stacks/{node}/{stack}", Access: Admin},
	{Pattern: "DELETE /api/stacks/{node}/{stack}/draft", Access: Admin},
	{Pattern: "POST /api/stacks/{node}/{stack}/validate", Access: Admin},
	// Git sync and deploy webhooks (wave 12). Following git, the hooks and
	// their secrets are stack settings, admin+; turning on deploy on push,
	// changing a sync's remote, taking one over and, while it deploys on
	// push, changing its branch, path, credential or allowed secrets also
	// need a step-up, which the handlers ask for (stacks.Service.stepUp;
	// internal/server's TestStepUpRoutes checks them). The webhook
	// itself answers to its hook's signature, never a session.
	{Pattern: "GET /api/stacks/syncs", Access: Admin},
	{Pattern: "GET /api/stacks/{node}/{stack}/sync", Access: Admin},
	{Pattern: "PUT /api/stacks/{node}/{stack}/sync", Access: Admin},
	{Pattern: "DELETE /api/stacks/{node}/{stack}/sync", Access: Admin},
	{Pattern: "POST /api/stacks/{node}/{stack}/sync/check", Access: Admin},
	{Pattern: "POST /api/stacks/{node}/{stack}/sync/now", Access: Admin},
	{Pattern: "POST /api/stacks/{node}/{stack}/sync/resume", Access: Admin},
	{Pattern: "GET /api/stacks/hooks", Access: Admin},
	{Pattern: "POST /api/stacks/hooks", Access: Admin},
	{Pattern: "POST /api/stacks/hooks/{id}/rotate", Access: Admin},
	{Pattern: "DELETE /api/stacks/hooks/{id}", Access: Admin},
	{Pattern: "POST /api/hooks/{id}", Access: Signature},
	// PVE's notifications (wave 28, decision 11): the webhook answers to a
	// per-instance secret in a header, never a session, and only makes that
	// Proxmox instance sync now. The secret is the instance's, so admin+;
	// it's shown once when it's made or rotated.
	{Pattern: "POST /api/hooks/pve/{instance}", Access: Signature},
	{Pattern: "GET /api/integrations/instances/{id}/pve-hook", Access: Admin},
	{Pattern: "POST /api/integrations/instances/{id}/pve-hook", Access: Admin},
	{Pattern: "DELETE /api/integrations/instances/{id}/pve-hook", Access: Admin},
	// The Update Center (wave 22). Reading is viewer+; Check now and holds
	// are operator+, like the T2 update they put off. Updating one is an
	// action.
	{Pattern: "GET /api/updates", Access: Viewer},
	{Pattern: "POST /api/updates/check", Access: Operator},
	{Pattern: "POST /api/updates/{resource}/hold", Access: Operator},
	{Pattern: "DELETE /api/updates/{resource}/hold", Access: Operator},
	// Try again: offer a digest an update rolled back from (wave 31).
	// Operator+, like releasing a hold: it lets the T2 update be asked for.
	{Pattern: "DELETE /api/updates/{resource}/rejected", Access: Operator},
	// Rollouts, release notes and maintenance windows (wave 26). Reading
	// them is viewer+, like the list. A rollout itself is the
	// updates.rollout action; previewing its plan changes nothing, and
	// cancelling one (before it starts, or before its next step while it
	// runs) is operator+, like starting one.
	// Release notes call GitHub, so turning them on is a setting (admin+).
	// Windows decide when incidents don't notify, so they're settings too.
	{Pattern: "GET /api/updates/{resource}/notes", Access: Viewer},
	{Pattern: "GET /api/updates/settings", Access: Viewer},
	{Pattern: "PUT /api/updates/settings", Access: Admin},
	{Pattern: "POST /api/updates/rollouts/preview", Access: Operator},
	{Pattern: "GET /api/updates/rollouts", Access: Viewer},
	{Pattern: "POST /api/updates/rollouts/{id}/cancel", Access: Operator},
	{Pattern: "GET /api/windows", Access: Viewer},
	{Pattern: "POST /api/windows", Access: Admin},
	{Pattern: "PUT /api/windows/{id}", Access: Admin},
	{Pattern: "DELETE /api/windows/{id}", Access: Admin},
	// Fleet stacks (wave 14). Previewing a move reads a compose file
	// (credentials in plain text, often) and saves nothing; the move itself
	// is the stack.move action. A node's self-update status is admin+, like
	// the nodes list; the update itself is chadash.update (T3, step-up).
	{Pattern: "POST /api/stacks/{node}/{stack}/move/preview", Access: Admin},
	{Pattern: "GET /api/nodes/{id}/self-update", Access: Admin},

	// Settings → Notifications (track 10A): channels, rules and the
	// delivery log are admin+ (notifications are Settings in the Roles
	// table). The VAPID key and your own devices' push subscriptions are
	// every signed-in role's: notify scopes them to the caller.
	{Pattern: "GET /api/notify/channels", Access: Admin},
	{Pattern: "POST /api/notify/channels", Access: Admin},
	{Pattern: "PUT /api/notify/channels/{id}", Access: Admin},
	{Pattern: "DELETE /api/notify/channels/{id}", Access: Admin},
	{Pattern: "POST /api/notify/channels/{id}/test", Access: Admin},
	{Pattern: "GET /api/notify/rules", Access: Admin},
	{Pattern: "PUT /api/notify/rules/{id}", Access: Admin},
	{Pattern: "GET /api/notify/deliveries", Access: Admin},
	// The morning digest (wave 28): its time and "all quiet", beside the
	// rules (its rule, "digest", routes it and turns it on).
	{Pattern: "GET /api/notify/digest", Access: Admin},
	{Pattern: "PUT /api/notify/digest", Access: Admin},
	{Pattern: "GET /api/notify/push/key", Access: SignedIn},
	{Pattern: "GET /api/notify/push/subscriptions", Access: SignedIn},
	{Pattern: "POST /api/notify/push/subscriptions", Access: SignedIn},
	{Pattern: "DELETE /api/notify/push/subscriptions/{id}", Access: SignedIn},
	{Pattern: "POST /api/notify/push/unsubscribe", Access: SignedIn},
	// Reads for scripts: the Home Graph and the Inbox as the caller's role
	// sees them over realtime (household gets its projection). Sessions can
	// call them too; the web app uses the socket.
	{Pattern: "GET /api/graph", Access: SignedIn, Token: ScopeGraphRead},
	{Pattern: "GET /api/inbox", Access: SignedIn, Token: ScopeInboxRead},
	// The home at a glance, for Home Assistant's integration (W4).
	{Pattern: "GET /api/summary", Access: SignedIn, Token: ScopeInboxRead},
	// Acknowledging an incident (wave 31): operator and up, in a session,
	// audited. Never a token or an agent (internal/incidents/http.go).
	{Pattern: "POST /api/inbox/{id}/acknowledge", Access: Operator},
	{Pattern: "DELETE /api/inbox/{id}/acknowledge", Access: Operator},
	// Cause hints, as the causes topic: household's only for what its
	// graph shows (server/reads.go).
	{Pattern: "GET /api/causes", Access: SignedIn, Token: ScopeGraphRead},
	// Backup coverage (wave 27), as the backups topic: household's only
	// what its boards show (server.BackupsView). Objectives are admin+,
	// session only, audited.
	{Pattern: "GET /api/backups", Access: SignedIn, Token: ScopeGraphRead},
	{Pattern: "PUT /api/backups/objectives/{resource}", Access: Admin},
	{Pattern: "DELETE /api/backups/objectives/{resource}", Access: Admin},
	// Metrics history, as the metrics topic: household reads the series of
	// what its graph shows (server/history.go).
	{Pattern: "GET /api/history", Access: SignedIn, Token: ScopeGraphRead},
	{Pattern: "GET /api/history/states", Access: SignedIn, Token: ScopeGraphRead},
	{Pattern: "GET /api/history/pulse", Access: SignedIn, Token: ScopeGraphRead},
	// The timeline (wave 28): incidents, actions, health and maintenance
	// windows on one axis. Household gets its inbox's projection, the
	// health of what its graph shows and only its own actions
	// (server/timeline.go).
	{Pattern: "GET /api/timeline", Access: SignedIn, Token: ScopeInboxRead},

	// Settings → API tokens: every role manages its own; admins and the
	// owner see and revoke everyone's (tokens.go). Session only: a token
	// can't mint, list or revoke tokens.
	{Pattern: "GET /api/tokens", Access: SignedIn},
	{Pattern: "POST /api/tokens", Access: SignedIn},
	{Pattern: "DELETE /api/tokens/{id}", Access: SignedIn},
	{Pattern: "GET /api/tokens/scopes", Access: SignedIn},

	// Plans waiting for a person (a token's T2 plans). The list and the
	// decisions are an approver's, in a session (the engine asks the policy:
	// admin+, a step-up from T2); one approval is readable by the token that
	// asked, so it can poll, and by approvers.
	{Pattern: "GET /api/approvals", Access: Admin},
	{Pattern: "GET /api/approvals/{id}", Access: SignedIn, Token: TokenAny},
	{Pattern: "POST /api/approvals/{id}/approve", Access: Admin},
	{Pattern: "POST /api/approvals/{id}/deny", Access: Admin},

	// Settings → Audit log. Added by the audit track.
	{Pattern: "GET /api/audit", Access: Admin, Token: ScopeAuditRead},
	{Pattern: "GET /api/audit/export", Access: Admin, Token: ScopeAuditRead},
	{Pattern: "GET /api/audit/verify", Access: Admin, Token: ScopeAuditRead},
}

var routeIndex = func() map[string]Route {
	m := make(map[string]Route, len(Routes))
	for _, r := range Routes {
		if _, dup := m[r.Pattern]; dup {
			panic("authz: route listed twice: " + r.Pattern)
		}
		m[r.Pattern] = r
	}
	return m
}()

// Lookup returns the row for a ServeMux pattern.
func Lookup(pattern string) (Route, bool) {
	r, ok := routeIndex[pattern]
	return r, ok
}

// Guard authorizes every request to mux by the route it matches, then serves
// it: public, node-key and signature routes as they are, the rest behind a session (auth.Require,
// which attaches the identity handlers read) and the row's role. A route
// with no row is refused with 500 and an error in the log, so a forgotten
// row fails closed and loudly. Requests mux would answer with 404 or 405
// itself pass straight through.
//
// A request carrying an API token (Authorization: Bearer cdt_…) is
// authenticated by that token alone, whatever cookie came with it: only on
// /api/ routes, and only on rows whose Token admits it (TokenRoute), as the
// token's user narrowed to its scopes. Bad tokens are answered 401 and
// rate-limited per client (auth.RequireToken). A token is a credential the
// browser never sends by itself, so token requests need no CSRF defence.
//
// Guard sits inside the cross-origin protection, so CSRF checks run first.
func Guard(mux *http.ServeMux, a *auth.Service, log *slog.Logger) http.Handler {
	return GuardWith(mux, a, log, GuardOptions{})
}

// GuardOptions change what Guard admits for the whole hub.
type GuardOptions struct {
	// PublicDemo refuses every request DemoRefuses names, before any
	// session or token is looked at, with 403 demo_read_only and a
	// sentence. It's the one place the public demo (CHADASH_DEMO_PUBLIC)
	// is enforced.
	PublicDemo bool
}

// GuardWith is Guard with options.
func GuardWith(mux *http.ServeMux, a *auth.Service, log *slog.Logger, opts GuardOptions) http.Handler {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, pattern := mux.Handler(r)
		if pattern == "" {
			mux.ServeHTTP(w, r)
			return
		}
		route, ok := Lookup(pattern)
		if !ok {
			log.Error("authz: route has no row in internal/authz/routes.go; refusing", "pattern", pattern)
			httpx.Say(w, http.StatusInternalServerError, "no_authz_rule", msg.New("authz.no_rule"))
			return
		}
		if opts.PublicDemo && DemoRefuses(route, r.Method) {
			httpx.Say(w, http.StatusForbidden, "demo_read_only", msg.New("demo.read_only"))
			return
		}
		if route.Access == Public || route.Access == NodeKey || route.Access == Signature {
			// A node authenticates in the channel, by key; a signed request
			// in its handler. A cookie or bearer token counts for nothing.
			mux.ServeHTTP(w, r)
			return
		}
		if route.Access == AgentToken {
			agentRoute(mux, a, w, r)
			return
		}
		if route.Access == DisplayToken {
			// A display's credential, and nothing else: auth.RequireDisplay
			// reads no session cookie and no API token.
			a.RequireDisplay(mux).ServeHTTP(w, r)
			return
		}
		if _, ok := auth.BearerToken(r); ok {
			// An API token: it alone is the credential, whatever cookie
			// came with it, and only on /api/ routes.
			if !strings.HasPrefix(r.URL.Path, "/api/") {
				httpx.Say(w, http.StatusUnauthorized, "unauthenticated", msg.New("authz.token_api_only"))
				return
			}
			a.RequireToken(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				id, _ := auth.FromContext(r.Context())
				if id.Token.Kind == auth.KindAgent {
					// An agent reads and proposes through MCP, and nowhere else.
					httpx.Say(w, http.StatusForbidden, "agent_mcp_only", msg.New("agents.mcp_only"))
					return
				}
				if err := TokenRoute(route, id.User.Role, id.Token.Scopes); err != nil {
					code := "forbidden"
					if errors.Is(err, ErrSessionOnly) {
						code = "session_only"
					}
					sayErr(w, http.StatusForbidden, code, err)
					return
				}
				mux.ServeHTTP(w, r)
			})).ServeHTTP(w, r)
			return
		}
		a.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id, _ := auth.FromContext(r.Context())
			if !route.Access.Allows(id.User.Role) {
				httpx.Say(w, http.StatusForbidden, "forbidden", route.Access.refusal())
				return
			}
			mux.ServeHTTP(w, r)
		})).ServeHTTP(w, r)
	})
}

// DemoRefuses reports whether the public demo refuses a request with
// method to route. Everything a visitor could change outside the simulator
// is refused, whatever their role: the node and webhook channels (the demo
// has no nodes or forges), every admin and owner route (integrations,
// imports, specs, nodes and join tokens, users, settings, stacks and git
// sync, notification channels, export, the audit log), and every unsafe
// method on any other route unless its row is marked PublicDemo (signing
// in and out, and the action engine, which runs only the Demo Home's
// actions). So API tokens, passkeys, step-up, holds, push subscriptions,
// first-run setup and password sign-in are refused too. Reads below admin
// stay open.
func DemoRefuses(route Route, method string) bool {
	switch {
	case route.Access == NodeKey || route.Access == Signature:
		return true
	case route.Access == Admin || route.Access == Owner:
		return true
	case method == http.MethodGet || method == http.MethodHead || method == http.MethodOptions:
		return false
	}
	return !route.PublicDemo
}

// agentRoute serves an AgentToken route: a Bearer agent token, never a
// session (403) or a plain API token (403 agent_token_only); no credential
// at all is 401. Off /api/ too: the MCP endpoint is /mcp.
func agentRoute(mux *http.ServeMux, a *auth.Service, w http.ResponseWriter, r *http.Request) {
	if _, ok := auth.BearerToken(r); !ok {
		a.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			httpx.Say(w, http.StatusForbidden, "forbidden", msg.New("agents.token_only"))
		})).ServeHTTP(w, r)
		return
	}
	a.RequireToken(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, _ := auth.FromContext(r.Context())
		if id.Token.Kind != auth.KindAgent {
			httpx.Say(w, http.StatusForbidden, "agent_token_only", msg.New("agents.not_agent_token"))
			return
		}
		mux.ServeHTTP(w, r)
	})).ServeHTTP(w, r)
}

// TokenRoute decides whether an API token whose user has role and whose
// scopes are scopes may call route: nil, or a *Refusal unwrapping to
// ErrSessionOnly (the route never takes a token) or ErrForbidden (the role
// or the scopes don't reach it).
func TokenRoute(route Route, role string, scopes []string) error {
	switch {
	case route.Access == Public:
		return nil
	case route.Token == "" || route.Access == NodeKey || route.Access == Signature || route.Access == AgentToken || route.Access == DisplayToken:
		return refuse(ErrSessionOnly, msg.New("authz.session_only"))
	case !route.Access.Allows(role):
		return forbid(route.Access.tokenRefusal())
	case route.Token == TokenAny:
		return nil
	}
	sc, err := ParseScope(route.Token)
	if err != nil || !covered(scopes, sc, "") {
		return forbid(msg.New("authz.token_scope_missing", "scope", route.Token))
	}
	return nil
}

// TokenActor is the actor an API token's identity acts as: kind token (or
// agent, for an agent token), the token's ID, named after the token and its
// user ("backup script (sam)"), with the user's current role. It can't step
// up.
func TokenActor(id auth.Identity) Actor {
	kind, via := KindToken, "api"
	if id.Token.Kind == auth.KindAgent {
		kind, via = KindAgent, "mcp"
	}
	return Actor{
		Kind:     kind,
		ID:       id.Token.ID,
		Name:     TokenActorName(id.Token.Name, id.User.Username),
		Role:     id.User.Role,
		Via:      via,
		IP:       id.IP,
		User:     id.User.ID,
		UserName: id.User.Username,
	}
}

// TokenActorName names a token's actor in the audit log and the Inbox.
func TokenActorName(token, user string) string { return token + " (" + user + ")" }

// ActorFrom is the actor behind a request that passed Guard (or
// auth.Require): the signed-in user, their session and its step-up grant,
// or the API token and the user it acts for (TokenActor). The action engine
// and the audit log read it.
func ActorFrom(r *http.Request) (Actor, bool) {
	id, ok := auth.FromContext(r.Context())
	if !ok {
		return Actor{}, false
	}
	if id.Token != nil {
		return TokenActor(id), true
	}
	return Actor{
		Kind:        KindUser,
		ID:          id.User.ID,
		Name:        id.User.Username,
		Role:        id.User.Role,
		Via:         "web",
		Session:     id.Session.ID,
		IP:          id.IP,
		StepUpUntil: id.Session.StepUpUntil,
	}, true
}
