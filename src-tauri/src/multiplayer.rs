use crate::{cats, AppState, WEBVIEW_BROWSER_ARGS};
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    AppHandle, Manager, PhysicalPosition, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

const GUESTS: [&str; 3] = ["room-guest-0", "room-guest-1", "room-guest-2"];
const TYPING_WINDOW: Duration = Duration::from_millis(500);
const BURST_WINDOW: Duration = Duration::from_secs(3);
const BURST_COOLDOWN: Duration = Duration::from_secs(10);
static DETECTOR_AVAILABLE: AtomicBool = AtomicBool::new(false);
static CAPTURE_ENABLED: AtomicBool = AtomicBool::new(false);
static CAPTURE: Mutex<Capture> = Mutex::new(Capture::new());
static ROOM_CREATING: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "snake_case")]
enum Typing {
    #[default]
    Idle,
    Slow,
    Medium,
    Fast,
}

#[derive(Serialize)]
struct Motion {
    direction: &'static str,
    strength: &'static str,
}

#[derive(Default, Serialize)]
pub struct Activity {
    typing: Typing,
    motion: Option<Motion>,
    burst: bool,
}

struct Capture {
    typing: bool,
    pointer: bool,
    bucket_at: Option<Instant>,
    bucket_count: u8,
    typing_level: Typing,
    recent: VecDeque<Instant>,
    last_burst: Option<Instant>,
    armed: bool,
    burst: bool,
    last_pointer: Option<(i32, i32)>,
    dx: i32,
    dy: i32,
}

impl Capture {
    const fn new() -> Self {
        Self {
            typing: false,
            pointer: false,
            bucket_at: None,
            bucket_count: 0,
            typing_level: Typing::Idle,
            recent: VecDeque::new(),
            last_burst: None,
            armed: true,
            burst: false,
            last_pointer: None,
            dx: 0,
            dy: 0,
        }
    }

    fn reset_typing(&mut self) {
        self.bucket_at = None;
        self.bucket_count = 0;
        self.typing_level = Typing::Idle;
        self.recent.clear();
        self.last_burst = None;
        self.armed = true;
        self.burst = false;
    }

    fn reset_pointer(&mut self) {
        self.last_pointer = None;
        self.dx = 0;
        self.dy = 0;
    }

    fn advance_typing(&mut self, now: Instant) {
        let start = *self.bucket_at.get_or_insert(now);
        let elapsed = now.duration_since(start);
        if elapsed >= TYPING_WINDOW {
            self.typing_level = if elapsed >= TYPING_WINDOW * 2 {
                Typing::Idle
            } else {
                match self.bucket_count {
                    0 => Typing::Idle,
                    1 => Typing::Slow,
                    2..=3 => Typing::Medium,
                    _ => Typing::Fast,
                }
            };
            self.bucket_at = Some(start + TYPING_WINDOW * (elapsed.as_millis() / 500) as u32);
            self.bucket_count = 0;
        }
        while self
            .recent
            .front()
            .is_some_and(|at| now.duration_since(*at) > BURST_WINDOW)
        {
            self.recent.pop_front();
        }
        if self.recent.len() < 12 {
            self.armed = true;
        }
    }

    fn key(&mut self, now: Instant) {
        self.advance_typing(now);
        self.bucket_count = self.bucket_count.saturating_add(1);
        if self.recent.len() == 24 {
            self.recent.pop_front();
        }
        self.recent.push_back(now);
        if self.armed
            && self.recent.len() == 24
            && self
                .last_burst
                .is_none_or(|at| now.duration_since(at) >= BURST_COOLDOWN)
        {
            self.armed = false;
            self.last_burst = Some(now);
            self.burst = true;
        }
    }

    fn read(&mut self, now: Instant) -> Activity {
        if self.typing {
            self.advance_typing(now);
        }
        let (dx, dy) = (
            std::mem::take(&mut self.dx) as f64,
            std::mem::take(&mut self.dy) as f64,
        );
        let distance = dx.hypot(dy);
        let motion = if distance < 3.0 {
            None
        } else {
            const DIRECTIONS: [&str; 8] = ["e", "se", "s", "sw", "w", "nw", "n", "ne"];
            let octant = (dy.atan2(dx) / std::f64::consts::FRAC_PI_4).round() as i32;
            let strength = if distance < 25.0 {
                "low"
            } else if distance < 100.0 {
                "medium"
            } else {
                "high"
            };
            Some(Motion {
                direction: DIRECTIONS[octant.rem_euclid(8) as usize],
                strength,
            })
        };
        Activity {
            typing: self.typing_level,
            motion,
            burst: std::mem::take(&mut self.burst),
        }
    }
}

