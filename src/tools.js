const GUIDANCE = `Cross-review loop (Codex / Cursor):
- When the user wants Codex or Cursor to plan, review, or approve a push for code, use this workflow instead of ad-hoc delegation. The external agent is the planner/reviewer; DSH is the only implementer.
- Start with cross_review_start, then implement the returned plan yourself and verify it locally. Do not commit or push at this stage.
- Call cross_review_review with a truthful change summary and the checks you actually ran. If verdict is changes_requested, implement every requiredChange and call cross_review_review again. Repeat until verdict is approved. Do not re-review without changing the workspace.
- Only when approved AND the user explicitly asked to commit/push/publish, call cross_review_publish. Otherwise stop after approval and report; do not push on your own initiative. That tool instructs the same external reviewer to commit and push; the plugin verifies the remote. DSH must not run git commit/push in this workflow; common shell git push commands are blocked while a run is active (not a security sandbox). If the round budget is exhausted, ask the user before raising maxRounds. Use cross_review_cancel only when abandoning a run.`;

const START = {
  name: 'cross_review_start',
  description: 'Start a Codex or Cursor ↔ DSH plan/build/review loop in the current Git repository. The chosen external agent is invoked through the built-in Agents Anywhere bridge and returns an implementation plan without editing files. Requires a clean branch with at least one commit; no other active run in this repository. After success, DSH implements the plan and calls cross_review_review.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      task: { type: 'string', description: 'Complete user task, scope, and acceptance expectations for the external planner.' },
      reviewer: { type: 'string', enum: ['codex', 'cursor'], description: 'External agent that plans, reviews, and finally publishes. Defaults to codex.' },
      maxRounds: { type: 'integer', minimum: 1, maximum: 30, description: 'Maximum review rounds. Defaults to 8; may be raised later only after the user agrees to continue (up to 30).' },
    },
    required: ['task'],
  },
  guidance: { section: 'cross-review-loop', order: 'TOOL_WORKFLOW', text: GUIDANCE },
};

const REVIEW = {
  name: 'cross_review_review',
  description: 'Send the current worktree to an already-started run\'s external reviewer and wait for a verdict. Include what DSH changed and what verification it actually ran. On changes_requested, fix all requiredChange items and call again; on approved, the current workspace fingerprint is approved for cross_review_publish. The reviewer is read-only; if it changes files, the result is invalid.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      runId: { type: 'string', description: 'Run id returned by cross_review_start.' },
      summary: { type: 'string', description: 'What DSH changed and how it maps to the plan. Concise and factual.' },
      verification: { type: 'string', description: 'Commands actually run (tests/build/lint) with observed results; if none, explain why.' },
      maxRounds: { type: 'integer', minimum: 1, maximum: 30, description: 'Optional: raise the round limit (only upward, capped at 30) only after the user agrees to continue.' },
    },
    required: ['runId', 'summary', 'verification'],
  },
};

const PUBLISH = {
  name: 'cross_review_publish',
  description: 'Call only when the user explicitly asked to commit, push, or publish the approved code. After an approved review and while the workspace still matches the approved fingerprint, instruct the same external reviewer (Codex or Cursor) to commit and push it. Requires a configured remote. The plugin verifies clean status, upstream, and that the remote branch points at local HEAD before reporting published.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      runId: { type: 'string', description: 'Approved run id.' },
      commitMessage: { type: 'string', description: 'Optional suggested commit message; the external publisher performs the commit.' },
    },
    required: ['runId'],
  },
};

const STATUS = {
  name: 'cross_review_status',
  description: 'Inspect cross-review runs in the current repository. Omit runId for a concise list, or pass runId for plan, rounds, approval validity, last error, and publish result. Set includeHistory=true to include bounded raw reviewer excerpts for a single run.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      runId: { type: 'string', description: 'Optional run id for detailed status.' },
      includeHistory: { type: 'boolean', description: 'Include bounded raw response excerpts per round; only meaningful with runId.' },
    },
  },
};

const CANCEL = {
  name: 'cross_review_cancel',
  description: 'Mark an unfinished cross-review run as cancelled (for example when abandoning the loop or to unblock direct git push after the user decides not to publish through the reviewer). Cannot cancel an active external call or a published run.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      runId: { type: 'string', description: 'Run id to cancel.' },
      reason: { type: 'string', description: 'Optional reason recorded with the cancelled run.' },
    },
    required: ['runId'],
  },
};

