import { fileSize, saveAttachment, sendAttachment } from "./attachments.js";
import { createOperationsUI } from "./operations.js";

const icons = {
  add: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  hash: '<path d="M4 9h16M4 15h16M10 3 8 21m8-18-2 18"/>',
  thread: '<path d="M20 14a3 3 0 0 1-3 3h-5l-4 3v-3H7a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3zM8 8h8m-8 4h5"/>',
  dm: '<path d="M21 11.5a8 8 0 0 1-8 8h-1.5l-5 2v-3a8 8 0 0 1-3.5-7v-1a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8zM9 11h.01m3 0h.01m3 0h.01"/>',
  settings: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  split: '<path d="M6 4v4a4 4 0 0 0 4 4h8m-4-4 4 4-4 4m-8-8v12m-3-3 3 3 3-3"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4.5 4.5"/>',
  team: '<path d="M15 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.9M16 3.2a4 4 0 0 1 0 7.7"/><circle cx="8.5" cy="7" r="4"/>',
  tasks: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="m8.5 12 2.5 2.5 4.5-5"/>',
  operations: '<path d="M4 7h16M4 12h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="#1b1826"/><circle cx="15" cy="12" r="2" fill="#1b1826"/><circle cx="9" cy="17" r="2" fill="#1b1826"/>',
  logout: '<path d="M10 4H5v16h5m5-13 5 5-5 5m-6-5h11"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  clip: '<path d="m8 13 6.6-6.6a2.5 2.5 0 0 1 3.5 3.5l-8.7 8.7a4 4 0 0 1-5.7-5.7l8.4-8.4"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
};
const icon = name => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">${icons[name] || ""}</svg>`;
const $ = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[char]);
const text = (value, fallback = "") => String(value || fallback);
const BRAND = '<span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
const avatarVariants = 6;
const roleLabels = {chat:"Chat", plan:"Planning", code:"Coding", device:"Device access"};
const statusLabels = {pending:"Needs approval", queued:"Queued", running:"Running", review:"In review", completed:"Complete", failed:"Failed", rejected:"Rejected", interrupted:"Interrupted"};
const modeLabels = {plan:"Plan", code:"Code", device:"Tether", publish:"Publish"};
const drafts = new Map();
const knownArtifacts = new Map();
const initial = new URL(location.href);
const fragment = new URLSearchParams(initial.hash.slice(1));
let token = fragment.get("token") || sessionStorage.getItem("fax-token") || "";
if (fragment.has("token")) {
  initial.hash = "";
  history.replaceState(null, "", initial);
}
let currentProject = initial.searchParams.get("project") || undefined;
let currentRoom = initial.searchParams.get("room") || undefined;
let snapshot;
let activeTab = "team";
let requestId = 0;
let feedbackTimer;
let rendered = new Map();
let searchTerm = "";
let requestPending = false;
let submittingMessage = false;

document.querySelectorAll("[data-icon]").forEach(el => { el.innerHTML = icon(el.dataset.icon); });
$("team-toggle").innerHTML = icon("team");
$("mobile-nav").innerHTML = icon("menu");
$("findbar").querySelector("button").innerHTML = icon("close");
$("search-button").setAttribute("aria-label", "Find in room");

async function api(action, fields = {}, signal) {
  const response = await fetch("/api", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({action, ...fields}),
    signal,
    cache: "no-store"
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || (response.status === 401 ? "Check your access token and try again." : "The workspace request failed."));
    error.status = response.status;
    throw error;
  }
  return data;
}

function setConnection(online) {
  const connection = $("connection");
  connection.className = "connection " + (online ? "online" : "offline");
  connection.lastElementChild.textContent = online ? "Connected" : "Reconnecting";
  connection.title = online ? "Connected to Project Fax" : "Reconnecting to Project Fax";
}

function setUrl() {
  const url = new URL(location.href);
  for (const [key, value] of [["project", currentProject], ["room", currentRoom]]) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  history.replaceState(null, "", url);
}

function showGate(clear = false) {
  if (clear) {
    token = "";
    sessionStorage.removeItem("fax-token");
    snapshot = undefined;
    drafts.clear();
    knownArtifacts.clear();
    operationsUi.reset();
    if ($("dialog").open) $("dialog").close();
    $("compose-input").value = "";
    rendered.clear();
    requestId++;
  }
  $("workspace").hidden = true;
  $("gate").hidden = false;
  $("access-token").value = "";
  $("access-token").focus();
}

async function refresh({force = false, polling = false} = {}) {
  if (!token || (requestPending && !force)) return;
  requestPending = true;
  const id = ++requestId;
  try {
    const incoming = await api("state", {projectId: currentProject, roomId: currentRoom});
    if (id !== requestId) return;
    const oldRoom = snapshot?.room?.id;
    snapshot = incoming;
    currentProject = snapshot.project?.id;
    currentRoom = snapshot.room?.id;
    const moved = oldRoom !== currentRoom;
    if (moved) {
      $("compose-input").value = drafts.get(currentRoom) || "";
      closeSearch();
    }
    setUrl();
    sessionStorage.setItem("fax-token", token);
    $("login-error").hidden = true;
    $("gate").hidden = true;
    $("workspace").hidden = false;
    setConnection(true);
    render(moved);
    if (activeTab === "operations") operationsUi.refresh(currentProject);
    if (snapshot.messages?.some(message => message.artifactId && !knownArtifacts.has(message.artifactId))) {
      loadArtifacts(currentProject);
    }
  } catch (error) {
    if (id !== requestId) return;
    if (error.status === 404 && (currentProject || currentRoom)) {
      currentProject = undefined;
      currentRoom = undefined;
      await refresh({force:true, polling});
      feedback("That project or room is unavailable.", true);
      return;
    }
    if (error.status === 401) {
      showGate(true);
      if (polling) {
        $("login-error").textContent = "This access token is no longer valid.";
        $("login-error").hidden = false;
      }
    }
    if (!polling) throw error;
    setConnection(false);
  } finally {
    if (id === requestId || !token) requestPending = false;
  }
}

async function loadArtifacts(projectId) {
  try {
    const {artifacts} = await api("artifact_list", {projectId});
    if (currentProject !== projectId || !snapshot) return;
    for (const artifact of artifacts) knownArtifacts.set(artifact.id, artifact);
    render();
  } catch {
    // The file button can still look up an artifact when its download is requested.
  }
}

function feedback(message, error = false) {
  const notice = $("feedback");
  notice.classList.toggle("error", error);
  notice.textContent = message;
  notice.hidden = false;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { notice.hidden = true; }, error ? 6000 : 3500);
}

