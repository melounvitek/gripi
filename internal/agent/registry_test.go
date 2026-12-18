package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRegisterKeepsCommittedReplacementWhenDisplacedCloseFails(t *testing.T) {
	old := newRegistryClient()
	old.closeErr = errors.New("close failed")
	replacement := newRegistryClient()
	var diagnostics bytes.Buffer
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected factory") }, nil)
	registry.SetDiagnostics(&Diagnostics{Enabled: true, Writer: &diagnostics})
	if err := registry.Register("/session", old); err != nil {
		t.Fatal(err)
	}

	if err := registry.Register("/session", replacement); err != nil {
		t.Fatalf("replacement = %v", err)
	}
	if registry.Client("/session") != replacement || replacement.closed() || !old.closed() {
		t.Fatalf("registered=%v replacement_closed=%v old_closed=%v", registry.Client("/session") == replacement, replacement.closed(), old.closed())
	}
	if output := diagnostics.String(); !strings.Contains(output, `"event":"replaced_client_close_failed"`) || !strings.Contains(output, `"session":"/session"`) {
		t.Fatalf("diagnostics = %q", output)
	}
}

func TestRegisterDoesNotReplaceBusyClient(t *testing.T) {
	old := newRegistryClient()
	old.isBusy = true
	replacement := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected factory") }, nil)
	if err := registry.Register("/session", old); err != nil {
		t.Fatal(err)
	}

	if err := registry.Register("/session", replacement); !errors.Is(err, ErrOperationPending) {
		t.Fatalf("replacement = %v", err)
	}
	if registry.Client("/session") != old || old.closed() || replacement.closed() {
		t.Fatalf("old_registered=%v old_closed=%v replacement_closed=%v", registry.Client("/session") == old, old.closed(), replacement.closed())
	}
}

func TestDrainIfIdleAtomicallyStopsNewWork(t *testing.T) {
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected factory") }, nil)
	if err := registry.Register("/session", newRegistryClient()); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- registry.WithClient(context.Background(), "/session", func(Client) error {
			close(started)
			<-release
			return nil
		})
	}()
	<-started
	if got := registry.BusySessionCount(); got != 1 {
		t.Errorf("busy sessions during an admitted operation = %d, want 1", got)
	}
	if registry.DrainIfIdle() {
		t.Fatal("registry drained while an operation was admitted")
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if got := registry.BusySessionCount(); got != 0 {
		t.Fatalf("busy sessions after the operation = %d, want 0", got)
	}
	if !registry.DrainIfIdle() {
		t.Fatal("idle registry did not start draining")
	}
	if err := registry.WithClient(context.Background(), "/session", func(Client) error { return nil }); !errors.Is(err, ErrClientRetiring) {
		t.Fatalf("new work after drain = %v", err)
	}
	if !registry.ResumeAfterFailedShutdown() {
		t.Fatal("failed restart did not reopen admission")
	}
	if err := registry.WithClient(context.Background(), "/session", func(Client) error { return nil }); err != nil {
		t.Fatalf("work after failed restart = %v", err)
	}
}

