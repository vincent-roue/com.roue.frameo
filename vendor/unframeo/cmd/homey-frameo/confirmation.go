// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"github.com/borje/unframeo/internal/config"
	"github.com/borje/unframeo/internal/frameo"
	"github.com/borje/unframeo/internal/frameo/pb"
	"github.com/borje/unframeo/internal/mdns"
	"github.com/borje/unframeo/internal/sdg"
	"google.golang.org/protobuf/proto"
)

// Only constants and a clamped duration may cross this diagnostic boundary.
// In particular, never attach request/config, addresses, payloads or error text.
type phaseEvent struct {
	Phase      string `json:"phase"`
	Outcome    string `json:"outcome"`
	MS         int64  `json:"ms"`
	Route      string `json:"route,omitempty"`
	InfoType   string `json:"infoType,omitempty"`
	Dimensions string `json:"dimensions,omitempty"`
}

type phaseTrace []phaseEvent

func (tr *phaseTrace) add(e phaseEvent) {
	if tr == nil || len(*tr) >= 12 {
		return
	}
	if e.Route != "local" && e.Route != "relay" {
		e.Route = ""
	}
	*tr = append(*tr, e)
}

func phase(name, route string, start time.Time, err error) phaseEvent {
	return phaseEvent{Phase: name, Route: route, Outcome: classify(err), MS: min(75000, max(0, time.Since(start).Milliseconds()))}
}

func classify(err error) string {
	var refused *frameo.FrameError
	var network net.Error
	switch {
	case err == nil:
		return "ok"
	case errors.Is(err, sdg.ErrBadOTP), errors.Is(err, sdg.ErrPairingFailed):
		return "invalidCode"
	case errors.Is(err, sdg.ErrKeyMismatch), errors.Is(err, sdg.ErrDecrypt):
		return "auth"
	case errors.Is(err, sdg.ErrRefused), errors.As(err, &refused):
		return "refused"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, mdns.ErrNotFound):
		return "notFound"
	case errors.Is(err, sdg.ErrProtocol), errors.Is(err, sdg.ErrMessageTooLarge), errors.Is(err, frameo.ErrMalformedInfo):
		return "malformed"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, sdg.ErrPeerTimeout), errors.As(err, &network) && network.Timeout():
		return "timeout"
	default:
		return "failed"
	}
}

// The transport reads replies and answers the frame's own GetInfo on
// different goroutines. Keep one observation per connection, never a body.
type infoProbe struct {
	trace      *phaseTrace
	ctx        context.Context
	mu         sync.Mutex
	lastType   string
	intro      *phaseEvent
	introduced chan struct{}
	attached   bool
}

func (p *infoProbe) introducedName(start time.Time, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.intro == nil {
		e := phase("introduction", "", start, err)
		p.intro = &e
		close(p.introduced)
	}
}

func (p *infoProbe) received(kind int32, payload []byte) error {
	if kind == frameo.TypeGetInfo || kind == frameo.TypeFrameInfo {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch kind {
	case frameo.TypeAcknowledgeReceipt, frameo.TypeRequestPermission + 1:
		p.lastType = "ack"
		// No media or permission operations are in flight on this session.
		// Never interpret an explicit denial as a transport failure to retry.
		var ack pb.AcknowledgeReceipt
		if proto.Unmarshal(payload, &ack) != nil {
			return sdg.ErrProtocol
		}
		if code := ack.GetError().GetCode(); code != pb.Error_NONE {
			return &frameo.FrameError{What: "frame information", Code: code}
		}
	case frameo.TypeClientInfo:
		p.lastType = "clientInfo"
	case frameo.TypeBackupStatus, frameo.TypeRestoreStatus, frameo.TypeCalendarStatuses:
		p.lastType = "status"
	default:
		p.lastType = "other"
	}
	return nil
}

func (p *infoProbe) finish(e phaseEvent, info *pb.FrameInfo) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.intro != nil {
		intro := *p.intro
		intro.Route = e.Route
		p.trace.add(intro)
	}
	e.InfoType, e.Dimensions = p.lastType, "unknown"
	switch {
	case e.Outcome == "malformed":
		e.InfoType = "malformed"
	case e.Outcome == "ok" && info == nil:
		e.Outcome = "malformed"
	case e.Outcome == "ok":
		e.InfoType = "frameInfo"
		if validInfo(info) {
			e.Dimensions = "valid"
		} else {
			e.Outcome, e.Dimensions = "invalidDimensions", "invalid"
		}
	}
	p.trace.add(e)
}

func canRepeatRead(err error) bool {
	switch classify(err) {
	case "timeout":
		return true
	case "failed":
		var network net.Error
		return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, sdg.ErrClosed) || errors.Is(err, net.ErrClosed) || errors.As(err, &network)
	}
	return false
}

