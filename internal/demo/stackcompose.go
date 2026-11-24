package demo

// What the Demo Home's simulated node makes of a compose file: enough of
// compose to validate it the way a node would (with line numbers), flag
// what's root-equivalent on the host, and plan a deploy against the
// simulated containers. It isn't compose-go: no interpolation, no
// extends, no profiles. A real node loads the file with the Compose SDK.

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"

	"dash.cha.sh/internal/stackproto"
)

// composeService is one service of a file, as the simulated node reads it.
type composeService struct {
	name, image, container string
	line                   int
	hash                   string // of the service's own text, for the plan
	healthcheck            bool
	binds                  []bindMount
	// flagged is what the guard found: features a node's policy can deny.
	flagged []guardFinding
}

type bindMount struct {
	line   int
	source string // as written: "./data", "/mnt/user/media"
	node   *yaml.Node
}

type guardFinding struct{ feature, what string }

// composeFile is a file read: its services by name, x-chadash, and the
// messages a node would answer.
type composeFile struct {
	services []composeService
	meta     map[string]any
	messages []stackproto.Message
	root     *yaml.Node
}

func (f composeFile) ok() bool {
	return !slices.ContainsFunc(f.messages, func(m stackproto.Message) bool { return m.Severity == stackproto.SeverityError })
}

func (f composeFile) service(name string) (composeService, bool) {
	for _, s := range f.services {
		if s.name == name {
			return s, true
		}
	}
	return composeService{}, false
}

var (
	yamlLineRE     = regexp.MustCompile(`line (\d+)`)
	stackSecretRE  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	serviceNameRE  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)
	privateHostDir = []string{"/var/run/docker.sock", "/run/docker.sock", "/etc/chadash-node", "/pairing"}
)

// readCompose reads content for the stack named stack in the directory
// dir. Errors and warnings follow the node's wording.
func readCompose(stack, dir, content string) composeFile {
	var f composeFile
	errorAt := func(line int, svc, format string, args ...any) {
		f.messages = append(f.messages, stackproto.Message{Severity: stackproto.SeverityError, Line: line, Service: svc, Message: fmt.Sprintf(format, args...)})
	}
	if strings.TrimSpace(content) == "" {
		errorAt(0, "", "The file is empty.")
		return f
	}
	if len(content) > 256<<10 {
		errorAt(0, "", "The file is over 256 KiB.")
		return f
	}
	f.messages = append(f.messages, secretSyntax(content)...)
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(content), &doc); err != nil {
		line := 0
		if m := yamlLineRE.FindStringSubmatch(err.Error()); m != nil {
			line, _ = strconv.Atoi(m[1])
		}
		errorAt(line, "", "The file isn't valid YAML: %s.", strings.TrimPrefix(err.Error(), "yaml: "))
		return f
	}
	if len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		errorAt(1, "", "A compose file is a mapping with services: at the top.")
		return f
	}
	f.root = doc.Content[0]
	services := mapValue(f.root, "services")
	if services == nil || services.Kind != yaml.MappingNode || len(services.Content) == 0 {
		line := 1
		if services != nil {
			line = services.Line
		}
		errorAt(line, "", "The file has no services.")
		return f
	}
	if x := mapValue(f.root, "x-chadash"); x != nil {
		var meta map[string]any
		if err := x.Decode(&meta); err != nil || x.Kind != yaml.MappingNode {
			errorAt(x.Line, "", "x-chadash must be a mapping.")
		} else {
			f.meta = meta
		}
	}
	for i := 0; i+1 < len(services.Content); i += 2 {
		key, node := services.Content[i], services.Content[i+1]
		svc := composeService{name: key.Value, line: key.Line}
		if !serviceNameRE.MatchString(svc.name) {
			errorAt(key.Line, svc.name, "%q isn't a valid service name.", svc.name)
			continue
		}
		if node.Kind != yaml.MappingNode {
			errorAt(node.Line, svc.name, "The service %s must be a mapping.", svc.name)
			continue
		}
		if img := mapValue(node, "image"); img != nil && img.Kind == yaml.ScalarNode && img.Value != "" {
			svc.image = img.Value
		} else if mapValue(node, "build") != nil {
			errorAt(key.Line, svc.name, "%s builds its image. The Demo Home's node can't build images, so give it an image to pull.", svc.name)
			continue
		} else {
			errorAt(key.Line, svc.name, "%s has no image.", svc.name)
			continue
		}
		if c := mapValue(node, "container_name"); c != nil {
			svc.container = c.Value
		} else {
			svc.container = stack + "-" + svc.name + "-1"
		}
		if hc := mapValue(node, "healthcheck"); hc != nil {
			svc.healthcheck = mapValue(hc, "disable") == nil
		}
		text, _ := yaml.Marshal(node)
		sum := sha256.Sum256(text)
		svc.hash = hex.EncodeToString(sum[:])
		inspectService(&svc, node, dir)
		for _, g := range svc.flagged {
			if g.feature == "" {
				errorAt(svc.line, svc.name, "%s %s. The node never allows that, whatever its policy says: it would hand the stack the node's own keys to this host.", svc.name, g.what)
				continue
			}
			f.messages = append(f.messages, stackproto.Message{Severity: stackproto.SeverityWarning, Line: svc.line, Service: svc.name,
				Message: fmt.Sprintf("%s %s: root-equivalent on this host. Whoever can deploy this file controls the host; a node's policy can deny it (stacks.deny: %s).", svc.name, g.what, g.feature)})
		}
		f.services = append(f.services, svc)
	}
	slices.SortFunc(f.services, func(a, b composeService) int { return strings.Compare(a.name, b.name) })
	return f
}