pub fn reset_capture() {
    let mut capture = CAPTURE.lock().unwrap();
    capture.reset_typing();
    capture.reset_pointer();
}

pub fn set_detector_available(available: bool) {
    if DETECTOR_AVAILABLE.swap(available, Ordering::SeqCst) && !available {
        reset_capture();
    }
}

fn can_capture() -> bool {
    CAPTURE_ENABLED.load(Ordering::SeqCst)
        && DETECTOR_AVAILABLE.load(Ordering::SeqCst)
        && crate::input_hook::allows_room_activity()
}

pub fn record_key() {
    if !can_capture() {
        return;
    }
    let mut capture = CAPTURE.lock().unwrap();
    if capture.typing && can_capture() {
        capture.key(Instant::now());
    }
}

pub fn record_pointer(x: i32, y: i32) {
    if !can_capture() {
        return;
    }
    let mut capture = CAPTURE.lock().unwrap();
    if capture.pointer && can_capture() {
        if let Some((last_x, last_y)) = capture.last_pointer.replace((x, y)) {
            capture.dx = capture
                .dx
                .saturating_add(x.saturating_sub(last_x))
                .clamp(-512, 512);
            capture.dy = capture
                .dy
                .saturating_add(y.saturating_sub(last_y))
                .clamp(-512, 512);
        }
    }
}

#[tauri::command]
pub fn multiplayer_capture_supported(state: State<'_, AppState>) -> bool {
    cfg!(any(windows, target_os = "macos")) && state.settings.lock().unwrap().privacy_password_guard
}

#[tauri::command]
pub fn configure_multiplayer_capture(
    window: WebviewWindow,
    state: State<'_, AppState>,
    typing: bool,
    pointer: bool,
) {
    if window.label() != "main" {
        return;
    }
    let allowed = multiplayer_capture_supported(state);
    let (typing, pointer) = (typing && allowed, pointer && allowed);
    let mut capture = CAPTURE.lock().unwrap();
    if capture.typing != typing {
        capture.reset_typing();
    }
    if capture.pointer != pointer {
        capture.reset_pointer();
    }
    capture.typing = typing;
    capture.pointer = pointer;
    CAPTURE_ENABLED.store(typing || pointer, Ordering::SeqCst);
}

#[tauri::command]
pub fn read_multiplayer_activity(window: WebviewWindow, state: State<'_, AppState>) -> Activity {
    if window.label() != "main" || !multiplayer_capture_supported(state) || !can_capture() {
        return Activity::default();
    }
    let mut capture = CAPTURE.lock().unwrap();
    if can_capture() {
        capture.read(Instant::now())
    } else {
        Activity::default()
    }
}

#[tauri::command]
pub fn get_multiplayer_cats() -> Vec<cats::CatSkinConfig> {
    cats::builtin_cats()
}

#[tauri::command]
pub fn multiplayer_guest_side(app: AppHandle, slot: usize) -> i8 {
    let center_x = |label| {
        let window = app.get_webview_window(label)?;
        let position = window.outer_position().ok()?;
        let size = window.outer_size().ok()?;
        Some(i64::from(position.x) + i64::from(size.width) / 2)
    };
    let Some((main, guest)) =
        center_x("main").zip(GUESTS.get(slot).and_then(|label| center_x(label)))
    else {
        return -1;
    };
    if guest < main {
        -1
    } else {
        1
    }
}

