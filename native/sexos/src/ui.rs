// SPDX-License-Identifier: GPL-3.0-only
use alloc::{format, string::String, vec::Vec};
use sex_app::{RichTextInput, TextFieldPalette, TextFieldRect, Window};
use sex_font::{
    raster::{scratch_len, FX},
    Font, GEIST_MONO, GEIST_SANS, GEIST_SANS_SEMIBOLD,
};
use sex_theme::candy_ui::{fill_rounded_rect, CandyPalette};

use crate::api::{Agent, LogRecord, LogStream, Room, Snapshot};

const INK: u32 = 0x10101b;
const NAV: u32 = 0x151524;
const PANEL: u32 = 0x1a192c;
const CARD: u32 = 0x222039;
const LINE: u32 = 0x312d49;
const HILITE: u32 = 0x34274d;
const LAVENDER: u32 = 0xd4baff;
const IRIS: u32 = 0x918bf7;
const WHITE: u32 = 0xf6f1ff;
const TEXT: u32 = 0xe2ddee;
const MUTE: u32 = 0xa9a3bd;
const MINT: u32 = 0x81e5bd;
const AMBER: u32 = 0xffcd8d;
const BODY_ROW: i32 = 21;
// The font API takes sizes in 1/64 px and returns positions in 1/256 px.
const FONT_SIZE_UNIT: u32 = 64;
const LOG_ROW: i32 = 18;

#[derive(Clone)]
pub enum Action {
    Connect,
    StartPassport,
    CancelPassport,
    Disconnect,
    Refresh,
    Project(String),
    Room(String),
    Send,
    Dm(String),
    Thread { anchor: String, title: String },
    Team,
    Logs,
    CloseLogs,
    LogStream(String),
    LogPrevious,
    LogNext,
    LogLatest,
    LogSearch,
}

pub struct LogPane<'a> {
    pub streams: &'a [LogStream],
    pub selected: Option<&'a str>,
    pub records: &'a [LogRecord],
    pub query: &'a mut RichTextInput,
    pub phrase: &'a str,
    pub status: &'a str,
    pub busy: bool,
    pub can_previous: bool,
    pub can_next: bool,
}

#[derive(Clone, Copy)]
struct Rect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

impl Rect {
    const fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Self { x, y, w, h }
    }

    fn contains(self, x: i32, y: i32) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.w && y < self.y + self.h
    }

    fn text_field(self) -> TextFieldRect {
        TextFieldRect {
            x: self.x,
            y: self.y,
            w: self.w,
            h: self.h,
        }
    }
}

struct Frame<'a> {
    pixels: &'a mut [u32],
    w: usize,
    h: usize,
}

impl Frame<'_> {
    fn rect(&mut self, r: Rect, color: u32) {
        let x0 = r.x.clamp(0, self.w as i32) as usize;
        let x1 = (r.x + r.w).clamp(0, self.w as i32) as usize;
        let y0 = r.y.clamp(0, self.h as i32) as usize;
        let y1 = (r.y + r.h).clamp(0, self.h as i32) as usize;
        if x0 < x1 {
            for y in y0..y1 {
                self.pixels[y * self.w + x0..y * self.w + x1].fill(color);
            }
        }
    }

    fn card(&mut self, r: Rect, radius: i32, color: u32) {
        if r.w > 0 && r.h > 0 {
            fill_rounded_rect(
                self.pixels,
                self.w,
                self.h,
                r.x,
                r.y,
                r.w,
                r.h,
                radius,
                color,
            );
        }
    }

    fn input(&mut self, input: &mut RichTextInput, r: Rect, focus: bool) {
        input.render(
            self.pixels,
            self.w,
            self.h,
            r.text_field(),
            focus,
            &input_palette(),
        );
    }

    fn menu(&mut self, input: &mut RichTextInput) {
        input.render_context_menu(self.pixels, self.w, self.h, &input_palette());
    }
}

fn input_palette() -> TextFieldPalette {
    let mut p = TextFieldPalette::from_candy(&CandyPalette::dark());
    p.bg = INK;
    p.border = LINE;
    p.border_focus = LAVENDER;
    p.text = WHITE;
    p.placeholder = MUTE;
    p
}

struct Painter {
    normal: Option<Font<'static>>,
    title: Option<Font<'static>>,
    mono: Option<Font<'static>>,
    raster: Vec<i32>,
    mask: Vec<u8>,
}

enum Face {
    Normal,
    Title,
    Mono,
}

impl Painter {
    fn new() -> Self {
        Self {
            normal: Font::new(GEIST_SANS),
            title: Font::new(GEIST_SANS_SEMIBOLD),
            mono: Font::new(GEIST_MONO),
            raster: Vec::new(),
            mask: Vec::new(),
        }
    }

    fn text(&mut self, f: &mut Frame<'_>, r: Rect, text: &str, px: u32, color: u32, strong: bool) {
        self.paint(
            f,
            r,
            text,
            px,
            color,
            if strong { Face::Title } else { Face::Normal },
        );
    }

