package sim

import (
	"fmt"
	"math"
	"time"
)

// Activity is what the Demo Home's media and download apps are doing item by
// item: who is watching what on Plex, Jellyfin and Audiobookshelf, Plex's
// recently added and Tautulli's history, the torrents qBittorrent moves, and
// the Sonarr and Radarr queues and wanted lists. It is stub data shaped like
// what each real integration publishes in its attrs, and it always agrees
// with the counts: three Plex streams are three rows.
//
// It isn't part of the world (Snapshot, Advance), which only changes at
// change points: the counts it follows move with every sample. A consumer
// lays it over the resources each time the metrics change. read gives a
// series' latest value and when it was read; a series that can't be read
// (an integration that's broken) keeps its last-known value, and its rows
// are as of that moment.
//
// Rows move on a two-minute grid (ActivityStep): progress and sessions are
// as of the last grid time, so a consumer need only lay them over again
// when the grid moves or a count changes, not with every sample.
//
// Every key Activity can set comes back for each resource it knows, nil
// when it has nothing to say (a queue that's empty), so the caller can drop
// what it set before. The same seed and readings give the same rows, and a
// stream keeps its title, viewer and climbing progress from one sample to
// the next.
func Activity(seed int64, read func(res, metric string) (v float64, at time.Time, ok bool)) map[string]map[string]any {
	a := activity{r: newRNG(seed), read: read}
	out := map[string]map[string]any{}
	a.plex(out)
	a.jellyfin(out)
	a.audiobookshelf(out)
	a.torrents(out)
	a.arr(out, "app:sonarr", sonarrShows, true)
	a.arr(out, "app:radarr", radarrMovies, false)
	return out
}

// ActivityStep is how often Activity's rows move.
const ActivityStep = 2 * time.Minute

type activity struct {
	r    rng
	read func(res, metric string) (float64, time.Time, bool)
}

// count reads a count series, rounded, and when it was read.
func (a activity) count(res, metric string) (int, time.Time, bool) {
	v, at, ok := a.read(res, metric)
	if !ok || math.IsNaN(v) {
		return 0, time.Time{}, false
	}
	return max(0, int(math.Round(v))), at.Truncate(ActivityStep), true
}

func (a activity) num(res, metric string) float64 {
	v, _, ok := a.read(res, metric)
	if !ok || math.IsNaN(v) {
		return 0
	}
	return v
}

// u is a uniform number in [0, 1) for (what, n).
func (a activity) u(what string, n int64) float64 { return a.r.u(hashKey("activity|"+what), n) }

func pick[T any](a activity, list []T, what string, n int64) T {
	return list[int(a.u(what, n)*float64(len(list)))%len(list)]
}

// session is one slot's play at t: slots run back to back, each its own
// length, so a stream keeps its title until it ends and the next begins.
type session struct {
	epoch    int64
	start    time.Time
	progress int // percent
}

func (a activity) session(key string, period time.Duration, t time.Time) session {
	p := int64(period / time.Second)
	off := int64(a.u(key+"|offset", 0) * float64(p))
	x := t.Unix() - off
	e := floorDiv(x, p)
	start := time.Unix(e*p+off, 0).UTC()
	return session{epoch: e, start: start, progress: int(100 * float64(x-e*p) / float64(p))}
}

func unix(t time.Time) int64 { return t.Unix() }

// ── media ────────────────────────────────────────────────────────────────

type title struct {
	name, kind string // kind: movie, episode, track
	year       int
}

var plexTitles = []title{
	{"The Quiet Harbor", "movie", 2023}, {"Copper Sky", "movie", 2024}, {"A Field in Winter", "movie", 2021},
	{"Paper Kites", "movie", 2022}, {"The Last Lighthouse", "movie", 2019}, {"Midnight Orchard", "movie", 2025},
	{"Tidewater", "movie", 2020}, {"Northbound Express", "movie", 2024},
	{"Harbor Watch", "episode", 0}, {"Kitchen Atlas", "episode", 0}, {"Signal and Noise", "episode", 0},
	{"Low Tide", "episode", 0}, {"Workshop Diaries", "episode", 0}, {"The Night Garden Club", "episode", 0},
}

var (
	plexUsers   = []string{"owner", "partner", "guest"}
	plexPlayers = []string{"Living room TV", "Bedroom TV", "iPad", "Laptop", "Phone"}
)

// playRows is how many rows a now_playing list carries, as the integrations
// cap it.
const playRows = 4

func (a activity) episode(what string, n int64) string {
	return fmt.Sprintf("S%d E%d", 1+int(a.u(what+"|s", n)*4), 1+int(a.u(what+"|e", n)*10))
}

