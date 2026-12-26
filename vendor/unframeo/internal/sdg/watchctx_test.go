// SPDX-License-Identifier: GPL-3.0-or-later
package sdg

import (
	"context"
	"net"
	"testing"
	"testing/synctest"
	"time"
)

// Dial cancels its shared context as soon as the winning dial returns.
// That cancellation must never close a socket already handed to the caller.
func TestStoppedDialWatcherLeavesWinningSocketOpen(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for range 64 {
			winner, peer := net.Pipe()
			ctx, cancel := context.WithCancel(context.Background())
			stop := watchCtx(ctx, winner)
			stop()
			cancel()
			synctest.Wait()
			// net.Pipe returns io.ErrClosedPipe from SetDeadline on a closed pipe.
			err := winner.SetDeadline(time.Time{})
			_ = winner.Close()
			_ = peer.Close()
			if err != nil {
				t.Fatalf("cancellation closed a successful connection after handoff: %v", err)
			}
		}
	})
}

func TestActiveDialWatcherStillInterruptsBlockedReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		winner, peer := net.Pipe()
		defer winner.Close()
		defer peer.Close()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		stop := watchCtx(ctx, winner)
		defer stop()
		interrupted := make(chan error, 1)
		go func() { _, err := winner.Read(make([]byte, 1)); interrupted <- err }()
		synctest.Wait()
		select {
		case <-interrupted:
			t.Fatal("connection closed before cancellation")
		default:
		}
		cancel()
		synctest.Wait()
		select {
		case err := <-interrupted:
			if err == nil {
				t.Fatal("read completed without data")
			}
		default:
			t.Fatal("active cancellation failed to interrupt the read")
		}
	})
}
