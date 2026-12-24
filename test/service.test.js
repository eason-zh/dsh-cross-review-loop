import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { blockingRunForCwdSync } from '../src/git.js';
import { CrossReviewService, _loadRun, _saveRun } from '../src/service.js';
import { parseJsonObject, parsePlan, parseReview } from '../src/parse.js';
import { isDirectGitPush } from '../src/tools.js';

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV }).trim();

async function fixture(t, { remote = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-cross-review-test-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const repo = path.join(dir, 'repo');
  await mkdir(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.invalid']);
  await writeFile(path.join(repo, 'app.txt'), 'hello\n', 'utf8');
  git(repo, ['add', 'app.txt']);
  git(repo, ['commit', '-m', 'initial']);
  let bare = null;
  if (remote) {
    bare = path.join(dir, 'remote.git');
    git(dir, ['init', '--bare', bare]);
    git(repo, ['remote', 'add', 'origin', bare]);
  }
  return { dir, repo, bare };
}

function scripted(responses) {
  const calls = [];
  const invoke = async (request) => {
    calls.push(request);
    const next = responses[calls.length - 1];
    if (!next) throw new Error(`unexpected agent call ${calls.length}: ${request.kind}`);
    return typeof next === 'function' ? next(request) : { ok: true, text: next, sessionId: `agent-${calls.length}`, durationMs: 5 };
  };
  return { calls, invoke };
}

const plan = { summary: 'Update greeting', steps: [{ title: 'Edit app.txt', details: 'Change greeting to hi', files: ['app.txt'] }], acceptance_criteria: ['app.txt contains hi'], risks: [] };
const approve = { verdict: 'approved', summary: 'Looks correct', issues: [], next_steps: [] };
const changes = { verdict: 'changes_requested', summary: 'Greeting is still wrong', issues: [{ severity: 'major', title: 'Wrong greeting', details: 'It says hello', files: ['app.txt'], required_change: 'Change hello to hi' }], next_steps: ['Update app.txt'] };

test('parse helpers accept fenced JSON and reject unrecognized verdicts', () => {
  assert.deepEqual(parseJsonObject('prose\n```json\n{"verdict":"approved","summary":"ok"}\n```'), { verdict: 'approved', summary: 'ok' });
  assert.equal(parseReview('```json\n{"verdict":"approve","summary":"ok"}\n```').verdict, 'approved');
  assert.equal(parseReview(JSON.stringify(changes)).issues[0].requiredChange, 'Change hello to hi');
  assert.throws(() => parseReview('{"verdict":"maybe"}'), /no recognizable verdict/);
  assert.equal(parsePlan(JSON.stringify(plan)).structured, true);
  assert.equal(parsePlan('free-form plan text').structured, false);
});

test('guard matcher covers common shell tools without blocking edits', () => {
  assert.equal(isDirectGitPush('pwsh', { command: 'git push origin main' }), true);
  assert.equal(isDirectGitPush('bash', { command: 'git -C repo push -u origin HEAD' }), true);
  assert.equal(isDirectGitPush('write', { content: 'git push' }), false);
  assert.equal(isDirectGitPush('pwsh', { command: 'git status' }), false);
});

test('full loop: plan, changes requested, fix, approve, reviewer publishes', async (t) => {
  const { repo, bare } = await fixture(t, { remote: true });
  const fake = scripted([
    async (req) => { assert.match(req.prompt, /PHASE: PLAN/); assert.equal(req.reviewer, 'cursor'); return { ok: true, text: JSON.stringify(plan), sessionId: 'plan-session' }; },
    async (req) => { assert.match(req.prompt, /PHASE: REVIEW/); return { ok: true, text: 'Here is the result:\n```json\n' + JSON.stringify(changes) + '\n```', sessionId: 'review-1' }; },
    async (req) => { assert.match(req.prompt, /Change hello to hi/); assert.match(req.prompt, /app\.txt/); assert.match(req.prompt, /now hi/); return { ok: true, text: JSON.stringify(approve), sessionId: 'review-2' }; },
    async (req) => {
      assert.match(req.prompt, /designated external publisher/);
      assert.match(req.prompt, /Do not edit, create, delete, or reformat source files/);
      git(req.cwd, ['add', '-A']);
      git(req.cwd, ['commit', '-m', 'test: approved change']);
      git(req.cwd, ['push', '-u', 'origin', 'HEAD']);
      return { ok: true, text: 'Committed and pushed; verified with ls-remote.', sessionId: 'publish-session' };
    },
  ]);
  const service = new CrossReviewService({ invoke: fake.invoke });
  const started = await service.start({ agent: {}, cwd: repo, task: 'Change greeting to hi', reviewer: 'cursor', maxRounds: 3 });
  assert.equal(started.status, 'awaiting_execution');
  assert.match(started.runId, /^cr_[a-z0-9]+$/);
  assert.equal(started.plan.steps[0].title, 'Edit app.txt');
  assert.equal(started.nextAction.includes('cross_review_review'), true);
  assert.equal(blockingRunForCwdSync(repo)?.id, started.runId);

  // The first review happens after DSH edits the file.
  await writeFile(path.join(repo, 'app.txt'), 'hello edited\n', 'utf8');
  const r1 = await service.review({ agent: {}, cwd: repo, runId: started.runId, summary: 'Edited greeting', verification: 'cat app.txt' });
  assert.equal(r1.verdict, 'changes_requested');
  assert.equal(r1.status, 'changes_requested');
  assert.equal(fake.calls[1].kind, 'review');
  assert.match(fake.calls[1].prompt, /hello edited/);

  await assert.rejects(() => service.review({ agent: {}, cwd: repo, runId: started.runId, summary: 'No-op', verification: 'none' }), /没有任何变化/);
  await writeFile(path.join(repo, 'app.txt'), 'now hi\n', 'utf8');
  const r2 = await service.review({ agent: {}, cwd: repo, runId: started.runId, summary: 'Changed greeting to hi', verification: 'node --test: pass' });
  assert.equal(r2.verdict, 'approved');
  assert.equal(r2.status, 'approved');
  assert.equal(r2.approvalFingerprint.length, 64);
  assert.equal(fake.calls[2].kind, 'review');
  assert.match(fake.calls[2].prompt, /Change hello to hi/);
  assert.match(fake.calls[2].prompt, /now hi/);

  const pub = await service.publish({ agent: {}, cwd: repo, runId: started.runId, commitMessage: 'Change greeting' });
  assert.equal(pub.status, 'published');
  assert.equal(pub.remote, 'origin');
  assert.equal(pub.remoteBranch, 'main');
  assert.equal(pub.remoteSha, git(repo, ['rev-parse', 'HEAD']));
  assert.equal(git(bare, ['rev-parse', 'refs/heads/main']), pub.remoteSha);
  assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal(blockingRunForCwdSync(repo), null);
  const saved = await _loadRun(git(repo, ['rev-parse', '--absolute-git-dir']), started.runId);
  assert.equal(saved.rounds.length, 2);
  assert.equal(saved.publish.reviewRound, 2);
  assert.match(fake.calls[3].prompt, /Suggested commit message: Change greeting/);
  await assert.rejects(() => service.publish({ agent: {}, cwd: repo, runId: started.runId }), /已发布/);
});

test('start requires a clean repository; approved fingerprint invalidates on later edits', async (t) => {
  const { repo } = await fixture(t);
  const fake = scripted([JSON.stringify(plan), JSON.stringify(approve), JSON.stringify(approve)]);
  const service = new CrossReviewService({ invoke: fake.invoke });
  await writeFile(path.join(repo, 'app.txt'), 'dirty\n', 'utf8');
  await assert.rejects(() => service.start({ agent: {}, cwd: repo, task: 'x' }), /工作区不干净/);
  assert.equal(fake.calls.length, 0);
  git(repo, ['checkout', '--', 'app.txt']);
  const run = await service.start({ agent: {}, cwd: repo, task: 'Make a change' });
  await writeFile(path.join(repo, 'new.txt'), 'new file\n', 'utf8');
  const ok = await service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'Added new file', verification: 'inspected it' });
  assert.equal(ok.verdict, 'approved');
  // No remote: publishing reports a concrete error and keeps the approval.
  await assert.rejects(() => service.publish({ agent: {}, cwd: repo, runId: run.runId }), /没有配置任何 Git 远端/);
  // Change after approval invalidates the approval during publish.
  await writeFile(path.join(repo, 'new.txt'), 'changed after approval\n', 'utf8');
  await assert.rejects(() => service.publish({ agent: {}, cwd: repo, runId: run.runId }), /原批准已失效/);
  let st = await service.status({ cwd: repo, runId: run.runId });
  assert.equal(st.run.status, 'awaiting_execution');
  assert.equal(st.run.approvalCurrent, null);
  await writeFile(path.join(repo, 'new.txt'), 'final\n', 'utf8');
  const re = await service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'Finalized file', verification: 'checked content' });
  assert.equal(re.verdict, 'approved');
  st = await service.status({ cwd: repo, runId: run.runId, includeHistory: true });
  assert.equal(st.run.approvalCurrent, true);
  assert.equal(st.run.rounds.length, 2);
  await assert.rejects(() => service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'x', verification: 'y' }), /直接调用 cross_review_publish/);
});

