export class ProjectGit {
  constructor(store, RequestError) {
    this.store = store;
    this.db = store.db;
    this.RequestError = RequestError;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS project_git (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        repository TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        base_sha TEXT
      );
      CREATE TABLE IF NOT EXISTS task_git (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id),
        repository TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        run_branch TEXT NOT NULL,
        base_sha TEXT,
        expected_sha TEXT,
        head_sha TEXT,
        source_task_id TEXT REFERENCES tasks(id),
        published INTEGER NOT NULL DEFAULT 0,
        pull_request_url TEXT,
        bundle_artifact_id TEXT,
        expected_remote_sha TEXT
      );
      CREATE INDEX IF NOT EXISTS task_git_branch ON task_git(repository, run_branch);
    `);
    const columns = new Set(this.db.prepare('PRAGMA table_info(task_git)').all().map(column => column.name));
    if (!columns.has('bundle_artifact_id')) {
      this.db.exec('ALTER TABLE task_git ADD COLUMN bundle_artifact_id TEXT');
    }
    if (!columns.has('expected_remote_sha')) this.db.exec('ALTER TABLE task_git ADD COLUMN expected_remote_sha TEXT');
  }

  check(condition, status, message) {
    if (!condition) throw new this.RequestError(status, message);
  }

  sha(value) {
    return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
  }

  repository(value) {
    return typeof value === 'string' && value.length <= 140
      && /^[a-z\d][a-z\d-]*\/[a-z\d][a-z\d._-]*$/i.test(value) && !value.endsWith('.git');
  }

  baseBranch(value) {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(value)
      && !value.includes('..') && value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))
      && !value.endsWith('.');
  }

  settings(projectId) {
    return this.db.prepare(`
      SELECT repository, base_branch AS baseBranch, base_sha AS baseSha FROM project_git WHERE project_id = ?
    `).get(projectId) ?? null;
  }

  config(me, { projectId, repository, baseBranch, baseSha }) {
    this.store.requireAdmin(me);
    this.check(typeof projectId === 'string' && projectId.length <= 80, 400, 'Provide a project ID.');
    this.store.projectRole(me, projectId);
    if (repository == null) {
      this.db.prepare('DELETE FROM project_git WHERE project_id = ?').run(projectId);
      return {};
    }
    this.check(this.repository(repository) && this.baseBranch(baseBranch) && (baseSha == null || this.sha(baseSha)),
      400, 'Provide a GitHub repository, valid base branch and optional full lowercase commit SHA.');
    this.db.prepare(`
      INSERT INTO project_git VALUES (?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE
      SET repository = excluded.repository, base_branch = excluded.base_branch, base_sha = excluded.base_sha
    `).run(projectId, repository, baseBranch, baseSha ?? null);
    return { git: this.settings(projectId) };
  }

  task(id) {
    return this.db.prepare(`
      SELECT repository, base_branch AS baseBranch, run_branch AS runBranch, base_sha AS baseSha,
             expected_sha AS expectedSha, head_sha AS headSha, source_task_id AS sourceTaskId,
             published, pull_request_url AS pullRequestUrl, bundle_artifact_id AS bundleArtifactId,
             expected_remote_sha AS expectedRemoteSha,
             (SELECT source.bundle_artifact_id FROM task_git source
              WHERE source.task_id = task_git.source_task_id) AS sourceBundleArtifactId
      FROM task_git WHERE task_id = ?
    `).get(id) ?? null;
  }

  attach(taskId, configuration, sourceTaskId = null) {
    const { repository, baseBranch, runBranch, baseSha, expectedSha, expectedRemoteSha } = configuration;
    this.db.prepare(`
      INSERT INTO task_git(task_id, repository, base_branch, run_branch, base_sha, expected_sha, expected_remote_sha, source_task_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        repository = excluded.repository, base_branch = excluded.base_branch, run_branch = excluded.run_branch,
        base_sha = excluded.base_sha, expected_sha = excluded.expected_sha,
        expected_remote_sha = excluded.expected_remote_sha, source_task_id = excluded.source_task_id
    `).run(taskId, repository, baseBranch, runBranch, baseSha ?? null, expectedSha ?? null, expectedRemoteSha ?? null, sourceTaskId);
  }

  pinInitial(projectId, taskId) {
    const settings = this.settings(projectId);
    if (settings) this.attach(taskId, { ...settings, runBranch: `fax/${taskId}` });
  }

  canClaim(taskId) {
    const branch = this.task(taskId);
    if (!branch) return true;
    return !this.db.prepare(`
      SELECT 1 FROM task_git g JOIN tasks t ON t.id = g.task_id WHERE g.repository = ? COLLATE NOCASE
        AND g.run_branch = ? AND t.status = 'running' AND t.id <> ?
    `).get(branch.repository, branch.runBranch, taskId);
  }

  finish(me, task, ok, metadata) {
    const expected = this.task(task.id);
    if (!expected) {
      this.check(metadata == null, 400, 'This assignment has no Git branch policy.');
      return;
    }
    if (!ok) return;
    this.check(metadata && typeof metadata.repository === 'string'
      && metadata.repository.toLowerCase() === expected.repository.toLowerCase()
      && metadata.baseBranch === expected.baseBranch && metadata.runBranch === expected.runBranch
      && this.sha(metadata.baseSha) && this.sha(metadata.headSha)
      && (!expected.baseSha || expected.baseSha === metadata.baseSha),
    400, 'Report the assigned Git branch and exact commit IDs.');
    if (task.mode === 'publish') {
      const prefix = `https://github.com/${expected.repository.toLowerCase()}/pull/`;
      this.check(metadata.bundleArtifactId == null && metadata.headSha === expected.expectedSha && metadata.published === true
        && typeof metadata.pullRequestUrl === 'string' && metadata.pullRequestUrl.toLowerCase().startsWith(prefix)
        && /^[1-9]\d*$/.test(metadata.pullRequestUrl.slice(prefix.length)),
      400, 'Report the exact approved GitHub pull request.');
    } else {
      this.check(!metadata.published && !metadata.pullRequestUrl, 400, 'Coding tasks cannot report publication.');
    }
    let bundleId = null;
    if (metadata.bundleArtifactId != null) {
      this.check(this.store.artifacts && metadata.headSha !== metadata.baseSha, 400, 'A Git bundle needs a new coding commit.');
      const bundle = this.store.artifacts.status(me, metadata.bundleArtifactId);
      this.check(bundle.complete && bundle.projectId === task.project_id && bundle.uploadedBy === me.username
        && bundle.name === `${task.id}.bundle` && bundle.size > 0, 404, 'Git bundle is unavailable for this task.');
      bundleId = bundle.id;
    }
    this.db.prepare(`
      UPDATE task_git SET base_sha = ?, head_sha = ?, published = ?, pull_request_url = ?, bundle_artifact_id = ? WHERE task_id = ?
    `).run(metadata.baseSha, metadata.headSha, Number(task.mode === 'publish'), metadata.pullRequestUrl ?? null, bundleId, task.id);
  }