const OUTPUT = { schema: { type: 'object', additionalProperties: true }, render: null };
const one = (text) => [{ type: 'text', text }];
const list = (items, fn) => (items ?? []).map(fn).join('\n');
const verdictLabel = (v) => v === 'approved' ? '通过（approved）' : v === 'changes_requested' ? '需要修改（changes_requested）' : v === 'invalid' ? '本次复核无效（invalid）' : String(v);
const STATUS_LABELS = {
  planning: '制定方案中', awaiting_execution: '等待 DSH 实施', reviewing: '复核中',
  changes_requested: '需要修改', approved: '已通过', publishing: '发布中',
  published: '已发布', cancelled: '已取消', failed: '失败',
};
const statusLabel = (s) => STATUS_LABELS[s] ? `${STATUS_LABELS[s]}（${s}）` : String(s);
const severityLabel = (s) => ({ blocker: '阻断', critical: '阻断', major: '重要', minor: '次要', info: '提示' }[s] ?? s);

function renderStart(v) {
  const lines = [
    `运行 ${v.runId} 已建立：外部代理 ${v.reviewer} 给出方案，状态 ${statusLabel(v.status)}。`,
    `分支 ${v.branch} @ ${String(v.baseSha).slice(0, 12)}；复核轮次上限 ${v.maxRounds}。`,
    '', '## 实施方案', v.plan.summary || '(无摘要)', '',
  ];
  if (v.plan.steps.length) lines.push(list(v.plan.steps, (s, i) => `${i + 1}. ${s.title}${s.details ? `\n   ${s.details}` : ''}${s.files?.length ? `\n   文件: ${s.files.join(', ')}` : ''}`));
  else lines.push('(方案未包含可解析的步骤，请根据摘要与原始回复执行或请求新的运行。)');
  if (v.plan.acceptanceCriteria.length) lines.push('', '## 验收标准', list(v.plan.acceptanceCriteria, (x) => `- ${x}`));
  if (v.plan.risks.length) lines.push('', '## 风险与假设', list(v.plan.risks, (x) => `- ${x}`));
  if (v.warning) lines.push('', `注意: ${v.warning}`);
  lines.push('', `下一步: ${v.nextAction}`);
  return lines.join('\n');
}

function renderReview(v) {
  const lines = [
    `复核 ${v.runId} 第 ${v.round} 轮：${verdictLabel(v.verdict)}。当前状态 ${statusLabel(v.status)}，已用 ${v.roundCount}/${v.maxRounds} 轮。`,
  ];
  if (v.warning) lines.push('', `注意: ${v.warning}`);
  if (v.summary) lines.push('', '## 复核摘要', v.summary);
  if (v.issues?.length) {
    lines.push('', '## 发现与必须修改项');
    for (const [i, issue] of v.issues.entries()) {
      lines.push(`${i + 1}. [${severityLabel(issue.severity)}] ${issue.title}${issue.files?.length ? ` (${issue.files.join(', ')})` : ''}`);
      if (issue.details) lines.push(`   说明: ${issue.details}`);
      if (issue.requiredChange) lines.push(`   需要修改: ${issue.requiredChange}`);
    }
  }
  if (v.nextSteps?.length) lines.push('', '## 复核者建议的后续步骤', list(v.nextSteps, (x) => `- ${x}`));
  if (v.rawExcerpt) lines.push('', '## 原始回复摘录', v.rawExcerpt);
  lines.push('', `下一步: ${v.nextAction}`);
  return lines.join('\n');
}

function renderPublish(v) {
  return [
    `已发布并验证：${v.remote}/${v.remoteBranch} @ ${v.remoteSha}`,
    `本地分支: ${v.branch}；提交: ${v.commit}`,
    `外部发布者: ${v.reviewer}；运行: ${v.runId}`,
    v.summary ? `\n外部发布者报告:\n${v.summary}` : '',
    `\n下一步: ${v.nextAction}`,
  ].filter(Boolean).join('\n');
}

