// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/borje/unframeo/internal/config"
	"github.com/borje/unframeo/internal/frameo"
	"github.com/borje/unframeo/internal/frameo/pb"
	"github.com/borje/unframeo/internal/mdns"
	"github.com/borje/unframeo/internal/sdg"
	"google.golang.org/protobuf/proto"
)

func traceCheck(t *testing.T, r response, phases ...string) {
	t.Helper()
	var seen []string
	for _, event := range r.Trace {
		if event.MS < 0 || event.MS > 75000 || len(r.Trace) > 12 {
			t.Fatal("unbounded trace")
		}
		seen = append(seen, event.Phase+"/"+event.Outcome+"/"+event.Route)
	}
	if !reflect.DeepEqual(seen, phases) {
		t.Fatalf("phases %v, want %v", seen, phases)
	}
	encoded, err := json.Marshal(r.Trace)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"sensitive", "192.0.2.1", "1234567890", "https://", fixturePeer().String(), fixtureIdentity().Private.String(), "Homey", "Frameo"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatal("trace contains private material")
		}
	}
}

func pairingDeps(t *testing.T) dependencies {
	d := failIfNetwork(t)
	d.identity = func() (*sdg.Identity, error) { return fixtureIdentity(), nil }
	d.pair = func(context.Context, *config.Config, string) (sdg.PeerID, error) { return fixturePeer(), nil }
	return d
}

func TestConfirmationPartialThenInfoUsesOnlySamePairedIdentity(t *testing.T) {
	d := pairingDeps(t)
	old := fixtureConfig()
	other := sdg.Key{44}.String()
	old.Frames = map[string]config.Frame{other: {PeerID: other, Name: "sensitive existing"}}
	old.DefaultFrame = other
	local := &fakeSession{infoErr: fmt.Errorf("sensitive 192.0.2.1: %w", io.EOF)}
	relay := &fakeSession{infoErr: context.DeadlineExceeded}
	calls := 0
	d.connect = func(ctx context.Context, cfg *config.Config, peer sdg.PeerID, mode string) (frameSession, string, error) {
		calls++
		if peer != fixturePeer() || cfg.PrivateKey != old.PrivateKey {
			t.Fatal("peer or identity changed")
		}
		if calls == 1 && mode == "auto" {
			return local, "local", nil
		}
		if calls == 2 && mode == "relay" && local.closed {
			return relay, "relay", nil
		}
		t.Fatal("wrong connection sequence")
		return nil, "", nil
	}
	r := execute(request{Operation: "pair", Code: "1234567890", Config: old}, d)
	if r.OK || r.Error.Code != "PAIR_CONFIRMATION_FAILED" || r.Result.(map[string]any)["confirmed"] != false ||
		r.Config == nil || r.Config.DefaultFrame != other || len(r.Config.Frames) != 2 || len(old.Frames) != 1 ||
		r.Config.Frames[other] != old.Frames[other] || calls != 2 || local.infoCalls != 1 || relay.infoCalls != 1 || !relay.closed ||
		local.permissionCalls+relay.permissionCalls+local.sendCalls+relay.sendCalls != 0 {
		t.Fatal("failed confirmation lost data or repeated a write")
	}
	traceCheck(t, r, "pair/ok/", "getInfo/failed/local", "getInfo/timeout/relay")
	again := failIfNetwork(t)
	check := &fakeSession{}
	again.connect = func(ctx context.Context, cfg *config.Config, peer sdg.PeerID, mode string) (frameSession, string, error) {
		if peer != fixturePeer() || cfg.PrivateKey != old.PrivateKey {
			t.Fatal("did not target candidate")
		}
		return check, "local", nil
	}
	next := execute(request{Operation: "info", Peer: fixturePeer().String(), Config: r.Config}, again)
	if !next.OK || next.Config != nil || next.Result.(map[string]any)["peer"] != fixturePeer().String() ||
		next.Result.(map[string]any)["protocolConfirmed"] != true || check.infoCalls != 1 || check.permissionCalls+check.sendCalls != 0 {
		t.Fatal("recovery requires only GetInfo")
	}
	traceCheck(t, next, "getInfo/ok/local")
	if e := next.Trace[0]; e.InfoType != "frameInfo" || e.Dimensions != "valid" {
		t.Fatal("missing information outcome")
	}
}

