import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ArtifactStore } from './artifacts.mjs';
import { SerialLogs } from './serial-logs.mjs';
import { ProjectGit } from './project-git.mjs';
import { Operations } from './operations.mjs';

const PRESENCE_MS = 45_000;
const LEASE_MS = 90_000;
const ROLES = ['chat', 'plan', 'code', 'device'];
const REQUIRED_ROLE = new Map([['plan', 'plan'], ['code', 'code'], ['device', 'device'], ['publish', 'code']]);
const hash = value => createHash('sha256').update(value).digest('hex');
export const token = () => randomBytes(32).toString('base64url');

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function check(condition, status, message) {
  if (!condition) throw new RequestError(status, message);
}

function text(value, label, max, optional = false) {
  if (optional && (value === null || value === undefined || value === '')) return null;
  check(typeof value === 'string' && value.trim() && value.length <= max, 400,
    `${label} must contain 1–${max} characters.`);
  return value.trim();
}

const canRun = (role, mode) => REQUIRED_ROLE.has(mode)
  && ROLES.indexOf(role) >= ROLES.indexOf(REQUIRED_ROLE.get(mode));

export class Store {
  constructor(path, adminToken, { now = Date.now, artifactPath } = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    this.adminHash = Buffer.from(hash(adminToken));
    this.now = now;
    this.artifacts = artifactPath && new ArtifactStore(artifactPath, {
      authorize: (me, projectId) => this.projectRole(me, projectId), now,
    });
    this.logs = new SerialLogs(this, RequestError);
    this.git = new ProjectGit(this, RequestError);
    this.operations = new Operations(this, RequestError);
  }

  authenticate(secret) {
    check(typeof secret === 'string' && secret.length <= 256, 401, 'Sign in with an access token.');
    const digest = hash(secret);
    if (timingSafeEqual(Buffer.from(digest), this.adminHash)) return { username: 'operator', admin: true };
    const agent = this.db.prepare('SELECT username FROM agents WHERE token_hash = ?').get(digest);
    if (agent) return { username: agent.username, admin: false };
    const grant = this.db.prepare(`
      SELECT id, username, project_id AS projectId, role, expires_at AS expiresAt
      FROM access_grants WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?
    `).get(digest, this.now());
    check(grant, 401, 'Access token is invalid, expired or revoked.');
    const { username, ...scope } = grant;
    return { username, admin: false, scope };
  }