    fn paint(&mut self, f: &mut Frame<'_>, r: Rect, text: &str, px: u32, color: u32, face: Face) {
        let font = match face {
            Face::Normal => self.normal.as_ref(),
            Face::Title => self.title.as_ref(),
            Face::Mono => self.mono.as_ref().or(self.normal.as_ref()),
        };
        let Some(font) = font else {
            return;
        };
        let size = px * FONT_SIZE_UNIT;
        let asc = font.ascender(size);
        let glyph_height = ((asc - font.descender(size)) / FX + 4).clamp(12, 64) as usize;
        let mut pen = r.x * FX;
        let far = (r.x + r.w).min(f.w as i32);
        let mut previous = None;
        for scalar in text.chars().take_while(|ch| *ch != '\n') {
            let Some(id) = font.glyph(scalar as u32).or_else(|| font.glyph('?' as u32)) else {
                continue;
            };
            if let Some(prev) = previous {
                pen += font.kerning(prev, id, size);
            }
            let advance = font.advance(id, size);
            if (pen + advance) / FX > far {
                break;
            }
            let at_x = pen.div_euclid(FX) - 2;
            let glyph_width = (advance / FX + 7).clamp(6, 64) as usize;
            let scratch = scratch_len(glyph_width, glyph_height);
            self.raster.resize(scratch, 0);
            self.mask.resize(glyph_width * glyph_height, 0);
            self.mask.fill(0);
            font.draw(
                id,
                size,
                pen.rem_euclid(FX) + 2 * FX,
                asc + FX,
                glyph_width,
                glyph_height,
                &mut self.raster,
                &mut self.mask,
            );
            for (dy, row) in self.mask.chunks_exact(glyph_width).enumerate() {
                let y = r.y + dy as i32;
                if y < 0 || y >= f.h as i32 || y >= r.y + r.h {
                    continue;
                }
                for (dx, &alpha) in row.iter().enumerate() {
                    let x = at_x + dx as i32;
                    if alpha == 0 || x < r.x || x < 0 || x >= far {
                        continue;
                    }
                    let pixel = &mut f.pixels[y as usize * f.w + x as usize];
                    *pixel = blend(*pixel, color, alpha as u32);
                }
            }
            previous = Some(id);
            pen += advance;
        }
    }

    fn lines(&self, text: &str, width: i32) -> Vec<String> {
        let mut lines = Vec::new();
        for paragraph in text.split('\n') {
            let mut start = 0;
            let mut step = 0;
            let mut break_at = None;
            for (i, ch) in paragraph.char_indices() {
                let advance = self
                    .normal
                    .as_ref()
                    .and_then(|f| {
                        f.glyph(ch as u32)
                            .map(|id| f.advance(id, 14 * FONT_SIZE_UNIT))
                    })
                    .unwrap_or(7 * FX);
                if ch.is_whitespace() {
                    break_at = Some(i);
                }
                if i > start && step + advance >= width * FX {
                    let end = break_at.filter(|end| *end > start).unwrap_or(i);
                    lines.push(String::from(paragraph[start..end].trim_end()));
                    start = end;
                    step = paragraph[start..i]
                        .chars()
                        .map(|ch| {
                            self.normal
                                .as_ref()
                                .and_then(|f| {
                                    f.glyph(ch as u32)
                                        .map(|id| f.advance(id, 14 * FONT_SIZE_UNIT))
                                })
                                .unwrap_or(7 * FX)
                        })
                        .sum();
                    break_at = None;
                }
                step += advance;
            }
            lines.push(String::from(paragraph[start..].trim_end()));
        }
        lines
    }

    fn mono_columns(&self, width: i32, px: u32) -> usize {
        let advance = self
            .mono
            .as_ref()
            .and_then(|font| {
                font.glyph('M' as u32)
                    .map(|id| font.advance(id, px * FONT_SIZE_UNIT))
            })
            .unwrap_or((px as i32 * 3 / 5).max(1) * FX);
        (width * FX / advance.max(1)).max(1) as usize
    }
}

