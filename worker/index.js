import catalog from '../data/books.json' with { type: 'json' };
import { ownerHash } from './ownership.js';
import { authorIdentity } from './auth.js';
import { inbox } from './inbox.js';
import { reactions } from './reactions.js';
import { manage } from './manage.js';
import { notifyAdminOfPost } from './notify.js';

// 출간된 책과 일부 장을 공개한 집필 중인 책. 책의 주소는 서브도메인 전체이거나 서가의 하위 경로다.
const books = new Map([...catalog.books, ...(catalog.sisterBooks || [])].filter(b => (b.status === 'published' || b.status === 'writing') && b.url).map(b => [b.id, b]));
const inBook = (url, book) => { const base = new URL(book.url); return url.origin === base.origin && url.pathname.startsWith(base.pathname); };
const MAX_BYTES = 16384;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validate(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { id, type, nickname = '', email = '', message, bookId = '', pageUrl = '', website = '', visibility = 'private' } = data;
  if (!['public', 'private'].includes(visibility)) return null;
  if (typeof id !== 'string' || !uuid.test(id) || !['error', 'request', 'cheer'].includes(type)) return null;
  if (![nickname, email, message, bookId, pageUrl, website].every(v => typeof v === 'string')) return null;
  if (!message.trim() || message.length > 3000 || nickname.length > 40 || pageUrl.length > 2048) return null;
  if (email.trim() && (email.trim().length > 254 || !/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(email.trim()))) return null;
  if (bookId && !books.has(bookId)) return null;
  if (pageUrl) {
    try {
      const url = new URL(pageUrl);
      if (!bookId || url.protocol !== 'https:' || !inBook(url, books.get(bookId)) || url.username || url.password) return null;
    } catch { return null; }
  }
  return { id, type, nickname: nickname.trim(), email: email.trim(), message: message.trim(), bookId, pageUrl, website, visibility };
}

export async function readBody(request) {
  if (Number(request.headers.get('content-length')) > MAX_BYTES) throw new RangeError();
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) { await reader.cancel(); throw new RangeError(); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Vary': 'Origin',
    };
    const reply = (status, error, extra = {}) => new Response(JSON.stringify(error ? { error } : { ok: true }), { status, headers: { ...headers, ...extra } });
    if (!origin || !allowed.includes(origin)) return reply(403, '이 사이트에서 접수할 수 없습니다.');
    headers['Access-Control-Allow-Origin'] = origin;
    const path = new URL(request.url).pathname;
    const reaction = path.match(/^\/api\/feedback\/([0-9a-f-]{36})\/(comments|likes|comments\/([0-9a-f-]{36})\/likes)$/i);
    const managed = path.match(/^\/api\/feedback\/([0-9a-f-]{36})(?:\/comments\/([0-9a-f-]{36}))?$/i);
    const isInbox = path === '/api/feedback/mine' || path === '/api/feedback/public' || path === '/api/admin/feedback' || /^\/api\/admin\/feedback\/[0-9a-f-]{36}$/i.test(path);
    if (path !== '/api/feedback' && !isInbox && !reaction && !managed) return reply(404, '요청한 주소를 찾을 수 없습니다.');
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...headers, 'Access-Control-Allow-Methods': managed ? 'PATCH, DELETE, OPTIONS' : reaction ? 'GET, POST, PUT, DELETE, OPTIONS' : isInbox ? 'GET, OPTIONS' : 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Feedback-Owner' } });
    }
    if (reaction) return reactions(request, env, headers, reaction, readBody, ctx);
    if (managed) return manage(request, env, headers, managed, readBody);
    if (isInbox) {
      try {
        const { success } = await env.INBOX_REQUESTS.limit({ key: `inbox:${request.headers.get('CF-Connecting-IP') || 'local'}` });
        if (!success) return reply(429, '잠시 후 다시 확인해 주세요.', { 'Retry-After': '60' });
      } catch { return reply(503, '지금은 조회가 어렵습니다. 잠시 후 다시 확인해 주세요.'); }
      return inbox(request, env, headers);
    }
    if (request.method !== 'POST') return reply(405, '지원하지 않는 요청입니다.', { Allow: 'POST, OPTIONS' });
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply(415, 'JSON 형식으로 보내 주세요.');
    try {
      const [personal, total] = await Promise.all([
        env.SUBMISSIONS.limit({ key: `feedback:${request.headers.get('CF-Connecting-IP') || 'local'}` }),
        env.TOTAL_SUBMISSIONS.limit({ key: 'feedback' }),
      ]);
      if (!personal.success || !total.success) return reply(429, '잠시 후 다시 보내 주세요. 연속 접수를 제한하고 있습니다.', { 'Retry-After': '60' });
      let data;
      try { data = validate(JSON.parse(await readBody(request))); }
      catch (error) { return reply(error instanceof RangeError ? 413 : 400, '글의 길이와 입력 내용을 확인해 주세요.'); }
      if (!data) return reply(400, '글의 길이와 입력 내용을 확인해 주세요.');
      if (data.website) return reply(400, '입력 내용을 확인해 주세요.');
      let owner;
      try { owner = await ownerHash(request); }
      catch { return reply(400, '내 글 확인 정보를 확인해 주세요.'); }
      let author;
      try { author = await authorIdentity(request, env); }
      catch { return reply(401, 'Google 로그인이 만료되었습니다. 다시 로그인해 주세요.'); }
      const isAdmin = Boolean(author?.admin);
      const inserted = await env.DB.prepare('INSERT INTO feedback (id, type, nickname, message, book_id, page_url, visibility, is_admin, owner_hash, email, author_sub) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
        .bind(data.id, data.type, isAdmin ? '관리자' : data.nickname, data.message, data.bookId, data.pageUrl, data.visibility, Number(isAdmin), owner, data.email, author?.sub ?? null).run();
      // Only a newly stored reader post notifies the admin; retries hit ON CONFLICT and change nothing.
      if (inserted.meta?.changes && !isAdmin) {
        const book = books.get(data.bookId);
        const sending = notifyAdminOfPost(env, { ...data, nickname: data.nickname, bookTitle: book?.title || '', signedIn: Boolean(author) });
        if (ctx?.waitUntil) ctx.waitUntil(sending); else await sending;
      }
      return reply(201);
    } catch {
      // Do not log reader messages or identifying request headers.
      return reply(503, '지금은 접수가 어렵습니다. 잠시 후 다시 시도해 주세요.');
    }
  },
};
