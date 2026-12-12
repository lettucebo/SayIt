use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

const MONITOR_DURATION_MS: u64 = 5000;
const CANCEL_CHECK_INTERVAL_MS: u64 = 100;

// Correction monitor constants
const CORRECTION_PHASE1_TIMEOUT_MS: u64 = 5000;
const CORRECTION_IDLE_TIMEOUT_MS: u64 = 3000;
const CORRECTION_HARD_LIMIT_MS: u64 = 15000;
const CORRECTION_ENTER_DEBOUNCE_MS: u64 = 500;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct QualityMonitorResultPayload {
    was_modified: bool,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct CorrectionMonitorResultPayload {
    session_id: String,
    any_key_pressed: bool,
    enter_pressed: bool,
    idle_timeout: bool,
}

#[derive(Clone)]
pub struct CorrectionSession {
    sequence: u64,
    id: Arc<str>,
    cancel_token: Arc<AtomicBool>,
    any_key_pressed: Arc<AtomicBool>,
    enter_pressed: Arc<AtomicBool>,
    last_key_time: Arc<Mutex<Instant>>,
}

#[derive(Default)]
pub struct CorrectionSessionState {
    highest_sequence: u64,
    active: Option<CorrectionSession>,
}

pub struct KeyboardMonitorState {
    // Quality monitor state (existing)
    pub is_monitoring: Arc<AtomicBool>,
    pub was_modified: Arc<AtomicBool>,
    pub cancel_token: Arc<AtomicBool>,

    // Correction monitor state (new, fully independent)
    pub correction_monitoring: Arc<AtomicBool>,
    pub correction_session: Arc<Mutex<CorrectionSessionState>>,
    #[cfg(target_os = "macos")]
    tap: crate::plugins::permission_health::lifecycle::Slot<
        crate::plugins::permission_health::RunLoopStopper,
    >,
}

impl Clone for KeyboardMonitorState {
    fn clone(&self) -> Self {
        Self {
            is_monitoring: self.is_monitoring.clone(),
            was_modified: self.was_modified.clone(),
            cancel_token: self.cancel_token.clone(),
            correction_monitoring: self.correction_monitoring.clone(),
            correction_session: self.correction_session.clone(),
            #[cfg(target_os = "macos")]
            tap: self.tap.clone(),
        }
    }
}

impl KeyboardMonitorState {
    pub fn new() -> Self {
        let is_monitoring = Arc::new(AtomicBool::new(false));
        let was_modified = Arc::new(AtomicBool::new(false));
        let correction_monitoring = Arc::new(AtomicBool::new(false));
        let correction_session = Arc::new(Mutex::new(CorrectionSessionState::default()));

        #[cfg(target_os = "windows")]
        {
            let m = is_monitoring.clone();
            let w = was_modified.clone();
            let cm = correction_monitoring.clone();
            let cs = correction_session.clone();
            std::thread::Builder::new()
                .name("keyboard-monitor".to_string())
                .spawn(move || run_persistent_hook(m, w, cm, cs))
                .ok();
        }

        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        log::info!("[keyboard-monitor] Platform not supported, keyboard monitoring disabled");

        Self {
            is_monitoring,
            was_modified,
            cancel_token: Arc::new(AtomicBool::new(false)),
            correction_monitoring,
            correction_session,
            #[cfg(target_os = "macos")]
            tap: crate::plugins::permission_health::lifecycle::Slot::new(),
        }
    }

    pub fn shutdown(&self) {
        if self.is_monitoring.load(Ordering::SeqCst) {
            self.cancel_token.store(true, Ordering::SeqCst);
        }
        if let Ok(mut state) = self.correction_session.lock() {
            if let Some(session) = state.active.as_ref() {
                session.cancel_token.store(true, Ordering::SeqCst);
            }
            state.active = None;
        }
        #[cfg(target_os = "macos")]
        self.tap.stop();
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn tap_slot(
        &self,
    ) -> crate::plugins::permission_health::lifecycle::Slot<
        crate::plugins::permission_health::RunLoopStopper,
    > {
        self.tap.clone()
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn tap_ready(&self) -> bool {
        self.tap.ready()
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn stop_tap(&self) {
        self.tap.stop();
    }
}

/// 分段等待，定期檢查 cancel_token。回傳 true 表示被取消。
fn wait_with_cancellation(
    cancel_token: &Arc<AtomicBool>,
    duration_ms: u64,
    check_interval_ms: u64,
) -> bool {
    let iterations = duration_ms / check_interval_ms;
    for _ in 0..iterations {
        if cancel_token.load(Ordering::SeqCst) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(check_interval_ms));
    }
    false
}

fn emit_quality_result<R: Runtime>(app_handle: &AppHandle<R>, was_modified: bool) {
    let payload = QualityMonitorResultPayload { was_modified };
    let _ = app_handle.emit("quality-monitor:result", payload);
    #[cfg(debug_assertions)]
    log::info!("[keyboard-monitor] Emitted quality result: wasModified={was_modified}");
}

fn emit_correction_result<R: Runtime>(
    app_handle: &AppHandle<R>,
    session_id: &str,
    any_key_pressed: bool,
    enter_pressed: bool,
    idle_timeout: bool,
) {
    let payload = CorrectionMonitorResultPayload {
        session_id: session_id.to_string(),
        any_key_pressed,
        enter_pressed,
        idle_timeout,
    };
    let _ = app_handle.emit("correction-monitor:result", payload);
    #[cfg(debug_assertions)]
    log::info!(
        "[keyboard-monitor] Emitted correction result: anyKeyPressed={any_key_pressed}, enterPressed={enter_pressed}, idleTimeout={idle_timeout}"
    );
}

// ========== macOS: Persistent CGEventTap ==========

#[cfg(target_os = "macos")]
mod macos_keycodes {
    pub const BACKSPACE: u16 = 51;
    pub const DELETE: u16 = 117;
    pub const ENTER: u16 = 36;
    pub const KEYPAD_ENTER: u16 = 76;
}

#[cfg(target_os = "macos")]
pub(crate) fn start_event_tap<R: Runtime>(
    app: AppHandle<R>,
    ticket: crate::plugins::permission_health::lifecycle::Ticket<
        crate::plugins::permission_health::RunLoopStopper,
    >,
) -> Result<(), String> {
    use core_foundation::runloop::{kCFRunLoopCommonModes, kCFRunLoopDefaultMode, CFRunLoop};
    use core_graphics::event::{
        CGEventTapLocation, CGEventTapOptions, CGEventTapPlacement, CGEventType,
    };

    let state = app.state::<KeyboardMonitorState>().inner().clone();
    let is_monitoring = state.is_monitoring.clone();
    let was_modified = state.was_modified.clone();
    let correction_monitoring = state.correction_monitoring.clone();
    let correction_session = state.correction_session.clone();
    let cancelled = Arc::new(AtomicBool::new(false));
    let callback_cancelled = cancelled.clone();
    let callback_ticket = ticket.clone();

    std::thread::Builder::new()
        .name("keyboard-monitor".to_string())
        .spawn(move || {
            let _worker_exit = ticket.worker_guard();
            if ticket.start_cancelled() {
                return;
            }
            let tap_result = crate::plugins::permission_health::RawEventTap::new(
                CGEventTapLocation::Session,
                CGEventTapPlacement::HeadInsertEventTap,
                CGEventTapOptions::ListenOnly,
                vec![CGEventType::KeyDown],
                move |_proxy, event_type, event| {
                    if matches!(
                        event_type,
                        CGEventType::TapDisabledByTimeout | CGEventType::TapDisabledByUserInput
                    ) {
                        callback_ticket.disabled();
                        crate::plugins::permission_health::wake_watchdog();
                        return;
                    }
                    if callback_cancelled.load(Ordering::Acquire) || !callback_ticket.is_current() {
                        return;
                    }

                    let keycode = crate::plugins::permission_health::raw_event_integer(
                        event,
                        core_graphics::event::EventField::KEYBOARD_EVENT_KEYCODE,
                    ) as u16;

                    // Quality monitor logic (unchanged)
                    if is_monitoring.load(Ordering::SeqCst)
                        && (keycode == macos_keycodes::BACKSPACE
                            || keycode == macos_keycodes::DELETE)
                    {
                        was_modified.store(true, Ordering::SeqCst);
                        #[cfg(debug_assertions)]
                        log::info!(
                            "[keyboard-monitor] Quality: detected modify key: keycode={keycode}"
                        );
                    }

                    // Correction monitor logic (independent)
                    if correction_monitoring.load(Ordering::SeqCst) {
                        if let Ok(current) = correction_session.lock() {
                            if let Some(session) = current.active.as_ref() {
                                session.any_key_pressed.store(true, Ordering::SeqCst);
                                if let Ok(mut t) = session.last_key_time.lock() {
                                    *t = Instant::now();
                                }
                                if keycode == macos_keycodes::ENTER
                                    || keycode == macos_keycodes::KEYPAD_ENTER
                                {
                                    session.enter_pressed.store(true, Ordering::SeqCst);
                                    #[cfg(debug_assertions)]
                                    log::info!("[keyboard-monitor] Correction: detected Enter key");
                                }
                            }
                        }
                    }
                },
            );

            match tap_result {
                Ok(tap) => {
                    if ticket.start_cancelled() {
                        return;
                    }
                    log::info!("[keyboard-monitor] Persistent CGEventTap created");
                    unsafe {
                        let loop_source = match tap.mach_port.create_runloop_source(0) {
                            Ok(source) => source,
                            Err(_) => {
                                ticket.fail("Failed to create keyboard runloop source");
                                return;
                            }
                        };
                        let run_loop = CFRunLoop::get_current();
                        run_loop.add_source(&loop_source, kCFRunLoopCommonModes);
                        tap.enable();
                        let exited = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
                        let stopper = crate::plugins::permission_health::RunLoopStopper::new(
                            cancelled.clone(),
                            exited.clone(),
                            run_loop.clone(),
                            &tap.mach_port,
                        );
                        if let Err(error) = ticket.publish(stopper) {
                            run_loop.remove_source(&loop_source, kCFRunLoopCommonModes);
                            tap.invalidate();
                            drop(loop_source);
                            drop(tap);
                            if let Ok(mut exited) = exited.0.lock() {
                                *exited = true;
                            }
                            exited.1.notify_all();
                            ticket.finish();
                            log::error!("[keyboard-monitor] Failed to publish tap: {error}");
                            return;
                        }
                        let mut lost = false;
                        while !cancelled.load(Ordering::Acquire) {
                            let result = CFRunLoop::run_in_mode(
                                kCFRunLoopDefaultMode,
                                Duration::from_millis(250),
                                false,
                            );
                            if matches!(
                                result,
                                core_foundation::runloop::CFRunLoopRunResult::Finished
                            ) || !tap.is_alive()
                            {
                                lost = true;
                                cancelled.store(true, Ordering::Release);
                                break;
                            }
                        }
                        if lost {
                            ticket.disabled();
                            crate::plugins::permission_health::wake_watchdog();
                        }
                        run_loop.remove_source(&loop_source, kCFRunLoopCommonModes);
                        tap.invalidate();
                        drop(loop_source);
                        drop(tap);
                        if let Ok(mut exited) = exited.0.lock() {
                            *exited = true;
                        }
                        exited.1.notify_all();
                        ticket.finish();
                        log::info!("[keyboard-monitor] Persistent CGEventTap stopped");
                    }
                }
                Err(()) => {
                    ticket.fail("Failed to create keyboard CGEventTap");
                    log::error!("[keyboard-monitor] Failed to create CGEventTap (no permission?)");
                }
            }
        })
        .map(|_| ())
        .map_err(|error| format!("Failed to spawn keyboard monitor: {error}"))
}

// ========== Windows: Persistent Keyboard Hook ==========

#[cfg(target_os = "windows")]
fn run_persistent_hook(
    is_monitoring: Arc<AtomicBool>,
    was_modified: Arc<AtomicBool>,
    correction_monitoring: Arc<AtomicBool>,
    correction_session: Arc<Mutex<CorrectionSessionState>>,
) {
    use std::sync::OnceLock;

    const VK_BACK: u32 = 0x08;
    const VK_DELETE: u32 = 0x2E;
    const VK_RETURN: u32 = 0x0D;

    struct HookState {
        is_monitoring: Arc<AtomicBool>,
        was_modified: Arc<AtomicBool>,
        correction_monitoring: Arc<AtomicBool>,
        correction_session: Arc<Mutex<CorrectionSessionState>>,
    }

    static HOOK_STATE: OnceLock<HookState> = OnceLock::new();
    let _ = HOOK_STATE.set(HookState {
        is_monitoring,
        was_modified,
        correction_monitoring,
        correction_session,
    });

    unsafe extern "system" fn hook_proc(
        n_code: i32,
        w_param: windows::Win32::Foundation::WPARAM,
        l_param: windows::Win32::Foundation::LPARAM,
    ) -> windows::Win32::Foundation::LRESULT {
        use windows::Win32::UI::WindowsAndMessaging::*;

        if n_code >= 0 {
            if let Some(state) = HOOK_STATE.get() {
                let kbd = *(l_param.0 as *const KBDLLHOOKSTRUCT);
                let w = w_param.0 as u32;

                if w == WM_KEYDOWN || w == WM_SYSKEYDOWN {
                    // Quality monitor logic (unchanged)
                    if state.is_monitoring.load(Ordering::SeqCst)
                        && (kbd.vkCode == VK_BACK || kbd.vkCode == VK_DELETE)
                    {
                        state.was_modified.store(true, Ordering::SeqCst);
                        #[cfg(debug_assertions)]
                        log::info!(
                            "[keyboard-monitor] Quality: detected modify key: vkCode=0x{:02X}",
                            kbd.vkCode
                        );
                    }

                    // Correction monitor logic (independent)
                    if state.correction_monitoring.load(Ordering::SeqCst) {
                        if let Ok(current) = state.correction_session.lock() {
                            if let Some(session) = current.active.as_ref() {
                                session.any_key_pressed.store(true, Ordering::SeqCst);
                                if let Ok(mut t) = session.last_key_time.lock() {
                                    *t = Instant::now();
                                }
                                if kbd.vkCode == VK_RETURN {
                                    session.enter_pressed.store(true, Ordering::SeqCst);
                                    #[cfg(debug_assertions)]
                                    log::info!("[keyboard-monitor] Correction: detected Enter key");
                                }
                            }
                        }
                    }
                }
            }
        }

        CallNextHookEx(None, n_code, w_param, l_param)
    }

    unsafe {
        use windows::Win32::UI::WindowsAndMessaging::*;

        match SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), None, 0) {
            Ok(hook) => {
                log::info!("[keyboard-monitor] Persistent Windows hook installed");
                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = UnhookWindowsHookEx(hook);
                log::info!("[keyboard-monitor] Persistent Windows hook removed");
            }
            Err(e) => {
                log::error!(
                    "[keyboard-monitor] Failed to install persistent hook: {}",
                    e
                );
            }
        }
    }
}

// ========== Tauri Commands ==========

#[tauri::command]
pub fn start_quality_monitor<R: Runtime>(app: AppHandle<R>) {
    let state = app.state::<KeyboardMonitorState>();

    // 若已有監控進行中，先取消
    if state.is_monitoring.load(Ordering::SeqCst) {
        #[cfg(debug_assertions)]
        log::info!("[keyboard-monitor] Cancelling previous quality monitor session");
        state.cancel_token.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(150));
    }

    // 重置狀態
    state.was_modified.store(false, Ordering::SeqCst);
    state.is_monitoring.store(true, Ordering::SeqCst);
    state.cancel_token.store(false, Ordering::SeqCst);

    #[cfg(debug_assertions)]
    log::info!("[keyboard-monitor] Starting quality monitor");

    // 計時器：5 秒後結束監控並回傳結果
    // 持久 CGEventTap/Hook 已在背景運行，這裡只控制 flag 和計時
    let is_monitoring = state.is_monitoring.clone();
    let was_modified = state.was_modified.clone();
    let cancel_token = state.cancel_token.clone();

    std::thread::spawn(move || {
        let cancelled =
            wait_with_cancellation(&cancel_token, MONITOR_DURATION_MS, CANCEL_CHECK_INTERVAL_MS);
        if cancelled {
            #[cfg(debug_assertions)]
            log::info!("[keyboard-monitor] Quality monitoring cancelled");
        }
        is_monitoring.store(false, Ordering::SeqCst);
        emit_quality_result(&app, was_modified.load(Ordering::SeqCst));
    });
}