function renderStatus(v) {
  if (!v.run) {
    if (!v.runs?.length) return '当前仓库还没有任何 cross-review 运行。';
    return ['当前仓库的 cross-review 运行：', ...v.runs.map((r) => `- ${r.runId} [${statusLabel(r.status)}] ${r.reviewer}，${r.roundCount}/${r.maxRounds} 轮：${r.task}\n  ${r.nextAction}`)].join('\n');
  }
  const r = v.run;
  const lines = [
    `运行 ${r.runId}：${statusLabel(r.status)}（${r.reviewer}，${r.roundCount}/${r.maxRounds} 轮）`,
    `任务: ${r.task}`, `分支: ${r.branch}；基线: ${String(r.baseSha).slice(0, 12)}；仓库: ${r.repoRoot}`,
    '', '## 方案摘要', r.plan?.summary || '(无)',
  ];
  if (r.plan?.steps?.length) lines.push(list(r.plan.steps, (s, i) => `${i + 1}. ${s.title}`));
  if (r.latestIssues?.length) {
    lines.push('', '## 最新一轮待处理问题');
    for (const [i, issue] of r.latestIssues.entries()) lines.push(`${i + 1}. [${severityLabel(issue.severity)}] ${issue.title}\n   需要修改: ${issue.requiredChange}`);
  }
  if (r.workspace) {
    const files = r.workspace.changedFiles?.length ? r.workspace.changedFiles.join(', ') : '(无改动)';
    lines.push('', `## 工作区（未提交=${!r.workspace.clean}）`, `变更文件: ${files}`, `统计: ${r.workspace.diffStat || '(无)'}`);
  }
  lines.push(`批准是否仍匹配当前工作区: ${r.approvalCurrent === null ? '尚无批准' : r.approvalCurrent ? '是' : '否（批准已失效）'}`);
  if (r.rounds.length) {
    lines.push('', '## 复核历史');
    for (const round of r.rounds) {
      lines.push(`- 第 ${round.number} 轮: ${verdictLabel(round.verdict)} — ${round.summary || round.error || ''}`.trim());
      if (v.runId && v.includeHistory && v.run.rounds && round.rawExcerpt) lines.push(`  原始摘录: ${round.rawExcerpt.slice(0, 1000)}`);
    }
  }
  if (r.lastError) lines.push('', `最近错误: ${r.lastError}`);
  if (r.publish) lines.push('', `已发布: ${r.publish.remote}/${r.publish.remoteBranch} @ ${r.publish.remoteSha}`);
  lines.push('', `下一步: ${r.nextAction}`);
  return lines.join('\n');
}

const RENDERERS = {
  start: renderStart, review: renderReview, publish: renderPublish, status: renderStatus,
  cancel: (v) => `运行 ${v.runId} 已取消。\n下一步: ${v.nextAction}`,
};

function defineTool(definition, kind) {
  return {
    ...definition,
    timeoutMs: kind === 'status' || kind === 'cancel' ? 30000 : 900000,
    output: {
      ...OUTPUT,
      render: (_args, value) => one(RENDERERS[kind](value)),
    },
    presentCall: (args) => ({
      card: 'generic',
      title: {
        start: args.reviewer === 'cursor' ? '请 Cursor 制定方案' : '请 Codex 制定方案',
        review: '请求外部代理复核',
        publish: '请复核者提交并推送',
        status: '查看协作复核运行',
        cancel: '取消协作复核运行',
      }[kind],
      kind: kind === 'publish' ? 'execute' : 'other',
      rawInput: args,
    }),
  };
}

export function toolDefinitions(service, { cwdOf } = {}) {
  const shell = (ctx, name, args, exec) => {
    const cwd = cwdOf?.(exec) ?? exec.agent?.session?.header?.cwd ?? process.cwd();
    const signal = exec.signal;
    return ctx[name]({ ...args, agent: exec.agent, cwd, signal });
  };
  return [
    defineTool({ ...START, execute: (args, exec) => shell(service, 'start', args, exec) }, 'start'),
    defineTool({ ...REVIEW, execute: (args, exec) => shell(service, 'review', args, exec) }, 'review'),
    defineTool({ ...PUBLISH, execute: (args, exec) => shell(service, 'publish', args, exec) }, 'publish'),
    defineTool({ ...STATUS, execute: (args, exec) => shell(service, 'status', args, exec) }, 'status'),
    defineTool({ ...CANCEL, execute: (args, exec) => shell(service, 'cancel', args, exec) }, 'cancel'),
  ];
}

export const SHELL_TOOLS = new Set(['pwsh', 'bash', 'sh', 'shell', 'terminal_send', 'terminal_execute', 'run_command', 'exec_command', 'run_shell_command']);

export function isDirectGitPush(toolName, args) {
  if (!SHELL_TOOLS.has(toolName)) return false;
  let text;
  try { text = typeof args === 'string' ? args : JSON.stringify(args); } catch { return false; }
  return /\bgit(?:\.exe)?\b[^\r\n;&|]*\bpush\b/i.test(text);
}