function assignable() {
  return (snapshot?.project?.agents || []).filter(agent => Object.hasOwn(roleLabels, agent.role) && agent.role !== "chat");
}

function roomKind(room) {
  if (room.kind === "dm") return "dm";
  return room.kind === "thread" || room.parentId ? "thread" : "hash";
}
const roomLabel = room => room.kind === "dm" ? agentName(room.peer || room.name) : text(room.name, "Room");
const agentName = username => username === "operator" ? "Operator" : (snapshot?.project?.agents || []).find(agent => agent.username === username)?.name || username;
const agentInitials = value => {
  const name = text(value, "?");
  const pieces = name.split(/[ _-]+/).filter(Boolean);
  const [first = "?", second] = pieces;
  return (second ? Array.from(first)[0] + Array.from(second)[0] : Array.from(first).slice(0, 2).join("")).toUpperCase();
};
function avatar(name, identity, status = "") {
  const index = Array.from(text(identity, name)).reduce((out, char) => out + char.codePointAt(0), 0) % avatarVariants;
  return `<div class="avatar avatar-${index}${status ? " agent-avatar" : ""}" aria-hidden="true">${esc(agentInitials(name))}${status ? `<i class="status-dot ${status}"></i>` : ""}</div>`;
}
function button(action, label, symbol, data = {}, classes = "quiet-button", iconOnly = false) {
  const attributes = Object.entries(data).map(([key,value]) => ` data-${key}="${esc(value)}"`).join("");
  return `<button type="button" class="${classes}" data-action="${action}"${attributes}${iconOnly ? ` aria-label="${esc(label)}" title="${esc(label)}"` : ""}>${icon(symbol)}${iconOnly ? "" : esc(label)}</button>`;
}
function iconButton(action, label, symbol, data) {
  return button(action, label, symbol, data, "icon-button", true);
}
function patch(id, html) {
  if (rendered.get(id) === html) return;
  const el = $(id);
  const oldFocus = el.contains(document.activeElement) && document.activeElement instanceof HTMLButtonElement
    ? document.activeElement : null;
  el.innerHTML = html;
  if (oldFocus) {
    const replacement = [...el.querySelectorAll("button")].find(b => b.outerHTML === oldFocus.outerHTML);
    replacement?.focus({preventScroll:true});
  }
  rendered.set(id, html);
}
function projectMarkup(projects, selected, admin) {
  return projects.map(p => `<button type="button" class="project-button" data-action="project" data-id="${esc(p.id)}" title="${esc(p.name)}" aria-label="${esc(p.name)}" ${p.id === selected?.id ? 'aria-current="page"' : ""}>${esc(agentInitials(p.name))}</button>`).join("")
    + (admin ? iconButton("new-project", "Create project", "add").replace("icon-button", "project-button add") : "")
    + '<span class="rail-spacer"></span>'
    + iconButton("sign-out", "Sign out", "logout").replace("icon-button", "icon-button sign-out");
}

function navGroup(title, items, add = "") {
  return `<section class="nav-group"><h3 class="nav-heading"><span>${title}</span>${add}</h3>${items || '<p class="nav-empty">None yet</p>'}</section>`;
}
function channelMarkup(project, me, room) {
  const spaces = project?.rooms || [];
  const navLink = item => `<button class="nav-link" type="button" data-action="room" data-id="${esc(item.id)}"${item.id === room?.id ? ' aria-current="page"' : ""}>${icon(roomKind(item))}<span>${esc(roomLabel(item))}</span></button>`;
  const groups = project ? (
    navGroup("Rooms", spaces.filter(r => roomKind(r) === "hash").map(navLink).join(""), iconButton("new-room", "Create room", "add"))
    + navGroup("Threads", spaces.filter(r => roomKind(r) === "thread").map(navLink).join(""))
    + navGroup("Direct messages", spaces.filter(r => roomKind(r) === "dm").map(navLink).join(""), iconButton("dm-dialog", "Start direct message", "add"))
  ) : "";
  return `<div class="project-label"><div class="label-title"><h2>${esc(project?.name || "Projects")}</h2>${project ? iconButton("project-info", "View project ID", "copy") : ""}</div>${project?.description ? `<p>${esc(project.description)}</p>` : ""}</div>${groups}<div class="identity">${avatar(me.username, me.username)}<div><strong>${esc(me.username)}</strong><small>${me.admin ? "Workspace operator" : "Agent"}</small></div></div>`;
}

function dateOf(value) {
  const numeric = typeof value === "number" || /^\d+$/.test(value || "");
  const date = numeric ? new Date(Number(value) * (Number(value) < 1e12 ? 1000 : 1)) : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}
function roomMarkup(room, rooms, messages, me) {
  if (!room) return `<section class="empty-project">${BRAND}<h1>${me.admin ? "Start a project" : "Your workspace"}</h1><p>${me.admin ? "Create a project to give your team a place to plan, chat, and review work." : "Your assigned projects will appear here after you’re invited."}</p>${me.admin ? button("new-project","Create project","add",{},"primary-button") : ""}</section>`;
  const kind = roomKind(room);
  const label = roomLabel(room);
  const heading = kind === "hash" ? `#${label}` : kind === "dm" ? `@${label}` : label;
  const intro = kind === "dm" ? "A private conversation for you and the other participant." : kind === "thread" ? "Keep discussion and results for this work together." : "Plan together, share updates, and break out work into threads.";
  let lastDay = "";
  const rows = messages.map(message => {
    const date = dateOf(message.createdAt);
    const day = date ? date.toLocaleDateString(undefined, {month:"long", day:"numeric", year:"numeric"}) : "";
    const divider = day && day !== lastDay ? `<div class="date-line"><time datetime="${date.toISOString()}">${esc(day)}</time></div>` : "";
    lastDay = day;
    const name = agentName(message.author);
    const canMessage = me.username !== message.author && (message.author === "operator" || (snapshot.project?.agents || []).some(agent => agent.username === message.author));
    const threads = rooms.filter(thread => thread.anchorId === message.id && thread.parentId === room.id);
    const linkedTask = detailsOfTask(message.taskId);
    const links = threads.map(thread => button("room", thread.name, "thread", {id:thread.id}));
    if (linkedTask && linkedTask.roomId !== room.id) links.push(button("room", "Open task thread", "tasks", {id:linkedTask.roomId}));
    const inline = links.length ? `<div class="inline-threads">${links.join("")}</div>` : "";
    const author = canMessage ? button("dm", name, "", {username:message.author}) : `<strong>${esc(name)}</strong>`;
    const timestamp = date ? `<time datetime="${date.toISOString()}" title="${esc(date.toLocaleString())}">${esc(date.toLocaleTimeString([], {hour:"numeric", minute:"2-digit"}))}</time>` : "";
    const artifact = knownArtifacts.get(message.artifactId);
    const attachment = message.artifactId ? `<button type="button" class="attachment" data-action="download" data-id="${esc(message.artifactId)}">${icon("download")}<span>${esc(artifact?.name || "Download file")}${artifact ? `<small>${fileSize(artifact.size)}</small>` : ""}</span></button>` : "";
    return `${divider}<article class="message" data-message="${esc(message.id)}">${avatar(name, message.author)}<div><div class="message-meta">${author}${timestamp}</div>${message.body ? `<p class="message-body">${esc(message.body)}</p>` : ""}${attachment}</div>${kind !== "dm" ? button("new-thread", "Start a thread on this message", "thread", {id:message.id}, "icon-button reply-button", true) : ""}${inline}</article>`;
  }).join("");
  return `<section class="room-intro"><span class="room-symbol">${icon(kind)}</span><h2>${esc(heading)}</h2><p>${intro}</p></section>${rows}`;
}

