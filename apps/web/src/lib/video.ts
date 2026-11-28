/** Video + thumbnail helpers shared by the admin editor, the course player and the public pages. */

/** YouTube video id from any common link: watch, youtu.be, shorts, embed, live, m./music. hosts. */
export function youtubeId(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try { u = new URL(url.trim()); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  const ok = (id: string | null | undefined) => (id && /^[\w-]{11}$/.test(id) ? id : null);
  if (host === 'youtu.be') return ok(u.pathname.split('/')[1]);
  if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') return ok(u.searchParams.get('v'));
    const m = /^\/(?:shorts|embed|live|v)\/([\w-]{11})/.exec(u.pathname);
    return ok(m?.[1]);
  }
  return null;
}

const vimeoId = (url: string) => /vimeo\.com\/(?:video\/)?(\d+)/.exec(url)?.[1] ?? null;
const isDirectVideo = (url: string) => /^https:\/\/\S+\.(mp4|webm|m3u8)(\?\S*)?$/i.test(url.trim());

export type VideoCheck = { ok: true; kind: 'youtube' | 'vimeo' | 'file' } | { ok: false; message: string };

/** Validates a lesson video URL (YouTube, Vimeo or a direct https .mp4/.webm link). Empty = text lesson. */
export function checkVideoUrl(url: string): VideoCheck | null {
  if (!url.trim()) return null;
  if (youtubeId(url)) return { ok: true, kind: 'youtube' };
  if (/youtu\.?be/i.test(url)) return { ok: false, message: 'This YouTube link has no video id. Open the video on YouTube and copy the link from Share.' };
  if (vimeoId(url)) return { ok: true, kind: 'vimeo' };
  if (isDirectVideo(url)) return { ok: true, kind: 'file' };
  return { ok: false, message: 'Paste a YouTube or Vimeo link, or a direct https .mp4 link' };
}

/** Embeddable player URL, or null when the link should play in a <video> tag. */
export function embedUrl(url: string): string | null {
  const yt = youtubeId(url);
  if (yt) return `https://www.youtube-nocookie.com/embed/${yt}?rel=0&modestbranding=1&playsinline=1`;
  const vm = vimeoId(url);
  if (vm) return `https://player.vimeo.com/video/${vm}`;
  return null;
}

/** Canonical "open on YouTube" link: opens the YouTube app on phones, the website on desktop. */
export function youtubeWatchUrl(url: string | null | undefined): string | null {
  const id = youtubeId(url);
  return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

export const youtubeThumb = (id: string, size: 'hq' | 'mq' = 'hq') => `https://i.ytimg.com/vi/${id}/${size}default.jpg`;

/**
 * Image URL to show for a course/lesson. Admins often paste a YouTube video link as the "thumbnail":
 * that is turned into the video's thumbnail image instead of showing a broken image.
 */
export function imageUrl(url: string | null | undefined): string | null {
  if (!url?.trim()) return null;
  const yt = youtubeId(url);
  if (yt) return youtubeThumb(yt);
  return /^https?:\/\//i.test(url.trim()) ? url.trim() : null;
}
