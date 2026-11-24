package demo

// The Demo Home's stacks, as the simulated node (stacknode.go) and the
// hub's sandboxed stacks service start out. Everything is invented and
// fits the home's story (sim/README.md): rook is the hub's host on egret,
// magpie the Unraid box; the containers keep the names the Home Graph
// gives them. Times are relative to the simulated day.

import (
	"path"
	"strings"
	"time"

	"dash.cha.sh/internal/stackproto"
	"dash.cha.sh/internal/stacks"
)

// chadashImage is the image the hub's own stack runs in the Demo Home.
const chadashImage = "ghcr.io/ban-red/chadash:0.5.0"

const (
	rookRoot   = "/opt/stacks"
	magpieRoot = "/mnt/user/appdata/stacks"
)

const chadashFile = `# Cha Dash itself. It updates its own image (Settings → Updates).
services:
  chadash:
    image: ` + chadashImage + `
    container_name: chadash
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - chadash-data:/data
volumes:
  chadash-data:
`

func karakeepFile(version string) string {
	return `services:
  web:
    image: ghcr.io/karakeep-app/karakeep:` + version + `
    restart: unless-stopped
    ports:
      - "3000:3000"
    volumes:
      - ./data:/data
    environment:
      DATA_DIR: /data
      NEXTAUTH_URL: https://karakeep.home.example
      NEXTAUTH_SECRET: ${secret:karakeep_nextauth_secret}
      MEILI_ADDR: http://meilisearch:7700
      MEILI_MASTER_KEY: ${secret:karakeep_meili_key}
      BROWSER_WEB_URL: http://chrome:9222
  chrome:
    image: gcr.io/zenika-hub/alpine-chrome:124
    restart: unless-stopped
    command: [--no-sandbox, --disable-gpu, --remote-debugging-address=0.0.0.0, --remote-debugging-port=9222]
  meilisearch:
    image: getmeili/meilisearch:v1.13.3
    restart: unless-stopped
    environment:
      MEILI_NO_ANALYTICS: "true"
      MEILI_MASTER_KEY: ${secret:karakeep_meili_key}
    volumes:
      - meilisearch:/meili_data
volumes:
  meilisearch:
`
}

func paperlessFile(ocr bool) string {
	extra := ""
	if ocr {
		extra = "      PAPERLESS_OCR_LANGUAGE: eng+deu\n"
	}
	return `services:
  paperless:
    image: ghcr.io/paperless-ngx/paperless-ngx:2.18.4
    container_name: paperless-ngx
    restart: unless-stopped
    depends_on: [redis]
    ports:
      - "8000:8000"
    volumes:
      - ./data:/usr/src/paperless/data
      - ./media:/usr/src/paperless/media
      - /mnt/files/scans:/usr/src/paperless/consume
    env_file: .env
    environment:
      PAPERLESS_REDIS: redis://redis:6379
      PAPERLESS_URL: https://paperless.home.example
      PAPERLESS_SECRET_KEY: ${secret:paperless_secret_key}
      PAPERLESS_TIME_ZONE: Europe/London
` + extra + `  redis:
    image: redis:7.4
    container_name: paperless-redis
    restart: unless-stopped
`
}

const linkdingFile = `services:
  linkding:
    image: sissbruecker/linkding:1.42
    container_name: linkding
    restart: unless-stopped
    ports:
      - "9090:9090"
    volumes:
      - ./data:/etc/linkding/data
    healthcheck:
      test: ["CMD", "curl", "-fs", "http://localhost:9090/health"]
      interval: 30s
`

func arr(name, port string) string {
	return `  ` + name + `:
    image: lscr.io/linuxserver/` + name + `:latest
    container_name: ` + name + `
    restart: unless-stopped
    environment:
      PUID: "99"
      PGID: "100"
      TZ: Europe/London
    ports:
      - "` + port + `:` + port + `"
    volumes:
      - ./` + name + `:/config
      - /mnt/user/media:/media
`
}

