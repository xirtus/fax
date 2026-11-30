const controls = `<div id="serial-log-view" class="serial-log-view">
  <label class="field log-stream-label"><span>Capture stream</span><select name="stream" disabled></select></label>
  <p class="dialog-note log-source" hidden></p>
  <form class="log-toolbar" data-log-form="range">
    <label class="field"><span>Start offset</span><input name="offset" type="number" step="1" min="0" value="0" required></label>
    <label class="field"><span>Records per page</span>
      <select name="count"><option>25</option><option selected>50</option><option>100</option></select>
    </label>
    <button type="submit" class="quiet-button">Read range</button>
  </form>
  <form class="log-toolbar log-search" data-log-form="search">
    <label class="field"><span>Search phrase</span><input name="query" type="search" placeholder="e.g. boot complete" maxlength="160" required></label>
    <button type="submit" class="quiet-button">Search</button>
  </form>
  <p class="error" role="alert" hidden></p>
  <p class="log-status" role="status" aria-live="polite"></p>
  <div class="serial-records" tabindex="0" role="region" aria-label="Serial log records"><ol></ol></div>
  <div class="log-pager" aria-label="Log pagination">
    <button type="button" class="quiet-button" data-log="first">Earliest</button>
    <button type="button" class="quiet-button" data-log="previous">Previous</button>
    <button type="button" class="quiet-button" data-log="next">Next</button>
    <button type="button" class="quiet-button" data-log="last">Latest</button>
    <button type="button" class="quiet-button" data-log="clear" hidden>Clear search</button>
    <button type="button" class="quiet-button" data-log="full" hidden>Full stream</button>
    <button type="button" class="quiet-button" data-log="back" hidden>Back to proof</button>
  </div>
</div>`;

const integer = value => Number.isSafeInteger(value) && value >= 0;
const group = new Intl.NumberFormat();
const when = new Intl.DateTimeFormat(undefined, { dateStyle:"short", timeStyle:"medium" });

function recordRow(record, searchable) {
  const row = document.createElement("li");
  row.className = "serial-record";
  const offset = document.createElement(searchable ? "button" : "code");
  offset.textContent = String(record.seq);
  if (searchable) {
    offset.type = "button";
    offset.dataset.log = "context";
    offset.dataset.offset = String(record.seq);
    offset.title = `Read from offset ${record.seq}`;
    offset.setAttribute("aria-label", offset.title);
  }
  row.append(offset);
  const body = document.createElement("pre");
  body.textContent = record.body;
  if (integer(record.at) && record.at <= 8_640_000_000_000_000) body.title = when.format(record.at);
  row.append(body);
  return row;
}