func TestFailedShutdownResumesAdmissionAfterTimedOutCleanupFinishes(t *testing.T) {
	closeStarted := make(chan struct{})
	releaseClose := make(chan struct{})
	client := newRegistryClient()
	client.closeStarted = closeStarted
	client.releaseClose = releaseClose
	registry := NewRegistry(func(string) (Client, error) { return newRegistryClient(), nil }, nil)
	if err := registry.Register("/session", client); err != nil {
		t.Fatal(err)
	}
	if !registry.DrainIfIdle() {
		t.Fatal("idle registry did not start draining")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Millisecond)
	defer cancel()
	if err := registry.Shutdown(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("shutdown = %v", err)
	}
	<-closeStarted
	if registry.ResumeAfterFailedShutdown() {
		t.Fatal("cleanup was still running")
	}
	close(releaseClose)
	deadline := time.Now().Add(time.Second)
	for {
		err := registry.WithClient(context.Background(), "/new-session", func(Client) error { return nil })
		if err == nil {
			break
		}
		if !errors.Is(err, ErrClientRetiring) || time.Now().After(deadline) {
			t.Fatalf("admission did not resume: %v", err)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestRegistryCreationLanesAndRetirementAreRaceSafe(t *testing.T) {
	creationStarted := make(chan struct{})
	releaseCreation := make(chan struct{})
	created := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { close(creationStarted); <-releaseCreation; return created, nil }, nil)
	createdResult := make(chan error, 1)
	go func() { _, err := registry.EnsureClient("/session"); createdResult <- err }()
	<-creationStarted
	if _, err := registry.EnsureClient("/session"); !errors.Is(err, ErrClientStarting) {
		t.Fatalf("duplicate creation error = %v", err)
	}
	for _, after := range []int64{0, 1} {
		batch := registry.EventsAfter("/session", after)
		if batch.Missed != (after > 0) || batch.LastSeq != 0 || batch.Events == nil || len(batch.Events) != 0 {
			t.Errorf("event poll during creation, after=%d: %#v", after, batch)
		}
	}
	close(releaseCreation)
	if err := <-createdResult; err != nil {
		t.Fatal(err)
	}

	operationStarted := make(chan struct{})
	releaseOperation := make(chan struct{})
	operationDone := make(chan error, 1)
	go func() {
		operationDone <- registry.WithClient(context.Background(), "/session", func(Client) error { close(operationStarted); <-releaseOperation; return nil })
	}()
	<-operationStarted
	if err := registry.WithClient(context.Background(), "/session", func(Client) error { return nil }); !errors.Is(err, ErrOperationPending) {
		t.Fatalf("operation error = %v", err)
	}
	if err := registry.WithInterruptClient(context.Background(), "/session", func(Client) error { return nil }); err != nil {
		t.Fatalf("interrupt lane: %v", err)
	}
	if err := registry.WithBashClient(context.Background(), "/session", func(Client) error { return nil }); err != nil {
		t.Fatalf("bash lane: %v", err)
	}
	close(releaseOperation)
	if err := <-operationDone; err != nil {
		t.Fatal(err)
	}

	closeStarted := make(chan struct{})
	releaseClose := make(chan struct{})
	created.closeStarted = closeStarted
	created.releaseClose = releaseClose
	failureDone := make(chan error, 1)
	go func() {
		failureDone <- registry.WithClient(context.Background(), "/session", func(Client) error { return ErrProcessExited })
	}()
	<-closeStarted
	if _, err := registry.EnsureClient("/session"); !errors.Is(err, ErrClientRetiring) {
		t.Fatalf("retiring error = %v", err)
	}
	for _, after := range []int64{0, 1} {
		batch := registry.EventsAfter("/session", after)
		if batch.Missed != (after > 0) || batch.LastSeq != 0 || batch.Events == nil || len(batch.Events) != 0 {
			t.Errorf("event poll during retirement, after=%d: %#v", after, batch)
		}
	}
	close(releaseClose)
	if err := <-failureDone; !errors.Is(err, ErrProcessExited) {
		t.Fatalf("failure = %v", err)
	}
	if registry.Active("/session") {
		t.Fatal("retired client remained active")
	}
}

func TestRegistryCloseAllCancelsPendingInstallation(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	client := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { close(started); <-release; return client, nil }, nil)
	result := make(chan error, 1)
	go func() { _, err := registry.EnsureClient("/session"); result <- err }()
	<-started
	if err := registry.CloseAll(); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-result; !errors.Is(err, ErrClientStarting) {
		t.Fatalf("creation error = %v", err)
	}
	if !client.closed() {
		t.Fatal("cancelled created client was not closed")
	}
}

func TestRegistryMovePreparationHidesBothPathsAndRollsBack(t *testing.T) {
	client := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return newRegistryClient(), nil }, nil)
	if err := registry.Register("/pending", client); err != nil {
		t.Fatal(err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	moveResult := make(chan error, 1)
	prepareErr := errors.New("migration failed")
	go func() {
		moveResult <- registry.MoveWith("/pending", "/real", func() (func() error, error) { close(started); <-release; return nil, prepareErr })
	}()
	<-started
	if _, err := registry.EnsureClient("/pending"); !errors.Is(err, ErrClientRetiring) {
		t.Fatalf("source during move = %v", err)
	}
	if _, err := registry.EnsureClient("/real"); !errors.Is(err, ErrClientStarting) {
		t.Fatalf("destination during move = %v", err)
	}
	close(release)
	if err := <-moveResult; !errors.Is(err, prepareErr) {
		t.Fatalf("move error = %v", err)
	}
	if !registry.Active("/pending") || registry.Active("/real") {
		t.Fatal("failed move was not rolled back")
	}
}

func TestRegistryMoveCommitsMetadataWhenSourceClientAlreadyDisappeared(t *testing.T) {
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected") }, nil)
	prepared, committed := false, false
	err := registry.MoveWithCommit("/pending", "/real", func() (func() error, error) {
		prepared = true
		return nil, nil
	}, func() { committed = true })
	if err != nil || !prepared || !committed {
		t.Fatalf("prepared=%v committed=%v err=%v", prepared, committed, err)
	}
}

func TestRegistryMoveReplacesAndClosesIdleDestination(t *testing.T) {
	source := newRegistryClient()
	destination := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected") }, nil)
	if err := registry.Register("/pending", source); err != nil {
		t.Fatal(err)
	}
	if err := registry.Register("/real", destination); err != nil {
		t.Fatal(err)
	}
	if err := registry.Move("/pending", "/real"); err != nil {
		t.Fatal(err)
	}
	if registry.Active("/pending") || registry.Client("/real") != source || !destination.closed() || source.closed() {
		t.Fatalf("move did not replace idle destination: pending=%v real=%T sourceClosed=%v destinationClosed=%v", registry.Active("/pending"), registry.Client("/real"), source.closed(), destination.closed())
	}
}

func TestRegistryMoveRejectsBusyDestination(t *testing.T) {
	source := newRegistryClient()
	destination := newRegistryClient()
	destination.isBusy = true
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected") }, nil)
	if err := registry.Register("/pending", source); err != nil {
		t.Fatal(err)
	}
	if err := registry.Register("/real", destination); err != nil {
		t.Fatal(err)
	}
	if err := registry.Move("/pending", "/real"); !errors.Is(err, ErrOperationPending) {
		t.Fatalf("busy destination move error = %v", err)
	}
	if registry.Client("/pending") != source || registry.Client("/real") != destination || destination.closed() {
		t.Fatal("rejected move changed either client")
	}
}

func TestRegistryMoveRollsBackPreparationWhenShutdownCancelsCommit(t *testing.T) {
	client := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return client, nil }, nil)
	if err := registry.Register("/pending", client); err != nil {
		t.Fatal(err)
	}
	prepared, release, rolledBack := make(chan struct{}), make(chan struct{}), make(chan struct{})
	moveResult := make(chan error, 1)
	go func() {
		moveResult <- registry.MoveWith("/pending", "/real", func() (func() error, error) {
			close(prepared)
			<-release
			return func() error { close(rolledBack); return nil }, nil
		})
	}()
	<-prepared
	shutdownResult := make(chan error, 1)
	go func() { shutdownResult <- registry.Shutdown(context.Background()) }()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		registry.mu.Lock()
		closed := registry.closed
		registry.mu.Unlock()
		if closed {
			break
		}
		time.Sleep(time.Millisecond)
	}
	close(release)
	if err := <-moveResult; !errors.Is(err, ErrClientRetiring) {
		t.Fatalf("move error = %v", err)
	}
	select {
	case <-rolledBack:
	case <-time.After(time.Second):
		t.Fatal("cancelled preparation was not rolled back")
	}
	if err := <-shutdownResult; err != nil {
		t.Fatal(err)
	}
}

