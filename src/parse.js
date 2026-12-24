const stripAnsi = (text) => String(text).replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');

export function parseJsonObject(input) {
  const text = stripAnsi(input).replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('empty reviewer response');
  const direct = (s) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch { return null; }
  };
  const whole = direct(text);
  if (whole) return whole;
  const candidates = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const m of text.matchAll(fence)) {
    const v = direct(m[1].trim());
    if (v) candidates.push(v);
  }
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0, inString = false, escape = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (escape) escape = false;
        else if (c === '\\') escape = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        const v = direct(text.slice(start, i + 1));
        if (v) candidates.push(v);
        break;
      }
    }
  }
  const verdict = [...candidates].reverse().find((v) => 'verdict' in v || 'review' in v);
  if (verdict) return verdict;
  const plan = [...candidates].reverse().find((v) => 'steps' in v || 'plan' in v || 'summary' in v || 'objective' in v);
  if (plan) return plan;
  if (candidates.length) return candidates.at(-1);
  throw new Error('reviewer response did not contain a JSON object');
}

const arr = (v) => Array.isArray(v) ? v : v == null ? [] : [v];
const str = (v, d = '') => typeof v === 'string' ? v.trim() : v == null ? d : typeof v === 'object' ? JSON.stringify(v) : String(v);
const strings = (v) => arr(v).map((x) => str(typeof x === 'object' ? (x.title || x.summary || x.details || JSON.stringify(x)) : x)).filter(Boolean);

export function parsePlan(input) {
  const raw = stripAnsi(input).trim();
  let obj;
  try { obj = parseJsonObject(raw); } catch (e) {
    return { plan: { summary: raw.slice(0, 1200), steps: [], acceptanceCriteria: [], risks: [] }, structured: false, warning: `复核者没有返回合法的 JSON 方案（${e.message}）；已把原始回复保留为摘要。` };
  }
  if (obj.plan && typeof obj.plan === 'object' && !Array.isArray(obj.plan)) obj = { ...obj, ...obj.plan };
  const stepsRaw = arr(obj.steps ?? obj.plan ?? []);
  const steps = stepsRaw.map((s, i) => {
    if (typeof s === 'string') return { title: s.trim() || `Step ${i + 1}`, details: '', files: [] };
    if (!s || typeof s !== 'object') return { title: String(s), details: '', files: [] };
    return {
      title: str(s.title ?? s.name ?? s.action, `Step ${i + 1}`),
      details: str(s.details ?? s.description ?? s.instructions ?? s.how ?? ''),
      files: strings(s.files ?? s.paths).map(String),
    };
  }).filter((s, i) => s.title || s.details || stepsRaw[i] !== undefined);
  const plan = {
    summary: str(obj.summary ?? obj.overview ?? obj.objective ?? obj.goal) || raw.slice(0, 1200),
    steps,
    acceptanceCriteria: strings(obj.acceptance_criteria ?? obj.acceptanceCriteria ?? obj.acceptance ?? obj.definition_of_done),
    risks: strings(obj.risks ?? obj.risks_and_questions ?? obj.assumptions),
  };
  const warning = steps.length ? undefined : '复核者方案没有可解析的步骤；请检查方案摘要与原始回复。';
  return { plan, structured: steps.length > 0, ...(warning ? { warning } : {}) };
}

const normVerdict = (v) => {
  const s = str(v).toLowerCase().replace(/[\s-]+/g, '_');
  if (['approved', 'approve', 'pass', 'passed', 'lgtm', 'accept', 'accepted'].includes(s)) return 'approved';
  if (['changes_requested', 'change_requested', 'request_changes', 'reject', 'rejected', 'needs_changes', 'needs_work', 'failed'].includes(s)) return 'changes_requested';
  return null;
};
const normSeverity = (v) => {
  const s = str(v).toLowerCase();
  if (['blocker', 'critical', 'fatal'].includes(s)) return 'blocker';
  if (['minor', 'nit', 'suggestion', 'info'].includes(s)) return s === 'info' ? 'info' : 'minor';
  return 'major';
};

export function parseReview(input) {
  let obj = parseJsonObject(input);
  if (obj.review && typeof obj.review === 'object' && !Array.isArray(obj.review)) obj = { ...obj, ...obj.review };
  const verdict = normVerdict(obj.verdict ?? obj.decision ?? obj.status ?? obj.result);
  if (!verdict) throw new Error('reviewer JSON has no recognizable verdict (expected approved or changes_requested)');
  const summary = str(obj.summary ?? obj.overall ?? obj.conclusion ?? obj.assessment);
  const rawIssues = arr(obj.issues ?? obj.required_changes ?? obj.findings ?? obj.problems);
  let issues = rawIssues.map((x, i) => {
    if (typeof x === 'string') return { severity: 'major', title: x.slice(0, 140), details: x, files: [], requiredChange: x };
    if (!x || typeof x !== 'object') return { severity: 'major', title: String(x), details: String(x), files: [], requiredChange: String(x) };
    const title = str(x.title ?? x.summary ?? x.name ?? x.message, `Issue ${i + 1}`);
    const details = str(x.details ?? x.description ?? x.reason ?? x.message ?? x.explanation ?? title);
    return {
      severity: normSeverity(x.severity ?? x.level),
      title,
      details,
      files: strings(x.files ?? x.paths ?? x.locations),
      requiredChange: str(x.required_change ?? x.requiredChange ?? x.required ?? x.fix ?? x.action ?? x.recommendation, '') || details || title,
    };
  });
  if (verdict === 'changes_requested' && issues.length === 0) {
    issues = [{ severity: 'major', title: 'Reviewer requested changes', details: summary || 'The reviewer did not itemize the required changes. Request a fresh review with concrete findings.', files: [], requiredChange: summary || 'Address the concerns in the review summary and request another review.' }];
  }
  let nextSteps = strings(obj.next_steps ?? obj.nextSteps ?? obj.instructions);
  if (verdict === 'changes_requested' && nextSteps.length === 0) nextSteps = issues.map((i) => i.requiredChange);
  return { verdict, summary, issues, nextSteps };
}

export function truncate(text, max = 4000) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n… [truncated ${s.length - max} chars]` : s;
}

export const _internal = { stripAnsi };
