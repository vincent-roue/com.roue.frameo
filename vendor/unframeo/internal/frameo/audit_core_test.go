// SPDX-License-Identifier: GPL-3.0-or-later
package frameo

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestAuditCorePrefix(t *testing.T) {
	for _, p := range []uint32{0, 17, 18, 19, 20, 21, 0xffffffff} {
		bag := encodeFrameBytes(TypeFrameInfo, []byte{1, 2, 3})
		if binary.BigEndian.Uint32(bag[:4]) != 18 {
			t.Fatal("outbound prefix changed")
		}
		binary.BigEndian.PutUint32(bag[:4], p)
		parsed, err := decodeFrame(bag)
		allowed := p == 18 || p == 20
		if (err == nil) != allowed || err == nil && (parsed.Type != TypeFrameInfo || !bytes.Equal(parsed.Payload, []byte{1, 2, 3})) {
			t.Errorf("prefix %d failed, error %v", p, err)
		}
	}
	if _, err := decodeFrame([]byte{0, 0, 0, 20}); err == nil {
		t.Error("short frame accepted")
	}
}
func TestAuditCoreMultipart(t *testing.T) {
	for _, pre := range []uint32{18, 20} {
		payload := bytes.Repeat([]byte{10, 0}, 20000)
		msg := encodeFrameBytes(TypeAllMediaMetaData, payload)
		binary.BigEndian.PutUint32(msg[:4], pre)
		parts, err := split(msg, 7)
		if err != nil || len(parts) < 2 {
			t.Fatal("expected split")
		}
		r := newReassembler(1 << 20)
		var result []byte
		for _, part := range parts {
			if binary.BigEndian.Uint32(part[:4]) != 18 {
				t.Fatal("outbound part prefix changed")
			}
			binary.BigEndian.PutUint32(part[:4], pre)
			frame, err := decodeFrame(part)
			if err != nil {
				t.Fatal(err)
			}
			result, err = r.add(frame.Payload)
			if err != nil {
				t.Fatal(err)
			}
		}
		inner, err := decodeFrame(result)
		if err != nil || inner.Type != TypeAllMediaMetaData || !bytes.Equal(inner.Payload, payload) {
			t.Fatalf("inner decoding failed: %v", err)
		}
	}
}
