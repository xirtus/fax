// SPDX-License-Identifier: GPL-3.0-only
#![no_std]
#![no_main]

extern crate alloc;

mod api;
mod ui;

use alloc::{collections::BTreeMap, format, string::String};
use api::{Failure, Snapshot, Transfer};
use serde_json::{json, Value};
use sex_app::{Event, RichTextInput, TextMode, Window};
use sex_pdx::{app_key, app_pointer::Kind};
use ui::{Action, Screen};
use zeroize::Zeroizing;

const POLL_MS: u64 = 4_000;

struct Connection {
    url: String,
    token: Zeroizing<String>,
}

enum RequestKind {
    State { recover: bool },
    Send,
    OpenRoom { project: String },
}

impl RequestKind {
    fn state(&self) -> bool {
        matches!(self, Self::State { .. })
    }
}

struct Pending {
    transfer: Transfer,
    kind: RequestKind,
}

struct App {
    connection: Option<Connection>,
    pending: Option<Pending>,
    snapshot: Snapshot,
    ui: Screen,
    endpoint: RichTextInput,
    token: RichTextInput,
    composer: RichTextInput,
    drafts: BTreeMap<String, String>,
    focus_token: bool,
    status: String,
    next_poll: u64,
    connected: bool,
}

fn field(mode: TextMode, placeholder: &str, max: usize) -> RichTextInput {
    RichTextInput::new("", mode)
        .with_placeholder(placeholder)
        .with_max_bytes(max)
}

impl App {
    fn new() -> Self {
        Self {
            connection: None,
            pending: None,
            snapshot: Snapshot::default(),
            ui: Screen::new(),
            endpoint: field(TextMode::Url, "https://fax.example.org", 1024),
            token: field(TextMode::Password, "Fax access token", 256),
            composer: field(TextMode::SingleLineProse, "Message this room", 8_000),
            drafts: BTreeMap::new(),
            focus_token: false,
            status: String::new(),
            next_poll: 0,
            connected: false,
        }
    }

    fn request(&mut self, window: &mut Window, body: Value, kind: RequestKind) -> bool {
        let Some(link) = &self.connection else {
            return false;
        };
        if self.pending.as_ref().is_some_and(|p| {
            !p.kind.state() || matches!(kind, RequestKind::State { recover: false })
        }) {
            return false;
        }
        if let Some(mut old) = self.pending.take() {
            old.transfer.cancel(window);
        }
        match Transfer::start(window, &link.url, &link.token, &body) {
            Ok(transfer) => {
                self.pending = Some(Pending { transfer, kind });
                true
            }
            Err(error) => {
                self.failed(window, kind, error);
                false
            }
        }
    }

    fn refresh(&mut self, window: &mut Window) {
        self.request(
            window,
            json!({
                "action": "state",
                "view": "chat",
                "projectId": self.snapshot.project.as_ref().map(|p| &p.id),
                "roomId": self.snapshot.room.as_ref().map(|r| &r.id),
            }),
            RequestKind::State { recover: true },
        );
    }

    fn select(
        &mut self,
        window: &mut Window,
        project: Option<String>,
        room: Option<String>,
        recover: bool,
    ) {
        self.request(
            window,
            json!({
                "action": "state", "view": "chat", "projectId": project, "roomId": room,
            }),
            RequestKind::State { recover },
        );
    }

    fn sign_in(&mut self, window: &mut Window) {
        let Some(url) = api::endpoint(self.endpoint.text()) else {
            self.status = "Enter a trusted HTTPS origin or its /api URL.".into();
            self.focus_token = false;
            return;
        };
        if !api::bearer(self.token.text()) {
            self.focus_token = true;
            self.status = "Enter the access token from your Fax operator.".into();
            return;
        }
        let token = Zeroizing::new(String::from(self.token.text()));
        self.token = field(TextMode::Password, "Fax access token", 256);
        self.connection = Some(Connection { url, token });
        self.status = "Connecting to Fax…".into();
        self.select(window, None, None, false);
    }

    fn sign_out(&mut self, window: &mut Window) {
        if let Some(mut pending) = self.pending.take() {
            pending.transfer.cancel(window);
        }
        self.connection = None;
        self.snapshot = Snapshot::default();
        self.drafts.clear();
        self.composer.clear();
        self.token = field(TextMode::Password, "Fax access token", 256);
        self.ui.clear();
        self.focus_token = true;
        self.status.clear();
        self.connected = false;
    }

