// SPDX-License-Identifier: GPL-3.0-only
use alloc::{format, string::String, vec::Vec};
use core::str;
use serde::Deserialize;
use serde_json::Value;
use sex_app::{net, Window};
use sex_fetch::{ChunkScan, Framing, Head, Request, Url};
use zeroize::Zeroizing;

const LIMIT: usize = 5 * 1024 * 1024;
const RAW_LIMIT: usize = LIMIT + sex_fetch::HEAD_MAX + 512 * 1024;

#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
pub struct Snapshot {
    pub me: Option<Account>,
    pub projects: Vec<ProjectLabel>,
    pub project: Option<Project>,
    pub room: Option<Room>,
    pub messages: Vec<Message>,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct Account {
    pub username: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct ProjectLabel {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub rooms: Vec<Room>,
    pub agents: Vec<Agent>,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub parent_id: Option<String>,
    pub anchor_id: Option<String>,
    pub peer: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct Message {
    pub id: String,
    pub author: String,
    pub body: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub username: String,
    pub name: String,
    pub online: bool,
    pub status: String,
    pub model: Option<String>,
    pub model_source: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct LogStream {
    pub id: String,
    pub label: String,
    pub source: String,
    pub owner: String,
    pub next: u64,
}

#[derive(Deserialize)]
pub struct LogRecord {
    pub seq: u64,
    pub body: String,
}

#[derive(Deserialize)]
pub struct LogStreams {
    pub streams: Vec<LogStream>,
}

#[derive(Deserialize)]
pub struct LogRecords {
    pub records: Vec<LogRecord>,
    pub next: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassportChallenge {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum PassportReply {
    Pending,
    #[serde(rename_all = "camelCase")]
    Approved {
        token: String,
        project_id: String,
        expires_at: u64,
    },
}

pub fn passport_urls(api_url: &str) -> Option<(String, String)> {
    let api_url = endpoint(api_url)?;
    let origin = api_url.strip_suffix("/api")?;
    Some((
        format!("{origin}/auth/leeloo/device"),
        format!("{origin}/auth/leeloo"),
    ))
}

pub fn is_user_code(value: &str) -> bool {
    value.len() == 11
        && value.bytes().enumerate().all(|(at, byte)| {
            if at == 5 {
                byte == b'-'
            } else {
                b"BCDFGHJKLMNPQRSTVWXZ".contains(&byte)
            }
        })
}

pub fn is_project_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(at, byte)| {
            if matches!(at, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}

#[derive(Debug)]
pub enum Failure {
    Http(u16),
    Transport(net::Error),
    Invalid,
    Oversized,
}

impl Failure {
    pub fn message(&self) -> String {
        match self {
            Self::Http(401) => "Sign-in failed. Check the access token.".into(),
            Self::Http(403) => "Your project role does not permit this action.".into(),
            Self::Http(404) => "This project or room is no longer available.".into(),
            Self::Http(409) => "The workspace changed. Refresh and try again.".into(),
            Self::Http(status) => format!("Fax returned HTTP {status}."),
            Self::Transport(error) => String::from_utf8_lossy(net::message(*error)).into_owned(),
            Self::Invalid => "The server returned an invalid Fax response.".into(),
            Self::Oversized => "The Fax response exceeded the native client's size limit.".into(),
        }
    }
}

/// Validate before constructing a request so no credential can go to a plaintext
/// connection, URL userinfo, or a different origin via a redirect.
pub fn endpoint(input: &str) -> Option<String> {
    let input = input.trim();
    if input.is_empty()
        || input.len() > 1024
        || input.bytes().any(|b| b <= b' ' || b == 127)
        || input.contains(['@', '#', '?'])
    {
        return None;
    }
    let url = Url::parse(input).ok()?;
    if !url.secure || !matches!(url.target.as_str(), "/" | "/api" | "/api/") {
        return None;
    }
    Some(format!("{}/api", url.origin()))
}

pub fn bearer(input: &str) -> bool {
    (32..=256).contains(&input.len())
        && input
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub struct Transfer {
    socket: net::Duplex,
    bytes: Vec<u8>,
    head: Option<(Head, usize, Framing)>,
    chunks: ChunkScan,
    deadline: u64,
}

impl Transfer {
    pub fn start(
        window: &mut Window,
        url: &str,
        token: &str,
        body: &Value,
    ) -> Result<Self, Failure> {
        if !bearer(token) {
            return Err(Failure::Invalid);
        }
        Self::post(window, url, Some(token), body)
    }

    pub fn passport(window: &mut Window, api_url: &str, body: &Value) -> Result<Self, Failure> {
        let (url, _) = passport_urls(api_url).ok_or(Failure::Invalid)?;
        Self::post(window, &url, None, body)
    }

    fn post(
        window: &mut Window,
        url: &str,
        token: Option<&str>,
        body: &Value,
    ) -> Result<Self, Failure> {
        let target = Url::parse(url).map_err(|_| Failure::Invalid)?;
        if !target.secure {
            return Err(Failure::Invalid);
        }
        let json = Zeroizing::new(serde_json::to_vec(body).map_err(|_| Failure::Invalid)?);
        let auth = token.map(|token| Zeroizing::new(format!("Bearer {token}")));
        let mut headers = Vec::from([
            ("Content-Type", "application/json"),
            ("Accept", "application/json"),
        ]);
        if let Some(auth) = &auth {
            headers.push(("Authorization", auth.as_str()));
        }
        let req = Request {
            method: "POST",
            url,
            headers: &headers,
            body: &json,
            trusted_origin: false,
            referrer: None,
        };
        let data = sex_fetch::encode(&req, &target, None).map_err(|_| Failure::Invalid)?;
        // Duplex gives each request a fresh connection, with no automatic replay of
        // a POST if the request committed but the acknowledgment was lost.
        let socket = net::Duplex::start(window, &target.host, target.port, true, data)
            .map_err(Failure::Transport)?;
        Ok(Self {
            socket,
            bytes: Vec::new(),
            head: None,
            chunks: ChunkScan::new(),
            deadline: sex_pdx::get_ticks().saturating_add(25_000),
        })
    }

    pub fn cancel(&mut self, window: &mut Window) {
        self.socket.close(window);
    }

    pub fn step(&mut self, window: &mut Window) -> Result<Option<Vec<u8>>, Failure> {
        let result = self.receive(window);
        if !matches!(result, Ok(None)) {
            self.cancel(window);
        }
        result
    }

    fn receive(&mut self, window: &mut Window) -> Result<Option<Vec<u8>>, Failure> {
        if sex_pdx::get_ticks() >= self.deadline {
            return Err(Failure::Transport(net::Error::TooSlow));
        }
        if !self
            .socket
            .poll(window, &mut self.bytes)
            .map_err(Failure::Transport)?
        {
            return Ok(None);
        }
        if self.bytes.len() > RAW_LIMIT {
            return Err(Failure::Oversized);
        }
        if self.head.is_none() {
            let Some((head, start)) =
                sex_fetch::parse_head(&self.bytes).map_err(|_| Failure::Invalid)?
            else {
                return Ok(None);
            };
            if !(200..300).contains(&head.status) {
                return Err(Failure::Http(head.status));
            }
            if !head
                .content_type()
                .split(';')
                .next()
                .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"))
            {
                return Err(Failure::Invalid);
            }
            let framing = head.framing("POST").map_err(|_| Failure::Invalid)?;
            if matches!(framing, Framing::Length(n) if n > LIMIT as u64) {
                return Err(Failure::Oversized);
            }
            self.head = Some((head, start, framing));
        }
        let Some((head, start, framing)) = &self.head else {
            return Ok(None);
        };
        let body = &self.bytes[*start..];
        let complete = match framing {
            Framing::Chunked => self
                .chunks
                .advance(body)
                .map_err(|_| Failure::Invalid)?
                .is_some(),
            Framing::Length(n) => body.len() as u64 >= *n,
            _ => return Err(Failure::Invalid),
        };
        if !complete {
            return Ok(None);
        }
        sex_fetch::decode(head, "POST", body, LIMIT)
            .map(Some)
            .map_err(|error| match error {
                sex_fetch::Error::TooLarge => Failure::Oversized,
                _ => Failure::Invalid,
            })
    }
}

pub fn parse_snapshot(bytes: &[u8]) -> Result<Snapshot, Failure> {
    serde_json::from_slice(bytes).map_err(|_| Failure::Invalid)
}

pub fn room_reply(bytes: &[u8]) -> Result<String, Failure> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct RoomReply {
        room_id: String,
    }
    serde_json::from_slice::<RoomReply>(bytes)
        .map(|value| value.room_id)
        .map_err(|_| Failure::Invalid)
}