#[tauri::command(async)]
pub async fn start_correction_monitor<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
    session_sequence: u64,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        crate::plugins::permission_health::ensure_input_monitors_blocking(app.clone())?;
        start_correction_session(app, session_id, session_sequence)?;
        Ok(())
    })
    .await
    .map_err(|error| format!("Correction monitor task failed: {error}"))?
}

fn start_correction_session<R: Runtime>(
    app: AppHandle<R>,
    session_id: String,
    session_sequence: u64,
) -> Result<(), String> {
    let state = app.state::<KeyboardMonitorState>();
    let session = CorrectionSession {
        sequence: session_sequence,
        id: Arc::from(session_id),
        cancel_token: Arc::new(AtomicBool::new(false)),
        any_key_pressed: Arc::new(AtomicBool::new(false)),
        enter_pressed: Arc::new(AtomicBool::new(false)),
        last_key_time: Arc::new(Mutex::new(Instant::now())),
    };
    if let Ok(mut current) = state.correction_session.lock() {
        if current.highest_sequence >= session_sequence {
            return Err("Stale correction monitor session".to_string());
        }
        if let Some(previous) = current.active.as_ref() {
            previous.cancel_token.store(true, Ordering::SeqCst);
        }
        current.highest_sequence = session_sequence;
        current.active = Some(session.clone());
    } else {
        return Err("Correction monitor session lock poisoned".to_string());
    }

    state.correction_monitoring.store(true, Ordering::SeqCst);

    #[cfg(debug_assertions)]
    log::info!("[keyboard-monitor] Starting correction monitor");

    let correction_monitoring = state.correction_monitoring.clone();
    let any_key_pressed = session.any_key_pressed.clone();
    let enter_pressed = session.enter_pressed.clone();
    let last_key_time = session.last_key_time.clone();
    let cancel_token = session.cancel_token.clone();
    let correction_session = state.correction_session.clone();
    let result_session_id = session.id.to_string();

    std::thread::spawn(move || {
        let phase1_start = Instant::now();
        let session_is_current = || {
            correction_session
                .lock()
                .map(|current| {
                    current.active.as_ref().is_some_and(|active| {
                        active.sequence == session.sequence && active.id == session.id
                    })
                })
                .unwrap_or(false)
        };
        let finish_session = || {
            let Ok(mut current) = correction_session.lock() else {
                return false;
            };
            if current.active.as_ref().is_some_and(|active| {
                active.sequence == session.sequence && active.id == session.id
            }) {
                current.active = None;
                correction_monitoring.store(false, Ordering::SeqCst);
                true
            } else {
                false
            }
        };

        // Phase 1: 等待首次按鍵，最長 CORRECTION_PHASE1_TIMEOUT_MS
        loop {
            if cancel_token.load(Ordering::SeqCst) {
                finish_session();
                return;
            }
            if !session_is_current() {
                return;
            }

            if any_key_pressed.load(Ordering::SeqCst) {
                // 偵測到首次按鍵，立即進入 Phase 2
                #[cfg(debug_assertions)]
                log::info!("[keyboard-monitor] Correction: Phase 1 → Phase 2 (key detected)");
                break;
            }

            if phase1_start.elapsed() >= Duration::from_millis(CORRECTION_PHASE1_TIMEOUT_MS) {
                // Phase 1 timeout：使用者沒按任何鍵
                if finish_session() {
                    emit_correction_result(&app, &result_session_id, false, false, false);
                }
                return;
            }

            std::thread::sleep(Duration::from_millis(CANCEL_CHECK_INTERVAL_MS));
        }

        // Phase 2: 追蹤修正，等 Enter 或 idle timeout
        let phase2_start = Instant::now();

        loop {
            if cancel_token.load(Ordering::SeqCst) {
                finish_session();
                return;
            }
            if !session_is_current() {
                return;
            }

            // Enter 偵測（debounce 500ms — IME 選字也按 Enter）
            if enter_pressed.load(Ordering::SeqCst) {
                // 記錄 Enter 時間，等 debounce 期間是否有新按鍵
                let enter_time = Instant::now();
                // 重設 flag + last_key_time snapshot
                enter_pressed.store(false, Ordering::SeqCst);
                let key_time_at_enter = last_key_time.lock().map(|t| *t).unwrap_or(enter_time);

                #[cfg(debug_assertions)]
                log::info!("[keyboard-monitor] Correction: Enter debounce started ({CORRECTION_ENTER_DEBOUNCE_MS}ms)");

                let mut ime_followup = false;
                while enter_time.elapsed() < Duration::from_millis(CORRECTION_ENTER_DEBOUNCE_MS) {
                    if cancel_token.load(Ordering::SeqCst) {
                        finish_session();
                        return;
                    }
                    if !session_is_current() {
                        return;
                    }
                    // 檢查 debounce 期間是否有新按鍵（last_key_time 比 Enter 時更新）
                    if let Ok(t) = last_key_time.lock() {
                        if *t > key_time_at_enter {
                            ime_followup = true;
                            break;
                        }
                    }
                    std::thread::sleep(Duration::from_millis(CANCEL_CHECK_INTERVAL_MS));
                }

                if ime_followup {
                    // IME 選字後繼續打字，不是真正的 Enter 送出
                    #[cfg(debug_assertions)]
                    log::info!("[keyboard-monitor] Correction: Enter was IME confirm, continuing");
                    continue;
                }

                // debounce 期間無新按鍵 → 真正的 Enter 送出
                #[cfg(debug_assertions)]
                log::info!("[keyboard-monitor] Correction: Enter confirmed (real send)");
                if finish_session() {
                    emit_correction_result(&app, &result_session_id, true, true, false);
                }
                return;
            }

            // Idle timeout：最後按鍵後 3 秒無新按鍵
            let idle_duration = if let Ok(t) = last_key_time.lock() {
                t.elapsed()
            } else {
                Duration::from_secs(0)
            };
            if idle_duration >= Duration::from_millis(CORRECTION_IDLE_TIMEOUT_MS) {
                if finish_session() {
                    emit_correction_result(&app, &result_session_id, true, false, true);
                }
                return;
            }

            // 硬上限 15 秒
            if phase2_start.elapsed() >= Duration::from_millis(CORRECTION_HARD_LIMIT_MS) {
                if finish_session() {
                    emit_correction_result(&app, &result_session_id, true, false, false);
                }
                return;
            }

            std::thread::sleep(Duration::from_millis(CANCEL_CHECK_INTERVAL_MS));
        }
    });
    Ok(())
}

