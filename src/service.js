import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  collectDiff, currentBranch, headSha, inProgressOperation, isClean, remotes, remoteHeadSha,
  resolveRepo, snapshotWorkspace, upstream,
} from './git.js';
import { parsePlan, parseReview, truncate } from './parse.js';
import { planPrompt, publishPrompt, reviewPrompt } from './prompts.js';

export const ACTIVE_STATUSES = new Set(['planning', 'awaiting_execution', 'reviewing', 'changes_requested', 'approved', 'publishing']);
const REVIEWABLE = new Set(['awaiting_execution', 'changes_requested', 'approved']);
const ID_RE = /^cr_[a-z0-9]{6,32}$/;
const iso = (ms) => new Date(ms).toISOString();
const cleanMessage = (error) => String(error?.message ?? error ?? 'unknown error').slice(0, 2000);
const nextRunId = () => `cr_${randomBytes(6).toString('hex')}`;

function runsDir(gitDir) {
  return path.join(gitDir, 'dsh-cross-review', 'runs');
}

function validId(runId) {
  if (typeof runId !== 'string' || !ID_RE.test(runId)) throw new Error('runId 格式无效');
  return runId;
}

async function saveRun(run, gitDir) {
  const dir = runsDir(gitDir);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${run.id}.json`);
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(run, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

async function loadRun(gitDir, runId) {
  validId(runId);
  let raw;
  try { raw = await fs.readFile(path.join(runsDir(gitDir), `${runId}.json`), 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error(`找不到协作运行 ${runId}；请确认它在当前仓库中且 ID 正确`);
    throw error;
  }
  return JSON.parse(raw);
}

async function listRuns(gitDir) {
  let names = [];
  try { names = await fs.readdir(runsDir(gitDir)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const runs = [];
  for (const name of names) {
    if (!/^cr_[a-z0-9]{6,32}\.json$/.test(name)) continue;
    try { runs.push(JSON.parse(await fs.readFile(path.join(runsDir(gitDir), name), 'utf8'))); } catch { /* ignore partial foreign file */ }
  }
  return runs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function nextAction(run) {
  const last = run.rounds.at(-1);
  if (last?.verdict === 'invalid' && ['awaiting_execution', 'changes_requested'].includes(run.status)) {
    if (/修改了工作区/.test(last.error ?? '')) {
      return '上轮复核无效：外部复核者修改了工作区。请 DSH 检查实际 diff，恢复不应有的改动，然后重新调用 cross_review_review。';
    }
    return '上轮复核无效：复核回复格式不合法，未批准任何内容。直接再次调用 cross_review_review 重试。';
  }
  switch (run.status) {
    case 'planning': return '外部代理正在制定方案。等待本次工具调用完成。';
    case 'reviewing': return '外部代理正在复核。等待本次工具调用完成。';
    case 'publishing': return '外部代理正在提交并推送。等待本次工具调用完成。';
    case 'awaiting_execution':
      if (last?.verdict === 'approved' && !run.approval) return '工作区在通过后发生了变化，批准已失效。再次调用 cross_review_review 复核当前状态，通过后才能发布。';
      return '由 DSH 使用自己的工具实施方案并本地验证，不要提交或推送。完成后调用 cross_review_review，提交简短变更摘要与验证结果。';
    case 'changes_requested':
      return '由 DSH 逐项完成最新复核提出的 requiredChange，重新验证后再次调用 cross_review_review。不要修改复核结论或推送。';
    case 'approved':
      return '复核已通过当前工作区指纹。若用户要求交付推送，调用 cross_review_publish；否则向用户报告复核通过。';
    case 'published':
      return '已完成：外部复核者提交并推送了已批准的代码。';
    case 'cancelled':
      return '该协作运行已取消。可以重新调用 cross_review_start 开始新任务。';
    case 'failed':
      return `运行在 ${run.failedStage || '未知'} 阶段失败：${truncate(run.lastError || '未知错误', 600)}。检查工作区后开始新的运行。`;
    default: return '调用 cross_review_status 查看状态。';
  }
}

function summaryView(run) {
  return {
    runId: run.id,
    task: truncate(run.task, 160),
    status: run.status,
    reviewer: run.reviewer,
    branch: run.branch,
    roundCount: run.rounds.length,
    latestVerdict: run.rounds.at(-1)?.verdict ?? null,
    maxRounds: run.maxRounds,
    updatedAt: run.updatedAt,
    nextAction: nextAction(run),
  };
}

function detailView(run, { includeHistory = false, snapshot = null, approvalCurrent = null } = {}) {
  const last = run.rounds.at(-1);
  return {
    ...summaryView(run),
    repoRoot: run.repoRoot,
    baseSha: run.baseSha,
    createdAt: run.createdAt,
    plan: run.plan,
    planWarning: run.planWarning ?? null,
    approvalCurrent,
    approvalFingerprint: run.approval?.fingerprint ?? null,
    workspace: snapshot ? {
      fingerprint: snapshot.fingerprint,
      changedFiles: snapshot.changedFiles,
      diffStat: snapshot.diffStat,
      clean: snapshot.clean,
    } : null,
    latestIssues: last?.issues ?? [],
    latestSummary: last?.summary ?? null,
    lastError: run.lastError ?? null,
    publish: run.publish ?? null,
    rounds: run.rounds.map((round) => {
      const base = {
        number: round.number,
        verdict: round.verdict,
        summary: round.summary ?? '',
        issues: round.issues ?? [],
        nextSteps: round.nextSteps ?? [],
        changedFiles: round.changedFiles ?? [],
        diffStat: round.diffStat ?? '',
        completedAt: round.completedAt ?? null,
        durationMs: round.durationMs ?? null,
        error: round.error ?? null,
      };
      return includeHistory ? { ...base, rawExcerpt: truncate(round.rawResponse ?? '', 4000) } : base;
    }),
  };
}

function parseRounds(value, fallback, cap) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > cap) throw new Error(`maxRounds 必须是 1 到 ${cap} 的整数`);
  return value;
}

export class CrossReviewService {
  constructor({
    invoke,
    now = Date.now,
    newId = nextRunId,
    defaultMaxRounds = 8,
    maxRoundsCap = 30,
    diffLimit = 48000,
    planTimeoutMs = 600000,
    reviewTimeoutMs = 600000,
    publishTimeoutMs = 900000,
  } = {}) {
    if (typeof invoke !== 'function') throw new Error('CrossReviewService requires an invoke function');
    this.invoke = invoke;
    this.now = now;
    this.newId = newId;
    this.defaultMaxRounds = defaultMaxRounds;
    this.maxRoundsCap = maxRoundsCap;
    this.diffLimit = diffLimit;
    this.planTimeoutMs = planTimeoutMs;
    this.reviewTimeoutMs = reviewTimeoutMs;
    this.publishTimeoutMs = publishTimeoutMs;
    this.busy = new Set();
  }

  async _agent(request) {
    try {
      const result = await this.invoke(request);
      if (!result || typeof result.text !== 'string') return { ok: false, text: '', error: '外部代理没有返回文本结果' };
      return result;
    } catch (error) {
      return { ok: false, text: '', error: cleanMessage(error) };
    }
  }

  _touch(run) {
    run.updatedAt = iso(this.now());
  }

  async start({ agent, cwd, task, reviewer = 'codex', maxRounds, signal }) {
    if (typeof task !== 'string' || !task.trim()) throw new Error('task 不能为空');
    if (task.length > 12000) throw new Error('task 过长（上限 12000 字符）');
    if (!['codex', 'cursor'].includes(reviewer)) throw new Error('reviewer 只能是 codex 或 cursor');
    const rounds = parseRounds(maxRounds, this.defaultMaxRounds, this.maxRoundsCap);
    const repo = await resolveRepo(cwd);
    const branch = await currentBranch(repo.repoRoot);
    if (!branch) throw new Error('仓库处于 detached HEAD；请先切换到要发布的分支');
    let baseSha;
    try { baseSha = await headSha(repo.repoRoot); }
    catch { throw new Error('仓库还没有提交。请先创建初始提交，再开始协作运行'); }
    const operation = await inProgressOperation(repo.gitDir);
    if (operation) throw new Error(`仓库正在执行未完成的 Git 操作（${operation}）；请先结束它`);
    if (!(await isClean(repo.repoRoot))) throw new Error('工作区不干净。请先提交、暂存处理或清理未提交修改，确保本次任务从干净基线开始');

    const existing = (await listRuns(repo.gitDir)).find((r) => ACTIVE_STATUSES.has(r.status));
    if (existing) throw new Error(`当前仓库已有未结束的协作运行 ${existing.id}（${existing.status}）。请继续完成它，或用 cross_review_cancel 取消后再开始`);

    const before = await snapshotWorkspace(repo.repoRoot, baseSha);
    const id = this.newId();
    validId(id);
    const at = iso(this.now());
    const run = {
      version: 1,
      id,
      task: task.trim(),
      reviewer,
      repoRoot: repo.repoRoot,
      gitDir: repo.gitDir,
      baseSha,
      branch,
      maxRounds: rounds,
      status: 'planning',
      createdAt: at,
      updatedAt: at,
      plan: null,
      planWarning: null,
      planMeta: null,
      approval: null,
      rounds: [],
      lastError: null,
      publish: null,
      lastPublishAttempt: null,
    };
    this.busy.add(id);
    try {
      await saveRun(run, repo.gitDir);
      const prompt = planPrompt({ task: run.task, reviewer, repoRoot: repo.repoRoot, branch, baseSha });
      const result = await this._agent({ kind: 'plan', reviewer, prompt, cwd: repo.repoRoot, timeoutMs: this.planTimeoutMs, agent, runId: id, signal });
      this._touch(run);
      if (!result.ok) {
        run.status = 'failed';
        run.failedStage = 'plan';
        run.lastError = result.error || '外部规划代理调用失败';
        await saveRun(run, repo.gitDir);
        throw new Error(`制定方案失败：${truncate(run.lastError, 1200)}`);
      }
      if (!result.text.trim()) {
        run.status = 'failed'; run.failedStage = 'plan'; run.lastError = '外部规划代理返回了空结果';
        await saveRun(run, repo.gitDir);
        throw new Error(run.lastError);
      }
      const after = await snapshotWorkspace(repo.repoRoot, baseSha);
      if (after.fingerprint !== before.fingerprint) {
        run.status = 'failed'; run.failedStage = 'plan';
        run.lastError = `规划代理违反只读约定，修改了工作区：${after.changedFiles.join(', ').slice(0, 500)}。请检查并恢复这些改动后再开始新的运行。`;
        run.planMeta = { sessionId: result.sessionId ?? null, durationMs: result.durationMs ?? null };
        await saveRun(run, repo.gitDir);
        throw new Error(run.lastError);
      }
      const parsed = parsePlan(result.text);
      run.plan = parsed.plan;
      run.planWarning = parsed.warning ?? null;
      run.planMeta = { sessionId: result.sessionId ?? null, durationMs: result.durationMs ?? null };
      run.status = 'awaiting_execution';
      run.updatedAt = iso(this.now());
      await saveRun(run, repo.gitDir);
      return {
        ok: true,
        action: 'start',
        runId: id,
        status: run.status,
        reviewer,
        branch,
        baseSha,
        maxRounds: run.maxRounds,
        plan: run.plan,
        warning: run.planWarning,
        nextAction: nextAction(run),
      };
    } finally {
      this.busy.delete(id);
    }
  }

  async review({ agent, cwd, runId, summary, verification, maxRounds, signal }) {
    if (typeof summary !== 'string' || !summary.trim()) throw new Error('summary 不能为空：说明 DSH 做了哪些修改');
    if (typeof verification !== 'string' || !verification.trim()) throw new Error('verification 不能为空：列出实际运行的验证命令与结果，未运行时说明原因');
    if (summary.length > 12000 || verification.length > 12000) throw new Error('summary 或 verification 过长（各上限 12000 字符）');
    const repo = await resolveRepo(cwd);
    const run = await loadRun(repo.gitDir, runId);
    if (this.busy.has(run.id)) throw new Error('该运行正在执行另一项外部代理操作，请等待它完成');
    if (!REVIEWABLE.has(run.status)) {
      if (run.status === 'published') throw new Error('该运行已发布；请开始新的运行来继续修改');
      if (run.status === 'cancelled') throw new Error('该运行已取消');
      if (run.status === 'failed') throw new Error(`该运行已失败：${truncate(run.lastError, 500)}。请开始新的运行`);
      throw new Error(`当前状态 ${run.status} 不能复核`);
    }
    if ((await currentBranch(run.repoRoot)) !== run.branch) throw new Error(`当前分支已不再是 ${run.branch}；请切回原分支后再复核`);
    if (maxRounds !== undefined) {
      const next = parseRounds(maxRounds, run.maxRounds, this.maxRoundsCap);
      if (next < run.maxRounds) throw new Error('不能减少当前运行的复核轮次上限');
      run.maxRounds = next;
    }
    if (run.rounds.length >= run.maxRounds) throw new Error(`复核轮次已达上限 ${run.maxRounds}。如用户同意继续，可在 cross_review_review 中提高 maxRounds（最高 ${this.maxRoundsCap}）`);

    const snapshot = await snapshotWorkspace(run.repoRoot, run.baseSha);
    const last = run.rounds.at(-1);
    if (run.status === 'approved' && run.approval && snapshot.fingerprint === run.approval.fingerprint) {
      throw new Error('当前工作区仍与已通过的复核完全一致。请直接调用 cross_review_publish，或先做出修改再复核');
    }
    if (last?.verdict === 'changes_requested' && snapshot.fingerprint === last.fingerprint) {
      throw new Error('工作区相对上次复核没有任何变化。请先完成 requiredChange 并验证，再重新复核');
    }
    let priorStatus = run.status;
    if (run.status === 'approved') {
      run.approval = null;
      priorStatus = 'awaiting_execution';
    }
    const roundNo = run.rounds.length + 1;
    this.busy.add(run.id);
    run.status = 'reviewing';
    run.lastError = null;
    this._touch(run);
    try {
      await saveRun(run, repo.gitDir);
      const diff = await collectDiff(run.repoRoot, run.baseSha, snapshot, this.diffLimit);
      const prompt = reviewPrompt({ run, roundNo, summary: summary.trim(), verification: verification.trim(), snapshot, diffText: diff.text, truncated: diff.truncated });
      const started = this.now();
      const result = await this._agent({ kind: 'review', reviewer: run.reviewer, prompt, cwd: run.repoRoot, timeoutMs: this.reviewTimeoutMs, agent, runId: run.id, round: roundNo, signal });
      const completedAt = iso(this.now());
      if (!result.ok) {
        run.status = priorStatus;
        run.lastError = `复核代理调用失败：${truncate(result.error || '未知错误', 1200)}`;
        run.updatedAt = completedAt;
        await saveRun(run, run.gitDir);
        throw new Error(run.lastError);
      }
      const after = await snapshotWorkspace(run.repoRoot, run.baseSha);
      const baseRound = {
        number: roundNo,
        requestedAt: iso(started),
        completedAt,
        durationMs: result.durationMs ?? this.now() - started,
        reviewerSessionId: result.sessionId ?? null,
        changedFiles: after.changedFiles,
        diffStat: after.diffStat,
        fingerprint: after.fingerprint,
        rawResponse: truncate(result.text, 24000),
      };
      if (after.fingerprint !== snapshot.fingerprint) {
        const message = `外部复核者在复核期间修改了工作区（${snapshot.changedFiles.join(', ').slice(0, 200) || '无变更'} → ${after.changedFiles.join(', ').slice(0, 300) || '无变更'}）。复核结论已作废；请 DSH 检查实际 diff、恢复不应有的改动，然后重新复核。`;
        run.rounds.push({ ...baseRound, verdict: 'invalid', summary: '', issues: [], nextSteps: [], error: message });
        run.status = priorStatus;
        run.approval = null;
        run.lastError = message;
        this._touch(run);
        await saveRun(run, run.gitDir);
        return {
          ok: true, action: 'review', runId: run.id, status: run.status, reviewer: run.reviewer,
          round: roundNo, verdict: 'invalid', summary: '', issues: [], nextSteps: [],
          nextAction: nextAction(run), roundCount: run.rounds.length, maxRounds: run.maxRounds,
          changedFiles: after.changedFiles, approvalFingerprint: null, warning: message,
          rawExcerpt: truncate(result.text, 3000),
        };
      }
      let parsed;
      try { parsed = parseReview(result.text); }
      catch (error) {
        const message = `复核回复不是有效的判定 JSON：${error.message}。未批准任何改动；请重新调用 cross_review_review。`;
        run.rounds.push({ ...baseRound, verdict: 'invalid', summary: '', issues: [], nextSteps: [], error: message });
        run.status = priorStatus;
        run.approval = null;
        run.lastError = message;
        this._touch(run);
        await saveRun(run, run.gitDir);
        return {
          ok: true, action: 'review', runId: run.id, status: run.status, reviewer: run.reviewer,
          round: roundNo, verdict: 'invalid', summary: '', issues: [], nextSteps: [],
          nextAction: nextAction(run), roundCount: run.rounds.length, maxRounds: run.maxRounds,
          changedFiles: after.changedFiles, approvalFingerprint: null, warning: message,
          rawExcerpt: truncate(result.text, 3000),
        };
      }
      const round = { ...baseRound, ...parsed };
      run.rounds.push(round);
      run.status = parsed.verdict === 'approved' ? 'approved' : 'changes_requested';
      if (parsed.verdict === 'approved') {
        run.approval = { fingerprint: after.fingerprint, round: roundNo, approvedAt: completedAt, reviewer: run.reviewer };
      } else {
        run.approval = null;
      }
      this._touch(run);
      await saveRun(run, run.gitDir);
      return {
        ok: true, action: 'review', runId: run.id, status: run.status, reviewer: run.reviewer,
        round: roundNo, verdict: parsed.verdict, summary: parsed.summary, issues: parsed.issues,
        nextSteps: parsed.nextSteps, nextAction: nextAction(run), roundCount: run.rounds.length,
        maxRounds: run.maxRounds, changedFiles: after.changedFiles,
        approvalFingerprint: run.approval?.fingerprint ?? null, warning: null, rawExcerpt: null,
      };
    } finally {
      this.busy.delete(run.id);
    }
  }

  async publish({ agent, cwd, runId, commitMessage, signal }) {
    if (commitMessage !== undefined && (typeof commitMessage !== 'string' || commitMessage.length > 4000)) throw new Error('commitMessage 必须是不超过 4000 字符的字符串');
    const repo = await resolveRepo(cwd);
    const run = await loadRun(repo.gitDir, runId);
    if (this.busy.has(run.id)) throw new Error('该运行正在执行另一项外部代理操作，请等待它完成');
    if (run.status === 'published') throw new Error(`该运行已发布：${run.publish?.remote}/${run.publish?.remoteBranch} @ ${run.publish?.remoteSha}`);
    if (run.status !== 'approved' || !run.approval) throw new Error(`只有已通过复核的运行才能发布；当前状态为 ${run.status}`);
    if ((await currentBranch(run.repoRoot)) !== run.branch) throw new Error(`当前分支已不再是 ${run.branch}；请切回原分支`);
    const before = await snapshotWorkspace(run.repoRoot, run.baseSha);
    if (before.fingerprint !== run.approval.fingerprint) {
      run.approval = null;
      run.status = 'awaiting_execution';
      run.lastError = '工作区在复核通过后发生了变化，原批准已失效。请重新调用 cross_review_review。';
      this._touch(run);
      await saveRun(run, repo.gitDir);
      throw new Error(run.lastError);
    }
    const names = await remotes(run.repoRoot);
    if (!names.length) throw new Error('仓库没有配置任何 Git 远端。请先添加 remote（例如 git remote add origin <url>）再发布');
    const headBefore = await headSha(run.repoRoot);
    const approvalRound = run.rounds.find((r) => r.number === run.approval.round) ?? run.rounds.at(-1);
    const startedAt = iso(this.now());
    this.busy.add(run.id);
    run.status = 'publishing';
    run.lastError = null;
    this._touch(run);
    try {
      await saveRun(run, repo.gitDir);
      const prompt = publishPrompt({ run, approvalRound, commitMessage: commitMessage?.trim() || undefined, remotes: names });
      const result = await this._agent({ kind: 'publish', reviewer: run.reviewer, prompt, cwd: run.repoRoot, timeoutMs: this.publishTimeoutMs, agent, runId: run.id, signal });
      const completedAt = iso(this.now());
      const attempt = {
        startedAt, completedAt, reviewer: run.reviewer, sessionId: result.sessionId ?? null,
        durationMs: result.durationMs ?? null, ok: false, error: null, summary: truncate(result.text || '', 4000),
      };
      const fail = async (message, invalidateApproval = false) => {
        attempt.error = message;
        run.lastPublishAttempt = attempt;
        run.lastError = message;
        if (invalidateApproval) { run.approval = null; run.status = 'awaiting_execution'; }
        else run.status = 'approved';
        this._touch(run);
        await saveRun(run, run.gitDir);
        throw new Error(message);
      };
      if (!result.ok) return await fail(`发布代理调用失败：${truncate(result.error || '未知错误', 1200)}`);
      const after = await snapshotWorkspace(run.repoRoot, run.baseSha);
      if (after.fingerprint !== run.approval.fingerprint) {
        return await fail(`发布代理使已批准的工作区内容发生了变化（当前 ${after.changedFiles.join(', ').slice(0, 500) || '无变更'}）。批准已失效；请检查改动并重新复核。`, true);
      }
      if (!after.clean) {
        return await fail('外部发布者尚未提交全部已批准改动：git status 仍不干净。批准仍有效；修复后可以再次调用 cross_review_publish。');
      }
      const headAfter = await headSha(run.repoRoot);
      let up;
      try { up = await upstream(run.repoRoot, run.branch); } catch { up = null; }
      if (!up) {
        return await fail('外部发布者没有完成推送或未设置上游分支（upstream）。批准仍有效；请再次调用 cross_review_publish，由外部复核者完成 git push -u。');
      }
      const remoteCheck = await remoteHeadSha(run.repoRoot, up.remote, up.remoteBranch);
      if (!remoteCheck.ok) return await fail(`无法确认远端分支状态：${remoteCheck.error}。批准仍有效；请修复后再次调用 cross_review_publish。`);
      if (remoteCheck.sha !== headAfter) {
        return await fail(`远端 ${up.remote}/${up.remoteBranch} 指向 ${remoteCheck.sha.slice(0, 12)}，但本地 HEAD 是 ${headAfter.slice(0, 12)}。外部发布者未成功推送当前批准提交；请再次发布。`);
      }
      const publish = {
        status: 'verified', commit: headAfter, baseHead: headBefore,
        remote: up.remote, remoteBranch: up.remoteBranch, remoteSha: remoteCheck.sha,
        branch: run.branch, startedAt, completedAt, reviewer: run.reviewer,
        reviewRound: run.approval.round, reviewerSessionId: result.sessionId ?? null,
        durationMs: result.durationMs ?? null, summary: truncate(result.text || '', 4000),
      };
      run.publish = publish;
      run.lastPublishAttempt = { ...attempt, ok: true, error: null };
      run.status = 'published';
      run.lastError = null;
      this._touch(run);
      await saveRun(run, run.gitDir);
      return {
        ok: true, action: 'publish', runId: run.id, status: 'published', reviewer: run.reviewer,
        commit: publish.commit, remote: publish.remote, remoteBranch: publish.remoteBranch,
        branch: publish.branch, remoteSha: publish.remoteSha, summary: publish.summary,
        nextAction: nextAction(run),
      };
    } finally {
      this.busy.delete(run.id);
    }
  }

  async status({ cwd, runId, includeHistory = false }) {
    const repo = await resolveRepo(cwd);
    if (!runId) {
      const runs = await listRuns(repo.gitDir);
      return { ok: true, action: 'status', runId: null, runs: runs.map(summaryView), run: null };
    }
    const run = await loadRun(repo.gitDir, runId);
    let snapshot = null;
    try { snapshot = await snapshotWorkspace(run.repoRoot, run.baseSha); } catch { /* workspace unavailable */ }
    const approvalCurrent = run.approval ? (snapshot ? snapshot.fingerprint === run.approval.fingerprint : null) : null;
    let action = nextAction(run);
    if (run.status === 'approved' && approvalCurrent === false) action = '复核通过后工作区又有改动，批准已失效。请重新调用 cross_review_review，通过后才能发布。';
    const view = detailView(run, { includeHistory: Boolean(includeHistory), snapshot, approvalCurrent });
    view.nextAction = action;
    return { ok: true, action: 'status', runId: run.id, runs: [summaryView(run)], run: view };
  }

  async cancel({ cwd, runId, reason = '' }) {
    const repo = await resolveRepo(cwd);
    const run = await loadRun(repo.gitDir, runId);
    if (this.busy.has(run.id)) throw new Error('该运行正在执行外部代理操作，暂时不能取消；请等待本次调用结束');
    if (run.status === 'published') throw new Error('已发布的运行不能取消');
    if (run.status !== 'cancelled') {
      run.status = 'cancelled';
      run.cancel = { at: iso(this.now()), reason: truncate(String(reason || '').trim(), 1000) };
      run.lastError = null;
      this._touch(run);
      await saveRun(run, run.gitDir);
    }
    return { ok: true, action: 'cancel', runId: run.id, status: 'cancelled', nextAction: nextAction(run) };
  }
}

export { saveRun as _saveRun, loadRun as _loadRun, listRuns as _listRuns, nextAction as _nextAction };
export function fingerprint(text) { return createHash('sha256').update(text).digest('hex'); }
