package cage

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/miekg/dns"
)

var gateProxyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 32*1024)
		return &b
	},
}

func copyWithGateProxyPool(dst io.Writer, src io.Reader) (int64, error) {
	bufPtr := gateProxyBufPool.Get().(*[]byte)
	defer gateProxyBufPool.Put(bufPtr)
	return io.CopyBuffer(dst, struct{ io.Reader }{src}, *bufPtr)
}

// GateProxy adapts explicit HTTP proxy clients to the existing egress gate.
// It never uses host DNS or a direct transport, and exposes no gate controls.
// token is a dedicated workload credential, not the upstream proxy credential.
func GateProxy(gate *EgressGate, token string) (http.Handler, error) {
	return GateProxyWithPeerCheck(gate, token, nil)
}

// GateProxyWithPeerCheck also admits kernel-verified local sandbox connections
// when peerCheck returns true and no Proxy-Authorization header was supplied,
// avoiding proxy credential fingerprints in workload environment variables.
func GateProxyWithPeerCheck(gate *EgressGate, token string, peerCheck func(remoteAddr string) bool) (http.Handler, error) {
	if len(token) != 64 || strings.Trim(token, "0123456789abcdef") != "" {
		return nil, errors.New("invalid workload proxy credential")
	}
	authorization := []byte("Basic " + base64.StdEncoding.EncodeToString([]byte("proxy:"+token)))
	// Existing remote sessions may still have the previous username in their environment.
	legacyAuthorization := []byte("Basic " + base64.StdEncoding.EncodeToString([]byte("cage:"+token)))
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, ErrGateClosed
		}
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return nil, ErrGateClosed
		}
		if ip, err := netip.ParseAddr(host); err == nil {
			return gate.DialContext(ctx, "tcp", netip.AddrPortFrom(ip, uint16(p)).String())
		}
		if _, ok := dns.IsDomainName(host); !ok {
			return nil, ErrGateClosed
		}
		query := new(dns.Msg).SetQuestion(dns.Fqdn(host), dns.TypeA)
		reply, err := gate.ExchangeDNS(ctx, query)
		if err != nil || reply == nil || reply.Rcode != dns.RcodeSuccess {
			return nil, ErrGateClosed
		}
		hasPublic := false
		for _, rr := range reply.Answer {
			switch record := rr.(type) {
			case *dns.A:
				ip, ok := netip.AddrFromSlice(record.A.To4())
				if !ok || !gate.Allows("tcp", netip.AddrPortFrom(ip, uint16(p))) {
					return nil, ErrGateClosed
				}
				hasPublic = true
			case *dns.AAAA:
				return nil, ErrGateClosed
			}
		}
		if !hasPublic {
			return nil, ErrGateClosed
		}
		return gate.dialDNS(ctx, "tcp", net.JoinHostPort(strings.TrimSuffix(host, "."), port))
	}
	transport := &http.Transport{Proxy: nil, DialContext: dial, MaxIdleConns: 64, MaxIdleConnsPerHost: 16, IdleConnTimeout: 30 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second, TLSHandshakeTimeout: 10 * time.Second}
	slots := make(chan struct{}, 256)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		provided := []byte(r.Header.Get("Proxy-Authorization"))
		authenticated := false
		if len(provided) > 0 {
			authenticated = subtle.ConstantTimeCompare(provided, authorization)|subtle.ConstantTimeCompare(provided, legacyAuthorization) == 1
		} else if peerCheck != nil {
			authenticated = peerCheck(r.RemoteAddr)
		}
		if !authenticated {
			w.Header().Set("Proxy-Authenticate", `Basic realm="proxy"`)
			http.Error(w, "proxy authentication required", http.StatusProxyAuthRequired)
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			http.Error(w, "busy", 503)
			return
		}
		if r.Method == http.MethodConnect {
			ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
			upstream, err := dial(ctx, "tcp", r.Host)
			cancel()
			if err != nil {
				http.Error(w, "egress unavailable", http.StatusForbidden)
				return
			}
			defer upstream.Close()
			client, buffer, err := w.(http.Hijacker).Hijack()
			if err != nil {
				return
			}
			defer client.Close()
			_ = client.SetDeadline(time.Time{})
			if _, err = buffer.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
				return
			}
			if err = buffer.Flush(); err != nil {
				return
			}
			done := make(chan struct{})
			go func() {
				defer close(done)
				// A client may signal end-of-request with FIN and still await a reply.
				if n := buffer.Reader.Buffered(); n > 0 {
					if _, err := io.CopyN(upstream, buffer.Reader, int64(n)); err != nil {
						_ = upstream.Close()
						return
					}
				}
				if _, err := copyWithGateProxyPool(upstream, client); err != nil || closeWrite(upstream) != nil {
					_ = upstream.Close()
				}
			}()
			_, _ = copyWithGateProxyPool(client, upstream)
			_ = upstream.Close()
			_ = client.Close()
			<-done
			return
		}
		if r.URL.Scheme != "http" || r.URL.Host == "" || r.URL.User != nil || r.URL.Fragment != "" {
			http.Error(w, "explicit HTTP proxy required", 400)
			return
		}
		request := r.Clone(r.Context())
		request.RequestURI = ""
		request.Host = request.URL.Host
		stripProxyHeaders(request.Header)
		response, err := transport.RoundTrip(request)
		if err != nil {
			http.Error(w, "egress unavailable", http.StatusForbidden)
			return
		}
		defer response.Body.Close()
		stripProxyHeaders(response.Header)
		for key, values := range response.Header {
			for _, value := range values {
				w.Header().Add(key, value)
			}
		}
		w.WriteHeader(response.StatusCode)
		_, _ = copyWithGateProxyPool(w, response.Body)
	}), nil
}

func stripProxyHeaders(header http.Header) {
	for _, connection := range header.Values("Connection") {
		for _, name := range strings.Split(connection, ",") {
			header.Del(strings.TrimSpace(name))
		}
	}
	for _, name := range []string{"Connection", "Proxy-Connection", "Proxy-Authorization", "Proxy-Authenticate", "Keep-Alive", "TE", "Trailer", "Transfer-Encoding", "Upgrade"} {
		header.Del(name)
	}
}
