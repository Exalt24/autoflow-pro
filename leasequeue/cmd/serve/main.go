// Command serve runs the queue's HTTP API on the in-memory store, for trying the routes on one machine.
//
//	PRODUCER_TOKEN=... WORKER_TOKEN=... go run ./cmd/serve
package main

import (
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/Exalt24/autoflow-pro/leasequeue"
	"github.com/Exalt24/autoflow-pro/leasequeue/httpapi"
)

type wallClock struct{}

func (wallClock) Now() time.Time { return time.Now() }

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	producer, worker := os.Getenv("PRODUCER_TOKEN"), os.Getenv("WORKER_TOKEN")
	if producer == "" || worker == "" || producer == worker {
		log.Error("set PRODUCER_TOKEN and WORKER_TOKEN to two different values")
		os.Exit(2)
	}
	store, err := leasequeue.NewMemory(wallClock{}, leasequeue.Config{MaxAttempts: 5, BaseBackoff: time.Second, MaxBackoff: time.Minute})
	if err != nil {
		log.Error("store", "err", err)
		os.Exit(1)
	}
	server := &http.Server{
		Addr:              "127.0.0.1:8088",
		Handler:           httpapi.New(store, map[string]httpapi.Role{producer: httpapi.Producer, worker: httpapi.Worker}, log),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
	}
	log.Info("listening", "addr", server.Addr)
	log.Error("stopped", "err", server.ListenAndServe())
}
