#!/usr/bin/env node
// Local-only acceptance. All Git writes, board writes and browser profile data stay in this fixture.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

const args = process.argv.slice(2);
assert.equal(args.length, 2, 'Usage: node scripts/task-git-check/browser.mjs --jar /path/to/isolated.jar');
assert.equal(args[0], '--jar');
const jar = realpathSync(resolve(args[1]));
const chromeBin = process.env.CHROME_BIN ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'chromium');
const output = realpathSync(mkdtempSync(join(tmpdir(), 'board-task-git-')));
const table = [];
const record = (name, details) => {
  table.push({ name, details });
  console.log(`PASS ${name} — ${details}`);
};
console.log(`Fixture and evidence directory: ${output}`);

const primary = join(output, 'working repo');
const linked = join(output, 'linked checkout');
const secondary = join(output, 'second repo');
mkdirSync(primary);
mkdirSync(secondary);
const testEnv = {
  PATH: process.env.PATH,
  ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, TEMP: output, TMP: output } : { TMPDIR: tmpdir() }),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(output, 'git-global-config'),
};
function git(at, ...commands) {
  return execFileSync('git', ['-C', at, ...commands], { env: testEnv, encoding: 'utf8', timeout: 15000 }).trim();
}
function init(at) {
  git(at, 'init', '-b', 'fixture-main');
  git(at, 'config', 'user.name', 'Fixture Author');
  git(at, 'config', 'user.email', 'fixture@example.invalid');
}
function commit(at, subject) {
  git(at, 'add', '-A');
  git(at, 'commit', '-m', subject);
  return git(at, 'rev-parse', 'HEAD');
}
const file = '程式 符號 [1].txt';
const token = randomBytes(32).toString('hex');
const unpublishedContent = 'MUST_NEVER_APPEAR_IN_BOARD_RESPONSE';
init(primary);
writeFileSync(join(primary, file), 'context first\noriginal line\ncontext last\n');
writeFileSync(join(primary, 'old name.txt'), 'same text to recognize rename\n');
writeFileSync(join(primary, 'delete me.txt'), 'delete from the second commit\n');
const firstSha = commit(primary, 'Initial fixture');
renameSync(join(primary, 'old name.txt'), join(primary, 'new name.txt'));
renameSync(join(primary, 'delete me.txt'), join(output, 'deleted fixture content.txt'));
writeFileSync(join(primary, 'added.txt'), 'new file\n');
writeFileSync(join(primary, file), 'context first\nupdated line one\nupdated line two\ncontext last\n');
writeFileSync(join(primary, 'binary.bin'), Buffer.from([0, 1, 0, 255, 254]));
const secondSha = commit(primary, 'Rename, delete and update');
// Larger than the response limit but within Git's configured text diff threshold.
writeFileSync(join(primary, 'large.txt'), Array.from({ length: 12000 }, (_, i) =>
  `Line ${i} with enough fixture content to exceed the browser patch budget\n`).join(''));
