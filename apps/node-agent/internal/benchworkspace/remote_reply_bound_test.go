package benchworkspace

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// fullStatus is a remote_status reply as a host with history sends it: benchd
// lists up to 50 certificates and 50 sessions (its StatusLimit) beside every
// live remote row, well past the 16 KiB a request may be.
func fullStatus(key, execution string, pad int) []byte {
	var certs, sessions []string
	principal := "agentpod:" + strings.Repeat("p", 100)
	for i := range 50 {
		certs = append(certs, fmt.Sprintf(`{"serial":"%d","key":"cp_%064x","bench_id":"%032x","lease_id":"%032x","generation":1,"execution_id":"%032x","holder":"cp_%064x","fingerprint":"SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG","issued_at":"2026-11-30T10:00:00Z","valid_before":"2026-11-30T10:15:00Z","mode":"read","grant_id":"%032x","principal":"%s"}`,
			7000000000000000000+i, i, i, i, i, i, i, principal))
		sessions = append(sessions, fmt.Sprintf(`{"id":%d,"serial":"%d","key":"cp_%064x","bench_id":"%032x","fingerprint":"SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG","source":"100.117.226.100:60472","kind":"exec","access":"read","grant_id":"%032x","principal":"%s","command_name":"git","started_at":"2026-11-30T10:00:00Z","ended_at":"2026-11-30T10:00:01Z","bytes_in":0,"bytes_out":27,"end_reason":"exit"}`,
			i+1, 7000000000000000000+i, i, i, i, principal))
	}
	remote := fmt.Sprintf(`{"key":%q,"bench_id":"%032x","holder":"cp_%064x","lease_id":"%032x","execution_id":%q,"generation":1}`, key, 1, 1, 1, execution)
	return []byte(`{"version":"superbench.remote.v1","operation":"remote_status","ok":true,"result":{"address":"10.0.0.5:2222","host_key_fingerprint":"SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG","remote":[` +
		remote + `],"certificates":[` + strings.Join(certs, ",") + `],"sessions":[` + strings.Join(sessions, ",") +
		`],"features":["labels","watchers"],"pad":"` + strings.Repeat("x", pad) + `"}}`)
}

func TestRemoteStatusReplyPastTheRequestBound(t *testing.T) {
	body := fullStatus("card-1", strings.Repeat("e", 32), 0)
	if len(body) <= MaxRemoteBody {
		t.Fatal("the reply must be over the request bound to prove anything", len(body))
	}
	client, _ := watchServer(t, PathRemoteStatus, answer(200, body))
	features, err := client.RemoteFeatures(t.Context())
	if err != nil || !slices.Contains(features, "labels") {
		t.Fatal("a full status reply loses the features", len(body), features, err)
	}
	client, _ = watchServer(t, PathRemoteStatus, answer(200, body))
	id, err := client.RemoteExecutionID(t.Context(), "card-1")
	if err != nil || id != strings.Repeat("e", 32) {
		t.Fatal("a full status reply loses the remote execution", id, err)
	}
}

func TestRemoteReplyOverItsBoundIsInvalid(t *testing.T) {
	body := fullStatus("card-1", "e", MaxRemoteReply)
	client, _ := watchServer(t, PathRemoteStatus, answer(200, body))
	if features, err := client.RemoteFeatures(t.Context()); err == nil {
		t.Fatal("a reply over the bound was read", features)
	}
}

func TestGrantListOfTheMostBenchdSends(t *testing.T) {
	var grants []string
	for i := range 200 { // benchd's MaxGrantList
		grants = append(grants, fmt.Sprintf(`{"grant_id":"%032x","principal":"agentpod:usr_%d","scope":"bench:0123456789abcdef0123456789abcdef","mode":"read","created_by":"operator:1000","created_at":"2026-11-29T20:00:00Z","expires_at":"","removed_at":""}`, i, i))
	}
	body := []byte(`{"version":"superbench.remote.v1","operation":"grant_list","ok":true,"result":{"grants":[` + strings.Join(grants, ",") + `]}}`)
	if len(body) <= MaxRemoteBody {
		t.Fatal("the reply must be over the request bound to prove anything", len(body))
	}
	got, err := ParseRemoteGrantResponse(body, 200, "grant_list")
	if err != nil || len(got) != 200 {
		t.Fatal("a full grant list is refused", len(got), err)
	}
}
