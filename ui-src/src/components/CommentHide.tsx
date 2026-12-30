import { useCallback, useEffect, useRef, useState } from 'react';
import { MessageSquareOff } from 'lucide-react';
import type { PageRow } from '@ext/features/page-workbench.mjs';
import type { WorkbenchSession } from '@ext/session.mjs';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { formatDateTime } from '@/lib/ext-bridge';

type Action = 'status' | 'once' | 'auto' | 'stop';
type Progress = {
  auto: boolean;
  running: boolean;
  paused: boolean;
  pageIds: string[];
  posts: number;
  hidden: number;
  skipped: number;
  failed: number;
  updatedAt: number;
  message: string;
};
type Runtime = {
  sendMessage(request: {
    type: 'comment-hide';
    action: Action;
    accountId: string;
    pages?: { id: string; profileId?: string | null }[];
  }): Promise<{ ok: boolean; error?: string; state?: Progress }>;
};

export function CommentHide({ live, accountId, session, signal, selected, pages, updating }: {
  live: boolean;
  accountId: string;
  session: WorkbenchSession;
  signal: AbortSignal;
  selected: PageRow[];
  pages: PageRow[];
  updating: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [job, setJob] = useState<Progress>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const active = job?.running || job?.auto || job?.paused;

  const send = useCallback(async (action: Action, scope?: PageRow[]) => {
    const revision = ++sequence.current;
    try {
      if (!live || signal.aborted || session.context?.mode !== 'live' || session.context.accountId !== accountId) {
        setError('操作身份已变更，请重新核验。');
        return;
      }
      if (scope && (!scope.length || !session.adapter || session.adapter.platformStops?.current?.() ||
        session.adapterForPersonal().platformStops?.current?.())) {
        setError('工作台已暂停，请先重新核验身份及权限。');
        return;
      }
      const runtime = (globalThis as { chrome?: { runtime?: Runtime } }).chrome?.runtime;
      const result = await runtime?.sendMessage({
        type: 'comment-hide', action, accountId,
        pages: scope?.map(({ pageInternalId, profileId }) => ({ id: pageInternalId, profileId })),
      });
      if (signal.aborted || revision !== sequence.current) return;
      if (!result) throw new Error();
      if (result.ok || result.state) setJob(result.state);
      setError(result.ok ? '' : result.error || '操作失败，请重新检查任务状态。');
    } catch {
      if (!signal.aborted && revision === sequence.current) {
        setError('无法连接扩展后台，请重新打开面板核实任务状态。');
      }
    } finally {
      if (revision === sequence.current) setBusy(false);
    }
  }, [accountId, live, session, signal]);

  useEffect(() => {
    if (!open || !active || busy || error) return;
    // Wait for each reply before scheduling the next status read.
    const timer = window.setTimeout(() => void send('status'), job?.running ? 2500 : 10000);
    return () => window.clearTimeout(timer);
  }, [active, busy, error, job, open, send]);

  function run(action: Action) {
    if (busy) return;
    setBusy(true);
    void send(action, action === 'once' || action === 'auto' ? selected : undefined);
  }

  const disabled = busy || updating || !selected.length || !!error || signal.aborted;
  return (
    <Popover open={open} onOpenChange={(next) => {
      setOpen(next);
      if (next) run('status');
    }}>
      <PopoverTrigger asChild>
        <Button id="page-comment-hide" type="button" variant="ghost" size="sm" disabled={!live}
          title={live ? '管理 Facebook 主页评论' : '模拟模式不执行评论操作'}
          className="gap-1 rounded-[6px] px-2 text-[12.5px] hover:bg-white/[0.08]">
          <MessageSquareOff className="size-3.5 opacity-80" />
          隐藏评论
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} aria-label="隐藏主页评论"
        className="apple-material-popover max-h-[var(--radix-popover-content-available-height)] w-[328px] max-w-[calc(100vw-24px)] overflow-y-auto rounded-xl border-white/10 p-3.5 text-xs leading-5 text-[var(--apple-label-primary)]">
        <div>
          <h3 className="text-[13px] font-semibold">隐藏 Facebook 用户评论</h3>
          <p className="text-[var(--apple-label-secondary)]">
            处理可读取的广告帖和主页发布帖，含回复。保留主页自己的发言。隐藏后，作者及其好友仍可能看见。
          </p>
        </div>
        {job && (
          <div role="status" className="rounded-lg bg-white/[0.06] px-2.5 py-2 tabular-nums">
            <div className="flex items-center justify-between gap-2">
              <strong>{job.paused ? '已暂停' : job.running ? '处理中' : job.auto ? '自动巡检中' : '上次结果'}</strong>
              {job.updatedAt > 0 && <span className="text-[11px] text-[var(--apple-label-secondary)]">{formatDateTime(job.updatedAt)}</span>}
            </div>
            {active && <p className="max-h-16 overflow-auto break-all">
              {job.auto ? '每 15 分钟' : '本次'} · {job.pageIds.map(id => pages.find(p => p.pageInternalId === id)?.name || id).join('、')}
            </p>}
            <p>帖子 {job.posts} · 已隐藏 {job.hidden} · 跳过 {job.skipped} · 失败 {job.failed}</p>
            {job.message && <p className={job.paused || job.failed ? 'text-amber-300' : 'text-[var(--apple-label-secondary)]'}>{job.message}</p>}
          </div>
        )}
        {error && <p role="alert" className="text-amber-300">{error}</p>}
        {active ? (
          <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => run('stop')}>
            停止全部评论任务
          </Button>
        ) : (
          <>
            <p className="max-h-20 overflow-auto break-all border-t border-white/10 pt-2">
              {selected.length ? `已选 ${selected.length} 个主页 · ${selected.map(p => p.name || p.pageInternalId).join('、')}` : '请先在列表中勾选主页。'}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={() => run('once')}>立即隐藏一次</Button>
              <Button type="button" size="sm" disabled={disabled} onClick={() => run('auto')}>开启自动巡检</Button>
            </div>
            <span className="text-[11px] text-[var(--apple-label-secondary)]">自动巡检会立即执行，每轮结束 15 分钟后再检查。手动取消隐藏的评论也会再次隐藏。</span>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
