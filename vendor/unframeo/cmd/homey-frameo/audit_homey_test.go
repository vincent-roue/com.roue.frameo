// SPDX-License-Identifier: GPL-3.0-or-later
package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"github.com/borje/unframeo/internal/config"
	"github.com/borje/unframeo/internal/frameo"
	"github.com/borje/unframeo/internal/frameo/pb"
	"github.com/borje/unframeo/internal/sdg"
	"google.golang.org/protobuf/proto"
	"os"
	"testing"
)

func auditPrefix(b []byte, p uint32) []byte { binary.BigEndian.PutUint32(b[:4], p); return b }
func auditParts(t *testing.T, b []byte, outer, inner uint32) [][]byte {
	parts := adapterParts(t, auditPrefix(b, inner), 42)
	if len(parts) < 2 {
		t.Fatal("expected multipart input")
	}
	for _, p := range parts {
		auditPrefix(p, outer)
	}
	parts[0], parts[1] = parts[1], parts[0]
	return parts
}
func auditItems(n int, visible bool) []*pb.MediaMetaData {
	items := make([]*pb.MediaMetaData, n)
	for i := range items {
		items[i] = &pb.MediaMetaData{MediaId: int64(i + 1), CaptureDate: 1793718000000, ReceiveDate: 1793718000000, IsVisible: visible}
	}
	return items
}
func TestAuditHomeyPrefixes(t *testing.T) {
	for _, prefixes := range [][2]uint32{{18, 18}, {20, 20}, {18, 20}, {20, 18}} {
		outer, inner := prefixes[0], prefixes[1]
		for _, op := range []string{"info", "listMedia", "getMedia", "setMediaVisible", "send"} {
			t.Run(fmt.Sprintf("%s-outer%d-inner%d", op, outer, inner), func(t *testing.T) {
				data := append(fixturePNG(t), bytes.Repeat([]byte{0}, 38000)...)
				wire := &scriptedWire{replies: make(chan []byte, 64), done: make(chan struct{})}
				visible := true
				calls := 0
				var emitted []byte
				wire.onSend = func(message []byte) [][]byte {
					calls++
					if binary.BigEndian.Uint32(message[:4]) != 18 {
						t.Error("outbound prefix changed")
					}
					plain := func(kind int32, m proto.Message) []byte { return auditPrefix(adapterFrame(t, kind, m), outer) }
					ack := func(id int64) [][]byte {
						return [][]byte{plain(frameo.TypeAcknowledgeReceipt, &pb.AcknowledgeReceipt{AcknowledgeId: id})}
					}
					switch int32(binary.BigEndian.Uint32(message[4:8])) {
					case frameo.TypeGetInfo:
						return [][]byte{plain(frameo.TypeFrameInfo, galleryInfo(true))}
					case frameo.TypeGetAllMediaMetaData:
						return auditParts(t, adapterFrame(t, frameo.TypeAllMediaMetaData, &pb.AllMediaMetaData{MediaMetaDataItems: auditItems(2000, visible)}), outer, inner)
					case frameo.TypeGetMedia:
						header := plain(frameo.TypeMedia, &pb.Media{Id: 123, Size: int32(len(data)), FileExtension: "png"})
						parts := auditParts(t, adapterFrame(t, frameo.TypeMediaDataSegment, &pb.MediaDataSegment{Data: data}), outer, inner)
						return append([][]byte{header}, parts...)
					case frameo.TypeChangeMediaVisibility:
						var change pb.ChangeMediaVisibility
						if err := proto.Unmarshal(message[8:], &change); err != nil || len(change.GetMediaIds()) != 1 || change.GetMediaIds()[0] != 123 || change.GetIsVisible() {
							t.Fatal("incorrect synthetic visibility request")
						}
						visible = false
						return ack(change.GetRequiresAcknowledgeReceiptId())
					case frameo.TypeMedia:
						return nil
					case frameo.TypeMediaDataSegment:
						var segment pb.MediaDataSegment
						if err := proto.Unmarshal(message[8:], &segment); err != nil {
							t.Fatal(err)
						}
						emitted = append(emitted, segment.GetData()...)
						if id := segment.GetRequiresAcknowledgeReceiptId(); id != 0 {
							return ack(id)
						}
						return nil
					default:
						t.Fatal("unexpected message type")
						return nil
					}
				}
				deps := failIfNetwork(t)
				deps.connect = func(ctx context.Context, cfg *config.Config, _ sdg.PeerID, _ string) (frameSession, string, error) {
					return newFrameClient(wire, cfg, policyFromContext(ctx)), "local", nil
				}
				req := request{Operation: op, Config: fixtureConfig(), MediaID: "123"}
				if op == "send" || op == "getMedia" {
					req.Path = emptyPreviewFile(t)
				}
				if op == "send" {
					if err := os.WriteFile(req.Path, data, 0600); err != nil {
						t.Fatal(err)
					}
				}
				if op == "setMediaVisible" {
					v := false
					req.Visible = &v
				}
				r := execute(req, deps)
				if !r.OK || r.Config != nil {
					t.Fatalf("simulated %s failed: %#v", op, r.Error)
				}
				result := r.Result.(map[string]any)
				switch op {
				case "info":
					if result["protocolConfirmed"] != true || calls != 1 {
						t.Error("info not confirmed")
					}
				case "listMedia":
					if result["count"] != 2000 || calls != 2 {
						t.Error("inventory mismatch")
					}
				case "setMediaVisible":
					if visible || calls != 4 || result["verified"] != true || result["acknowledged"] != true {
						t.Error("visibility not verified")
					}
				case "getMedia":
					if b, err := os.ReadFile(req.Path); err != nil || !bytes.Equal(b, data) || calls != 2 {
						t.Error("preview content mismatch")
					}
				case "send":
					if !bytes.Equal(emitted, data) || result["confirmed"] != true {
						t.Error("unconfirmed or mismatched send bytes")
					}
				}
			})
		}
	}
}
func TestAuditRefuseBadPrefix(t *testing.T) {
	for _, bad := range []uint32{0, 17, 19, 21, 0xffffffff} {
		msg := func() []byte {
			return adapterFrame(t, frameo.TypeAllMediaMetaData, &pb.AllMediaMetaData{MediaMetaDataItems: auditItems(2000, true)})
		}
		for _, parts := range [][][]byte{{auditPrefix(adapterFrame(t, frameo.TypeFrameInfo, galleryInfo(false)), bad)}, auditParts(t, msg(), 20, bad), auditParts(t, msg(), bad, 20)} {
			wire := &sequenceWire{messages: parts}
			transport := &boundedTransport{Transport: wire, policy: policyForOperation("listMedia", 0)}
			if b, err := transport.Recv(context.Background()); err == nil || b != nil || !wire.closed {
				t.Errorf("accepted invalid prefix %d", bad)
			}
		}
	}
}
func TestAuditRetainBudgets(t *testing.T) {
	meta := adapterFrame(t, frameo.TypeAllMediaMetaData, &pb.AllMediaMetaData{MediaMetaDataItems: auditItems(maxGalleryItems+1, true)})
	for _, op := range []string{"listMedia", "setMediaVisible"} {
		wire := &sequenceWire{messages: auditParts(t, meta, 20, 20)}
		transport := &boundedTransport{Transport: wire, policy: policyForOperation(op, 0)}
		if b, err := transport.Recv(context.Background()); err == nil || b != nil || !wire.closed {
			t.Fatal("unexpected acceptance of oversized inventory")
		}
	}
}