// A fresh authenticated channel must address the same paired peer on both
// routes. The optional second attempt repeats only the read, never pairing,
// a permission request, a transfer or a media action.
func confirmInfo(ctx context.Context, req request, cfg *config.Config, peer sdg.PeerID, deps dependencies, tr *phaseTrace) (*pb.FrameInfo, string, error) {
	mode := req.Network
	for {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
		probe := &infoProbe{trace: tr, ctx: ctx, lastType: "none", introduced: make(chan struct{})}
		policy := policyForOperation(req.Operation, 0)
		policy.probe = probe
		client, route, err := deps.connect(context.WithValue(ctx, inboundPolicyKey{}, policy), cfg, peer, mode)
		if err != nil {
			return nil, "", err
		}

		localAuto := route == "local" && mode == "auto"
		readCtx := ctx
		if localAuto {
			// Leave time in the original deadline for the relay even after mDNS
			// (2s) and a slow direct handshake (5s).
			var stop context.CancelFunc
			readCtx, stop = context.WithTimeout(ctx, 7*time.Second)
			defer stop()
		}
		start := time.Now()
		info, err := client.GetInfo(readCtx)
		if err == nil {
			err = readCtx.Err()
		}
		event := phase("getInfo", route, start, err)
		// Allow a short grace period if the frame's request for our name
		// arrives just after its reply. Never initiate this exchange or
		// make it a prerequisite for confirmation.
		if req.Operation == "pair" && err == nil && info != nil && probe.attached {
			select {
			case <-probe.introduced:
			case <-ctx.Done():
			case <-time.After(200 * time.Millisecond):
			}
		}
		_ = client.Close()
		if err == nil && ctx.Err() != nil {
			err = ctx.Err()
			event.Outcome = classify(err)
		}
		probe.finish(event, info)
		if !localAuto || !canRepeatRead(err) || ctx.Err() != nil {
			return info, route, err
		}
		mode = "relay"
	}
}

func readInformation(ctx context.Context, req request, cfg *config.Config, peer sdg.PeerID, deps dependencies) (r response) {
	var tr phaseTrace
	defer func() { r.Trace = tr }()
	info, route, err := confirmInfo(ctx, req, cfg, peer, deps, &tr)
	if err != nil {
		switch classify(err) {
		case "refused":
			return failure("CONNECTION_REFUSED", "The frame refused the information request.")
		case "malformed":
			return failure("INVALID_FRAME_RESPONSE", "The frame returned unreadable information.")
		case "timeout":
			return failure("TIMEOUT", "The frame did not answer within the allowed time.")
		default:
			return networkFailure(err)
		}
	}
	if !validInfo(info) {
		return failure("INVALID_FRAME_RESPONSE", "The frame returned incomplete information.")
	}
	return response{OK: true, Result: infoResult(peer, info, route)}
}

// Keep the actual discovery and authenticated dials injectable for tests
// that exercise route selection without sockets or multicast.
type frameRoutes struct {
	lookup func(context.Context) (mdns.Service, error)
	local  func(context.Context, sdg.Endpoint) (frameo.Transport, error)
	relay  func(context.Context) (frameo.Transport, error)
}

func connectVia(ctx context.Context, cfg *config.Config, network string, routes frameRoutes) (frameSession, string, error) {
	policy := policyFromContext(ctx)
	var tr *phaseTrace
	if policy.probe != nil {
		tr = policy.probe.trace
	}
	if network != "relay" {
		start := time.Now()
		look, cancel := context.WithTimeout(ctx, 2*time.Second)
		found, err := routes.lookup(look)
		cancel()
		addr, ok := found.Addr()
		if err == nil && !ok {
			err = mdns.ErrNotFound
		}
		tr.add(phase("mdns", "local", start, err))
		if err == nil {
			start = time.Now()
			dial, stop := context.WithTimeout(ctx, 5*time.Second)
			var p frameo.Transport
			p, err = routes.local(dial, sdg.Endpoint{Host: addr.String(), Port: found.Port})
			stop()
			tr.add(phase("dial", "local", start, err))
			if err == nil {
				return newFrameClient(p, cfg, policy), "local", nil
			}
		}
		outcome := classify(err)
		if network == "local" || (policy.probe != nil && (outcome == "auth" || outcome == "refused" || outcome == "canceled")) {
			return nil, "", err
		}
	}
	if ctx.Err() != nil {
		return nil, "", ctx.Err()
	}
	start := time.Now()
	p, err := routes.relay(ctx)
	tr.add(phase("dial", "relay", start, err))
	if err != nil {
		return nil, "", err
	}
	return newFrameClient(p, cfg, policy), "relay", nil
}
