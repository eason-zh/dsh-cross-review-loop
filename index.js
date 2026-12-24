import { randomUUID } from 'node:crypto';
import { blockingRunForCwdSync } from './src/git.js';
import { CrossReviewService } from './src/service.js';
import { isDirectGitPush, toolDefinitions } from './src/tools.js';

export const name = 'cross-review-loop';
export const inject = ['tools', 'subagents'];

const agentLabel = (id) => id === 'cursor' ? 'Cursor' : 'Codex';

function outputText(output) {
  return (output ?? []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
}

function childFailureDetail(ctx, childId) {
  if (!childId) return '';
  try {
    const child = ctx.get('agents')?.get(childId);
    const events = child?.session?.snapshotEvents?.() ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event?.type !== 'turn/end' || event.data?.reason?.kind !== 'error') continue;
      const message = event.data.reason.error?.message ?? event.data.reason.error?.code;
      if (message) return String(message).slice(0, 1200);
    }
    if (child?.lastError?.message) return String(child.lastError.message).slice(0, 1200);
  } catch { /* error detail is best-effort */ }
  return '';
}

function withAgentHint(message) {
  const text = String(message ?? '');
  if (/workspace trust|not trusted|untrusted/i.test(text)) {
    return `${text}\n该工作目录尚未被所选外部代理信任。请在 Cursor/Codex 中打开并信任该目录，或在 Agents Anywhere 中为该代理启用所需信任/访问权限后重试。插件不会自行修改代理的信任设置。`;
  }
  return text;
}

async function askConnectorAgent(ctx, request) {
  const subagents = ctx.get('subagents');
  if (!subagents) return { ok: false, text: '', error: 'subagent 服务不可用' };
  if (!subagents.getProvider('spawn')) return { ok: false, text: '', error: 'DSH 的 spawn 子代理提供者不可用' };
  if (!request.agent) return { ok: false, text: '', error: '缺少发起调用的 DSH 会话' };
  const controller = new AbortController();
  let timedOut = false;
  const abortFromCaller = () => controller.abort(request.signal?.reason ?? new Error('已取消'));
  if (request.signal?.aborted) abortFromCaller();
  else request.signal?.addEventListener('abort', abortFromCaller, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`等待 ${agentLabel(request.reviewer)} 超时（${Math.round(request.timeoutMs / 1000)} 秒）`));
  }, request.timeoutMs);
  let activation;
  const started = Date.now();
  const verb = request.kind === 'plan' ? 'plan' : request.kind === 'review' ? `review round ${request.round}` : 'commit and push';
  try {
    activation = await subagents.startActivation({
      provider: 'spawn',
      childId: randomUUID(),
      label: `${agentLabel(request.reviewer)} cross-review: ${verb}`,
      prompt: [{ type: 'text', text: request.prompt }],
      parent: request.agent,
      cwd: request.cwd,
      agentOptions: { provider: 'connector', model: request.reviewer },
      signal: controller.signal,
      delivery: 'parent',
    });
    const result = await activation.result;
    let text = outputText(result?.output);
    if (!text && result?.structured !== undefined) text = JSON.stringify(result.structured);
    if (result?.stopReason && result.stopReason !== 'completed') {
      const detail = childFailureDetail(ctx, activation.childId) || result.diagnostic || 'no diagnostic';
      const genericFailure = result.stopReason === 'error' && /UNKNOWN|Subagent failure|no diagnostic/i.test(detail);
      const explanation = genericFailure
        ? '\n外部代理未能启动或模型请求失败。常见原因：尚未登录、尚未信任该工作目录（Cursor 常见 "Workspace Trust Required"）、或 Agents Anywhere 桥接/所选代理未正常运行。请检查代理状态与工作区信任后重试。'
        : '';
      return {
        ok: false, text, sessionId: activation.childId, durationMs: Date.now() - started,
        error: `${agentLabel(request.reviewer)} 未完成（${result.stopReason}）: ${withAgentHint(detail)}${explanation}`,
      };
    }
    if (!text) {
      return { ok: false, text, sessionId: activation.childId, durationMs: Date.now() - started, error: `${agentLabel(request.reviewer)} 返回了空结果` };
    }
    return { ok: true, text, sessionId: activation.childId, durationMs: Date.now() - started };
  } catch (error) {
    const reason = withAgentHint(error?.name === 'AbortError' || timedOut || controller.signal.aborted
      ? (timedOut ? `等待 ${agentLabel(request.reviewer)} 超时（${Math.round(request.timeoutMs / 1000)} 秒）` : `调用 ${agentLabel(request.reviewer)} 已取消`)
      : `无法调用 ${agentLabel(request.reviewer)}：${error?.message ?? String(error)}`);
    return { ok: false, text: '', sessionId: activation?.childId ?? null, durationMs: Date.now() - started, error: reason };
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', abortFromCaller);
    if (activation) {
      try { await activation.dispose(); } catch { /* best effort cleanup */ }
    }
  }
}

export function apply(ctx) {
  const workingDirectory = ctx.get('workingDirectory');
  const cwdOf = (exec) => {
    const cwd = workingDirectory?.get(exec.agent.session) ?? exec.agent?.session?.header?.cwd;
    if (!cwd) throw new Error('无法确定当前会话的工作目录');
    return cwd;
  };

  let service;
  const invoke = async (request) => {
    if (!service) throw new Error('cross-review service is not initialized');
    return askConnectorAgent(ctx, request);
  };
  service = new CrossReviewService({ invoke });

  for (const tool of toolDefinitions(service, { cwdOf })) {
    ctx.effect(() => ctx.tools.register(tool));
  }

  ctx.effect(() => ctx.tools.guard((exec) => {
    if (!isDirectGitPush(exec.name, exec.arguments)) return undefined;
    let cwd;
    try { cwd = cwdOf(exec); } catch { return undefined; }
    const active = blockingRunForCwdSync(cwd);
    if (!active) return undefined;
    return `Direct git push is blocked during active cross-review run ${active.id} (${active.status}). Finish the loop with cross_review_publish so the external reviewer (Codex/Cursor) performs the push, or call cross_review_cancel after the user decides not to publish.`;
  }));
}
