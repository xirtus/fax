import { openSerialLogs } from "./serial-logs.js";

const leaseStatus = {
  queued: "Queued", active: "Active", reconcile: "Needs reconciliation",
  released: "Released", cancelled: "Cancelled", resolved: "Resolved",
};
const imageStatus = {
  queued: "Queued", running: "Running", passed: "Passed", failed: "Failed",
  interrupted: "Interrupted", cancelled: "Cancelled",
};
function imageLabel(run) {
  if (run.currentProof) return "Current proof";
  if (run.status === "queued" && run.moved) return "Head moved";
  return imageStatus[run.status] || run.status;
}
const value = (form, key) => String(form.get(key) ?? "").trim();
const shortSha = sha => sha?.slice(0, 12) || "Missing";

export function createOperationsUI({api, current, render, refreshProject, esc, button, field, select, modal, feedback}) {
  let loadedProject;
  let data;
  let loadingProject;
  let sequence = 0;
  let loadError = "";
  let logView;
  let logProject;

  async function refresh(projectId, force = false) {
    if (!projectId || (loadingProject === projectId && !force)) return;
    const id = ++sequence;
    loadingProject = projectId;
    try {
      const next = await api("operations", {op:"state", projectId});
      if (id !== sequence || current().project?.id !== projectId) return;
      loadedProject = projectId;
      data = next;
      loadError = "";
      render();
    } catch (error) {
      if (id !== sequence || current().project?.id !== projectId) return;
      loadError = error.message;
      render();
    } finally {
      if (id === sequence) loadingProject = undefined;
    }
  }

  function reset() {
    sequence++;
    loadedProject = loadingProject = data = undefined;
    loadError = "";
    projectChanged(undefined);
  }

  function projectChanged(projectId) {
    if (logView && projectId !== logProject) {
      logView.close();
      logView = logProject = undefined;
    }
  }

  const tile = (title, status, style, meta, note, actions) =>
    `<article class="task-card"><div class="task-title"><h3>${esc(title)}</h3><span class="task-status ${style}">${esc(status)}</span></div><p>${esc(meta)}</p>${note ? `<p>${esc(note)}</p>` : ""}${actions.length ? `<div class="task-actions">${actions.join("")}</div>` : ""}</article>`;
  const section = (title, summary, actions = "", items = "") =>
    `<section class="operation-section"><div class="panel-heading"><div><h2>${title}</h2>${summary ? `<p>${esc(summary)}</p>` : ""}</div></div>${actions ? `<div class="operation-actions">${actions}</div>` : ""}${items}</section>`;
  const tail = (rows, empty) => rows.length ? rows.slice(0, 6).join("")
    + (rows.length > 6 ? `<details class="operation-history"><summary>${rows.length - 6} more</summary>${rows.slice(6).join("")}</details>` : "")
    : `<p class="panel-empty">${empty}</p>`;

  function markup(project, me) {
    if (!project) return '<p class="panel-empty">Open a project to view operations.</p>';
    const git = project.git;
    const gitInfo = git
      ? `${git.repository} · ${git.baseBranch}${git.baseSha ? " · " + shortSha(git.baseSha) : ""}`
      : "Local worktrees";
    const gitSettings = me.admin ? button("ops-git", "Git settings", "settings") : "";
    let html = section("Git workflow", gitInfo, gitSettings);
    html += section("Serial logs", "", button("ops-logs", "Browse logs", "tasks"));
    if (loadedProject !== project.id || !data) return html + `<p class="panel-empty">${esc(loadError || "Loading queues…")}</p>`;
    const x17 = data.x17;
    const x17Status = x17.blockedElsewhere ? "Reserved by another project"
      : x17.requests.some(row => row.status === "reconcile") ? "Waiting for device reconciliation"
        : x17.blocked ? "A test window is active" : "No active test window";
    const x17Actions = [
      me.admin || x17.grants.includes(me.username) ? button("ops-x17-request", "Request window", "add") : "",
      me.admin ? button("ops-x17-access", "Access", "lock") : "",
    ];
    const requests = x17.requests.map(row => {
      const buttons = [];
      if (row.status === "queued" && (me.admin || row.owner === me.username)) buttons.push(button("ops-x17-cancel", "Cancel", "", {id:row.id}));
      if (row.status === "active" && me.admin) buttons.push(button("ops-x17-interrupt", "Interrupt", "", {id:row.id}));
      if (row.status === "reconcile" && me.admin) buttons.push(button("ops-x17-reconcile", "Reconcile", "", {id:row.id}));
      const window = row.status === "active" && row.deadlineAt ? ` · ends ${new Date(row.deadlineAt).toLocaleTimeString([], {hour:"numeric", minute:"2-digit"})}` : "";
      return tile(row.purpose, leaseStatus[row.status] || row.status,
        row.status === "reconcile" ? "failed" : row.status === "active" ? "done" : "",
        `@${row.owner} · ${row.buildId} · ${row.durationMinutes} min${window}`, row.reconciliation || row.note, buttons);
    });
    html += section("x17 test windows", x17Status, x17Actions.join(""), tail(requests, "No test windows queued."));

    const {heads, runs} = data.images;
    const active = runs.filter(run => run.status === "running" || (run.status === "queued" && !run.moved)).length;
    const imageActions = me.admin ? button("ops-head", "Record head", "add")
      + (heads.some(head => head.head) ? button("ops-image", "Queue image", "add") : "") : "";
    const imageCards = runs.map(run => {
      const buttons = [button("ops-image-view", "Proof details", "tasks", {id:run.id})];
      if (me.admin && ["queued","running"].includes(run.status)) buttons.push(button("ops-image-cancel", "Cancel", "", {id:run.id}));
      const status = imageLabel(run);
      const style = run.currentProof ? "done" : ["failed","interrupted"].includes(run.status) ? "failed" : "";
      return tile(run.title, status, style, `${run.manifest.entries.length} pinned ${run.manifest.entries.length === 1 ? "head" : "heads"}${run.owner ? " · @" + run.owner : ""}`,
        run.trackedBase?.moved ? "Base branch moved. This run is historical."
          : run.moved ? "Tracked head moved. This run still refers to the pinned commits." : run.note, buttons);
    });
    const observed = heads.length ? `<details class="operation-history"><summary>Observed heads (${heads.length})</summary><ul class="operation-heads">${heads.map(head => `<li><strong>${esc(head.repo)}</strong><br>${esc(head.ref)}<br><code title="${esc(head.head || "")}">${esc(shortSha(head.head))}</code></li>`).join("")}</ul></details>` : "";
    html += section("Test images", `${active} active · ${heads.length} observed ${heads.length === 1 ? "head" : "heads"}`, imageActions, tail(imageCards, "No test images queued.") + observed);
    if (loadError) html += `<p class="error">${esc(loadError)}</p>`;
    return html;
  }

  const workflowActions = {
    "ops-x17-cancel": {op:"x17_cancel", title:"Cancel x17 request", details:"Remove this queued request.", label:"Cancellation note (optional)", submit:"Cancel request", success:"Request cancelled."},
    "ops-x17-interrupt": {op:"x17_interrupt", title:"Interrupt the x17 window", details:"The queue stays blocked until the device state is reconciled.", label:"Reason for interruption", submit:"Record interruption", required:true, success:"Interruption recorded."},
    "ops-x17-reconcile": {op:"x17_reconcile", title:"Reconcile x17", details:"Verify the Tether lease and the device state before releasing the queue.", label:"Verified Tether and device state", submit:"Record reconciliation", required:true, success:"Reconciliation recorded."},
    "ops-image-cancel": {op:"image_cancel", title:"Cancel test image", details:"The run will close in Fax.", label:"Cancellation note (optional)", submit:"Cancel run", success:"Test image cancelled."},
  };

  async function handle(action, details) {
    if (!action.startsWith("ops-")) return;
    const {me, project} = current();
    if (!project) return;
    const projectId = project.id;
    const state = loadedProject === projectId ? data : null;
    const update = async (op, fields, message) => {
      await api("operations", {op, projectId, ...fields});
      await refresh(projectId, true);
      feedback(message);
    };
    const workflow = workflowActions[action];
    if (workflow) {
      return modal(workflow.title, workflow.details,
        field(workflow.label, "note", `${workflow.required ? "required " : ""}maxlength="1000"`, "textarea"), workflow.submit,
        form => update(workflow.op, {id:details.id, note:value(form, "note")}, workflow.success));
    }

    switch (action) {
      case "ops-logs":
        logProject = projectId;
        logView = openSerialLogs({
          api, modal, projectId,
          initial:details.stream ? {streamId:details.stream, from:Number(details.from), end:Number(details.end)} : null,
          back:details.proof ? () => handle("ops-image-view", {id:details.proof}) : null,
        });
        return;
      case "ops-git": {
        if (!me.admin) return;
        const currentGit = project.git;
        return modal("Git settings", "Workers use this GitHub repository and base for new coding assignments. Clear the repository to use local worktrees.",
          field("Repository", "repository", `maxlength="140" placeholder="owner/repository" value="${esc(currentGit?.repository || "")}"`)
          + field("Base branch", "baseBranch", `maxlength="120" value="${esc(currentGit?.baseBranch || "main")}"`)
          + field("Pinned base SHA (optional)", "baseSha", `maxlength="64" value="${esc(currentGit?.baseSha || "")}"`),
          "Save Git settings", async form => {
            await api("git_config", {projectId, repository:value(form,"repository") || null, baseBranch:value(form,"baseBranch"), baseSha:value(form,"baseSha").toLowerCase() || null});
            await refreshProject({force:true});
            feedback("Git settings saved.");
          });
      }
      case "ops-x17-request":
        return modal("Request an x17 test window", "Give the worker an agreed build and time window.",
          field("Purpose", "purpose", 'required maxlength="500"', "textarea")
          + field("Build ID", "buildId", 'required maxlength="150"')
          + field("Minutes", "durationMinutes", 'type="number" min="1" max="240" value="15" required'),
          "Queue request", form => update("x17_request", {
            purpose:value(form,"purpose"), buildId:value(form,"buildId"), durationMinutes:Number(value(form,"durationMinutes")),
          }, "x17 request queued."));
      case "ops-x17-access": {
        const workers = (project.agents || []).filter(agent => agent.role === "device");
        const members = workers.map(worker => [worker.username,
          `${worker.name || worker.username} · ${state?.x17.grants.includes(worker.username) ? "granted" : "not granted"}`]);
        if (!members.length) return modal("x17 access", "Invite an agent with the Device access project role first.", "");
        return modal("x17 access", "Grant a project worker permission to claim x17 windows. Tether still authorizes device operations.",
          select("Worker", "username", members) + select("Access", "allowed", [["grant","Grant"],["revoke","Revoke"]]),
          "Save access", form => update("x17_grant", {username:value(form,"username"), allowed:value(form,"allowed") === "grant"}, "x17 access updated."));
      }
      case "ops-head":
        return modal("Record an observed Git head", "Enter the commit reported by GitHub. Leave the SHA empty if the branch or PR head was removed.",
          field("Repository", "repo", `required maxlength="140" placeholder="owner/repository" value="${esc(project.git?.repository || "")}"`)
          + field("Ref", "ref", `required maxlength="240" placeholder="refs/pull/123/head" value="${esc(project.git?.baseBranch ? "refs/heads/" + project.git.baseBranch : "")}"`)
          + field("Observed SHA", "head", 'maxlength="64"'),
          "Record head", form => {
            const repo = value(form,"repo").toLowerCase();
            const ref = value(form,"ref");
            const expectedHead = state?.images.heads.find(head => head.repo === repo && head.ref === ref)?.head ?? null;
            return update("image_head", {repo, ref, head:value(form,"head").toLowerCase() || null, expectedHead}, "Git head recorded.");
          });
      case "ops-image": {
        const sources = state?.images.heads.filter(head => head.head) || [];
        const branches = state?.images.supportsTrackedBase ? sources.filter(head => head.ref.startsWith("refs/heads/")) : [];
        const configuredBase = branches.findIndex(head => head.repo === project.git?.repository?.toLowerCase()
          && head.ref === "refs/heads/" + project.git?.baseBranch);
        const baseChoices = [["", "Enter a base SHA manually", configuredBase < 0], ...branches.map((head, index) =>
          [String(index), `${head.repo} · ${head.ref.slice(11)} · ${shortSha(head.head)}`, index === configuredBase])];
        const choices = sources.map((head, index) => `<fieldset class="task-fields image-source">
          <label class="image-option"><input type="checkbox" name="source" value="${index}">
          <span>${esc(head.repo)}<small>${esc(head.ref)} · <code title="${esc(head.head)}">${shortSha(head.head)}</code></small></span></label>
          ${field("Check names (one per line)", `checks-${index}`, 'maxlength="1500" placeholder="boot"', "textarea")}</fieldset>`).join("");
        return modal("Queue a test image", "Select observed heads and their checks. The queued manifest pins these exact commits.",
          field("Title", "title", 'required maxlength="90"')
          + (branches.length ? select("Base branch", "baseSource", baseChoices, false) : "")
          + field(branches.length ? "Manual base SHA" : "Base SHA", "baseHead",
            `${branches.length ? "" : "required "}maxlength="64" value="${esc(project.git?.baseSha || "")}"`) + choices,
          "Queue test image", form => {
            const indexes = form.getAll("source").map(Number);
            if (indexes.length < 1 || indexes.length > 12) throw new Error("Select one to twelve observed heads.");
            const entries = indexes.map(index => ({
              repo:sources[index].repo, ref:sources[index].ref, head:sources[index].head,
              checks:value(form,`checks-${index}`).split("\n").map(name => name.trim()).filter(Boolean),
            }));
            const branchIndex = value(form, "baseSource");
            const base = branchIndex === "" ? null : branches[Number(branchIndex)];
            const baseSource = base ? { repo:base.repo, ref:base.ref } : undefined;
            return update("image_enqueue", {title:value(form,"title"), baseHead:base?.head ?? value(form,"baseHead").toLowerCase(),
              baseSource, entries}, "Test image queued.");
          });
      }
      case "ops-image-view": {
        const run = state?.images.runs.find(item => item.id === details.id);
        if (!run) return;
        const tracks = run.tracked.map(track => {
          const result = run.results?.find(item => item.repo === track.repo && item.ref === track.ref);
          const checks = result ? result.checks.map(check => `<li>${esc(check.name)} · ${check.passed ? "Passed" : "Failed"}</li>`).join("")
            : track.checks.map(check => `<li>${esc(check)}</li>`).join("");
          return `<article class="task-card"><h3>${esc(track.repo)} · ${esc(track.ref)}</h3><p>Pinned <code>${esc(track.head)}</code></p>
            ${track.moved ? `<p>Observed <code>${esc(track.currentHead || "Missing")}</code></p>` : ""}<ul>${checks}</ul>
            ${result?.log ? `<p>Evidence <code>${esc(result.log)}</code></p>` : ""}</article>`;
        }).join("");
        const downloads = Object.entries({ receipt: "Build receipt", log: "Build log", bootImage: "Unsigned boot image" })
          .filter(([kind]) => run.artifacts?.[kind])
          .map(([kind, label]) => button("download", label, "download", { id:run.artifacts[kind] })).join("");
        const boot = run.x17Boot;
        const bootProof = boot ? `<article class="task-card"><h3>x17 boot fingerprint matched</h3>
          <p>Reported by @${esc(boot.owner)} · ${esc(new Date(boot.observedAt).toLocaleString())}</p>
          <p>SHA-256 <code>${esc(boot.sha256)}</code></p></article>` : "";
        const captureRanges = (run.x17Logs || []).map(range => `<article class="task-card">
          <h3>${esc(range.label)}</h3><p>@${esc(range.owner)} · Offsets ${esc(range.from)}–${esc(range.end)} (end exclusive)</p>
          <div class="task-actions">${button("ops-logs", "Browse proof log", "tasks", {stream:range.streamId, from:range.from, end:range.end, proof:run.id})}</div>
        </article>`).join("");
        const base = run.trackedBase;
        const baseDetails = base ? `<p class="dialog-note">${esc(base.repo)} · ${esc(base.ref)}
          ${base.moved ? ` · current <code>${esc(base.currentHead || "Missing")}</code>` : ""}</p>` : "";
        return modal(run.title, imageLabel(run),
          `<p class="dialog-note">Base <code>${esc(run.manifest.baseHead)}</code></p>${baseDetails}
          <p class="dialog-note">Manifest <code>${esc(run.digest)}</code></p><div class="task-actions">${downloads}</div><div class="image-proof">${bootProof}${captureRanges}${tracks}</div>`);
      }
    }
  }

  return {markup, reset, refresh, handle, projectChanged};
}