func TestRegistryShutdownWaitsForCreationAndPermanentlyRejectsClients(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	client := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { close(started); <-release; return client, nil }, nil)
	creation := make(chan error, 1)
	go func() { _, err := registry.EnsureClient("/session"); creation <- err }()
	<-started
	shutdown := make(chan error, 1)
	go func() { shutdown <- registry.Shutdown(context.Background()) }()
	select {
	case err := <-shutdown:
		t.Fatalf("shutdown returned before factory: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	if err := <-creation; !errors.Is(err, ErrClientStarting) {
		t.Fatalf("creation error = %v", err)
	}
	if err := <-shutdown; err != nil {
		t.Fatal(err)
	}
	if !client.closed() {
		t.Fatal("shutdown did not close cancelled client")
	}
	if _, err := registry.EnsureClient("/later"); !errors.Is(err, ErrClientRetiring) {
		t.Fatalf("post-shutdown creation = %v", err)
	}
}

func TestRegistryShutdownCanBeAwaitedAgainAfterContextTimeout(t *testing.T) {
	client := newRegistryClient()
	client.closeStarted = make(chan struct{})
	client.releaseClose = make(chan struct{})
	registry := NewRegistry(func(string) (Client, error) { return client, nil }, nil)
	if err := registry.Register("/session", client); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- registry.Shutdown(ctx) }()
	<-client.closeStarted
	if err := <-result; !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("shutdown error = %v", err)
	}
	close(client.releaseClose)
	if err := registry.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func TestRegistryUsesSettlementAndFiveMinuteIdleBoundary(t *testing.T) {
	now := time.Unix(1_000, 0)
	client := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return client, nil }, func() time.Time { return now })
	if _, err := registry.EnsureClient("/session"); err != nil {
		t.Fatal(err)
	}
	settled := time.Unix(1_100, 0)
	client.setSettled(&settled)
	now = settled.Add(5*time.Minute - time.Nanosecond)
	closed, err := registry.CloseIdleClients(5*time.Minute, now, nil, nil)
	if err != nil || len(closed) != 0 {
		t.Fatalf("closed early: %v %v", closed, err)
	}
	now = settled.Add(5 * time.Minute)
	closed, err = registry.CloseIdleClients(5*time.Minute, now, nil, nil)
	if err != nil || len(closed) != 1 || closed[0] != "/session" {
		t.Fatalf("boundary close: %v %v", closed, err)
	}
}