    fn remember_draft(&mut self, room: &str) {
        if self.composer.text().is_empty() {
            self.drafts.remove(room);
        } else {
            if self.drafts.len() >= 32 && !self.drafts.contains_key(room) {
                self.drafts.pop_first();
            }
            self.drafts
                .insert(String::from(room), String::from(self.composer.text()));
        }
    }

    fn update_snapshot(&mut self, next: Snapshot) -> bool {
        let old_room = self.snapshot.room.as_ref().map(|room| &room.id);
        let new_room = next.room.as_ref().map(|room| &room.id);
        if old_room != new_room {
            if let Some(old) = old_room.cloned() {
                self.remember_draft(&old);
            }
            let restored = new_room.and_then(|id| self.drafts.remove(id));
            self.composer
                .set_text(restored.as_deref().unwrap_or_default());
            self.ui.reset_scroll();
        }
        let changed = self.snapshot != next;
        self.snapshot = next;
        changed
    }

    fn tick(&mut self, window: &mut Window) -> bool {
        if let Some(mut pending) = self.pending.take() {
            match pending.transfer.step(window) {
                Ok(None) => {
                    self.pending = Some(pending);
                    return false;
                }
                Ok(Some(bytes)) => return self.accept(window, pending.kind, &bytes),
                Err(error) => return self.failed(window, pending.kind, error),
            }
        }
        if self.connection.is_some() && sex_pdx::get_ticks() >= self.next_poll {
            self.refresh(window);
            return true;
        }
        false
    }

    fn accept(&mut self, window: &mut Window, kind: RequestKind, bytes: &[u8]) -> bool {
        self.next_poll = sex_pdx::get_ticks().saturating_add(POLL_MS);
        match kind {
            RequestKind::State { .. } => match api::parse_snapshot(bytes) {
                Ok(snapshot) => {
                    let changed = self.update_snapshot(snapshot)
                        || !self.connected
                        || !self.status.is_empty();
                    self.connected = true;
                    self.status.clear();
                    changed
                }
                Err(error) => self.failed(window, kind, error),
            },
            RequestKind::Send => {
                if !serde_json::from_slice::<Value>(bytes)
                    .ok()
                    .is_some_and(|value| value["id"].is_string())
                {
                    return self.failed(window, kind, Failure::Invalid);
                }
                self.composer.clear();
                self.ui.latest();
                self.refresh(window);
                true
            }
            RequestKind::OpenRoom { project } => match api::room_reply(bytes) {
                Ok(room) => {
                    self.select(window, Some(project), Some(room), true);
                    true
                }
                Err(error) => self.failed(window, RequestKind::OpenRoom { project }, error),
            },
        }
    }

    fn failed(&mut self, window: &mut Window, kind: RequestKind, error: Failure) -> bool {
        self.next_poll = sex_pdx::get_ticks().saturating_add(POLL_MS);
        self.connected = false;
        if matches!(error, Failure::Http(401)) {
            self.sign_out(window);
        } else if matches!(error, Failure::Http(404 | 403))
            && matches!(kind, RequestKind::State { recover: true })
        {
            self.update_snapshot(Snapshot::default());
            self.select(window, None, None, false);
        }
        self.status =
            if matches!(kind, RequestKind::Send) && !matches!(error, Failure::Http(400..=499)) {
                format!(
                    "Send unconfirmed. Check the room before retrying. {}",
                    error.message()
                )
            } else {
                error.message()
            };
        true
    }

    fn send(&mut self, window: &mut Window) {
        let Some(room) = self.snapshot.room.as_ref() else {
            return;
        };
        let text = self.composer.text().trim();
        if !text.is_empty()
            && self.request(
                window,
                json!({
                    "action": "post", "roomId": room.id, "body": text,
                }),
                RequestKind::Send,
            )
        {
            self.status = "Sending message…".into();
        }
    }