func TestConfirmationRepairRejectsAnotherPeerBeforeConnecting(t *testing.T) {
	original := fixtureConfig()
	wrong := sdg.Key{3}.String()
	d := pairingDeps(t)
	r := execute(request{Operation: "pair", Config: original, Code: "1234567890", Peer: wrong}, d)
	if r.OK || r.Error.Code != "WRONG_FRAME" || r.Config != nil || r.Result != nil || !reflect.DeepEqual(original, fixtureConfig()) {
		t.Fatal("paired wrong frame")
	}
	traceCheck(t, r, "pair/auth/")
	bad := execute(request{Operation: "pair", Config: original, Code: "1234567890", Peer: "invalid"}, failIfNetwork(t))
	if bad.OK || bad.Error.Code != "INVALID_REQUEST" {
		t.Fatal("malformed target accepted")
	}
	d.pair = func(context.Context, *config.Config, string) (sdg.PeerID, error) {
		return sdg.PeerID{}, fmt.Errorf("sensitive: %w", sdg.ErrBadOTP)
	}
	denied := execute(request{Operation: "pair", Config: original, Code: "1234567890"}, d)
	if denied.OK || denied.Error.Code != "INVALID_CODE" || denied.Config != nil {
		t.Fatal("incorrect pairing response")
	}
	traceCheck(t, denied, "pair/invalidCode/")
}

func TestConfirmationDoesNotRetryRefusalOrInvalidResponses(t *testing.T) {
	for _, tc := range []struct {
		name, mode, outcome, typ, dimensions string
		err                                  error
		info                                 *pb.FrameInfo
	}{
		{"zero width", "auto", "invalidDimensions", "frameInfo", "invalid", nil, &pb.FrameInfo{Name: "sensitive", ScreenHeight: 1}},
		{"large height", "auto", "invalidDimensions", "frameInfo", "invalid", nil, &pb.FrameInfo{ScreenWidth: 1, ScreenHeight: 16385}},
		{"negative width", "auto", "invalidDimensions", "frameInfo", "invalid", nil, &pb.FrameInfo{ScreenWidth: -1, ScreenHeight: 12}},
		{"declined", "auto", "refused", "none", "unknown", sdg.ErrRefused, nil},
		{"declined with EOF", "auto", "refused", "none", "unknown", errors.Join(sdg.ErrRefused, io.EOF), nil},
		{"denied", "auto", "refused", "none", "unknown", &frameo.FrameError{Code: pb.Error_UNAUTHORIZED}, nil},
		{"unauthenticated", "auto", "auth", "none", "unknown", sdg.ErrKeyMismatch, nil},
		{"tampered", "auto", "auth", "none", "unknown", sdg.ErrDecrypt, nil},
		{"canceled", "auto", "canceled", "none", "unknown", context.Canceled, nil},
		{"local only", "local", "timeout", "none", "unknown", context.DeadlineExceeded, nil},
		{"relay only", "relay", "timeout", "none", "unknown", context.DeadlineExceeded, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := pairingDeps(t)
			s := &fakeSession{info: tc.info, infoErr: tc.err}
			route := "local"
			if tc.mode == "relay" {
				route = "relay"
			}
			d.connect = func(_ context.Context, _ *config.Config, _ sdg.PeerID, mode string) (frameSession, string, error) {
				if mode != tc.mode || s.closed {
					t.Fatal("unexpected reconnection")
				}
				return s, route, nil
			}
			r := execute(request{Operation: "pair", Code: "1234567890", Network: tc.mode}, d)
			if r.OK || r.Error.Code != "PAIR_CONFIRMATION_FAILED" || r.Config == nil || s.infoCalls != 1 || !s.closed || s.sendCalls+s.permissionCalls != 0 {
				t.Fatal("unconfirmed pairing succeeded or retried")
			}
			traceCheck(t, r, "pair/ok/", "getInfo/"+tc.outcome+"/"+route)
			if e := r.Trace[1]; e.InfoType != tc.typ || e.Dimensions != tc.dimensions {
				t.Fatal("incorrect classification")
			}
		})
	}
}

type deadlineInfo struct {
	*fakeSession
	t *testing.T
}

