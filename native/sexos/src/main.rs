// SPDX-License-Identifier: GPL-3.0-only
#![no_std]
#![no_main]

extern crate alloc;

mod api;
mod ui;

use alloc::{collections::BTreeMap, format, string::String, vec::Vec};
use api::{
    Failure, LogRecord, LogRecords, LogStream, LogStreams, PassportChallenge, PassportReply,
    Snapshot, Transfer,
};
use serde_json::{json, Value};
use sex_app::{Event, RichTextInput, TextMode, Window};
use sex_pdx::{app_key, app_pointer::Kind};
use ui::{Action, LogPane, Screen};
use zeroize::Zeroizing;

const POLL_MS: u64 = 4_000;
const LOG_SIZE: usize = 24;
const LOG_HISTORY: usize = 128;

struct Connection {
    url: String,
    token: Zeroizing<String>,
}

enum RequestKind {
    State { recover: bool },
    Send,
    OpenRoom { project: String },
    LogStreams,
    LogRecords(LogRequest),
    PassportStart,
    PassportPoll,
}

struct Passport {
    api_url: String,
    verification_uri: String,
    user_code: String,
    device_code: Option<Zeroizing<String>>,
    interval_ms: u64,
    deadline: u64,
    next_poll: u64,
}

struct LogRequest {
    stream: String,
    phrase: String,
    from: u64,
    previous: Vec<u64>,
    following: bool,
}

struct Logs {
    project: String,
    streams: Vec<LogStream>,
    page: Option<LogRequest>,
    records: Vec<LogRecord>,
    next: Option<u64>,
    query: RichTextInput,
    following: bool,
}

impl RequestKind {
    fn state(&self) -> bool {
        matches!(self, Self::State { .. })
    }

