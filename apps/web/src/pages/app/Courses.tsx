import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, Circle, Lock, PlayCircle, Youtube } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Alert, Badge, Button, Card, Empty, PageHeader, SafeImg, Spinner } from '../../components/ui';
import { api, ApiError } from '../../lib/api';
import { LIVE } from '../../lib/hooks';
import type { CourseSummary, Lesson } from '../../lib/types';
import { embedUrl, imageUrl, youtubeId, youtubeThumb, youtubeWatchUrl } from '../../lib/video';

export function Courses() {
  const { data, isLoading } = useQuery({ queryKey: ['courses'], queryFn: () => api.get<CourseSummary[]>('/courses'), ...LIVE });
  if (isLoading) return <Spinner />;
  return (
    <>
      <PageHeader title="My Courses" subtitle="Courses included with your package. Upgrade to unlock more." />
      {!data?.length ? (
        <Empty title="No courses published yet" />
      ) : (
        <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {data.map((c) => {
            const progress = c.lessonCount ? Math.round((c.completedCount / c.lessonCount) * 100) : 0;
            return (
              <Link key={c.id} to={`/app/courses/${c.slug}`} className="group flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm transition hover:shadow-md">
                <div className="relative flex h-32 items-center justify-center bg-gradient-to-br from-neutral-900 via-ink to-brand-900">
                  <SafeImg src={imageUrl(c.thumbnailUrl)} className="h-full w-full object-cover" fallback={<PlayCircle className="h-12 w-12 text-brand-300" />} />
                  {c.locked && (
                    <span className="absolute inset-0 flex items-center justify-center bg-slate-900/50 text-sm font-semibold text-white">
                      <Lock className="mr-1 h-4 w-4" /> Locked
                    </span>
                  )}
                </div>
                <div className="flex flex-1 flex-col p-4">
                  {(c.category || c.duration) && <p className="mb-1 text-xs font-medium text-brand-700">{[c.category, c.duration].filter(Boolean).join(' · ')}</p>}
                  <h3 className="font-semibold text-slate-900 group-hover:text-brand-700">{c.title}</h3>
                  <p className="mt-1 line-clamp-2 text-sm text-slate-600">{c.description}</p>
                  <div className="mt-auto pt-4">
                    {c.locked ? (
                      <Badge tone="amber">Requires a higher package</Badge>
                    ) : (
                      <>
                        <div className="h-1.5 rounded-full bg-slate-100">
                          <div className="h-1.5 rounded-full bg-emerald-500" style={{ width: `${progress}%` }} />
                        </div>
                        <p className="mt-1 text-xs text-slate-500">{c.completedCount}/{c.lessonCount} lessons · {progress}%</p>
                      </>
                    )}
                  </div>
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </>
  );
}

export function CourseDetail() {
  const { slug } = useParams();
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({
    queryKey: ['course', slug],
    queryFn: () => api.get<{ title: string; description: string; locked: boolean; lessons: Lesson[] }>(`/courses/${slug}`),
    ...LIVE,
  });
  const [activeId, setActiveId] = useState<string | null>(null);
  const complete = useMutation({
    mutationFn: (id: string) => api.post(`/courses/lessons/${id}/complete`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['course', slug] }),
  });

  // Keep the chosen video selected when the admin reorders lessons during playback.
  const firstId = (data?.lessons.find((l) => !l.locked) ?? data?.lessons[0])?.id;
  useEffect(() => { if (firstId) setActiveId((cur) => (data!.lessons.some((l) => l.id === cur) ? cur : firstId)); }, [firstId, data]);

  if (isLoading) return <Spinner />;
  // A failed background refresh must not close the player; a removed course must.
  if (!data || (error instanceof ApiError && error.status === 404)) return <Alert>{(error as Error)?.message}</Alert>;
  const active = data.lessons.find((l) => l.id === activeId) ?? data.lessons.find((l) => !l.locked) ?? data.lessons[0];
  const embed = active?.videoUrl ? embedUrl(active.videoUrl) : null;
  const watchUrl = active && !active.locked ? youtubeWatchUrl(active.videoUrl) : null;

  return (
    <>
      <Link to="/app/courses" className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800"><ArrowLeft className="h-4 w-4" /> All courses</Link>
      <PageHeader title={data.title} subtitle={data.description} />
      {data.locked && (
        <div className="mb-6">
          <Alert tone="amber">This course needs a higher package. Preview lessons are open. <Link to="/app/upgrade" className="font-semibold underline">Upgrade →</Link></Alert>
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          {active && !active.locked ? (
            <Card>
              {embed ? (
                <div className="-mx-4 -mt-4 aspect-video overflow-hidden rounded-t-xl bg-black sm:mx-0 sm:mt-0 sm:rounded-lg">
                  <iframe key={active.id} src={embed} title={active.title} className="h-full w-full" loading="lazy"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                    referrerPolicy="strict-origin-when-cross-origin" allowFullScreen />
                </div>
              ) : active.videoUrl ? (
                <video key={active.id} src={active.videoUrl} controls playsInline preload="metadata" className="aspect-video w-full rounded-lg bg-black" />
              ) : null}
              <div className="mt-4 flex flex-wrap items-start justify-between gap-3">
                <h2 className="text-lg font-semibold">{active.title}</h2>
                {watchUrl && (
                  <a href={watchUrl} target="_blank" rel="noopener noreferrer"
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-700">
                    <Youtube className="h-4 w-4" /> Watch on YouTube
                  </a>
                )}
              </div>
              {active.content && <p className="mt-2 whitespace-pre-line text-sm leading-relaxed text-slate-700">{active.content}</p>}
              <div className="mt-6">
                {active.completed ? (
                  <Badge tone="green">Completed</Badge>
                ) : (
                  <Button loading={complete.isPending} onClick={() => complete.mutate(active.id)}>
                    <CheckCircle2 className="h-4 w-4" /> Mark as complete
                  </Button>
                )}
              </div>
            </Card>
          ) : (
            <Card>
              <Empty title="Lesson locked"><Link to="/app/upgrade" className="text-brand-600">Upgrade your package</Link> to watch this lesson.</Empty>
            </Card>
          )}
        </div>
        <Card title={`Lessons (${data.lessons.length})`} padded={false}>
          <ul className="divide-y divide-slate-100">
            {data.lessons.map((l, i) => (
              <li key={l.id} className="flex items-center">
                <button
                  onClick={() => { setActiveId(l.id); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
                  className={`flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left text-sm hover:bg-slate-50 ${active?.id === l.id ? 'bg-brand-50' : ''}`}
                >
                  {l.locked ? <Lock className="h-4 w-4 shrink-0 text-slate-400" /> : l.completed ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" /> : <Circle className="h-4 w-4 shrink-0 text-slate-300" />}
                  {youtubeId(l.videoUrl) && <SafeImg src={youtubeThumb(youtubeId(l.videoUrl)!, 'mq')} className="h-10 w-16 shrink-0 rounded object-cover" />}
                  <span className="flex-1">
                    <span className="font-medium text-slate-800">{i + 1}. {l.title}</span>
                    {l.durationMinutes ? <span className="block text-xs text-slate-500">{l.durationMinutes} min{l.isPreview ? ' · preview' : ''}</span> : null}
                  </span>
                </button>
                {!l.locked && youtubeWatchUrl(l.videoUrl) && (
                  <a href={youtubeWatchUrl(l.videoUrl)!} target="_blank" rel="noopener noreferrer" aria-label={`Watch ${l.title} on YouTube`} title="Watch on YouTube" className="shrink-0 px-4 py-3 text-red-600 hover:text-red-700">
                    <Youtube className="h-5 w-5" />
                  </a>
                )}
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}
