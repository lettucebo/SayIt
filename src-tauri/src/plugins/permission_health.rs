use std::sync::Mutex;

use serde::Serialize;
#[cfg(target_os = "macos")]
use tauri::Manager;
use tauri::{AppHandle, Runtime};

pub mod lifecycle {
    #![allow(dead_code)]

    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
    use std::sync::Condvar;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    const DRAIN_TIMEOUT: Duration = Duration::from_millis(400);
    const PUBLISH_TIMEOUT: Duration = Duration::from_secs(2);
    type ReadyResult = Result<(), String>;
    type ReadySender = Arc<Mutex<Option<SyncSender<ReadyResult>>>>;

    pub trait StopHandle: Clone + Send + 'static {
        fn stop(&self);
        fn wait_stopped(&self, timeout: Duration) -> bool;
        fn is_alive(&self) -> bool {
            true
        }
    }

    struct SlotState<H> {
        generation: u64,
        handle: Option<H>,
        draining: Option<H>,
        starting: Option<StartControl>,
    }

    #[derive(Clone)]
    struct StartControl {
        cancelled: Arc<AtomicBool>,
        exited: Arc<(Mutex<bool>, Condvar)>,
    }

    impl StartControl {
        fn new() -> Self {
            Self {
                cancelled: Arc::new(AtomicBool::new(false)),
                exited: Arc::new((Mutex::new(false), Condvar::new())),
            }
        }

        fn cancel(&self) {
            self.cancelled.store(true, Ordering::Release);
        }

        fn wait_exited(&self, timeout: Duration) -> bool {
            let (lock, wake) = &*self.exited;
            let Ok(exited) = lock.lock() else {
                return false;
            };
            if *exited {
                return true;
            }
            wake.wait_timeout(exited, timeout)
                .map(|(exited, _)| *exited)
                .unwrap_or(false)
        }

        fn mark_exited(&self) {
            let (lock, wake) = &*self.exited;
            if let Ok(mut exited) = lock.lock() {
                *exited = true;
            }
            wake.notify_all();
        }
    }

    pub struct Slot<H> {
        state: Arc<Mutex<SlotState<H>>>,
    }

    impl<H> Clone for Slot<H> {
        fn clone(&self) -> Self {
            Self {
                state: self.state.clone(),
            }
        }
    }

    impl<H> Slot<H>
    where
        H: StopHandle,
    {
        pub fn new() -> Self {
            Self {
                state: Arc::new(Mutex::new(SlotState {
                    generation: 0,
                    handle: None,
                    draining: None,
                    starting: None,
                })),
            }
        }

        pub fn ready(&self) -> bool {
            let handle = self
                .state
                .lock()
                .ok()
                .and_then(|state| state.handle.clone());
            handle.is_some_and(|handle| handle.is_alive())
        }

        #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
        pub fn current_generation(&self) -> Option<u64> {
            self.state
                .lock()
                .ok()
                .and_then(|state| state.handle.as_ref().map(|_| state.generation))
        }

        #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
        pub fn stop_if_generation(&self, expected_generation: u64) -> bool {
            let old = match self.state.lock() {
                Ok(mut state) => {
                    if state.generation == expected_generation && state.handle.is_some() {
                        let old = state.handle.take();
                        state.generation = state.generation.wrapping_add(1);
                        state.draining = old.clone();
                        old
                    } else {
                        None
                    }
                }
                Err(_) => return false,
            };
            if let Some(old) = old {
                old.stop();
                true
            } else {
                false
            }
        }

        pub fn stop(&self) {
            let (old, starting) = match self.state.lock() {
                Ok(mut state) => {
                    let old = state.handle.take();
                    if old.is_some() {
                        state.generation = state.generation.wrapping_add(1);
                        state.draining = old.clone();
                    }
                    let starting = state.starting.clone();
                    if starting.is_some() {
                        state.generation = state.generation.wrapping_add(1);
                    }
                    (old, starting)
                }
                Err(_) => (None, None),
            };
            if let Some(starting) = starting {
                starting.cancel();
            }
            if let Some(old) = old {
                old.stop();
            }
        }

        #[cfg_attr(not(test), allow(dead_code))]
        pub fn ensure<F>(&self, start: F) -> Result<(), String>
        where
            F: FnOnce(Ticket<H>) -> Result<(), String>,
        {
            self.ensure_with_unhealthy_hook(start, || {})
        }

        pub fn ensure_with_unhealthy_hook<F, U>(
            &self,
            start: F,
            on_unhealthy: U,
        ) -> Result<(), String>
        where
            F: FnOnce(Ticket<H>) -> Result<(), String>,
            U: FnMut(),
        {
            self.ensure_with_publish_timeout_and_hook(start, on_unhealthy, PUBLISH_TIMEOUT)
        }

        #[cfg(test)]
        fn ensure_with_publish_timeout<F>(
            &self,
            start: F,
            publish_timeout: Duration,
        ) -> Result<(), String>
        where
            F: FnOnce(Ticket<H>) -> Result<(), String>,
        {
            self.ensure_with_publish_timeout_and_hook(start, || {}, publish_timeout)
        }

        fn ensure_with_publish_timeout_and_hook<F, U>(
            &self,
            start: F,
            mut on_unhealthy: U,
            publish_timeout: Duration,
        ) -> Result<(), String>
        where
            F: FnOnce(Ticket<H>) -> Result<(), String>,
            U: FnMut(),
        {
            enum Next<H> {
                CheckAlive(H, u64),
                WaitDrain(H, u64),
                WaitStart(StartControl, u64),
                Start(Ticket<H>, Receiver<Result<(), String>>),
            }

            let next = {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| "按鍵監聽狀態鎖定失敗".to_string())?;
                if let Some(handle) = state.handle.clone() {
                    Next::CheckAlive(handle, state.generation)
                } else if let Some(old) = state.draining.clone() {
                    Next::WaitDrain(old, state.generation)
                } else if let Some(starting) = state.starting.clone() {
                    Next::WaitStart(starting, state.generation)
                } else {
                    state.generation = state.generation.wrapping_add(1);
                    let generation = state.generation;
                    let start_control = StartControl::new();
                    state.starting = Some(start_control.clone());
                    let (sender, receiver) = sync_channel(0);
                    let ticket = Ticket {
                        slot: self.clone(),
                        generation,
                        ready: Arc::new(Mutex::new(Some(sender))),
                        start_control,
                    };
                    Next::Start(ticket, receiver)
                }
            };

            match next {
                Next::CheckAlive(handle, generation) => {
                    if handle.is_alive() {
                        return Ok(());
                    }
                    // Route unhealthy handle teardown through the caller's gated hook
                    // (e.g. `teardown_hotkey_tap_and_abort`) before waiting for drain/rebuild.
                    on_unhealthy();
                    let still_same_unhealthy = {
                        let mut state = self
                            .state
                            .lock()
                            .map_err(|_| "按鍵監聽狀態鎖定失敗".to_string())?;
                        if state.generation == generation && state.handle.is_some() {
                            let old = state.handle.take();
                            state.generation = state.generation.wrapping_add(1);
                            state.draining = old.clone();
                            old
                        } else {
                            None
                        }
                    };
                    if let Some(old) = still_same_unhealthy {
                        old.stop();
                    }
                    self.ensure_with_publish_timeout_and_hook(start, on_unhealthy, publish_timeout)
                }
                Next::WaitDrain(old, generation) => {
                    if !old.wait_stopped(DRAIN_TIMEOUT) {
                        return Err("舊按鍵監聽尚未停止".to_string());
                    }
                    if let Ok(mut state) = self.state.lock() {
                        if state.generation == generation {
                            state.draining = None;
                        }
                    }
                    self.ensure_with_publish_timeout_and_hook(start, on_unhealthy, publish_timeout)
                }
                Next::WaitStart(starting, generation) => {
                    if !starting.wait_exited(DRAIN_TIMEOUT) {
                        return Err("舊按鍵監聽尚未停止".to_string());
                    }
                    if let Ok(mut state) = self.state.lock() {
                        if state.generation == generation {
                            state.starting = None;
                        }
                    }
                    self.ensure_with_publish_timeout_and_hook(start, on_unhealthy, publish_timeout)
                }
                Next::Start(ticket, receiver) => {
                    // `start` must spawn a background worker so `publish` cannot deadlock on `sync_channel(0)`.
                    if let Err(error) = start(ticket.clone()) {
                        ticket.fail_before_worker(error.clone());
                        return Err(error);
                    }
                    let result = receiver.recv_timeout(publish_timeout);
                    drop(receiver);
                    result.map_err(|_| {
                        ticket.timeout();
                        "按鍵監聽啟動逾時".to_string()
                    })?
                }
            }
        }
    }

    impl<H> Default for Slot<H>
    where
        H: StopHandle,
    {
        fn default() -> Self {
            Self::new()
        }
    }

    #[derive(Clone)]
    pub struct Ticket<H> {
        slot: Slot<H>,
        generation: u64,
        ready: ReadySender,
        start_control: StartControl,
    }

    pub struct WorkerExit {
        control: StartControl,
    }

    impl Drop for WorkerExit {
        fn drop(&mut self) {
            self.control.mark_exited();
        }
    }

    impl<H> Ticket<H>
    where
        H: StopHandle,
    {
        pub fn start_cancelled(&self) -> bool {
            self.start_control.cancelled.load(Ordering::Acquire)
        }

        pub fn worker_guard(&self) -> WorkerExit {
            WorkerExit {
                control: self.start_control.clone(),
            }
        }

        pub fn is_current(&self) -> bool {
            self.slot
                .state
                .lock()
                .map(|state| state.generation == self.generation)
                .unwrap_or(false)
        }

        pub fn publish(&self, handle: H) -> Result<(), String> {
            let mut state = self
                .slot
                .state
                .lock()
                .map_err(|_| "按鍵監聽狀態鎖定失敗".to_string())?;
            if state.generation != self.generation {
                return Err("按鍵監聽啟動已過期".to_string());
            }
            let sender = self
                .ready
                .lock()
                .map_err(|_| "按鍵監聽啟動通知鎖定失敗".to_string())?
                .take()
                .ok_or_else(|| "按鍵監聽啟動等待者已離開".to_string())?;
            sender
                .send(Ok(()))
                .map_err(|_| "按鍵監聽啟動等待者已離開".to_string())?;
            state.handle = Some(handle);
            state.starting = None;
            Ok(())
        }

        pub fn fail(&self, message: impl Into<String>) {
            let message = message.into();
            self.start_control.cancel();
            if self.is_current() {
                if let Ok(mut state) = self.slot.state.lock() {
                    if state.generation == self.generation {
                        state.generation = state.generation.wrapping_add(1);
                    }
                }
            }
            self.notify(Err(message));
        }

        fn fail_before_worker(&self, message: impl Into<String>) {
            let _message = message.into();
            self.start_control.cancel();
            if let Ok(mut state) = self.slot.state.lock() {
                if state.generation == self.generation {
                    state.generation = state.generation.wrapping_add(1);
                }
            }
            if let Ok(mut ready) = self.ready.lock() {
                ready.take();
            }
            self.start_control.mark_exited();
        }

        fn timeout(&self) {
            self.start_control.cancel();
            let old = match self.slot.state.lock() {
                Ok(mut state) => {
                    if state.generation != self.generation {
                        return;
                    }
                    state.generation = state.generation.wrapping_add(1);
                    let old = state.handle.take();
                    state.draining = old.clone();
                    old
                }
                Err(_) => return,
            };
            if let Some(old) = old {
                old.stop();
            }
        }

        pub fn disabled(&self) {
            let old = match self.slot.state.lock() {
                Ok(mut state) => {
                    if state.generation != self.generation {
                        return;
                    }
                    state.generation = state.generation.wrapping_add(1);
                    let old = state.handle.take();
                    state.draining = old.clone();
                    old
                }
                Err(_) => return,
            };
            if let Some(old) = old {
                old.stop();
            }
        }

        pub fn finish(&self) {
            if let Ok(mut state) = self.slot.state.lock() {
                if state.generation == self.generation {
                    state.handle = None;
                    state.generation = state.generation.wrapping_add(1);
                }
            }
        }

        fn notify(&self, result: Result<(), String>) {
            if let Ok(mut ready) = self.ready.lock() {
                if let Some(sender) = ready.take() {
                    let _ = sender.send(result);
                }
            }
        }
    }

    /// Serializes tap teardown against in-flight event callbacks via a shared gate mutex:
    /// once `disable` runs under `gate`, no callback can pass `!is_current()` to emit a new
    /// press, and `snapshot_and_reset` sees every press already committed before teardown.
    pub fn disable_with_gate<G, R>(
        gate: &Mutex<G>,
        disable: impl FnOnce(),
        snapshot_and_reset: impl FnOnce() -> R,
    ) -> R {
        let _guard = gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        disable();
        snapshot_and_reset()
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn ensure_pair<HA, HB>(
        first: &Slot<HA>,
        start_first: impl FnOnce(Ticket<HA>) -> Result<(), String>,
        second: &Slot<HB>,
        start_second: impl FnOnce(Ticket<HB>) -> Result<(), String>,
    ) -> Result<(), String>
    where
        HA: StopHandle,
        HB: StopHandle,
    {
        ensure_pair_with_unhealthy_hooks(first, start_first, || {}, second, start_second, || {})
    }

    pub fn ensure_pair_with_unhealthy_hooks<HA, HB>(
        first: &Slot<HA>,
        start_first: impl FnOnce(Ticket<HA>) -> Result<(), String>,
        on_first_unhealthy: impl FnMut(),
        second: &Slot<HB>,
        start_second: impl FnOnce(Ticket<HB>) -> Result<(), String>,
        on_second_unhealthy: impl FnMut(),
    ) -> Result<(), String>
    where
        HA: StopHandle,
        HB: StopHandle,
    {
        first.ensure_with_unhealthy_hook(start_first, on_first_unhealthy)?;
        second.ensure_with_unhealthy_hook(start_second, on_second_unhealthy)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::thread;

        #[derive(Clone)]
        struct FakeHandle {
            stopped: Arc<AtomicBool>,
            exits: Arc<AtomicBool>,
        }

        impl StopHandle for FakeHandle {
            fn stop(&self) {
                self.stopped.store(true, Ordering::SeqCst);
            }

            fn wait_stopped(&self, timeout: Duration) -> bool {
                if self.exits.load(Ordering::SeqCst) {
                    return true;
                }
                thread::sleep(timeout.min(Duration::from_millis(5)));
                self.exits.load(Ordering::SeqCst)
            }
        }

        fn start_with(
            slot_handle: FakeHandle,
        ) -> impl FnOnce(Ticket<FakeHandle>) -> Result<(), String> {
            move |ticket| {
                thread::Builder::new()
                    .name("lifecycle-test".into())
                    .spawn(move || {
                        ticket.publish(slot_handle).unwrap();
                    })
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            }
        }

        #[test]
        fn healthy_handle_is_reused_without_starting_again() {
            let slot = Slot::new();
            let starts = Arc::new(AtomicUsize::new(0));
            slot.ensure(|ticket| {
                starts.fetch_add(1, Ordering::SeqCst);
                thread::spawn(move || {
                    ticket
                        .publish(FakeHandle {
                            stopped: Arc::new(AtomicBool::new(false)),
                            exits: Arc::new(AtomicBool::new(true)),
                        })
                        .unwrap();
                });
                Ok(())
            })
            .unwrap();

            slot.ensure(|_| {
                starts.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
            .unwrap();
            assert_eq!(starts.load(Ordering::SeqCst), 1);
        }

        #[test]
        fn draining_timeout_refuses_to_create_new_handle() {
            let slot = Slot::new();
            let old = FakeHandle {
                stopped: Arc::new(AtomicBool::new(false)),
                exits: Arc::new(AtomicBool::new(false)),
            };
            slot.ensure(start_with(old.clone())).unwrap();
            slot.stop();

            let started = Arc::new(AtomicBool::new(false));
            let result = slot.ensure(|_| {
                started.store(true, Ordering::SeqCst);
                Ok(())
            });

            assert!(result.is_err());
            assert!(!started.load(Ordering::SeqCst));
            assert!(old.stopped.load(Ordering::SeqCst));
        }

        #[test]
        fn exited_handle_releases_draining_slot() {
            let slot = Slot::new();
            let old = FakeHandle {
                stopped: Arc::new(AtomicBool::new(false)),
                exits: Arc::new(AtomicBool::new(false)),
            };
            slot.ensure(start_with(old.clone())).unwrap();
            slot.stop();
            old.exits.store(true, Ordering::SeqCst);

            slot.ensure(start_with(FakeHandle {
                stopped: Arc::new(AtomicBool::new(false)),
                exits: Arc::new(AtomicBool::new(true)),
            }))
            .unwrap();
            assert!(slot.ready());
        }

        #[test]
        fn unfinished_startup_refuses_overlapping_handle_creation() {
            let slot: Slot<FakeHandle> = Slot::new();
            let first = slot.ensure_with_publish_timeout(|_| Ok(()), Duration::from_millis(5));
            assert!(first.unwrap_err().contains("逾時"));

            let started = Arc::new(AtomicBool::new(false));
            let second = slot.ensure_with_publish_timeout(
                |_| {
                    started.store(true, Ordering::SeqCst);
                    Ok(())
                },
                Duration::from_millis(5),
            );
            assert!(second.is_err());
            assert!(!started.load(Ordering::SeqCst));
        }

        #[test]
        fn stop_before_publish_never_reports_success_or_leaves_handle() {
            let slot: Slot<FakeHandle> = Slot::new();
            let ensure_slot = slot.clone();
            let (ticket_tx, ticket_rx) = std::sync::mpsc::channel();
            let ensure_thread = thread::spawn(move || {
                ensure_slot.ensure_with_publish_timeout(
                    |ticket| {
                        ticket_tx.send(ticket).unwrap();
                        Ok(())
                    },
                    Duration::from_millis(20),
                )
            });
            let ticket = ticket_rx.recv().unwrap();

            slot.stop();
            assert!(ticket
                .publish(FakeHandle {
                    stopped: Arc::new(AtomicBool::new(false)),
                    exits: Arc::new(AtomicBool::new(true)),
                })
                .is_err());

            assert!(ensure_thread.join().unwrap().is_err());
            assert!(!slot.ready());
        }

        #[test]
        fn unhealthy_handle_is_drained_before_starting_replacement() {
            #[derive(Clone)]
            struct LivenessHandle {
                stopped: Arc<AtomicBool>,
                alive: Arc<AtomicBool>,
            }

            impl StopHandle for LivenessHandle {
                fn stop(&self) {
                    self.stopped.store(true, Ordering::SeqCst);
                    self.alive.store(false, Ordering::SeqCst);
                }

                fn wait_stopped(&self, _timeout: Duration) -> bool {
                    self.stopped.load(Ordering::SeqCst)
                }

                fn is_alive(&self) -> bool {
                    self.alive.load(Ordering::SeqCst)
                }
            }

            let slot = Slot::new();
            let dead = LivenessHandle {
                stopped: Arc::new(AtomicBool::new(false)),
                alive: Arc::new(AtomicBool::new(false)),
            };
            slot.ensure(|ticket| {
                let old = dead.clone();
                thread::spawn(move || ticket.publish(old).unwrap());
                Ok(())
            })
            .unwrap();
            assert!(!slot.ready());

            slot.ensure(|ticket| {
                thread::spawn(move || {
                    ticket
                        .publish(LivenessHandle {
                            stopped: Arc::new(AtomicBool::new(false)),
                            alive: Arc::new(AtomicBool::new(true)),
                        })
                        .unwrap();
                });
                Ok(())
            })
            .unwrap();
            assert!(dead.stopped.load(Ordering::SeqCst));
            assert!(slot.ready());
        }

        #[test]
        fn stop_if_generation_only_stops_matching_generation() {
            let slot = Slot::new();
            let first = FakeHandle {
                stopped: Arc::new(AtomicBool::new(false)),
                exits: Arc::new(AtomicBool::new(true)),
            };
            slot.ensure(start_with(first.clone())).unwrap();
            let gen1 = slot.current_generation().unwrap();

            assert!(!slot.stop_if_generation(gen1 + 99));
            assert!(!first.stopped.load(Ordering::SeqCst));
            assert!(slot.ready());

            assert!(slot.stop_if_generation(gen1));
            assert!(first.stopped.load(Ordering::SeqCst));
            assert!(!slot.ready());

            let second = FakeHandle {
                stopped: Arc::new(AtomicBool::new(false)),
                exits: Arc::new(AtomicBool::new(true)),
            };
            slot.ensure(start_with(second.clone())).unwrap();
            let gen2 = slot.current_generation().unwrap();
            assert_ne!(gen1, gen2);

            // Stale revocation for gen1 must not disturb gen2.
            assert!(!slot.stop_if_generation(gen1));
            assert!(!second.stopped.load(Ordering::SeqCst));
            assert!(slot.ready());
        }

        #[test]
        fn unhealthy_handle_invokes_teardown_hook_before_rebuilding() {
            #[derive(Clone)]
            struct LiveHandle {
                alive: Arc<AtomicBool>,
                events: Arc<Mutex<Vec<&'static str>>>,
            }

            impl StopHandle for LiveHandle {
                fn stop(&self) {
                    self.events.lock().unwrap().push("stop");
                }

                fn wait_stopped(&self, _timeout: Duration) -> bool {
                    self.events.lock().unwrap().push("wait_stopped");
                    true
                }

                fn is_alive(&self) -> bool {
                    self.alive.load(Ordering::SeqCst)
                }
            }

            let slot = Slot::new();
            let events = Arc::new(Mutex::new(Vec::new()));
            let first_alive = Arc::new(AtomicBool::new(true));
            let first_handle = LiveHandle {
                alive: first_alive.clone(),
                events: events.clone(),
            };
            slot.ensure(move |ticket| {
                thread::spawn(move || {
                    ticket.publish(first_handle).unwrap();
                });
                Ok(())
            })
            .unwrap();

            // Simulate tap going silently unhealthy right before `ensure_with_unhealthy_hook`.
            first_alive.store(false, Ordering::SeqCst);
            let replacement = LiveHandle {
                alive: Arc::new(AtomicBool::new(true)),
                events: events.clone(),
            };
            let hook_events = events.clone();
            let start_events = events.clone();
            let hook_slot = slot.clone();
            slot.ensure_with_unhealthy_hook(
                move |ticket| {
                    start_events.lock().unwrap().push("start_new");
                    thread::spawn(move || {
                        ticket.publish(replacement).unwrap();
                    });
                    Ok(())
                },
                move || {
                    hook_events.lock().unwrap().push("teardown_hook");
                    hook_slot.stop();
                },
            )
            .unwrap();

            assert!(slot.ready());
            assert_eq!(
                *events.lock().unwrap(),
                ["teardown_hook", "stop", "wait_stopped", "start_new"]
            );
        }

        #[test]
        fn tap_loss_disables_handle_and_captures_activity_under_gate() {
            #[derive(Clone)]
            struct OrderedHandle {
                events: Arc<Mutex<Vec<&'static str>>>,
            }

            impl StopHandle for OrderedHandle {
                fn stop(&self) {
                    self.events.lock().unwrap().push("stop");
                }

                fn wait_stopped(&self, _timeout: Duration) -> bool {
                    true
                }
            }

            let slot = Slot::new();
            let events = Arc::new(Mutex::new(Vec::new()));
            let ticket_holder = Arc::new(Mutex::new(None));
            let holder = ticket_holder.clone();
            slot.ensure(move |ticket| {
                *holder.lock().unwrap() = Some(ticket.clone());
                thread::spawn(move || {
                    ticket
                        .publish(OrderedHandle {
                            events: events.clone(),
                        })
                        .unwrap();
                });
                Ok(())
            })
            .unwrap();
            let ticket = ticket_holder.lock().unwrap().take().unwrap();
            let event_list = {
                let state = slot.state.lock().unwrap();
                match &state.handle {
                    Some(handle) => handle.events.clone(),
                    None => panic!("handle was not published"),
                }
            };

            let gate = Mutex::new(());
            disable_with_gate(
                &gate,
                || ticket.disabled(),
                || event_list.lock().unwrap().push("snapshot"),
            );
            assert!(!ticket.is_current());
            assert_eq!(*event_list.lock().unwrap(), ["stop", "snapshot"]);
        }

        #[test]
        fn disable_with_gate_blocks_events_after_teardown_and_sees_in_flight_press() {
            let slot = Slot::new();
            let ticket_holder = Arc::new(Mutex::new(None));
            let holder = ticket_holder.clone();
            slot.ensure(move |ticket| {
                thread::spawn(move || {
                    *holder.lock().unwrap() = Some(ticket.clone());
                    ticket
                        .publish(FakeHandle {
                            stopped: Arc::new(AtomicBool::new(false)),
                            exits: Arc::new(AtomicBool::new(true)),
                        })
                        .unwrap();
                });
                Ok(())
            })
            .unwrap();
            let ticket = ticket_holder.lock().unwrap().take().unwrap();
            let gate = Arc::new(Mutex::new(()));
            let pressed = Arc::new(AtomicBool::new(false));
            let entered_gate = Arc::new(std::sync::Barrier::new(2));
            let release_callback = Arc::new(std::sync::Barrier::new(2));

            let cb_gate = gate.clone();
            let cb_pressed = pressed.clone();
            let cb_ticket = ticket.clone();
            let cb_entered = entered_gate.clone();
            let cb_release = release_callback.clone();
            let in_flight = thread::spawn(move || {
                let _g = cb_gate.lock().unwrap();
                cb_entered.wait();
                cb_release.wait();
                if cb_ticket.is_current() {
                    cb_pressed.store(true, Ordering::SeqCst);
                }
            });

            entered_gate.wait();
            let td_gate = gate.clone();
            let td_pressed = pressed.clone();
            let td_ticket = ticket.clone();
            let teardown = thread::spawn(move || {
                disable_with_gate(
                    &td_gate,
                    || td_ticket.disabled(),
                    || td_pressed.swap(false, Ordering::SeqCst),
                )
            });

            // Let the in-flight callback finish committing `pressed = true` before teardown snapshots.
            release_callback.wait();
            in_flight.join().unwrap();
            assert!(
                teardown.join().unwrap(),
                "teardown must observe the in-flight press committed before disabling"
            );

            // Any subsequent callback taking the gate sees `!is_current()` and must not re-set `pressed`.
            {
                let _g = gate.lock().unwrap();
                if ticket.is_current() {
                    pressed.store(true, Ordering::SeqCst);
                }
            }
            assert!(!pressed.load(Ordering::SeqCst));
        }

        #[test]
        fn synchronous_start_failure_releases_slot_for_retry() {
            let slot: Slot<FakeHandle> = Slot::new();
            assert!(slot.ensure(|_| Err("spawn failed".into())).is_err());
            slot.ensure(start_with(FakeHandle {
                stopped: Arc::new(AtomicBool::new(false)),
                exits: Arc::new(AtomicBool::new(true)),
            }))
            .unwrap();
            assert!(slot.ready());
        }

        #[test]
        fn generation_expiry_rejects_old_ticket() {
            let slot = Slot::new();
            let ticket_holder = Arc::new(Mutex::new(None));
            let holder = ticket_holder.clone();
            slot.ensure(move |ticket| {
                thread::spawn(move || {
                    *holder.lock().unwrap() = Some(ticket.clone());
                    ticket
                        .publish(FakeHandle {
                            stopped: Arc::new(AtomicBool::new(false)),
                            exits: Arc::new(AtomicBool::new(true)),
                        })
                        .unwrap();
                });
                Ok(())
            })
            .unwrap();
            let ticket = ticket_holder.lock().unwrap().take().unwrap();

            slot.stop();
            assert!(!ticket.is_current());
            assert!(ticket
                .publish(FakeHandle {
                    stopped: Arc::new(AtomicBool::new(false)),
                    exits: Arc::new(AtomicBool::new(true)),
                })
                .is_err());
        }

        #[test]
        fn ensure_pair_starts_both_without_replacing_healthy_slots() {
            let first = Slot::new();
            let second = Slot::new();
            let starts = Arc::new(AtomicUsize::new(0));

            for _ in 0..2 {
                ensure_pair(
                    &first,
                    |ticket| {
                        starts.fetch_add(1, Ordering::SeqCst);
                        thread::spawn(move || {
                            ticket
                                .publish(FakeHandle {
                                    stopped: Arc::new(AtomicBool::new(false)),
                                    exits: Arc::new(AtomicBool::new(true)),
                                })
                                .unwrap();
                        });
                        Ok(())
                    },
                    &second,
                    |ticket| {
                        starts.fetch_add(1, Ordering::SeqCst);
                        thread::spawn(move || {
                            ticket
                                .publish(FakeHandle {
                                    stopped: Arc::new(AtomicBool::new(false)),
                                    exits: Arc::new(AtomicBool::new(true)),
                                })
                                .unwrap();
                        });
                        Ok(())
                    },
                )
                .unwrap();
            }

            assert_eq!(starts.load(Ordering::SeqCst), 2);
        }
    }
}

#[cfg(target_os = "macos")]
pub use macos_impl::RunLoopStopper;
#[cfg(target_os = "macos")]
pub use macos_impl::{raw_event_flags, raw_event_integer, RawEventTap};

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub enum PermissionState {
    Granted,
    Denied,
    NotDetermined,
    Restricted,
    Unknown,
    NotApplicable,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatus {
    pub accessibility: PermissionState,
    pub input_monitoring: PermissionState,
    pub microphone: PermissionState,
    pub monitors_ready: bool,
}

static RECOVERY: Mutex<()> = Mutex::new(());

#[cfg(target_os = "macos")]
mod macos_impl {
    use super::*;
    use crate::plugins::{hotkey_listener, keyboard_monitor};
    use core_foundation::runloop::CFRunLoop;
    use core_foundation::{base::TCFType, mach_port::CFMachPort};
    use core_graphics::{
        event::{
            CGEventField, CGEventFlags, CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement,
            CGEventType,
        },
        sys::CGEventRef,
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Condvar, Mutex, OnceLock};
    use std::time::Duration;

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {}

    type RawEventTapCallback =
        Box<dyn Fn(core_graphics::event::CGEventTapProxy, CGEventType, CGEventRef)>;
    type RawEventTapCallbackInternal = unsafe extern "C" fn(
        core_graphics::event::CGEventTapProxy,
        CGEventType,
        CGEventRef,
        *const std::ffi::c_void,
    ) -> CGEventRef;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventTapCreate(
            tap: CGEventTapLocation,
            place: CGEventTapPlacement,
            options: CGEventTapOptions,
            events_of_interest: u64,
            callback: RawEventTapCallbackInternal,
            user_info: *const std::ffi::c_void,
        ) -> core_foundation::mach_port::CFMachPortRef;
        fn CGEventTapEnable(tap: core_foundation::mach_port::CFMachPortRef, enable: bool);
        fn CGEventTapIsEnabled(tap: core_foundation::mach_port::CFMachPortRef) -> bool;
        fn CGEventGetIntegerValueField(event: CGEventRef, field: CGEventField) -> i64;
        fn CGEventGetFlags(event: CGEventRef) -> CGEventFlags;
    }

    unsafe extern "C" fn raw_event_tap_callback(
        proxy: core_graphics::event::CGEventTapProxy,
        event_type: CGEventType,
        event: CGEventRef,
        user_info: *const std::ffi::c_void,
    ) -> CGEventRef {
        if matches!(
            event_type,
            CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput
        ) {
            let callback = user_info as *const RawEventTapCallback;
            (*callback)(proxy, event_type, event);
            return event;
        }
        if event.is_null() {
            return event;
        }
        let callback = user_info as *const RawEventTapCallback;
        (*callback)(proxy, event_type, event);
        event
    }

    pub struct RawEventTap {
        pub mach_port: CFMachPort,
        _callback_ref: Box<RawEventTapCallback>,
    }

    impl RawEventTap {
        pub fn new<F>(
            tap: CGEventTapLocation,
            place: CGEventTapPlacement,
            options: CGEventTapOptions,
            events: Vec<CGEventType>,
            callback: F,
        ) -> Result<Self, ()>
        where
            F: Fn(core_graphics::event::CGEventTapProxy, CGEventType, CGEventRef) + 'static,
        {
            let callback: RawEventTapCallback = Box::new(callback);
            let callback_ref = Box::new(callback);
            let callback_ptr = Box::into_raw(callback_ref);
            let event_mask = events.iter().fold(0_u64, |mask, event_type| {
                mask | (1_u64 << *event_type as u64)
            });
            let tap_ref = unsafe {
                CGEventTapCreate(
                    tap,
                    place,
                    options,
                    event_mask,
                    raw_event_tap_callback,
                    callback_ptr.cast(),
                )
            };
            if tap_ref.is_null() {
                unsafe {
                    drop(Box::from_raw(callback_ptr));
                }
                return Err(());
            }
            Ok(Self {
                mach_port: unsafe { CFMachPort::wrap_under_create_rule(tap_ref) },
                _callback_ref: unsafe { Box::from_raw(callback_ptr) },
            })
        }

        pub fn enable(&self) {
            unsafe {
                CGEventTapEnable(self.mach_port.as_concrete_TypeRef(), true);
            }
        }

        pub fn is_alive(&self) -> bool {
            use core_foundation::mach_port::CFMachPortIsValid;
            unsafe {
                CFMachPortIsValid(self.mach_port.as_concrete_TypeRef()) != 0
                    && CGEventTapIsEnabled(self.mach_port.as_concrete_TypeRef())
            }
        }

        pub fn invalidate(&self) {
            use core_foundation::mach_port::CFMachPortInvalidate;
            unsafe {
                CFMachPortInvalidate(self.mach_port.as_concrete_TypeRef());
            }
        }
    }

    pub fn raw_event_integer(event: CGEventRef, field: CGEventField) -> i64 {
        unsafe { CGEventGetIntegerValueField(event, field) }
    }

    pub fn raw_event_flags(event: CGEventRef) -> CGEventFlags {
        unsafe { CGEventGetFlags(event) }
    }

    #[derive(Clone)]
    pub struct RunLoopStopper {
        cancelled: Arc<AtomicBool>,
        exited: Arc<(Mutex<bool>, Condvar)>,
        run_loop: CFRunLoop,
        tap_port: Arc<NativeTapPort>,
    }

    struct NativeTapPort {
        port: core_foundation::mach_port::CFMachPortRef,
    }

    unsafe impl Send for NativeTapPort {}
    unsafe impl Sync for NativeTapPort {}

    impl NativeTapPort {
        fn retain(port: &CFMachPort) -> Self {
            let port = port.as_concrete_TypeRef();
            unsafe {
                core_foundation::base::CFRetain(port.cast());
            }
            Self { port }
        }

        fn is_alive(&self) -> bool {
            use core_foundation::mach_port::CFMachPortIsValid;
            unsafe { CFMachPortIsValid(self.port) != 0 && CGEventTapIsEnabled(self.port) }
        }
    }

    impl Drop for NativeTapPort {
        fn drop(&mut self) {
            unsafe {
                core_foundation::base::CFRelease(self.port.cast());
            }
        }
    }

    impl RunLoopStopper {
        pub fn new(
            cancelled: Arc<AtomicBool>,
            exited: Arc<(Mutex<bool>, Condvar)>,
            run_loop: CFRunLoop,
            tap_port: &CFMachPort,
        ) -> Self {
            Self {
                cancelled,
                exited,
                run_loop,
                tap_port: Arc::new(NativeTapPort::retain(tap_port)),
            }
        }
    }

    impl lifecycle::StopHandle for RunLoopStopper {
        fn stop(&self) {
            self.cancelled.store(true, Ordering::Release);
            self.run_loop.stop();
        }

        fn wait_stopped(&self, timeout: Duration) -> bool {
            let (lock, wake) = &*self.exited;
            let Ok(exited) = lock.lock() else {
                return false;
            };
            if *exited {
                return true;
            }
            wake.wait_timeout(exited, timeout)
                .map(|(exited, _)| *exited)
                .unwrap_or(false)
        }

        fn is_alive(&self) -> bool {
            !self.cancelled.load(Ordering::Acquire) && self.tap_port.is_alive()
        }
    }

    #[derive(Default)]
    struct WatchdogState {
        shutdown: bool,
        wake_generation: u64,
        pending_revoke_hotkey_gen: Option<u64>,
        pending_revoke_keyboard_gen: Option<u64>,
    }

    static WATCHDOG_STATE: Mutex<WatchdogState> = Mutex::new(WatchdogState {
        shutdown: false,
        wake_generation: 0,
        pending_revoke_hotkey_gen: None,
        pending_revoke_keyboard_gen: None,
    });
    static WATCHDOG_CONDVAR: Condvar = Condvar::new();
    static WATCHDOG_THREAD: OnceLock<Mutex<Option<std::thread::JoinHandle<()>>>> = OnceLock::new();

    pub(super) fn start_watchdog<R: Runtime>(app: AppHandle<R>) {
        let join = WATCHDOG_THREAD.get_or_init(|| Mutex::new(None));
        let Ok(mut guard) = join.lock() else {
            return;
        };
        if guard.is_some() {
            return;
        }
        if let Ok(mut state) = WATCHDOG_STATE.lock() {
            state.shutdown = false;
            state.wake_generation = state.wake_generation.wrapping_add(1);
        }
        WATCHDOG_CONDVAR.notify_all();
        let thread = std::thread::Builder::new()
            .name("permission-health-watchdog".to_string())
            .spawn(move || watchdog_loop(app));
        *guard = thread.ok();
    }

    pub(super) fn stop_watchdog() {
        if let Ok(mut state) = WATCHDOG_STATE.lock() {
            state.shutdown = true;
            state.wake_generation = state.wake_generation.wrapping_add(1);
        }
        WATCHDOG_CONDVAR.notify_all();
        if let Some(join) = WATCHDOG_THREAD.get() {
            if let Ok(mut guard) = join.lock() {
                if let Some(thread) = guard.take() {
                    let _ = thread.join();
                }
            }
        }
    }

    pub(super) fn wake_watchdog() {
        if let Ok(mut state) = WATCHDOG_STATE.lock() {
            state.wake_generation = state.wake_generation.wrapping_add(1);
        }
        WATCHDOG_CONDVAR.notify_all();
    }

    pub(super) fn request_generation_revocation(
        hotkey_gen: Option<u64>,
        keyboard_gen: Option<u64>,
    ) {
        if let Ok(mut state) = WATCHDOG_STATE.lock() {
            if hotkey_gen.is_some() {
                state.pending_revoke_hotkey_gen = hotkey_gen;
            }
            if keyboard_gen.is_some() {
                state.pending_revoke_keyboard_gen = keyboard_gen;
            }
            state.wake_generation = state.wake_generation.wrapping_add(1);
        }
        WATCHDOG_CONDVAR.notify_all();
    }

    fn watchdog_loop<R: Runtime>(app: AppHandle<R>) {
        const HEALTHY_DELAY: Duration = Duration::from_secs(10);
        const RETRY_DELAYS: [Duration; 4] = [
            Duration::from_secs(1),
            Duration::from_secs(2),
            Duration::from_secs(5),
            Duration::from_secs(10),
        ];
        let mut retry_index = 0;
        let mut previous_ax = super::accessibility_permission_state() == PermissionState::Granted;

        loop {
            let (wake_gen, pending_hk, pending_kb) = {
                let Ok(mut state) = WATCHDOG_STATE.lock() else {
                    return;
                };
                if state.shutdown {
                    return;
                }
                (
                    state.wake_generation,
                    state.pending_revoke_hotkey_gen.take(),
                    state.pending_revoke_keyboard_gen.take(),
                )
            };

            if pending_hk.is_some() || pending_kb.is_some() {
                if let Ok(_recovery) = super::RECOVERY.lock() {
                    super::teardown_revoked_taps_under_recovery(&app, pending_hk, pending_kb);
                }
            }

            let ax_granted = super::accessibility_permission_state() == PermissionState::Granted;
            let monitors_ready = hotkey_listener::hotkey_tap_ready(&app)
                && keyboard_monitor::keyboard_tap_ready(&app);

            if !previous_ax && ax_granted {
                retry_index = 0;
            }
            previous_ax = ax_granted;

            if ax_granted && monitors_ready {
                retry_index = 0;
                wait_for_watchdog(wake_gen, HEALTHY_DELAY);
                continue;
            }

            if !ax_granted {
                if let Ok(_recovery) = super::RECOVERY.lock() {
                    // Re-verify AX inside `RECOVERY` so a re-grant + rebuild that raced
                    // ahead of us cannot be torn down by an outdated pre-lock read.
                    if super::accessibility_permission_state() != PermissionState::Granted {
                        super::teardown_revoked_taps_under_recovery(&app, None, None);
                    }
                }
            } else if let Err(error) = super::ensure_input_monitors_blocking(app.clone()) {
                log::warn!("[permission-health] Monitor recovery failed: {error}");
            }

            let delay = RETRY_DELAYS[retry_index.min(RETRY_DELAYS.len() - 1)];
            retry_index = (retry_index + 1).min(RETRY_DELAYS.len() - 1);
            let generation = WATCHDOG_STATE
                .lock()
                .map(|state| state.wake_generation)
                .unwrap_or(wake_gen);
            wait_for_watchdog(generation, delay);
        }
    }

    fn wait_for_watchdog(expected_generation: u64, timeout: Duration) {
        if let Ok(state) = WATCHDOG_STATE.lock() {
            if state.shutdown || state.wake_generation != expected_generation {
                return;
            }
            drop(WATCHDOG_CONDVAR.wait_timeout(state, timeout));
        }
    }
}

#[cfg(target_os = "macos")]
pub fn start_input_monitors<R: Runtime>(app: AppHandle<R>) {
    macos_impl::start_watchdog(app.clone());
    std::thread::spawn(move || {
        if let Err(error) = ensure_input_monitors_blocking(app.clone()) {
            log::warn!("[permission-health] Initial input monitor startup failed: {error}");
        }
        if !crate::plugins::hotkey_listener::hotkey_tap_ready(&app)
            && should_emit_startup_hotkey_error(false)
        {
            let _ = tauri::Emitter::emit(
                &app,
                "hotkey:error",
                serde_json::json!({
                    "error": "accessibility_permission",
                    "message": "CGEventTap creation failed. Grant Accessibility and Input Monitoring permission."
                }),
            );
        }
        macos_impl::wake_watchdog();
    });
}

#[cfg(target_os = "macos")]
pub(crate) fn stop_watchdog() {
    macos_impl::stop_watchdog();
}

#[cfg(target_os = "macos")]
pub fn wake_watchdog() {
    macos_impl::wake_watchdog();
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn should_emit_startup_hotkey_error(ready: bool) -> bool {
    !ready
}

#[cfg(target_os = "macos")]
pub(crate) fn teardown_hotkey_tap_and_abort<R: Runtime>(
    app: &AppHandle<R>,
    disable_tap: impl FnOnce(),
) {
    teardown_hotkey_tap_and_abort_if(app, || {
        disable_tap();
        true
    });
}

#[cfg(target_os = "macos")]
fn teardown_hotkey_tap_and_abort_if<R: Runtime>(
    app: &AppHandle<R>,
    disable_tap: impl FnOnce() -> bool,
) {
    let snapshot = if let Some(hotkey) =
        app.try_state::<crate::plugins::hotkey_listener::HotkeyListenerState>()
    {
        lifecycle::disable_with_gate(
            hotkey.tap_event_gate(),
            || {},
            || {
                if !disable_tap() {
                    return None;
                }
                let activity = hotkey.tap_activity_snapshot();
                hotkey.prepare_tap_recovery();
                Some(activity)
            },
        )
    } else if disable_tap() {
        Some((false, false))
    } else {
        None
    };

    let Some((was_pressed, was_voice_active)) = snapshot else {
        return;
    };
    let had_recording = app
        .try_state::<crate::plugins::audio_recorder::AudioRecorderState>()
        .map(|state| state.cancel_recording_if_active())
        .unwrap_or(false);

    if was_pressed || was_voice_active || had_recording {
        let _ = tauri::Emitter::emit(app, "escape:pressed", ());
    }
}

/// Must be called while holding `RECOVERY`. Re-verifies AX state under the lock so a stale
/// revocation observed before acquiring `RECOVERY` can only tear down the exact stale tap
/// generation, never a newer tap created after permission was re-granted.
#[cfg(target_os = "macos")]
fn teardown_revoked_taps_under_recovery<R: Runtime>(
    app: &AppHandle<R>,
    expected_hotkey_gen: Option<u64>,
    expected_keyboard_gen: Option<u64>,
) {
    let still_denied = accessibility_permission_state() != PermissionState::Granted;
    if let Some(hotkey) = app.try_state::<crate::plugins::hotkey_listener::HotkeyListenerState>() {
        if still_denied {
            teardown_hotkey_tap_and_abort(app, || hotkey.stop_tap());
        } else if let Some(expected) = expected_hotkey_gen {
            teardown_hotkey_tap_and_abort_if(app, || {
                hotkey.tap_slot().stop_if_generation(expected)
            });
        }
    }
    if let Some(keyboard) =
        app.try_state::<crate::plugins::keyboard_monitor::KeyboardMonitorState>()
    {
        if still_denied {
            keyboard.stop_tap();
        } else if let Some(expected) = expected_keyboard_gen {
            let _ = keyboard.tap_slot().stop_if_generation(expected);
        }
    }
}

#[tauri::command]
pub fn get_permission_status<R: Runtime>(app: AppHandle<R>) -> PermissionStatus {
    #[cfg(target_os = "macos")]
    {
        // Sample tap generations BEFORE querying AX so any observed `Denied` can only
        // ever be bound to a tap generation that already existed before the revocation read.
        let pre_hk_gen = app
            .try_state::<crate::plugins::hotkey_listener::HotkeyListenerState>()
            .and_then(|hotkey| hotkey.tap_slot().current_generation());
        let pre_kb_gen = app
            .try_state::<crate::plugins::keyboard_monitor::KeyboardMonitorState>()
            .and_then(|keyboard| keyboard.tap_slot().current_generation());

        let accessibility = accessibility_permission_state();
        let input_monitoring = input_monitoring_permission_state();
        let microphone = microphone_permission_state();

        if accessibility == PermissionState::Denied {
            let confirmed_hk = pre_hk_gen.filter(|&before| {
                app.try_state::<crate::plugins::hotkey_listener::HotkeyListenerState>()
                    .and_then(|hotkey| hotkey.tap_slot().current_generation())
                    == Some(before)
            });
            let confirmed_kb = pre_kb_gen.filter(|&before| {
                app.try_state::<crate::plugins::keyboard_monitor::KeyboardMonitorState>()
                    .and_then(|keyboard| keyboard.tap_slot().current_generation())
                    == Some(before)
            });
            if let Ok(_recovery) = RECOVERY.try_lock() {
                teardown_revoked_taps_under_recovery(&app, confirmed_hk, confirmed_kb);
                wake_watchdog();
            } else {
                macos_impl::request_generation_revocation(confirmed_hk, confirmed_kb);
            }
        }

        PermissionStatus {
            accessibility,
            input_monitoring,
            microphone,
            monitors_ready: crate::plugins::hotkey_listener::hotkey_tap_ready(&app)
                && crate::plugins::keyboard_monitor::keyboard_tap_ready(&app),
        }
    }

    #[cfg(target_os = "windows")]
    {
        let _ = &app;
        PermissionStatus {
            accessibility: PermissionState::NotApplicable,
            input_monitoring: PermissionState::NotApplicable,
            microphone: windows_microphone_permission(),
            monitors_ready: true,
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
        PermissionStatus {
            accessibility: PermissionState::NotApplicable,
            input_monitoring: PermissionState::NotApplicable,
            microphone: PermissionState::NotApplicable,
            monitors_ready: true,
        }
    }
}

#[tauri::command(async)]
pub async fn ensure_input_monitors<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    tokio::task::spawn_blocking(move || ensure_input_monitors_blocking(app))
        .await
        .map_err(|error| format!("Monitor recovery task failed: {error}"))?
}

pub(crate) fn ensure_input_monitors_blocking<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let _recovery = RECOVERY
        .lock()
        .map_err(|_| "按鍵監聽恢復鎖定失敗".to_string())?;

    #[cfg(target_os = "macos")]
    {
        if accessibility_permission_state() != PermissionState::Granted {
            return Err("Accessibility permission not granted".to_string());
        }

        let hotkey = app.state::<crate::plugins::hotkey_listener::HotkeyListenerState>();
        let keyboard = app.state::<crate::plugins::keyboard_monitor::KeyboardMonitorState>();

        lifecycle::ensure_pair_with_unhealthy_hooks(
            &hotkey.tap_slot(),
            |ticket| {
                // Only runs after any previous tap has finished draining (exited);
                // reset key state under the gate right before starting the new tap.
                let _gate = hotkey
                    .tap_event_gate()
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                hotkey.prepare_tap_recovery();
                drop(_gate);
                crate::plugins::hotkey_listener::start_event_tap(app.clone(), ticket)
            },
            || teardown_hotkey_tap_and_abort(&app, || hotkey.stop_tap()),
            &keyboard.tap_slot(),
            |ticket| crate::plugins::keyboard_monitor::start_event_tap(app.clone(), ticket),
            || keyboard.stop_tap(),
        )
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

#[cfg(target_os = "macos")]
fn accessibility_permission_state() -> PermissionState {
    if is_accessibility_trusted() {
        PermissionState::Granted
    } else {
        PermissionState::Denied
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn is_accessibility_trusted() -> bool {
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    unsafe { AXIsProcessTrusted() }
}

#[cfg(target_os = "macos")]
fn input_monitoring_permission_state() -> PermissionState {
    use std::ffi::{c_char, c_void};

    type PreflightListenEventAccess = unsafe extern "C" fn() -> bool;
    const RTLD_DEFAULT: *mut c_void = -2_isize as *mut c_void;
    extern "C" {
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    }

    let symbol = unsafe { dlsym(RTLD_DEFAULT, c"CGPreflightListenEventAccess".as_ptr()) };
    if symbol.is_null() {
        return PermissionState::NotApplicable;
    }
    let preflight: PreflightListenEventAccess = unsafe { std::mem::transmute(symbol) };
    if unsafe { preflight() } {
        PermissionState::Granted
    } else {
        PermissionState::Denied
    }
}

#[cfg(target_os = "macos")]
fn microphone_permission_state() -> PermissionState {
    use objc::runtime::{Class, Object};

    let Some(device_class) = Class::get("AVCaptureDevice") else {
        return PermissionState::Unknown;
    };
    unsafe {
        let responds: bool =
            msg_send![device_class, respondsToSelector: sel!(authorizationStatusForMediaType:)];
        if !responds {
            return PermissionState::NotApplicable;
        }
        let Some(string_class) = Class::get("NSString") else {
            return PermissionState::Unknown;
        };
        let audio_media_type: *mut Object = msg_send![
            string_class,
            stringWithUTF8String: c"soun".as_ptr()
        ];
        let status: isize =
            msg_send![device_class, authorizationStatusForMediaType: audio_media_type];
        match status {
            0 => PermissionState::NotDetermined,
            1 => PermissionState::Restricted,
            2 => PermissionState::Denied,
            3 => PermissionState::Granted,
            _ => PermissionState::Unknown,
        }
    }
}

#[cfg(target_os = "windows")]
fn windows_microphone_permission() -> PermissionState {
    use windows::core::w;
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};

    let values = [
        read_windows_registry_string(
            HKEY_LOCAL_MACHINE,
            w!(
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone"
            ),
        ),
        read_windows_registry_string(
            HKEY_LOCAL_MACHINE,
            w!(
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged"
            ),
        ),
        read_windows_registry_string(
            HKEY_CURRENT_USER,
            w!(
                r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone"
            ),
        ),
        read_windows_registry_string(
            HKEY_CURRENT_USER,
            w!(
                r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone\NonPackaged"
            ),
        ),
    ];
    windows_microphone_permission_from_values(values.as_ref())
}

#[cfg(target_os = "windows")]
fn windows_microphone_registry_flags() -> windows::Win32::System::Registry::REG_ROUTINE_FLAGS {
    use windows::Win32::System::Registry::{RRF_NOEXPAND, RRF_RT_REG_SZ};
    RRF_RT_REG_SZ | RRF_NOEXPAND
}

#[cfg(target_os = "windows")]
fn read_windows_registry_string(
    root: windows::Win32::System::Registry::HKEY,
    subkey: windows::core::PCWSTR,
) -> Option<String> {
    use windows::core::w;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::RegGetValueW;

    let mut data = vec![0_u16; 128];
    let mut byte_count = (data.len() * std::mem::size_of::<u16>()) as u32;
    let status = unsafe {
        RegGetValueW(
            root,
            subkey,
            w!("Value"),
            windows_microphone_registry_flags(),
            None,
            Some(data.as_mut_ptr().cast()),
            Some(&mut byte_count),
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }
    let code_units = (byte_count as usize / std::mem::size_of::<u16>()).min(data.len());
    let value = String::from_utf16_lossy(&data[..code_units]);
    Some(value.trim_end_matches('\0').to_string())
}

#[cfg(any(target_os = "windows", test))]
fn windows_microphone_permission_from_values(values: &[Option<String>]) -> PermissionState {
    if values
        .iter()
        .filter_map(Option::as_deref)
        .any(|value| value == "Deny")
    {
        PermissionState::Denied
    } else {
        PermissionState::Unknown
    }
}

#[tauri::command(async)]
pub async fn open_privacy_settings(pane: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || open_privacy_settings_blocking(&pane))
        .await
        .map_err(|error| format!("Privacy settings task failed: {error}"))?
}

fn open_privacy_settings_blocking(pane: &str) -> Result<(), String> {
    if !privacy_pane_allowed(pane) {
        return Err(format!("Unsupported privacy settings pane: {pane}"));
    }

    #[cfg(target_os = "macos")]
    {
        let target = match pane {
            "accessibility" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
            "inputMonitoring" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
            }
            "microphone" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
            }
            _ => unreachable!("privacy pane allowlist changed"),
        };
        std::process::Command::new("open")
            .arg(target)
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:privacy-microphone"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = pane;
        Err("Opening privacy settings is unsupported on this platform".to_string())
    }
}

fn privacy_pane_allowed(pane: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        matches!(pane, "accessibility" | "inputMonitoring" | "microphone")
    }
    #[cfg(target_os = "windows")]
    {
        pane == "microphone"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = pane;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_registry_mapping_refuses_allow_only_results() {
        let values = [
            Some("Allow".to_string()),
            None,
            Some("Allow".to_string()),
            None,
        ];
        assert_eq!(
            windows_microphone_permission_from_values(&values),
            PermissionState::Unknown
        );
    }

    #[test]
    fn windows_registry_mapping_denies_when_any_of_four_keys_denies() {
        for denied_index in 0..4 {
            let mut values: Vec<Option<String>> = vec![Some("Allow".to_string()); 4];
            values[denied_index] = Some("Deny".to_string());
            assert_eq!(
                windows_microphone_permission_from_values(&values),
                PermissionState::Denied
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_registry_filter_rejects_non_reg_sz_without_expansion() {
        use windows::Win32::System::Registry::{RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ};

        let flags = windows_microphone_registry_flags();
        assert!(flags.contains(RRF_RT_REG_SZ));
        assert!(flags.contains(RRF_NOEXPAND));
        assert!(!flags.contains(RRF_RT_REG_EXPAND_SZ));

        assert_eq!(
            windows_microphone_permission_from_values(&[
                None,
                Some("Allow".to_string()),
                Some("Allow".to_string()),
                Some("Allow".to_string()),
            ]),
            PermissionState::Unknown
        );
    }

    #[test]
    fn privacy_pane_allowlist_rejects_unknown_panes() {
        assert!(!privacy_pane_allowed("unknown"));
        assert!(open_privacy_settings_blocking("unknown").is_err());
        #[cfg(target_os = "windows")]
        {
            assert!(privacy_pane_allowed("microphone"));
            assert!(!privacy_pane_allowed("accessibility"));
            assert!(!privacy_pane_allowed("inputMonitoring"));
        }
        #[cfg(target_os = "macos")]
        {
            assert!(privacy_pane_allowed("accessibility"));
            assert!(privacy_pane_allowed("inputMonitoring"));
            assert!(privacy_pane_allowed("microphone"));
        }
    }

    #[test]
    fn startup_error_is_emitted_only_when_hotkey_is_not_ready() {
        assert!(should_emit_startup_hotkey_error(false));
        assert!(!should_emit_startup_hotkey_error(true));
    }
}
