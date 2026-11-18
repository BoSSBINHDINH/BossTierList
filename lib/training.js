'use strict';
// Mục Training: bài đăng thuê người / tìm người giao lưu. Không cần đăng nhập.
// Người đăng nhập Discord ID và/hoặc SĐT để người khác liên hệ.
// Khi đăng, server trả về một "manage token" (chỉ lưu hash) để người đăng tự xóa bài từ trình duyệt của họ.

const crypto = require('node:crypto');

const MODES = ['sword', 'netpot', 'smp', 'uhc', 'axe', 'vanilla', 'mace', 'pot'];
const POST_LIFETIME_DAYS = 30;
const MAX_POSTS_PER_IP_PER_DAY = 5;
const COOLDOWN_SECONDS = 20;
const MIN_PRICE = 1000;
const MAX_PRICE = 10000000;

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function cleanText(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, max);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || (req.socket && req.socket.remoteAddress) || 'unknown';
}

// Chặn request ghi từ trang web khác (spam chéo trang): cùng origin + header tự đặt.
function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin) {
    let host = '';
    try { host = new URL(origin).host; } catch {}
    const expected = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const extra = (process.env.CORS_ORIGINS || process.env.WEB_ORIGIN || '').split(',').map(v => v.trim()).filter(Boolean);
    if (host !== expected && !extra.includes(origin)) throw httpError(403, 'Origin không được phép.');
  }
  if (req.headers['x-requested-with'] !== 'bosstier') throw httpError(403, 'Yêu cầu không hợp lệ.');
}

