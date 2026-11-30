package benchworkspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Watching a bench: benchd keeps read-only watch grants and issues watcher
// certificates for a principal a grant covers, over the same local socket.
// remote_status names the features a host supports. These replies are parsed
// strictly against the vendored treaty schemas (testdata/source.json), which
// are closed, except remote_status's result: the node reads only its features
// and workspace, and never its session rows.
const (
	PathRemoteGrants = remoteRoot + "/grants"
	PathRemoteWatch  = remoteRoot + "/watch"

	remoteWatchOp = "watcher_certificate"
	grantAddOp    = "grant_add"
	grantRemoveOp = "grant_remove"
	grantListOp   = "grant_list"
	maxGrantList  = 200
)

var (
	principalPattern    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,127}$`)
	featurePattern      = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)
	wholeSecondPattern  = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$`)
	grantScopePattern   = regexp.MustCompile(`^(bench:[a-f0-9]{32}|label:[a-z][a-z0-9_.-]{0,31}=[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$`)
	grantCreatorPattern = regexp.MustCompile(`^(operator:(0|[1-9][0-9]{0,9})|coordinator:[^\x00-\x1f\x7f]+)$`)
	watchDirPattern     = regexp.MustCompile(`^/[^\x00-\x1f\x7f]*$`)
)

// ErrRemoteRouteUnavailable means benchd does not serve the route: an M2
// benchd answers an unknown remote path 404 not_found with operation "". It is
// never a refusal of the request, and never "unknown grant".
var ErrRemoteRouteUnavailable = errors.New("benchd does not serve this remote route")

// The refusal codes each route may answer. Watch and grant routes add
// workspace_not_found and watchers_off to M2's, so a switch that is off never
// reads as a missing workspace (F3).
var (
	statusCodes = map[string]bool{"invalid_request": true, "forbidden": true, "not_found": true, "unavailable": true}
	// blankCodes are the grants route's refusals made before the body names an operation.
	blankCodes = map[string]bool{"invalid_request": true, "watchers_off": true, "forbidden": true}
	watchCodes = map[string]bool{"invalid_request": true, "forbidden": true, "not_found": true, "workspace_not_found": true,
		"watchers_off": true, "conflict": true, "unavailable": true}
)

// refusalStatus reports whether status is the HTTP class the contract pairs
// with code. The method, media-type and size refusals are invalid_request too.
func refusalStatus(code string, status int) bool {
	switch code {
	case "invalid_request":
		return status == 400 || status == 405 || status == 413 || status == 415
	case "forbidden":
		return status == 403
	case "not_found", "workspace_not_found", "watchers_off":
		return status == 404
	case "conflict":
		return status == 409
	case "unavailable":
		return status == 503
	}
	return false
}

// RemoteGrant is one watch grant. A zero ExpiresAt never expires. Every time
// is whole-second UTC (F22).
type RemoteGrant struct {
	GrantID, Principal, Scope, CreatedBy string
	CreatedAt, ExpiresAt                 time.Time
}

// WatchCredential is a signed read-only watcher certificate (public) and what
// a client needs to use it. It names the covering grant, never a lease. A zero
// GrantExpiresAt is a grant that never expires.
type WatchCredential struct {
	Certificate, User, Address, HostKey, HostKeyFingerprint, GrantID, Principal, WorkingDirectory string
	ValidBefore, GrantExpiresAt                                                                   time.Time
}