func (a activity) plex(out map[string]map[string]any) {
	n, at, ok := a.count("app:plex", "streams")
	plex := map[string]any{"now_playing": nil, "recently_added": nil}
	taut := map[string]any{"now_playing": nil, "history": nil}
	out["app:plex"], out["app:tautulli"] = plex, taut
	if !ok {
		return
	}
	rows := []any{}
	var history []map[string]any
	for i := range min(n, playRows) {
		key := fmt.Sprintf("plex|%d", i)
		period := time.Duration(55+19*i) * time.Minute
		s := a.session(key, period, at)
		row := a.plexRow(key, s.epoch, s.progress)
		rows = append(rows, row)
		// Tautulli remembers the plays this slot finished before.
		for back := int64(1); back <= 2; back++ {
			prev := a.plexRow(key, s.epoch-back, 100)
			history = append(history, map[string]any{
				"title": prev["title"], "user": prev["user"], "at": unix(s.start.Add(-time.Duration(back) * period)),
				"percent": 90 + int(a.u(key+"|pct", s.epoch-back)*10), "watched": true,
			})
		}
	}
	if len(rows) > 0 {
		plex["now_playing"] = rows
		taut["now_playing"] = rows
	}
	if len(history) > 0 {
		// Newest first.
		for i := 1; i < len(history); i++ {
			for j := i; j > 0 && history[j]["at"].(int64) > history[j-1]["at"].(int64); j-- {
				history[j], history[j-1] = history[j-1], history[j]
			}
		}
		h := make([]any, len(history))
		for i, x := range history {
			h[i] = x
		}
		taut["history"] = h
	}
	plex["recently_added"] = a.recent(at)
}

func (a activity) plexRow(key string, e int64, progress int) map[string]any {
	t := pick(a, plexTitles, key+"|title", e)
	row := map[string]any{
		"title": t.name, "kind": t.kind,
		"user":     pick(a, plexUsers, key+"|user", e),
		"player":   pick(a, plexPlayers, key+"|player", e),
		"state":    "playing",
		"progress": progress,
		"decision": "direct play",
		"remote":   a.u(key+"|remote", e) < 0.15,
	}
	if t.kind == "episode" {
		row["episode"] = a.episode(key, e)
	}
	if a.u(key+"|transcode", e) < 0.3 {
		row["decision"] = "transcode"
	}
	// Someone pauses for a cup of tea now and then.
	if progress > 10 && a.u(key+"|pause", e*20+int64(progress/5)) < 0.12 {
		row["state"] = "paused"
	}
	return row
}

// recent is Plex's recently added: one new item every couple of hours.
func (a activity) recent(t time.Time) []any {
	const every = 150 * time.Minute
	e := floorDiv(t.Unix(), int64(every/time.Second))
	out := make([]any, 0, 6)
	for k := range int64(6) {
		n := e - k
		at := time.Unix(n*int64(every/time.Second), 0).Add(-time.Duration(a.u("recent|at", n)*60) * time.Minute)
		ti := pick(a, plexTitles, "recent|title", n)
		row := map[string]any{"title": ti.name, "kind": ti.kind, "at": unix(at)}
		if ti.kind == "episode" {
			row["detail"], row["library"] = a.episode("recent", n), "TV Shows"
		} else {
			row["detail"], row["library"] = fmt.Sprint(ti.year), "Movies"
		}
		out = append(out, row)
	}
	return out
}

var (
	kidsShows   = []string{"Puddle Patrol", "Tiny Rockets", "The Busy Burrow", "Captain Crumb", "Paint Pals"}
	kidsPlayers = []string{"Tablet", "Kids' room TV", "Living room TV"}
)

func (a activity) jellyfin(out map[string]map[string]any) {
	jf := map[string]any{"now_playing": nil}
	out["app:jellyfin"] = jf
	n, at, ok := a.count("app:jellyfin", "streams")
	if !ok || n == 0 {
		return
	}
	tc, _, _ := a.count("app:jellyfin", "streams.transcode")
	rows := []any{}
	for i := range min(n, playRows) {
		key := fmt.Sprintf("jellyfin|%d", i)
		s := a.session(key, time.Duration(22+6*i)*time.Minute, at)
		decision := "direct play"
		if i < tc {
			decision = "transcode"
		}
		rows = append(rows, map[string]any{
			"title": pick(a, kidsShows, key+"|title", s.epoch), "kind": "episode", "episode": a.episode(key, s.epoch),
			"user": "kids", "player": pick(a, kidsPlayers, key+"|player", s.epoch),
			"state": "playing", "progress": s.progress, "decision": decision,
		})
	}
	jf["now_playing"] = rows
}

var books = []string{"Salt and Lantern", "The Ninth Orchard", "A Map of Small Things", "The Homelab Hour", "Stories for Sleepy Owls", "The Long Way Round"}