#[tauri::command]
pub async fn open_multiplayer_room(app: AppHandle) -> Result<(), String> {
    if ROOM_CREATING.swap(true, Ordering::AcqRel) {
        return Ok(());
    }
    struct ResetCreating;
    impl Drop for ResetCreating {
        fn drop(&mut self) {
            ROOM_CREATING.store(false, Ordering::Release);
        }
    }
    let _guard = ResetCreating;
    let window = if let Some(window) = app.get_webview_window("room") {
        window
    } else {
        let locale = app
            .state::<AppState>()
            .settings
            .lock()
            .unwrap()
            .language
            .clone();
        WebviewWindowBuilder::new(&app, "room", WebviewUrl::App("room.html".into()))
            .title(crate::i18n::t(&locale, "multiplayer.title"))
            .center()
            .inner_size(410.0, 510.0)
            .min_inner_size(350.0, 460.0)
            .additional_browser_args(WEBVIEW_BROWSER_ARGS)
            .build()
            .map_err(|err| err.to_string())?
    };
    window.show().map_err(|err| err.to_string())?;
    window.set_focus().map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn sync_multiplayer_guests(
    app: AppHandle,
    window: WebviewWindow,
    slots: Vec<usize>,
) -> Result<(), String> {
    if window.label() != "main" {
        return Ok(());
    }
    let visible = crate::is_pet_visible(&app);
    let (top, locked) = {
        let state = app.state::<AppState>();
        let settings = state.settings.lock().unwrap();
        (
            settings.always_on_top,
            settings.click_through_locked && !crate::input_hook::is_alt_pressed(),
        )
    };
    for (slot, label) in GUESTS.iter().enumerate() {
        if !slots.contains(&slot) {
            if let Some(guest) = app.get_webview_window(label) {
                let _ = guest.destroy();
            }
            continue;
        }
        if let Some(guest) = app.get_webview_window(label) {
            let _ = guest.set_ignore_cursor_events(locked);
            let _ = guest.set_always_on_top(top);
            continue;
        }
        #[cfg(windows)]
        let transparent = !crate::win_needs_win7_ulw();
        #[cfg(not(windows))]
        let transparent = true;
        let guest =
            WebviewWindowBuilder::new(&app, *label, WebviewUrl::App("room-guest.html".into()))
                .title("KuroCat")
                .inner_size(244.0, 260.0)
                .decorations(false)
                .resizable(false)
                .transparent(transparent)
                .shadow(false)
                .always_on_top(top)
                .skip_taskbar(true)
                .focused(false)
                .visible(false)
                .additional_browser_args(WEBVIEW_BROWSER_ARGS)
                .build()
                .map_err(|err| err.to_string())?;
        if let (Ok(position), Ok(size), Ok(Some(monitor))) = (
            window.outer_position(),
            window.outer_size(),
            window.current_monitor(),
        ) {
            if let Ok(guest_size) = guest.outer_size() {
                let bounds = monitor.work_area();
                let min_x = bounds.position.x;
                let min_y = bounds.position.y;
                let max_x = min_x + bounds.size.width.saturating_sub(guest_size.width) as i32;
                let max_y = min_y + bounds.size.height.saturating_sub(guest_size.height) as i32;
                let gap = (guest_size.width as i32 / 6).max(10);
                let x = position.x - (slot as i32 + 1) * (guest_size.width as i32 + gap);
                let y = position.y + size.height as i32 - guest_size.height as i32;
                let _ = guest.set_position(PhysicalPosition::new(
                    x.clamp(min_x, max_x),
                    (y - slot as i32 * gap).clamp(min_y, max_y),
                ));
            }
        }
        let _ = guest.set_ignore_cursor_events(locked);
        if visible {
            let _ = guest.show();
        }
    }
    Ok(())
}

pub fn set_guests_visible(app: &AppHandle, visible: bool) {
    for label in GUESTS {
        if let Some(guest) = app.get_webview_window(label) {
            let _ = if visible { guest.show() } else { guest.hide() };
        }
    }
}

pub fn set_guests_click_through(app: &AppHandle, locked: bool) {
    for label in GUESTS {
        if let Some(guest) = app.get_webview_window(label) {
            let _ = guest.set_ignore_cursor_events(locked);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn typing_burst_fires_once_until_the_rate_drops_and_cooldown_ends() {
        let mut capture = Capture::new();
        capture.typing = true;
        let start = Instant::now();
        for press in 0..23 {
            capture.key(start + Duration::from_millis(press * 100));
        }
        assert!(!capture.read(start + Duration::from_millis(2200)).burst);
        capture.key(start + Duration::from_millis(2300));
        assert!(capture.read(start + Duration::from_millis(2300)).burst);
        for press in 24..150 {
            capture.key(start + Duration::from_millis(press * 100));
            assert!(
                !capture
                    .read(start + Duration::from_millis(press * 100))
                    .burst
            );
        }
        for press in 0..24 {
            capture.key(start + Duration::from_millis(18_000 + press * 100));
        }
        assert!(capture.read(start + Duration::from_millis(20_300)).burst);
    }

    #[test]
    fn resetting_a_sample_discards_pending_activity() {
        let mut capture = Capture::new();
        capture.typing = true;
        let start = Instant::now();
        for press in 0..24 {
            capture.key(start + Duration::from_millis(press * 30));
        }
        capture.dx = 20;
        capture.dy = -20;
        let activity =
            serde_json::to_value(capture.read(start + Duration::from_millis(700))).unwrap();
        assert_eq!(
            activity,
            json!({"typing": "fast", "motion": {"direction": "ne", "strength": "medium"}, "burst": true})
        );

        capture.key(start + Duration::from_millis(750));
        capture.dx = 20;
        capture.reset_typing();
        capture.reset_pointer();
        let activity = serde_json::to_value(capture.read(start + Duration::from_secs(1))).unwrap();
        assert_eq!(
            activity,
            json!({"typing": "idle", "motion": null, "burst": false})
        );
    }
}