func mediaFile(bazarr, recyclarr bool) string {
	f := "# The *arr apps. Plex, Jellyfin and qBittorrent stay Unraid templates.\nservices:\n"
	if bazarr {
		f += arr("bazarr", "6767")
	}
	f += arr("prowlarr", "9696") + arr("radarr", "7878") + arr("sonarr", "8989")
	if recyclarr {
		f += `  recyclarr:
    image: ghcr.io/recyclarr/recyclarr:7.4
    container_name: recyclarr
    restart: unless-stopped
    volumes:
      - ./recyclarr:/config
    environment:
      TZ: Europe/London
      SONARR_API_KEY: ${secret:sonarr_api_key}
      RADARR_API_KEY: ${secret:radarr_api_key}
`
	}
	return f
}

const mealieFile = `services:
  mealie:
    image: ghcr.io/mealie-recipes/mealie:v2.8.0
    container_name: mealie
    restart: unless-stopped
    ports:
      - "9925:9000"
    volumes:
      - ./data:/app/data
    environment:
      BASE_URL: https://mealie.home.example
      ALLOW_SIGNUP: "false"
      SMTP_HOST: mail.home.example
      SMTP_PASSWORD: ${secret:mealie_smtp_password}
`

const nextcloudFile = `services:
  nextcloud:
    image: nextcloud:32.0.1-apache
    container_name: nextcloud
    restart: unless-stopped
    depends_on: [db]
    ports:
      - "8081:80"
    volumes:
      - ./html:/var/www/html
      - /mnt/files/nextcloud:/var/www/html/data
    environment:
      MYSQL_HOST: db
      MYSQL_DATABASE: nextcloud
      MYSQL_USER: nextcloud
      MYSQL_PASSWORD: ${MYSQL_PASSWORD}
  db:
    image: mariadb:11.4
    container_name: nextcloud-db
    restart: unless-stopped
    volumes:
      - ./db:/var/lib/mysql
    environment:
      MARIADB_DATABASE: nextcloud
      MARIADB_USER: nextcloud
      MARIADB_PASSWORD: ${MYSQL_PASSWORD}
      MARIADB_ROOT_PASSWORD: ${MYSQL_ROOT_PASSWORD}
`

const homepageFile = `services:
  homepage:
    image: ghcr.io/gethomepage/homepage:v1.4.0
    container_name: homepage
    restart: unless-stopped
    ports:
      - "3001:3000"
    volumes:
      - ./config:/app/config
    environment:
      HOMEPAGE_ALLOWED_HOSTS: home.home.example
      DOCKER_HOST: tcp://dockerproxy:2375
`

const immichFile = `services:
  immich:
    image: ghcr.io/immich-app/immich-server:v2.1.0
    container_name: immich
    restart: unless-stopped
    ports:
      - "2283:2283"
    volumes:
      - /mnt/user/photos:/usr/src/app/upload
    env_file: .env
`