func (a activity) audiobookshelf(out map[string]map[string]any) {
	abs := map[string]any{"now_playing": nil}
	out["app:audiobookshelf"] = abs
	n, at, ok := a.count("app:audiobookshelf", "streams")
	if !ok || n == 0 {
		return
	}
	rows := []any{}
	for i := range min(n, playRows) {
		key := fmt.Sprintf("abs|%d", i)
		s := a.session(key, time.Duration(35+10*i)*time.Minute, at)
		rows = append(rows, map[string]any{
			"title": pick(a, books, key+"|title", s.epoch), "user": pick(a, []string{"kids", "owner", "partner"}, key+"|user", s.epoch),
			"state": "playing", "progress": s.progress,
		})
	}
	abs["now_playing"] = rows
}

// ── downloads ────────────────────────────────────────────────────────────

// torrentISOs are what the Demo Home's qBittorrent shares: open-source
// distributions, the honest use of a torrent client.
var torrentISOs = []string{
	"ubuntu-24.04.3-desktop-amd64.iso", "ubuntu-25.10-live-server-amd64.iso", "kubuntu-24.04.3-desktop-amd64.iso",
	"debian-13.1.0-amd64-netinst.iso", "debian-live-13.1.0-amd64-kde.iso", "debian-12.12.0-arm64-DVD-1.iso",
	"cachyos-desktop-linux-251031.iso", "cachyos-handheld-linux-251031.iso",
	"Fedora-Workstation-Live-43-1.6.x86_64.iso", "Fedora-KDE-Desktop-Live-43-1.6.x86_64.iso",
	"archlinux-2026.11.01-x86_64.iso", "linuxmint-22.2-cinnamon-64bit.iso", "pop-os_24.04_amd64_generic.iso",
	"openSUSE-Tumbleweed-DVD-x86_64-Current.iso", "EndeavourOS_Mercury-Neo-2025.03.19.iso", "manjaro-kde-25.0.10-minimal.iso",
	"proxmox-ve_9.1-1.iso", "TrueNAS-SCALE-25.10.0.iso", "nixos-graphical-25.05-x86_64-linux.iso",
	"AlmaLinux-10.0-x86_64-dvd.iso", "Rocky-10.0-x86_64-dvd.iso", "alpine-standard-3.22.2-x86_64.iso",
	"kali-linux-2025.3-installer-amd64.iso", "elementaryos-8.0-stable-amd64.iso", "zorin-os-17.3-core-64-bit.iso",
}

// torrentName is the n-th torrent in a seeded pick of the ISOs.
func (a activity) torrentName(what string, n int64) string {
	return pick(a, torrentISOs, what+"|iso", n)
}

// Rows qBittorrent's tile and Torrents view get, at most.
const (
	activeDown  = 6
	activeUp    = 2
	listSeeding = 8
	listQueued  = 3
)

func round1(v float64) float64 { return math.Round(v*10) / 10 }