#[cfg(target_os = "macos")]
pub(crate) fn keyboard_tap_ready<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.state::<KeyboardMonitorState>().tap_ready()
}

// ========== Tests ==========

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_keyboard_monitor_state_initial_values() {
        let state = KeyboardMonitorState::new();
        assert!(!state.is_monitoring.load(Ordering::SeqCst));
        assert!(!state.was_modified.load(Ordering::SeqCst));
        assert!(!state.cancel_token.load(Ordering::SeqCst));
        assert!(!state.correction_monitoring.load(Ordering::SeqCst));
        assert!(state.correction_session.lock().unwrap().active.is_none());
    }

    #[test]
    fn test_state_reset_logic() {
        let state = KeyboardMonitorState::new();
        state.is_monitoring.store(true, Ordering::SeqCst);
        state.was_modified.store(true, Ordering::SeqCst);
        state.cancel_token.store(true, Ordering::SeqCst);

        // 模擬重置
        state.was_modified.store(false, Ordering::SeqCst);
        state.is_monitoring.store(true, Ordering::SeqCst);
        state.cancel_token.store(false, Ordering::SeqCst);

        assert!(state.is_monitoring.load(Ordering::SeqCst));
        assert!(!state.was_modified.load(Ordering::SeqCst));
        assert!(!state.cancel_token.load(Ordering::SeqCst));
    }

    #[test]
    fn test_cancel_token_stops_monitoring() {
        let state = KeyboardMonitorState::new();
        state.is_monitoring.store(true, Ordering::SeqCst);

        // 設定取消
        state.cancel_token.store(true, Ordering::SeqCst);

        assert!(state.cancel_token.load(Ordering::SeqCst));
    }

    #[test]
    fn test_wait_with_cancellation_normal_expiry() {
        let cancel_token = Arc::new(AtomicBool::new(false));
        let cancelled = wait_with_cancellation(&cancel_token, 200, 100);
        assert!(!cancelled);
    }

    #[test]
    fn test_wait_with_cancellation_cancelled() {
        let cancel_token = Arc::new(AtomicBool::new(false));
        let cancel_clone = cancel_token.clone();

        // 另一個執行緒在 50ms 後取消
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            cancel_clone.store(true, Ordering::SeqCst);
        });

        let cancelled = wait_with_cancellation(&cancel_token, 5000, 100);
        assert!(cancelled);
    }

    #[test]
    fn test_correction_state_independence() {
        let state = KeyboardMonitorState::new();

        // quality monitor active
        state.is_monitoring.store(true, Ordering::SeqCst);
        state.was_modified.store(true, Ordering::SeqCst);

        // correction monitor state should be independent
        assert!(!state.correction_monitoring.load(Ordering::SeqCst));
        state.correction_monitoring.store(true, Ordering::SeqCst);
        let session = CorrectionSession {
            sequence: 1,
            id: Arc::from("test-session"),
            cancel_token: Arc::new(AtomicBool::new(false)),
            any_key_pressed: Arc::new(AtomicBool::new(false)),
            enter_pressed: Arc::new(AtomicBool::new(false)),
            last_key_time: Arc::new(Mutex::new(Instant::now())),
        };
        state.correction_session.lock().unwrap().active = Some(session);

        // quality monitor state should remain unchanged
        assert!(state.is_monitoring.load(Ordering::SeqCst));
        assert!(state.was_modified.load(Ordering::SeqCst));
    }

    #[test]
    fn test_correction_shutdown() {
        let state = KeyboardMonitorState::new();
        state.correction_monitoring.store(true, Ordering::SeqCst);
        state.is_monitoring.store(true, Ordering::SeqCst);
        let cancel_token = Arc::new(AtomicBool::new(false));
        state.correction_session.lock().unwrap().active = Some(CorrectionSession {
            sequence: 1,
            id: Arc::from("test-session"),
            cancel_token: cancel_token.clone(),
            any_key_pressed: Arc::new(AtomicBool::new(false)),
            enter_pressed: Arc::new(AtomicBool::new(false)),
            last_key_time: Arc::new(Mutex::new(Instant::now())),
        });

        state.shutdown();

        assert!(state.cancel_token.load(Ordering::SeqCst));
        assert!(cancel_token.load(Ordering::SeqCst));
        assert!(state.correction_session.lock().unwrap().active.is_none());
    }
}
