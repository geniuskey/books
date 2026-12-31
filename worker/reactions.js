import { authorIdentity } from './auth.js';
import { ownerHash } from './ownership.js';
import { notifyAuthorOfReply } from './notify.js';
import { mineColumn } from './manage.js';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Likes on a post or on one of its comments; both only while the post is public.
const likeTargets = {
  post: { table: 'feedback_likes', column: 'feedback_id', visible: "SELECT id FROM feedback WHERE id = ? AND visibility = 'public'" },
  comment: { table: 'feedback_comment_likes', column: 'comment_id', visible: "SELECT id FROM feedback_comments WHERE id = ? AND feedback_id IN (SELECT id FROM feedback WHERE id = ? AND visibility = 'public')" },
};
// A thread keeps the visibility it was authorized under, so a concurrent change cannot widen access.
const thread = 'SELECT id FROM feedback WHERE id = ? AND visibility = ?';

export async function reactions(request, env, headers, match, readBody, ctx) {
  const [, id, resource, commentLikeId] = match;
  const kind = commentLikeId ? 'likes' : resource;
  const reply = (status, data) => new Response(JSON.stringify(data), { status, headers });
  const allowed = kind === 'comments' ? ['GET', 'POST'] : ['GET', 'PUT', 'DELETE'];
  if (!allowed.includes(request.method)) return reply(405, { error: '지원하지 않는 요청입니다.' });
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const reading = request.method === 'GET';
    const limits = reading
      ? [env.INBOX_REQUESTS.limit({ key: `inbox:${ip}` })]
      : [env.SUBMISSIONS.limit({ key: `feedback:${ip}` }), env.TOTAL_SUBMISSIONS.limit({ key: 'feedback' })];
    if ((await Promise.all(limits)).some(result => !result.success)) {
      return new Response(JSON.stringify({ error: '잠시 후 다시 시도해 주세요. 연속 요청을 제한하고 있습니다.' }), { status: 429, headers: { ...headers, 'Retry-After': '60' } });
    }
    const missing = () => reply(404, { error: '공개된 글을 찾을 수 없습니다.' });
    const parent = (await env.DB.prepare('SELECT visibility, owner_hash, author_sub FROM feedback WHERE id = ?').bind(id).all()).results[0];
    // Likes are public-only; private threads are a conversation between the author and the admin.
    if (!parent || (parent.visibility !== 'public' && kind !== 'comments')) return missing();
    let author = null, owner = null;
    if (kind === 'comments') {
      try { author = await authorIdentity(request, env); }
      catch { return reply(401, { error: 'Google 로그인이 만료되었습니다. 다시 로그인해 주세요.' }); }
      try { owner = await ownerHash(request); } catch {}
      if (parent.visibility !== 'public') {
        const permitted = author?.admin || (author && parent.author_sub === author.sub) || (owner && parent.owner_hash === owner);
        if (!permitted) return missing();
      }
    }
    const url = new URL(request.url);
    if (kind === 'comments' && reading) {
      const page = url.searchParams.get('page') || '0';
      const order = url.searchParams.get('order') || 'desc';
      const visitorId = url.searchParams.get('visitorId') || '';
      if (!/^\d{1,5}$/.test(page) || !['asc', 'desc'].includes(order)) return reply(400, { error: '검색 조건을 확인해 주세요.' });
      if (visitorId && !uuid.test(visitorId)) return reply(400, { error: '브라우저 식별 정보를 확인해 주세요.' });
      const direction = order === 'asc' ? 'ASC' : 'DESC';
      const likes = '(SELECT COUNT(*) FROM feedback_comment_likes WHERE comment_id = feedback_comments.id) AS like_count, EXISTS(SELECT 1 FROM feedback_comment_likes WHERE comment_id = feedback_comments.id AND visitor_id = ?) AS liked';
      const { results } = await env.DB.prepare(`SELECT id, nickname, message, created_at, edited_at, is_admin, author_sub IS NOT NULL AS google, ${mineColumn('feedback_comments')}, ${likes} FROM feedback_comments WHERE feedback_id IN (${thread}) ORDER BY created_at ${direction}, id ${direction} LIMIT 21 OFFSET ?`).bind(author?.sub ?? null, owner, visitorId, id, parent.visibility, Number(page) * 20).all();
      return reply(200, { items: results.slice(0, 20), hasMore: results.length > 20 });
    }
    let data;
    if (!reading) {
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply(415, { error: 'JSON 형식으로 보내 주세요.' });
      try { data = JSON.parse(await readBody(request)); }
      catch (error) { return reply(error instanceof RangeError ? 413 : 400, { error: '입력 내용과 길이를 확인해 주세요.' }); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return reply(400, { error: '입력 내용을 확인해 주세요.' });
    }
    if (kind === 'comments') {
      const { id: commentId, nickname = '', message, website = '' } = data;
      if (!uuid.test(commentId) || typeof commentId !== 'string' || typeof nickname !== 'string' || nickname.length > 40 || typeof message !== 'string' || !message.trim() || message.length > 1000 || website !== '') {
        return reply(400, { error: '댓글은 1~1,000자, 닉네임은 40자 이내로 입력해 주세요.' });
      }
      const isAdmin = Boolean(author?.admin);
      // Recheck visibility in the write itself, including concurrent moderation.
      const result = await env.DB.prepare(`INSERT INTO feedback_comments (id, feedback_id, nickname, message, is_admin, author_sub, owner_hash) SELECT ?, id, ?, ?, ?, ?, ? FROM feedback WHERE id = ? AND visibility = ? ON CONFLICT(id) DO NOTHING`).bind(commentId, isAdmin ? '관리자' : nickname.trim(), message.trim(), Number(isAdmin), author?.sub ?? null, owner, id, parent.visibility).run();
      if (result.meta.changes && isAdmin) {
        // Notify once per new admin reply (retries hit ON CONFLICT and change nothing) without delaying the response.
        const post = (await env.DB.prepare('SELECT message, email FROM feedback WHERE id = ? AND is_admin = 0').bind(id).all()).results[0];
        if (post?.email) {
          const sending = notifyAuthorOfReply(env, { email: post.email, post: post.message, reply: message.trim() });
          if (ctx?.waitUntil) ctx.waitUntil(sending); else await sending;
        }
      }
      if (!result.meta.changes) {
        const existing = await env.DB.prepare(`SELECT id FROM feedback_comments WHERE id = ? AND feedback_id IN (${thread})`).bind(commentId, id, parent.visibility).all();
        if (!existing.results.length) return missing();
      }
      return reply(201, { ok: true });
    }
    const visitorId = reading ? url.searchParams.get('visitorId') : data.visitorId;
    if (typeof visitorId !== 'string' || !uuid.test(visitorId)) return reply(400, { error: '브라우저 식별 정보를 확인해 주세요.' });
    const { table, column, visible } = commentLikeId ? likeTargets.comment : likeTargets.post;
    const target = commentLikeId ? [commentLikeId, id] : [id];
    if (commentLikeId && !(await env.DB.prepare(visible).bind(...target).all()).results.length) return reply(404, { error: '댓글을 찾을 수 없습니다.' });
    if (request.method === 'PUT') {
      // "WHERE true" keeps SQLite from reading ON CONFLICT as a join constraint.
      await env.DB.prepare(`INSERT INTO ${table} (${column}, visitor_id) SELECT id, ? FROM (${visible}) WHERE true ON CONFLICT(${column}, visitor_id) DO NOTHING`).bind(visitorId, ...target).run();
    } else if (request.method === 'DELETE') {
      await env.DB.prepare(`DELETE FROM ${table} WHERE visitor_id = ? AND ${column} IN (${visible})`).bind(visitorId, ...target).run();
    }
    const { results } = await env.DB.prepare(`SELECT COUNT(*) AS count, COALESCE(MAX(visitor_id = ?), 0) AS liked FROM ${table} WHERE ${column} IN (${visible})`).bind(visitorId, ...target).all();
    return reply(200, { count: results[0].count, liked: Boolean(results[0].liked) });
  } catch { return reply(503, { error: '지금은 처리하기 어렵습니다. 잠시 후 다시 시도해 주세요.' }); }
}
