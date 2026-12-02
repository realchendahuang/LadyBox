package guestd

import (
	"encoding/binary"
	"fmt"
	"io"
)

const (
	ptyHeaderSize          = 5
	ptyMaxHandshakePayload = 64 << 10
	ptyMaxFramePayload     = 4 << 20
	ptyWriteChunkSize      = 32 << 10
)

func writePTYFrame(w io.Writer, frameType byte, payload []byte) error {
	if len(payload) > ptyMaxFramePayload {
		return fmt.Errorf("pty frame payload too large: %d", len(payload))
	}
	if len(payload) <= 64<<10 {
		buf := make([]byte, ptyHeaderSize+len(payload))
		buf[0] = frameType
		binary.BigEndian.PutUint32(buf[1:5], uint32(len(payload)))
		copy(buf[ptyHeaderSize:], payload)
		return writeFull(w, buf)
	}
	var hdr [ptyHeaderSize]byte
	hdr[0] = frameType
	binary.BigEndian.PutUint32(hdr[1:5], uint32(len(payload)))
	if err := writeFull(w, hdr[:]); err != nil {
		return err
	}
	return writeFull(w, payload)
}

func readPTYFrame(r io.Reader, maxLen uint32) (byte, []byte, error) {
	var hdr [ptyHeaderSize]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	frameType := hdr[0]
	length := binary.BigEndian.Uint32(hdr[1:5])
	if length > maxLen {
		return 0, nil, fmt.Errorf("pty frame too large: %d > %d", length, maxLen)
	}
	if length == 0 {
		return frameType, nil, nil
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	return frameType, payload, nil
}
