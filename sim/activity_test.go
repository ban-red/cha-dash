package sim

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"
)

// readings is a fixed set of series values, all read at one time.
func readings(at time.Time, v map[string]float64) func(res, metric string) (float64, time.Time, bool) {
	return func(res, metric string) (float64, time.Time, bool) {
		x, ok := v[res+"|"+metric]
		return x, at, ok
	}
}

func rowsOf(t *testing.T, attrs map[string]any, key string) []map[string]any {
	t.Helper()
	v, ok := attrs[key].([]any)
	if !ok {
		return nil
	}
	out := make([]map[string]any, len(v))
	for i, x := range v {
		out[i] = x.(map[string]any)
	}
	return out
}

var busyEvening = map[string]float64{
	"app:plex|streams": 3, "app:jellyfin|streams": 2, "app:jellyfin|streams.transcode": 1, "app:audiobookshelf|streams": 1,
	"app:qbittorrent|leeching": 9, "app:qbittorrent|seeding": 70, "app:qbittorrent|queued": 2,
	"app:qbittorrent|dl.mbps": 30, "app:qbittorrent|ul.mbps": 8,
	"app:sonarr|queue": 4, "app:sonarr|wanted": 31, "app:radarr|queue": 0, "app:radarr|wanted": 12,
}

func TestActivityAgreesWithTheCounts(t *testing.T) {
	at := time.Date(2026, 10, 3, 21, 14, 30, 0, time.UTC)
	a := Activity(1, readings(at, busyEvening))

	if n := len(rowsOf(t, a["app:plex"], "now_playing")); n != 3 {
		t.Errorf("Plex: %d rows for 3 streams", n)
	}
	if !reflect.DeepEqual(a["app:plex"]["now_playing"], a["app:tautulli"]["now_playing"]) {
		t.Error("Tautulli doesn't show what Plex plays")
	}
	if len(rowsOf(t, a["app:tautulli"], "history")) == 0 || len(rowsOf(t, a["app:plex"], "recently_added")) != 6 {
		t.Error("no history or recently added")
	}
	jf := rowsOf(t, a["app:jellyfin"], "now_playing")
	if len(jf) != 2 || jf[0]["decision"] != "transcode" || jf[1]["decision"] != "direct play" {
		t.Errorf("Jellyfin: %v, want two rows, one transcoding", jf)
	}
	if n := len(rowsOf(t, a["app:audiobookshelf"], "now_playing")); n != 1 {
		t.Errorf("Audiobookshelf: %d rows for 1 stream", n)
	}

	qb := a["app:qbittorrent"]
	active := rowsOf(t, qb, "active")
	if len(active) != activeDown+activeUp {
		t.Fatalf("qBittorrent: %d active, want %d downloading and %d seeding", len(active), activeDown, activeUp)
	}
	var dl, ul float64
	for _, r := range active {
		dl += r["dl_mbps"].(float64)
		ul += r["ul_mbps"].(float64)
	}
	if dl < 29.5 || dl > 30.5 || ul < 7.5 || ul > 8.5 {
		t.Errorf("rows move %.1f down and %.1f up; the client says 30 and 8", dl, ul)
	}
	if qb["torrents"] != 81 {
		t.Errorf("torrents = %v, want 81", qb["torrents"])
	}

	if n := len(rowsOf(t, a["app:sonarr"], "queue_items")); n != 4 {
		t.Errorf("Sonarr: %d queue rows for a queue of 4", n)
	}
	if a["app:radarr"]["queue_items"] != nil {
		t.Error("Radarr's empty queue has rows; like the integration, it should have none")
	}
	if n := len(rowsOf(t, a["app:radarr"], "wanted_items")); n != arrRows {
		t.Errorf("Radarr: %d wanted rows, want %d", n, arrRows)
	}

	// Plain JSON, ready for the graph.
	if _, err := json.Marshal(a); err != nil {
		t.Fatal(err)
	}
}

func TestActivityKeepsAStreamGoing(t *testing.T) {
	at := time.Date(2026, 10, 3, 21, 0, 0, 0, time.UTC)
	v := map[string]float64{"app:plex|streams": 1}
	first := rowsOf(t, Activity(1, readings(at, v))["app:plex"], "now_playing")[0]
	if !reflect.DeepEqual(rowsOf(t, Activity(1, readings(at, v))["app:plex"], "now_playing")[0], first) {
		t.Fatal("the same readings gave different rows")
	}
	// Two minutes on, the same title has moved on (or a new one started).
	later := rowsOf(t, Activity(1, readings(at.Add(ActivityStep), v))["app:plex"], "now_playing")[0]
	if later["title"] == first["title"] && later["progress"].(int) <= first["progress"].(int) {
		t.Errorf("progress didn't climb: %v then %v", first["progress"], later["progress"])
	}
	// Within the grid step nothing moves, so a consumer needn't write it again.
	same := rowsOf(t, Activity(1, readings(at.Add(ActivityStep-time.Second), v))["app:plex"], "now_playing")[0]
	if !reflect.DeepEqual(same, first) {
		t.Error("rows moved within one grid step")
	}
}

func TestActivityHasNothingForAnUnreadableCount(t *testing.T) {
	a := Activity(1, readings(time.Date(2026, 10, 3, 21, 0, 0, 0, time.UTC), map[string]float64{}))
	for id, attrs := range a {
		for k, v := range attrs {
			if v != nil {
				t.Errorf("%s %s = %v with nothing read", id, k, v)
			}
		}
	}
	// Every resource still names its keys, so a consumer can drop old rows.
	if _, ok := a["app:qbittorrent"]["active"]; !ok {
		t.Error("qBittorrent's keys are missing")
	}
}