// text reads a required JSON string; null and other types are refused.
func text(m map[string]json.RawMessage, name string) (string, bool) {
	raw, found := m[name]
	var s string
	if !found || !bytes.HasPrefix(raw, []byte(`"`)) || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// closed decodes a JSON object that has exactly the named members.
func closed(raw []byte, names ...string) (map[string]json.RawMessage, bool) {
	if !bytes.HasPrefix(bytes.TrimSpace(raw), []byte("{")) {
		return nil, false
	}
	return fieldSet(raw, names, nil)
}

// wholeSecond parses an RFC 3339 UTC time with no fraction; "" is zero when blank is allowed.
func wholeSecond(s string, blank bool) (time.Time, bool) {
	if s == "" {
		return time.Time{}, blank
	}
	t, err := time.Parse(time.RFC3339, s)
	return t.UTC(), err == nil && wholeSecondPattern.MatchString(s)
}

// strictEnvelope reads a closed reply envelope for the operation sent. A
// refusal may name blank when blank is set (the grants route refuses some
// bodies before it knows their operation). A refusal is *Failure with the
// reply's static code only, mapped from that code and checked against the status.
func strictEnvelope(raw []byte, status int, sent string, blank bool, codes map[string]bool) (json.RawMessage, error) {
	if len(raw) > MaxRemoteReply || !utf8.Valid(raw) || !scalarEscapes(raw) || !strictJSON(raw) {
		return nil, ErrInvalid
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(raw, &top) != nil || top == nil {
		return nil, ErrInvalid
	}
	version, vok := text(top, "version")
	op, ook := text(top, "operation")
	if !vok || !ook || version != RemoteVersion {
		return nil, ErrInvalid
	}
	switch string(top["ok"]) {
	case "true":
		if _, ok := closed(raw, "version", "operation", "ok", "result"); !ok || status != 200 || op != sent {
			return nil, ErrInvalid
		}
		return top["result"], nil
	case "false":
	default:
		return nil, ErrInvalid
	}
	e, ok := closed(top["error"], "code", "message")
	if _, eok := closed(raw, "version", "operation", "ok", "error"); !ok || !eok {
		return nil, ErrInvalid
	}
	code, cok := text(e, "code")
	message, mok := text(e, "message")
	if !cok || !mok || message == "" {
		return nil, ErrInvalid
	}
	if op == "" && code == "not_found" && status == 404 {
		return nil, ErrRemoteRouteUnavailable // an M2 benchd's unknown endpoint
	}
	named := op == sent || blank && op == "" && blankCodes[code]
	if !named || !codes[code] || !refusalStatus(code, status) {
		return nil, ErrInvalid
	}
	return nil, &Failure{Code: code}
}

// ParseRemoteFeatures validates a remote_status reply and returns every
// feature it lists, known or not: callers ignore names they do not know (F6).
// A result without the features key (an M2 benchd) is none: nil, nil.
func ParseRemoteFeatures(raw []byte, status int) ([]string, error) {
	result, err := strictEnvelope(raw, status, remoteStatusOp, false, statusCodes)
	if err != nil {
		return nil, err
	}
	var r map[string]json.RawMessage
	if json.Unmarshal(result, &r) != nil || r == nil {
		return nil, ErrInvalid
	}
	if w, found := r["workspace"]; found && !validStatusWorkspace(w) {
		return nil, ErrInvalid
	}
	var features []string
	list, found := r["features"]
	if !found {
		return nil, nil // an M2 benchd lists no features; null or malformed stays invalid
	}
	if !bytes.HasPrefix(list, []byte("[")) || json.Unmarshal(list, &features) != nil {
		return nil, ErrInvalid
	}
	seen := map[string]bool{}
	for _, f := range features {
		if seen[f] || !featurePattern.MatchString(f) {
			return nil, ErrInvalid
		}
		seen[f] = true
	}
	return features, nil
}

func validStatusWorkspace(raw []byte) bool {
	w, ok := closed(raw, "key", "bench_id", "labels", "labels_by")
	if !ok {
		return false
	}
	key, kok := text(w, "key")
	bench, bok := text(w, "bench_id")
	var labels map[string]string
	if !kok || !bok || !keyPattern.MatchString(key) || !idPattern.MatchString(bench) ||
		!bytes.HasPrefix(w["labels"], []byte("{")) || json.Unmarshal(w["labels"], &labels) != nil || !validLabels(labels, true) {
		return false
	}
	_, err := strconv.ParseUint(string(w["labels_by"]), 10, 32)
	return err == nil
}

// RemoteFeatures asks benchd's remote_status, without a key, what the host
// supports. A 404 (remote access off, or a benchd without it) is no features.
func (c *Client) RemoteFeatures(ctx context.Context) ([]string, error) {
	body, err := json.Marshal(map[string]string{"version": RemoteVersion, "operation": remoteStatusOp})
	if err != nil {
		return nil, ErrInvalid
	}
	status, raw, err := c.remotePost(ctx, PathRemoteStatus, body)
	if err != nil {
		return nil, err
	}
	if status == 404 {
		return nil, nil
	}
	return ParseRemoteFeatures(raw, status)
}

func parseGrant(raw []byte, removed bool) (RemoteGrant, bool) {
	f, ok := closed(raw, "grant_id", "principal", "scope", "mode", "created_by", "created_at", "expires_at", "removed_at")
	if !ok {
		return RemoteGrant{}, false
	}
	var g RemoteGrant
	var mode, created, expires, removedAt string
	for name, into := range map[string]*string{
		"grant_id": &g.GrantID, "principal": &g.Principal, "scope": &g.Scope, "mode": &mode, "created_by": &g.CreatedBy,
		"created_at": &created, "expires_at": &expires, "removed_at": &removedAt,
	} {
		if *into, ok = text(f, name); !ok {
			return RemoteGrant{}, false
		}
	}
	var cok, eok bool
	g.CreatedAt, cok = wholeSecond(created, false)
	g.ExpiresAt, eok = wholeSecond(expires, true)
	_, rok := wholeSecond(removedAt, !removed)
	if !cok || !eok || !rok || removed == (removedAt == "") || mode != "read" || !idPattern.MatchString(g.GrantID) ||
		!principalPattern.MatchString(g.Principal) || !grantScopePattern.MatchString(g.Scope) ||
		len(g.CreatedBy) < 10 || !grantCreatorPattern.MatchString(g.CreatedBy) {
		return RemoteGrant{}, false
	}
	return g, true
}

// ParseRemoteGrantResponse validates a /v2/remote/grants reply to the
// operation sent: one grant for grant_add and grant_remove (the removed one),
// every listed grant for grant_list. A refusal is a *Failure; anything
// malformed is ErrInvalid.
func ParseRemoteGrantResponse(raw []byte, status int, sent string) ([]RemoteGrant, error) {
	result, err := strictEnvelope(raw, status, sent, true, watchCodes)
	if err != nil {
		return nil, err
	}
	switch sent {
	case grantAddOp, grantRemoveOp:
		g, ok := parseGrant(result, sent == grantRemoveOp)
		if !ok {
			return nil, ErrInvalid
		}
		return []RemoteGrant{g}, nil
	case grantListOp:
		l, ok := closed(result, "grants")
		var items []json.RawMessage
		if !ok || !bytes.HasPrefix(l["grants"], []byte("[")) || json.Unmarshal(l["grants"], &items) != nil || len(items) > maxGrantList {
			return nil, ErrInvalid
		}
		grants := make([]RemoteGrant, 0, len(items))
		for _, item := range items {
			g, ok := parseGrant(item, false)
			if !ok {
				return nil, ErrInvalid
			}
			grants = append(grants, g)
		}
		return grants, nil
	}
	return nil, ErrInvalid
}

func grantBody(operation string, fields map[string]string) ([]byte, error) {
	fields["version"], fields["operation"] = RemoteVersion, operation
	return json.Marshal(fields)
}

// grantAddBody grants principal a read grant on the workspace key. A non-zero
// expires is sent truncated to the second, in UTC (F22).
func grantAddBody(principal, key string, expires time.Time) ([]byte, error) {
	if !principalPattern.MatchString(principal) || !keyPattern.MatchString(key) {
		return nil, ErrInvalid
	}
	fields := map[string]string{"principal": principal, "key": key}
	if !expires.IsZero() {
		at := expires.UTC().Format(time.RFC3339) // RFC3339 (not RFC3339Nano) truncates to the second
		if !wholeSecondPattern.MatchString(at) {
			return nil, ErrInvalid
		}
		fields["expires_at"] = at
	}
	return grantBody(grantAddOp, fields)
}

func grantRemoveBody(grantID string) ([]byte, error) {
	if !idPattern.MatchString(grantID) {
		return nil, ErrInvalid
	}
	return grantBody(grantRemoveOp, map[string]string{"grant_id": grantID})
}

// grantListBody filters by principal and key when they are not "".
func grantListBody(principal, key string) ([]byte, error) {
	fields := map[string]string{}
	for name, item := range map[string]struct {
		value   string
		pattern *regexp.Regexp
	}{"principal": {principal, principalPattern}, "key": {key, keyPattern}} {
		if item.value == "" {
			continue
		}
		if !item.pattern.MatchString(item.value) {
			return nil, ErrInvalid
		}
		fields[name] = item.value
	}
	return grantBody(grantListOp, fields)
}

func (c *Client) grantCall(ctx context.Context, operation string, body []byte, err error) ([]RemoteGrant, error) {
	if err != nil {
		return nil, err
	}
	status, raw, err := c.remotePost(ctx, PathRemoteGrants, body)
	if err != nil {
		return nil, err
	}
	return ParseRemoteGrantResponse(raw, status, operation)
}

// RemoteGrantAdd adds (or extends) principal's read grant on the workspace
// key, once. A zero expires asks for a grant that never expires.
func (c *Client) RemoteGrantAdd(ctx context.Context, principal, key string, expires time.Time) (RemoteGrant, error) {
	body, err := grantAddBody(principal, key, expires)
	grants, err := c.grantCall(ctx, grantAddOp, body, err)
	if err != nil {
		return RemoteGrant{}, err
	}
	return grants[0], nil
}

// RemoteGrantList lists the active grants, filtered by principal and key when they are not "".
func (c *Client) RemoteGrantList(ctx context.Context, principal, key string) ([]RemoteGrant, error) {
	body, err := grantListBody(principal, key)
	return c.grantCall(ctx, grantListOp, body, err)
}

// RemoteGrantRemove removes one grant by its ID.
func (c *Client) RemoteGrantRemove(ctx context.Context, grantID string) error {
	body, err := grantRemoveBody(grantID)
	_, err = c.grantCall(ctx, grantRemoveOp, body, err)
	return err
}

// ValidPrincipal is the principal rule every grant and watch request is held to. A caller that
// must refuse before its first call (bench.watch, before it adds a grant) checks with this.
func ValidPrincipal(principal string) bool { return principalPattern.MatchString(principal) }

// ValidPublicKey is the bound on a client public key the certificate routes send: printable and
// at most 8192 bytes. The key type is benchd's authority to judge.
func ValidPublicKey(key string) bool { return validPublicKey(key) }

func validPublicKey(key string) bool {
	return key != "" && len(key) <= maxRemotePublicKey && utf8.ValidString(key) &&
		!strings.ContainsFunc(key, func(c rune) bool { return c < 0x20 || c == 0x7f })
}

// watchBody asks for a watcher certificate for publicKey (ssh-ed25519 or
// ecdsa-sha2-nistp256; benchd's authority decides), as principal, on key.
func watchBody(key, principal, publicKey string) ([]byte, error) {
	if !keyPattern.MatchString(key) || !principalPattern.MatchString(principal) || !validPublicKey(publicKey) {
		return nil, ErrInvalid
	}
	return json.Marshal(struct {
		Version   string `json:"version"`
		Operation string `json:"operation"`
		Key       string `json:"key"`
		Principal string `json:"principal"`
		PublicKey string `json:"public_key"`
	}{RemoteVersion, remoteWatchOp, key, principal, publicKey})
}

// ParseWatcherCertificateResponse validates a /v2/remote/watch reply against
// its HTTP status. A refusal is a *Failure; anything malformed is ErrInvalid.
func ParseWatcherCertificateResponse(raw []byte, status int) (WatchCredential, error) {
	var zero WatchCredential
	result, err := strictEnvelope(raw, status, remoteWatchOp, false, watchCodes)
	if err != nil {
		return zero, err
	}
	f, ok := closed(result, "certificate", "user", "address", "host_key", "host_key_fingerprint", "grant_id",
		"principal", "valid_before", "working_directory", "grant_expires_at")
	if !ok {
		return zero, ErrInvalid
	}
	var c WatchCredential
	var validBefore, grantExpires string
	for name, into := range map[string]*string{
		"certificate": &c.Certificate, "user": &c.User, "address": &c.Address, "host_key": &c.HostKey,
		"host_key_fingerprint": &c.HostKeyFingerprint, "grant_id": &c.GrantID, "principal": &c.Principal,
		"valid_before": &validBefore, "working_directory": &c.WorkingDirectory, "grant_expires_at": &grantExpires,
	} {
		if *into, ok = text(f, name); !ok {
			return zero, ErrInvalid
		}
	}
	var vok, gok bool
	c.ValidBefore, vok = wholeSecond(validBefore, false)
	c.GrantExpiresAt, gok = wholeSecond(grantExpires, true)
	if !vok || !gok || !remoteCertPattern.MatchString(c.Certificate) || !remoteUserPattern.MatchString(c.User) ||
		!remoteAddressPattern.MatchString(c.Address) || c.HostKey == "" || !strings.HasPrefix(c.HostKeyFingerprint, "SHA256:") ||
		!idPattern.MatchString(c.GrantID) || !principalPattern.MatchString(c.Principal) || !watchDirPattern.MatchString(c.WorkingDirectory) {
		return zero, ErrInvalid
	}
	return c, nil
}

// WatcherCertificate asks benchd once for a watcher certificate for publicKey,
// as principal, on the workspace key. It never retries; renewal is asking again.
func (c *Client) WatcherCertificate(ctx context.Context, key, principal, publicKey string) (WatchCredential, error) {
	body, err := watchBody(key, principal, publicKey)
	if err != nil {
		return WatchCredential{}, err
	}
	status, raw, err := c.remotePost(ctx, PathRemoteWatch, body)
	if err != nil {
		return WatchCredential{}, err
	}
	return ParseWatcherCertificateResponse(raw, status)
}