func (s deadlineInfo) GetInfo(ctx context.Context) (*pb.FrameInfo, error) {
	end, ok := ctx.Deadline()
	if !ok || time.Until(end) <= 0 || time.Until(end) > 7*time.Second {
		s.t.Fatal("no time reserved for relay")
	}
	return nil, context.DeadlineExceeded
}

func TestConfirmationSuccessfulReadOnlyFallback(t *testing.T) {
	for _, op := range []string{"pair", "info"} {
		t.Run(op, func(t *testing.T) {
			d := pairingDeps(t)
			first := deadlineInfo{&fakeSession{}, t}
			second := &fakeSession{info: &pb.FrameInfo{ScreenWidth: 1, ScreenHeight: 16384}}
			d.connect = func(ctx context.Context, _ *config.Config, peer sdg.PeerID, mode string) (frameSession, string, error) {
				if peer != fixturePeer() {
					t.Fatal("changed peer")
				}
				if mode == "auto" {
					return first, "local", nil
				}
				if mode != "relay" || !first.closed || second.closed || ctx.Err() != nil {
					t.Fatal("wrong fallback")
				}
				return second, "relay", nil
			}
			r := execute(request{Operation: op, Config: fixtureConfig(), Code: "1234567890", Peer: fixturePeer().String()}, d)
			if !r.OK || r.Result.(map[string]any)["route"] != "relay" || !second.closed || second.infoCalls != 1 || second.permissionCalls+first.permissionCalls+second.sendCalls+first.sendCalls != 0 {
				t.Fatal("failed read-only fallback")
			}
			want := []string{"getInfo/timeout/local", "getInfo/ok/relay"}
			if op == "pair" {
				want = append([]string{"pair/ok/"}, want...)
			}
			traceCheck(t, r, want...)
		})
	}
}

func TestConfirmationPartialRepairKeepsPreviousName(t *testing.T) {
	cfg := fixtureConfig()
	d := pairingDeps(t)
	d.connect = func(ctx context.Context, _ *config.Config, _ sdg.PeerID, _ string) (frameSession, string, error) {
		end, ok := ctx.Deadline()
		if !ok || time.Until(end) > 25*time.Second {
			t.Fatal("unbounded confirmation after pairing")
		}
		return nil, "", context.DeadlineExceeded
	}
	r := execute(request{Operation: "pair", Code: "1234567890", Peer: fixturePeer().String(), Config: cfg}, d)
	if r.OK || r.Config == nil || r.Config.Frames[cfg.DefaultFrame].Name != "Fixture" || !reflect.DeepEqual(cfg, fixtureConfig()) {
		t.Fatal("partial repair lost the existing name")
	}
}

func TestConfirmationMissingReplyAndFallbackShareDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		d := pairingDeps(t)
		count := 0
		d.connect = func(ctx context.Context, cfg *config.Config, _ sdg.PeerID, mode string) (frameSession, string, error) {
			count++
			route := "local"
			if mode == "relay" {
				route = "relay"
			}
			wire := &scriptedWire{replies: make(chan []byte, 4), done: make(chan struct{})}
			wire.onSend = func(message []byte) [][]byte {
				if binary.BigEndian.Uint32(message[4:8]) != frameo.TypeGetInfo {
					t.Fatal("unrequested protocol command")
				}
				if route == "local" {
					return [][]byte{adapterFrame(t, frameo.TypeClientInfo, &pb.ClientInfo{Name: "sensitive"})}
				}
				return [][]byte{adapterFrame(t, 0x7654321, &pb.ClientInfo{Name: "sensitive"})}
			}
			return newFrameClient(wire, cfg, policyFromContext(ctx)), route, nil
		}
		start := time.Now()
		r := execute(request{Operation: "pair", Code: "1234567890"}, d)
		if elapsed := time.Since(start); r.OK || r.Config == nil || elapsed != 25*time.Second || count != 2 {
			t.Fatalf("incorrect confirmation deadline %v or calls %d", elapsed, count)
		}
		traceCheck(t, r, "pair/ok/", "getInfo/timeout/local", "getInfo/timeout/relay")
		if r.Trace[1].InfoType != "clientInfo" || r.Trace[1].MS != 7000 || r.Trace[2].InfoType != "other" || r.Trace[2].MS != 18000 {
			t.Fatal("unexpected response type or timing")
		}
	})
}

