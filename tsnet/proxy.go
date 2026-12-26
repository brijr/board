package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httputil"
	"net/url"
)

// newProxy passes requests on to the board. The key shows the board that it is this program that does.
func newProxy(target *url.URL, key string) *httputil.ReverseProxy {
	proxy := httputil.NewSingleHostReverseProxy(target)
	proxy.FlushInterval = -1 // flush SSE events immediately
	origDirector := proxy.Director
	proxy.Director = func(req *http.Request) {
		origHost := req.Host
		origDirector(req)
		// Who is calling is for this program to say, and ReverseProxy adds the address after this
		for _, name := range []string{"X-Forwarded-For", "X-Real-Ip", "Forwarded", "X-Board-Helper"} {
			req.Header.Del(name)
		}
		if key != "" {
			req.Header.Set("X-Board-Helper", key)
		}
		req.Header.Set("X-Forwarded-Proto", "https")
		if origHost != "" {
			req.Header.Set("X-Forwarded-Host", origHost)
		}
	}
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		if errors.Is(err, context.Canceled) {
			return
		}
		http.Error(w, "Board upstream unavailable", http.StatusBadGateway)
	}
	return proxy
}
