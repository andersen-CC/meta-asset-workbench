import { createSessionProvider } from './session-provider.mjs';
import { CONNECTION_KEY, ENVIRONMENT_KEY } from './runtime-config.mjs';
import { CommentError, commentId, openCommentGraph } from './transports/comment-hide.mjs';
import { isNumericId } from './transports/session-base.mjs';

const key = 'meta.comment-hide.v1';
const interval = 15;
const wait = (ms, signal) => new Promise((resolve, reject) => {
  const cancel = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, ms);
  signal.addEventListener('abort', cancel, { once: true });
});

function begin(job) {
  Object.assign(job, {
    running: true, paused: false, hidden: 0, skipped: 0, failed: 0, posts: 0,
    queue: job.pages.map(page => ({ ...page, ads: [], posts: [] })),
    message: '正在扫描', due: 0
  });
}

function summary(job) {
  if (!job) return undefined;
  const { auto, running, paused, hidden, skipped, failed, posts, message, updatedAt } = job;
  return { auto, running, paused, hidden, skipped, failed, posts, message, updatedAt,
    pageIds: job.pages.map(page => page.id) };
}

// One controller per extension worker. Only cursor progress and one outstanding write survive sleep.
export function createCommentController(api, {
  provider = createSessionProvider({ cookiesApi: api.cookies }),
  connect = openCommentGraph, delay = wait, now = Date.now
} = {}) {
  const area = api.storage.local;
  const load = async () => (await area.get(key))[key];
  const save = job => area.set({ [key]: { ...job, updatedAt: now() } });
  let active;
  let serial = Promise.resolve();

  async function checkAccount(accountId) {
    const config = await area.get([CONNECTION_KEY, ENVIRONMENT_KEY]);
    if (config[ENVIRONMENT_KEY]?.mode !== 'live' || config[CONNECTION_KEY]) {
      throw new CommentError('仅支持已核验的浏览器会话');
    }
    if (await provider.getCurrentUserId() !== accountId || await provider.getActiveProfileId()) {
      throw new CommentError('账号已切换或正以主页身份操作，请切回原账号');
    }
  }

  async function arm(job) {
    if (!job.running && !job.auto) return api.alarms.clear(key);
    // A repeating watchdog survives a worker being killed between checkpoints.
    await api.alarms.create(key, { periodInMinutes: job.running ? 1 : interval });
  }

  async function run(job, signal) {
    const revision = provider.getSessionRevision();
    const guard = async () => {
      signal.throwIfAborted();
      await checkAccount(job.accountId);
      if (revision !== provider.getSessionRevision()) throw new CommentError('登录状态已变化，请重新核验');
      signal.throwIfAborted();
    };
    try {
      const deadline = now() + 140000;
      const graph = await connect({ accountId: job.accountId, pages: job.pages, provider, guard, signal });
      let writes = 0;
      if (job.pending) {
        const { pageId, id } = job.pending;
        const page = job.queue.find(p => p.id === pageId);
        if (!page || !await graph.hidden(page, id)) throw new CommentError('上次操作结果不明，请在主页核验');
        (page.handled ??= []).push(id);
        job.hidden++;
        delete job.pending;
        await save(job);
      }
      // One comment page per turn. Rotate Pages so a busy old post cannot starve other Pages.
      while (job.queue.length && now() < deadline && writes < 40) {
        const page = job.queue[0];
        await guard();
        if (!graph.authorized(page)) {
          job.failed++;
          job.message = '部分主页缺少评论管理权限或主页授权';
          job.queue.shift();
          await save(job);
          continue;
        }
        let done = false;
        if (!page.posts.length) {
          const { ids, next } = await graph.posts(page, !!page.published, page.after);
          page.after = next;
          page.posts = [...new Set(ids)].filter(id => !page.ads.includes(id));
          if (!page.published) page.ads.push(...page.posts);
        }
        if (page.posts.length) {
          const { rows, next } = await graph.comments(page, page.posts[0], page.cursor);
          // Keep only the current slice across worker restarts and the 40-write boundary.
          const handled = page.handled ??= [];
          for (const row of rows) {
            signal.throwIfAborted();
            if (commentId(row.id) && handled.includes(row.id)) continue;
            if (row.is_hidden === true || (row.from?.id && [page.id, page.profileId].includes(row.from.id))) {
              if (commentId(row.id)) handled.push(row.id);
              job.skipped++;
              continue;
            }
            if (row.is_hidden !== false || !isNumericId(row.from?.id) || !commentId(row.id)) {
              if (commentId(row.id)) handled.push(row.id);
              job.failed++;
              job.message = '部分评论缺少作者、编号或可见状态，未操作';
              continue;
            }
            if (writes) await delay(1500, signal);
            await guard();
            job.pending = { pageId: page.id, id: row.id };
            await save(job);
            await graph.hide(page, row.id);
            if (!await graph.hidden(page, row.id)) throw new CommentError('平台未确认隐藏，请先核验');
            handled.push(row.id);
            job.hidden++;
            delete job.pending;
            await save(job);
            writes++;
            if (writes >= 40 || now() >= deadline) return; // reread this page before continuing
          }
          delete page.handled;
          page.cursor = next;
          if (!next) {
            job.posts++;
            page.posts.shift();
          }
        }
        if (!page.posts.length && !page.after) {
          if (page.published) done = true;
          else page.published = true;
        }
        job.queue.shift();
        if (!done) job.queue.push(page);
        await save(job);
      }
      if (job.queue.length) return;
      job.running = false;
      if (!job.posts && job.failed) {
        job.auto = false;
        job.paused = true;
      } else if (!job.failed) {
        job.message = job.posts ? '本轮扫描完成' : '未发现可读取的帖子';
      }
      job.due = now() + interval * 60000;
      await save(job);
      await arm(job);
    } catch (error) {
      job.auto = job.running = false;
      job.paused = true;
      if (error?.refused) delete job.pending;
      if (!signal.aborted && !job.pending) job.failed++;
      job.message = error instanceof CommentError ? error.message : '读取或写入中断，请核验后重试';
      if (job.pending) job.message += '（有一条结果待核验）';
      await save(job);
      await api.alarms.clear(key);
    }
  }

  function launch(job) {
    const controller = new AbortController();
    const done = run(job, controller.signal)
      .catch(() => api.alarms.clear(key))
      .finally(() => { active = undefined; });
    active = { controller, done };
  }

  async function handle({ action, accountId, pages }) {
    if (!api.alarms?.create || api.extension?.inIncognitoContext) throw new CommentError('当前环境不支持后台巡检');
    let job = await load();
    if (action === 'wake') {
      if (active || !job || (!job.running && !job.auto)) return;
      if (!job.running) {
        if (job.due > now()) return;
        begin(job);
        await save(job);
      }
      await arm(job);
      launch(job);
      return;
    }
    if (!isNumericId(accountId)) throw new CommentError('请重新核验账号');
    if (action === 'status') return job?.accountId === accountId ? summary(job) : undefined;
    if (action === 'stop' || action === 'pause') {
      if (action === 'pause' && (!job?.running && !job?.auto)) return;
      if (!job || job.accountId !== accountId) throw new CommentError('当前账号没有任务');
      active?.controller.abort();
      await active?.done;
      job = await load();
      job.running = job.auto = false;
      job.paused = action === 'pause';
      job.queue = [];
      job.message = job.paused ? '工作台触发安全暂停，请重新核验' : '已停止';
      if (job.pending) job.message += '（有一条结果待核验）';
      await save(job);
      await api.alarms.clear(key);
      return summary(job);
    }
    if (!['auto','once'].includes(action) || !Array.isArray(pages) || !pages.length ||
        !pages.every(p => isNumericId(p?.id) && (p.profileId == null || isNumericId(p.profileId)))) {
      throw new CommentError('请勾选有效主页');
    }
    await checkAccount(accountId);
    if (active || (job?.accountId === accountId && (job.running || job.auto))) {
      throw new CommentError('已有隐藏任务，请先停止');
    }
    const unique = new Map(pages.map(({id, profileId}) => [id, { id, profileId: profileId ?? null }]));
    const next = { accountId, pages: [...unique.values()], auto: action === 'auto' };
    begin(next);
    await arm(next);
    await save(next);
    launch(next);
    return summary(next);
  }

  return message => {
    const result = serial.then(() => handle(message));
    serial = result.catch(() => {});
    return result;
  };
}

export function registerCommentHide(api) {
  if (!api.alarms?.onAlarm || api.extension?.inIncognitoContext) return;
  const dispatch = createCommentController(api);
  const wake = () => dispatch({ action: 'wake' }).catch(() => {});
  api.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.type !== 'comment-hide' || sender.id !== api.runtime.id || sender.tab?.incognito ||
        sender.url?.split(/[?#]/)[0] !== api.runtime.getURL('workbench.html') ||
        !['status', 'stop', 'pause', 'once', 'auto'].includes(msg.action)) return;
    dispatch(msg).then(state => reply({ ok: true, state }), e => reply({
      ok: false, error: e instanceof CommentError ? e.message : '无法保存或读取评论任务'
    }));
    return true;
  });
  api.alarms.onAlarm.addListener(alarm => { if (alarm.name === key) wake(); });
  // Rebuild lost alarms without starting any job by default.
  api.storage.local.get(key).then(async result => {
    const job = result[key];
    if ((job?.running || job?.auto) && !await api.alarms.get(key)) {
      await api.alarms.create(key, { periodInMinutes: 1 });
      wake();
    }
  }).catch(() => {});
}
