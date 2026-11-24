// Package config loads hub settings from CHADASH_* environment variables and
// command-line flags. Precedence is flag > env > built-in default, which is
// implemented by using the env value as each flag's default.
//
// Nothing is required: `docker compose up -d` with no environment works.
package config

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultListen  = ":3696"
	DefaultDataDir = "/data"

	// keyFileName is where the vault key lives when CHADASH_SECRET_KEY_FILE is unset.
	keyFileName     = "secret.key"
	dbFileName      = "chadash.db"
	historyFileName = "history.db"
)

// Config is the validated hub configuration.
type Config struct {
	Listen  string // host:port to listen on
	DataDir string // the one persistent volume: SQLite, vault key, layout history

	// SecretKeyFile is an explicit vault key path. Empty means <DataDir>/secret.key,
	// generated on first boot.
	SecretKeyFile string

	LogLevel  slog.Level
	LogFormat string // "text" or "json"

	// TrustedProxies are the reverse proxies whose X-Forwarded-For and
	// X-Forwarded-Proto headers are believed. Empty means none are.
	TrustedProxies []netip.Prefix

	// AllowedOrigins are extra browser origins (scheme://host[:port]) accepted for
	// state-changing requests and WebSockets, for proxies that rewrite Host.
	// Same-origin requests are always allowed. PublicURL is always among them.
	AllowedOrigins []string

	// PublicURL is the address people open Cha Dash at, as scheme://host[:port]
	// (CHADASH_PUBLIC_URL). Passkeys take their relying party ID and origin from
	// it. Empty means unknown: passkeys then work only on localhost.
	PublicURL string

	// Demo runs the Demo Home simulator in place of a real home.
	Demo bool
	// DemoWallClock makes the simulated clock the real one
	// (CHADASH_DEMO_AT=now). Otherwise the demo starts at DemoAt, a time of
	// day on the simulator's own day, and runs in real time from there.
	// DemoLocal (CHADASH_DEMO_AT=local, the default) starts at
	// DefaultDemoAt and shows it as the hub's local time and date.
	DemoWallClock bool
	DemoLocal     bool
	DemoAt        time.Duration
	DemoSeed      int64
	// DemoPublic hosts the demo for anyone (CHADASH_DEMO_PUBLIC): visitors
	// are signed in as a fixed operator, only the Demo Home's actions run,
	// nothing else can be changed, and the simulator restarts every hour.
	// The hub refuses it unless Demo is on.
	DemoPublic bool
	// TestAutomation lowers the step-up for automated tests
	// (CHADASH_TEST_AUTOMATION; internal/auth/automation.go): a key in the
	// data directory signs in as the owner, already stepped up. Never on a
	// hub that holds anything real; refused with DemoPublic.
	TestAutomation bool
	// TestClock makes the hub's clock movable (CHADASH_TEST_CLOCK;
	// internal/clock): POST /api/test/clock with the automation key moves
	// it forward. Only with TestAutomation.
	TestClock bool

	// NodePairingFile turns on local pairing for chadash-node: the hub
	// writes a pairing token there on first run (a volume shared with the
	// node in deploy/compose.yaml). Empty: off, and only nodes the registry
	// already knows may connect.
	NodePairingFile string
	// NodePairingFrom are the client addresses a node may pair from
	// (CHADASH_NODE_PAIRING_FROM, comma-separated CIDRs). Nil: private,
	// loopback, link-local and CGNAT ranges (nodes.DefaultPairingFrom);
	// "any" allows every address.
	NodePairingFrom []netip.Prefix

	// History is how much metrics history the hub keeps (ADR-0031):
	// "off", "standard" (the default) or "long-term".
	History string
	// HistoryDir holds history.db (CHADASH_HISTORY_DIR). Empty: DataDir.
	// It can move to an SSD when DataDir is on an SD card or a slow share.
	HistoryDir string

	// MetricsListen is where /metrics (Prometheus) listens, on a listener
	// of its own (CHADASH_METRICS_LISTEN). Empty: off.
	MetricsListen string
	// MetricsToken, when set, is the bearer token a scrape must send
	// (CHADASH_METRICS_TOKEN, from the environment only, so it stays out
	// of the process list).
	MetricsToken string
}

// DefaultDemoAt is when the demo day starts: 14:05, the moment every
// incident of the default script is open (sim.DefaultAllOpen).
const DefaultDemoAt = 14*time.Hour + 5*time.Minute

// KeyFile returns the vault key path and whether the operator set it explicitly.
// The vault only auto-generates a key at the default path.
func (c Config) KeyFile() (path string, explicit bool) {
	if c.SecretKeyFile != "" {
		return c.SecretKeyFile, true
	}
	return filepath.Join(c.DataDir, keyFileName), false
}