test('invalid reviewer output or reviewer edits never approve; retries are allowed', async (t) => {
  const { repo } = await fixture(t);
  const fake = scripted([
    JSON.stringify(plan),
    'not json at all',
    async (req) => { await writeFile(path.join(req.cwd, 'reviewer-edit.txt'), 'bad\n', 'utf8'); return { ok: true, text: JSON.stringify(approve) }; },
    JSON.stringify(changes),
  ]);
  const service = new CrossReviewService({ invoke: fake.invoke });
  const run = await service.start({ agent: {}, cwd: repo, task: 'Add a feature' });
  await writeFile(path.join(repo, 'feature.txt'), 'v1\n', 'utf8');
  const bad = await service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'Added feature', verification: 'none' });
  assert.equal(bad.verdict, 'invalid');
  assert.equal(bad.status, 'awaiting_execution');
  assert.match(bad.nextAction, /格式不合法/);
  assert.doesNotMatch(bad.nextAction, /requiredChange/);
  // Same workspace may be retried after a malformed response.
  const tampered = await service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'Added feature', verification: 'none' });
  assert.equal(tampered.verdict, 'invalid');
  assert.match(tampered.warning, /修改了工作区/);
  assert.equal(tampered.status, 'awaiting_execution');
  assert.equal(tampered.approvalFingerprint, null);
  assert.match(tampered.nextAction, /修改了工作区/);
  assert.doesNotMatch(tampered.nextAction, /requiredChange/);
  // Reviewer-created file is still part of the next review; a real verdict can then be considered.
  const next = await service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'Added feature; reviewer file present', verification: 'none' });
  assert.equal(next.verdict, 'changes_requested');
  assert.equal(next.status, 'changes_requested');
});

