package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/rakeshgangwar/agentpod/node-agent/internal/fleetcli"
)

// benchWatchReply is the hub's BenchWatchAdminReply: public material only.
type benchWatchReply struct {
	Certificate        string `json:"certificate"`
	User               string `json:"user"`
	Address            string `json:"address"`
	HostKey            string `json:"hostKey"`
	HostKeyFingerprint string `json:"hostKeyFingerprint"`
	WorkingDirectory   string `json:"workingDirectory"`
	ValidBefore        string `json:"validBefore"`
	GrantID            string `json:"grantId"`
	GrantExpiresAt     string `json:"grantExpiresAt"`
	Principal          string `json:"principal"`
}

// The printed and written values come from the hub; each is checked so that a reply cannot put a
// second line in known_hosts or a shell word into the printed command.
var (
	watchCertificate = regexp.MustCompile(`^(ssh-ed25519|ecdsa-sha2-nistp256)-cert-v01@openssh\.com [A-Za-z0-9+/=]+$`)
	watchUser        = regexp.MustCompile(`^b-[a-f0-9]{32}$`)
	watchHostKey     = regexp.MustCompile(`^[a-z0-9@.-]+ [A-Za-z0-9+/=]+$`)
	watchHost        = regexp.MustCompile(`^[0-9A-Fa-f:.]+$`)
	shellSafe        = regexp.MustCompile(`^[A-Za-z0-9_@%+=:,./-]+$`)
)