// DBPath is the SQLite database file inside the data directory.
func (c Config) DBPath() string { return filepath.Join(c.DataDir, dbFileName) }

// HistoryPath is history.db, in HistoryDir or else the data directory.
func (c Config) HistoryPath() string {
	if c.HistoryDir != "" {
		return filepath.Join(c.HistoryDir, historyFileName)
	}
	return filepath.Join(c.DataDir, historyFileName)
}

// Logger builds the process logger described by the config.
func (c Config) Logger(w io.Writer) *slog.Logger {
	opts := &slog.HandlerOptions{Level: c.LogLevel}
	if c.LogFormat == "json" {
		return slog.New(slog.NewJSONHandler(w, opts))
	}
	return slog.New(slog.NewTextHandler(w, opts))
}

// Loader binds the shared flags to a FlagSet. Call Config after fs.Parse.
type Loader struct {
	listen, dataDir, keyFile, level, format, proxies, origins string
	publicURL                                                 string
	nodePairing, nodePairingFrom                              string
	history, historyDir                                       string
	metricsListen, metricsToken                               string
	demo, demoPublic, testAutomation, testClock               bool
	demoAt, demoSeed                                          string
	envErrs                                                   []error // env values a flag default can't hold
}

// Bind registers the config flags on fs, defaulting each from the environment.
func Bind(fs *flag.FlagSet, getenv func(string) string) *Loader {
	env := func(key, def string) string {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			return v
		}
		return def
	}
	l := &Loader{}
	fs.StringVar(&l.listen, "listen", env("CHADASH_LISTEN", DefaultListen), "address to listen on (env CHADASH_LISTEN)")
	fs.StringVar(&l.dataDir, "data-dir", env("CHADASH_DATA_DIR", DefaultDataDir), "data directory (env CHADASH_DATA_DIR)")
	fs.StringVar(&l.keyFile, "secret-key-file", env("CHADASH_SECRET_KEY_FILE", ""), "vault key file; default <data-dir>/secret.key, generated on first boot (env CHADASH_SECRET_KEY_FILE)")
	fs.StringVar(&l.level, "log-level", env("CHADASH_LOG_LEVEL", "info"), "debug, info, warn or error (env CHADASH_LOG_LEVEL)")
	fs.StringVar(&l.format, "log-format", env("CHADASH_LOG_FORMAT", "text"), "text or json (env CHADASH_LOG_FORMAT)")
	fs.StringVar(&l.proxies, "trusted-proxies", env("CHADASH_TRUSTED_PROXIES", ""), "comma-separated proxy IPs/CIDRs whose X-Forwarded-* headers are trusted (env CHADASH_TRUSTED_PROXIES)")
	fs.StringVar(&l.origins, "allowed-origins", env("CHADASH_ALLOWED_ORIGINS", ""), "comma-separated extra origins, e.g. https://dash.example.com (env CHADASH_ALLOWED_ORIGINS)")
	fs.StringVar(&l.publicURL, "public-url", env("CHADASH_PUBLIC_URL", ""), "the address you open Cha Dash at, e.g. https://dash.example.com; passkeys need it, over HTTPS (env CHADASH_PUBLIC_URL)")
	fs.StringVar(&l.nodePairing, "node-pairing-file", env("CHADASH_NODE_PAIRING_FILE", ""), "where to write the local node's pairing token, in a volume shared with chadash-node; empty turns pairing off (env CHADASH_NODE_PAIRING_FILE)")
	fs.StringVar(&l.nodePairingFrom, "node-pairing-from", env("CHADASH_NODE_PAIRING_FROM", ""), "comma-separated CIDRs a node may pair from, or any; default private and loopback ranges (env CHADASH_NODE_PAIRING_FROM)")

	demo := false
	if v := env("CHADASH_DEMO", ""); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			l.envErrs = append(l.envErrs, fmt.Errorf("CHADASH_DEMO %q: want 1, true, 0 or false", v))
		}
		demo = b
	}
	fs.BoolVar(&l.demo, "demo", demo, "run the Demo Home simulator instead of a real home (env CHADASH_DEMO)")
	demoPublic := false
	if v := env("CHADASH_DEMO_PUBLIC", ""); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			l.envErrs = append(l.envErrs, fmt.Errorf("CHADASH_DEMO_PUBLIC %q: want 1, true, 0 or false", v))
		}
		demoPublic = b
	}
	testAutomation := false
	if v := env("CHADASH_TEST_AUTOMATION", ""); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			l.envErrs = append(l.envErrs, fmt.Errorf("CHADASH_TEST_AUTOMATION %q: want 1, true, 0 or false", v))
		}
		testAutomation = b
	}
	testClock := false
	if v := env("CHADASH_TEST_CLOCK", ""); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			l.envErrs = append(l.envErrs, fmt.Errorf("CHADASH_TEST_CLOCK %q: want 1, true, 0 or false", v))
		}
		testClock = b
	}
	fs.BoolVar(&l.testClock, "test-clock", testClock, "for automated tests only: the automation key can move the hub's clock forward (POST /api/test/clock); needs --test-automation (env CHADASH_TEST_CLOCK)")
	fs.BoolVar(&l.testAutomation, "test-automation", testAutomation, "for automated tests only: a key written to the data dir signs in as the owner and steps up without a passkey; never on a hub that holds anything real (env CHADASH_TEST_AUTOMATION)")
	fs.BoolVar(&l.demoPublic, "demo-public", demoPublic, "host the demo for anyone: visitors are signed in as an operator and can change nothing but the simulator; needs --demo (env CHADASH_DEMO_PUBLIC)")
	fs.StringVar(&l.demoAt, "demo-at", env("CHADASH_DEMO_AT", "local"), "demo clock: local (start at 14:05, shown as the local time), a time of day (HH:MM[:SS], UTC) on the demo's day, or now to follow the real clock in UTC (env CHADASH_DEMO_AT)")
	fs.StringVar(&l.demoSeed, "demo-seed", env("CHADASH_DEMO_SEED", "1"), "demo simulator seed (env CHADASH_DEMO_SEED)")
	fs.StringVar(&l.history, "history", env("CHADASH_HISTORY", "standard"), "metrics history to keep: off, standard (48 hours by the minute, 14 days by the quarter hour) or long-term (also hourly for a year, daily forever); Settings → Retention wins, except over off (env CHADASH_HISTORY)")
	fs.StringVar(&l.historyDir, "history-dir", env("CHADASH_HISTORY_DIR", ""), "directory for history.db; default the data dir (env CHADASH_HISTORY_DIR)")
	fs.StringVar(&l.metricsListen, "metrics-listen", env("CHADASH_METRICS_LISTEN", ""), "address for /metrics (Prometheus) on a listener of its own, e.g. 127.0.0.1:3697; empty turns it off (env CHADASH_METRICS_LISTEN)")
	l.metricsToken = env("CHADASH_METRICS_TOKEN", "")
	return l
}