    fn activate(&mut self, window: &mut Window, action: Action) {
        match action {
            Action::Connect => self.sign_in(window),
            Action::Disconnect => self.sign_out(window),
            Action::Refresh => self.refresh(window),
            Action::Project(id) => self.select(window, Some(id), None, true),
            Action::Room(id) => self.select(
                window,
                self.snapshot.project.as_ref().map(|p| p.id.clone()),
                Some(id),
                true,
            ),
            Action::Send => self.send(window),
            Action::Dm(username) => {
                if let Some(project) = self.snapshot.project.as_ref().map(|p| p.id.clone()) {
                    self.request(
                        window,
                        json!({
                            "action": "dm", "projectId": project, "username": username,
                        }),
                        RequestKind::OpenRoom { project },
                    );
                }
            }
            Action::Thread { anchor, title } => {
                if let (Some(project), Some(room)) = (&self.snapshot.project, &self.snapshot.room) {
                    let project = project.id.clone();
                    if let Some(existing) = self.snapshot.project.as_ref().and_then(|p| {
                        p.rooms.iter().find(|r| {
                            r.parent_id.as_deref() == Some(room.id.as_str())
                                && r.anchor_id.as_deref() == Some(anchor.as_str())
                        })
                    }) {
                        self.select(window, Some(project), Some(existing.id.clone()), true);
                    } else {
                        self.request(window, json!({
                            "action": "room", "projectId": project, "parentId": room.id, "anchorId": anchor,
                            "name": title,
                        }), RequestKind::OpenRoom { project });
                    }
                }
            }
            nav => self.ui.navigate(nav),
        }
    }

    fn event(&mut self, window: &mut Window, event: Event) -> bool {
        self.endpoint.observe_event(&event);
        self.token.observe_event(&event);
        self.composer.observe_event(&event);
        let online = self.connection.is_some();
        let mutating = self.pending.as_ref().is_some_and(|p| !p.kind.state());
        match event {
            Event::Resize { .. } => true,
            Event::Key(key) if !online => {
                match key.code {
                    0x0f => self.focus_token = !self.focus_token,
                    _ if self.focus_token => {
                        if self.token.handle_key(window, key).submitted {
                            self.sign_in(window);
                        }
                    }
                    _ => {
                        if self.endpoint.handle_key(window, key).submitted {
                            self.focus_token = true;
                        }
                    }
                }
                true
            }
            Event::Key(key) if key.code == 0x3f => {
                self.refresh(window);
                true
            }
            Event::Key(key) if key.code == 0x49 => self.ui.scroll(12),
            Event::Key(key) if key.code == 0x51 => self.ui.scroll(-12),
            Event::Key(key) if !mutating && self.snapshot.room.is_some() => {
                if self.composer.handle_key(window, key).submitted {
                    self.send(window);
                }
                true
            }
            Event::Pointer(p) => {
                if !online {
                    let endpoint = self.endpoint.handle_pointer(window, p);
                    let token = self.token.handle_pointer(window, p);
                    if endpoint.focus_requested {
                        self.focus_token = false;
                    }
                    if token.focus_requested {
                        self.focus_token = true;
                    }
                    if endpoint.handled || token.handled {
                        return true;
                    }
                } else if !mutating
                    && self.snapshot.room.is_some()
                    && self.composer.handle_pointer(window, p).handled
                {
                    return true;
                }
                match p.kind {
                    Kind::Down { button: 0 } => {
                        if let Some(action) = self.ui.hit(p.x.into(), p.y.into()) {
                            self.activate(window, action);
                            return true;
                        }
                    }
                    Kind::Wheel { steps } if online => {
                        return self.ui.scroll_at(p.x.into(), p.y.into(), steps as i32)
                    }
                    _ => {}
                }
                false
            }
            _ => false,
        }
    }

    fn show(&mut self, window: &mut Window) {
        if self.connection.is_some() {
            let busy = self.pending.as_ref().is_some_and(|p| !p.kind.state());
            self.ui.chat(
                window,
                &self.snapshot,
                &mut self.composer,
                &self.status,
                self.connected,
                busy,
            );
        } else {
            self.ui.setup(
                window,
                &mut self.endpoint,
                &mut self.token,
                self.focus_token,
                &self.status,
            );
        }
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo<'_>) -> ! {
    sex_pdx::serial_record!("[project-fax] stopped after an internal error");
    sex_pdx::task_finish(1)
}

#[no_mangle]
pub extern "C" fn _start() -> ! {
    let _ = sex_app::tls::init();
    sex_app::with_stack(1024 * 1024, run)
}

extern "C" fn run() -> ! {
    let mut window = Window::open();
    window.title(b"Project Fax");
    window.want_keys(app_key::DESKTOP_KEYS);
    let mut app = App::new();
    let mut dirty = true;
    loop {
        dirty |= app.tick(&mut window);
        if let Some(event) = window.next_within(if app.pending.is_some() { 12 } else { 70 }) {
            if matches!(event, Event::Close) {
                app.sign_out(&mut window);
                window.close();
            }
            dirty |= app.event(&mut window, event);
        }
        if dirty && window.ready() {
            app.show(&mut window);
            dirty = false;
        }
    }
}