function ownerOk(req, post) {
  const supplied = String(req.headers['x-manage-token'] || '');
  if (!supplied || !post.tokenHash) return false;
  const a = Buffer.from(sha256(supplied));
  const b = Buffer.from(post.tokenHash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Mã khách ẩn danh (bí mật, lưu trong trình duyệt của khách). Server chỉ giữ hash.
function visitorThread(req) {
  const raw = String(req.headers['x-visitor-id'] || '');
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(raw)) return null;
  return sha256('v:' + raw).slice(0, 32);
}

function publicMessage(doc) {
  return { id: doc._id, thread: doc.thread, from: doc.from, senderName: doc.senderName, text: doc.text, read: !!doc.read, createdAt: doc.createdAt };
}

function validatePost(body) {
  body = body && typeof body === 'object' ? body : {};
  if (cleanText(body.website, 100)) throw httpError(400, 'Yêu cầu không hợp lệ.'); // honeypot
  const name = cleanText(body.name, 40).replace(/\s+/g, ' ');
  if (!name) throw httpError(400, 'Hãy nhập Name.');
  const ign = cleanText(body.ign, 16);
  if (!/^[A-Za-z0-9_]{3,16}$/.test(ign)) throw httpError(400, 'IGN phải dài 3–16 ký tự, chỉ gồm chữ, số và dấu gạch dưới.');
  const modes = Array.isArray(body.modes) ? [...new Set(body.modes.map(m => String(m).toLowerCase()))].filter(m => MODES.includes(m)) : [];
  if (!modes.length) throw httpError(400, 'Hãy chọn ít nhất một mode.');
  const description = cleanText(body.description, 600);

  const free = body.free === true || body.free === 'true';
  let amount = 0;
  if (!free) {
    amount = Math.round(Number(String(body.amount == null ? '' : body.amount).replace(/[^\d]/g, '')));
    if (!Number.isFinite(amount) || amount < MIN_PRICE || amount > MAX_PRICE) {
      throw httpError(400, `Giá phải từ ${MIN_PRICE.toLocaleString('en-US')} đến ${MAX_PRICE.toLocaleString('en-US')} VNĐ mỗi giờ, hoặc chọn Free.`);
    }
  }

  // Liên hệ: Discord ID (dãy số) hoặc tên Discord, và/hoặc SĐT. Cần ít nhất một.
  let discord = cleanText(body.discord, 40).replace(/^@/, '');
  if (discord && !(/^\d{15,21}$/.test(discord) || /^[A-Za-z0-9_.]{2,32}$/.test(discord))) {
    throw httpError(400, 'Discord phải là ID (dãy số) hoặc tên người dùng (chữ thường, số, _ và .).');
  }
  let phone = cleanText(body.phone, 20).replace(/[\s().-]/g, '');
  if (phone && !/^\+?\d{8,15}$/.test(phone)) throw httpError(400, 'Số điện thoại không hợp lệ (8–15 chữ số).');
  if (!discord && !phone) throw httpError(400, 'Hãy nhập Discord ID hoặc số điện thoại để người khác liên hệ.');

  return { name, ign, modes, description, price: { free, amount, unit: 'hour', currency: 'VND' }, contact: { discord, phone } };
}

function publicPost(doc) {
  return {
    id: doc._id,
    name: doc.name,
    ign: doc.ign,
    modes: doc.modes,
    description: doc.description,
    price: doc.price,
    contact: doc.contact,
    createdAt: doc.createdAt
  };
}

function register(app, { getDb, adminKeyOk }) {
  let indexesReady = null;
  async function db() {
    const database = await getDb();
    if (!indexesReady) {
      indexesReady = Promise.all([
        database.collection('training_posts').createIndex({ createdAt: -1 }),
        database.collection('training_posts').createIndex({ ipHash: 1, createdAt: -1 }),
        database.collection('training_messages').createIndex({ postId: 1, thread: 1, createdAt: 1 }),
        database.collection('training_messages').createIndex({ ipHash: 1, createdAt: -1 })
      ]).catch(() => {});
    }
    await indexesReady;
    return database;
  }
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  app.get('/api/training', wrap(async (req, res) => {
    const database = await db();
    const since = new Date(Date.now() - POST_LIFETIME_DAYS * 86400000);
    const docs = await database.collection('training_posts')
      .find({ createdAt: { $gte: since } })
      .sort({ createdAt: -1 })
      .limit(120)
      .toArray();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ posts: docs.map(publicPost) });
  }));

  app.post('/api/training', wrap(async (req, res) => {
    requireSameOrigin(req);
    const data = validatePost(req.body);
    const database = await db();
    const posts = database.collection('training_posts');
    const ipHash = sha256(clientIp(req) + '|' + (process.env.IP_SALT || 'bosstier'));
    const recent = await posts.find({ ipHash, createdAt: { $gte: new Date(Date.now() - 86400000) } })
      .sort({ createdAt: -1 }).limit(MAX_POSTS_PER_IP_PER_DAY + 1).toArray();
    if (recent.length >= MAX_POSTS_PER_IP_PER_DAY) throw httpError(429, `Mỗi ngày chỉ đăng tối đa ${MAX_POSTS_PER_IP_PER_DAY} bài. Hãy thử lại sau.`);
    if (recent[0] && Date.now() - new Date(recent[0].createdAt).getTime() < COOLDOWN_SECONDS * 1000) throw httpError(429, 'Bạn đăng quá nhanh, hãy đợi vài giây.');

    const manageToken = crypto.randomBytes(24).toString('base64url');
    const doc = {
      _id: crypto.randomBytes(9).toString('base64url'),
      ...data,
      tokenHash: sha256(manageToken),
      ipHash,
      createdAt: new Date()
    };
    await posts.insertOne(doc);
    res.status(201).json({ post: publicPost(doc), manageToken });
  }));

  app.delete('/api/training/:id', wrap(async (req, res) => {
    requireSameOrigin(req);
    const database = await db();
    const posts = database.collection('training_posts');
    const post = await posts.findOne({ _id: String(req.params.id) });
    if (!post) throw httpError(404, 'Không tìm thấy bài đăng.');
    if (!ownerOk(req, post) && !(adminKeyOk && adminKeyOk(req))) throw httpError(403, 'Bạn không có quyền xóa bài này.');
    await posts.deleteOne({ _id: post._id });
    try { await database.collection('training_messages').deleteMany({ postId: post._id }); } catch {}
    res.status(204).end();
  }));

  /* --- Nhắn trực tiếp trên web (ẩn danh: khách dùng mã khách, chủ bài dùng khóa quản lý) --- */
  app.get('/api/training/:id/messages', wrap(async (req, res) => {
    const database = await db();
    const post = await database.collection('training_posts').findOne({ _id: String(req.params.id) });
    if (!post) throw httpError(404, 'Bài đăng không còn tồn tại.');
    const messages = database.collection('training_messages');
    let docs, role;
    if (ownerOk(req, post)) {
      role = 'owner';
      docs = await messages.find({ postId: post._id }).sort({ createdAt: 1 }).limit(300).toArray();
    } else {
      const thread = visitorThread(req);
      if (!thread) throw httpError(403, 'Thiếu mã khách.');
      role = 'visitor';
      docs = await messages.find({ postId: post._id, thread }).sort({ createdAt: 1 }).limit(150).toArray();
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ role, messages: docs.map(publicMessage) });
  }));

  app.post('/api/training/:id/messages', wrap(async (req, res) => {
    requireSameOrigin(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const text = cleanText(body.text, 500);
    if (!text) throw httpError(400, 'Hãy nhập nội dung tin nhắn.');
    const database = await db();
    const post = await database.collection('training_posts').findOne({ _id: String(req.params.id) });
    if (!post) throw httpError(404, 'Bài đăng không còn tồn tại.');
    const messages = database.collection('training_messages');
    let thread, from, senderName;
    if (ownerOk(req, post)) {
      thread = String(body.thread || '');
      if (!/^[a-f0-9]{32}$/.test(thread) || !(await messages.findOne({ postId: post._id, thread }))) throw httpError(400, 'Không tìm thấy cuộc trò chuyện.');
      from = 'owner';
      senderName = post.name;
    } else {
      thread = visitorThread(req);
      if (!thread) throw httpError(403, 'Thiếu mã khách.');
      from = 'visitor';
      senderName = cleanText(body.name, 30).replace(/\s+/g, ' ') || 'Ẩn danh';
    }
    const ipHash = sha256(clientIp(req) + '|' + (process.env.IP_SALT || 'bosstier'));
    const recent = await messages.find({ ipHash, createdAt: { $gte: new Date(Date.now() - 3600000) } }).sort({ createdAt: -1 }).limit(41).toArray();
    if (recent.length >= 40) throw httpError(429, 'Bạn nhắn quá nhiều, hãy thử lại sau.');
    if (recent[0] && Date.now() - new Date(recent[0].createdAt).getTime() < 2000) throw httpError(429, 'Bạn nhắn quá nhanh.');
    const inThread = await messages.find({ postId: post._id, thread }).limit(101).toArray();
    if (inThread.length >= 100) throw httpError(429, 'Cuộc trò chuyện đã đầy.');
    const doc = { _id: crypto.randomBytes(9).toString('base64url'), postId: post._id, thread, from, senderName, text, read: false, ipHash, createdAt: new Date() };
    await messages.insertOne(doc);
    res.status(201).json({ message: publicMessage(doc) });
  }));

  app.post('/api/training/:id/messages/read', wrap(async (req, res) => {
    requireSameOrigin(req);
    const database = await db();
    const post = await database.collection('training_posts').findOne({ _id: String(req.params.id) });
    if (!post) throw httpError(404, 'Bài đăng không còn tồn tại.');
    if (!ownerOk(req, post)) throw httpError(403, 'Bạn không có quyền.');
    await database.collection('training_messages').updateMany({ postId: post._id, from: 'visitor', read: false }, { $set: { read: true } });
    res.json({ ok: true });
  }));
}

module.exports = { register, validatePost, MODES };