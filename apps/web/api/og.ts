/**
 * Link previews for social apps (WhatsApp, Facebook, Telegram, X, LinkedIn…).
 * Their crawlers do not run JavaScript, so vercel.json rewrites crawler requests here and this
 * returns the page's title, description and image as Open Graph / Twitter tags.
 * People are never routed here: browsers get the normal app.
 */
const SITE = 'https://www.skillsearn.in';
const DEFAULT_IMAGE = `${SITE}/og-image.jpg`;
const DEFAULT = {
  title: 'SKILLSEARN — Learn Skills, Earn Income',
  description: 'Learn in-demand skills with short, practical video courses. Gold, Platinum and Diamond plans with referral income.',
};

interface Meta { title: string; description: string; image: string; imageAlt: string; url: string; type: string }
interface CatalogCourse { slug?: string; title: string; description: string | null; thumbnailUrl: string | null }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** YouTube links pasted as thumbnails become the video's thumbnail image. */
function imageUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const yt = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/.exec(url);
  if (yt) return `https://i.ytimg.com/vi/${yt[1]}/hqdefault.jpg`;
  return /^https:\/\//i.test(url) ? url : null;
}

async function courseBySlug(slug: string): Promise<CatalogCourse | null> {
  const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
  const api = (env.API_URL ?? env.VITE_API_URL ?? '').replace(/\/$/, '');
  if (!api) return null;
  try {
    const res = await fetch(`${api}/api/courses/catalog`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const list = (await res.json()) as CatalogCourse[];
    return list.find((c) => c.slug === slug) ?? null;
  } catch {
    return null; // API asleep or down: fall back to the default preview
  }
}

async function metaFor(path: string, params: URLSearchParams): Promise<Meta> {
  const base: Meta = { ...DEFAULT, image: DEFAULT_IMAGE, imageAlt: 'SKILLSEARN logo — Learn · Grow · Earn', url: `${SITE}${path}`, type: 'website' };
  const course = /^\/(?:app\/)?courses\/([a-z0-9-]{3,80})\/?$/.exec(path);
  if (course) {
    const c = await courseBySlug(course[1]);
    if (!c) return { ...base, title: 'Online course · SKILLSEARN' };
    return {
      ...base,
      type: 'article',
      title: `${c.title} · SKILLSEARN`,
      description: clip(c.description?.trim() || `Learn ${c.title} with practical video lessons on SKILLSEARN.`, 200),
      image: imageUrl(c.thumbnailUrl) ?? DEFAULT_IMAGE,
      imageAlt: c.title,
    };
  }
  if (path.startsWith('/register')) {
    const ref = params.get('ref');
    return {
      ...base,
      url: ref ? `${SITE}/register?ref=${encodeURIComponent(ref)}` : base.url,
      title: ref ? "You're invited to join SKILLSEARN" : 'Create your SKILLSEARN account',
      description: 'Join SKILLSEARN: learn practical skills with video courses, and earn referral income when friends join.',
    };
  }
  if (path.startsWith('/login')) return { ...base, title: 'Log in · SKILLSEARN' };
  if (path.startsWith('/terms')) return { ...base, title: 'Terms & Conditions · SKILLSEARN' };
  return base;
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = (url.searchParams.get('path') || '/').replace(/^\/*/, '/');
  const m = await metaFor(path, url.searchParams);
  const sameAsDefault = m.image === DEFAULT_IMAGE;
  const html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8" />
<title>${esc(m.title)}</title>
<meta name="description" content="${esc(m.description)}" />
<link rel="canonical" href="${esc(m.url)}" />
<link rel="icon" href="${SITE}/favicon.ico" />
<meta property="og:type" content="${m.type}" />
<meta property="og:site_name" content="SKILLSEARN" />
<meta property="og:locale" content="en_IN" />
<meta property="og:title" content="${esc(m.title)}" />
<meta property="og:description" content="${esc(m.description)}" />
<meta property="og:url" content="${esc(m.url)}" />
<meta property="og:image" content="${esc(m.image)}" />
<meta property="og:image:secure_url" content="${esc(m.image)}" />
${sameAsDefault ? '<meta property="og:image:type" content="image/jpeg" />\n<meta property="og:image:width" content="1200" />\n<meta property="og:image:height" content="630" />\n' : ''}<meta property="og:image:alt" content="${esc(m.imageAlt)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(m.title)}" />
<meta name="twitter:description" content="${esc(m.description)}" />
<meta name="twitter:image" content="${esc(m.image)}" />
</head><body><h1>${esc(m.title)}</h1><p>${esc(m.description)}</p><p><a href="${esc(m.url)}">Open SKILLSEARN</a></p></body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=0, s-maxage=600, stale-while-revalidate=86400',
    },
  });
}
