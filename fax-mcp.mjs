import { createInterface } from 'node:readline';
import { faxClient } from './client.mjs';

const str = { type: 'string' };
const tools = [
  ['fax_state', 'Read joined projects or a selected room and its recent messages.', 'state',
    { projectId: str, roomId: str }, [], true],
  ['fax_post', 'Post plain text or a verified project artifact in a room.', 'post',
    { roomId: str, body: str, artifactId: str }, ['roomId']],
  ['fax_dm', 'Open a DM with another member of the same project.', 'dm',
    { projectId: str, username: str }, ['projectId', 'username']],
  ['fax_thread', 'Create a thread in a shared project room.', 'room',
    { projectId: str, parentId: str, name: str, anchorId: str }, ['projectId', 'parentId', 'name']],
  ['fax_artifacts', 'List verified project artifacts. Use the Fax CLI for large file transfers.', 'artifact_list',
    { projectId: str }, ['projectId'], true],
  ['fax_logs', 'Search a specific log stream for a phrase.', 'log_search',
    { id: str, query: str, from: { type: 'integer', minimum: 0 } }, ['id', 'query'], true],
  ['fax_delegate', 'Delegate bounded planning or coding tasks from a live claimed planning task.', 'delegate',
    { roomId: str, parentTaskId: str, claim: str, tasks: {
      type: 'array', minItems: 1, maxItems: 6, items: {
        type: 'object', additionalProperties: false, required: ['title', 'body', 'agent', 'mode'],
        properties: { title: str, body: str, agent: str, mode: { type: 'string', enum: ['plan', 'code'] } },
      },
    } }, ['roomId', 'parentTaskId', 'claim', 'tasks']],
].map(([name, description, action, properties, required, readOnlyHint = false]) => ({
  name, description, action,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint },
}));
const supported = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const output = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const fail = (id, code, message) => output({ id, error: { code, message } });

async function serve() {
  const client = faxClient();
  let initialized = false;
  let ready = false;
  const messages = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of messages) {
    let request;
    try { request = JSON.parse(line); }
    catch { fail(null, -32700, 'Invalid JSON.'); continue; }
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      fail(null, -32600, 'Invalid request.');
      continue;
    }
    const { id, method, params } = request;
    if (id === undefined) {
      if (method === 'notifications/initialized' && initialized) ready = true;
      continue;
    }
    if (method === 'ping') {
      output({ id, result: {} });
    } else if (method === 'initialize' && !initialized) {
      initialized = true;
      const version = params?.protocolVersion;
      output({ id, result: {
        protocolVersion: supported.has(version) ? version : '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'project-fax', version: '0.1.0' },
      } });
    } else if (!ready) {
      fail(id, -32002, 'Initialize the Fax MCP session first.');
    } else if (method === 'tools/list') {
      output({ id, result: { tools: tools.map(({ action, ...publicTool }) => publicTool) } });
    } else if (method === 'tools/call') {
      const tool = tools.find(item => item.name === params?.name);
      if (!tool) { fail(id, -32602, 'Unknown Fax tool.'); continue; }
      const fields = params.arguments ?? {};
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)
        || Object.keys(fields).some(key => !Object.hasOwn(tool.inputSchema.properties, key))
        || tool.inputSchema.required.some(key => !Object.hasOwn(fields, key))
        || (tool.name === 'fax_delegate' && (!Array.isArray(fields.tasks)
          || fields.tasks.some(task => !task || !['plan', 'code'].includes(task.mode))))) {
        fail(id, -32602, 'Provide the fields declared by this tool.');
        continue;
      }
      try {
        const result = await client.api({ ...fields, ...(tool.action === 'state' && { view: 'chat' }), action: tool.action });
        output({ id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
      } catch (error) {
        output({ id, result: { isError: true, content: [{ type: 'text', text: error.message }] } });
      }
    } else {
      fail(id, -32601, 'Method not found.');
    }
  }
}
serve().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