    fn logs(&self) -> bool {
        matches!(self, Self::LogStreams | Self::LogRecords(_))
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
    logs: Option<Logs>,
    passport: Option<Passport>,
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
            logs: None,
            passport: None,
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

    fn start_passport(&mut self, window: &mut Window) {
        if self.passport.is_some() || self.connection.is_some() || self.pending.is_some() {
            return;
        }
        let Some(api_url) = api::endpoint(self.endpoint.text()) else {
            self.status = "Enter the trusted HTTPS Fax address first.".into();
            self.focus_token = false;
            return;
        };
        let Some((_, verification_uri)) = api::passport_urls(&api_url) else {
            return;
        };
        self.passport = Some(Passport {
            api_url,
            verification_uri,
            user_code: String::new(),
            device_code: None,
            interval_ms: 5_000,
            next_poll: u64::MAX,
            deadline: u64::MAX,
        });
        self.status = "Starting Leeloo sign-in…".into();
        self.passport_request(
            window,
            json!({"action": "start"}),
            RequestKind::PassportStart,
        );
    }

    fn passport_request(&mut self, window: &mut Window, body: Value, kind: RequestKind) {
        let Some(passport) = &self.passport else {
            return;
        };
        match Transfer::passport(window, &passport.api_url, &body) {
            Ok(transfer) => self.pending = Some(Pending { transfer, kind }),
            Err(error) => {
                self.fail_passport(window, error, matches!(kind, RequestKind::PassportPoll));
            }
        }
    }

    fn cancel_passport(&mut self, window: &mut Window) {
        if self.passport.take().is_some() {
            if let Some(mut pending) = self.pending.take() {
                pending.transfer.cancel(window);
            }
        }
        self.status.clear();
    }

    fn accept_passport_start(&mut self, window: &mut Window, bytes: &[u8]) -> bool {
        let Ok(payload) = serde_json::from_slice::<PassportChallenge>(bytes) else {
            return self.fail_passport(window, Failure::Invalid, false);
        };
        let Some(passport) = &mut self.passport else {
            return false;
        };
        if !api::bearer(&payload.device_code)
            || payload.device_code.len() != 43
            || !api::is_user_code(&payload.user_code)
            || payload.verification_uri != passport.verification_uri
            || !(1..=300).contains(&payload.expires_in)
            || !(5..=30).contains(&payload.interval)
        {
            return self.fail_passport(window, Failure::Invalid, false);
        }
        let now = sex_pdx::get_ticks();
        passport.user_code = payload.user_code;
        passport.device_code = Some(Zeroizing::new(payload.device_code));
        passport.interval_ms = payload.interval * 1_000;
        passport.next_poll = now.saturating_add(passport.interval_ms);
        passport.deadline = now.saturating_add(payload.expires_in * 1_000);
        self.status = "Waiting for approval in your browser…".into();
        true
    }

    fn accept_passport_poll(&mut self, window: &mut Window, bytes: &[u8]) -> bool {
        match serde_json::from_slice::<PassportReply>(bytes) {
            Ok(PassportReply::Pending) => {
                if let Some(passport) = &mut self.passport {
                    passport.next_poll = sex_pdx::get_ticks().saturating_add(passport.interval_ms);
                }
                false
            }
            Ok(PassportReply::Approved {
                token,
                project_id,
                expires_at,
            }) if api::bearer(&token) && api::is_project_id(&project_id) && expires_at > 0 => {
                let Some(passport) = self.passport.take() else {
                    return false;
                };
                self.token = field(TextMode::Password, "Fax access token", 256);
                self.connection = Some(Connection {
                    url: passport.api_url,
                    token: Zeroizing::new(token),
                });
                self.status = "Connecting to Fax…".into();
                self.select(window, Some(project_id), None, false);
                true
            }
            _ => self.fail_passport(window, Failure::Invalid, true),
        }
    }

    fn fail_passport(&mut self, window: &mut Window, error: Failure, polling: bool) -> bool {
        if polling && matches!(error, Failure::Http(429) | Failure::Transport(_)) {
            if let Some(passport) = &mut self.passport {
                if matches!(error, Failure::Http(429)) {
                    passport.interval_ms = (passport.interval_ms + 5_000).min(30_000);
                }
                passport.next_poll = sex_pdx::get_ticks().saturating_add(passport.interval_ms);
                self.status = "Waiting for approval. Retrying the connection…".into();
                return true;
            }
        }
        self.cancel_passport(window);
        self.status = match error {
            Failure::Http(404 | 405) if !polling => {
                "This Fax host does not offer Leeloo sign-in.".into()
            }
            Failure::Http(404 | 410) if polling => "The sign-in code expired. Start again.".into(),
            Failure::Http(403) if polling => {
                "The approved project access changed. Start again.".into()
            }
            other => other.message(),
        };
        true
    }

    fn sign_out(&mut self, window: &mut Window) {
        if let Some(mut pending) = self.pending.take() {
            pending.transfer.cancel(window);
        }
        self.connection = None;
        self.passport = None;
        self.logs = None;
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
        if let Some(passport) = &self.passport {
            let now = sex_pdx::get_ticks();
            if now >= passport.deadline {
                self.cancel_passport(window);
                self.status = "The sign-in code expired. Start again.".into();
                return true;
            }
            if now >= passport.next_poll {
                if let Some(code) = &passport.device_code {
                    let body = json!({"action": "poll", "deviceCode": code.as_str()});
                    self.passport_request(window, body, RequestKind::PassportPoll);
                }
            }
            return false;
        }
        if self.connection.is_some() && sex_pdx::get_ticks() >= self.next_poll {
            if let Some(logs) = &self.logs {
                if logs.following {
                    self.load_log_streams(window);
                    return true;
                }
            } else {
                self.refresh(window);
                return true;
            }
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
            RequestKind::PassportStart => self.accept_passport_start(window, bytes),
            RequestKind::PassportPoll => self.accept_passport_poll(window, bytes),
            RequestKind::LogStreams => self.accept_log_streams(window, bytes),
            RequestKind::LogRecords(page) => self.accept_log_records(window, page, bytes),
        }
    }

    fn failed(&mut self, window: &mut Window, kind: RequestKind, error: Failure) -> bool {
        self.next_poll = sex_pdx::get_ticks().saturating_add(POLL_MS);
        if matches!(kind, RequestKind::PassportStart | RequestKind::PassportPoll) {
            return self.fail_passport(window, error, matches!(kind, RequestKind::PassportPoll));
        }
        if kind.logs() && !matches!(error, Failure::Http(401)) {
            if let Some(logs) = &mut self.logs {
                logs.following = false;
                if matches!(error, Failure::Http(403 | 404)) {
                    logs.streams.clear();
                    logs.records.clear();
                    logs.page = None;
                    logs.next = None;
                }
            }
            self.status = error.message();
            return true;
        }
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

    fn open_logs(&mut self, window: &mut Window) {
        if self.pending.as_ref().is_some_and(|p| !p.kind.state()) {
            return;
        }
        let Some(project) = self.snapshot.project.as_ref() else {
            return;
        };
        self.logs = Some(Logs {
            project: project.id.clone(),
            streams: Vec::new(),
            page: None,
            records: Vec::new(),
            next: None,
            query: field(TextMode::SingleLineProse, "Search serial logs", 160),
            following: true,
        });
        self.status = "Loading serial logs…".into();
        self.load_log_streams(window);
    }

    fn close_logs(&mut self, window: &mut Window) {
        if self.pending.as_ref().is_some_and(|p| p.kind.logs()) {
            if let Some(mut pending) = self.pending.take() {
                pending.transfer.cancel(window);
            }
        }
        self.logs = None;
        self.status.clear();
        self.refresh(window);
    }

    fn load_log_streams(&mut self, window: &mut Window) {
        let Some(logs) = &self.logs else { return };
        self.request(
            window,
            json!({
                "action": "log_list", "projectId": logs.project,
            }),
            RequestKind::LogStreams,
        );
    }

    fn accept_log_streams(&mut self, window: &mut Window, bytes: &[u8]) -> bool {
        let Ok(LogStreams { streams }) = serde_json::from_slice(bytes) else {
            return self.failed(window, RequestKind::LogStreams, Failure::Invalid);
        };
        let Some(logs) = &mut self.logs else {
            return false;
        };
        let selected = logs.page.as_ref().map(|page| page.stream.as_str());
        let stream = streams
            .iter()
            .find(|stream| Some(stream.id.as_str()) == selected)
            .or_else(|| streams.first());
        let page = stream.map(Self::tail);
        let already_current = stream
            .zip(logs.page.as_ref())
            .is_some_and(|(stream, page)| {
                page.following
                    && page.stream == stream.id
                    && logs
                        .records
                        .last()
                        .map_or(0, |record| record.seq.saturating_add(1))
                        == stream.next
            });
        let changed = logs.streams != streams || !self.status.is_empty();
        logs.streams = streams;
        if let Some(page) = page {
            self.status.clear();
            if !already_current {
                self.request_log_page(window, page);
            }
        } else {
            logs.page = None;
            logs.records.clear();
            logs.next = None;
            self.status = "No serial logs have been captured for this project.".into();
        }
        changed || !already_current
    }

    fn tail(stream: &LogStream) -> LogRequest {
        LogRequest {
            stream: stream.id.clone(),
            phrase: String::new(),
            from: stream.next.saturating_sub(LOG_SIZE as u64),
            previous: Vec::new(),
            following: true,
        }
    }

    fn request_log_page(&mut self, window: &mut Window, page: LogRequest) {
        let mut body = json!({
            "action": if page.phrase.is_empty() { "log_read" } else { "log_search" },
            "id": page.stream, "from": page.from, "limit": LOG_SIZE + 1,
        });
        if !page.phrase.is_empty() {
            body["query"] = json!(&page.phrase);
        }
        self.request(window, body, RequestKind::LogRecords(page));
    }

    fn accept_log_records(&mut self, window: &mut Window, page: LogRequest, bytes: &[u8]) -> bool {
        let Ok(LogRecords { mut records, next }) = serde_json::from_slice(bytes) else {
            return self.failed(window, RequestKind::LogRecords(page), Failure::Invalid);
        };
        let Some(logs) = &mut self.logs else {
            return false;
        };
        let more = records.len() > LOG_SIZE
            || page.phrase.is_empty()
                && records
                    .last()
                    .is_some_and(|record| record.seq.saturating_add(1) < next);
        records.truncate(LOG_SIZE);
        logs.next = if more {
            records.last().map(|record| record.seq.saturating_add(1))
        } else {
            None
        };
        logs.following = page.following;
        if let Some(stream) = logs
            .streams
            .iter_mut()
            .find(|stream| stream.id == page.stream)
        {
            stream.next = next;
        }
        logs.records = records;
        logs.page = Some(page);
        self.ui.reset_log_scroll();
        if logs.following {
            self.ui.show_log_tail();
        }
        self.status.clear();
        true
    }

    fn log_action(&mut self, window: &mut Window, action: Action) {
        let Some(logs) = &mut self.logs else { return };
        if self.pending.is_some() {
            return;
        }
        if matches!(action, Action::LogLatest) {
            if let Some(page) = logs.page.as_mut() {
                page.following = false;
            }
            logs.query.clear();
            logs.following = true;
            self.load_log_streams(window);
            return;
        }
        if let Action::LogStream(id) = action {
            if let Some(stream) = logs.streams.iter().find(|s| s.id == id) {
                let page = Self::tail(stream);
                logs.query.clear();
                self.request_log_page(window, page);
            }
            return;
        }
        let Some(old) = &logs.page else { return };
        let mut page = LogRequest {
            stream: old.stream.clone(),
            phrase: old.phrase.clone(),
            from: old.from,
            previous: old.previous.clone(),
            following: false,
        };
        match action {
            Action::LogSearch => {
                page.phrase = logs.query.text().trim().into();
                page.previous.clear();
                page.from = 0;
            }
            Action::LogNext => {
                let Some(next) = logs.next else { return };
                if !page.phrase.is_empty() {
                    if page.previous.len() >= LOG_HISTORY {
                        page.previous.remove(0);
                    }
                    page.previous.push(page.from);
                }
                page.from = next;
            }
            Action::LogPrevious if page.phrase.is_empty() && page.from > 0 => {
                page.from = page.from.saturating_sub(LOG_SIZE as u64);
            }
            Action::LogPrevious => {
                let Some(previous) = page.previous.pop() else {
                    return;
                };
                page.from = previous;
            }
            _ => return,
        }
        self.request_log_page(window, page);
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
            Action::StartPassport => self.start_passport(window),
            Action::CancelPassport => self.cancel_passport(window),
            Action::Disconnect => self.sign_out(window),
            Action::Refresh => self.refresh(window),
            Action::Project(id) => self.select(window, Some(id), None, true),
            Action::Room(id) => self.select(
                window,
                self.snapshot.project.as_ref().map(|p| p.id.clone()),
                Some(id),
                true,
            ),
            Action::Logs => self.open_logs(window),
            Action::CloseLogs => self.close_logs(window),
            Action::LogStream(_)
            | Action::LogPrevious
            | Action::LogNext
            | Action::LogLatest
            | Action::LogSearch => {
                self.log_action(window, action);
            }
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
        if self.logs.is_some() {
            return self.log_event(window, event);
        }
        if self.passport.is_some() {
            return match event {
                Event::Resize { .. } => true,
                Event::Key(key) if key.code == 0x01 => {
                    self.cancel_passport(window);
                    true
                }
                Event::Pointer(p) if matches!(p.kind, Kind::Down { button: 0 }) => {
                    if matches!(
                        self.ui.hit(p.x.into(), p.y.into()),
                        Some(Action::CancelPassport)
                    ) {
                        self.cancel_passport(window);
                        true
                    } else {
                        false
                    }
                }
                _ => false,
            };
        }
        let online = self.connection.is_some();
        let mutating = self.pending.as_ref().is_some_and(|p| !p.kind.state());
        match event {
            Event::Resize { .. } => true,
            Event::Key(key) if !online => {
                match key.code {
                    0x0f => self.focus_token = !self.focus_token,
                    0x26 if key.control => self.start_passport(window),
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
            Event::Key(key) if key.control && key.code == 0x26 => {
                self.open_logs(window);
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

    fn log_event(&mut self, window: &mut Window, event: Event) -> bool {
        let Some(logs) = &mut self.logs else {
            return false;
        };
        logs.query.observe_event(&event);
        match event {
            Event::Resize { .. } => true,
            Event::Key(key) if key.code == 0x01 => {
                self.close_logs(window);
                true
            }
            Event::Key(key) if key.code == 0x3f => {
                self.log_action(window, Action::LogLatest);
                true
            }
            Event::Key(key) if key.code == 0x49 || key.code == 0x51 => {
                self.log_action(
                    window,
                    if key.code == 0x49 {
                        Action::LogPrevious
                    } else {
                        Action::LogNext
                    },
                );
                true
            }
            Event::Key(key) if key.control && matches!(key.code, 0x48 | 0x50) => {
                if let Some(current) = logs
                    .page
                    .as_ref()
                    .and_then(|page| logs.streams.iter().position(|item| item.id == page.stream))
                {
                    let next = if key.code == 0x48 {
                        current.checked_sub(1)
                    } else {
                        current.checked_add(1)
                    };
                    let id = next
                        .and_then(|index| logs.streams.get(index))
                        .map(|stream| stream.id.clone());
                    if let Some(id) = id {
                        self.log_action(window, Action::LogStream(id));
                    }
                }
                true
            }
            Event::Key(key) if key.alt && matches!(key.code, 0x48 | 0x50) => {
                self.ui.log_scroll(if key.code == 0x48 { -1 } else { 1 })
            }
            Event::Key(key) => {
                if logs.query.handle_key(window, key).submitted {
                    self.log_action(window, Action::LogSearch);
                }
                true
            }
            Event::Pointer(pointer) => {
                if let Kind::Wheel { steps } = pointer.kind {
                    return self
                        .ui
                        .log_scroll_at(pointer.x.into(), pointer.y.into(), steps as i32);
                }
                if logs.query.handle_pointer(window, pointer).handled {
                    return true;
                }
                if matches!(pointer.kind, Kind::Down { button: 0 }) {
                    if let Some(action) = self.ui.hit(pointer.x.into(), pointer.y.into()) {
                        self.activate(window, action);
                        return true;
                    }
                }
                false
            }
            _ => false,
        }
    }

    fn show(&mut self, window: &mut Window) {
        if let Some(passport) = &self.passport {
            self.ui.passport(
                window,
                &passport.verification_uri,
                &passport.user_code,
                &self.status,
            );
        } else if let Some(logs) = &mut self.logs {
            let project = self
                .snapshot
                .project
                .as_ref()
                .map_or("Project Fax", |project| &project.name);
            let page = logs.page.as_ref();
            self.ui.logs(
                window,
                project,
                LogPane {
                    streams: &logs.streams,
                    selected: page.map(|page| page.stream.as_str()),
                    records: &logs.records,
                    query: &mut logs.query,
                    phrase: page.map_or("", |page| &page.phrase),
                    status: &self.status,
                    busy: self.pending.is_some(),
                    can_previous: page.is_some_and(|page| {
                        if page.phrase.is_empty() {
                            page.from > 0
                        } else {
                            !page.previous.is_empty()
                        }
                    }),
                    can_next: logs.next.is_some(),
                },
            );
        } else if self.connection.is_some() {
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