func TestRegistryContinuesTheEventNumbersOfAnIdleRetiredClient(t *testing.T) {
	now := time.Unix(1_000, 0)
	client := newRegistryClient()
	client.sequence = 20
	replacement := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return replacement, nil }, func() time.Time { return now })
	if err := registry.Register("/session", client); err != nil {
		t.Fatal(err)
	}
	if closed, err := registry.CloseClientIfExpired("/session", time.Second, now.Add(time.Second), nil); err != nil || !closed {
		t.Fatalf("idle retirement = %v, %v", closed, err)
	}
	// A cursor at the retired client's last event, or a page's first poll, missed nothing and stays at that event.
	for after, missed := range map[int64]bool{0: false, 19: true, 20: false, 21: true} {
		if batch := registry.EventsAfter("/session", after); batch.Missed != missed || batch.LastSeq != 20 || batch.Events == nil || len(batch.Events) != 0 {
			t.Errorf("after=%d: %#v; want missed=%v", after, batch, missed)
		}
	}
	if snapshot := registry.LiveSnapshot("/session"); snapshot.EventSequence != 20 {
		t.Errorf("a page loaded without a client starts at %d, want 20", snapshot.EventSequence)
	}

	if _, err := registry.EnsureClient("/session"); err != nil {
		t.Fatal(err)
	}
	if sequence := replacement.EventSequence(); sequence != 20 {
		t.Fatalf("the next client numbers its events after %d, want 20", sequence)
	}
	if closed, err := registry.CloseClientIfIdle("/session"); err != nil || !closed {
		t.Fatalf("replacement close = %v, %v", closed, err)
	}
	if batch := registry.EventsAfter("/session", 20); !batch.Missed {
		t.Errorf("cursor from an earlier client after replacement: %#v; want missed", batch)
	}
}

