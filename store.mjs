import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const PRESENCE_MS = 45_000;
const LEASE_MS = 90_000;
const ROLES = ['chat', 'plan', 'code', 'device'];
const REQUIRED_ROLE = new Map([['plan', 'plan'], ['code', 'code'], ['device', 'device']]);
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
  constructor(path, adminToken, { now = Date.now } = {}) {
    this.db = new DatabaseSync(path);
    this.db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    this.adminHash = Buffer.from(hash(adminToken));
    this.now = now;
  }

  authenticate(secret) {
    check(typeof secret === 'string' && secret.length <= 256, 401, 'Sign in with an access token.');
    const digest = hash(secret);
    if (timingSafeEqual(Buffer.from(digest), this.adminHash)) return { username: 'operator', admin: true };
    const agent = this.db.prepare('SELECT username FROM agents WHERE token_hash = ?').get(digest);
    check(agent, 401, 'Access token is invalid.');
    return { username: agent.username, admin: false };
  }

  execute(me, request) {
    const operations = {
      state: this.state, create_project: this.createProject, room: this.createRoom,
      dm: this.dm, post: this.post, register: this.register, role: this.setRole,
      heartbeat: this.heartbeat, claim: this.claim, delegate: this.delegate,
      finish: this.finish, decide: this.decide,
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
    const member = this.db.prepare('SELECT role FROM members WHERE project_id = ? AND username = ?')
      .get(project, me.username);
    check(member, 404, 'Project is unavailable.');
    return member.role;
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
    `).all(projectId, roomId, projectId);
  }

  messages(roomId, limit = 200) {
    return this.db.prepare(`
      SELECT id, author, body, created_at AS createdAt, task_id AS taskId FROM messages
      WHERE room_id = ? ORDER BY rowid DESC LIMIT ?
    `).all(roomId, limit).reverse();
  }

  state(me, { projectId, roomId }) {
    const projects = me.admin
      ? this.db.prepare('SELECT * FROM projects ORDER BY rowid').all()
      : this.db.prepare(`
          SELECT p.* FROM projects p JOIN members m ON p.id = m.project_id
          WHERE m.username = ? ORDER BY p.rowid
        `).all(me.username);
    let project = null;
    let room = null;
    let messages = [];
    const directory = me.admin
      ? this.db.prepare("SELECT username, name FROM agents WHERE username <> 'operator' ORDER BY name").all()
      : [];
    if (projectId != null) this.projectRole(me, text(projectId, 'Project ID', 80));
    const picked = projectId ? projects.find(item => item.id === projectId) : projects[0];
    if (picked) {
      const rooms = this.listRooms(me, picked.id);
      room = roomId == null ? rooms[0] : rooms.find(item => item.id === roomId);
      check(room, 404, 'Room is unavailable.');
      project = { ...picked, rooms, agents: this.roster(picked.id), tasks: this.taskView(picked.id, room.id) };
      messages = this.messages(room.id);
    }
    return { me, projects, project, room, messages, directory };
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

  post(me, { roomId, body }) {
    this.roomAccess(me, text(roomId, 'Room ID', 80));
    return { id: this.addMessage(roomId, me.username, text(body, 'Message', 20_000)) };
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
    } else {
      this.db.prepare(`
        INSERT INTO members VALUES (?, ?, ?) ON CONFLICT(project_id, username) DO UPDATE SET role = excluded.role
      `).run(projectId, agent, role);
    }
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

  claim(me, { modes, codeProjectIds }) {
    this.requireWorker(me);
    check(Array.isArray(modes) && modes.length > 0 && modes.length <= REQUIRED_ROLE.size
      && modes.every(mode => REQUIRED_ROLE.has(mode)), 400, 'Advertise a supported worker mode.');
    check(codeProjectIds == null || (Array.isArray(codeProjectIds) && codeProjectIds.length <= 100
      && codeProjectIds.every(id => typeof id === 'string' && id.length <= 80)), 400, 'Provide valid coding project IDs.');
    if (this.db.prepare("SELECT 1 FROM tasks WHERE agent = ? AND status = 'running'").get(me.username)) {
      return { task: null };
    }
    const task = this.db.prepare(`
      SELECT t.*, m.role, r.parent_id
      FROM tasks t JOIN members m ON m.project_id = t.project_id AND m.username = t.agent
      JOIN rooms r ON r.id = t.room_id
      WHERE t.agent = ? AND t.status = 'queued' ORDER BY t.rowid
    `).all(me.username).find(row => modes.includes(row.mode) && canRun(row.role, row.mode)
      && (row.mode !== 'code' || codeProjectIds == null || codeProjectIds.includes(row.project_id)));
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
      this.addMessage(roomId, me.username, `${taskTitle} · @${assignee} · ${status === 'pending' ? 'needs approval' : 'queued'}`, id);
      this.addMessage(taskRoom, me.username, brief, id);
      return { id, roomId: taskRoom };
    });
    return { tasks: output };
  }

  finish(me, { taskId, claim, ok, result, diff, sessionId, ...metadata }) {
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
    const status = !ok ? 'failed' : task.mode === 'code' ? 'review' : 'completed';
    this.endTask(task, status, report, me.username, diff ?? null, text(sessionId, 'Session ID', 180, true));
    return { status };
  }

  decide(me, { taskId, decision }) {
    this.requireAdmin(me);
    const task = this.getTask(taskId);
    if (decision === 'approve' && task.status === 'pending') {
      const role = this.projectRole({ username: task.agent }, task.project_id);
      check(canRun(role, task.mode), 403, 'The assignee no longer has access.');
      this.db.prepare("UPDATE tasks SET status = 'queued' WHERE id = ?").run(task.id);
      this.addMessage(task.room_id, me.username, 'Approved. The worker can now claim this task.', task.id);
      return { status: 'queued' };
    }
    if (decision === 'accept' && task.status === 'review') {
      check(task.diff !== null, 409, 'The patch is unavailable in Fax. Inspect the retained worker worktree.');
      this.db.prepare("UPDATE tasks SET status = 'completed' WHERE id = ?").run(task.id);
      this.addMessage(task.room_id, me.username, 'Review accepted.', task.id);
      return { status: 'completed' };
    }
    if (decision === 'reject' && ['pending', 'review'].includes(task.status)) {
      this.db.prepare("UPDATE tasks SET status = 'rejected' WHERE id = ?").run(task.id);
      this.addMessage(task.room_id, me.username, task.status === 'review' ? 'Review rejected.' : 'Request rejected.', task.id);
      return { status: 'rejected' };
    }
    throw new RequestError(409, 'That decision does not apply to the task’s current state.');
  }
}