// seedStackNodes builds rook and magpie as of now, and the registry's
// tags that moved since their containers were pulled.
func seedStackNodes(now time.Time) (map[string]*simNode, map[string]int) {
	day := now.Truncate(24 * time.Hour)
	at := func(days int, clock string) time.Time {
		d, _ := time.ParseDuration(strings.Replace(clock, ":", "h", 1) + "m")
		return day.AddDate(0, 0, days).Add(d)
	}
	// Today's 09:02 update of Karakeep (the karakeep-api-changed story),
	// or yesterday's when the day hasn't reached it yet.
	karakeepUpdate := at(0, "09:02")
	if karakeepUpdate.After(now) {
		karakeepUpdate = karakeepUpdate.AddDate(0, 0, -1)
	}

	rook := &simNode{id: "rook", name: "rook", root: rookRoot, stacks: map[string]*simStack{},
		allow: []string{stackproto.PermRead, stackproto.PermDeploy, stackproto.PermAdopt, stackproto.PermSync, stackproto.PermSelfUpdate, stackproto.PermRemove}}
	magpie := &simNode{id: "magpie", name: "magpie", root: magpieRoot, stacks: map[string]*simStack{},
		allow: []string{stackproto.PermRead, stackproto.PermDeploy, stackproto.PermAdopt, stackproto.PermSync}}

	managed(rook, "chadash", nil, []seedCommit{
		{at(-45, "20:10"), stackproto.KindAdopt, "Adopt chadash in place · by sam via web", chadashFile},
	}).protected = true

	managed(rook, "karakeep", []string{"data/"}, []seedCommit{
		{at(-41, "19:30"), stackproto.KindAdopt, "Adopt karakeep in place · by sam via web", karakeepFile("0.29.3")},
		{at(-12, "21:05"), stackproto.KindDeploy, "Deploy karakeep: recreate web · by alex via web", karakeepFile("0.30.2")},
		{karakeepUpdate, stackproto.KindDeploy, "Deploy karakeep: recreate web · by alex via web", karakeepFile("0.31.0")},
	})

	pl := managed(rook, "paperless", []string{"data/", "media/"}, []seedCommit{
		{at(-60, "10:15"), stackproto.KindAdopt, "Adopt paperless in place · by sam via web", paperlessFile(false)},
	})
	pl.disk = paperlessFile(true) // OCR in German too, added on rook by hand
	pl.env = stackproto.EnvInfo{Present: true, Keys: []string{"USERMAP_GID", "USERMAP_UID"}}

	managed(rook, "linkding", []string{"data/"}, []seedCommit{
		{at(-30, "18:40"), stackproto.KindAdopt, "Adopt linkding in place · by sam via web", linkdingFile},
	})

	detected(rook, "nextcloud", "/srv/nextcloud", "compose.yaml", nextcloudFile, []string{"MYSQL_PASSWORD", "MYSQL_ROOT_PASSWORD"})
	detected(rook, "homepage", "/opt/homepage", "docker-compose.yml", homepageFile, nil)

	managed(magpie, "media", []string{"bazarr/", "prowlarr/", "radarr/", "sonarr/"}, []seedCommit{
		{at(-90, "21:00"), stackproto.KindAdopt, "Adopt media in place · by sam via web", mediaFile(false, false)},
		{at(-14, "11:20"), stackproto.KindDeploy, "Deploy media: create bazarr · by sam via web", mediaFile(true, false)},
	})
	managed(magpie, "mealie", []string{"data/"}, []seedCommit{
		{at(-75, "17:45"), stackproto.KindAdopt, "Adopt mealie in place · by alex via web", mealieFile},
	})
	detected(magpie, "immich", "/mnt/user/appdata/immich", "docker-compose.yml", immichFile, []string{"DB_PASSWORD", "UPLOAD_LOCATION"})

	latest := map[string]int{
		"sissbruecker/linkding:1.42":          1,
		"lscr.io/linuxserver/prowlarr:latest": 1,
	}
	return map[string]*simNode{rook.id: rook, magpie.id: magpie}, latest
}

type seedCommit struct {
	at            time.Time
	kind, subject string
	content       string
}

// managed adds a managed root stack with its history, running the last
// commit's file.
func managed(n *simNode, name string, untracked []string, commits []seedCommit) *simStack {
	st := &simStack{name: name, location: stackproto.LocationRoot, dir: path.Join(n.root, name), file: "compose.yaml",
		managed: true, env: stackproto.EnvInfo{Keys: []string{}}, untracked: untracked}
	parent := ""
	for _, c := range commits {
		sc := newCommit(name, parent, c.kind, c.subject, c.content, c.at)
		st.history = append(st.history, sc)
		parent = sc.Commit.Commit
	}
	st.disk = st.headContent()
	run(st)
	n.stacks[name] = st
	return st
}

// detected adds a running compose project nobody adopted: adoptable in
// place, and moveable into the root.
func detected(n *simNode, name, dir, file, content string, envKeys []string) *simStack {
	st := &simStack{name: name, location: stackproto.LocationExternal, dir: dir, file: file, disk: content,
		env: stackproto.EnvInfo{Present: len(envKeys) > 0, Keys: envKeys}, adoptable: true, moveable: true}
	if st.env.Keys == nil {
		st.env.Keys = []string{}
	}
	run(st)
	n.stacks[name] = st
	return st
}

// run gives a stack containers for every service of its file on disk,
// running at the registry's first generation.
func run(st *simStack) {
	f := readCompose(st.name, st.dir, st.disk)
	st.containers = nil
	for _, svc := range f.services {
		c := simContainer{service: svc.name, container: svc.container, image: svc.image, state: "running", health: "none", hash: svc.hash}
		if svc.healthcheck {
			c.health = "healthy"
		}
		st.containers = append(st.containers, c)
	}
	st.volumes = namedVolumes(st.name, f)
}

// The hub's side: drafts, stack secrets (fake values), the grants deploys
// would have recorded, and a webhook for the home's git server.
const demoHookID = "whk_demohomefamilystacksmain22"