type introWire struct {
	*scriptedWire
	hang  bool
	asked atomic.Int32
}

func (w *introWire) Send(ctx context.Context, b []byte) error {
	if binary.BigEndian.Uint32(b[4:8]) == frameo.TypeClientInfo {
		w.asked.Add(1)
		if w.hang {
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	}
	return w.scriptedWire.Send(ctx, b)
}

func TestConfirmationLateIntroductionBoundedAndOptional(t *testing.T) {
	for _, tc := range []struct {
		name             string
		delay, timeSpent time.Duration
		hang             bool
		status           string
	}{
		{"no question", 0, 200 * time.Millisecond, false, ""},
		{"late", 125 * time.Millisecond, 125 * time.Millisecond, false, "ok"},
		{"blocked", 50 * time.Millisecond, 1050 * time.Millisecond, true, "timeout"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				d := pairingDeps(t)
				wire := &introWire{scriptedWire: &scriptedWire{replies: make(chan []byte, 8), done: make(chan struct{})}, hang: tc.hang}
				wire.onSend = func(message []byte) [][]byte {
					if binary.BigEndian.Uint32(message[4:8]) != frameo.TypeGetInfo {
						t.Fatal("unexpected outbound command")
					}
					if tc.delay != 0 {
						ask := adapterFrame(t, frameo.TypeGetInfo, &pb.GetInfo{})
						time.AfterFunc(tc.delay, func() {
							wire.replies <- ask
							if tc.hang {
								wire.replies <- ask
							}
						})
					}
					return [][]byte{adapterFrame(t, frameo.TypeFrameInfo, &pb.FrameInfo{ScreenWidth: 400, ScreenHeight: 300})}
				}
				d.connect = func(ctx context.Context, cfg *config.Config, _ sdg.PeerID, _ string) (frameSession, string, error) {
					return newFrameClient(wire, cfg, policyFromContext(ctx)), "local", nil
				}
				start := time.Now()
				r := execute(request{Operation: "pair", Code: "1234567890"}, d)
				if elapsed := time.Since(start); !r.OK || elapsed != tc.timeSpent {
					t.Fatalf("introduction improperly blocked pairing %v", elapsed)
				}
				if tc.status == "" {
					traceCheck(t, r, "pair/ok/", "getInfo/ok/local")
					if wire.asked.Load() != 0 {
						t.Fatal("unrequested client name")
					}
				} else {
					traceCheck(t, r, "pair/ok/", "introduction/"+tc.status+"/local", "getInfo/ok/local")
					if wire.asked.Load() != 1 {
						t.Fatal("missing or concurrent introductions")
					}
				}
			})
		})
	}
}

func TestConfirmationConnectionRoutes(t *testing.T) {
	for _, tc := range []struct {
		name, mode           string
		lookup, local, relay error
		phases               []string
		success              bool
	}{
		{"auto discovered", "auto", nil, nil, nil, []string{"mdns/ok/local", "dial/ok/local", "getInfo/ok/local"}, true},
		{"mdns unavailable", "auto", mdns.ErrNotFound, nil, nil, []string{"mdns/notFound/local", "dial/ok/relay", "getInfo/ok/relay"}, true},
		{"LAN timeout", "auto", nil, context.DeadlineExceeded, nil, []string{"mdns/ok/local", "dial/timeout/local", "dial/ok/relay", "getInfo/ok/relay"}, true},
		{"relay fails", "relay", nil, nil, errors.New("sensitive 192.0.2.1"), []string{"dial/failed/relay"}, false},
		{"local only", "local", mdns.ErrNotFound, nil, nil, []string{"mdns/notFound/local"}, false},
		{"key mismatch", "auto", nil, sdg.ErrKeyMismatch, nil, []string{"mdns/ok/local", "dial/auth/local"}, false},
		{"refused", "auto", nil, errors.Join(sdg.ErrRefused, io.EOF), nil, []string{"mdns/ok/local", "dial/refused/local"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := failIfNetwork(t)
			d.connect = func(ctx context.Context, cfg *config.Config, _ sdg.PeerID, mode string) (frameSession, string, error) {
				wire := &scriptedWire{replies: make(chan []byte, 4), done: make(chan struct{})}
				wire.onSend = func(message []byte) [][]byte {
					return [][]byte{adapterFrame(t, frameo.TypeFrameInfo, &pb.FrameInfo{ScreenWidth: 400, ScreenHeight: 300})}
				}
				routes := frameRoutes{
					lookup: func(ctx context.Context) (mdns.Service, error) {
						return mdns.Service{Addrs: []netip.Addr{netip.MustParseAddr("192.0.2.1")}, Port: 345}, tc.lookup
					},
					local: func(ctx context.Context, ep sdg.Endpoint) (frameo.Transport, error) { return wire, tc.local },
					relay: func(ctx context.Context) (frameo.Transport, error) { return wire, tc.relay },
				}
				return connectVia(ctx, cfg, mode, routes)
			}
			r := execute(request{Operation: "info", Config: fixtureConfig(), Network: tc.mode}, d)
			if r.OK != tc.success {
				t.Fatal("unexpected route result")
			}
			traceCheck(t, r, tc.phases...)
		})
	}
}