test('publish must be verified: a publisher that only claims success is rejected and can retry', async (t) => {
  const { repo, bare } = await fixture(t, { remote: true });
  let publishCalls = 0;
  const fake = scripted([
    JSON.stringify(plan),
    JSON.stringify(approve),
    async () => { publishCalls++; return { ok: true, text: 'I pushed it, trust me' }; },
    async (req) => {
      publishCalls++;
      git(req.cwd, ['add', '-A']);
      git(req.cwd, ['commit', '-m', 'publish retry']);
      git(req.cwd, ['push', '-u', 'origin', 'HEAD']);
      return { ok: true, text: 'pushed for real' };
    },
  ]);
  const service = new CrossReviewService({ invoke: fake.invoke });
  const run = await service.start({ agent: {}, cwd: repo, task: 'Improve app' });
  await writeFile(path.join(repo, 'app.txt'), 'improved\n', 'utf8');
  const reviewed = await service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'Improved', verification: 'read file' });
  assert.equal(reviewed.verdict, 'approved');
  await assert.rejects(() => service.publish({ agent: {}, cwd: repo, runId: run.runId }), /尚未提交全部已批准改动/);
  let st = await service.status({ cwd: repo, runId: run.runId });
  assert.equal(st.run.status, 'approved');
  assert.equal(st.run.approvalCurrent, true);
  const ok = await service.publish({ agent: {}, cwd: repo, runId: run.runId });
  assert.equal(ok.status, 'published');
  assert.equal(ok.remoteSha, git(bare, ['rev-parse', 'refs/heads/main']));
  assert.equal(publishCalls, 2);
});

test('cancel unblocks a run and status lists runs', async (t) => {
  const { repo } = await fixture(t);
  const service = new CrossReviewService({ invoke: scripted([JSON.stringify(plan)]).invoke });
  const run = await service.start({ agent: {}, cwd: repo, task: 'Plan only' });
  const listed = await service.status({ cwd: repo });
  assert.equal(listed.runs.length, 1);
  assert.equal(listed.run, null);
  const cancelled = await service.cancel({ cwd: repo, runId: run.runId, reason: 'not needed' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(blockingRunForCwdSync(repo), null);
  await assert.rejects(() => service.cancel({ cwd: repo, runId: '../escape' }), /runId 格式无效/);
  // The cancelled run is terminal and cannot be reviewed.
  await assert.rejects(() => service.review({ agent: {}, cwd: repo, runId: run.runId, summary: 'x', verification: 'y' }), /已取消/);
});

test('plan failure is persisted and leaves no blocking run', async (t) => {
  const { repo } = await fixture(t);
  const service = new CrossReviewService({ invoke: async () => ({ ok: false, text: '', error: 'bridge offline' }) });
  await assert.rejects(() => service.start({ agent: {}, cwd: repo, task: 'Do work' }), /制定方案失败.*bridge offline/);
  const runs = (await service.status({ cwd: repo })).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'failed');
  assert.equal(blockingRunForCwdSync(repo), null);
});