  execute(me, request) {
    const operations = {
      state: this.state, create_project: this.createProject, room: this.createRoom,
      dm: this.dm, post: this.post, register: this.register, role: this.setRole,
      heartbeat: this.heartbeat, claim: this.claim, delegate: this.delegate,
      finish: this.finish, decide: this.decide,
      log_create: this.logAction, log_list: this.logAction, log_append: this.logAction,
      log_read: this.logAction, log_search: this.logAction,
      log_capture_status: this.logAction, log_capture_append: this.logAction,
      git_config: this.gitConfig, git_revise: this.gitRevise, git_publish: this.gitPublish,
      operations: this.operation, decide_batch: this.decideBatch,
      grant_issue: this.issueGrant, grant_revoke: this.revokeGrant,
      grant_list: this.listGrants, audit_list: this.listAudit, handoff: this.handoff,
    };
    check(request && typeof request === 'object' && typeof request.action === 'string'
      && Object.hasOwn(operations, request.action),
      400, 'Unknown action.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.expireClaims();
      const result = operations[request.action].call(this, me, request);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  operation(me, request) {
    const result = this.operations.execute(me, request);
    if (!result.existing && !['state', 'image_run', 'x17_renew', 'image_renew'].includes(request.op)
      && (request.op !== 'x17_claim' || result.lease)
      && (request.op !== 'image_claim' || result.run)) {
      const target = result.id ?? result.lease?.id ?? result.run?.id ?? request.id ?? request.username;
      this.audit(me, request.op, request.projectId, typeof target === 'string' ? target.slice(0, 200) : null);
    }
    return result;
  }

  logAction(me, request) {
    return this.logs.execute(me, request);
  }

  gitConfig(me, request) {
    const result = this.git.config(me, request);
    this.audit(me, 'git_config', request.projectId, request.repository ?? null);
    return result;
  }

  gitRevise(me, request) {
    const result = this.git.followup(me, request, 'code');
    this.audit(me, 'git_revise', this.getTask(result.id).project_id, result.id);
    return result;
  }

  gitPublish(me, request) {
    const result = this.git.followup(me, request, 'publish');
    this.audit(me, 'git_publish', this.getTask(result.id).project_id, result.id);
    return result;
  }

  audit(me, action, projectId, target) {
    this.db.prepare('INSERT INTO access_audit VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), me.username, action, projectId, target, this.now());
  }

  listAudit(me, { projectId }) {
    this.requireAdmin(me);
    this.projectRole(me, text(projectId, 'Project ID', 80));
    return { events: this.db.prepare(`
      SELECT actor, action, target, at FROM access_audit WHERE project_id = ? ORDER BY rowid DESC LIMIT 500
    `).all(projectId) };
  }

  issueGrant(me, request) {
    this.requireAdmin(me);
    const grant = this.createScopedGrant(request);
    this.audit(me, 'grant_issue', request.projectId, grant.id);
    return grant;
  }

  issuePassportGrant({ principalId, projectId, username, role, ttlSeconds }) {
    const principal = text(principalId, 'Leeloo principal', 200);
    const agent = text(username, 'Username', 40);
    check(agent !== 'operator', 403, 'Passport sign-in needs an enrolled project member.');
    check(Number.isSafeInteger(ttlSeconds) && ttlSeconds <= 300, 400, 'Passport grants last at most five minutes.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const grant = this.createScopedGrant({ projectId, username: agent, role, ttlSeconds });
      this.db.prepare('INSERT INTO passport_grant_issuers VALUES (?, ?)').run(grant.id, hash(principal));
      this.audit({ username: agent }, 'passport_grant_issue', projectId, grant.id);
      this.db.exec('COMMIT');
      return grant;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createScopedGrant({ projectId, username, role, ttlSeconds }) {
    text(projectId, 'Project ID', 80);
    const agent = text(username, 'Username', 40);
    const membership = this.projectRole({ username: agent }, projectId);
    check(ROLES.includes(role) && ROLES.indexOf(role) <= ROLES.indexOf(membership),
      403, 'A grant cannot exceed the agent’s project role.');
    check(Number.isSafeInteger(ttlSeconds) && ttlSeconds >= 60 && ttlSeconds <= 86_400,
      400, 'Grant duration can be 60 to 86,400 seconds.');
    const secret = token();
    const id = randomUUID();
    const now = this.now();
    const expiresAt = now + ttlSeconds * 1000;
    this.db.prepare('INSERT INTO access_grants VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(id, hash(secret), projectId, agent, role, now, expiresAt);
    return { id, token: secret, expiresAt };
  }

  listGrants(me, { projectId }) {
    this.requireAdmin(me);
    this.projectRole(me, text(projectId, 'Project ID', 80));
    return { grants: this.db.prepare(`
      SELECT id, username, role, issued_at AS issuedAt, expires_at AS expiresAt,
        revoked_at AS revokedAt FROM access_grants WHERE project_id = ?
      ORDER BY rowid DESC LIMIT 200
    `).all(projectId) };
  }

  revokeGrant(me, { id }) {
    this.requireAdmin(me);
    const grant = this.db.prepare('SELECT project_id FROM access_grants WHERE id = ?').get(text(id, 'Grant ID', 80));
    check(grant, 404, 'Grant is unavailable.');
    this.db.prepare('UPDATE access_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').run(this.now(), id);
    this.audit(me, 'grant_revoke', grant.project_id, id);
    return {};
  }

  handoff(me, { taskId, claim, agent, reason, body, automatic = false }) {
    const source = me.admin ? this.getTask(taskId) : this.liveClaim(me, taskId, claim);
    check(['plan', 'code'].includes(source.mode) && ['queued', 'running', 'failed', 'interrupted'].includes(source.status),
      409, 'Choose an open or interrupted planning or coding task.');
    check(typeof automatic === 'boolean', 400, 'Specify whether the handoff is automatic.');
    if (automatic) {
      check(!me.admin && source.mode === 'plan' && body == null, 403,
        'Automatic handoffs require a live planning claim and preserve the assignment.');
      check(!this.db.prepare('SELECT 1 FROM automatic_handoffs WHERE task_id = ?').get(source.id),
        409, 'This assignment already used its automatic handoff.');
    }
    const assignee = text(agent, 'Replacement', 40);
    check(assignee !== source.agent, 400, 'Choose a different agent.');
    const note = text(reason, 'Handoff reason', 250);
    const brief = text(body, 'Continuing instructions', 6500, true);
    // New assignments use the same project credentials and approval path as normal dispatch.
    const [next] = this.delegate({ username: me.username, admin: true }, {
      roomId: source.room_id,
      tasks: [{ title: `Continue ${source.title}`.slice(0, 90), agent: assignee, mode: source.mode,
        body: automatic ? source.body : [source.body.slice(0, 1000), `Handoff from @${source.agent}. ${note}`, brief].filter(Boolean).join('\n\n') }],
    }).tasks;
    if (automatic) this.db.prepare('INSERT INTO automatic_handoffs VALUES (?)').run(next.id);
    if (['queued', 'running'].includes(source.status)) {
      this.endTask(source, 'interrupted', `Handed off to @${assignee}. ${note}`, me.username);
    }
    this.addMessage(source.room_id, me.username, `@${assignee} is taking the next assignment. ${note}`, next.id);
    this.audit(me, 'handoff', source.project_id, next.id);
    return next;
  }

  requireAdmin(me) {
    check(me.admin, 403, 'Only the operator can perform this action.');
  }

  requireWorker(me) {
    check(!me.admin, 403, 'Sign in with an agent token for worker actions.');
  }

  projectRole(me, project) {
    const exists = this.db.prepare('SELECT id FROM projects WHERE id = ?').get(project);
    check(exists, 404, 'Project is unavailable.');
    if (me.admin) return 'device';
    if (me.scope) {
      check(me.scope.projectId === project, 404, 'Project is unavailable.');
      const current = this.db.prepare('SELECT 1 FROM access_grants WHERE id = ? AND revoked_at IS NULL AND expires_at > ?')
        .get(me.scope.id, this.now());
      check(current, 401, 'Access grant is expired or revoked.');
    }
    const member = this.db.prepare('SELECT role FROM members WHERE project_id = ? AND username = ?')
      .get(project, me.username);
    check(member, 404, 'Project is unavailable.');
    return me.scope ? ROLES[Math.min(ROLES.indexOf(member.role), ROLES.indexOf(me.scope.role))] : member.role;
  }

  roomAccess(me, id) {
    const room = this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
    check(room, 404, 'Room is unavailable.');
    this.projectRole(me, room.project_id);
    if (room.kind === 'dm') {
      check([room.peer_a, room.peer_b].includes(me.username), 404, 'Room is unavailable.');
      const peer = room.peer_a === me.username ? room.peer_b : room.peer_a;
      if (peer !== 'operator') this.projectRole({ username: peer }, room.project_id);
    }
    return room;
  }

  listRooms(me, projectId) {
    return this.db.prepare(`
      SELECT r.id, r.name, r.kind, r.parent_id AS parentId, r.anchor_id AS anchorId,
             CASE WHEN r.peer_a = ? THEN r.peer_b ELSE r.peer_a END AS peer
      FROM rooms r
      WHERE r.project_id = ? AND (r.kind <> 'dm' OR
        (r.peer_a = ? AND (r.peer_b = 'operator' OR EXISTS (
          SELECT 1 FROM members WHERE project_id = ? AND username = r.peer_b))) OR
        (r.peer_b = ? AND (r.peer_a = 'operator' OR EXISTS (
          SELECT 1 FROM members WHERE project_id = ? AND username = r.peer_a))))
      ORDER BY r.rowid
    `).all(me.username, projectId, me.username, projectId, me.username, projectId);
  }

  roster(projectId) {
    const now = this.now();
    return this.db.prepare(`
      SELECT a.username, a.name, m.role, a.device, a.seen, a.model, a.model_source AS modelSource,
        EXISTS(SELECT 1 FROM tasks t WHERE t.agent = a.username AND t.status = 'running') AS working
      FROM members m JOIN agents a USING(username)
      WHERE m.project_id = ? ORDER BY a.name COLLATE NOCASE
    `).all(projectId).map(({ seen, working, ...agent }) => {
      const online = seen !== null && now - seen < PRESENCE_MS;
      return {
        ...agent, online, status: !online ? 'offline' : working ? 'working' : 'idle',
        model: online ? agent.model : null, modelSource: online ? agent.modelSource : null,
      };
    });
  }

  taskView(projectId, roomId) {
    return this.db.prepare(`
      SELECT id, room_id AS roomId, parent_task_id AS parentTaskId, title, body, agent,
             mode, status, result, diff, session_id AS sessionId
      FROM tasks WHERE project_id = ? AND (
        room_id = ? OR status IN ('pending', 'queued', 'running', 'review') OR id IN (
          SELECT id FROM tasks WHERE project_id = ? ORDER BY rowid DESC LIMIT 100
        )
      ) ORDER BY rowid DESC
    `).all(projectId, roomId, projectId).map(task => ({
      ...task, git: this.git.task(task.id),
      diffArtifactId: this.db.prepare('SELECT artifact_id FROM task_patch_links WHERE task_id = ?').get(task.id)?.artifact_id ?? null,
    }));
  }

  messages(roomId, limit = 200) {
    return this.db.prepare(`
      SELECT m.id, m.author, m.body, m.created_at AS createdAt, m.task_id AS taskId,
             a.artifact_id AS artifactId
      FROM messages m LEFT JOIN message_artifacts a ON m.id = a.message_id
      WHERE m.room_id = ? ORDER BY m.rowid DESC LIMIT ?
    `).all(roomId, limit).reverse();
  }

  state(me, { projectId, roomId, view }) {
    const chatOnly = view === "chat";
    const projects = me.admin
      ? this.db.prepare('SELECT * FROM projects ORDER BY rowid').all()
      : this.db.prepare(`
          SELECT p.* FROM projects p JOIN members m ON p.id = m.project_id
          WHERE m.username = ? ORDER BY p.rowid
        `).all(me.username);
    let project = null;
    let room = null;
    let messages = [];
    const directory = me.admin && !chatOnly
      ? this.db.prepare("SELECT username, name FROM agents WHERE username <> 'operator' ORDER BY name").all()
      : [];
    if (projectId != null) this.projectRole(me, text(projectId, 'Project ID', 80));
    const visibleProjects = me.scope ? projects.filter(item => item.id === me.scope.projectId) : projects;
    const picked = projectId ? visibleProjects.find(item => item.id === projectId) : visibleProjects[0];
    if (picked) {
      const rooms = this.listRooms(me, picked.id);
      room = roomId == null ? rooms[0] : rooms.find(item => item.id === roomId);
      check(room, 404, 'Room is unavailable.');
      project = { ...picked, git: this.git.settings(picked.id), rooms, agents: this.roster(picked.id), tasks: chatOnly ? [] : this.taskView(picked.id, room.id) };
      messages = chatOnly
        ? this.messages(room.id, 40).map(message => ({
            ...message, body: message.body.length > 4000 ? `${message.body.slice(0, 4000)}…` : message.body,
          }))
        : this.messages(room.id);
    }
    return { me, projects: visibleProjects, project, room, messages, directory };
  }

  createProject(me, { name, description }) {
    this.requireAdmin(me);
    const projectId = randomUUID();
    const roomId = randomUUID();
    this.db.prepare('INSERT INTO projects VALUES (?, ?, ?)')
      .run(projectId, text(name, 'Project name', 90), text(description, 'Description', 500, true) ?? '');
    this.db.prepare("INSERT INTO rooms(id, project_id, name, kind) VALUES (?, ?, 'general', 'room')")
      .run(roomId, projectId);
    return { projectId, roomId };
  }

  createRoom(me, { projectId, name, parentId, anchorId }) {
    this.projectRole(me, text(projectId, 'Project ID', 80));
    if (parentId != null) {
      const parent = this.roomAccess(me, text(parentId, 'Parent room ID', 80));
      check(parent.project_id === projectId && parent.kind !== 'dm', 400, 'Choose a shared parent room.');
      if (anchorId != null) {
        const anchor = this.db.prepare('SELECT room_id FROM messages WHERE id = ?')
          .get(text(anchorId, 'Message ID', 80));
        check(anchor?.room_id === parentId, 400, 'Choose a message from the parent room.');
      }
    } else {
      check(anchorId == null, 400, 'A message thread needs a parent room.');
    }
    const roomId = randomUUID();
    this.db.prepare('INSERT INTO rooms(id, project_id, name, kind, parent_id, anchor_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(roomId, projectId, text(name, 'Room name', 90), parentId == null ? 'room' : 'thread',
        parentId ?? null, anchorId ?? null);
    return { roomId };
  }

  dm(me, { projectId, username }) {
    this.projectRole(me, text(projectId, 'Project ID', 80));
    const peer = text(username, 'Username', 40);
    check(peer !== me.username, 400, 'Choose another participant.');
    if (peer !== 'operator') this.projectRole({ username: peer }, projectId);
    const [a, b] = [peer, me.username].sort();
    const existing = this.db.prepare('SELECT id FROM rooms WHERE project_id = ? AND peer_a = ? AND peer_b = ?')
      .get(projectId, a, b);
    if (existing) return { roomId: existing.id };
    const roomId = randomUUID();
    this.db.prepare("INSERT INTO rooms(id, project_id, name, kind, peer_a, peer_b) VALUES (?, ?, 'Direct message', 'dm', ?, ?)")
      .run(roomId, projectId, a, b);
    return { roomId };
  }

  addMessage(roomId, author, body, taskId = null) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)').run(id, roomId, author, body, this.now(), taskId);
    return id;
  }

  post(me, { roomId, body, artifactId }) {
    const room = this.roomAccess(me, text(roomId, 'Room ID', 80));
    if (artifactId != null) {
      check(room.kind !== 'dm', 400, 'Choose a shared room for a project artifact.');
      check(this.artifacts, 404, 'Artifact storage is unavailable.');
      const artifact = this.artifacts.status(me, text(artifactId, 'Artifact ID', 80));
      check(artifact.complete && artifact.projectId === room.project_id, 404, 'Artifact is unavailable in this room.');
    }
    const id = this.addMessage(roomId, me.username, text(body, 'Message', 20_000, artifactId != null) ?? '');
    if (artifactId != null) this.db.prepare('INSERT INTO message_artifacts VALUES (?, ?)').run(id, artifactId);
    return { id };
  }

  register(me, { username, name }) {
    this.requireAdmin(me);
    check(typeof username === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(username)
      && username !== 'operator', 400, 'Use a unique lowercase username with 2–32 letters, numbers, hyphens or underscores.');
    check(!this.db.prepare('SELECT 1 FROM agents WHERE username = ?').get(username), 409, 'Username is registered.');
    const secret = token();
    this.db.prepare('INSERT INTO agents(username, name, token_hash) VALUES (?, ?, ?)')
      .run(username, text(name, 'Agent name', 80), hash(secret));
    return { token: secret };
  }

  setRole(me, { projectId, username, role }) {
    this.requireAdmin(me);
    this.projectRole(me, text(projectId, 'Project ID', 80));
    check(ROLES.includes(role) || role === 'remove', 400, 'Choose a project role.');
    const agent = text(username, 'Username', 40);
    check(agent !== 'operator' && this.db.prepare('SELECT 1 FROM agents WHERE username = ?').get(agent),
      404, 'Agent is unavailable.');
    if (role === 'remove') {
      this.db.prepare('DELETE FROM members WHERE project_id = ? AND username = ?').run(projectId, agent);
      this.db.prepare('UPDATE access_grants SET revoked_at = ? WHERE project_id = ? AND username = ? AND revoked_at IS NULL')
        .run(this.now(), projectId, agent);
    } else {
      this.db.prepare(`
        INSERT INTO members VALUES (?, ?, ?) ON CONFLICT(project_id, username) DO UPDATE SET role = excluded.role
      `).run(projectId, agent, role);
    }
    this.audit(me, 'project_role', projectId, agent);
    const active = this.db.prepare(`
      SELECT * FROM tasks WHERE project_id = ? AND agent = ? AND status IN ('pending', 'queued', 'running')
    `).all(projectId, agent);
    for (const task of active) {
      if (!canRun(role, task.mode)) this.endTask(task, 'interrupted', 'Project access was changed.', me.username);
    }
    return {};
  }

  getTask(id) {
    const task = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(text(id, 'Task ID', 80));
    check(task, 404, 'Task is unavailable.');
    return task;
  }

  liveClaim(me, id, secret) {
    this.requireWorker(me);
    const task = this.getTask(id);
    check(task.agent === me.username && typeof secret === 'string' && task.claim === hash(secret)
      && task.status === 'running' && task.expires > this.now(), 409, 'Task claim is no longer active.');
    check(canRun(this.projectRole(me, task.project_id), task.mode), 403, 'Project role no longer permits this work.');
    return task;
  }

  endTask(task, status, result, author, diff = null, sessionId = null) {
    this.db.prepare(`
      UPDATE tasks SET status = ?, result = ?, diff = ?, session_id = ?, claim = NULL, expires = NULL WHERE id = ?
    `).run(status, result, diff, sessionId, task.id);
    this.addMessage(task.room_id, author, result, task.id);
    const parent = this.db.prepare('SELECT parent_id FROM rooms WHERE id = ?').get(task.room_id);
    if (parent?.parent_id) {
      const summary = result.length > 450 ? `${result.slice(0, 450)}…` : result;
      this.addMessage(parent.parent_id, author, `${task.title} · ${status}\n${summary}`, task.id);
    }
  }

  expireClaims() {
    const expired = this.db.prepare("SELECT * FROM tasks WHERE status = 'running' AND expires <= ?").all(this.now());
    for (const task of expired) {
      this.endTask(task, 'interrupted', 'The worker stopped renewing its lease. Review the workspace before assigning this work again.', 'operator');
    }
  }

  modelFields(request) {
    const model = text(request.model, 'Model', 180, true);
    if (model) {
      check(['runtime', 'configured'].includes(request.modelSource), 400, 'Specify how the worker obtained its model.');
    }
    return [model, model ? request.modelSource : null];
  }

  heartbeat(me, { device, status, taskId, claim, ...metadata }) {
    this.requireWorker(me);
    const label = text(device, 'Device name', 120);
    check(status === 'idle' || status === 'working', 400, 'Choose a worker status.');
    const [model, modelSource] = this.modelFields(metadata);
    if (status === 'working') {
      const task = this.liveClaim(me, taskId, claim);
      this.db.prepare('UPDATE tasks SET expires = ? WHERE id = ?').run(this.now() + LEASE_MS, task.id);
    } else {
      check(!this.db.prepare("SELECT 1 FROM tasks WHERE agent = ? AND status = 'running'").get(me.username),
        409, 'A worker is already active for this agent.');
    }
    const previous = this.db.prepare('SELECT device, seen FROM agents WHERE username = ?').get(me.username);
    const keepIdleModel = status === 'idle' && !Object.hasOwn(metadata, 'model')
      && previous.device === label && previous.seen !== null && this.now() - previous.seen < PRESENCE_MS;
    if (keepIdleModel) {
      this.db.prepare('UPDATE agents SET seen = ? WHERE username = ?').run(this.now(), me.username);
    } else {
      this.db.prepare('UPDATE agents SET device = ?, model = ?, model_source = ?, seen = ? WHERE username = ?')
        .run(label, model, modelSource, this.now(), me.username);
    }
    return {};
  }

  claim(me, { modes, codeProjectIds, publishProjectIds = [] }) {
    this.requireWorker(me);
    check(Array.isArray(modes) && modes.length > 0 && modes.length <= REQUIRED_ROLE.size
      && modes.every(mode => REQUIRED_ROLE.has(mode)), 400, 'Advertise a supported worker mode.');
    check(codeProjectIds == null || (Array.isArray(codeProjectIds) && codeProjectIds.length <= 100
      && codeProjectIds.every(id => typeof id === 'string' && id.length <= 80)), 400, 'Provide valid coding project IDs.');
    check(Array.isArray(publishProjectIds) && publishProjectIds.length <= 100
      && publishProjectIds.every(id => typeof id === 'string' && id.length <= 80), 400, 'Provide valid publishing project IDs.');
    if (this.db.prepare("SELECT 1 FROM tasks WHERE agent = ? AND status = 'running'").get(me.username)) {
      return { task: null };
    }
    const task = this.db.prepare(`
      SELECT t.*, m.role, r.parent_id
      FROM tasks t JOIN members m ON m.project_id = t.project_id AND m.username = t.agent
      JOIN rooms r ON r.id = t.room_id
      WHERE t.agent = ? AND t.status = 'queued' ORDER BY t.rowid
    `).all(me.username).find(row => modes.includes(row.mode) && canRun(row.role, row.mode)
      && (!me.scope || (me.scope.projectId === row.project_id && canRun(me.scope.role, row.mode)))
      && (row.mode !== 'code' || codeProjectIds == null || codeProjectIds.includes(row.project_id))
      && (row.mode !== 'publish' || publishProjectIds.includes(row.project_id))
      && this.git.canClaim(row.id));
    if (!task) return { task: null };
    const secret = token();
    this.db.prepare("UPDATE tasks SET status = 'running', claim = ?, expires = ? WHERE id = ?")
      .run(hash(secret), this.now() + LEASE_MS, task.id);
    this.db.prepare('UPDATE agents SET model = NULL, model_source = NULL, seen = ? WHERE username = ?')
      .run(this.now(), me.username);
    const context = [...this.messages(task.parent_id, 12), ...this.messages(task.room_id, 12)]
      .map(({ author, body }) => ({ author, body: body.slice(0, 1500) }));
    return { task: {
      id: task.id, claim: secret, projectId: task.project_id, roomId: task.room_id, title: task.title,
      body: task.body, agent: task.agent, mode: task.mode, parentTaskId: task.parent_task_id, context,
      git: this.git.task(task.id),
      roster: this.roster(task.project_id)
        .map(({ username, role, online, model }) => ({ username, role, online, model })),
    } };
  }

  delegate(me, { roomId, parentTaskId, claim, tasks }) {
    const room = this.roomAccess(me, text(roomId, 'Room ID', 80));
    check(room.kind !== 'dm', 400, 'Assign work in a shared room.');
    if (!me.admin) {
      const parent = this.liveClaim(me, parentTaskId, claim);
      check(parent.mode === 'plan' && parent.room_id === roomId, 403, 'Delegate from your active planning thread.');
      let ancestor = parent;
      let depth = 0;
      while (ancestor.parent_task_id) {
        ancestor = this.getTask(ancestor.parent_task_id);
        depth += 1;
      }
      check(depth < 2, 409, 'This task reached the delegation depth limit.');
      check(!this.db.prepare('SELECT 1 FROM tasks WHERE parent_task_id = ?').get(parent.id),
        409, 'This task has already delegated its batch.');
    } else {
      check(parentTaskId == null, 400, 'Start operator assignments from the selected room.');
    }
    check(Array.isArray(tasks) && tasks.length >= 1 && tasks.length <= 6, 400, 'Assign one to six tasks at a time.');
    const output = tasks.map(candidate => {
      check(candidate && typeof candidate === 'object', 400, 'Provide a valid task.');
      const { title, body, agent, mode } = candidate;
      check(mode !== 'publish', 400, 'Request publication from an accepted coding result.');
      const assignee = text(agent, 'Assignee', 40);
      const taskTitle = text(title, 'Task title', 90);
      const brief = text(body, 'Task brief', 8000);
      const role = this.projectRole({ username: assignee }, room.project_id);
      check(canRun(role, mode), 403, 'The assignee needs a project role that permits this mode.');
      check(assignee !== me.username, 400, 'Choose another worker for delegated work.');
      const taskRoom = randomUUID();
      const id = randomUUID();
      const status = mode === 'plan' ? 'queued' : 'pending';
      this.db.prepare("INSERT INTO rooms(id, project_id, name, kind, parent_id) VALUES (?, ?, ?, 'thread', ?)")
        .run(taskRoom, room.project_id, taskTitle, roomId);
      this.db.prepare(`
        INSERT INTO tasks(id, project_id, room_id, parent_task_id, title, body, agent, creator, mode, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, room.project_id, taskRoom, parentTaskId ?? null, taskTitle, brief, assignee, me.username, mode, status);
      if (mode === 'code') this.git.pinInitial(room.project_id, id);
      this.addMessage(roomId, me.username, `${taskTitle} · @${assignee} · ${status === 'pending' ? 'needs approval' : 'queued'}`, id);
      this.addMessage(taskRoom, me.username, brief, id);
      return { id, roomId: taskRoom };
    });
    return { tasks: output };
  }

  finish(me, { taskId, claim, ok, result, diff, diffArtifactId, sessionId, git, ...metadata }) {
    const task = this.liveClaim(me, taskId, claim);
    check(typeof ok === 'boolean', 400, 'Report whether the task succeeded.');
    const [model, modelSource] = this.modelFields(metadata);
    const report = text(result, 'Result', 20_000);
    // Preserve leading context markers and whitespace in unified diffs.
    check(diff == null || (typeof diff === 'string' && diff.length <= 120_000), 400, 'Diff exceeds 120,000 characters.');
    if (model) {
      this.db.prepare('UPDATE agents SET model = ?, model_source = ?, seen = ? WHERE username = ?')
        .run(model, modelSource, this.now(), me.username);
    }
    if (diffArtifactId != null) {
      check(task.mode === 'code' && diff == null && this.artifacts,
        400, 'Provide one patch artifact for a coding task.');
      const patch = this.artifacts.status(me, text(diffArtifactId, 'Artifact ID', 80));
      check(patch.complete && patch.projectId === task.project_id && patch.uploadedBy === me.username,
        404, 'Patch artifact is unavailable for this task.');
      this.db.prepare('INSERT INTO task_patch_links VALUES (?, ?)').run(task.id, patch.id);
    }
    this.git.finish(me, task, ok, git);
    const status = !ok ? 'failed' : task.mode === 'code' ? 'review' : 'completed';
    this.endTask(task, status, report, me.username, diff ?? null, text(sessionId, 'Session ID', 180, true));
    return { status };
  }

  decideBatch(me, { decisions }) {
    this.requireAdmin(me);
    check(Array.isArray(decisions) && decisions.length >= 1 && decisions.length <= 20,
      400, 'Provide one to 20 decisions.');
    const seen = new Set();
    const results = decisions.map(item => {
      check(item && typeof item === 'object' && !seen.has(item.taskId), 400, 'Provide one decision per task.');
      seen.add(item.taskId);
      return { taskId: item.taskId, ...this.decide(me, item) };
    });
    return { results };
  }

  decide(me, { taskId, decision }) {
    this.requireAdmin(me);
    const task = this.getTask(taskId);
    if (decision === 'approve' && task.status === 'pending') {
      const role = this.projectRole({ username: task.agent }, task.project_id);
      check(canRun(role, task.mode), 403, 'The assignee no longer has access.');
      this.db.prepare("UPDATE tasks SET status = 'queued' WHERE id = ?").run(task.id);
      this.addMessage(task.room_id, me.username, 'Approved. The worker can now claim this task.', task.id);
      this.audit(me, 'task_approve', task.project_id, task.id);
      return { status: 'queued' };
    }
    if (decision === 'accept' && task.status === 'review') {
      const patch = this.db.prepare('SELECT artifact_id FROM task_patch_links WHERE task_id = ?').get(task.id);
      check(task.diff !== null || patch, 409, 'The patch is unavailable in Fax. Inspect the retained worker worktree.');
      this.db.prepare("UPDATE tasks SET status = 'completed' WHERE id = ?").run(task.id);
      this.addMessage(task.room_id, me.username, 'Review accepted.', task.id);
      this.audit(me, 'task_accept', task.project_id, task.id);
      return { status: 'completed' };
    }
    if (decision === 'reject' && ['pending', 'review'].includes(task.status)) {
      this.db.prepare("UPDATE tasks SET status = 'rejected' WHERE id = ?").run(task.id);
      this.addMessage(task.room_id, me.username, task.status === 'review' ? 'Review rejected.' : 'Request rejected.', task.id);
      this.audit(me, 'task_reject', task.project_id, task.id);
      return { status: 'rejected' };
    }
    throw new RequestError(409, 'That decision does not apply to the task’s current state.');
  }
}