// Config validates the parsed values.
func (l *Loader) Config() (Config, error) {
	errs := append([]error(nil), l.envErrs...)
	c := Config{
		Listen:        l.listen,
		DataDir:       filepath.Clean(l.dataDir),
		SecretKeyFile: l.keyFile,
		LogFormat:     strings.ToLower(l.format),
		Demo:          l.demo,
		DemoPublic:    l.demoPublic,

		TestAutomation: l.testAutomation,
		TestClock:      l.testClock,
	}
	if c.TestAutomation && c.DemoPublic {
		errs = append(errs, errors.New("CHADASH_TEST_AUTOMATION and CHADASH_DEMO_PUBLIC can't both be on: a public hub must never take an owner's key"))
	}
	if c.TestClock && !c.TestAutomation {
		errs = append(errs, errors.New("CHADASH_TEST_CLOCK needs test automation: set CHADASH_TEST_AUTOMATION=true too. Only a test hub's clock may move"))
	}
	if c.DemoPublic && !c.Demo {
		errs = append(errs, errors.New("CHADASH_DEMO_PUBLIC needs demo mode: set CHADASH_DEMO=true too. A public hub must never show a real home"))
	}
	switch c.History = strings.ToLower(strings.TrimSpace(l.history)); c.History {
	case "off", "standard", "long-term":
	default:
		errs = append(errs, fmt.Errorf("history %q: want off, standard or long-term", l.history))
	}
	if d := strings.TrimSpace(l.historyDir); d != "" {
		if !filepath.IsAbs(d) {
			errs = append(errs, fmt.Errorf("history dir %q: want an absolute path", d))
		} else {
			c.HistoryDir = filepath.Clean(d)
		}
	}
	if m := strings.TrimSpace(l.metricsListen); m != "" {
		if err := checkListen(m); err != nil {
			errs = append(errs, fmt.Errorf("metrics %w", err))
		} else if m == l.listen {
			errs = append(errs, fmt.Errorf("metrics listen address %q: the hub already listens there; /metrics needs a listener of its own", m))
		} else {
			c.MetricsListen = m
		}
	}
	c.MetricsToken = l.metricsToken
	if p := strings.TrimSpace(l.nodePairing); p != "" {
		if !filepath.IsAbs(p) {
			errs = append(errs, fmt.Errorf("node pairing file %q: want an absolute path", p))
		} else {
			c.NodePairingFile = filepath.Clean(p)
		}
	}

	// The demo settings are checked even when demo mode is off, so a typo
	// shows up before someone turns it on.
	if strings.EqualFold(strings.TrimSpace(l.demoAt), "now") {
		c.DemoWallClock = true
	} else if strings.EqualFold(strings.TrimSpace(l.demoAt), "local") {
		c.DemoLocal, c.DemoAt = true, DefaultDemoAt
	} else if at, err := parseTimeOfDay(l.demoAt); err != nil {
		errs = append(errs, fmt.Errorf("demo start %q: want local, HH:MM, HH:MM:SS or now", l.demoAt))
	} else {
		c.DemoAt = at
	}
	if seed, err := strconv.ParseInt(strings.TrimSpace(l.demoSeed), 10, 64); err != nil {
		errs = append(errs, fmt.Errorf("demo seed %q: want an integer", l.demoSeed))
	} else {
		c.DemoSeed = seed
	}

	if err := checkListen(l.listen); err != nil {
		errs = append(errs, err)
	}
	if strings.TrimSpace(l.dataDir) == "" {
		errs = append(errs, errors.New("data dir must not be empty"))
	}
	if err := c.LogLevel.UnmarshalText([]byte(l.level)); err != nil {
		errs = append(errs, fmt.Errorf("log level %q: want debug, info, warn or error", l.level))
	}
	if c.LogFormat != "text" && c.LogFormat != "json" {
		errs = append(errs, fmt.Errorf("log format %q: want text or json", l.format))
	}
	if v := strings.TrimSpace(l.nodePairingFrom); strings.EqualFold(v, "any") {
		c.NodePairingFrom = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")}
	} else {
		for _, s := range splitList(v) {
			p, err := parsePrefix(s)
			if err != nil {
				errs = append(errs, fmt.Errorf("node pairing from %q: want an IP or CIDR, or any", s))
				continue
			}
			c.NodePairingFrom = append(c.NodePairingFrom, p)
		}
	}
	for _, s := range splitList(l.proxies) {
		p, err := parsePrefix(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("trusted proxy %q: %w", s, err))
			continue
		}
		c.TrustedProxies = append(c.TrustedProxies, p)
	}
	for _, s := range splitList(l.origins) {
		o, err := parseOrigin(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("allowed origin %q: %w", s, err))
			continue
		}
		c.AllowedOrigins = append(c.AllowedOrigins, o)
	}
	if s := strings.TrimSpace(l.publicURL); s != "" {
		if o, err := parseOrigin(s); err != nil {
			errs = append(errs, fmt.Errorf("public URL %q: %w", s, err))
		} else {
			c.PublicURL = o
			// The public address is trusted like an allowed origin, so it keeps
			// working behind a proxy that rewrites Host.
			if !slices.Contains(c.AllowedOrigins, o) {
				c.AllowedOrigins = append(c.AllowedOrigins, o)
			}
		}
	}
	return c, errors.Join(errs...)
}