func TestRegistryKeepsTheEventCursorOfSnapshotsWhileClientsRetireAndStart(t *testing.T) {
	now := time.Unix(1_000, 0)
	client := newRegistryClient()
	client.sequence = 20
	registry := NewRegistry(func(string) (Client, error) { return newRegistryClient(), nil }, func() time.Time { return now })
	if err := registry.Register("/session", client); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	result := make(chan int64, 1)
	go func() {
		for {
			select {
			case <-done:
				result <- 20
				return
			default:
			}
			if sequence := registry.LiveSnapshot("/session").EventSequence; sequence != 20 {
				result <- sequence
				return
			}
		}
	}()
	for range 300 {
		if closed, err := registry.CloseClientIfExpired("/session", time.Second, now.Add(time.Second), nil); err != nil || !closed {
			t.Fatalf("idle retirement = %v, %v", closed, err)
		}
		if _, err := registry.EnsureClient("/session"); err != nil {
			t.Fatal(err)
		}
	}
	close(done)
	if sequence := <-result; sequence != 20 {
		t.Fatalf("a snapshot between clients started at %d, want 20", sequence)
	}
}

func TestRegistryFindsAClientAtItsCurrentPathAfterMove(t *testing.T) {
	registry := NewRegistry(nil, nil)
	client := newRegistryClient()
	if err := registry.Register("/pending", client); err != nil {
		t.Fatal(err)
	}
	if path := registry.PathForClient(client); path != "/pending" {
		t.Fatalf("initial client path = %q", path)
	}
	if err := registry.MoveWithCommit("/pending", "/session", nil, nil); err != nil {
		t.Fatal(err)
	}
	if path := registry.PathForClient(client); path != "/session" {
		t.Fatalf("moved client path = %q", path)
	}
}