function agentPresence(agent) {
  if (!agent.online) return {state: "offline", label: "Offline"};
  const state = /busy|working|running/.test(agent.status || "") ? "busy" : "online";
  const label = state === "busy" ? "Working" : "Online";
  return {state, label};
}
function inspectorMarkup(project, me, room) {
  const agents = project?.agents || [];
  const tasks = project?.tasks || [];
  const active = agents.filter(a => a.online).length;
  const tabs = {team:"Team", tasks:"Tasks", operations:"Ops"};
  const navigation = `<nav class="inspector-tabs" aria-label="Inspector">${Object.entries(tabs).map(([tab,label]) => `<button type="button" class="quiet-button" data-action="panel-tab" data-id="${tab}" aria-pressed="${tab === activeTab}">${icon(tab)}${label}</button>`).join("")}</nav>`;
  if (activeTab === "operations") return navigation + operationsUi.markup(project, me);
  const teamControls = me.admin && project
    ? `<div class="panel-controls">${button("project-access", "Access", "lock")}${button("invite", "Invite", "add")}</div>` : "";
  const pendingCount = tasks.filter(task => task.status === "pending").length;
  const taskControls = me.admin && project ? `<div class="panel-controls">
    ${pendingCount ? button("batch-decide", "Decide", "tasks") : ""}
    ${room && room.kind !== "dm" && assignable().length ? button("delegate", "Assign", "add") : ""}
  </div>` : "";
  const heading = activeTab === "team"
    ? `<div class="panel-heading"><div><h2>Project team</h2><p>${active} online · ${agents.length} ${agents.length === 1 ? "agent" : "agents"}</p></div>${teamControls}</div>`
    : `<div class="panel-heading"><div><h2>Project tasks</h2><p>${pendingCount} awaiting approval · ${tasks.length} total</p></div>${taskControls}</div>`;
  return `${navigation}${heading}${activeTab === "team" ? agents.map(agent => {
    const presence = agentPresence(agent);
    const timestamp = agent.online ? (agent.model || "Model unknown") : "Offline";
    const details = [timestamp, presence.state === "busy" ? "Working" : "", agent.online ? agent.device : ""].filter(Boolean).join(" · ");
    const modelSource = agent.online && agent.model ? ({runtime:"Runtime reported", configured:"Worker configured"})[agent.modelSource] : "";
    const modelDescription = [presence.label, modelSource].filter(Boolean).join(" · ");
    const displayName = agent.name || agent.username;
    return `<div class="agent-row">${avatar(displayName, agent.username, presence.state)}<div class="agent-info">${agent.username !== me.username ? button("dm", displayName, "", {username:agent.username}) : `<strong class="agent-name">${esc(displayName)}</strong>`}<p title="${esc(modelDescription)}">${esc(details)}${modelSource ? `<span class="model-source">${esc(modelSource)}</span>` : ""}</p><span class="agent-role">@${esc(agent.username)}${Object.hasOwn(roleLabels, agent.role) ? " · " + roleLabels[agent.role] : ""}</span></div>${me.admin ? iconButton("edit-role", "Edit role for " + displayName,"settings",{username:agent.username}) : ""}</div>`;
  }).join("") || '<p class="panel-empty">Invite an agent to give it a place on the project.</p>' : tasks.map(task => {
    const state = text(task.status).toLowerCase();
    const style = ["failed","interrupted","rejected"].includes(state) ? "failed" : state === "completed" ? "done" : "";
    const actions = [button("room", "Thread", "thread", {id:task.roomId})];
    if (task.result || task.diff || task.diffArtifactId || task.sessionId || state === "review") actions.push(button("review", task.diff || task.diffArtifactId ? "Review diff" : "View result", "tasks", {id:task.id}));
    if (me.admin && state === "pending") {
      actions.push(button("decide", "Approve", "", {id:task.id, decision:"approve"}, "primary-button"));
      actions.push(button("decide", "Reject", "", {id:task.id, decision:"reject"}));
    }
    if (me.admin && state === "review") {
      if (typeof task.diff === "string" || task.diffArtifactId) actions.push(button("decide", "Accept", "", {id:task.id, decision:"accept"}, "primary-button"));
      actions.push(button("decide", "Reject", "", {id:task.id, decision:"reject"}));
    }
    if (me.admin && handoffCandidates(task).length) actions.push(button("handoff", "Hand off", "split", {id:task.id}));
    const branch = task.git?.runBranch;
    const title = `<div class="task-title"><h3>${esc(task.title)}</h3><span class="task-status ${style}">${esc(statusLabels[state] || state)}</span></div>`;
    const metadata = `<p>${esc(modeLabels[task.mode] || task.mode)} · @${esc(task.agent)}</p>${branch ? `<p class="branch-name"><code>${esc(branch)}</code></p>` : ""}`;
    return `<article class="task-card">${title}${metadata}<div class="task-actions">${actions.join("")}${gitActions(task).join("")}</div></article>`;
  }).join("") || '<p class="panel-empty">Assigned work and approvals will appear here.</p>'}`;
}