func (a activity) torrents(out map[string]map[string]any) {
	qb := map[string]any{"active": nil, "list": nil, "torrents": nil}
	out["app:qbittorrent"] = qb
	leech, at, ok := a.count("app:qbittorrent", "leeching")
	if !ok {
		return
	}
	seed, _, _ := a.count("app:qbittorrent", "seeding")
	queued, _, _ := a.count("app:qbittorrent", "queued")
	dl, ul := a.num("app:qbittorrent", "dl.mbps"), a.num("app:qbittorrent", "ul.mbps")
	qb["torrents"] = leech + seed + queued

	// Downloads: each slot fetches one ISO after another. The first few
	// share the speed; the rest are stalled, waiting on peers.
	moving := min(leech, activeDown)
	weights := make([]float64, moving)
	sum := 0.0
	type down struct {
		name     string
		added    int64
		progress int
		size     float64
		dl       float64
	}
	downs := make([]down, 0, leech)
	for i := range leech {
		key := fmt.Sprintf("qb|%d", i)
		s := a.session(key, time.Duration(40+13*i)*time.Minute, at)
		downs = append(downs, down{name: a.torrentName(key, s.epoch), added: unix(s.start), progress: s.progress, size: round1(0.3 + a.u(key+"|size", s.epoch)*7)})
		if i < moving {
			weights[i] = 0.4 + a.u(key+"|w", s.epoch)
			sum += weights[i]
		}
	}
	for i := range moving {
		downs[i].dl = round1(dl * weights[i] / sum)
	}
	// Seeding: a stable pool; the top couple upload.
	base := int(a.u("seed|base", 0) * float64(len(torrentISOs)))
	seedName := func(j int) string { return torrentISOs[(base+j*7)%len(torrentISOs)] } // 7 is coprime with the pool: no repeats
	upW := [activeUp]float64{0.65, 0.35}
	today := floorDiv(at.Unix(), 86400) * 86400

	active := []any{}
	list := []any{}
	for i, d := range downs {
		state := "downloading"
		if d.dl == 0 {
			state = "stalled" // waiting on peers
		}
		item := map[string]any{"name": d.name, "state": state, "progress": d.progress, "dl_mbps": d.dl, "ul_mbps": 0.0, "size_gb": d.size}
		if d.dl > 0 {
			left := d.size * 8 * 1024 * float64(100-d.progress) / 100 // Mb
			item["eta_s"] = int64(left / d.dl)
		}
		if i < moving {
			active = append(active, item)
		}
		if i < activeDown {
			list = append(list, map[string]any{"name": d.name, "state": state, "progress": d.progress, "dl_mbps": d.dl, "ul_mbps": 0.0, "ratio": 0.0, "added": d.added})
		}
	}
	for j := range min(seed, listSeeding) {
		up := 0.0
		if j < activeUp && j < len(upW) && ul > 0 {
			up = round1(ul * upW[j]) //nolint:gosec // j is bounded by 0 <= j < len(upW)
			active = append(active, map[string]any{"name": seedName(j), "state": "seeding", "progress": 100, "dl_mbps": 0.0, "ul_mbps": up,
				"size_gb": round1(0.3 + a.u("seed|size", int64(j))*7)})
		}
		list = append(list, map[string]any{"name": seedName(j), "state": "seeding", "progress": 100, "dl_mbps": 0.0, "ul_mbps": up,
			"ratio": round1(0.2 + a.u("seed|ratio", int64(j))*3), "added": today - int64(1+j)*86400 - int64(a.u("seed|added", int64(j))*86400)})
	}
	for k := range min(queued, listQueued) {
		list = append(list, map[string]any{"name": a.torrentName("queued", int64(k)), "state": "queued", "progress": 0, "dl_mbps": 0.0, "ul_mbps": 0.0, "ratio": 0.0, "added": today - int64(k+1)*600})
	}
	if len(active) > 0 {
		qb["active"] = active
		qb["list"] = list
	}
}

// ── the *arr queues ──────────────────────────────────────────────────────

var (
	sonarrShows  = []string{"Harbor Watch", "Kitchen Atlas", "Signal and Noise", "Low Tide", "Workshop Diaries", "The Night Garden Club"}
	radarrMovies = []string{"Copper Sky", "Midnight Orchard", "Tidewater", "Paper Kites", "Northbound Express", "The Quiet Harbor"}
	clients      = []string{"qBittorrent", "SABnzbd"}
)

// arrRows is how many queue and wanted items an *arr tile gets here.
const arrRows = 6

func (a activity) arr(out map[string]map[string]any, res string, names []string, shows bool) {
	attrs := map[string]any{"queue_items": nil, "wanted_items": nil}
	out[res] = attrs
	n, at, ok := a.count(res, "queue")
	if !ok {
		return
	}
	detail := func(what string, e int64) string {
		if shows {
			return fmt.Sprintf("S%02dE%02d", 1+int(a.u(what+"|s", e)*4), 1+int(a.u(what+"|e", e)*10))
		}
		return fmt.Sprint(2019 + int(a.u(what+"|y", e)*7))
	}
	if n > 0 {
		q := []any{}
		for i := range min(n, arrRows) {
			key := fmt.Sprintf("%s|q|%d", res, i)
			s := a.session(key, time.Duration(30+11*i)*time.Minute, at)
			client := pick(a, clients, key+"|client", s.epoch)
			row := map[string]any{"title": pick(a, names, key+"|title", s.epoch), "detail": detail(key, s.epoch), "client": client,
				"protocol": map[string]string{"qBittorrent": "torrent", "SABnzbd": "usenet"}[client]}
			switch {
			case i >= 3:
				row["status"], row["progress"] = "queued", 0
			case i == 2 && a.u(key+"|warn", s.epoch) < 0.3:
				row["status"], row["progress"], row["error"] = "warning", s.progress, "Waiting to import: the file is still being moved."
			default:
				row["status"], row["progress"] = "downloading", s.progress
				row["left_s"] = int64((100 - s.progress) * 18)
			}
			q = append(q, row)
		}
		attrs["queue_items"] = q
	}
	w, wat, wok := a.count(res, "wanted")
	if wok && w > 0 {
		day := floorDiv(wat.Unix(), 86400)
		rows := []any{}
		for i := range min(w, arrRows) {
			key := fmt.Sprintf("%s|w|%d", res, i)
			rows = append(rows, map[string]any{"title": pick(a, names, key, day), "detail": detail(key, day),
				"at": day*86400 - int64(i)*86400 - int64(a.u(key+"|at", day)*86400)})
		}
		attrs["wanted_items"] = rows
	}
}
