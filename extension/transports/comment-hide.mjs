// Only Page-scoped reads and an idempotent hide. No comment text, arbitrary routes or URLs from messages.
import { ensureMetaNetRules } from '../net-rules.mjs';
import { ADS_GRAPH_ORIGIN, isNumericId } from './session-base.mjs';

const graph = ADS_GRAPH_ORIGIN + '/v25.0/';
export const commentId = value => typeof value === 'string' && /^\d+(?:_\d+){0,2}$/.test(value);
export class CommentError extends Error {}

function checkResponse(response, body) {
  if (response.ok && body && !body.error) return;
  const code = body?.error?.code;
  if (response.status === 429 || [4, 17, 32, 613, 80001].includes(code)) {
    throw new CommentError('平台限流，稍后再启动');
  }
  if ([190, 459, 368, 2136001].includes(code) || response.status === 401) {
    throw new CommentError('授权失效或平台限制，请先重新核验');
  }
  if ([10, 200, 283].includes(code) || response.status === 403) {
    throw new CommentError('缺少主页评论管理或读取权限');
  }
  const detail = [code, body?.error?.error_subcode].filter(Number.isSafeInteger).join('/');
  const reason = body?.error?.is_transient === true ? '平台暂时不可用' : '平台请求失败';
  throw new CommentError(reason + '（HTTP ' + response.status + (detail ? ' · ' + detail : '') + '）');
}

function list(body, after) {
  if (!Array.isArray(body.data)) throw new CommentError('未返回完整列表');
  // Never follow/store paging.next, which can contain credentials.
  const next = body.paging?.next ? body.paging.cursors?.after : null;
  if (body.paging?.next && (typeof next !== 'string' || !next || next === after ||
      next.length > 4096 || /[?&:\s]|access_token/i.test(next))) {
    throw new CommentError('分页异常，请重新扫描');
  }
  return { rows: body.data, next };
}

export async function openCommentGraph({ accountId, pages, provider, guard, signal, fetchImpl = fetch }) {
  await ensureMetaNetRules();
  async function request(stage, path, token, params, hide = false) {
    await guard();
    const url = new URL(path, graph);
    // Use the same browser-session transport as the verified workbench and Page list.
    // Reads use method=get. The only permitted mutation is is_hidden=true.
    const form = new URLSearchParams(hide ? { is_hidden: 'true' } : { ...params, method: 'get' });
    form.set('access_token', token);
    let body;
    try {
      const response = await fetchImpl(url, {
        method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'include', body: form,
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
      });
      body = await response.json().catch(() => null);
      checkResponse(response, body);
    } catch (error) {
      signal.throwIfAborted();
      // Only static stages and numeric diagnostics may reach the saved task status.
      const reason = error instanceof CommentError ? error.message : '连接中断，请稍后再试';
      const failure = new CommentError(stage + ' · ' + reason);
      if (hide && body?.error) failure.refused = true;
      throw failure;
    }
    await guard();
    return body;
  }

  await guard();
  const auth = await provider.getIdentityToken({ signal });
  if (!auth.ok || auth.data.accountId !== accountId || !auth.data.token) {
    throw new CommentError('无法核验当前账号，请重新登录');
  }
  const userToken = auth.data.token;
  if ((await request('核验个人账号', 'me', userToken, { fields: 'id' })).id !== accountId) {
    throw new CommentError('授权身份与当前账号不匹配');
  }
  const allowed = new Set();
  const wanted = new Set(pages.map(p => p.id));
  let after;
  const seen = new Set();
  do {
    const result = list(await request('读取主页授权', 'me/accounts', userToken, {
      fields: 'id,tasks', limit: '100', ...(after ? { after } : {})
    }), after);
    for (const item of result.rows) {
      if (!wanted.has(item.id) || !Array.isArray(item.tasks)) continue;
      if (item.tasks.some(t => t === 'MODERATE' || t === 'PROFILE_PLUS_MODERATE')) {
        allowed.add(item.id);
      }
    }
    after = result.next;
    if (seen.has(after) || seen.size >= 100) throw new CommentError('主页分页异常');
    seen.add(after);
  } while (after && allowed.size < wanted.size);

  const tokens = new Map();
  async function pageRequest(page, stage, path, params, hide) {
    if (!isNumericId(page.id) || !allowed.has(page.id)) throw new CommentError('缺少主页评论权限或主页授权');
    if (!tokens.has(page.id)) {
      const selected = await request('取得所选主页授权', page.id, userToken, { fields: 'id,access_token' });
      const token = selected.access_token;
      if (selected.id !== page.id || typeof token !== 'string' || !token.trim()) {
        throw new CommentError('所选主页未返回有效授权');
      }
      if ((await request('核验主页身份', 'me', token, { fields: 'id' })).id !== page.id) {
        throw new CommentError('主页授权身份不符');
      }
      tokens.set(page.id, token);
    }
    return request(stage, path, tokens.get(page.id), params, hide);
  }
  return {
    authorized: page => allowed.has(page.id),
    async posts(page, published, cursor) {
      const edge = published ? 'published_posts' : 'ads_posts';
      const result = list(await pageRequest(page, published ? '读取发布帖' : '读取广告帖', page.id + '/' + edge, {
        fields: 'id', limit: '50', ...(!published ? { include_inline_create: 'true' } : {}),
        ...(cursor ? { after: cursor } : {})
      }), cursor);
      const ids = result.rows.map(row => row.id);
      if (ids.some(id => typeof id !== 'string' || !/^\d+_\d+$/.test(id) || !id.startsWith(page.id + '_'))) {
        throw new CommentError('帖子归属不符，已停止');
      }
      return { ids, next: result.next };
    },
    async comments(page, post, cursor) {
      if (!/^\d+_\d+$/.test(post) || !post.startsWith(page.id + '_')) throw new CommentError('帖子归属不符');
      return list(await pageRequest(page, '读取评论', post + '/comments', {
        filter: 'stream', fields: 'id,from{id},is_hidden', limit: '50',
        ...(cursor ? { after: cursor } : {})
      }), cursor);
    },
    async hidden(page, id) {
      if (!commentId(id)) throw new CommentError('评论编号无效');
      const row = await pageRequest(page, '核实隐藏结果', id, { fields: 'id,is_hidden' });
      return row.id === id && row.is_hidden === true;
    },
    async hide(page, id) {
      if (!commentId(id)) throw new CommentError('评论编号无效');
      const result = await pageRequest(page, '隐藏评论', id, null, true);
      if (result.success !== true && result !== true) throw new CommentError('隐藏结果待核验');
    }
  };
}