fn blend(base: u32, ink: u32, alpha: u32) -> u32 {
    let channel = |shift| {
        (((base >> shift) & 255u32) * (255 - alpha) + ((ink >> shift) & 255u32) * alpha) / 255u32
    };
    (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

enum TranscriptRow {
    Author {
        name: String,
        anchor: String,
        title: String,
    },
    Body(String),
    Space,
}

struct SidebarRow {
    text: String,
    action: Option<Action>,
    active: bool,
}

struct SerialRow {
    number: Option<String>,
    body: String,
    band: bool,
}

#[derive(PartialEq, Eq)]
struct SerialPageKey {
    width: i32,
    stream: Option<String>,
    phrase: String,
    records: usize,
    first: Option<u64>,
    last: Option<u64>,
}

pub struct Screen {
    painter: Painter,
    hits: Vec<(Rect, Action)>,
    transcript: Vec<TranscriptRow>,
    cache_key: Option<(i32, usize, String, String)>,
    offset: usize,
    limit: usize,
    nav_offset: usize,
    nav_limit: usize,
    roster_offset: usize,
    roster_limit: usize,
    nav_rect: Rect,
    roster_rect: Option<Rect>,
    team_panel: bool,
    log_rows: Vec<SerialRow>,
    log_cache: Option<SerialPageKey>,
    log_offset: usize,
    log_limit: usize,
    log_rect: Rect,
    stream_offset: usize,
    stream_limit: usize,
    stream_rect: Option<Rect>,
}

impl Screen {
    pub fn new() -> Self {
        Self {
            painter: Painter::new(),
            hits: Vec::new(),
            transcript: Vec::new(),
            cache_key: None,
            offset: 0,
            limit: 0,
            nav_offset: 0,
            nav_limit: 0,
            roster_offset: 0,
            roster_limit: 0,
            nav_rect: Rect::new(0, 0, 0, 0),
            roster_rect: None,
            team_panel: false,
            log_rows: Vec::new(),
            log_cache: None,
            log_offset: 0,
            log_limit: 0,
            log_rect: Rect::new(0, 0, 0, 0),
            stream_offset: 0,
            stream_limit: 0,
            stream_rect: None,
        }
    }

    pub fn clear(&mut self) {
        self.transcript.clear();
        self.cache_key = None;
        self.offset = 0;
        self.nav_offset = 0;
        self.roster_offset = 0;
        self.reset_log_scroll();
        self.log_rows.clear();
        self.stream_offset = 0;
    }

    pub fn hit(&self, x: i32, y: i32) -> Option<Action> {
        self.hits
            .iter()
            .rev()
            .find(|(r, _)| r.contains(x, y))
            .map(|(_, a)| a.clone())
    }

    pub fn reset_scroll(&mut self) {
        self.offset = 0;
        self.cache_key = None;
    }

    pub fn latest(&mut self) {
        self.offset = 0;
    }

    pub fn scroll(&mut self, steps: i32) -> bool {
        Self::move_offset(&mut self.offset, self.limit, steps)
    }

    fn move_offset(offset: &mut usize, limit: usize, steps: i32) -> bool {
        let before = *offset;
        *offset = if steps >= 0 {
            offset.saturating_add(steps as usize).min(limit)
        } else {
            offset.saturating_sub(steps.unsigned_abs() as usize)
        };
        *offset != before
    }

    pub fn scroll_at(&mut self, x: i32, y: i32, steps: i32) -> bool {
        if self.roster_rect.is_some_and(|r| r.contains(x, y)) {
            Self::move_offset(&mut self.roster_offset, self.roster_limit, -steps)
        } else if self.nav_rect.contains(x, y) {
            Self::move_offset(&mut self.nav_offset, self.nav_limit, -steps)
        } else {
            self.scroll(steps * 3)
        }
    }

    pub fn reset_log_scroll(&mut self) {
        self.log_offset = 0;
        self.log_cache = None;
    }

    pub fn show_log_tail(&mut self) {
        // The next frame clamps this to its visible-line limit after wrapping.
        self.log_offset = usize::MAX;
    }

    pub fn log_scroll(&mut self, steps: i32) -> bool {
        Self::move_offset(&mut self.log_offset, self.log_limit, steps)
    }

    pub fn log_scroll_at(&mut self, x: i32, y: i32, steps: i32) -> bool {
        if self.stream_rect.is_some_and(|r| r.contains(x, y)) {
            Self::move_offset(
                &mut self.stream_offset,
                self.stream_limit,
                steps.saturating_neg(),
            )
        } else if self.log_rect.contains(x, y) {
            self.log_scroll(steps.saturating_mul(-3))
        } else {
            false
        }
    }

    pub fn navigate(&mut self, action: Action) {
        if matches!(action, Action::Team) {
            self.team_panel = !self.team_panel;
        }
    }

    fn button(
        &mut self,
        f: &mut Frame<'_>,
        r: Rect,
        label: &str,
        primary: bool,
        action: Option<Action>,
    ) {
        f.card(
            r,
            7,
            if primary && action.is_some() {
                LAVENDER
            } else {
                CARD
            },
        );
        self.painter.text(
            f,
            Rect::new(r.x + 11, r.y + (r.h - 16) / 2, r.w - 18, 20),
            label,
            12,
            match (primary, action.is_some()) {
                (true, true) => INK,
                (false, true) => TEXT,
                (_, false) => MUTE,
            },
            true,
        );
        if let Some(action) = action {
            self.hits.push((r, action));
        }
    }

    fn brand(&mut self, f: &mut Frame<'_>) {
        f.card(Rect::new(17, 12, 31, 31), 8, HILITE);
        for (i, width) in [14, 11, 8].iter().copied().enumerate() {
            f.card(
                Rect::new(25, 19 + 6 * i as i32, width, 3),
                1,
                if i == 0 { LAVENDER } else { IRIS },
            );
        }
        self.painter.text(
            f,
            Rect::new(58, 16, 135, 27),
            "Project Fax",
            18,
            WHITE,
            true,
        );
    }

    pub fn setup(
        &mut self,
        window: &mut Window,
        endpoint: &mut RichTextInput,
        token: &mut RichTextInput,
        focus_token: bool,
        status: &str,
    ) {
        let (w, h) = window.size();
        self.hits.clear();
        if w < 240 || h < 106 {
            return;
        }
        let pixels = window.frame(w, h);
        if pixels.len() < w * h {
            return;
        }
        let mut f = Frame { pixels, w, h };
        f.pixels.fill(INK);
        f.rect(Rect::new(0, 0, w as i32, 55), NAV);
        f.rect(Rect::new(0, 54, w as i32, 1), LINE);
        self.brand(&mut f);

        if h < 327 {
            let x = 14;
            let inner = w as i32 - 28;
            let rows = if h < 132 { 38 } else { 56 };
            if h < 132 {
                f.rect(Rect::new(0, rows, w as i32, h as i32 - rows), INK);
            }
            let passport_w = 107;
            let side_by_side = inner >= 370;
            let endpoint_w = if side_by_side {
                inner
            } else {
                inner - passport_w - 8
            };
            let token_w = if side_by_side {
                inner - 85 - passport_w - 8
            } else {
                inner - 85
            };
            f.input(endpoint, Rect::new(x, rows, endpoint_w, 30), !focus_token);
            f.input(token, Rect::new(x, rows + 35, token_w, 30), focus_token);
            self.button(
                &mut f,
                Rect::new(x + token_w + 8, rows + 35, 77, 30),
                "Connect",
                true,
                Some(Action::Connect),
            );
            self.button(
                &mut f,
                Rect::new(
                    x + inner - passport_w,
                    rows + if side_by_side { 35 } else { 0 },
                    passport_w,
                    30,
                ),
                "Leeloo sign-in",
                false,
                Some(Action::StartPassport),
            );
            if !status.is_empty() {
                self.painter.text(
                    &mut f,
                    Rect::new(x, rows + 67, inner, 19),
                    status,
                    11,
                    AMBER,
                    false,
                );
            }
            f.menu(if focus_token { token } else { endpoint });
            window.show_frame(w, h);
            return;
        }
        let card_w = (w as i32 - 32).min(427);
        let x = (w as i32 - card_w) / 2;
        let y = ((h as i32 - 280) / 2).max(58);
        f.card(Rect::new(x, y, card_w, 256), 13, PANEL);
        let content = x + 20;
        let inner = card_w - 40;
        self.painter.text(
            &mut f,
            Rect::new(content, y + 17, inner, 34),
            "Join your project workspace",
            19,
            WHITE,
            true,
        );
        self.painter.text(
            &mut f,
            Rect::new(content, y + 51, inner, 18),
            "Fax server",
            12,
            MUTE,
            true,
        );
        f.input(
            endpoint,
            Rect::new(content, y + 73, inner, 32),
            !focus_token,
        );
        self.painter.text(
            &mut f,
            Rect::new(content, y + 117, inner, 18),
            "Access token",
            12,
            MUTE,
            true,
        );
        f.input(token, Rect::new(content, y + 139, inner, 32), focus_token);
        let (connect_w, passport_w) = if inner < 210 {
            (65, inner - 71)
        } else {
            (93, 119)
        };
        self.button(
            &mut f,
            Rect::new(content, y + 186, connect_w, 32),
            "Connect",
            true,
            Some(Action::Connect),
        );
        self.button(
            &mut f,
            Rect::new(content + connect_w + 6, y + 186, passport_w, 32),
            "Leeloo sign-in",
            false,
            Some(Action::StartPassport),
        );
        let tip = if status.is_empty() {
            "Requires HTTPS. Your token stays in this session."
        } else {
            status
        };
        self.painter.text(
            &mut f,
            Rect::new(content, y + 230, inner, 20),
            tip,
            11,
            if status.is_empty() { MUTE } else { AMBER },
            false,
        );
        f.menu(if focus_token { token } else { endpoint });
        window.show_frame(w, h);
    }

    pub fn passport(
        &mut self,
        window: &mut Window,
        verification_uri: &str,
        code: &str,
        status: &str,
    ) {
        let (w, h) = window.size();
        self.hits.clear();
        if w < 240 || h < 106 {
            return;
        }
        let pixels = window.frame(w, h);
        if pixels.len() < w * h {
            return;
        }
        let mut f = Frame { pixels, w, h };
        let (width, height) = (w as i32, h as i32);
        f.pixels.fill(INK);
        f.rect(Rect::new(0, 0, width, 55), NAV);
        f.rect(Rect::new(0, 54, width, 1), LINE);
        self.brand(&mut f);
        self.button(
            &mut f,
            Rect::new(width - 79, 12, 65, 31),
            "Cancel",
            false,
            Some(Action::CancelPassport),
        );

        let compact = height < 260 || width < 300;
        let (x, inner, code_y) = if compact {
            (14, width - 28, if height < 132 { 45 } else { 62 })
        } else {
            let card_w = (width - 32).min(530);
            let card_x = (width - card_w) / 2;
            let card_y = ((height - 235) / 2).max(62);
            let card_bottom = height.min(card_y + 278) - 12;
            f.card(
                Rect::new(card_x, card_y, card_w, card_bottom - card_y),
                13,
                PANEL,
            );
            self.painter.text(
                &mut f,
                Rect::new(card_x + 18, card_y + 14, card_w - 36, 28),
                "Leeloo sign-in",
                19,
                WHITE,
                true,
            );
            (card_x + 18, card_w - 36, card_y + 48)
        };

        let code_h = if compact { 30 } else { 49 };
        let shown_code = if code.is_empty() { "Waiting…" } else { code };
        let code_columns = shown_code.chars().count();
        let code_px = (14..=if compact { 23 } else { 34 })
            .rev()
            .find(|&px| self.painter.mono_columns(inner - 48, px) >= code_columns)
            .unwrap_or(14);
        f.card(Rect::new(x, code_y, inner, code_h), 8, HILITE);
        self.caption(&mut f, x + 9, code_y + (code_h - 16) / 2, 35, "CODE");
        self.painter.paint(
            &mut f,
            Rect::new(
                x + 45,
                code_y + if compact { 2 } else { 5 },
                inner - 48,
                code_h - 6,
            ),
            shown_code,
            code_px,
            LAVENDER,
            Face::Mono,
        );
        let mut address_y = code_y + code_h + if compact { 2 } else { 11 };
        if !compact {
            self.caption(
                &mut f,
                x,
                address_y,
                inner,
                "Open this address in a browser, then choose Approve a device.",
            );
            address_y += 19;
        }
        let uri_px = if compact { 10 } else { 13 };
        let line_height = if compact { 13 } else { 17 };
        let columns = self.painter.mono_columns(inner, uri_px);
        let lines = verification_uri.chars().count().div_ceil(columns) as i32;
        if address_y + lines * line_height <= height - 3 {
            let mut rest = verification_uri;
            while !rest.is_empty() {
                let end = rest
                    .char_indices()
                    .nth(columns)
                    .map_or(rest.len(), |(index, _)| index);
                self.painter.paint(
                    &mut f,
                    Rect::new(x, address_y, inner, line_height),
                    &rest[..end],
                    uri_px,
                    TEXT,
                    Face::Mono,
                );
                address_y += line_height;
                rest = &rest[end..];
            }
        } else {
            self.caption(
                &mut f,
                x,
                address_y,
                inner,
                "Resize Fax to see the full approval address.",
            );
            address_y += line_height;
        }
        if !status.is_empty() && address_y + 15 <= height {
            self.painter.text(
                &mut f,
                Rect::new(x, address_y + 3, inner, 17),
                status,
                11,
                MUTE,
                false,
            );
        }
        window.show_frame(w, h);
    }

    fn caption(&mut self, f: &mut Frame<'_>, x: i32, y: i32, w: i32, caption: &str) {
        self.painter
            .text(f, Rect::new(x, y, w, 18), caption, 11, MUTE, true);
    }

    fn navigation(&mut self, f: &mut Frame<'_>, snap: &Snapshot, rect: Rect) {
        let mut entries = Vec::new();
        entries.push(SidebarRow {
            text: "PROJECTS".into(),
            action: None,
            active: false,
        });
        for p in &snap.projects {
            entries.push(SidebarRow {
                text: p.name.clone(),
                action: Some(Action::Project(p.id.clone())),
                active: snap
                    .project
                    .as_ref()
                    .is_some_and(|current| current.id == p.id),
            });
        }
        if let Some(project) = &snap.project {
            for (kind, label) in [
                ("room", "ROOMS"),
                ("thread", "THREADS"),
                ("dm", "DIRECT MESSAGES"),
            ] {
                if !project.rooms.iter().any(|r| r.kind == kind) {
                    continue;
                }
                entries.push(SidebarRow {
                    text: label.into(),
                    action: None,
                    active: false,
                });
                for r in project.rooms.iter().filter(|r| r.kind == kind) {
                    entries.push(SidebarRow {
                        text: room_name(r),
                        action: Some(Action::Room(r.id.clone())),
                        active: snap.room.as_ref().is_some_and(|current| current.id == r.id),
                    });
                }
            }
        }
        let rows = (rect.h.saturating_sub(16).max(0) / 30) as usize;
        self.nav_limit = entries.len().saturating_sub(rows);
        self.nav_offset = self.nav_offset.min(self.nav_limit);
        for (i, row) in entries.iter().skip(self.nav_offset).take(rows).enumerate() {
            let y = rect.y + 8 + 30 * i as i32;
            if let Some(action) = &row.action {
                let hit = Rect::new(rect.x + 8, y, rect.w - 16, 28);
                if row.active {
                    f.card(hit, 6, HILITE);
                    f.card(Rect::new(hit.x + 3, y + 5, 2, 18), 1, LAVENDER);
                }
                self.painter.text(
                    f,
                    Rect::new(hit.x + 10, y + 5, hit.w - 17, 20),
                    &row.text,
                    13,
                    if row.active { LAVENDER } else { TEXT },
                    row.active,
                );
                self.hits.push((hit, action.clone()));
            } else {
                self.caption(f, rect.x + 14, y + 7, rect.w - 20, &row.text);
            }
        }
    }

    fn roster(
        &mut self,
        f: &mut Frame<'_>,
        agents: &[Agent],
        me: Option<&str>,
        connected: bool,
        rect: Rect,
    ) {
        let in_this_session = |a: &Agent| connected && me == Some(a.username.as_str());
        let online = agents
            .iter()
            .filter(|a| a.online || in_this_session(a))
            .count();
        let title = format!("TEAM  ·  {online} ONLINE");
        self.caption(f, rect.x + 14, rect.y + 13, rect.w - 28, &title);
        let rows = (rect.h.saturating_sub(38).max(0) / 57) as usize;
        self.roster_limit = agents.len().saturating_sub(rows);
        self.roster_offset = self.roster_offset.min(self.roster_limit);
        for (i, a) in agents
            .iter()
            .skip(self.roster_offset)
            .take(rows)
            .enumerate()
        {
            let y = rect.y + 37 + i as i32 * 57;
            let r = Rect::new(rect.x + 9, y, rect.w - 18, 52);
            f.card(r, 7, PANEL);
            f.card(
                Rect::new(r.x + 9, y + 11, 6, 6),
                3,
                if a.online && a.status == "working" {
                    AMBER
                } else if a.online || in_this_session(a) {
                    MINT
                } else {
                    MUTE
                },
            );
            self.painter.text(
                f,
                Rect::new(r.x + 22, y + 5, r.w - 29, 20),
                &a.name,
                13,
                TEXT,
                true,
            );
            let label = if a.online && a.status == "working" {
                "Working"
            } else if in_this_session(a) {
                "This session"
            } else if a.online {
                "Available"
            } else {
                "Offline"
            };
            let model = if !a.online { None } else { a.model.as_deref() };
            let detail = match (model, a.model_source.as_deref()) {
                (Some(m), Some("runtime")) => format!("{m} · runtime"),
                (Some(m), _) => format!("{m} · configured"),
                _ if a.online => "Model unknown".into(),
                _ => format!("@{}", a.username),
            };
            self.painter.text(
                f,
                Rect::new(r.x + 22, y + 24, r.w - 29, 16),
                &detail,
                10,
                MUTE,
                false,
            );
            self.painter.text(
                f,
                Rect::new(r.x + 22, y + 37, r.w - 29, 14),
                label,
                9,
                MUTE,
                false,
            );
            if me != Some(a.username.as_str()) {
                self.hits.push((r, Action::Dm(a.username.clone())));
            }
        }
    }

    fn cache_transcript(&mut self, snap: &Snapshot, width: i32) {
        let key = (
            width,
            snap.messages.len(),
            snap.messages
                .first()
                .map(|m| m.id.clone())
                .unwrap_or_default(),
            snap.messages
                .last()
                .map(|m| m.id.clone())
                .unwrap_or_default(),
        );
        if self.cache_key.as_ref() == Some(&key) {
            return;
        }
        let agents = snap
            .project
            .as_ref()
            .map(|project| project.agents.as_slice())
            .unwrap_or_default();
        self.transcript.clear();
        for msg in &snap.messages {
            let name = agents
                .iter()
                .find(|a| a.username == msg.author)
                .map(|a| a.name.as_str())
                .unwrap_or(if msg.author == "operator" {
                    "Operator"
                } else {
                    &msg.author
                });
            let preview: String = msg
                .body
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(50)
                .collect();
            self.transcript.push(TranscriptRow::Author {
                name: String::from(name),
                anchor: msg.id.clone(),
                title: if preview.is_empty() {
                    "Message thread".into()
                } else {
                    preview
                },
            });
            self.transcript.extend(
                self.painter
                    .lines(&msg.body.replace('\t', "    "), width)
                    .into_iter()
                    .map(TranscriptRow::Body),
            );
            self.transcript.push(TranscriptRow::Space);
        }
        self.cache_key = Some(key);
    }

    fn messages(&mut self, f: &mut Frame<'_>, snap: &Snapshot, rect: Rect) {
        let width = (rect.w - 1).max(75);
        self.cache_transcript(snap, width);
        if self.transcript.is_empty() {
            self.painter.text(
                f,
                Rect::new(rect.x, rect.y + 12, width, 26),
                if snap.room.is_some() {
                    "Start the conversation."
                } else {
                    "Join a project to see its rooms."
                },
                16,
                MUTE,
                false,
            );
            return;
        }
        let rows = (rect.h.max(0) / BODY_ROW) as usize;
        self.limit = self.transcript.len().saturating_sub(rows);
        self.offset = self.offset.min(self.limit);
        let end = self.transcript.len() - self.offset;
        let start = end.saturating_sub(rows);
        let room = snap.room.as_ref();
        for (i, row) in self.transcript[start..end].iter().enumerate() {
            let y = rect.y + i as i32 * BODY_ROW;
            match row {
                TranscriptRow::Author {
                    name,
                    anchor,
                    title,
                } => {
                    self.painter.text(
                        f,
                        Rect::new(rect.x, y, width - 72, BODY_ROW),
                        name,
                        13,
                        LAVENDER,
                        true,
                    );
                    if let Some(room) = room.filter(|r| r.kind != "dm") {
                        let exists = snap.project.as_ref().is_some_and(|p| {
                            p.rooms.iter().any(|r| {
                                r.parent_id.as_deref() == Some(room.id.as_str())
                                    && r.anchor_id.as_deref() == Some(anchor.as_str())
                            })
                        });
                        let hit = Rect::new(rect.x + width - 65, y, 65, BODY_ROW);
                        self.painter.text(
                            f,
                            Rect::new(hit.x + 2, hit.y + 1, hit.w - 2, BODY_ROW),
                            if exists { "↳ Open" } else { "↳ Thread" },
                            11,
                            MUTE,
                            false,
                        );
                        self.hits.push((
                            hit,
                            Action::Thread {
                                anchor: anchor.clone(),
                                title: title.clone(),
                            },
                        ));
                    }
                }
                TranscriptRow::Body(text) => {
                    self.painter.text(
                        f,
                        Rect::new(rect.x, y, width, BODY_ROW),
                        text,
                        14,
                        TEXT,
                        false,
                    );
                }
                TranscriptRow::Space => {}
            }
        }
    }

    fn log_streams(&mut self, f: &mut Frame<'_>, pane: &LogPane<'_>, rect: Rect) {
        self.stream_rect = Some(rect);
        f.rect(rect, NAV);
        f.rect(Rect::new(rect.x + rect.w - 1, rect.y, 1, rect.h), LINE);
        self.caption(f, rect.x + 14, rect.y + 13, rect.w - 28, "CAPTURE STREAMS");
        let visible = (rect.h.saturating_sub(39).max(0) / 49) as usize;
        self.stream_limit = pane.streams.len().saturating_sub(visible);
        self.stream_offset = self.stream_offset.min(self.stream_limit);
        for (i, stream) in pane
            .streams
            .iter()
            .skip(self.stream_offset)
            .take(visible)
            .enumerate()
        {
            let r = Rect::new(rect.x + 9, rect.y + 37 + i as i32 * 49, rect.w - 18, 44);
            let active = pane.selected == Some(stream.id.as_str());
            f.card(r, 7, if active { HILITE } else { PANEL });
            if active {
                f.card(Rect::new(r.x + 3, r.y + 7, 2, 29), 1, LAVENDER);
            }
            self.painter.text(
                f,
                Rect::new(r.x + 11, r.y + 5, r.w - 20, 18),
                &stream.label,
                13,
                if active { LAVENDER } else { TEXT },
                true,
            );
            self.painter.text(
                f,
                Rect::new(r.x + 11, r.y + 24, r.w - 20, 16),
                &format!("{} · @{}", stream.source, stream.owner),
                10,
                MUTE,
                false,
            );
            if !active && !pane.busy {
                self.hits.push((r, Action::LogStream(stream.id.clone())));
            }
        }
    }

    fn compact_streams(&mut self, f: &mut Frame<'_>, pane: &LogPane<'_>, rect: Rect) {
        self.stream_rect = None;
        let selected = pane
            .streams
            .iter()
            .position(|stream| pane.selected == Some(stream.id.as_str()));
        let active = selected.and_then(|index| pane.streams.get(index));
        let previous = selected
            .and_then(|index| index.checked_sub(1))
            .and_then(|index| pane.streams.get(index));
        let next = selected.and_then(|index| pane.streams.get(index.saturating_add(1)));
        let action = |stream: Option<&LogStream>| {
            (!pane.busy)
                .then(|| stream.map(|item| Action::LogStream(item.id.clone())))
                .flatten()
        };
        let w = 30;
        self.button(
            f,
            Rect::new(rect.x, rect.y, w, rect.h),
            "‹",
            false,
            action(previous),
        );
        self.button(
            f,
            Rect::new(rect.x + rect.w - w, rect.y, w, rect.h),
            "›",
            false,
            action(next),
        );
        let label = match (selected, active) {
            (Some(index), Some(stream)) => {
                format!("{} / {} · {}", index + 1, pane.streams.len(), stream.label)
            }
            _ => String::from("No capture selected"),
        };
        f.card(
            Rect::new(rect.x + w + 5, rect.y, rect.w - 2 * (w + 5), rect.h),
            7,
            PANEL,
        );
        self.painter.text(
            f,
            Rect::new(rect.x + w + 15, rect.y + 4, rect.w - 2 * (w + 15), 18),
            &label,
            12,
            LAVENDER,
            true,
        );
    }

    fn cache_logs(&mut self, pane: &LogPane<'_>, width: i32) {
        let key = SerialPageKey {
            width,
            stream: pane.selected.map(String::from),
            phrase: pane.phrase.into(),
            records: pane.records.len(),
            first: pane.records.first().map(|record| record.seq),
            last: pane.records.last().map(|record| record.seq),
        };
        if self.log_cache.as_ref() == Some(&key) {
            return;
        }
        self.log_cache = Some(key);
        self.log_rows.clear();
        let limit = self.painter.mono_columns(width, 12);
        for (index, record) in pane.records.iter().enumerate() {
            let mut number = Some(format!("{}", record.seq));
            for paragraph in record.body.split('\n') {
                let mut line = String::new();
                let mut columns = 0;
                for ch in paragraph.chars().filter(|&ch| ch != '\r') {
                    let repeats = if ch == '\t' { 4 - columns % 4 } else { 1 };
                    let shown = if ch == '\t' {
                        ' '
                    } else if ch.is_control() {
                        '�'
                    } else {
                        ch
                    };
                    for _ in 0..repeats {
                        if columns == limit {
                            self.log_rows.push(SerialRow {
                                number: number.take(),
                                body: core::mem::take(&mut line),
                                band: index % 2 == 1,
                            });
                            columns = 0;
                        }
                        line.push(shown);
                        columns += 1;
                    }
                }
                self.log_rows.push(SerialRow {
                    number: number.take(),
                    body: line,
                    band: index % 2 == 1,
                });
            }
        }
    }

    fn log_panel(&mut self, f: &mut Frame<'_>, pane: &LogPane<'_>, rect: Rect) {
        self.log_rect = rect;
        f.card(rect, 8, PANEL);
        let last_offset = pane.records.last().map(|record| record.seq).unwrap_or(0);
        let gutter = (format!("{last_offset}").len() as i32 * 8 + 16).max(47);
        let body = rect.w - gutter - 20;
        self.cache_logs(pane, body);
        let visible = (rect.h.saturating_sub(8).max(0) / LOG_ROW) as usize;
        self.log_limit = self.log_rows.len().saturating_sub(visible);
        self.log_offset = self.log_offset.min(self.log_limit);
        for (index, line) in self
            .log_rows
            .iter()
            .skip(self.log_offset)
            .take(visible)
            .enumerate()
        {
            let y = rect.y + 4 + index as i32 * LOG_ROW;
            if line.band {
                f.rect(Rect::new(rect.x + 4, y, rect.w - 8, LOG_ROW), CARD);
            }
            if let Some(number) = &line.number {
                self.painter.paint(
                    f,
                    Rect::new(rect.x + 10, y + 2, gutter - 10, LOG_ROW - 2),
                    number,
                    11,
                    MUTE,
                    Face::Mono,
                );
            }
            self.painter.paint(
                f,
                Rect::new(rect.x + gutter + 6, y + 2, body, LOG_ROW - 2),
                &line.body,
                12,
                TEXT,
                Face::Mono,
            );
        }
        if self.log_limit > 0 && visible > 0 {
            let track_h = rect.h - 10;
            let thumb_h = (track_h * visible as i32 / self.log_rows.len() as i32).max(10);
            let thumb_y = rect.y
                + 5
                + ((track_h - thumb_h) as usize * self.log_offset / self.log_limit) as i32;
            f.card(Rect::new(rect.x + rect.w - 5, thumb_y, 2, thumb_h), 1, IRIS);
        }
    }

    pub fn logs(&mut self, window: &mut Window, project: &str, pane: LogPane<'_>) {
        let (w, h) = window.size();
        self.hits.clear();
        if w < 240 || h < 108 {
            return;
        }
        let pixels = window.frame(w, h);
        if pixels.len() < w * h {
            return;
        }
        let mut f = Frame { pixels, w, h };
        let (width, height) = (w as i32, h as i32);
        f.pixels.fill(INK);
        f.rect(Rect::new(0, 0, width, 55), NAV);
        f.rect(Rect::new(0, 54, width, 1), LINE);
        self.brand(&mut f);
        self.button(
            &mut f,
            Rect::new(width - 112, 12, 96, 31),
            "Back to chat",
            false,
            Some(Action::CloseLogs),
        );
        if h < 225 {
            self.painter.text(
                &mut f,
                Rect::new(16, 64, width - 32, 24),
                "Serial logs",
                17,
                WHITE,
                true,
            );
            self.caption(
                &mut f,
                16,
                91,
                width - 32,
                "Enlarge this tile to browse records.",
            );
            window.show_frame(w, h);
            return;
        }
        let rail = if width >= 560 {
            (width / 4).clamp(155, 208)
        } else {
            0
        };
        let x = rail + 16;
        let inner = width - x - 16;
        let selected = pane
            .streams
            .iter()
            .find(|stream| pane.selected == Some(stream.id.as_str()));
        if rail > 0 {
            self.log_streams(&mut f, &pane, Rect::new(0, 55, rail, height - 55));
            self.caption(&mut f, x, 62, inner, project);
        } else {
            self.compact_streams(&mut f, &pane, Rect::new(x, 79, inner, 23));
        }
        self.painter.text(
            &mut f,
            Rect::new(x, if rail > 0 { 78 } else { 57 }, inner, 24),
            "Serial logs",
            17,
            WHITE,
            true,
        );
        f.input(pane.query, Rect::new(x, 109, inner - 77, 28), !pane.busy);
        self.button(
            &mut f,
            Rect::new(x + inner - 70, 109, 70, 28),
            "Search",
            true,
            (selected.is_some() && !pane.busy && !pane.query.text().trim().is_empty())
                .then_some(Action::LogSearch),
        );
        let message = if !pane.status.is_empty() {
            String::from(pane.status)
        } else if pane.busy {
            String::from("Loading serial logs…")
        } else if let (Some(first), Some(last)) = (pane.records.first(), pane.records.last()) {
            if pane.phrase.is_empty() {
                format!(
                    "Offsets {}–{} of {}",
                    first.seq,
                    last.seq,
                    selected.map_or(0, |stream| stream.next)
                )
            } else {
                format!(
                    "Matches for “{}” · offsets {}–{}",
                    pane.phrase, first.seq, last.seq
                )
            }
        } else if selected.is_none() {
            String::from("No capture streams available.")
        } else if pane.phrase.is_empty() {
            String::from("No records in this range.")
        } else {
            String::from("No matching records in this range.")
        };
        self.painter.text(
            &mut f,
            Rect::new(x, 140, inner, 18),
            &message,
            11,
            MUTE,
            false,
        );
        let footer = height - 37;
        self.log_panel(&mut f, &pane, Rect::new(x, 158, inner, footer - 161));
        for (offset, width, label, enabled, action) in [
            (0, 77, "Previous", pane.can_previous, Action::LogPrevious),
            (83, 61, "Next", pane.can_next, Action::LogNext),
            (150, 67, "Latest", true, Action::LogLatest),
        ] {
            self.button(
                &mut f,
                Rect::new(x + offset, footer, width, 28),
                label,
                false,
                (enabled && !pane.busy).then_some(action),
            );
        }
        f.menu(pane.query);
        window.show_frame(w, h);
    }

    pub fn chat(
        &mut self,
        window: &mut Window,
        snap: &Snapshot,
        composer: &mut RichTextInput,
        status: &str,
        connected: bool,
        busy: bool,
    ) {
        let (w, h) = window.size();
        if w < 320 || h < 135 {
            return;
        }
        let pixels = window.frame(w, h);
        if pixels.len() < w * h {
            return;
        }
        let mut f = Frame { pixels, w, h };
        let (w, h) = (w as i32, h as i32);
        f.pixels.fill(INK);
        self.hits.clear();
        f.rect(Rect::new(0, 0, w, 55), NAV);
        f.rect(Rect::new(0, 54, w, 1), LINE);
        self.brand(&mut f);
        self.button(
            &mut f,
            Rect::new(w - 99, 12, 85, 31),
            "Sign out",
            false,
            Some(Action::Disconnect),
        );
        self.button(
            &mut f,
            Rect::new(w - 186, 12, 76, 31),
            "Refresh",
            false,
            Some(Action::Refresh),
        );

        if h < 225 {
            let x = 12;
            let inner = w - 24;
            let room = snap
                .room
                .as_ref()
                .map(room_name)
                .unwrap_or_else(|| String::from("Workspace"));
            self.painter.text(
                &mut f,
                Rect::new(x, 59, inner - 66, 24),
                &room,
                17,
                WHITE,
                true,
            );
            self.button(
                &mut f,
                Rect::new(w - 67, 58, 55, 26),
                "Logs",
                false,
                snap.project.as_ref().map(|_| Action::Logs),
            );
            let footer = h - 43;
            self.messages(&mut f, snap, Rect::new(x, 87, inner, (footer - 89).max(0)));
            if snap.room.is_some() {
                f.input(composer, Rect::new(x, footer, inner - 62, 28), !busy);
                self.button(
                    &mut f,
                    Rect::new(w - 66, footer, 54, 28),
                    "Send",
                    true,
                    (!busy).then_some(Action::Send),
                );
                f.menu(composer);
            }
            if !status.is_empty() {
                self.painter.text(
                    &mut f,
                    Rect::new(x, h - 14, inner, 13),
                    status,
                    10,
                    MUTE,
                    false,
                );
            }
            window.show_frame(w as usize, h as usize);
            return;
        }
        let rail = (w / 4).clamp(112, 175);
        let inspector = if w >= 825 { 190 } else { 0 };
        let main = Rect::new(rail + 1, 55, w - rail - inspector - 1, h - 55);
        self.nav_rect = Rect::new(0, 55, rail, h - 55);
        let roster = if inspector > 0 {
            Some(Rect::new(w - inspector, 55, inspector, h - 55))
        } else if self.team_panel {
            Some(self.nav_rect)
        } else {
            None
        };
        self.roster_rect = roster;
        f.rect(self.nav_rect, NAV);
        f.rect(Rect::new(rail, 55, 1, h - 55), LINE);
        if inspector > 0 || !self.team_panel {
            self.navigation(&mut f, snap, self.nav_rect);
        }
        if let Some(rect) = roster {
            f.rect(rect, NAV);
            f.rect(Rect::new(rect.x, rect.y, 1, rect.h), LINE);
            self.roster(
                &mut f,
                snap.project
                    .as_ref()
                    .map(|p| p.agents.as_slice())
                    .unwrap_or_default(),
                snap.me.as_ref().map(|a| a.username.as_str()),
                connected,
                rect,
            );
        }

        let x = main.x + 16;
        let inner = main.w - 32;
        let room = snap
            .room
            .as_ref()
            .map(room_name)
            .unwrap_or_else(|| String::from("Workspace"));
        let project = snap
            .project
            .as_ref()
            .map(|p| p.name.as_str())
            .unwrap_or("Project Fax");
        let team_space = if inspector == 0 { 71 } else { 0 };
        let can_log = snap.project.is_some();
        let stacked = inspector == 0 && can_log && inner < 225;
        let right_space = if stacked {
            team_space
        } else {
            team_space + if can_log { 58 } else { 0 }
        };
        self.painter.text(
            &mut f,
            Rect::new(x, 65, inner - right_space, 17),
            project,
            11,
            MUTE,
            true,
        );
        self.painter.text(
            &mut f,
            Rect::new(x, 85, inner - right_space, 26),
            &room,
            19,
            WHITE,
            true,
        );
        if can_log {
            self.button(
                &mut f,
                if stacked {
                    Rect::new(x + inner - 63, 62, 63, 22)
                } else {
                    Rect::new(x + inner - team_space - 52, 71, 52, 27)
                },
                "Logs",
                false,
                Some(Action::Logs),
            );
        }
        if inspector == 0 {
            self.button(
                &mut f,
                if stacked {
                    Rect::new(x + inner - 63, 87, 63, 22)
                } else {
                    Rect::new(x + inner - 63, 71, 63, 27)
                },
                if self.team_panel { "Rooms" } else { "Team" },
                false,
                Some(Action::Team),
            );
        }
        f.rect(Rect::new(main.x, 115, main.w, 1), LINE);
        let footer = h - 66;
        self.messages(
            &mut f,
            snap,
            Rect::new(x, 125, inner, (footer - 136).max(0)),
        );
        if snap.room.is_some() {
            f.input(composer, Rect::new(x, footer, inner - 68, 36), !busy);
            self.button(
                &mut f,
                Rect::new(x + inner - 58, footer, 58, 36),
                "Send",
                true,
                (!busy).then_some(Action::Send),
            );
        }
        let footer_text = if status.is_empty() {
            if connected {
                "Connected over HTTPS"
            } else {
                "Connecting…"
            }
        } else {
            status
        };
        f.card(
            Rect::new(x, h - 19, 6, 6),
            3,
            if connected { MINT } else { AMBER },
        );
        self.painter.text(
            &mut f,
            Rect::new(x + 13, h - 24, inner - 13, 22),
            footer_text,
            11,
            MUTE,
            false,
        );
        if snap.room.is_some() {
            f.menu(composer);
        }
        window.show_frame(w as usize, h as usize);
    }
}

fn room_name(room: &Room) -> String {
    match room.kind.as_str() {
        "dm" => format!("@{}", room.peer.as_deref().unwrap_or(&room.name)),
        "thread" => format!("↳ {}", room.name),
        _ => format!("# {}", room.name),
    }
}
