import { authorIdentity } from './auth.js';
import { ownerHash } from './ownership.js';

// Who is asking: a verified Google account and/or this browser's owner key. Invalid credentials throw.
export async function requester(request, env) {
  const author = await authorIdentity(request, env);
  let owner = null;
  try { owner = await ownerHash(request); } catch { throw new Error('Invalid owner key'); }
  return { sub: author?.sub ?? null, admin: Boolean(author?.admin), owner };
}
export const owns = (row, who) => Boolean((who.sub && row.author_sub === who.sub) || (who.owner && row.owner_hash === who.owner));
// SQL flag for listings; never exposes the stored identifiers. Binds: sub, owner.
export const mineColumn = table => `COALESCE((${table}.author_sub IS NOT NULL AND ${table}.author_sub = ?) OR (${table}.owner_hash IS NOT NULL AND ${table}.owner_hash = ?), 0) AS mine`;

const TYPES = ['error', 'request', 'cheer'];

// PATCH edits (authors only); DELETE removes (authors or the admin). Visibility never changes here,
// so a private author–admin conversation can never become public.
export async function manage(request, env, headers, match, readBody) {
  const [, postId, commentId] = match;
  const reply = (status, data) => new Response(JSON.stringify(data), { status, headers });
  if (!['PATCH', 'DELETE'].includes(request.method)) return reply(405, { error: '지원하지 않는 요청입니다.' });
  try {
    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    const limits = await Promise.all([env.SUBMISSIONS.limit({ key: `feedback:${ip}` }), env.TOTAL_SUBMISSIONS.limit({ key: 'feedback' })]);
    if (limits.some(result => !result.success)) return new Response(JSON.stringify({ error: '잠시 후 다시 시도해 주세요. 연속 요청을 제한하고 있습니다.' }), { status: 429, headers: { ...headers, 'Retry-After': '60' } });
    let who;
    try { who = await requester(request, env); }
    catch { return reply(401, { error: 'Google 로그인이 만료되었습니다. 다시 로그인해 주세요.' }); }
    const missing = () => reply(404, { error: '글을 찾을 수 없거나 수정할 권한이 없습니다.' });
    const post = (await env.DB.prepare('SELECT id, visibility, owner_hash, author_sub FROM feedback WHERE id = ?').bind(postId).all()).results[0];
    if (!post) return missing();
    const row = commentId
      ? (await env.DB.prepare('SELECT id, owner_hash, author_sub FROM feedback_comments WHERE id = ? AND feedback_id = ?').bind(commentId, postId).all()).results[0]
      : post;
    if (!row) return missing();
    // A comment on a private post is only reachable by that thread's participants.
    if (commentId && post.visibility !== 'public' && !who.admin && !owns(post, who) && !owns(row, who)) return missing();
    const author = owns(row, who);
    if (request.method === 'DELETE') {
      if (!author && !who.admin) return missing();
      if (commentId) {
        await env.DB.prepare('DELETE FROM feedback_comment_likes WHERE comment_id = ?').bind(commentId).run();
        await env.DB.prepare('DELETE FROM feedback_comments WHERE id = ? AND feedback_id = ?').bind(commentId, postId).run();
      } else {
        await env.DB.prepare('DELETE FROM feedback_comment_likes WHERE comment_id IN (SELECT id FROM feedback_comments WHERE feedback_id = ?)').bind(postId).run();
        await env.DB.prepare('DELETE FROM feedback_comments WHERE feedback_id = ?').bind(postId).run();
        await env.DB.prepare('DELETE FROM feedback_likes WHERE feedback_id = ?').bind(postId).run();
        await env.DB.prepare('DELETE FROM feedback WHERE id = ?').bind(postId).run();
      }
      return reply(200, { ok: true });
    }
    if (!author) return missing();
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply(415, { error: 'JSON 형식으로 보내 주세요.' });
    let data;
    try { data = JSON.parse(await readBody(request)); }
    catch (error) { return reply(error instanceof RangeError ? 413 : 400, { error: '입력 내용과 길이를 확인해 주세요.' }); }
    const limit = commentId ? 1000 : 3000;
    const { message, type } = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    if (typeof message !== 'string' || !message.trim() || message.length > limit || (!commentId && type !== undefined && !TYPES.includes(type))) {
      return reply(400, { error: `내용은 1~${limit.toLocaleString('ko-KR')}자로 입력해 주세요.` });
    }
    const now = new Date().toISOString();
    if (commentId) await env.DB.prepare('UPDATE feedback_comments SET message = ?, edited_at = ? WHERE id = ? AND feedback_id = ?').bind(message.trim(), now, commentId, postId).run();
    else await env.DB.prepare('UPDATE feedback SET message = ?, type = COALESCE(?, type), edited_at = ? WHERE id = ?').bind(message.trim(), type ?? null, now, postId).run();
    return reply(200, { ok: true, edited_at: now });
  } catch { return reply(503, { error: '지금은 처리하기 어렵습니다. 잠시 후 다시 시도해 주세요.' }); }
}