func TestRegistryObserverAllowsMoveButPreventsRetirement(t *testing.T) {
	client := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected") }, nil)
	if err := registry.Register("/pending", client); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- registry.WithObservingClient(context.Background(), "/pending", false, func(Client) error { close(started); <-release; return nil })
	}()
	<-started
	if err := registry.Move("/pending", "/real"); err != nil {
		t.Fatal(err)
	}
	if closed, err := registry.CloseClientIfIdle("/real"); err != nil || closed {
		t.Fatalf("closed observed client: %v %v", closed, err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if closed, err := registry.CloseClientIfIdle("/real"); err != nil || !closed {
		t.Fatalf("did not close released client: %v %v", closed, err)
	}
}

func TestRetireQueuedClientDoesNotInterruptAnActiveOperation(t *testing.T) {
	client := newRegistryClient()
	client.queued = Queue{Steering: []string{"adjust"}}
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected") }, nil)
	if err := registry.Register("/session", client); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- registry.WithClient(context.Background(), "/session", func(Client) error {
			close(started)
			<-release
			return nil
		})
	}()
	<-started

	retired, _, err := registry.RetireQueuedClient("/session", client)

	if err != nil || retired || client.closed() {
		t.Fatalf("retired=%v closed=%v err=%v", retired, client.closed(), err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestRegistryClosesSettledClientWithOnlyObservers(t *testing.T) {
	client := newRegistryClient()
	registry := NewRegistry(func(string) (Client, error) { return nil, errors.New("unexpected") }, nil)
	if err := registry.Register("/session", client); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		done <- registry.WithObservingClient(context.Background(), "/session", false, func(Client) error { close(started); <-release; return nil })
	}()
	<-started
	if closed, err := registry.CloseClientWithoutOperations("/session"); err != nil || !closed {
		t.Fatalf("did not close observed settled client: %v %v", closed, err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestIdleChecksKeepAClientDeferringCompactionPrompts(t *testing.T) {
	now := time.Unix(1_000, 0)
	checks := map[string]func(*Registry) (bool, error){
		"close if idle":            func(registry *Registry) (bool, error) { return registry.CloseClientIfIdle("/session") },
		"close without operations": func(registry *Registry) (bool, error) { return registry.CloseClientWithoutOperations("/session") },
		"close if expired": func(registry *Registry) (bool, error) {
			return registry.CloseClientIfExpired("/session", time.Minute, now.Add(time.Hour), nil)
		},
		"close idle clients": func(registry *Registry) (bool, error) {
			closed, err := registry.CloseIdleClients(time.Minute, now.Add(time.Hour), nil, nil)
			return len(closed) > 0, err
		},
		"close if started before": func(registry *Registry) (bool, error) { return registry.CloseClientIfStartedBefore("/session", now) },
		"drain":                   func(registry *Registry) (bool, error) { return registry.DrainIfIdle(), nil },
	}
	for name, check := range checks {
		t.Run(name, func(t *testing.T) {
			client := newRegistryClient()
			client.deferring = true
			registry := NewRegistry(nil, func() time.Time { return now })
			if err := registry.Register("/session", client); err != nil {
				t.Fatal(err)
			}

			if done, err := check(registry); err != nil || done || client.closed() {
				t.Fatalf("deferring client: done=%v closed=%v err=%v", done, client.closed(), err)
			}
			client.deferring = false
			if done, err := check(registry); err != nil || !done {
				t.Fatalf("settled client: done=%v err=%v", done, err)
			}
		})
	}
}

func TestIdleChecksKeepAClientThatStartsRunningAsItsDeferredPromptsGo(t *testing.T) {
	client := newRegistryClient()
	client.deferring = true
	client.runsOnBusy = true
	registry := NewRegistry(nil, nil)
	if err := registry.Register("/session", client); err != nil {
		t.Fatal(err)
	}

	if closed, err := registry.CloseClientIfIdle("/session"); err != nil || closed || client.closed() {
		t.Fatalf("retired=%v closed=%v err=%v", closed, client.closed(), err)
	}
}

type registryClient struct {
	mu           sync.Mutex
	isBusy       bool
	deferring    bool
	runsOnBusy   bool // Once Busy answers, the client starts running and stops deferring.
	settled      *time.Time
	isClosed     bool
	closeErr     error
	closeStarted chan struct{}
	releaseClose chan struct{}
	queued       Queue
	sequence     int64
}

func newRegistryClient() *registryClient { return &registryClient{} }
func (client *registryClient) Close() error {
	client.mu.Lock()
	started, release := client.closeStarted, client.releaseClose
	client.isClosed = true
	client.mu.Unlock()
	if started != nil {
		close(started)
	}
	if release != nil {
		<-release
	}
	return client.closeErr
}
func (client *registryClient) closed() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	return client.isClosed
}
func (client *registryClient) setSettled(value *time.Time) {
	client.mu.Lock()
	client.settled = value
	client.mu.Unlock()
}
func (client *registryClient) Busy() bool {
	client.mu.Lock()
	defer client.mu.Unlock()
	busy := client.isBusy
	if client.runsOnBusy {
		client.isBusy, client.deferring = true, false
	}
	return busy
}
func (client *registryClient) BusySince() *time.Time { return nil }
func (client *registryClient) SettledAt() *time.Time {
	client.mu.Lock()
	defer client.mu.Unlock()
	if client.settled == nil {
		return nil
	}
	copy := *client.settled
	return &copy
}
func (client *registryClient) AgentRunning() bool       { return false }
func (client *registryClient) Compacting() bool         { return false }
func (client *registryClient) EventSequence() int64     { return client.sequence }
func (client *registryClient) EventReplayCursor() int64 { return 0 }
func (client *registryClient) ContinueEventsAfter(sequence int64) {
	client.sequence += sequence
}
func (client *registryClient) EventsAfter(int64) EventBatch {
	return EventBatch{Events: []json.RawMessage{}}
}
func (client *registryClient) LiveSnapshot() LiveSnapshot {
	return LiveSnapshot{EventSequence: client.sequence}
}
func (client *registryClient) DeferringCompactionPrompts() bool { return client.deferring }
func (client *registryClient) QueuedMessagesForStop() (Queue, bool) {
	return client.queued, len(client.queued.Steering) > 0 || len(client.queued.FollowUp) > 0
}
func (client *registryClient) DeferPrompt(context.Context, Prompt) (PromptResult, bool, error) {
	return PromptResult{}, false, nil
}
func (client *registryClient) State(context.Context) (State, error) { return State{}, nil }
func (client *registryClient) LiveStatus(context.Context) (LiveStatus, error) {
	return LiveStatus{}, nil
}
func (client *registryClient) Commands(context.Context) ([]Command, error) { return nil, nil }
func (client *registryClient) Prompt(context.Context, Prompt) (PromptResult, error) {
	return PromptResult{}, nil
}
func (client *registryClient) Cancel(context.Context) error               { return nil }
func (client *registryClient) NewSession(context.Context) (Branch, error) { return Branch{}, nil }