  followup(me, { taskId, body, agent }, mode) {
    this.store.requireAdmin(me);
    const source = this.store.getTask(taskId);
    const git = this.task(source.id);
    this.check(source.mode === 'code' && git?.headSha && git.baseSha
      && ['review', 'completed'].includes(source.status), 409, 'Choose a completed coding run with recorded commits.');
    this.check(mode !== 'publish' || source.status === 'completed', 409, 'Accept the coding review before requesting publication.');
    const active = this.db.prepare(`
      SELECT 1 FROM task_git g JOIN tasks t ON t.id = g.task_id WHERE g.repository = ? COLLATE NOCASE
        AND g.run_branch = ? AND t.status IN ('pending', 'queued', 'running')
    `).get(git.repository, git.runBranch);
    this.check(!active, 409, 'Another assignment is already active on that branch.');
    const previous = mode === 'publish' ? this.db.prepare(`
      SELECT g.head_sha AS head FROM task_git g JOIN tasks t ON t.id = g.task_id
      WHERE g.repository = ? COLLATE NOCASE AND g.run_branch = ? AND g.published = 1
      ORDER BY t.rowid DESC LIMIT 1
    `).get(git.repository, git.runBranch) : null;
    const label = mode === 'publish' ? 'Publish' : 'Revise';
    const title = `${label} ${source.title}`.slice(0, 90);
    const request = mode === 'publish' ? `Publish ${git.runBranch} at ${git.headSha} as a draft pull request. ` +
      (previous?.head ? `Expected GitHub branch head: ${previous.head}.` : 'The GitHub branch should be new.') : body;
    const [followup] = this.store.delegate(me, {
      roomId: source.room_id, tasks: [{ title, body: request, mode: 'code', agent: agent ?? source.agent }],
    }).tasks;
    this.attach(followup.id, { ...git, expectedSha: git.headSha, expectedRemoteSha: previous?.head }, source.id);
    if (mode === 'publish') this.db.prepare("UPDATE tasks SET mode = 'publish' WHERE id = ?").run(followup.id);
    return followup;
  }
}
