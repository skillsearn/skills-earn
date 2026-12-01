import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, Crown, Flame, Gift, Medal, Trophy, Users } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Card, PageHeader, SafeImg, Spinner, Tabs, cx } from '../../components/ui';
import { api, qs } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { formatINR, ordinal } from '../../lib/format';
import type { Leaderboard as Board, LeaderboardEntry, LeaderboardPeriod } from '../../lib/types';

const PERIODS: { value: LeaderboardPeriod; label: string }[] = [
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'monthly', label: 'Monthly' },
];

const MEDAL = {
  1: { label: 'Gold', ring: 'ring-brand-400', bg: 'from-brand-200 via-brand-400 to-brand-600', text: 'text-brand-900', pillar: 'h-28 sm:h-32' },
  2: { label: 'Silver', ring: 'ring-slate-300', bg: 'from-slate-100 via-slate-300 to-slate-400', text: 'text-slate-800', pillar: 'h-20 sm:h-24' },
  3: { label: 'Bronze', ring: 'ring-orange-400', bg: 'from-orange-200 via-orange-400 to-amber-700', text: 'text-orange-950', pillar: 'h-14 sm:h-16' },
} as const;

const tz = { timeZone: 'Asia/Kolkata' } as const;
function periodLabel(b: Pick<Board, 'period' | 'offset' | 'start' | 'end'>) {
  const start = new Date(b.start);
  const last = new Date(new Date(b.end).getTime() - 1);
  const d = (x: Date, o: Intl.DateTimeFormatOptions) => x.toLocaleDateString('en-IN', { ...tz, ...o });
  if (b.period === 'daily') return b.offset === 0 ? 'Today' : b.offset === 1 ? 'Yesterday' : d(start, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  if (b.period === 'weekly') {
    const range = `${d(start, { day: 'numeric', month: 'short' })} – ${d(last, { day: 'numeric', month: 'short' })}`;
    return b.offset === 0 ? `This week · ${range}` : b.offset === 1 ? `Last week · ${range}` : range;
  }
  const month = d(start, { month: 'long', year: 'numeric' });
  return b.offset === 0 ? `This month · ${month}` : month;
}

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

function Avatar({ e, size = 'h-10 w-10 text-sm', ring }: { e: Pick<LeaderboardEntry, 'name' | 'avatarUrl'>; size?: string; ring?: string }) {
  const fallback = (
    <span className={cx('flex shrink-0 items-center justify-center rounded-full bg-linear-to-br from-neutral-700 to-ink font-bold text-brand-200', size, ring && `ring-2 ${ring}`)}>
      {initials(e.name)}
    </span>
  );
  return <SafeImg src={e.avatarUrl} className={cx('shrink-0 rounded-full object-cover', size, ring && `ring-2 ${ring}`)} fallback={fallback} />;
}

function Podium({ top }: { top: LeaderboardEntry[] }) {
  // Visual order: 2nd · 1st · 3rd
  const slots = [top[1], top[0], top[2]];
  return (
    <div className="grid grid-cols-3 items-end gap-2 sm:gap-4">
      {slots.map((e, i) => {
        const rank = (i === 1 ? 1 : i === 0 ? 2 : 3) as 1 | 2 | 3;
        const m = MEDAL[rank];
        if (!e) return <div key={rank} />;
        return (
          <div key={e.userId} className="flex min-w-0 flex-col items-center text-center">
            {rank === 1 && <Crown className="mb-1 h-6 w-6 text-brand-300 drop-shadow" aria-hidden />}
            <div className="relative">
              <Avatar e={e} size={rank === 1 ? 'h-20 w-20 text-xl sm:h-24 sm:w-24' : 'h-14 w-14 text-base sm:h-16 sm:w-16'} ring={m.ring} />
              <span className={cx('absolute -bottom-2 left-1/2 flex h-7 w-7 -translate-x-1/2 items-center justify-center rounded-full bg-linear-to-br text-xs font-extrabold shadow ring-2 ring-ink', m.bg, m.text)}>
                {rank}
              </span>
            </div>
            <p className={cx('mt-4 w-full truncate px-1 text-sm font-semibold', e.isMe ? 'text-brand-300' : 'text-white')}>{e.isMe ? 'You' : e.name}</p>
            <p className="text-sm font-bold text-brand-200 sm:text-base">{formatINR(e.total, true)}</p>
            <div className={cx('mt-2 flex w-full items-start justify-center rounded-t-xl bg-linear-to-b pt-2', m.bg, m.pillar)}>
              <span className={cx('flex items-center gap-1 text-[11px] font-bold uppercase tracking-wide', m.text)}>
                <Medal className="h-3.5 w-3.5" /> {m.label}
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Gift category: the one member with the highest direct income in the period. */
function ActiveIncomeWinner({ b }: { b: Board }) {
  const w = b.topDirect;
  return (
    <section className="mb-6 rounded-2xl border-2 border-brand-400 bg-linear-to-r from-brand-100 via-brand-50 to-white p-5 shadow-sm" aria-label="Highest Active Income">
      <p className="flex items-center gap-2 text-sm font-bold text-brand-900"><Gift className="h-5 w-5 text-brand-600" /> Highest Active Income (Direct Income)</p>
      <p className="mt-0.5 text-xs text-slate-600">{periodLabel(b)} · Direct income of one person only. Generation and turnover income are not counted.</p>
      {w ? (
        <div className="mt-4 flex items-center gap-4">
          <Avatar e={w} size="h-16 w-16 text-lg" ring="ring-brand-400" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-lg font-extrabold text-ink">{w.name}{w.isMe && <span className="ml-2 rounded bg-brand-300 px-1.5 py-0.5 text-[10px] font-bold uppercase text-brand-900">You</span>}</p>
            <p className="text-xs text-slate-500">{w.userCode}</p>
          </div>
          <div className="shrink-0 text-right">
            <Crown className="ml-auto h-6 w-6 text-brand-500" aria-hidden />
            <p className="text-lg font-extrabold text-brand-700">{formatINR(w.total, true)}</p>
          </div>
        </div>
      ) : <p className="mt-3 text-sm text-slate-600">No direct income {b.offset === 0 ? 'yet. Make a direct sale to take this spot.' : 'in this period.'}</p>}
    </section>
  );
}

export function Leaderboard() {
  const { me } = useAuth();
  const [period, setPeriod] = useState<LeaderboardPeriod>('daily');
  const [offset, setOffset] = useState(0);
  const live = offset === 0;
  const q = useQuery({
    queryKey: ['leaderboard', period, offset],
    queryFn: () => api.get<Board>(`/leaderboard${qs({ period, offset })}`),
    placeholderData: keepPreviousData,
    // Current period refreshes on its own; past periods never change.
    refetchInterval: live ? 30_000 : false,
    refetchOnWindowFocus: live,
    staleTime: live ? 15_000 : Infinity,
  });
  const b = q.data;
  const top = b?.entries.slice(0, 3) ?? [];
  const rest = b?.entries.slice(3) ?? [];
  const meInList = b?.entries.some((e) => e.isMe);

  return (
    <>
      <PageHeader title="Leaderboard" subtitle="Top earners ranked by commission income. Keep sharing, keep climbing." />
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Tabs tabs={PERIODS} value={period} onChange={(v) => { setPeriod(v); setOffset(0); }} />
        <div className="flex items-center gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          <button type="button" onClick={() => setOffset((o) => Math.min(400, o + 1))} className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100" aria-label="Previous period">
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="min-w-36 px-1 text-center text-sm font-medium text-slate-700">{b ? periodLabel(b) : '…'}</span>
          <button type="button" disabled={live} onClick={() => setOffset((o) => Math.max(0, o - 1))} className="rounded-lg p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-30" aria-label="Next period">
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {q.error && <div className="mb-4"><Alert>{(q.error as Error).message}</Alert></div>}
      {b && <ActiveIncomeWinner b={b} />}
      {!b ? <Spinner /> : (
        <div className={cx('grid gap-6 lg:grid-cols-[1.2fr_1fr] transition-opacity', q.isPlaceholderData && 'opacity-60')}>
          <section className="relative overflow-hidden rounded-2xl bg-ink px-4 pb-0 pt-6 text-white shadow-xl sm:px-8">
            <div className="pointer-events-none absolute -right-20 -top-24 h-64 w-64 rounded-full bg-brand-400/20 blur-3xl" />
            <div className="pointer-events-none absolute -bottom-24 -left-16 h-56 w-56 rounded-full bg-brand-500/10 blur-3xl" />
            <div className="relative mb-6 flex items-center justify-between gap-2">
              <p className="flex items-center gap-2 text-sm font-semibold text-brand-200"><Trophy className="h-4 w-4" /> {periodLabel(b)}</p>
              {live ? (
                <span className="flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-300">
                  <span className="relative flex h-2 w-2"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" /><span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" /></span>
                  Live
                </span>
              ) : <span className="rounded-full bg-white/10 px-2.5 py-1 text-xs text-neutral-300">Final</span>}
            </div>
            {top.length ? (
              <div className="relative"><Podium top={top} /></div>
            ) : (
              <div className="relative pb-10 pt-4 text-center">
                <Flame className="mx-auto h-10 w-10 text-brand-400" />
                <p className="mt-3 font-semibold">{live ? 'The race is open!' : 'No earnings in this period'}</p>
                <p className="mt-1 text-sm text-neutral-400">{live ? 'Be the first to earn and take the #1 spot.' : 'Try another period.'}</p>
              </div>
            )}
          </section>

          <div className="space-y-4">
            <div className="rounded-2xl border border-brand-200 bg-linear-to-br from-brand-50 to-white p-5 shadow-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-brand-700">Your rank</p>
              {b.me ? (
                <div className="mt-2 flex items-center gap-4">
                  <span className="text-4xl font-extrabold text-ink">{ordinal(b.me.rank)}</span>
                  <div className="min-w-0">
                    <p className="text-sm text-slate-600">of {b.participants} earner{b.participants === 1 ? '' : 's'}</p>
                    <p className="font-bold text-slate-900">{formatINR(b.me.total)}</p>
                  </div>
                </div>
              ) : (
                <p className="mt-2 text-sm text-slate-700">
                  You are not ranked {live ? 'yet' : 'in this period'}. {live && <><Link to="/app" className="font-semibold text-brand-700 underline">Share your referral link</Link> to start earning and join the board.</>}
                </p>
              )}
              {b.me && live && b.entries[b.me.rank - 2] && (
                <p className="mt-3 text-xs text-slate-500">
                  {formatINR(Math.ceil(b.entries[b.me.rank - 2]!.total - b.me.total) + 1, true)} more to move up to {ordinal(b.me.rank - 1)} place.
                </p>
              )}
            </div>

            <Card padded={false} title={<span className="flex items-center gap-2"><Users className="h-4 w-4" /> Rankings</span>} actions={<span className="text-xs text-slate-500">{b.participants} earner{b.participants === 1 ? '' : 's'}</span>}>
              {b.entries.length === 0 ? (
                <p className="p-6 text-center text-sm text-slate-500">No rankings yet.</p>
              ) : (
                <ol className="divide-y divide-slate-100">
                  {(rest.length ? rest : b.entries).map((e) => (
                    <li key={e.userId} className={cx('flex items-center gap-3 px-4 py-3', e.isMe && 'bg-brand-50')}>
                      <span className="w-8 shrink-0 text-center text-sm font-bold text-slate-500">#{e.rank}</span>
                      <Avatar e={e} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold text-slate-900">{e.name}{e.isMe && <span className="ml-1.5 rounded bg-brand-200 px-1.5 py-0.5 text-[10px] font-bold uppercase text-brand-900">You</span>}</span>
                        <span className="block text-xs text-slate-500">{e.userCode}</span>
                      </span>
                      <span className="shrink-0 text-sm font-bold text-slate-900">{formatINR(e.total, true)}</span>
                    </li>
                  ))}
                </ol>
              )}
              {b.me && !meInList && me && (
                <div className="flex items-center gap-3 border-t-2 border-dashed border-slate-200 bg-brand-50 px-4 py-3">
                  <span className="w-8 shrink-0 text-center text-sm font-bold text-slate-500">#{b.me.rank}</span>
                  <Avatar e={{ name: me.fullName, avatarUrl: me.avatarUrl ?? null }} />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">You</span>
                  <span className="text-sm font-bold">{formatINR(b.me.total, true)}</span>
                </div>
              )}
            </Card>
            {!me?.avatarUrl && <p className="text-center text-xs text-slate-500">Add a profile photo in <Link to="/app/profile" className="font-medium text-brand-700 underline">Profile</Link> to stand out on the board.</p>}
          </div>
        </div>
      )}
    </>
  );
}