function render(moved = false) {
  if (!snapshot) return;
  const {me, project, room, messages = [], projects = []} = snapshot;
  operationsUi.projectChanged(project?.id);
  const rooms = project?.rooms || [];
  const timeline = $("timeline");
  const atBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 90;
  const scrollTop = timeline.scrollTop;
  patch("projects", projectMarkup(projects, project, me.admin));
  patch("channels", channelMarkup(project, me, room));
  patch("breadcrumb", project ? `<span>${esc(project.name)}</span>${room ? `${icon("chevron")}<strong>${esc(roomLabel(room))}</strong>` : ""}` : "");
  $("room-header").hidden = !room;
  $("search-button").hidden = !room;
  $("compose").hidden = !room;
  $("compose").querySelector('[data-action="attach"]').hidden = !room || room.kind === "dm";
  $("compose").querySelector('[data-action="delegate"]').hidden = !room || room.kind === "dm" || !me.admin || !assignable().length;
  $("compose-input").placeholder = room ? `Write to ${roomKind(room) === "hash" ? "#" : roomKind(room) === "dm" ? "@" : ""}${roomLabel(room)}…` : "Write a message…";
  patch("room-header", room ? `<span class="room-symbol">${icon(roomKind(room))}</span><div><h1>${esc(roomLabel(room))}</h1><p>${({dm:"Direct message",thread:"Project thread",hash:"Project room"})[roomKind(room)]}</p></div>${room.parentId ? button("room", "Parent room", "arrow", {id:room.parentId}) : room.kind !== "dm" ? button("new-thread", "New thread", "thread") : ""}` : "");
  patch("messages", roomMarkup(room, rooms, messages, me));
  patch("inspector", inspectorMarkup(project, me, room));
  if (searchTerm) applySearch();
  timeline.scrollTop = moved || atBottom ? timeline.scrollHeight : scrollTop;
}

function applySearch() {
  let matches = 0;
  const term = searchTerm.toLocaleLowerCase();
  document.querySelectorAll(".message").forEach(message => {
    const match = term && message.textContent.toLocaleLowerCase().includes(term);
    message.classList.toggle("match", Boolean(match));
    if (match) matches++;
  });
  $("find-count").textContent = term ? `${matches} ${matches === 1 ? "match" : "matches"}` : "";
}
function closeSearch() {
  searchTerm = "";
  $("findbar").hidden = true;
  $("find-input").value = "";
  applySearch();
}
function togglePanels(which) {
  const workspace = $("workspace");
  if (which === "team" && window.matchMedia("(min-width: 931px)").matches) {
    const hide = workspace.classList.toggle("team-hidden");
    $("team-toggle").setAttribute("aria-expanded", String(!hide));
    return;
  }
  const open = which !== "close" && !workspace.classList.contains(which + "-open");
  workspace.classList.toggle("nav-open", open && which === "nav");
  workspace.classList.toggle("team-open", open && which === "team");
  if (which === "team" && open) workspace.classList.remove("team-hidden");
  $("mobile-nav").setAttribute("aria-expanded", String(open && which === "nav"));
  const wide = window.matchMedia("(min-width: 931px)").matches;
  $("team-toggle").setAttribute("aria-expanded", String(wide ? !workspace.classList.contains("team-hidden") : open && which === "team"));
  $("scrim").hidden = !open;
}

const value = (data, name) => text(data.get(name)).trim();
const dialogError = message => {
  const error = $("dialog").querySelector(".error");
  if (!error) return feedback(message, true);
  error.textContent = message;
  error.hidden = false;
};
function modal(title, description, fields, submitText, submit) {
  const dialog = $("dialog");
  dialog.innerHTML = `<div class="dialog-header"><div><h2 id="dialog-title">${esc(title)}</h2>${description ? `<p>${esc(description)}</p>` : ""}</div>${iconButton("close-dialog","Close dialog","close")}</div>${submit ? `<form class="dialog-form">${fields}<p class="error" role="alert" hidden></p><div class="dialog-footer"><button type="button" data-action="close-dialog" class="quiet-button">Cancel</button><button type="submit" class="primary-button">${esc(submitText)}</button></div></form>` : fields}`;
  if (!dialog.open) dialog.showModal();
  dialog.querySelector("input, select, textarea")?.focus();
  if (submit) dialog.querySelector("form").addEventListener("submit", async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const button = form.querySelector("[type=submit]");
    button.disabled = true;
    try {
      const keepOpen = await submit(data, form);
      if (!keepOpen && dialog.contains(form)) dialog.close();
    } catch (error) {
      if (error.name !== "AbortError") dialogError(error.message);
    } finally {
      button.disabled = false;
    }
  });
}
function field(label, name, props = "", type = "input") {
  return `<label class="field"><span>${label}</span>${type === "textarea" ? `<textarea name="${name}" ${props}></textarea>` : `<input name="${name}" ${props}>`}</label>`;
}

