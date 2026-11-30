import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const X17_TTL = 45_000;
const IMAGE_TTL = 120_000;
const X17_QUEUE_LIMIT = 40;
const IMAGE_QUEUE_LIMIT = 40;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS fax_x17_grants (
    project_id TEXT NOT NULL REFERENCES projects(id),
    username TEXT NOT NULL REFERENCES agents(username),
    PRIMARY KEY (project_id, username),
    FOREIGN KEY (project_id, username) REFERENCES members(project_id, username) ON DELETE CASCADE
  );
  CREATE TRIGGER IF NOT EXISTS fax_x17_revoke_on_role_change
    AFTER UPDATE OF role ON members WHEN NEW.role <> 'device'
    BEGIN
      DELETE FROM fax_x17_grants WHERE project_id = NEW.project_id AND username = NEW.username;
    END;
  CREATE TABLE IF NOT EXISTS fax_x17_requests (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    owner TEXT NOT NULL REFERENCES agents(username),
    purpose TEXT NOT NULL,
    build_id TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'active', 'reconcile', 'released', 'cancelled', 'resolved')),
    created_at INTEGER NOT NULL,
    claimed_at INTEGER,
    deadline_at INTEGER,
    expires_at INTEGER,
    updated_at INTEGER NOT NULL,
    claim_hash TEXT,
    note TEXT,
    reconciliation TEXT,
    reconciled_by TEXT REFERENCES agents(username)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS fax_x17_exclusive
    ON fax_x17_requests((1)) WHERE status IN ('active', 'reconcile');
  CREATE INDEX IF NOT EXISTS fax_x17_status ON fax_x17_requests(status);
  CREATE TABLE IF NOT EXISTS fax_x17_sessions (
    lease_id TEXT PRIMARY KEY REFERENCES fax_x17_requests(id),
    session TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS fax_image_heads (
    project_id TEXT NOT NULL REFERENCES projects(id),
    repo TEXT NOT NULL,
    ref TEXT NOT NULL,
    head TEXT,
    observed_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, repo, ref)
  );
  CREATE TABLE IF NOT EXISTS fax_image_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    manifest TEXT NOT NULL,
    digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'passed', 'failed', 'interrupted', 'cancelled')),
    owner TEXT REFERENCES agents(username),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    claim_hash TEXT,
    results TEXT,
    note TEXT
  );
  CREATE TABLE IF NOT EXISTS fax_image_artifacts (
    run_id TEXT NOT NULL REFERENCES fax_image_runs(id),
    kind TEXT NOT NULL CHECK (kind IN ('receipt', 'log', 'bootImage')),
    artifact_id TEXT NOT NULL,
    PRIMARY KEY (run_id, kind)
  );
  CREATE TABLE IF NOT EXISTS fax_x17_boot_proofs (
    lease_id TEXT PRIMARY KEY REFERENCES fax_x17_requests(id),
    run_id TEXT NOT NULL REFERENCES fax_image_runs(id),
    image_sha256 TEXT NOT NULL,
    image_bytes INTEGER NOT NULL,
    observed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS fax_x17_boot_run ON fax_x17_boot_proofs(run_id, observed_at);
  CREATE TABLE IF NOT EXISTS fax_x17_log_evidence (
    lease_id TEXT NOT NULL REFERENCES fax_x17_requests(id),
    run_id TEXT NOT NULL REFERENCES fax_image_runs(id),
    stream_id TEXT NOT NULL REFERENCES serial_streams(id),
    first_record INTEGER NOT NULL,
    end_record INTEGER NOT NULL,
    PRIMARY KEY (lease_id, stream_id, first_record, end_record)
  );
  CREATE INDEX IF NOT EXISTS fax_x17_log_run ON fax_x17_log_evidence(run_id);
  CREATE INDEX IF NOT EXISTS fax_image_queue ON fax_image_runs(project_id, status);
  CREATE UNIQUE INDEX IF NOT EXISTS fax_image_queued_manifest
    ON fax_image_runs(project_id, digest) WHERE status IN ('queued', 'running');
  CREATE UNIQUE INDEX IF NOT EXISTS fax_image_owner
    ON fax_image_runs(owner) WHERE status = 'running';
`;

const digestOf = value => createHash('sha256').update(value).digest('hex');
const newClaim = () => randomBytes(32).toString('base64url');
const sourceKey = ({ repo, ref }) => `${repo}:${ref}`;

// The same eligibility rule applies to queue capacity, ordering, and claims.
const CURRENT_IMAGE = `NOT EXISTS (
  WITH sources (repo, ref, head) AS (
    SELECT entry.value ->> '$.repo', entry.value ->> '$.ref', entry.value ->> '$.head'
    FROM json_each(run.manifest, '$.entries') AS entry
    UNION ALL
    SELECT run.manifest ->> '$.baseSource.repo', run.manifest ->> '$.baseSource.ref', run.manifest ->> '$.baseHead'
    WHERE json_type(run.manifest, '$.baseSource') = 'object'
  )
  SELECT 1 FROM sources AS source LEFT JOIN fax_image_heads AS observed
    ON observed.project_id = run.project_id AND observed.repo = source.repo AND observed.ref = source.ref
  WHERE observed.head IS NOT source.head
)`;

function claimant(secret, hash) {
  return typeof secret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(secret)
    && typeof hash === 'string'
    && timingSafeEqual(Buffer.from(digestOf(secret)), Buffer.from(hash));
}

export class Operations {
  constructor(store, RequestError) {
    this.store = store;
    this.db = store.db;
    this.now = store.now;
    this.RequestError = RequestError;
    this.db.exec(SCHEMA);
  }

  check(ok, status, message) {
    if (!ok) throw new this.RequestError(status, message);
  }

  text(value, label, max, optional = false) {
    if (optional && value == null) return null;
    this.check(typeof value === 'string' && value.length <= max, 400, `Use up to ${max} characters for ${label}.`);
    const normalized = value.trim();
    if (optional && !normalized) return null;
    this.check(normalized, 400, `Provide ${label}.`);
    return normalized;
  }

  identity(projectId) {
    const project = this.text(projectId, 'a project ID', 80);
    this.check(project === projectId, 400, 'Use an exact project ID.');
    return project;
  }

  execute(me, request) {
    const operations = {
      state: this.state,
      x17_grant: this.grant,
      x17_request: this.requestX17,
      x17_claim: this.claimX17,
      x17_renew: this.renewX17,
      x17_bind: this.bindX17Session,
      x17_release: this.releaseX17,
      x17_boot: this.recordX17Boot,
      x17_log: this.linkX17Log,
      x17_interrupt: this.interruptX17,
      x17_cancel: this.cancelX17,
      x17_reconcile: this.reconcileX17,
      image_head: this.updateHead,
      image_run: this.getImageRun,
      image_enqueue: this.enqueueImage,
      image_claim: this.claimImage,
      image_renew: this.renewImage,
      image_finish: this.finishImage,
      image_fail: this.failImage,
      image_cancel: this.cancelImage,
    };
    this.check(typeof request.op === 'string' && Object.hasOwn(operations, request.op),
      400, 'Unknown operations action.');
    const projectId = this.identity(request.projectId);
    this.store.projectRole(me, projectId);
    this.expire();
    return operations[request.op].call(this, me, projectId, request);
  }

  x17Grant(projectId, username) {
    return this.db.prepare(`
      SELECT 1 FROM fax_x17_grants g
      JOIN members m ON m.project_id = g.project_id AND m.username = g.username
      WHERE g.project_id = ? AND g.username = ? AND m.role = 'device'
    `).get(projectId, username);
  }

  requireX17(me, projectId) {
    this.check(me.admin || (this.store.projectRole(me, projectId) === 'device'
      && this.x17Grant(projectId, me.username)), 403, 'This worker needs a project x17 grant.');
  }

  requireImageWorker(me, projectId) {
    const role = this.store.projectRole(me, projectId);
    this.check(me.admin || ['code', 'device'].includes(role), 403, 'This worker needs a coding role.');
  }

  expire() {
    const now = this.now();
    // Ambiguity owns the singleton slot until an operator records reconciliation.
    this.db.prepare(`
      UPDATE fax_x17_requests
      SET status = 'reconcile', claim_hash = NULL, expires_at = NULL, updated_at = ?,
          note = CASE WHEN expires_at <= ? THEN 'Fax lease expired before release.'
                      ELSE 'The holder lost x17 access during the window.' END
      WHERE status = 'active' AND (expires_at <= ? OR (owner <> 'operator' AND NOT EXISTS (
        SELECT 1 FROM fax_x17_grants g JOIN members m USING(project_id, username)
        WHERE g.project_id = fax_x17_requests.project_id
          AND g.username = fax_x17_requests.owner AND m.role = 'device'
      )))
    `).run(now, now, now);
    this.db.prepare(`
      UPDATE fax_x17_requests
      SET status = 'cancelled', updated_at = ?, note = 'The requester no longer has x17 access.'
      WHERE status = 'queued' AND owner <> 'operator' AND NOT EXISTS (
        SELECT 1 FROM fax_x17_grants g JOIN members m USING(project_id, username)
        WHERE g.project_id = fax_x17_requests.project_id
          AND g.username = fax_x17_requests.owner AND m.role = 'device'
      )
    `).run(now);
    this.db.prepare(`
      UPDATE fax_image_runs
      SET status = 'interrupted', claim_hash = NULL, expires_at = NULL, updated_at = ?,
          note = CASE WHEN expires_at <= ? THEN 'Image worker lease expired.'
                      ELSE 'The worker lost its coding role.' END
      WHERE status = 'running' AND (expires_at <= ? OR (owner <> 'operator' AND NOT EXISTS (
        SELECT 1 FROM members m WHERE m.project_id = fax_image_runs.project_id
          AND m.username = fax_image_runs.owner AND m.role IN ('code', 'device')
      )))
    `).run(now, now, now);
  }

  state(me, projectId) {
    const grants = this.db.prepare(`
      SELECT username FROM fax_x17_grants WHERE project_id = ? AND (? = 1 OR username = ?) ORDER BY username
    `).all(projectId, Number(me.admin), me.username).map(row => row.username);
    const requests = this.db.prepare(`
      SELECT id, owner, purpose, build_id AS buildId, duration_minutes AS durationMinutes, status,
        created_at AS createdAt, claimed_at AS claimedAt, deadline_at AS deadlineAt, expires_at AS expiresAt,
        updated_at AS updatedAt, note, reconciliation, reconciled_by AS reconciledBy
      FROM fax_x17_requests WHERE project_id = ?
      ORDER BY CASE status WHEN 'reconcile' THEN 0 WHEN 'active' THEN 1 WHEN 'queued' THEN 2 ELSE 3 END,
        CASE WHEN status = 'queued' THEN rowid END, rowid DESC LIMIT 80
    `).all(projectId);
    const blocking = this.db.prepare("SELECT project_id FROM fax_x17_requests WHERE status IN ('active', 'reconcile')").get();
    const heads = this.imageHeads(projectId);
    const currentHeads = new Map(heads.map(entry => [sourceKey(entry), entry.head]));
    const runs = this.db.prepare(`
      SELECT run.rowid AS queue_sequence, run.*,
        CASE WHEN run.status = 'queued' THEN ${CURRENT_IMAGE} ELSE 0 END AS claimable
      FROM fax_image_runs AS run WHERE run.project_id = ?
      ORDER BY CASE WHEN status = 'running' THEN 0 WHEN claimable THEN 1 ELSE 2 END,
        CASE WHEN claimable THEN run.rowid END, run.rowid DESC LIMIT 80
    `).all(projectId).map(row => ({ ...this.describeImage(row, currentHeads), sequence: row.queue_sequence }));
    return {
      x17: { grants, requests, blocked: Boolean(blocking), blockedElsewhere: Boolean(blocking && blocking.project_id !== projectId) },
      images: { heads, runs, supportsTrackedBase: true },
    };
  }

  grant(me, projectId, { username, allowed }) {
    this.store.requireAdmin(me);
    const worker = this.text(username, 'a username', 32);
    this.check(typeof allowed === 'boolean' && worker !== 'operator', 400, 'Send a worker and whether access is allowed.');
    if (allowed) {
      const role = this.store.projectRole({ username: worker }, projectId);
      this.check(role === 'device', 403, 'Give the worker the project device role first.');
      this.db.prepare('INSERT OR IGNORE INTO fax_x17_grants VALUES (?, ?)').run(projectId, worker);
    } else {
      this.db.prepare('DELETE FROM fax_x17_grants WHERE project_id = ? AND username = ?').run(projectId, worker);
      this.expire();
    }
    return { allowed };
  }

  requestX17(me, projectId, { purpose, buildId, durationMinutes }) {
    this.requireX17(me, projectId);
    const description = this.text(purpose, 'the test window purpose', 500);
    const build = this.text(buildId, 'a build ID', 150);
    this.check(Number.isInteger(durationMinutes) && durationMinutes >= 1 && durationMinutes <= 240,
      400, 'Set a test window of 1 to 240 minutes.');
    const queued = this.db.prepare("SELECT count(*) AS count FROM fax_x17_requests WHERE status = 'queued'").get();
    this.check(queued.count < X17_QUEUE_LIMIT, 409, 'The x17 queue is full.');
    const id = randomUUID();
    const now = this.now();
    this.db.prepare(`
      INSERT INTO fax_x17_requests(id,project_id,owner,purpose,build_id,duration_minutes,status,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'queued',?,?)
    `).run(id, projectId, me.username, description, build, durationMinutes, now, now);
    return { id, status: 'queued' };
  }

  claimX17(me, projectId) {
    this.requireX17(me, projectId);
    const blocking = this.db.prepare("SELECT 1 FROM fax_x17_requests WHERE status IN ('active', 'reconcile')").get();
    const next = this.db.prepare("SELECT * FROM fax_x17_requests WHERE status = 'queued' ORDER BY rowid LIMIT 1").get();
    if (blocking || next?.project_id !== projectId || next.owner !== me.username) return { lease: null };
    const now = this.now();
    const deadlineAt = now + next.duration_minutes * 60_000;
    const expiresAt = Math.min(now + X17_TTL, deadlineAt);
    const claim = newClaim();
    this.db.prepare(`
      UPDATE fax_x17_requests SET status = 'active', claimed_at = ?, deadline_at = ?, expires_at = ?,
        updated_at = ?, claim_hash = ? WHERE id = ?
    `).run(now, deadlineAt, expiresAt, now, digestOf(claim), next.id);
    return { lease: {
      id: next.id, projectId, owner: next.owner, purpose: next.purpose, buildId: next.build_id,
      durationMinutes: next.duration_minutes, claimedAt: now, expiresAt, deadlineAt, claim,
    } };
  }

  x17Request(projectId, id) {
    const row = this.db.prepare('SELECT * FROM fax_x17_requests WHERE project_id = ? AND id = ?')
      .get(projectId, this.text(id, 'a request ID', 80));
    this.check(row, 404, 'The x17 request is unavailable.');
    return row;
  }

  liveX17(me, row, claim) {
    this.requireX17(me, row.project_id);
    this.check(row.status === 'active' && row.owner === me.username && row.expires_at > this.now()
      && claimant(claim, row.claim_hash), 409, 'The x17 claim is no longer active.');
  }

  renewX17(me, projectId, { id, claim }) {
    const row = this.x17Request(projectId, id);
    this.liveX17(me, row, claim);
    const now = this.now();
    const expiresAt = Math.min(now + X17_TTL, row.deadline_at);
    this.db.prepare('UPDATE fax_x17_requests SET expires_at = ?, updated_at = ? WHERE id = ?').run(expiresAt, now, row.id);
    const imageRun = this.db.prepare('SELECT 1 FROM fax_image_runs WHERE id = ? AND project_id = ?').get(row.build_id, projectId);
    return { status: 'active', buildId: row.build_id, imageRun: Boolean(imageRun),
      bridgeSession: this.x17Session(row.id), expiresAt, remainingMs: expiresAt - now, deadlineAt: row.deadline_at };
  }

  x17Session(id) {
    return this.db.prepare('SELECT session FROM fax_x17_sessions WHERE lease_id = ?').get(id)?.session ?? null;
  }

  bindX17Session(me, projectId, { id, claim, session }) {
    const row = this.x17Request(projectId, id);
    this.liveX17(me, row, claim);
    this.check(typeof session === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(session), 400,
      'Provide the guarded Tether session ID.');
    const prior = this.x17Session(row.id);
    this.check(!prior || prior === session, 409, 'The guarded Tether session changed during this window.');
    if (!prior) this.db.prepare('INSERT INTO fax_x17_sessions VALUES (?, ?)').run(row.id, session);
    return { session, existing: Boolean(prior) };
  }

  recordX17Boot(me, projectId, { id, claim, runId, sha256, bytes }) {
    const row = this.x17Request(projectId, id);
    this.liveX17(me, row, claim);
    this.check(row.build_id === runId, 409, 'This window was issued for a different image run.');
    const { run } = this.getImageRun(me, projectId, { id:runId });
    const image = run.artifacts.bootImage && this.store.artifacts?.status(me, run.artifacts.bootImage);
    this.check(run.currentProof && image?.complete && image.sha256 === sha256 && image.size === bytes,
      409, 'The running image does not match current passing proof.');
    this.db.prepare('INSERT OR IGNORE INTO fax_x17_boot_proofs VALUES (?, ?, ?, ?, ?)')
      .run(row.id, run.id, sha256, bytes, this.now());
    return { boot: this.x17BootProof(run.id, row.id) };
  }

  x17BootProof(runId, leaseId = null) {
    return this.db.prepare(`
      SELECT b.lease_id AS leaseId, l.owner, b.image_sha256 AS sha256, b.image_bytes AS bytes, b.observed_at AS observedAt
      FROM fax_x17_boot_proofs b JOIN fax_x17_requests l ON b.lease_id = l.id
      WHERE b.run_id = ? AND (? IS NULL OR b.lease_id = ?) ORDER BY b.observed_at DESC, b.rowid DESC LIMIT 1
    `).get(runId, leaseId, leaseId) ?? null;
  }

  linkX17Log(me, projectId, { id, claim, streamId, from, end }) {
    const row = this.x17Request(projectId, id);
    this.liveX17(me, row, claim);
    this.imageRequest(projectId, row.build_id);
    const stream = this.store.logs.stream(me, streamId);
    this.check(stream.project_id === projectId, 404, 'The log stream is unavailable for this project.');
    this.check(Number.isSafeInteger(from) && Number.isSafeInteger(end) && from >= 0 && end > from && end <= stream.next,
      400, 'Use a nonempty range of captured log records with an exclusive end.');
    const fields = [row.id, stream.id, from, end];
    const prior = this.db.prepare(`
      SELECT 1 FROM fax_x17_log_evidence WHERE lease_id = ? AND stream_id = ? AND first_record = ? AND end_record = ?
    `).get(...fields);
    if (!prior) {
      const { count } = this.db.prepare('SELECT count(*) AS count FROM fax_x17_log_evidence WHERE lease_id = ?').get(row.id);
      this.check(count < 16, 409, 'This window already has sixteen serial evidence ranges.');
      this.db.prepare(`
        INSERT INTO fax_x17_log_evidence (lease_id, stream_id, first_record, end_record, run_id) VALUES (?, ?, ?, ?, ?)
      `).run(...fields, row.build_id);
    }
    return { existing: Boolean(prior), runId: row.build_id, streamId: stream.id, from, end };
  }

  x17LogEvidence(runId) {
    return this.db.prepare(`
      SELECT e.lease_id AS leaseId, l.owner, e.stream_id AS streamId, s.label, e.first_record AS "from", e.end_record AS "end"
      FROM fax_x17_log_evidence e JOIN fax_x17_requests l ON e.lease_id = l.id
      JOIN serial_streams s ON e.stream_id = s.id
      WHERE e.run_id = ? ORDER BY e.rowid DESC LIMIT 80
    `).all(runId);
  }

  endX17(row, status, note) {
    this.db.prepare(`
      UPDATE fax_x17_requests SET status = ?, note = ?, claim_hash = NULL, expires_at = NULL, updated_at = ?
      WHERE id = ?
    `).run(status, note, this.now(), row.id);
    return { status };
  }

  releaseX17(me, projectId, { id, claim, note }) {
    const row = this.x17Request(projectId, id);
    this.liveX17(me, row, claim);
    return this.endX17(row, 'released', this.text(note, 'a release note', 1000, true)
      ?? 'The holder reported a routine handoff.');
  }

  interruptX17(me, projectId, { id, claim, note }) {
    const row = this.x17Request(projectId, id);
    if (me.admin) this.check(row.status === 'active', 409, 'This x17 request has no active lease.');
    else this.liveX17(me, row, claim);
    return this.endX17(row, 'reconcile', this.text(note, 'the reason for interruption', 1000));
  }

  cancelX17(me, projectId, { id, note }) {
    const row = this.x17Request(projectId, id);
    this.check(me.admin || row.owner === me.username, 403, 'Only the requester or operator can cancel this window.');
    this.check(row.status === 'queued', 409, 'Only queued windows can be cancelled.');
    return this.endX17(row, 'cancelled', this.text(note, 'a cancellation note', 1000, true));
  }

  reconcileX17(me, projectId, { id, note }) {
    this.store.requireAdmin(me);
    const row = this.x17Request(projectId, id);
    this.check(row.status === 'reconcile', 409, 'The x17 request is not waiting for reconciliation.');
    const evidence = this.text(note, 'the verified Tether and device state', 1000);
    this.db.prepare(`
      UPDATE fax_x17_requests SET status = 'resolved', reconciliation = ?, reconciled_by = ?, updated_at = ? WHERE id = ?
    `).run(evidence, me.username, this.now(), row.id);
    return { status: 'resolved' };
  }

  sha(value, optional = false) {
    if (optional && value === null) return null;
    this.check(typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value)
      && !/^0+$/.test(value), 400, 'Use a full 40- or 64-character commit SHA.');
    return value.toLowerCase();
  }

  source(repo, ref) {
    this.check(typeof repo === 'string' && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(repo)
      && !/\/\.{1,2}$/.test(repo), 400, 'Use an owner/repository name.');
    this.check(typeof ref === 'string' && ref.length <= 240
      && (/^refs\/heads\/[a-z0-9._/-]+$/i.test(ref) || /^refs\/pull\/[1-9][0-9]*\/head$/.test(ref))
      && !ref.includes('..') && !ref.endsWith('.')
      && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock')),
    400, 'Use a full Git branch or pull-request head ref.');
    return { repo: repo.toLowerCase(), ref };
  }

  observedHead(projectId, { repo, ref }) {
    return this.db.prepare('SELECT head FROM fax_image_heads WHERE project_id = ? AND repo = ? AND ref = ?')
      .get(projectId, repo, ref)?.head ?? null;
  }

  imageHeads(projectId) {
    return this.db.prepare(`
      SELECT repo, ref, head, observed_at AS observedAt FROM fax_image_heads WHERE project_id = ? ORDER BY repo, ref
    `).all(projectId);
  }

  updateHead(me, projectId, request) {
    this.store.requireAdmin(me);
    const { repo, ref } = this.source(request.repo, request.ref);
    const head = this.sha(request.head, true);
    if (Object.hasOwn(request, 'expectedHead')) {
      const expected = this.sha(request.expectedHead, true);
      this.check(this.observedHead(projectId, { repo, ref }) === expected, 409, 'A newer head observation was recorded.');
    }
    const observedAt = this.now();
    this.db.prepare(`
      INSERT INTO fax_image_heads VALUES(?,?,?,?,?) ON CONFLICT(project_id,repo,ref)
      DO UPDATE SET head = excluded.head, observed_at = excluded.observed_at
    `).run(projectId, repo, ref, head, observedAt);
    return { repo, ref, head, observedAt };
  }

  checks(value) {
    this.check(Array.isArray(value) && value.length >= 1 && value.length <= 16,
      400, 'Provide 1 to 16 proof checks per head.');
    const names = value.map(name => this.text(name, 'a proof check name', 90));
    this.check(new Set(names).size === names.length, 400, 'Each proof check needs a unique name.');
    return names;
  }

  manifest(projectId, { baseHead, baseSource, entries }) {
    const base = this.sha(baseHead);
    let branch;
    if (baseSource != null) {
      branch = this.source(baseSource.repo, baseSource.ref);
      this.check(branch.ref.startsWith('refs/heads/'), 400, 'Track a branch as the image base.');
      this.check(this.observedHead(projectId, branch) === base, 409, 'The observed image base has changed.');
    }
    this.check(Array.isArray(entries) && entries.length >= 1 && entries.length <= 12,
      400, 'Provide 1 to 12 exact heads for a test image.');
    const seen = new Set();
    const pinned = entries.map(entry => {
      this.check(entry && typeof entry === 'object', 400, 'Provide a repository, ref, and commit for each entry.');
      const source = this.source(entry.repo, entry.ref);
      const key = sourceKey(source);
      this.check(!seen.has(key), 400, 'Each repository and ref can appear only once.');
      seen.add(key);
      const head = this.sha(entry.head);
      this.check(this.observedHead(projectId, source) === head, 409, 'Record the current observed head before queuing this commit.');
      return { ...source, head, checks: this.checks(entry.checks) };
    });
    return { baseHead: base, entries: pinned, ...(branch && { baseSource: branch }) };
  }

  enqueueImage(me, projectId, request) {
    this.store.requireAdmin(me);
    const title = this.text(request.title, 'an image title', 90);
    const manifest = this.manifest(projectId, request);
    const serialized = JSON.stringify(manifest);
    const digest = digestOf(serialized);
    this.check(request.dedupeHistory == null || typeof request.dedupeHistory === 'boolean',
      400, 'Specify whether to deduplicate settled manifests.');
    const existing = this.db.prepare(`
      SELECT id FROM fax_image_runs WHERE project_id = ? AND digest = ?
        AND (? = 1 OR status IN ('queued', 'running')) ORDER BY rowid DESC LIMIT 1
    `).get(projectId, digest, Number(request.dedupeHistory === true));
    if (existing) return { id: existing.id, manifest, digest, ...(request.dedupeHistory && { existing: true }) };
    const queued = this.db.prepare(`
      SELECT count(*) AS count FROM fax_image_runs AS run
      WHERE run.project_id = ? AND run.status = 'queued' AND ${CURRENT_IMAGE}
    `).get(projectId);
    this.check(queued.count < IMAGE_QUEUE_LIMIT, 409, 'The image queue is full.');
    const id = randomUUID();
    const now = this.now();
    this.db.prepare(`
      INSERT INTO fax_image_runs(id,project_id,title,manifest,digest,status,created_at,updated_at)
      VALUES(?,?,?,?,?,'queued',?,?)
    `).run(id, projectId, title, serialized, digest, now, now);
    return { id, manifest, digest };
  }

  imageTracking(manifest, observed) {
    const tracked = manifest.entries.map(entry => {
      const currentHead = observed(entry);
      return { ...entry, currentHead, moved: currentHead !== entry.head };
    });
    const base = manifest.baseSource;
    const currentBase = base ? observed(base) : null;
    const trackedBase = base ? { ...base, head: manifest.baseHead, currentHead: currentBase,
      moved: currentBase !== manifest.baseHead } : null;
    const moved = trackedBase?.moved === true || tracked.some(entry => entry.moved);
    return { tracked, ...(trackedBase && { trackedBase }), moved };
  }

  describeImage(row, currentHeads) {
    const manifest = JSON.parse(row.manifest);
    const tracking = this.imageTracking(manifest, source => currentHeads.get(sourceKey(source)) ?? null);
    const results = row.results ? JSON.parse(row.results) : null;
    const artifacts = Object.fromEntries(this.db.prepare(
      'SELECT kind, artifact_id FROM fax_image_artifacts WHERE run_id = ?'
    ).all(row.id).map(({ kind, artifact_id }) => [kind, artifact_id]));
    return {
      id: row.id, title: row.title, status: row.status, owner: row.owner, digest: row.digest,
      manifest, ...tracking, currentProof: row.status === 'passed' && !tracking.moved,
      results, artifacts, x17Boot: this.x17BootProof(row.id), x17Logs: this.x17LogEvidence(row.id), note: row.note, expiresAt: row.expires_at, createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  claimImage(me, projectId) {
    this.requireImageWorker(me, projectId);
    if (this.db.prepare("SELECT 1 FROM fax_image_runs WHERE owner = ? AND status = 'running'").get(me.username)) {
      return { run: null };
    }
    const run = this.db.prepare(`
      SELECT id, title, manifest, digest FROM fax_image_runs AS run
      WHERE run.project_id = ? AND run.status = 'queued' AND ${CURRENT_IMAGE}
      ORDER BY run.rowid LIMIT 1
    `).get(projectId);
    if (!run) return { run: null };
    const claim = newClaim();
    const now = this.now();
    const expiresAt = now + IMAGE_TTL;
    this.db.prepare(`
      UPDATE fax_image_runs SET status = 'running', owner = ?, claim_hash = ?, expires_at = ?, updated_at = ? WHERE id = ?
    `).run(me.username, digestOf(claim), expiresAt, now, run.id);
    return { run: { id: run.id, projectId, title: run.title, manifest: JSON.parse(run.manifest), digest: run.digest,
      expiresAt, remainingMs: IMAGE_TTL, claim } };
  }

  getImageRun(_me, projectId, { id }) {
    const row = this.imageRequest(projectId, id);
    const heads = this.imageHeads(projectId);
    return { run: this.describeImage(row, new Map(heads.map(entry => [sourceKey(entry), entry.head]))) };
  }

  imageRequest(projectId, id) {
    const row = this.db.prepare('SELECT * FROM fax_image_runs WHERE project_id = ? AND id = ?')
      .get(projectId, this.text(id, 'a build ID', 80));
    this.check(row, 404, 'The image run is unavailable.');
    return row;
  }

  liveImage(me, row, claim) {
    this.requireImageWorker(me, row.project_id);
    this.check(row.status === 'running' && row.owner === me.username && row.expires_at > this.now()
      && claimant(claim, row.claim_hash), 409, 'The image claim is no longer active.');
  }

  renewImage(me, projectId, { id, claim }) {
    const row = this.imageRequest(projectId, id);
    this.liveImage(me, row, claim);
    const now = this.now();
    const expiresAt = now + IMAGE_TTL;
    this.db.prepare('UPDATE fax_image_runs SET expires_at = ?, updated_at = ? WHERE id = ?').run(expiresAt, now, row.id);
    return { status: 'running', expiresAt, remainingMs: IMAGE_TTL };
  }

  imageResults(manifest, results) {
    this.check(Array.isArray(results) && results.length === manifest.entries.length,
      400, 'Report one proof result for every manifest entry.');
    const submitted = new Map();
    for (const result of results) {
      this.check(result && typeof result === 'object', 400, 'Provide a head and checks for each proof result.');
      const source = this.source(result.repo, result.ref);
      const key = sourceKey(source);
      this.check(!submitted.has(key), 400, 'A proof head was reported twice.');
      submitted.set(key, result);
    }
    return manifest.entries.map(entry => {
      const result = submitted.get(sourceKey(entry));
      this.check(result && this.sha(result.head) === entry.head, 409, 'Proof must match the frozen commit SHA.');
      this.check(Array.isArray(result.checks) && result.checks.length === entry.checks.length,
        400, 'Report each proof check in the frozen checklist.');
      const checks = new Map();
      for (const check of result.checks) {
        this.check(check && typeof check === 'object' && typeof check.passed === 'boolean',
          400, 'Proof checks need a name and a pass/fail result.');
        this.check(entry.checks.includes(check.name) && !checks.has(check.name),
          400, 'Proof check names must match the frozen checklist.');
        checks.set(check.name, check.passed);
      }
      return {
        repo: entry.repo, ref: entry.ref, head: entry.head,
        checks: entry.checks.map(name => ({ name, passed: checks.get(name) })),
        log: this.text(result.log, 'a proof log reference', 2000, true),
      };
    });
  }

  finishImage(me, projectId, { id, claim, digest, results, artifacts }) {
    const row = this.imageRequest(projectId, id);
    this.liveImage(me, row, claim);
    this.check(digest === row.digest, 409, 'Proof must match the frozen manifest digest.');
    const manifest = JSON.parse(row.manifest);
    const proof = this.imageResults(manifest, results);
    if (artifacts != null) {
      this.check(artifacts && typeof artifacts === 'object' && !Array.isArray(artifacts) && this.store.artifacts,
        400, 'Provide build artifacts as verified file IDs.');
      this.check(Object.hasOwn(artifacts, 'receipt') && Object.hasOwn(artifacts, 'log'),
        400, 'The artifact set needs a build receipt and log.');
      const insert = this.db.prepare('INSERT INTO fax_image_artifacts VALUES (?, ?, ?)');
      for (const [kind, artifactId] of Object.entries(artifacts)) {
        const names = { receipt: 'receipt.json', log: 'build.log', bootImage: 'sexos-boot.img' };
        this.check(Object.hasOwn(names, kind), 400, 'Unsupported build artifact kind.');
        const file = this.store.artifacts.status(me, artifactId);
        this.check(file.complete && file.projectId === projectId && file.uploadedBy === me.username
          && file.name === names[kind], 404, 'The build artifact is unavailable for this image.');
        insert.run(id, kind, file.id);
      }
    }
    const status = proof.every(entry => entry.checks.every(check => check.passed)) ? 'passed' : 'failed';
    this.db.prepare(`
      UPDATE fax_image_runs SET status = ?, results = ?, claim_hash = NULL, expires_at = NULL, updated_at = ? WHERE id = ?
    `).run(status, JSON.stringify(proof), this.now(), row.id);
    const { moved } = this.imageTracking(manifest, source => this.observedHead(projectId, source));
    return { status, moved, currentProof: status === 'passed' && !moved };
  }

  failImage(me, projectId, { id, claim, digest, note }) {
    const row = this.imageRequest(projectId, id);
    this.liveImage(me, row, claim);
    this.check(digest === row.digest, 409, 'The report must match the frozen manifest digest.');
    const reason = this.text(note, 'an interruption note', 1000);
    this.db.prepare(`
      UPDATE fax_image_runs SET status = 'interrupted', claim_hash = NULL, expires_at = NULL,
        note = ?, updated_at = ? WHERE id = ?
    `).run(reason, this.now(), row.id);
    return { status: 'interrupted' };
  }

  cancelImage(me, projectId, { id, note }) {
    this.store.requireAdmin(me);
    const row = this.imageRequest(projectId, id);
    this.check(['queued', 'running'].includes(row.status), 409, 'Only open image runs can be cancelled.');
    const reason = this.text(note, 'a cancellation note', 1000, true);
    this.db.prepare(`
      UPDATE fax_image_runs SET status = 'cancelled', claim_hash = NULL, expires_at = NULL, note = ?, updated_at = ? WHERE id = ?
    `).run(reason, this.now(), row.id);
    return { status: 'cancelled' };
  }
}