const thirdSha = commit(primary, 'Large fixture');
git(primary, 'branch', 'fixture-branch-removed', secondSha);
git(primary, 'worktree', 'add', '-b', 'fixture-linked', linked, secondSha);
writeFileSync(join(linked, file), 'context first\nstaged line\ncontext last\n');
git(linked, 'add', '--', file);
writeFileSync(join(linked, file), 'context first\nunstaged line\ncontext last\n');
writeFileSync(join(linked, 'untracked.env'), unpublishedContent);
const linkedIndex = git(linked, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
const indexBefore = readFileSync(linkedIndex);
init(secondary);
writeFileSync(join(secondary, 'other.txt'), 'Independent repository\n');
const otherSha = commit(secondary, 'Separate repository');

async function availablePort() {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return port;
}
async function eventually(check, label) {
  for (let attempt = 0; attempt < 180; attempt++) {
    if (await check()) return;
    await pause(150);
  }
  throw new Error(`Timed out: ${label}`);
}
function runChild(executable, childArgs, options, logfile) {
  const fd = openSync(join(output, logfile), 'w', 0o600);
  try {
    const child = spawn(executable, childArgs, { ...options, stdio: ['ignore', fd, fd] });
    child.started = once(child, 'spawn');
    return child;
  } finally {
    closeSync(fd);
  }
}
async function stop(child) {
  if (child && child.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    if (!await Promise.race([closed.then(() => true), pause(5000, false, { ref: false })])) {
      child.kill('SIGKILL');
      await closed;
    }
  }
}

const base = `http://127.0.0.1:${await availablePort()}`;
function http(path, options = {}) {
  return fetch(base + path, { redirect: 'error', signal: AbortSignal.timeout(15000), ...options });
}
async function read(path, status = 200) {
  const response = await http(path);
  const body = await response.text();
  assert.equal(response.status, status, body.slice(0, 500));
  assert.ok(!body.includes(primary) && !body.includes(linked) && !body.includes(secondary), 'Local paths stay on the server');
  assert.ok(!body.includes(unpublishedContent), 'Untracked contents stay on disk');
  return body ? JSON.parse(body) : null;
}
function mcp(managementToken) {
  let id = 0;
  let session;
  async function request(method, params, notification = false) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' };
    if (managementToken) headers.Authorization = `Bearer ${managementToken}`;
    if (session) headers['Mcp-Session-Id'] = session;
    const requestId = ++id;
    const response = await http('/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: requestId }), method, params }),
    });
    session = response.headers.get('Mcp-Session-Id') || session;
    const body = await response.text();
    let message;
    if (response.ok && !notification) {
      if (response.headers.get('content-type')?.includes('text/event-stream')) {
        message = body.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => JSON.parse(line.slice(5).trim())).find(item => item.id === requestId);
      } else {
        message = JSON.parse(body);
      }
    }
    return { status: response.status, message };
  }
  async function call(name, input, expectation = 'success') {
    const reply = await request('tools/call', { name, arguments: input });
    if (expectation === 'forbidden') {
      assert.equal(reply.status, 403, name);
      return;
    }
    const result = reply.message?.result;
    if (expectation === 'rejected') {
      assert.ok(result?.isError || reply.message?.error, `Expected MCP rejection for ${name}`);
      return;
    }
    assert.equal(reply.status, 200, name);
    assert.ok(result && !result.isError, `${name}: ${JSON.stringify(reply.message)}`);
    if (result.structuredContent) return result.structuredContent;
    const content = result.content.map(item => item.text).join('\n');
    try { return JSON.parse(content); } catch { return content; }
  }
  return {
    call,
    async initialize() {
      const result = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'task-git-fixture', version: '1' } });
      assert.equal(result.status, 200);
      assert.equal(result.message?.result?.protocolVersion, '2025-06-18');
      assert.ok((await request('notifications/initialized', {}, true)).status < 300);
    },
  };
}
function claimToken(result, expectedId) {
  if (typeof result === 'string') {
    assert.ok(result.includes(`#${expectedId}「`), 'Claimed the expected task');
    return result.match(/claimToken：([a-zA-Z0-9_-]+)/)?.[1];
  }
  assert.equal(result.task.id, expectedId);
  return result.claimToken;
}
function endpoint(taskId, query) {
  const url = `/api/tasks/${taskId}/git`;
  return query ? url + '/diff?' + new URLSearchParams(query) : url;
}