// shellWord quotes a path for the printed ssh line only when it needs it.
func shellWord(s string) string {
	if shellSafe.MatchString(s) {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// fleetBenchWatch asks the hub for a read-only certificate for a card's bench, for the public key
// in --public-key, and writes it with a known_hosts line for the bench host. The private key is
// never read: a --public-key file that holds one is refused before any request.
func fleetBenchWatch(args []string) {
	fs := flag.NewFlagSet("fleet bench watch", flag.ExitOnError)
	publicKey := fs.String("public-key", "", "the OpenSSH public key (.pub) the certificate is for")
	hours := fs.Int("hours", 0, "how long the watch grant lasts, 1 to 24 hours (default: the hub's, 8)")
	certOut := fs.String("certificate-out", "", "where to write the certificate (default: the key's path without .pub, plus -cert.pub)")
	knownHostsOut := fs.String("known-hosts-out", "", "where to write the bench host's known_hosts line (default: the key's path without .pub, plus -known_hosts)")
	if helpRequested(args) {
		fmt.Println(fleetcli.BenchUsage)
		return
	}
	if len(args) == 0 || strings.HasPrefix(args[0], "-") {
		fmt.Fprintf(os.Stderr, "watch requires a CARD\n\n%s\n", fleetcli.BenchUsage)
		os.Exit(2)
	}
	card := args[0]
	_ = fs.Parse(args[1:]) // the FlagSet reports a bad flag itself
	if *publicKey == "" {
		fmt.Fprintf(os.Stderr, "watch requires --public-key FILE\n\n%s\n", fleetcli.BenchUsage)
		os.Exit(2)
	}
	given := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { given[f.Name] = true })
	if given["hours"] && (*hours < 1 || *hours > 24) {
		fmt.Fprintf(os.Stderr, "--hours is 1 to 24, got %d\n", *hours)
		os.Exit(2)
	}
	raw, err := os.ReadFile(*publicKey)
	if err != nil {
		fmt.Fprintf(os.Stderr, "could not read --public-key: %v\n", err)
		os.Exit(1)
	}
	key := strings.TrimSpace(string(raw))
	if strings.HasPrefix(key, "-----BEGIN") {
		fmt.Fprintf(os.Stderr, "%s is a private key; give its public half (the .pub file). Nothing was sent.\n", *publicKey)
		os.Exit(1)
	}
	if key == "" || strings.ContainsAny(key, "\r\n") {
		fmt.Fprintf(os.Stderr, "%s does not hold one OpenSSH public key line\n", *publicKey)
		os.Exit(1)
	}
	base := strings.TrimSuffix(*publicKey, ".pub")
	if *certOut == "" {
		*certOut = base + "-cert.pub"
	}
	if *knownHostsOut == "" {
		*knownHostsOut = base + "-known_hosts"
	}

	body := map[string]any{"cardId": card, "publicKey": key}
	if given["hours"] {
		body["hours"] = *hours
	}
	payload, err := json.Marshal(body)
	if err != nil {
		panic(err)
	}
	resp := fleetRequestBytes(http.MethodPost, "/api/admin/bench/watch", bytes.NewReader(payload), "application/json", 90*time.Second)
	var reply benchWatchReply
	if err := json.Unmarshal(resp, &reply); err != nil {
		fmt.Fprintf(os.Stderr, "the hub's watch reply did not parse: %v\n", err)
		os.Exit(1)
	}
	host, port, err := net.SplitHostPort(reply.Address)
	if p, perr := strconv.Atoi(port); err != nil || perr != nil || p < 1 || p > 65535 || !watchHost.MatchString(host) ||
		!watchCertificate.MatchString(reply.Certificate) || !watchUser.MatchString(reply.User) || !watchHostKey.MatchString(reply.HostKey) {
		fmt.Fprintln(os.Stderr, "the hub's watch reply is not a usable certificate; nothing was written")
		os.Exit(1)
	}
	// Public material: the certificate and the host's key are meant to be read.
	for _, f := range []struct{ path, content string }{
		{*certOut, reply.Certificate + "\n"},
		{*knownHostsOut, "[" + host + "]:" + port + " " + reply.HostKey + "\n"},
	} {
		err := os.WriteFile(f.path, []byte(f.content), 0o644)
		if err == nil {
			err = os.Chmod(f.path, 0o644) // an existing file keeps its mode through WriteFile
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "could not write %s: %v\n", f.path, err)
			os.Exit(1)
		}
	}
	fmt.Printf("Certificate:       %s (valid until %s)\n", *certOut, reply.ValidBefore)
	fmt.Printf("Known hosts:       %s (host key %s)\n", *knownHostsOut, reply.HostKeyFingerprint)
	fmt.Printf("Watch grant:       %s, as %s, until %s\n", reply.GrantID, reply.Principal, reply.GrantExpiresAt)
	fmt.Printf("Working directory: %s\n\n", reply.WorkingDirectory)
	fmt.Printf("ssh -i %s -o CertificateFile=%s -o UserKnownHostsFile=%s -o StrictHostKeyChecking=yes -p %s %s@%s\n\n",
		shellWord(base), shellWord(*certOut), shellWord(*knownHostsOut), port, reply.User, host)
	fmt.Println("The session is read-only. Run this command again for a new certificate while the grant lasts;")
	fmt.Printf("fleet bench unwatch %s ends the grant.\n", card)
}

// fleetBenchUnwatch removes the caller's watch grants on a card's bench.
func fleetBenchUnwatch(args []string) {
	if helpRequested(args) {
		fmt.Println(fleetcli.BenchUsage)
		return
	}
	if len(args) != 1 || strings.HasPrefix(args[0], "-") {
		fmt.Fprintf(os.Stderr, "unwatch requires a CARD\n\n%s\n", fleetcli.BenchUsage)
		os.Exit(2)
	}
	payload, err := json.Marshal(map[string]any{"cardId": args[0]})
	if err != nil {
		panic(err)
	}
	resp := fleetRequestBytes(http.MethodPost, "/api/admin/bench/unwatch", bytes.NewReader(payload), "application/json", 90*time.Second)
	var reply struct {
		Removed int `json:"removed"`
	}
	if err := json.Unmarshal(resp, &reply); err != nil {
		fmt.Fprintf(os.Stderr, "the hub's unwatch reply did not parse: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("removed %d watch grant(s) on %s's bench\n", reply.Removed, args[0])
}