export function openSerialLogs({api, modal, projectId, initial, back}) {
  modal("Serial logs", "", controls);
  const view = document.getElementById("serial-log-view");
  const dialog = view.closest("dialog");
  const streams = view.querySelector('[name="stream"]');
  const offset = view.querySelector('[name="offset"]');
  const count = view.querySelector('[name="count"]');
  const query = view.querySelector('[name="query"]');
  const status = view.querySelector(".log-status");
  const source = view.querySelector(".log-source");
  const errorBox = view.querySelector(".error");
  const records = view.querySelector(".serial-records");
  const list = records.querySelector("ol");
  const button = name => view.querySelector(`button[data-log="${name}"]`);

  let available = [];
  let activeStream;
  let page;
  let request;
  let loading = false;
  let pinned = initial?.streamId && integer(initial.from) && integer(initial.end) && initial.from <= initial.end ? initial : null;
  const lowerBound = () => pinned?.from ?? 0;

  function navigation() {
    const hasStream = Boolean(activeStream);
    streams.disabled = !available.length;
    offset.disabled = count.disabled = query.disabled = !hasStream;
    for (const submit of view.querySelectorAll('button[type="submit"]')) submit.disabled = !hasStream || loading;
    button("first").disabled = !page || loading || page.from === lowerBound();
    button("next").disabled = !page?.more || loading;
    button("previous").disabled = loading || !page
      || (page.query ? !page.history.length : page.from === lowerBound());
    button("last").disabled = loading;
    button("clear").hidden = !page?.query;
    button("clear").disabled = loading;
    button("full").hidden = !pinned;
    button("full").disabled = loading || !hasStream;
    button("back").hidden = !back;
  }

  function render(payload) {
    if (payload.streams) {
      available = payload.streams;
      streams.replaceChildren(...available.map(item => new Option(item.label, item.id)));
    }
    activeStream = payload.stream;
    page = payload.page;
    if (activeStream) streams.value = activeStream.id;
    source.hidden = !activeStream;
    source.textContent = activeStream ? `${activeStream.source} · @${activeStream.owner}`
      + (pinned ? ` · Proof offsets ${group.format(pinned.from)}–${group.format(pinned.end)} (end exclusive)` : "") : "";
    if (page) {
      offset.min = String(lowerBound());
      offset.max = String(Math.max(lowerBound(), page.end));
      offset.value = String(page.from);
      records.scrollTop = 0;
    }
    list.replaceChildren(...(page?.records || []).map(record => recordRow(record, Boolean(page.query))));
    if (!activeStream) status.textContent = "No serial logs have been captured for this project.";
    else if (!page.records.length) status.textContent = page.query
      ? `No phrase matches from offset ${group.format(page.from)}.`
      : `No records from offset ${group.format(page.from)}.`;
    else {
      const first = group.format(page.records[0].seq);
      const last = group.format(page.records.at(-1).seq);
      const size = group.format(page.records.length);
      status.textContent = page.query
        ? `${size} ${page.records.length === 1 ? "match" : "matches"} for “${page.query}” · Offsets ${first}–${last}.`
        : `Offsets ${first}–${last} · ${group.format(page.end - lowerBound())} records in range.`;
    }
    navigation();
  }

  async function load(work) {
    request?.abort();
    const next = new AbortController();
    request = next;
    loading = true;
    errorBox.hidden = true;
    errorBox.textContent = "";
    records.setAttribute("aria-busy", "true");
    status.textContent = "Loading serial logs…";
    navigation();
    try {
      const result = await work(next.signal);
      if (view.isConnected && request === next && !next.signal.aborted) render(result);
    } catch (error) {
      if (!view.isConnected || request !== next || next.signal.aborted) return;
      if (error.status === 401 || error.status === 404) {
        list.replaceChildren();
        available = [];
        activeStream = page = undefined;
        streams.replaceChildren();
        source.hidden = true;
      }
      status.textContent = "Serial logs could not be loaded.";
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    } finally {
      if (view.isConnected && request === next) {
        loading = false;
        records.setAttribute("aria-busy", "false");
        navigation();
      }
    }
  }

  async function fetchPage(signal, stream, from, term = "", history = []) {
    const size = Number(count.value);
    const action = term ? "log_search" : "log_read";
    const result = await api(action, {id:stream.id, from, limit:size + 1, ...(term ? {query:term} : {})}, signal);
    const end = Math.min(result.next, pinned?.end ?? result.next);
    const found = result.records.filter(record => record.seq < end);
    return { stream, page:{from, end, size, query:term, history, records:found.slice(0,size), more:found.length > size} };
  }

  function readPage(from, term = "", history = []) {
    if (!activeStream) return;
    const stream = activeStream;
    return load(signal => fetchPage(signal, stream, from, term, history));
  }

  function latest(preferred, startAtProof = false) {
    return load(async signal => {
      const { streams: current } = await api("log_list", {projectId}, signal);
      signal.throwIfAborted();
      const match = current.find(item => item.id === preferred);
      if (startAtProof && preferred && !match) throw new Error("This proof’s serial log is unavailable.");
      const selected = match || current[0];
      if (!selected) {
        pinned = null;
        return {streams:current};
      }
      if (pinned && selected.id !== pinned.streamId) pinned = null;
      const end = Math.min(selected.next, pinned?.end ?? selected.next);
      const from = startAtProof && pinned ? pinned.from : Math.max(lowerBound(), end - Number(count.value));
      return { ...await fetchPage(signal, selected, from), streams:current };
    });
  }

  streams.addEventListener("change", () => {
    if (streams.value !== pinned?.streamId) pinned = null;
    query.value = "";
    activeStream = page = undefined;
    source.hidden = true;
    list.replaceChildren();
    latest(streams.value);
  });
  view.querySelector('[data-log-form="range"]').addEventListener("submit", event => {
    event.preventDefault();
    if (integer(offset.valueAsNumber)) readPage(offset.valueAsNumber);
  });
  view.querySelector('[data-log-form="search"]').addEventListener("submit", event => {
    event.preventDefault();
    const phrase = query.value.trim();
    if (phrase) readPage(lowerBound(), phrase);
  });
  view.addEventListener("click", event => {
    const command = event.target.closest("button[data-log]");
    if (!command || command.disabled || (loading && command.dataset.log !== "back")) return;
    switch (command.dataset.log) {
      case "first": return readPage(lowerBound(), page.query);
      case "previous":
        return page.query ? readPage(page.history.at(-1), page.query, page.history.slice(0,-1))
          : readPage(Math.max(lowerBound(), page.from - page.size));
      case "next":
        return readPage(page.records.at(-1).seq + 1, page.query, page.query ? [...page.history, page.from] : []);
      case "last": return latest(activeStream?.id);
      case "clear":
        query.value = "";
        return readPage(page.from);
      case "context": return readPage(Number(command.dataset.offset));
      case "full": {
        const from = page?.from ?? lowerBound();
        pinned = null;
        return readPage(from);
      }
      case "back":
        request?.abort();
        return back?.();
    }
  });
  dialog.addEventListener("close", () => request?.abort(), {once:true});
  latest(initial?.streamId, true);
  return {
    close() {
      request?.abort();
      if (view.isConnected && dialog.open) dialog.close();
    },
  };
}