let app, chrome, ws;
try {
  app = runChild('java', ['-jar', jar], {
    cwd: output,
    env: {
      ...testEnv, BOARD_HOST: '127.0.0.1', BOARD_PORT: new URL(base).port,
      BOARD_DB_URL: 'jdbc:h2:file:./data/fixture;DB_CLOSE_ON_EXIT=FALSE',
      BOARD_LOG_FILE: './logs/fixture.log', BOARD_BACKUP_DIR: join(output, 'backup'),
      BOARD_BACKUP_SCHEDULE_ENABLED: 'false', BOARD_MANAGEMENT_TOKEN: token,
      BOARD_GIT_REPOSITORIES: JSON.stringify({ fixture: primary, 'fixture-linked': linked, secondary }),
    },
  }, 'java.log');
  await app.started;
  await eventually(async () => {
    if (app.exitCode !== null) throw new Error('Isolated board exited before startup. See java.log.');
    try { return (await http('/api/health/ready', { signal: AbortSignal.timeout(1000) })).ok; } catch { return false; }
  }, 'Isolated Java readiness');
  const admin = mcp(token);
  const worker = mcp();
  await admin.initialize();
  await worker.initialize();
  const projectName = 'Task Git fixture';
  await admin.call('create_project', { name: projectName });
  await admin.call('create_project', { name: 'Separate project' });
  const projects = await read('/api/projects');
  const projectList = Array.isArray(projects) ? projects : projects.projects;
  const { id: projectId } = projectList.find(project => project.name === projectName);
  const { id: separateId } = projectList.find(project => project.name === 'Separate project');
  const titles = ['Git changes A', 'Shared commit B', 'Unrelated task C'];
  const makeTask = title => ({
    title, description: 'Local Git fixture only', category: 'BACKEND', dependsOnIndexes: [], dependsOnTaskIds: [],
  });
  await admin.call('create_tasks', { projectId, tasks: [makeTask(titles[0]), { ...makeTask(titles[1]), dependsOnIndexes: [1] }] });
  await admin.call('create_tasks', { projectId: separateId, tasks: [makeTask(titles[2])] });
  const listTasks = async id => Object.values((await read(`/api/projects/${id}/board`)).columns).flat();
  const tasks = await listTasks(projectId);
  const [firstTask, secondTask] = titles.slice(0, 2).map(title => tasks.find(task => task.title === title).id);
  const [unrelated] = await listTasks(separateId);
  const unrelatedToken = claimToken(await worker.call('claim_next_task', {
    projectName: 'Separate project', category: 'BACKEND', assignee: 'fixture-blocked',
  }), unrelated.id);
  await worker.call('block_task', { taskId: unrelated.id, claimToken: unrelatedToken,
    reasonType: 'USER_INPUT', detail: 'Waiting for fixture decision',
  });
  const knowledge = await worker.call('submit_knowledge_draft', {
    projectName, kind: 'DECISION', title: 'Fixture checkout convention', content: 'Use approved checkouts.',
    sourceTaskId: firstTask, createdBy: 'fixture-worker',
  });
  await admin.call('review_knowledge', {
    projectName, knowledgeId: knowledge.id, expectedRevision: knowledge.revision, status: 'ACTIVE',
  });

  const registration = { projectId, repositoryKey: 'fixture', name: 'Fixture repository' };
  await worker.call('register_local_git_repository', registration, 'forbidden');
  await admin.call('register_local_git_repository', { ...registration, repositoryKey: '../working repo' }, 'rejected');
  const registered = await admin.call('register_local_git_repository', registration);
  const repositoryId = registered.id ?? registered.repositoryId;
  assert.ok(Number.isSafeInteger(repositoryId));
  const again = await admin.call('register_local_git_repository', registration);
  assert.equal(again.id ?? again.repositoryId, repositoryId);
  const other = await admin.call('register_local_git_repository', { projectId, repositoryKey: 'secondary', name: 'Second repository' });
  const otherRepoId = other.id ?? other.repositoryId;
  await worker.call('link_task_git_repository', { taskId: firstTask, repositoryId }, 'forbidden');
  await admin.call('link_task_git_repository', { taskId: unrelated.id, repositoryId }, 'rejected');
  await admin.call('link_task_git_repository', { taskId: firstTask, repositoryId });
  await admin.call('link_task_git_repository', { taskId: firstTask, repositoryId: otherRepoId });
  await admin.call('link_task_git_repository', { taskId: secondTask, repositoryId });
  const linkedCheckouts = (await read(endpoint(firstTask))).repositories.find(repo => repo.id === repositoryId).worktrees;
  const pinnedCheckout = linkedCheckouts.find(tree => tree.branch === 'fixture-linked');
  const mainCheckout = linkedCheckouts.find(tree => tree.current);
  assert.ok(pinnedCheckout?.id && mainCheckout?.id && pinnedCheckout.id !== mainCheckout.id);
  await admin.call('link_task_git_repository', {
    taskId: firstTask, repositoryId, worktreeId: pinnedCheckout.id, branch: 'fixture-linked',
  });
  const link = (taskId, sha, extras = {}) => admin.call('link_task_git_commit', { taskId, repositoryId, sha, ...extras });
  await worker.call('link_task_git_commit', { taskId: secondTask, repositoryId, sha: secondSha }, 'forbidden');
  await admin.call('link_task_git_commit', { taskId: firstTask, repositoryId, sha: '--help' }, 'rejected');
  for (const sha of [firstSha, secondSha, thirdSha, secondSha]) await link(firstTask, sha, { branch: 'fixture-main' });
  await link(secondTask, secondSha, { branch: 'fixture-branch-removed' });
  git(primary, 'branch', '-d', 'fixture-branch-removed');
  await admin.call('link_task_git_commit', { taskId: firstTask, repositoryId: otherRepoId, sha: otherSha });
  record('MCP authorization and idempotency', 'Manager can bind a configured repository. Worker, unrelated project and invalid key/SHA are rejected.');

  const ownerA = claimToken(await worker.call('claim_next_task', { projectName, category: 'BACKEND', assignee: 'fixture-a' }), firstTask);
  const waiting = await worker.call('claim_next_task', { projectName, category: 'BACKEND', assignee: 'fixture-b' });
  assert.match(waiting, /前置尚未完成/);
  await worker.call('complete_task', {
    taskId: firstTask, claimToken: ownerA, summary: 'Unlock dependent task', commitRef: firstSha,
    verificationResults: [{ name: 'fixture', result: 'PASSED', detail: 'fixture verified' }],
  });
  const ownerB = claimToken(await worker.call('claim_next_task', { projectName, category: 'BACKEND', assignee: 'fixture-b' }), secondTask);
  assert.ok(ownerA && ownerB && ownerA !== ownerB, 'Distinct worker tokens');
  const assertion = { taskId: secondTask, commitRef: 'a'.repeat(40), summary: 'Existing claim evidence', changedFiles: file,
    verificationResults: [{ name: 'fixture check', result: 'PASSED', detail: 'Worker declaration only' }] };
  await worker.call('report_implementation', { ...assertion, claimToken: ownerA }, 'rejected');
  const legacyRef = 'previous-worker-branch';
  await worker.call('report_implementation', { ...assertion, commitRef: legacyRef, claimToken: ownerB });
  assert.equal((await read(endpoint(secondTask))).legacyCommitRef, legacyRef);
  await worker.call('report_implementation', { ...assertion, claimToken: ownerB });
  await worker.call('complete_task', { ...assertion, claimToken: ownerB,
    verificationResults: [{ name: 'fixture', result: 'FAILED', detail: 'intentional failure' }],
  }, 'rejected');
  assert.equal((await read(`/api/projects/${projectId}/tasks/${secondTask}`)).status, 'IN_PROGRESS');
  await worker.call('complete_task', { ...assertion, claimToken: ownerB });
  const detail = await read(`/api/projects/${projectId}/tasks/${secondTask}`);
  assert.equal(detail.status, 'DONE');
  assert.equal(detail.completionEvidence.commitRef, assertion.commitRef);
  assert.equal(detail.completionEvidence.changedFiles, assertion.changedFiles);
  record('Existing lifecycle', 'Agents claim directly. The dependent task waits for its prerequisite, a foreign token and a failed check are rejected, and a valid report closes without signing.');

  const refs = await read(endpoint(firstTask));
  assert.equal(refs.repositories.length, 2);
  const activeRepo = refs.repositories.find(repo => repo.id === repositoryId);
  assert.equal(activeRepo.status, 'AVAILABLE');
  assert.equal(activeRepo.linkedWorktree, pinnedCheckout.id);
  assert.equal(activeRepo.linkedBranch, 'fixture-linked');
  assert.deepEqual(activeRepo.commits.map(commit => commit.sha).sort(), [firstSha, secondSha, thirdSha].sort());
  assert.ok(activeRepo.commits.every(commit => commit.verified));
  const linkedTree = activeRepo.worktrees.find(worktree => worktree.branch === 'fixture-linked');
  assert.equal(activeRepo.worktrees.length, 2);
  assert.ok(linkedTree?.id);
  const shared = await read(endpoint(secondTask));
  assert.equal(shared.legacyCommitRef, assertion.commitRef);
  assert.ok(shared.evidenceRefs.includes(legacyRef));
  const sharedRepo = shared.repositories.find(repo => repo.id === repositoryId);
  assert.ok(sharedRepo.commits.some(commit => commit.sha === secondSha && commit.verified));
  const sharedCommit = sharedRepo.commits.find(commit => commit.sha === secondSha);
  assert.equal(sharedCommit?.branch, 'fixture-branch-removed');
  assert.equal(sharedCommit?.branchAvailable, false);
  assert.ok(sharedRepo.commits.some(commit => commit.sha === assertion.commitRef && !commit.verified));
  const mcpSummary = await admin.call('get_task_git_references', { taskId: firstTask });
  assert.equal(mcpSummary.repositories.length, 2);
  assert.equal((await read(endpoint(unrelated.id))).repositories.length, 0);
  const commitDiff = { repositoryId, source: 'COMMIT', sha: secondSha };
  const forbidden = await http(endpoint(unrelated.id, commitDiff));
  assert.ok([403, 404].includes(forbidden.status));
  const forwarded = await http(endpoint(firstTask, commitDiff), { headers: { 'X-Forwarded-For': '203.0.113.50' } });
  assert.equal(forwarded.status, 501);
  const fresh = await http(endpoint(firstTask, commitDiff));
  assert.equal(fresh.headers.get('cache-control'), 'no-store');
  record('Task history and project isolation', 'Two repositories, three distinct commits, a shared full SHA, and a missing reported SHA marked unverified.');

  const changed = await read(endpoint(firstTask, commitDiff));
  const patches = changed.files.map(item => item.patch ?? '').join('\n');
  const unicodeChange = changed.files.find(item => item.path === file);
  assert.ok(unicodeChange, JSON.stringify(changed.files.map(item => item.path)));
  assert.equal(unicodeChange.additions, 2);
  assert.equal(unicodeChange.deletions, 1);
  assert.ok(patches.includes('+updated line two') && patches.includes('-original line'));
  assert.ok(changed.files.some(item => item.path === 'added.txt' && item.additions === 1));
  assert.ok(changed.files.some(item => item.path === 'delete me.txt' && item.deletions === 1));
  assert.ok(changed.files.some(item => item.path === 'new name.txt' && item.oldPath === 'old name.txt'));
  assert.equal(changed.files.find(item => item.path === 'binary.bin')?.binary, true);
  assert.equal((await read(endpoint(firstTask, { ...commitDiff, sha: thirdSha }))).truncated, true);
  assert.equal((await read(endpoint(secondTask, commitDiff))).files.length, changed.files.length);
  const working = { repositoryId, worktreeId: linkedTree.id, source: 'WORKING' };
  const stagedResult = await read(endpoint(firstTask, { ...working, source: 'STAGED' }));
  assert.ok(stagedResult.files.some(item => item.patch?.includes('+staged line')));
  const workingResult = await read(endpoint(firstTask, working));
  assert.ok(workingResult.files.some(item => item.patch?.includes('+unstaged line')));
  assert.deepEqual(workingResult.untracked, ['untracked.env']);
  const stagedDefault = await read(endpoint(firstTask, { repositoryId, source: 'STAGED' }));
  assert.deepEqual(stagedDefault, stagedResult);
  const stagedPrimary = await read(endpoint(firstTask, { repositoryId, source: 'STAGED', worktreeId: mainCheckout.id }));
  assert.equal(stagedPrimary.files.length, 0);
  assert.ok([400, 404].includes((await http(endpoint(firstTask, { ...commitDiff, sha: '--help' }))).status));
  record('Git content and bounds', 'Rename, delete, add, binary and Unicode paths, line counts, bounded large patch, and independent staged/unstaged/untracked results.');

  const chromeProfile = join(output, 'chrome');
  chrome = runChild(chromeBin, [
    '--headless=new', `--user-data-dir=${chromeProfile}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--no-proxy-server', 'about:blank',
  ], { cwd: output, env: testEnv }, 'chrome.log');
  await chrome.started;
  const portFile = join(chromeProfile, 'DevToolsActivePort');
  await eventually(() => existsSync(portFile), 'Fresh Chrome profile');
  const chromePort = readFileSync(portFile, 'utf8').split('\n')[0];
  const target = await (await fetch(`http://127.0.0.1:${chromePort}/json/new?about:blank`, { method: 'PUT' })).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, 'open');
  let sequence = 0;
  const pending = new Map();
  const errors = [];
  const external = [];
  const browserReads = [];
  ws.addEventListener('message', event => {
    const item = JSON.parse(event.data);
    if (item.id && pending.has(item.id)) {
      pending.get(item.id)(item);
    } else if (item.method === 'Runtime.exceptionThrown') {
      errors.push(item.params.exceptionDetails.exception?.description || item.params.exceptionDetails.text);
    } else if (item.method === 'Network.requestWillBeSent') {
      browserReads.push(item.params.request);
    } else if (item.method === 'Fetch.requestPaused') {
      const { request, requestId } = item.params;
      if (new URL(request.url).origin === base) {
        void send('Fetch.continueRequest', { requestId }).catch(error => errors.push(error.message));
      } else {
        external.push(request.url);
        void send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(error => errors.push(error.message));
      }
    }
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome did not respond: ${method}`));
      }, 15000);
      pending.set(id, message => {
        pending.delete(id);
        clearTimeout(timer);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
    return response.result.value;
  }
  async function ready(expression) {
    try {
      await eventually(() => evaluate(expression), expression);
    } catch (error) {
      const detail = await evaluate("document.querySelector('.git-explorer')?.innerText ?? ''");
      throw new Error(`${error.message}\nGit Explorer: ${detail.slice(0, 1800)}`, { cause: error });
    }
  }
  async function click(selector, text) {
    const point = await evaluate(`(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const match = ${JSON.stringify(text ?? null)};
      const target = match === null ? nodes[0] : nodes.find(node => node.textContent.includes(match));
      if (!target) throw new Error('Missing fixture control ' + ${JSON.stringify(selector)});
      target.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = target.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
    await send('Input.dispatchMouseEvent', { ...point, type: 'mousePressed', button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased', button: 'left', clickCount: 1 });
  }
  async function select(selector, value) {
    await ready(`[...document.querySelectorAll(${JSON.stringify(selector + ' option')})].some(option => option.value === ${JSON.stringify(String(value))})`);
    await evaluate(`(() => {
      const target = document.querySelector(${JSON.stringify(selector)});
      target.value = ${JSON.stringify(String(value))};
      target.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }
  async function screenshot(filename) {
    await evaluate("document.querySelector('.git-patch-pane').scrollIntoView({ block: 'center' })");
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(output, filename), Buffer.from(data, 'base64'));
  }
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: 'http://*' }, { urlPattern: 'https://*' }] });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('board.locale', 'en')" });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1024, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: base + '/' });
  await ready(`[...document.querySelectorAll('.project-row')].some(row => row.textContent.includes(${JSON.stringify(projectName)}))`);
  await click('.metric-action.st-BLOCKED');
  await ready("[...document.querySelectorAll('.project-row')].some(row => row.textContent.includes('Separate project'))");
  await ready(`![...document.querySelectorAll('.project-row')].some(row => row.textContent.includes(${JSON.stringify(projectName)}))`);
  await click('.metric-action.st-BLOCKED');
  await ready(`[...document.querySelectorAll('.project-row')].some(row => row.textContent.includes(${JSON.stringify(projectName)}))`);
  await click('.project-row', projectName);
  await ready("!!document.querySelector('.knowledge-tab')");
  await click('.knowledge-tab');
  await ready("document.querySelector('.knowledge-list')?.textContent.includes('Fixture checkout convention')");
  await click('.knowledge-toggle', 'Fixture checkout convention');
  await ready("document.querySelector('.knowledge-view')?.textContent.includes('Use approved checkouts.')");
  await click('.dependencies-tab');
  await ready("!!document.querySelector('.dependency-node')");
  await evaluate("document.querySelector('.dependencies-tab').previousElementSibling.click()");
  await ready("!!document.querySelector('.task-card')");
  record('Existing project navigation', 'The homepage blocker shortcut filters live projects, project knowledge opens a reviewed entry, and the dependency graph remains available.');
  await ready(`[...document.querySelectorAll('.task-card')].some(row => row.textContent.includes(${JSON.stringify(titles[0])}))`);
  await click('.task-card', titles[0]);
  await ready("!!document.querySelector('.git-explorer-toggle')");
  await click('.git-explorer-toggle');
  await select('.git-repository', repositoryId);
  assert.deepEqual((await evaluate("[...document.querySelectorAll('.git-commit option')].map(option => option.value)")).sort(),
    [firstSha, secondSha, thirdSha].sort());
  await select('.git-commit', firstSha);
  await ready("document.querySelector('.git-file-list')?.textContent.includes('old name.txt')");
  await select('.git-commit', thirdSha);
  await ready("!!document.querySelector('.git-error[role=status]') && document.querySelector('.git-file-list')?.textContent.includes('large.txt')");
  await select('.git-commit', secondSha);
  await ready(`[...document.querySelectorAll('.git-file-list button')].some(button => button.textContent.includes(${JSON.stringify(file)}))`);
  await click('.git-file-list button', file);
  await ready("document.querySelector('.git-patch-unified')?.textContent.includes('updated line two')");
  assert.ok(await evaluate("document.querySelector('.git-patch-unified').textContent.includes('original line')"));
  await screenshot('desktop-unified.png');
  await click('.git-layout button:nth-child(2)');
  await ready("document.querySelector('.git-patch-before')?.textContent.includes('original line') && document.querySelector('.git-patch-after')?.textContent.includes('updated line two')");
  assert.ok(await evaluate("!document.querySelector('.git-patch-before').textContent.includes('updated line one') && !document.querySelector('.git-patch-after').textContent.includes('original line')"));
  await screenshot('desktop-side-by-side.png');
  await select('.git-repository', otherRepoId);
  await select('.git-commit', otherSha);
  await ready("document.querySelector('.git-file-list')?.textContent.includes('other.txt')");
  await click('.detail-close');
  await ready("!document.querySelector('.detail-drawer') && !document.querySelector('.detail-backdrop')");
  await click('.task-card', titles[1]);
  await ready("!!document.querySelector('.git-explorer-toggle')");
  await click('.git-explorer-toggle');
  await select('.git-commit', secondSha);
  await ready(`[...document.querySelectorAll('.git-file-list button')].some(button => button.textContent.includes(${JSON.stringify(file)}))`);
  await click('.git-file-list button', file);
  await ready("document.querySelector('.git-patch-pane')?.textContent.includes('updated line two')");
  assert.ok(browserReads.some(request => new URL(request.url).pathname === `/api/tasks/${secondTask}/git/diff`));
  record('Desktop diff viewer', 'Real board navigation, repository and commit selection, distinct old/new panes, and a shared commit visible from both tasks.');

  await click('.detail-close');
  await ready("!document.querySelector('.detail-drawer') && !document.querySelector('.detail-backdrop')");
  await click('.task-card', titles[0]);
  await ready("!!document.querySelector('.git-explorer-toggle')");
  await click('.git-explorer-toggle');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await select('.git-repository', repositoryId);
  await ready("!!document.querySelector('.git-diff-heading button:not([disabled])') && !document.querySelector('.git-diff-heading + .git-error[role=alert]')");
  await select('.git-source', 'STAGED');
  await ready("document.querySelector('.git-line-added')?.textContent.includes('staged line')");
  assert.equal(await evaluate("document.querySelector('.git-worktree').value"), pinnedCheckout.id);
  await select('.git-worktree', mainCheckout.id);
  await ready("!!document.querySelector('.git-diff-heading button:not([disabled])') && !document.querySelector('.git-file-list')");
  await select('.git-worktree', linkedTree.id);
  await ready("document.querySelector('.git-line-added')?.textContent.includes('staged line')");
  await select('.git-source', 'WORKING');
  // The updated file contains both deletion of the staged line and insertion of the unstaged line.
  await ready("document.querySelector('.git-line-added')?.textContent.includes('unstaged line')");
  await ready("document.querySelector('.git-untracked')?.textContent.includes('untracked.env')");
  assert.ok(await evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), 'Patch may scroll locally but page does not overflow');
  assert.ok(await evaluate(`!document.body.textContent.includes(${JSON.stringify(unpublishedContent)})`));
  await click('.git-layout button:nth-child(2)');
  await ready("document.querySelector('.git-patch-before')?.textContent.includes('staged line') && document.querySelector('.git-patch-after')?.textContent.includes('unstaged line')");
  await screenshot('mobile-working-tree.png');
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  assert.ok(browserReads.every(request => request.method === 'GET'));
  assert.deepEqual(readFileSync(linkedIndex), indexBefore, 'Viewing diffs leaves the real Git index unchanged');
  assert.equal(readFileSync(join(linked, file), 'utf8'), 'context first\nunstaged line\ncontext last\n');
  record('Mobile worktree', 'Real linked checkout source and diff layout switching, untracked names only, no page overflow, and no external network.');

  renameSync(secondary, join(output, 'moved second repo'));
  const unavailable = await read(endpoint(firstTask));
  assert.notEqual(unavailable.repositories.find(repo => repo.id === otherRepoId).status, 'AVAILABLE');
  record('Moved repository', 'Previously linked entry stays visible as unavailable.');
} finally {
  ws?.close();
  await stop(chrome);
  await stop(app);
  writeFileSync(join(output, 'results.json'), JSON.stringify(table, null, 2) + '\n');
}