func TestConfirmationOnlyRespondsToRequestedIntroduction(t *testing.T) {
	wire := &scriptedWire{replies: make(chan []byte, 4), done: make(chan struct{})}
	var intros atomic.Int32
	wire.onSend = func(message []byte) [][]byte {
		switch binary.BigEndian.Uint32(message[4:8]) {
		case frameo.TypeGetInfo:
			return [][]byte{adapterFrame(t, frameo.TypeGetInfo, &pb.GetInfo{}), adapterFrame(t, frameo.TypeFrameInfo, &pb.FrameInfo{Name: "sensitive", ScreenWidth: 1920, ScreenHeight: 1080})}
		case frameo.TypeClientInfo:
			var intro pb.ClientInfo
			if proto.Unmarshal(message[8:], &intro) != nil || intro.Name != "sensitive" {
				t.Error("lost sender introduction")
			}
			intros.Add(1)
			return nil
		default:
			t.Error("unexpected permission or media request")
			return nil
		}
	}
	d := pairingDeps(t)
	d.connect = func(ctx context.Context, cfg *config.Config, _ sdg.PeerID, _ string) (frameSession, string, error) {
		return newFrameClient(wire, cfg, policyFromContext(ctx)), "local", nil
	}
	r := execute(request{Operation: "pair", Code: "1234567890", Name: "sensitive"}, d)
	if !r.OK || intros.Load() != 1 {
		t.Fatal("introduction not completed before returning")
	}
	traceCheck(t, r, "pair/ok/", "introduction/ok/local", "getInfo/ok/local")
}

func TestConfirmationMalformedOrRefusedReplies(t *testing.T) {
	bad := adapterFrame(t, frameo.TypeFrameInfo, &pb.FrameInfo{})
	bad = append(bad, 0xff)
	ack := adapterFrame(t, frameo.TypeAcknowledgeReceipt, &pb.AcknowledgeReceipt{Error: &pb.Error{Code: pb.Error_DECLINED}})
	for _, tc := range []struct {
		name, typ, outcome string
		reply              []byte
	}{
		{"malformed", "malformed", "malformed", bad},
		{"bad prefix", "malformed", "malformed", auditPrefix(adapterFrame(t, frameo.TypeFrameInfo, galleryInfo(true)), 17)},
		{"denied", "ack", "refused", ack},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := pairingDeps(t)
			wire := &scriptedWire{replies: make(chan []byte, 4), done: make(chan struct{})}
			wire.onSend = func(message []byte) [][]byte { return [][]byte{tc.reply} }
			d.connect = func(ctx context.Context, cfg *config.Config, _ sdg.PeerID, mode string) (frameSession, string, error) {
				if mode != "auto" {
					t.Fatal("unexpected relay retry")
				}
				return newFrameClient(wire, cfg, policyFromContext(ctx)), "local", nil
			}
			r := execute(request{Operation: "pair", Code: "1234567890"}, d)
			if r.OK || r.Config == nil || r.Error.Code != "PAIR_CONFIRMATION_FAILED" {
				t.Fatal("accepted malformed reply")
			}
			traceCheck(t, r, "pair/ok/", "getInfo/"+tc.outcome+"/local")
			if r.Trace[1].InfoType != tc.typ || r.Trace[1].Dimensions != "unknown" {
				t.Fatal("incorrect reply type")
			}
		})
	}
}