func checkListen(addr string) error {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("listen address %q: %w", addr, err)
	}
	if n, err := strconv.Atoi(port); err != nil || n < 0 || n > 65535 {
		return fmt.Errorf("listen address %q: bad port", addr)
	}
	return nil
}

// parseTimeOfDay reads HH:MM or HH:MM:SS as an offset from midnight.
func parseTimeOfDay(s string) (time.Duration, error) {
	s = strings.TrimSpace(s)
	layout := "15:04"
	if strings.Count(s, ":") == 2 {
		layout = "15:04:05"
	}
	t, err := time.Parse(layout, s)
	if err != nil {
		return 0, err
	}
	return time.Duration(t.Hour())*time.Hour + time.Duration(t.Minute())*time.Minute + time.Duration(t.Second())*time.Second, nil
}

func splitList(s string) []string {
	var out []string
	for part := range strings.SplitSeq(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

// parsePrefix accepts a CIDR or a bare address (treated as a single host).
func parsePrefix(s string) (netip.Prefix, error) {
	if strings.Contains(s, "/") {
		p, err := netip.ParsePrefix(s)
		return p.Masked(), err
	}
	a, err := netip.ParseAddr(s)
	if err != nil {
		return netip.Prefix{}, err
	}
	a = a.Unmap()
	return netip.PrefixFrom(a, a.BitLen()), nil
}

// parseOrigin normalises an origin to scheme://host[:port].
func parseOrigin(s string) (string, error) {
	u, err := url.Parse(s)
	if err != nil {
		return "", err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", errors.New("scheme must be http or https")
	}
	if u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("want scheme://host[:port] with nothing after it")
	}
	return u.Scheme + "://" + strings.ToLower(u.Host), nil
}
