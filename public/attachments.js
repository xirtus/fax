import { MAX_ARTIFACT_SIZE, MAX_ARTIFACT_CHUNK } from './artifact-limits.js';

export const BROWSER_BUFFER_LIMIT = 64 * 1024 ** 2;

export function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

async function fileDigest(file, configured) {
  if (configured) {
    if (!/^[0-9a-f]{64}$/i.test(configured)) throw new Error("Enter the file’s 64-character SHA-256 digest.");
    return configured.toLowerCase();
  }
  if (file.size > BROWSER_BUFFER_LIMIT) throw new Error("Enter a SHA-256 digest for files over 64 MiB.");
  if (!globalThis.crypto?.subtle) throw new Error("Browser hashing needs HTTPS or localhost. Enter the file’s SHA-256 digest to continue.");
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function resumeId(key, id) {
  try {
    if (id === undefined) return localStorage.getItem(key);
    if (id === null) localStorage.removeItem(key);
    else localStorage.setItem(key, id);
  } catch {
    // Transfers still work when the browser does not permit local storage.
  }
  return null;
}

function artifactUrl(id) {
  return "/artifacts/" + encodeURIComponent(id);
}

async function transferError(response, fallback) {
  const body = await response.json().catch(() => null);
  const error = new Error(body?.error || fallback);
  error.status = response.status;
  return error;
}

export async function sendAttachment({ file, digest, auth, projectId, username, roomId, caption, api, signal, progress }) {
  if (!(file instanceof File) || !file.name) throw new Error("Choose a file to attach.");
  if (file.size > MAX_ARTIFACT_SIZE) throw new Error(`Choose a file no larger than ${MAX_ARTIFACT_SIZE / 1024 ** 3} GiB.`);
  progress("Checking file…");
  const sha256 = await fileDigest(file, digest);
  signal.throwIfAborted();

  const key = "fax-upload:" + JSON.stringify([username, projectId, file.name, file.size, sha256]);
  let artifact;
  const saved = resumeId(key);
  if (saved) {
    try {
      artifact = await api("artifact_status", {id:saved}, signal);
    } catch (error) {
      if (error.status !== 404) throw error;
      resumeId(key, null);
    }
  }
  if (!artifact) {
    artifact = await api("artifact_begin", {projectId, name:file.name, size:file.size, sha256}, signal);
    resumeId(key, artifact.id);
  }

  while (!artifact.complete && artifact.offset < file.size) {
    const offset = artifact.offset;
    progress(`Uploading ${fileSize(offset)} of ${fileSize(file.size)}…`);
    const response = await fetch(artifactUrl(artifact.id), {
      method: "PUT",
      headers: {Authorization:"Bearer " + auth, "Content-Type":"application/octet-stream", "Upload-Offset":String(offset)},
      body: file.slice(offset, offset + MAX_ARTIFACT_CHUNK),
      signal,
    });
    if (!response.ok) throw await transferError(response, "The upload stopped. Choose the same file to resume.");
    artifact = await response.json();
    if (artifact.offset <= offset) throw new Error("The upload did not advance. Choose the same file to resume.");
  }

  if (!artifact.complete) {
    progress("Verifying upload…");
    artifact = await api("artifact_complete", {id:artifact.id}, signal);
  }
  await api("post", {roomId, body:caption, artifactId:artifact.id}, signal);
  resumeId(key, null);
  return artifact;
}

export async function saveAttachment(artifact, auth) {
  let handle;
  if (artifact.size > BROWSER_BUFFER_LIMIT) {
    if (!window.showSaveFilePicker) {
      throw new Error("This browser cannot save large files by streaming. Use the Fax CLI or a browser with file streaming.");
    }
    try {
      handle = await window.showSaveFilePicker({suggestedName:artifact.name});
    } catch (error) {
      if (error.name === "AbortError") return;
      throw error;
    }
  }

  const response = await fetch(artifactUrl(artifact.id), {headers:{Authorization:"Bearer " + auth}});
  if (!response.ok) throw await transferError(response, "The download failed.");
  if (Number(response.headers.get("Content-Length")) !== artifact.size) {
    await response.body?.cancel();
    throw new Error("The download does not match the published file size.");
  }
  if (handle) {
    await response.body.pipeTo(await handle.createWritable());
    return;
  }

  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = artifact.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