// inspectService is the node's guard, for what the Demo Home's files use:
// host binds, privileged, host namespaces, devices and capabilities.
func inspectService(svc *composeService, node *yaml.Node, dir string) {
	add := func(feature, format string, args ...any) {
		svc.flagged = append(svc.flagged, guardFinding{feature: feature, what: fmt.Sprintf(format, args...)})
	}
	if v := mapValue(node, "volumes"); v != nil && v.Kind == yaml.SequenceNode {
		for _, m := range v.Content {
			src, typ := "", "bind"
			switch m.Kind {
			case yaml.ScalarNode:
				parts := strings.Split(m.Value, ":")
				if len(parts) < 2 {
					continue // an anonymous volume
				}
				src = parts[0]
				if !strings.HasPrefix(src, "/") && !strings.HasPrefix(src, ".") && !strings.HasPrefix(src, "~") {
					typ = "volume"
				}
			case yaml.MappingNode:
				if t := mapValue(m, "type"); t != nil {
					typ = t.Value
				}
				if s := mapValue(m, "source"); s != nil {
					src = s.Value
				}
			}
			if typ != "bind" || src == "" {
				continue
			}
			svc.binds = append(svc.binds, bindMount{line: m.Line, source: src, node: m})
			abs := src
			if !strings.HasPrefix(abs, "/") {
				abs = path.Join(dir, abs)
			}
			abs = path.Clean(abs)
			if priv, ok := touchesPrivate(abs); ok {
				if priv == abs {
					add("", "binds %s, one of the node's private paths", abs)
				} else {
					add("", "binds %s, which is or contains the node's private path %s", abs, priv)
				}
				continue
			}
			if dir != "" && within(abs, dir) {
				continue
			}
			add("host_binds", "binds the host path %s", abs)
		}
	}
	if p := mapValue(node, "privileged"); p != nil && p.Value == "true" {
		add("privileged", "runs privileged")
	}
	for _, key := range []string{"network_mode", "pid", "ipc", "uts", "userns_mode", "cgroup"} {
		if v := mapValue(node, key); v != nil && v.Value == "host" {
			add("host_namespaces", "shares the host's namespace (%s: host)", key)
		}
	}
	if d := mapValue(node, "devices"); d != nil && d.Kind == yaml.SequenceNode && len(d.Content) > 0 {
		var ds []string
		for _, e := range d.Content {
			ds = append(ds, strings.Split(e.Value, ":")[0])
		}
		add("devices", "gets host devices (%s)", strings.Join(ds, ", "))
	}
	if c := mapValue(node, "cap_add"); c != nil && c.Kind == yaml.SequenceNode && len(c.Content) > 0 {
		var cs []string
		for _, e := range c.Content {
			cs = append(cs, e.Value)
		}
		add("cap_add", "adds capabilities (%s)", strings.Join(cs, ", "))
	}
}

func touchesPrivate(p string) (string, bool) {
	for _, priv := range privateHostDir {
		if within(p, priv) || within(priv, p) {
			return priv, true
		}
	}
	return "", false
}

// within reports whether p is dir or inside it.
func within(p, dir string) bool {
	dir = path.Clean(dir)
	return p == dir || strings.HasPrefix(p, strings.TrimSuffix(dir, "/")+"/")
}

// secretSyntax checks ${secret:…} references as the node's loader does.
func secretSyntax(content string) []stackproto.Message {
	var out []stackproto.Message
	for n, line := range strings.Split(content, "\n") {
		for i := 0; ; {
			j := strings.Index(line[i:], "${secret:")
			if j < 0 {
				break
			}
			at := i + j
			i = at + len("${secret:")
			if at > 0 && line[at-1] == '$' {
				continue // $${secret:…} is a literal
			}
			end := strings.IndexByte(line[i:], '}')
			if end < 0 {
				out = append(out, stackproto.Message{Severity: stackproto.SeverityError, Line: n + 1, Message: "A ${secret:…} reference isn't closed with }."})
				break
			}
			if name := line[i : i+end]; !stackSecretRE.MatchString(name) {
				out = append(out, stackproto.Message{Severity: stackproto.SeverityError, Line: n + 1,
					Message: fmt.Sprintf("${secret:%s} isn't a valid secret name: use letters, digits, '.', '_' and '-', up to 64.", name)})
			}
			i += end + 1
		}
	}
	return out
}

// secretNames lists the ${secret:…} names content references, sorted.
func secretNames(content string) []string {
	var out []string
	for i := 0; ; {
		j := strings.Index(content[i:], "${secret:")
		if j < 0 {
			break
		}
		at := i + j
		i = at + len("${secret:")
		if at > 0 && content[at-1] == '$' {
			continue
		}
		end := strings.IndexByte(content[i:], '}')
		if end < 0 {
			break
		}
		if name := content[i : i+end]; stackSecretRE.MatchString(name) {
			out = append(out, name)
		}
		i += end + 1
	}
	slices.Sort(out)
	return slices.Compact(out)
}

// mapValue is the value under key in a mapping node, or nil.
func mapValue(m *yaml.Node, key string) *yaml.Node {
	if m == nil || m.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return m.Content[i+1]
		}
	}
	return nil
}

// rootEquivalent is what the file does that amounts to root on the host,
// one phrase each, for the plan.
func rootEquivalent(f composeFile) []string {
	var out []string
	for _, s := range f.services {
		for _, g := range s.flagged {
			if g.feature != "" {
				out = append(out, s.name+" "+g.what)
			}
		}
	}
	return out
}