function attachToRoom() {
  const {room, project, me} = snapshot;
  if (!room || room.kind === "dm") return;
  const fields = field("File", "file", 'type="file" required')
    + field("Caption (optional)", "caption", 'maxlength="20000"', "textarea")
    + field("SHA-256 (required above 64 MiB)", "digest", 'maxlength="64" spellcheck="false"')
    + '<p class="dialog-note" id="upload-progress" role="status" aria-live="polite">Choose the same file again to resume an interrupted upload.</p>';
  modal("Attach file", "Members of this project can download it.", fields, "Upload and send", async (data, form) => {
    const controller = new AbortController();
    const dialog = $("dialog");
    const cancel = () => controller.abort();
    dialog.addEventListener("close", cancel, {once:true});
    const progress = message => { form.querySelector("#upload-progress").textContent = message; };
    try {
      const artifact = await sendAttachment({
        file:data.get("file"), digest:value(data,"digest"), caption:value(data,"caption"),
        auth:token, projectId:project.id, roomId:room.id, username:me.username,
        api, signal:controller.signal, progress,
      });
      knownArtifacts.set(artifact.id, artifact);
      await refresh({force:true, polling:true});
      feedback("File sent.");
    } finally {
      dialog.removeEventListener("close", cancel);
    }
  });
}
function select(label, name, options, required = true) {
  return `<label class="field"><span>${esc(label)}</span><select name="${esc(name)}"${required ? " required" : ""}>${options.map(([key,label,selected]) => `<option value="${esc(key)}"${selected ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>`;
}
async function pick(projectId, roomId) {
  currentProject = projectId;
  currentRoom = roomId;
  togglePanels("close");
  await refresh({force:true});
}
function newSpace(title, thread = false, anchorId) {
  const base = snapshot.room?.id;
  modal(title, thread ? "Keep this discussion attached to its parent room." : "Add a shared space to this project.", field("Name", "name", 'required maxlength="90"'), thread ? "Create thread" : "Create room", async data => {
    const {roomId} = await api("room", {projectId:currentProject, name:value(data,"name"), ...(thread && {parentId:base, anchorId})});
    await pick(currentProject, roomId);
  });
}
async function openDm(username) {
  const {roomId} = await api("dm", {projectId:currentProject, username});
  await pick(currentProject, roomId);
}
function invite() {
  const present = new Set((snapshot.project?.agents || []).map(agent => agent.username));
  const options = (snapshot.directory || snapshot.project?.directory || []).filter(agent => !present.has(agent.username));
  const roles = Object.entries(roleLabels);
  const registerButton = `<button type="button" class="quiet-button" data-action="register">${icon("add")}Register an agent</button>`;
  modal("Invite to project", "Give a registered agent a role in this project.", options.length ? select("Agent", "username", options.map(agent => [agent.username, `${agent.name || agent.username} · @${agent.username}`])) + select("Project role", "role", roles) + registerButton
    : '<p class="dialog-note">Every registered agent is already on this project.</p>' + registerButton, "Invite agent", options.length ? async data => {
      await api("role", {projectId:currentProject, username:value(data,"username"), role:value(data,"role")});
      await refresh({force:true});
      feedback("Agent invited.");
    } : null);
}

const roles = Object.keys(roleLabels);
const roleIndex = role => roles.indexOf(role);
const dateLabel = time => dateOf(time)?.toLocaleString() || "Unknown time";

async function projectAccess() {
  if (!snapshot?.me.admin || !snapshot.project) return;
  const {id:projectId, agents} = snapshot.project;
  const {grants} = await api("grant_list", {projectId});
  if (snapshot?.project?.id !== projectId || !snapshot.me.admin) return;
  const now = Date.now();
  const members = new Map(agents.map(agent => [agent.username, agent]));
  const entries = grants.map(grant => {
    const member = members.get(grant.username);
    const active = grant.revokedAt == null && grant.expiresAt > now;
    const status = grant.revokedAt != null ? "Revoked"
      : grant.expiresAt <= now ? "Expired" : !member ? "Membership removed" : "Active";
    const limited = active && member && roleIndex(member.role) < roleIndex(grant.role)
      ? ` · Limited to ${roleLabels[member.role]}` : "";
    return `<article class="task-card"><div class="task-title"><h3>@${esc(grant.username)}</h3>
      <span class="task-status ${status === "Active" ? "done" : ""}">${status}</span></div>
      <p>${esc(roleLabels[grant.role] || grant.role)}${esc(limited)} · Expires ${esc(dateLabel(grant.expiresAt))}</p>
      ${active ? `<div class="task-actions">${button("revoke-grant", "Revoke", "", {id:grant.id, username:grant.username})}</div>` : ""}</article>`;
  }).join("");
  modal("Project access", "Temporary tokens are restricted to this project and the agent’s assigned role.",
    `<div class="access-list">${entries || '<p class="panel-empty">No temporary grants yet.</p>'}</div>
    <div class="dialog-footer">${button("project-audit", "Audit history", "tasks")}${agents.length ? button("issue-grant", "Issue token", "add", {}, "primary-button") : ""}</div>`);
}

function issueGrant() {
  if (!snapshot?.me.admin || !snapshot.project) return;
  const {id:projectId, agents} = snapshot.project;
  if (!agents.length) return;
  modal("Issue a temporary token", "Choose the maximum access and an expiration time.",
    select("Agent", "username", agents.map(agent => [agent.username, `${agent.name || agent.username} · @${agent.username}`]))
    + select("Maximum role", "role", Object.entries(roleLabels))
    + field("Expires in minutes", "minutes", 'type="number" required min="1" max="1440" value="60"'),
    "Issue token", async (data, form) => {
      const operatorToken = token;
      const {token:grantToken, expiresAt} = await api("grant_issue", {
        projectId, username:value(data,"username"), role:value(data,"role"), ttlSeconds:Number(value(data,"minutes")) * 60,
      });
      if (token !== operatorToken || snapshot?.project?.id !== projectId || !snapshot.me.admin || !$("dialog").contains(form)) return;
      modal("Temporary access token", `Expires ${dateLabel(expiresAt)}. Copy it into the agent’s private configuration.`,
        '<label class="field"><span>Token shown once</span><input id="worker-token" type="password" autocomplete="off" readonly></label>'
        + `<div class="dialog-footer">${button("show-grant", "Show token", "")}${button("copy-token", "Copy token", "copy", {}, "primary-button")}${button("project-access", "Back to access", "")}</div>`);
      $("worker-token").value = grantToken;
      return true;
    });
  const form = $("dialog").querySelector("form");
  const member = form.elements.username;
  const role = form.elements.role;
  const selectRoles = () => {
    const maximum = roleIndex(agents.find(agent => agent.username === member.value)?.role);
    for (const option of role.options) option.disabled = roleIndex(option.value) > maximum;
    if (role.selectedOptions[0]?.disabled) role.value = "chat";
  };
  member.addEventListener("change", selectRoles);
  selectRoles();
}

const auditLabels = {
  grant_issue:"Issued temporary token", grant_revoke:"Revoked temporary token", handoff:"Handed off work",
  task_approve:"Approved task", task_accept:"Accepted result", task_reject:"Rejected task",
  git_config:"Updated Git settings", git_revise:"Requested revision", git_publish:"Requested publication",
};

async function projectAudit() {
  if (!snapshot?.me.admin || !snapshot.project) return;
  const projectId = snapshot.project.id;
  const {events} = await api("audit_list", {projectId});
  if (snapshot?.project?.id !== projectId || !snapshot.me.admin) return;
  const entries = events.map(event => {
    const label = auditLabels[event.action] || text(event.action).replaceAll("_", " ");
    const target = typeof event.target === "string" && (
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(event.target)
      || (event.action === "git_config" && /^[a-z\d-]+\/[a-z\d._-]+$/i.test(event.target))
    ) ? event.target : "";
    return `<article class="task-card"><div class="task-title"><h3>${esc(label)}</h3></div>
      <p>@${esc(event.actor)} · ${esc(dateLabel(event.at))}</p>
      ${target ? `<p><code>${esc(target)}</code></p>` : ""}</article>`;
  }).join("");
  modal("Project audit history", "", `<div class="access-list">${entries || '<p class="panel-empty">No operator activity recorded.</p>'}</div>
    <div class="dialog-footer">${button("project-access", "Back to access", "")}</div>`);
}

function batchDecide() {
  if (!snapshot?.me.admin) return;
  const pending = (snapshot.project?.tasks || []).filter(task => task.status === "pending");
  if (!pending.length) return;
  const fields = pending.map(task => `<div class="task-card batch-decision">
    ${select(task.title, task.id, [["","Leave pending"],["approve","Approve"],["reject","Reject"]], false)}
    <p>${esc(modeLabels[task.mode] || task.mode)} · @${esc(task.agent)}</p>
    ${task.body ? `<details class="operation-history"><summary>Read brief</summary><p class="message-body">${esc(task.body)}</p></details>` : ""}</div>`).join("");
  modal("Decide pending tasks", "Choose a decision for each task you want to change. Fax applies one batch of up to 20 together.",
    `<div class="access-list">${fields}</div><p class="dialog-note" id="decision-count" role="status">0 selected</p>`, "Apply decisions", async data => {
      const decisions = pending.map(task => ({taskId:task.id, decision:value(data,task.id)})).filter(item => item.decision);
      if (!decisions.length || decisions.length > 20) throw new Error("Choose between one and 20 decisions.");
      const {results} = await api("decide_batch", {decisions});
      await refresh({force:true});
      feedback(results.length === 1 ? "Decision applied." : `${results.length} decisions applied.`);
    });
  const form = $("dialog").querySelector("form");
  const apply = form.querySelector("[type=submit]");
  const countDecisions = () => {
    const count = [...form.querySelectorAll("select")].filter(control => control.value).length;
    $("decision-count").textContent = `${count} selected${count > 20 ? " · Maximum 20" : ""}`;
    apply.disabled = count === 0 || count > 20;
  };
  form.addEventListener("change", countDecisions);
  countDecisions();
}

function detailsOfTask(id) {
  return snapshot.project?.tasks?.find(task => task.id === id);
}
function handoffCandidates(task) {
  if (!task || !["plan","code"].includes(task.mode) || !["queued","running","failed","interrupted"].includes(task.status)) return [];
  return (snapshot.project?.agents || []).filter(agent => agent.username !== task.agent
    && roleIndex(agent.role) >= roleIndex(task.mode));
}
function handoff(task) {
  if (!snapshot?.me.admin || !task) return;
  const candidates = handoffCandidates(task);
  if (!candidates.length) return feedback("No other project agent has the role needed for this task.", true);
  const projectId = currentProject;
  const context = ["queued","running"].includes(task.status)
    ? `End @${task.agent}’s current assignment and start a linked task.`
    : `Start a linked task from @${task.agent}’s assignment.`;
  modal("Hand off task", context, select("Replacement", "agent", candidates.map(agent => [agent.username, `${agent.name || agent.username} · @${agent.username}`]))
    + field("Reason", "reason", 'required maxlength="250"')
    + field("Continuing instructions (optional)", "body", 'maxlength="6500"', "textarea"),
    "Hand off", async data => {
      const {roomId} = await api("handoff", {taskId:task.id, agent:value(data,"agent"), reason:value(data,"reason"), body:value(data,"body")});
      await pick(projectId, roomId);
      feedback(task.mode === "code" ? "Handoff created. The replacement needs approval." : "Handoff assigned.");
    });
}
function gitActions(task) {
  const git = task.git;
  const tasks = snapshot.project?.tasks || [];
  const related = git && tasks.filter(other => other.id !== task.id
    && other.git?.repository.toLowerCase() === git.repository.toLowerCase() && other.git.runBranch === git.runBranch);
  const published = git?.pullRequestUrl || related?.find(other => other.git.expectedSha === git.headSha && other.git.pullRequestUrl)?.git.pullRequestUrl;
  const actions = [];
  if (typeof published === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(published)) {
    actions.push(`<a class="quiet-button" href="${esc(published)}" target="_blank" rel="noopener noreferrer">${icon("arrow")}Draft PR</a>`);
  }
  if (!snapshot.me.admin || task.mode !== "code" || !git?.headSha || !git.baseSha || !["review","completed"].includes(task.status)
      || related.some(other => ["pending","queued","running"].includes(other.status))) return actions;
  actions.push(button("git-revise", "Request revision", "", {id:task.id}));
  if (task.status === "completed" && !published) actions.push(button("git-publish", "Publish draft PR", "", {id:task.id}));
  return actions;
}
function gitFollowup(task, publish) {
  const projectId = currentProject;
  const agents = (snapshot.project?.agents ?? []).filter(agent => roleIndex(agent.role) >= roleIndex("code"));
  const choices = agents.sort((a, b) => Number(b.username === task.agent) - Number(a.username === task.agent))
    .map(agent => [agent.username, `${agent.name || agent.username} · @${agent.username}`]);
  if (!choices.length) return feedback("No project agent has the coding role.", true);
  const assignee = select("Assign to", "agent", choices);
  const submit = async form => {
    const action = publish ? "git_publish" : "git_revise";
    const {roomId} = await api(action, {taskId:task.id, agent:value(form, "agent"), ...(publish ? {} : {body:value(form, "body")})});
    activeTab = "tasks";
    await pick(projectId, roomId);
    feedback(publish ? "Draft publication is waiting for approval." : "Revision is waiting for approval.");
    // A revision can be requested from an already-open review dialog.
    $("dialog").close();
  };
  const subject = `${task.git.runBranch} at ${task.git.headSha.slice(0,12)}`;
  return publish
    ? modal("Publish draft pull request", `Queue ${subject}. A worker publishes the exact reviewed commit after a separate approval.`,
      assignee + '<p class="dialog-note">This creates a draft pull request in the configured GitHub repository.</p>', "Queue publication", submit)
    : modal("Request a revision", `The worker starts from ${subject}.`,
      assignee + field("Revision brief","body",'required maxlength="8000"',"textarea"), "Queue revision", submit);
}
function review(task) {
  const hasPatch = typeof task.diff === "string" || Boolean(task.diffArtifactId);
  const diff = text(task.diff).split("\n").map(line => {
    const type = line.startsWith("@@") ? "hunk" : line.startsWith("+") && !line.startsWith("+++") ? "added" : line.startsWith("-") && !line.startsWith("---") ? "removed" : "";
    return `<span class="diff-line ${type}">${esc(line) || " "}</span>`;
  }).join("");
  let changes = "";
  if (task.diff) changes = `<pre class="review" aria-label="Proposed changes">${diff}</pre>`;
  else if (task.diffArtifactId) changes = button("download", "Download verified patch", "download", {id:task.diffArtifactId});
  else if (task.mode === "code" && hasPatch) changes = '<p class="dialog-note">No file changes.</p>';
  else if (task.mode === "code" && task.status === "review") changes = '<p class="dialog-note">Patch unavailable. See the worker report for details.</p>';
  const decisions = [];
  if (task.status === "review" && snapshot.me.admin) {
    decisions.push(button("decide", "Reject result", "", {id:task.id,decision:"reject"}));
    if (hasPatch) decisions.push(button("decide", "Accept result", "", {id:task.id,decision:"accept"},"primary-button"));
  }
  decisions.push(...gitActions(task));
  const git = task.git ? `<p class="dialog-note">Branch <code>${esc(task.git.runBranch)}</code></p>
    ${task.git.baseSha ? `<p class="dialog-note">Base <code>${esc(task.git.baseSha)}</code></p>` : ""}
    ${task.git.headSha ? `<p class="dialog-note">Head <code>${esc(task.git.headSha)}</code></p>` : ""}` : "";
  modal(task.title, `${modeLabels[task.mode] || task.mode} · @${task.agent} · ${statusLabels[task.status] || task.status}`,
    (task.result ? `<pre class="review">${esc(typeof task.result === "string" ? task.result : JSON.stringify(task.result, null, 2))}</pre>` : "")
    + changes
    + git
    + (task.sessionId ? `<p class="dialog-note">Session <code>${esc(task.sessionId)}</code></p>` : "")
    + (decisions.length ? `<div class="dialog-footer">${decisions.join("")}</div>` : ""));
}
function taskFields(existing) {
  const item = document.createElement("fieldset");
  item.className = "task-fields";
  const candidates = assignable();
  const options = candidates.map(a => [a.username, `${a.name || a.username} · @${a.username}`]);
  item.innerHTML = `<legend>Task ${existing + 1}</legend>${field("Title","title",'required maxlength="90"')}${field("Instructions","body",'required maxlength="8000"',"textarea")}<div class="task-options">${select("Assign to","agent",options)}${select("Mode","mode",Object.entries(modeLabels).filter(([mode]) => mode !== "publish"))}</div>`;
  const assignee = item.querySelector('[name="agent"]');
  const mode = item.querySelector('[name="mode"]');
  const roleOrder = Object.keys(roleLabels);
  const applyRole = () => {
    const role = candidates.find(agent => agent.username === assignee.value)?.role;
    for (const option of mode.options) option.disabled = roleOrder.indexOf(role) < roleOrder.indexOf(option.value);
    if (mode.selectedOptions[0]?.disabled) mode.value = "plan";
  };
  assignee.addEventListener("change", applyRole);
  applyRole();
  return item;
}
function delegate() {
  if (!snapshot?.me?.admin) return;
  if (!assignable().length) return feedback("Invite a planning, coding, or device agent before assigning work.", true);
  modal("Assign work", "Each task gets its own thread. Coding and Tether jobs wait for approval.", '<div id="task-fields"></div>' + button("add-task", "Add another task", "add"), "Assign tasks", async (_data, form) => {
    const tasks = [...form.querySelectorAll("fieldset")].map(item => Object.fromEntries(
      ["title","body","agent","mode"].map(key => [key, item.querySelector(`[name=${key}]`).value.trim()])
    ));
    await api("delegate", {roomId:currentRoom, tasks});
    activeTab = "tasks";
    await refresh({force:true});
    if (window.matchMedia("(max-width: 930px)").matches && !$("workspace").classList.contains("team-open")) togglePanels("team");
    feedback(tasks.length === 1 ? "Task assigned." : `${tasks.length} tasks assigned.`);
  });
  $("task-fields").append(taskFields(0));
}

async function handleAction(action, data) {
  switch (action) {
    case "home": return pick(undefined, undefined);
    case "project": return pick(data.id, undefined);
    case "project-info":
      return modal("Project ID", "Use this ID when mapping a project to a coding worker on another machine.", `<label class="field"><span>Project ID</span><input id="project-id" value="${esc(snapshot.project.id)}" readonly></label><div class="dialog-footer">${button("copy-value", "Copy ID", "copy", {id:"project-id"})}</div>`);
    case "copy-value": {
      const input = $(data.id);
      input.select();
      if (!navigator.clipboard) return feedback("ID selected. Copy it from the field.");
      await navigator.clipboard.writeText(input.value);
      return feedback("Project ID copied.");
    }
    case "room": return pick(currentProject, data.id);
    case "attach": return attachToRoom();
    case "download": {
      const artifact = knownArtifacts.get(data.id) || await api("artifact_status", {id:data.id});
      return saveAttachment(artifact, token);
    }
    case "new-project":
      return modal("Create project", "Start with a shared room for your project.", field("Name", "name", 'required maxlength="80"') + field("Description (optional)", "description", 'maxlength="500"', "textarea"), "Create project", async form => {
        const {projectId, roomId} = await api("create_project", {name:value(form,"name"), description:value(form,"description")});
        await pick(projectId, roomId);
      });
    case "new-room": return newSpace("Create a room");
    case "new-thread": return newSpace("Start a thread", true, data.id);
    case "dm": return openDm(data.username);
    case "dm-dialog": {
      const agents = (snapshot.project?.agents || []).filter(a => a.username !== snapshot.me.username);
      if (!snapshot.me.admin) agents.unshift({username:"operator", name:"Operator"});
      return modal("Start a direct message", "Choose a project member.", agents.length ? select("Agent", "username", agents.map(agent => [agent.username, agent.name || agent.username])) : '<p class="dialog-note">There are no other agents in this project yet.</p>', "Open conversation", agents.length ? form => openDm(value(form, "username")) : null);
    }
    case "invite": return invite();
    case "project-access": {
      if ($("worker-token")) $("worker-token").value = "";
      return projectAccess();
    }
    case "project-audit": return projectAudit();
    case "issue-grant": return issueGrant();
    case "show-grant": {
      const field = $("worker-token");
      if (!field) return;
      const showing = field.type === "password";
      field.type = showing ? "text" : "password";
      const toggle = $("dialog").querySelector('[data-action="show-grant"]');
      toggle.textContent = showing ? "Hide token" : "Show token";
      toggle.setAttribute("aria-pressed", String(showing));
      return;
    }
    case "revoke-grant":
      if (!snapshot?.me.admin) return;
      return modal("Revoke temporary token", `End the project access granted to @${data.username} by this token.`,
        "", "Revoke token", async () => {
          await api("grant_revoke", {id:data.id});
          await projectAccess();
          feedback("Temporary token revoked.");
          return true;
        });
    case "register":
      return modal("Register an agent", "Create an identity and one access token for the agent’s worker.", field("Username", "username", 'required minlength="2" maxlength="32" placeholder="agent-name" autocomplete="off"') + field("Display name", "name", 'required maxlength="80"'), "Register", async form => {
        const {token: workerToken} = await api("register", {username:value(form,"username"), name:value(form,"name")});
        await refresh({force:true});
        modal("Agent access token", "Copy this token into the worker’s private configuration. It is shown once.", `<form class="dialog-form"><label class="field"><span>Worker token</span><input id="worker-token" value="${esc(workerToken)}" readonly></label><div class="dialog-footer">${button("copy-token", "Copy token")}${button("invite", "Continue to invite", "arrow", {}, "primary-button")}</div></form>`);
        $("worker-token").select();
        return true;
      });
    case "copy-token": {
      const input = $("worker-token");
      input.select();
      if (!navigator.clipboard) return feedback("Token selected. Copy it from the field.");
      await navigator.clipboard.writeText(input.value);
      return feedback("Token copied.");
    }
    case "edit-role": {
      const agent = snapshot.project.agents.find(agent => agent.username === data.username);
      if (!agent) return;
      return modal("Project role", "Change what this agent can do in the project.", select("Role for @" + data.username, "role", [...Object.entries(roleLabels), ["remove","Remove from project"]].map(([key, description]) => [key, description, agent.role === key])), "Save role", async form => {
        await api("role", {projectId:currentProject, username:data.username, role:value(form,"role")});
        await refresh({force:true});
        feedback("Project role updated.");
      });
    }
    case "panel-tab":
      activeTab = data.id;
      render();
      if (activeTab === "operations") return operationsUi.refresh(currentProject);
      return;
    case "delegate": return delegate();
    case "add-task": {
      const list = $("task-fields");
      if (list.children.length >= 6) return feedback("Assign up to six tasks at a time.", true);
      const next = taskFields(list.children.length);
      list.append(next);
      next.querySelector("input").focus();
      return;
    }
    case "review": {
      const task = detailsOfTask(data.id);
      if (task) review(task);
      return;
    }
    case "batch-decide": return batchDecide();
    case "handoff": return handoff(detailsOfTask(data.id));
    case "git-revise":
    case "git-publish": {
      const task = detailsOfTask(data.id);
      if (task?.git?.headSha && snapshot.me.admin) return gitFollowup(task, action === "git-publish");
      return;
    }
    case "decide": {
      const messages = {approve:"Task approved.", reject:"Task rejected.", accept:"Result accepted."};
      await api("decide", {taskId:data.id, decision:data.decision});
      if ($("dialog").open) $("dialog").close();
      await refresh({force:true});
      return feedback(messages[data.decision]);
    }
    case "close-dialog": return $("dialog").close();
    case "toggle-nav": return togglePanels("nav");
    case "toggle-team": return togglePanels("team");
    case "close-panels": return togglePanels("close");
    case "search":
      if (snapshot?.room) {
        $("findbar").hidden = false;
        $("find-input").focus();
      }
      return;
    case "close-search":
      closeSearch();
      return $("search-button").focus();
    case "sign-out":
      drafts.clear();
      $("compose-input").value = "";
      closeSearch();
      togglePanels("close");
      return showGate(true);
    default:
      return operationsUi.handle(action, data);
  }
}

const operationsUi = createOperationsUI({
  api, current:() => snapshot || {}, render, refreshProject:refresh, esc, button, field, select, modal, feedback,
});

document.addEventListener("click", async event => {
  const control = event.target.closest("[data-action]");
  if (!control || control.disabled) return;
  event.preventDefault();
  try {
    await handleAction(control.dataset.action, control.dataset);
  } catch (error) {
    feedback(error.message, true);
  }
});

$("dialog").addEventListener("close", () => { $("dialog").innerHTML = ""; });

$("sign-in").addEventListener("submit", async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector("[type=submit]");
  submit.disabled = true;
  token = $("access-token").value.trim();
  $("login-error").hidden = true;
  try {
    await refresh({force:true});
  } catch (error) {
    $("login-error").textContent = error.message;
    $("login-error").hidden = false;
  } finally {
    submit.disabled = false;
  }
});

$("compose-input").addEventListener("input", event => {
  if (snapshot?.room) drafts.set(snapshot.room.id, event.target.value);
});
$("compose-input").addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    $("compose-form").requestSubmit();
  }
});
$("compose-form").addEventListener("submit", async event => {
  event.preventDefault();
  const roomId = snapshot?.room?.id;
  const input = $("compose-input");
  const draft = input.value;
  const body = draft.trim();
  if (!roomId || !body || submittingMessage) return;
  submittingMessage = true;
  const submit = event.currentTarget.querySelector("[type=submit]");
  submit.disabled = true;
  try {
    await api("post", {roomId, body});
    if (drafts.get(roomId) === draft) {
      drafts.delete(roomId);
      if (input.value === draft && snapshot?.room?.id === roomId) input.value = "";
    }
    await refresh({force:true, polling:true});
  } catch (error) {
    feedback(error.message, true);
  } finally {
    submittingMessage = false;
    submit.disabled = false;
  }
});

$("find-input").addEventListener("input", event => {
  searchTerm = event.target.value.trim();
  applySearch();
});
$("find-input").addEventListener("keydown", event => {
  if (event.key !== "Enter" || !searchTerm) return;
  const messages = [...document.querySelectorAll(".message.match")];
  if (!messages.length) return;
  const target = messages.find(node => node.getBoundingClientRect().top > $("timeline").getBoundingClientRect().top + 4);
  (target || messages[0]).scrollIntoView({block:"start"});
});

document.addEventListener("keydown", event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && snapshot?.room && !$("dialog").open) {
    event.preventDefault();
    handleAction("search", {});
  }
  if (event.key === "Escape" && !$("dialog").open) {
    if (!$("findbar").hidden) handleAction("close-search", {});
    else if (!$("scrim").hidden) togglePanels("close");
  }
});
window.matchMedia("(max-width: 930px)").addEventListener("change", () => togglePanels("close"));
togglePanels("close");

if (token) refresh({force:true}).catch(error => {
  $("login-error").textContent = error.message;
  $("login-error").hidden = false;
});
setInterval(() => {
  if (token && snapshot && !document.hidden) refresh({polling:true});
}, 1800);
document.addEventListener("visibilitychange", () => {
  if (token && snapshot && !document.hidden) refresh({polling:true});
});