func stackHubSeed() stacks.Seed {
	return stacks.Seed{
		Drafts: []stacks.SeedDraft{
			// Recyclarr for the *arr apps: needs radarr_api_key, which isn't set yet.
			{Node: "magpie", Stack: "media", Content: mediaFile(true, true), By: "alex"},
		},
		Secrets: map[string]string{
			"karakeep_nextauth_secret": "demo-not-a-real-secret-3f9a1c",
			"karakeep_meili_key":       "demo-not-a-real-secret-77b0e2",
			"paperless_secret_key":     "demo-not-a-real-secret-c41d08",
			"sonarr_api_key":           "0123456789abcdef0123456789abcdef",
			"mealie_smtp_password":     "demo-not-a-real-secret-5e6f2a",
			// Left over from a VPN container that's gone: nothing uses it.
			"gluetun_wireguard_key": "demo-not-a-real-secret-9d1b44",
		},
		Grants: []stacks.SeedGrant{
			{Node: "rook", Stack: "karakeep", Names: []string{"karakeep_meili_key", "karakeep_nextauth_secret"}},
			{Node: "rook", Stack: "paperless", Names: []string{"paperless_secret_key"}},
			{Node: "magpie", Stack: "mealie", Names: []string{"mealie_smtp_password"}},
		},
		Hooks: []stacks.SeedHook{
			{ID: demoHookID, URL: demoRemote + ".git", Branch: "main", Sender: "forgejo"},
		},
	}
}

// ── the home's git server ────────────────────────────────────────────────

// demoRemote is the one repository the simulated node can reach: the
// family's stacks, on a Forgejo at git.home.example.
const demoRemote = "https://git.home.example/family/stacks"

var demoRemoteTip = struct {
	sha, subject, author string
	files                map[string]string
}{
	sha:     "6b1f0c4e2a9d8b7c5e3f1a2b4c6d8e0f1a3b5c7d",
	subject: "media: add Recyclarr",
	author:  "alex",
	files: map[string]string{
		"media/compose.yaml":    mediaFile(true, true),
		"linkding/compose.yaml": linkdingFile,
		"mealie/compose.yaml":   mealieFile,
	},
}

func normalizeRemote(raw string) (string, bool) {
	u := strings.TrimSuffix(strings.TrimSuffix(strings.ToLower(strings.TrimSpace(raw)), "/"), ".git")
	return u, u == demoRemote
}

func remoteRefused(raw string) error {
	if strings.HasPrefix(raw, "git@") || strings.HasPrefix(raw, "ssh://") {
		return stackproto.Errorf(stackproto.CodeNotFound, "The Demo Home's git server answers over https only: try %s.git.", demoRemote)
	}
	return stackproto.Errorf(stackproto.CodeNotFound, "The Demo Home's node reaches one repository, %s.git, and nothing else.", demoRemote)
}

func remoteCheck(r stackproto.RemoteCheckRequest) (stackproto.RemoteCheckResponse, error) {
	if _, ok := normalizeRemote(r.URL); !ok {
		return stackproto.RemoteCheckResponse{}, remoteRefused(r.URL)
	}
	if r.Branch != "main" {
		return stackproto.RemoteCheckResponse{}, stackproto.Errorf(stackproto.CodeNoBranch, "There's no branch %s in %s. Its only branch is main.", r.Branch, demoRemote)
	}
	return stackproto.RemoteCheckResponse{SHA: demoRemoteTip.sha}, nil
}

func remoteFetch(r stackproto.FetchRequest) (stackproto.FetchResponse, error) {
	if _, err := remoteCheck(stackproto.RemoteCheckRequest{URL: r.URL, Branch: r.Branch}); err != nil {
		return stackproto.FetchResponse{}, err
	}
	content, ok := demoRemoteTip.files[strings.TrimPrefix(r.Path, "/")]
	if !ok {
		return stackproto.FetchResponse{}, stackproto.Errorf(stackproto.CodeNoFile, "There's no %s at main's tip (%s). It has %s.", r.Path, demoRemoteTip.sha[:7], strings.Join(sortedKeys(demoRemoteTip.files), ", "))
	}
	return stackproto.FetchResponse{SHA: demoRemoteTip.sha, Content: content, Subject: demoRemoteTip.subject, Author: demoRemoteTip.author}, nil
}
