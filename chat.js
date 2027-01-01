/* v13.36 — بث لحظي (SSE) + أدوار + استفتاءات + رسايل متبخرة + توثيق.
   v13.35 — دردشة مشفّرة (E2E) + بروفايل. السيرفر بيخزّن نص مشفّر بس: المفاتيح والمحتوى مش بيتفكوا هنا. */
module.exports = function (app, D) {
  const { fbReq, acAuth, acHash, nodeCrypto, log } = D, gateClear = D.gateClear || (() => {});
  const hexName = s => Buffer.from(String(s), 'utf8').toString('hex');
  const UK = /^u[0-9a-f]{4,100}$/, GID = /^[dg][a-z0-9]{6,40}$/, MID = /^[0-9a-z]{10,20}$/, B64 = /^[A-Za-z0-9+/=_-]*$/;
  const isD = x => /^[a-f0-9]{64}$/.test(String(x || ''));
  /* ===== v13.64: تشفير الميتاداتا في قاعدة البيانات =====
     مين في أنهي محادثة، مين كلّم مين، وامتى — كلها بتتخزّن مشفّرة (AES-256-GCM) وأسماء المسارات مجزّأة بـ HMAC بمفتاح META_KEY اللي في السيرفر بس.
     لو قاعدة البيانات اتسرّبت أو اتفتحت قواعدها غلط: هتلاقي كتل مشفّرة ومعرّفات عشوائية، مفيش أسماء ولا علاقات ولا أوقات. */
  const MKEY = String(process.env.META_KEY || ''), SEALED = MKEY.length >= 32;   // v13.66: أقل من 32 حرف = مش مقبول
  const KENC = SEALED ? nodeCrypto.createHash('sha256').update('enc|' + MKEY).digest() : null, KMAC = SEALED ? nodeCrypto.createHash('sha256').update('mac|' + MKEY).digest() : null;
  const hm = (...p) => nodeCrypto.createHmac('sha256', KMAC).update(p.join('\x00')).digest('hex').slice(0, 32);
  const GK = g => SEALED ? hm('g', g) : g, UH = u => SEALED ? hm('u', u) : u, UM = (u, g) => SEALED ? hm('m', u, g) : u, UG = (u, g) => SEALED ? hm('p', u, g) : g;
  function seal(o) {
    if (!SEALED) return o;
    const iv = nodeCrypto.randomBytes(12), c = nodeCrypto.createCipheriv('aes-256-gcm', KENC, iv), ct = Buffer.concat([c.update(JSON.stringify(o), 'utf8'), c.final()]);
    return { s: Buffer.concat([iv, ct, c.getAuthTag()]).toString('base64') };
  }
  function unseal(x) {
    if (!x || typeof x !== 'object' || typeof x.s !== 'string') return x;
    if (!SEALED) throw new Error('البيانات متشفّرة والسيرفر مفيهوش META_KEY');
    const b = Buffer.from(x.s, 'base64'), d = nodeCrypto.createDecipheriv('aes-256-gcm', KENC, b.subarray(0, 12)); d.setAuthTag(b.subarray(b.length - 16));
    return JSON.parse(Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString('utf8'));
  }
  const hm0 = tag => nodeCrypto.createHmac('sha256', KMAC || Buffer.alloc(1)).update('check|' + tag).digest('hex').slice(0, 32);
  const clone = x => JSON.parse(JSON.stringify(x));
  const gget = async gid => unseal(await fbReq('GET', 'groups/' + GK(gid)));
  const gput = (o, gid, doc) => { o['groups/' + GK(gid)] = seal(doc); };
  const ugList = async u => { const d = (await fbReq('GET', 'ugroups/' + UH(u))) || {}; return SEALED ? Object.values(d).map(v => { try { return (unseal(v) || {}).g; } catch { return null; } }).filter(Boolean) : Object.keys(d); };
  const ugSet = (o, u, gid) => { o['ugroups/' + UH(u) + '/' + UG(u, gid)] = SEALED ? seal({ g: gid }) : 1; };
  const ugDel = (o, u, gid) => { o['ugroups/' + UH(u) + '/' + UG(u, gid)] = null; };
  const gkPath = (gid, u) => 'gkeys/' + GK(gid) + '/' + UM(u, gid);
  const gkWrap = w => seal(w);
  const ownerOf = async (gid, mid) => { if (SEALED) { const m = unseal(await fbReq('GET', 'gmedia/' + GK(gid) + '/' + mid + '/s').then(v => v ? { s: v } : null)); return m ? m.u : null; } return fbReq('GET', 'gmedia/' + gid + '/' + mid + '/u'); };
  const b64ok = (x, max) => typeof x === 'string' && x.length > 0 && x.length <= max && B64.test(x);
  const wrapOk = w => w && b64ok(w.iv, 40) && b64ok(w.ct, 400);
  const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
  const mkId = () => Date.now().toString(36).padStart(9, '0') + nodeCrypto.randomBytes(3).toString('hex').slice(0, 4);
  const mkIdG = g => g && g.go ? Math.max(1, Date.now() - g.go).toString(36).padStart(9, '0') + nodeCrypto.randomBytes(3).toString('hex').slice(0, 4) : mkId();   // مجموعات جديدة: الوقت في الرقم مزاح بقيمة سرّية، فمفيش وقت حقيقي ظاهر
  const MAXM = 50, MAXG = 30, KEEP = 1000, ROT_AFTER = 14 * 864e5;
  /* قفل لكل جروب: التدوير/الخروج/الإرسال/الأدوار بتتنفّذ واحدة ورا التانية (يمنع سباق تغيير نسخ المفاتيح) */
  const locks = new Map();
  const LK = h => async (req, res) => {
    const gid = String(req.params.id || ''), prev = locks.get(gid) || Promise.resolve(); let rel; const mine = new Promise(r => { rel = r; }), chain = prev.then(() => mine);
    locks.set(gid, chain); await prev.catch(() => {});
    const t = setTimeout(rel, 20000);
    try { return await h(req, res); } finally { clearTimeout(t); rel(); if (locks.get(gid) === chain) locks.delete(gid); }
  };
  /* منع إعادة استخدام الـ IV مع نفس مفتاح الجروب (نفس النسخة) */
  const ivSeen = new Map();
  const ivFresh = (gid, ep, iv) => { const k = gid + '|' + ep + '|' + iv; if (ivSeen.has(k)) return false; ivSeen.set(k, 1); if (ivSeen.size > 60000) for (const x of ivSeen.keys()) { ivSeen.delete(x); if (ivSeen.size < 50000) break; } return true; };
  const ivOk = iv => b64ok(iv, 24) && Buffer.from(iv, 'base64').length === 12;
  const isBanned = async u => !!(await fbReq('GET', 'bans/' + u).catch(() => null));
  const OWN = new Set(String(process.env.OWNER_USERS || 'hema').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));   // صاحب الموقع: حساب مميز + موثّق
  const VER = new Set((String(process.env.FORUM_ADMINS || '') + ',' + [...OWN].join(',')).split(',').map(x => x.trim().toLowerCase()).filter(Boolean));   // حسابات موثّقة (المالك + الأدمن)
  if (typeof app.use === 'function') app.use((req, res, next) => {   // رؤوس أمان على كل ردود الحسابات والدردشة (HTTPS إجباري، منع التخمين، منع الكاش)
    if (/^\/(chat|profile|e2e|auth|user)\b/.test(req.path)) { res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); }
    next();
  });
  if (typeof app.use === 'function') app.use((req, res, next) => {   // لحد ما ترحيل التشفير يخلص، الدردشة بترد 503 بدل ما تقرا بيانات ناقصة
    if (/^\/(chat|admin\/users)\b/.test(req.path) && !sealReady) { res.set('Retry-After', '5'); return res.status(503).json({ error: sealErr ? 'تشفير قاعدة البيانات محتاج مراجعة من الأدمن' : 'السيرفر بيجهّز التشفير، جرّب كمان شوية' }); }
    next();
  });
  /* بث لحظي: اتصال SSE واحد لكل جهاز، السيرفر بيدفع حدث صغير (مفيهوش محتوى) أول ما حاجة تحصل */
  const subs = new Map();
  const push = require('./push')(app, D, subs);
  const dnm = u => { try { return /^u[0-9a-f]+$/.test(u) ? Buffer.from(u.slice(1), 'hex').toString('utf8').slice(0, 24) : String(u).slice(0, 24); } catch { return ''; } };
  function emit(users, evt) { if (evt && evt.t === 'gr' && typeof partners !== 'undefined') partners.clear(); const line = 'data: ' + JSON.stringify(evt) + '\n\n'; for (const u of users) { const set = subs.get(u); if (set) for (const r of set) { try { r.write(line); } catch {} } } }
  /* v13.58: حضور لحظي (متصل/آخر ظهور) بيتبعت للي بينك وبينهم محادثة خاصة، بدل ما العميل يسأل كل شوية */
  const partners = new Map();
  async function partnersOf(u) {
    const c = partners.get(u); if (c && Date.now() - c.t < 600000) return c.s; const s = new Set();
    try { const ids = (await ugList(u)).slice(0, MAXG), gs = await Promise.all(ids.map(id => gget(id).catch(() => null))); for (const g of gs) if (g && g.type === 'dm' && g.members) for (const x of Object.keys(g.members)) if (x !== u) s.add(x); } catch {}
    partners.set(u, { t: Date.now(), s }); if (partners.size > 5000) partners.clear(); return s;
  }
  async function presence(u, on) { try { const p = await profile(u).catch(() => null); if (p && p.hs) return; const s = await partnersOf(u); emit([...s], { t: 'pr', u, on: on ? 1 : 0, ls: Date.now() }); } catch {} }
  app.get('/chat/stream', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\ndata: {"t":"hi"}\n\n');
    let set = subs.get(me); if (!set) subs.set(me, set = new Set());
    while (set.size >= 5) { const o = set.values().next().value; set.delete(o); try { o.end(); } catch {} }
    set.add(res); if (set.size === 1) presence(me, 1);
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 20000);
    let gone = false; const onGone = () => { if (gone) return; gone = true; clearInterval(hb); set.delete(res); if (!set.size && subs.get(me) === set) { subs.delete(me); fbReq('PATCH', 'profiles/' + me, { ls: Date.now() }).catch(() => {}); setTimeout(() => { if (!subs.has(me)) presence(me, 0); }, 4000); } }; req.on('close', onGone); res.on('close', onGone);
  });
  const rl = new Map();
  function ulimit(u, kind, max, win) {
    const k = kind + u, now = Date.now(), a = (rl.get(k) || []).filter(t => now - t < win); a.push(now); rl.set(k, a);
    if (rl.size > 8000) for (const [x, v] of rl) if (!v.length || now - v[v.length - 1] > 120000) rl.delete(x);
    return a.length <= max;
  }
  const acLimit = (req, res, max, kind) => {   // عدّاد منفصل لكل مسار، عشان الدردشة متقفلش الدخول
    const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
    if (ulimit(ip, 'ip' + kind, max, 60000)) return true;
    res.status(429).json({ error: 'محاولات كتير، استنى دقيقة وجرّب تاني' }); return false;
  };
  const multi = o => fbReq('PATCH', '', o);
  const fail = (res, e) => { log.warn('chat: ' + String((e && e.message) || e)); res.status(503).json({ error: 'السيرفر مش قادر يوصل لقاعدة البيانات دلوقتي، جرّب تاني' }); };
  async function profile(u) {
    let p = await fbReq('GET', 'profiles/' + u);
    if (!p || !p.name) { const r = await fbReq('GET', 'users/' + u); if (!r) return null; p = Object.assign({}, p || {}, { name: r.name }); await fbReq('PATCH', 'profiles/' + u, { name: r.name }); }
    return p;
  }
  const pub = (u, p) => { const o = { u, name: p.name, dn: p.dn || '', bio: p.bio || '', pub: p.pub || '', av: p.av || 0, ver: VER.has(String(p.name || '').toLowerCase()), pm: OWN.has(String(p.name || '').toLowerCase()), hs: !!p.hs, nd: !!p.nd }; if (!p.hs) { const st = subs.get(u); o.on = !!(st && st.size); o.ls = p.ls || 0; } return o; };
  async function member(req, res, u) {
    const gid = req.params.id;
    if (!GID.test(gid)) { res.status(400).json({ error: 'محادثة غلط' }); return null; }
    const g = await gget(gid);
    if (!g || !g.members || !g.members[u]) { res.status(404).json({ error: 'المحادثة مش موجودة أو مش عضو فيها' }); return null; }
    return g;
  }
  async function wipe(gid, g) {
    const k = GK(gid), o = { ['groups/' + k]: null, ['gkeys/' + k]: null, ['gmsgs/' + k]: null, ['gmedia/' + k]: null, ['ginv/' + k]: null };
    for (const m of Object.keys((g && g.members) || {})) ugDel(o, m, gid);
    await multi(o); emit(Object.keys((g && g.members) || {}), { t: 'gr', g: gid });
  }


  /* ---- ترحيل البيانات القديمة (مرة واحدة) لشكل الميتاداتا المشفّرة: بيتحقق من كل جروب قبل ما يمسح القديم، وبيتكمّل لو السيرفر وقف في النص ---- */
  let sealReady = false, sealErr = '';
  async function migrateSeal() {
    const fp = hm0('fp'), mk = await fbReq('GET', 'sealmeta');
    if (mk && mk.fp) { if (!SEALED) throw new Error('البيانات متشفّرة بس السيرفر مفيهوش META_KEY'); if (mk.fp !== fp) throw new Error('META_KEY مختلف عن اللي البيانات اتشفّرت بيه'); if (mk.done) return; }
    if (!SEALED) return;
    const t0 = Date.now(); let ng = 0, nm = 0; const done = new Set();
    const gs = (await fbReq('GET', 'groups')) || {};
    for (const [gid, g] of Object.entries(gs)) {
      if (!g || typeof g !== 'object' || typeof g.s === 'string' || !g.members || !GID.test(gid)) continue;
      const K = GK(gid), o = {};
      for (const [u, eps] of Object.entries((await fbReq('GET', 'gkeys/' + gid)) || {})) for (const [ep, w] of Object.entries(eps || {})) if (w) o['gkeys/' + K + '/' + UM(u, gid) + '/' + ep] = seal(w);
      for (const [iid, v] of Object.entries((await fbReq('GET', 'ginv/' + gid)) || {})) if (v) o['ginv/' + K + '/' + iid] = seal(v);
      if (Object.keys(o).length) await multi(o);
      const ms = (await fbReq('GET', 'gmsgs/' + gid)) || {}, mo = {}; for (const [id, m] of Object.entries(ms)) if (m) mo[id] = seal(m);
      if (Object.keys(mo).length) await fbReq('PUT', 'gmsgs/' + K, mo);
      for (const id of Object.keys((await fbReq('GET', 'gmedia/' + gid + '?shallow=true')) || {})) { const m = await fbReq('GET', 'gmedia/' + gid + '/' + id); if (m && m.d) { await fbReq('PUT', 'gmedia/' + K + '/' + id, { d: m.d, s: seal({ u: m.u, t: m.t }).s }); nm++; } }
      await fbReq('PUT', 'groups/' + K, seal(g));   // آخر خطوة = علامة إن الجروب اتنقل
      const back = unseal(await fbReq('GET', 'groups/' + K)), cnt = Object.keys((await fbReq('GET', 'gmsgs/' + K + '?shallow=true')) || {}).length, kc = Object.keys((await fbReq('GET', 'gkeys/' + K)) || {}).length;
      if (JSON.stringify(back) !== JSON.stringify(g) || cnt !== Object.keys(mo).length || kc !== Object.keys((await fbReq('GET', 'gkeys/' + gid)) || {}).length) throw new Error('فشل التحقق من الجروب ' + gid.slice(0, 6) + ' — اتوقف الترحيل ومفيش حاجة اتمسحت');
      done.add(gid); ng++;   // القديم بيتمسح في الآخر بعد ما كل حاجة تتنقل وتتتحقق (لو حصل خطأ في النص، البيانات القديمة سليمة ومفيش خسارة)
    }
    const ugs = (await fbReq('GET', 'ugroups')) || {}, delU = {};
    for (const [u, gl] of Object.entries(ugs)) {
      if (!UK.test(u)) continue; const o = {};
      for (const gid of Object.keys(gl || {})) { if (done.has(gid) || (await fbReq('GET', 'groups/' + GK(gid) + '/s'))) ugSet(o, u, gid); }
      await multi(o); delU['ugroups/' + u] = null;
    }
    for (const [u, cl] of Object.entries((await fbReq('GET', 'calllog')) || {})) {
      if (!UK.test(u)) continue; const o = {};
      for (const [c, v] of Object.entries(cl || {})) if (v && typeof v.s !== 'string') o['calllog/' + UH(u) + '/' + c] = seal(v);
      await multi(o); delU['calllog/' + u] = null;
    }
    for (const gid of done) { Object.assign(delU, { ['groups/' + gid]: null, ['gkeys/' + gid]: null, ['gmsgs/' + gid]: null, ['gmedia/' + gid]: null, ['ginv/' + gid]: null }); }
    if (Object.keys(delU).length) await multi(delU);
    await fbReq('PUT', 'sealmeta', { fp, v: 1, done: Date.now() });
    log.info && log.info('seal: migrated ' + ng + ' groups, ' + nm + ' media in ' + (Date.now() - t0) + 'ms');
  }
  const runSeal = async () => { try { if (!SEALED && (process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID) && process.env.ALLOW_UNSEALED !== '1') throw new Error('META_KEY ناقص أو أقصر من 32 حرف — الدردشة متوقفة عشان متشتغلش من غير تشفير الميتاداتا'); await migrateSeal(); sealReady = true; sealErr = ''; } catch (e) { sealReady = false; sealErr = String((e && e.message) || e); log.warn && log.warn('seal: ' + sealErr); const tm = setTimeout(runSeal, 60000); if (tm.unref) tm.unref(); } };
  runSeal();

  /* ---- بروفايل ---- */
  app.get('/profile', async (req, res) => {
    const u = await acAuth(req, res); if (!u) return;
    try { const p = await profile(u); if (!p) return res.status(404).json({ error: 'مش لاقي الحساب' }); res.set('Cache-Control', 'no-store'); res.json(pub(u, p)); } catch (e) { fail(res, e); }
  });
  app.put('/profile', async (req, res) => {
    if (!acLimit(req, res, 30, 'k1')) return;
    const u = await acAuth(req, res); if (!u) return;
    const B = req.body || {}, o = {};
    if (B.dn !== undefined) o.dn = clean(B.dn, 30);
    if (B.bio !== undefined) o.bio = clean(B.bio, 160);
    if (B.nd !== undefined) o.nd = B.nd ? 1 : null;   // مخفي من قايمة «ناس ممكن تكلمهم»
    if (B.hs !== undefined) o.hs = B.hs ? 1 : null;   // إخفاء آخر ظهور ومتصل الآن
    try { await profile(u); if (Object.keys(o).length) await fbReq('PATCH', 'profiles/' + u, o); res.json({ ok: true }); } catch (e) { fail(res, e); }
  });
  app.put('/profile/avatar', async (req, res) => {
    if (!acLimit(req, res, 20, 'k2')) return;
    const u = await acAuth(req, res); if (!u) return;
    const d = req.body && req.body.d;
    try {
      if (d === null) { await multi({ ['avatars/' + u]: null, ['profiles/' + u + '/av']: 0 }); return res.json({ ok: true, av: 0 }); }
      if (!b64ok(d, 120000)) return res.status(400).json({ error: 'الصورة كبيرة أو غلط' });
      const buf = Buffer.from(d, 'base64'); if (buf.length < 100 || !(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return res.status(400).json({ error: 'لازم الصورة تكون JPEG' });
      const t = Date.now(); await profile(u);
      await multi({ ['avatars/' + u]: { d, t }, ['profiles/' + u + '/av']: t }); res.json({ ok: true, av: t });
    } catch (e) { fail(res, e); }
  });
  app.get('/avatar/:u', async (req, res) => {
    if (!UK.test(req.params.u)) return res.sendStatus(400);
    try { const a = await fbReq('GET', 'avatars/' + req.params.u); if (!a || !a.d) return res.sendStatus(404); res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' }); res.send(Buffer.from(a.d, 'base64')); }
    catch (e) { res.sendStatus(503); }
  });
  app.post('/auth/password', async (req, res) => {
    if (!acLimit(req, res, 6, 'k3')) return;
    const u = await acAuth(req, res); if (!u) return;
    const B = req.body || {};
    if (!isD(B.old) || !isD(B.nw)) return res.status(400).json({ error: 'بيانات غلط' });
    try {
      const r = await fbReq('GET', 'users/' + u); if (!r || !r.v) return res.status(400).json({ error: 'حدّث حسابك الأول' });
      const h = await acHash(B.old, r.salt), o = Buffer.from(r.h || '', 'hex');
      if (h.length !== o.length || !nodeCrypto.timingSafeEqual(h, o)) return res.status(401).json({ error: 'الباسورد القديم غلط' });
      const salt = nodeCrypto.randomBytes(16).toString('hex'), upd = { ['users/' + u + '/salt']: salt, ['users/' + u + '/h']: (await acHash(B.nw, salt)).toString('hex') };
      if (b64ok(B.wrapped, 2000) && b64ok(B.iv, 40)) { upd['ekeys/' + u + '/wrapped'] = B.wrapped; upd['ekeys/' + u + '/iv'] = B.iv; if (+B.k === 2) { upd['ekeys/' + u + '/k'] = 2; upd['ekeys/' + u + '/kdf'] = 600000; } }
      await multi(upd);
      const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim(); await killSessions(u, /^[a-f0-9]{64}$/.test(tk) ? nodeCrypto.createHash('sha256').update(tk).digest('hex') : undefined).catch(() => {});   // تغيير الباسورد = خروج من كل الأجهزة التانية
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });
  app.post('/auth/logout-all', async (req, res) => {   // خروج من كل الأجهزة (بتفضل الجلسة الحالية)
    if (!acLimit(req, res, 6, 'k13')) return;
    const u = await acAuth(req, res); if (!u) return;
    const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    try { await killSessions(u, /^[a-f0-9]{64}$/.test(tk) ? nodeCrypto.createHash('sha256').update(tk).digest('hex') : undefined); res.json({ ok: true }); } catch (e) { fail(res, e); }
  });
  app.get('/auth/sessions', async (req, res) => {   // عدد الأجهزة المسجّلة
    if (!acLimit(req, res, 20, 'k14')) return;
    const u = await acAuth(req, res); if (!u) return;
    try { const ss = (await fbReq('GET', 'sessions')) || {}; res.set('Cache-Control', 'no-store'); res.json({ n: Object.values(ss).filter(v => v && v.u === u).length }); } catch (e) { fail(res, e); }
  });

  /* ---- مفاتيح E2E (الخاص متغلّف بباسوردك — السيرفر مبيعرفش يفتحه) ---- */
  app.get('/e2e/keys', async (req, res) => {
    const u = await acAuth(req, res); if (!u) return;
    try { const k = await fbReq('GET', 'ekeys/' + u); res.set('Cache-Control', 'no-store'); res.json(k || {}); } catch (e) { fail(res, e); }
  });
  app.put('/e2e/keys', async (req, res) => {
    if (!acLimit(req, res, 10, 'k4')) return;
    const u = await acAuth(req, res); if (!u) return;
    const B = req.body || {};
    if (!b64ok(B.pub, 200) || !b64ok(B.wrapped, 2000) || !b64ok(B.iv, 40)) return res.status(400).json({ error: 'مفاتيح غلط' });
    const kv = +B.k === 2 ? { k: 2, kdf: 600000 } : {};
    try {
      if (await fbReq('GET', 'ekeys/' + u)) return res.status(409).json({ error: 'عندك مفاتيح بالفعل' });
      await profile(u);
      await multi({ ['ekeys/' + u]: Object.assign({ pub: B.pub, wrapped: B.wrapped, iv: B.iv, t: Date.now() }, kv), ['profiles/' + u + '/pub']: B.pub });
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });

  /* ---- بحث عن مستخدم ---- */
  app.get('/chat/user', async (req, res) => {
    if (!acLimit(req, res, 60, 'k5')) return;
    const me = await acAuth(req, res); if (!me) return;
    const name = String(req.query.name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 2 || name.length > 24) return res.status(400).json({ error: 'اكتب اسم المستخدم كامل' });
    const u = 'u' + hexName(name.toLowerCase());
    try { const p = await profile(u); if (!p) return res.status(404).json({ error: 'مفيش مستخدم بالاسم ده' }); if (!p.pub) return res.status(404).json({ error: 'المستخدم ده لسه ما فعّلش الدردشة المشفّرة (لازم يدخل الموقع مرة)' }); res.json(pub(u, p)); } catch (e) { fail(res, e); }
  });

  /* ---- المحادثات ---- */
  app.get('/chat/groups', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    try {
      const ids = (await ugList(me)).slice(0, MAXG);
      const gs = await Promise.all(ids.map(id => gget(id).catch(() => null)));
      const out = [];
      for (let i = 0; i < ids.length; i++) {
        const g = gs[i]; if (!g || !g.members || !g.members[me]) continue;
        const o = { id: ids[i], type: g.type, owner: g.owner || '', ep: g.ep, meta: g.meta, last: g.last || null, rot: !!g.rot, n: Object.keys(g.members).length, at: g.at || 0 };
        if (g.type === 'dm') { const pu = Object.keys(g.members).find(x => x !== me); if (pu) { const p = await profile(pu).catch(() => null); if (p) o.peer = pub(pu, p); } }
        out.push(o);
      }
      out.sort((a, b) => ((b.last && b.last.t) || b.at) - ((a.last && a.last.t) || a.at));
      res.set('Cache-Control', 'no-store'); res.json({ groups: out });
    } catch (e) { fail(res, e); }
  });
  app.post('/chat/groups', async (req, res) => {
    if (!acLimit(req, res, 20, 'k6')) return;
    const me = await acAuth(req, res); if (!me) return;
    const B = req.body || {}, type = B.type === 'dm' ? 'dm' : 'g';
    const others = [...new Set((Array.isArray(B.members) ? B.members : []).filter(x => UK.test(x) && x !== me))];
    if (type === 'dm' && others.length !== 1) return res.status(400).json({ error: 'محادثة فردية = شخص واحد' });
    if (!others.length || others.length + 1 > MAXM) return res.status(400).json({ error: 'عدد الأعضاء غلط (لحد ' + MAXM + ')' });
    const all = [me, ...others];
    if (!B.meta || !b64ok(B.meta.iv, 40) || !b64ok(B.meta.ct, 600)) return res.status(400).json({ error: 'اسم المحادثة غلط' });
    for (const m of all) if (!wrapOk(B.wraps && B.wraps[m])) return res.status(400).json({ error: 'مفاتيح ناقصة' });
    try {
      const gid = String(B.id || '');
      if (type === 'dm') { if (gid !== 'd' + nodeCrypto.createHash('sha1').update([...all].sort().join('|')).digest('hex').slice(0, 24)) return res.status(400).json({ error: 'رقم المحادثة غلط' }); const ex = await gget(gid); if (ex && ex.members && ex.members[me]) { const o0 = {}; ugSet(o0, me, gid); await multi(o0); return res.json({ id: gid, existed: true }); } }
      else { if (!/^g[0-9a-f]{20}$/.test(gid)) return res.status(400).json({ error: 'رقم الجروب غلط' }); if (await gget(gid)) return res.status(409).json({ error: 'الرقم مستخدم، جرّب تاني' }); }
      if (!ulimit(me, 'mk', 12, 3600000)) return res.status(429).json({ error: 'كتير قوي، استنى شوية' });
      const mine = await ugList(me); if (mine.length >= MAXG) return res.status(400).json({ error: 'وصلت للحد الأقصى من المحادثات (' + MAXG + ')' });
      for (const m of others) { const p = await profile(m); if (!p || !p.pub) return res.status(400).json({ error: 'في عضو لسه ما فعّلش الدردشة المشفّرة' }); if (await isBanned(m)) return res.status(400).json({ error: 'في عضو حسابه موقوف' }); }
      const now = Date.now(), o = {}; gput(o, gid, { type, owner: type === 'g' ? me : '', ep: 1, meta: { iv: B.meta.iv, ct: B.meta.ct }, members: Object.fromEntries(all.map(m => [m, { r: m === me && type === 'g' ? 'o' : 'm', j: now }])), at: now, rt: now, rot: false, go: SEALED ? now - 1e9 - nodeCrypto.randomInt(0, 3e10) : undefined });
      for (const m of all) { o[gkPath(gid, m) + '/1'] = gkWrap({ from: me, iv: B.wraps[m].iv, ct: B.wraps[m].ct }); ugSet(o, m, gid); }
      await multi(o); emit(all, { t: 'gr', g: gid }); res.json({ id: gid });
    } catch (e) { fail(res, e); }
  });
  app.get('/chat/groups/:id', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      const ids = Object.keys(g.members), ps = {};
      await Promise.all(ids.map(async m => { ps[m] = await profile(m).catch(() => null); }));
      const kk = (await fbReq('GET', gkPath(req.params.id, me))) || {}, keys = [];
      for (const [ep, w0] of Object.entries(kk)) { const w = unseal(w0); if (!w) continue; let fp = ps[w.from]; if (!fp) fp = ps[w.from] = await profile(w.from).catch(() => null); keys.push({ ep: +ep, from: w.from, fromPub: fp ? fp.pub : '', iv: w.iv, ct: w.ct }); }
      res.set('Cache-Control', 'no-store');
      res.json({ id: req.params.id, type: g.type, owner: g.owner || '', ep: g.ep, meta: g.meta, rot: !!g.rot, set: g.set || {}, rd: g.rd || {}, at: g.at || 0, members: ids.filter(m => ps[m]).map(m => Object.assign(pub(m, ps[m]), { role: g.members[m].r, j: g.members[m].j })), keys });
    } catch (e) { fail(res, e); }
  });
  app.post('/chat/groups/:id/rotate', LK(async (req, res) => {
    if (!acLimit(req, res, 30, 'k7')) return;
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      const role = g.members[me].r, B = req.body || {}, add = [...new Set((B.add || []).filter(x => UK.test(x)))], rem = [...new Set((B.remove || []).filter(x => UK.test(x)))];
      if (g.type === 'dm') { if (add.length || rem.length) return res.status(403).json({ error: 'المحادثة الخاصة مفيهاش أعضاء تتغيّر' }); }
      else if (role !== 'o' && role !== 'a') return res.status(403).json({ error: 'صاحب الجروب أو المشرفين بس هما اللي يعدّلوا الأعضاء' });
      if (role === 'a') for (const x of rem) if (g.members[x] && g.members[x].r !== 'm') return res.status(403).json({ error: 'المشرف ميقدرش يشيل مشرف أو صاحب الجروب' });
      if (g.owner && rem.includes(g.owner)) return res.status(400).json({ error: 'مينفعش تشيل صاحب الجروب' });
      if (+B.ep !== g.ep + 1) return res.status(409).json({ error: 'الجروب اتغيّر، حدّث وجرّب تاني', ep: g.ep });
      if (rem.includes(me)) return res.status(400).json({ error: 'مينفعش تشيل نفسك — اخرج من الجروب' });
      const fin = new Set(Object.keys(g.members)); rem.forEach(x => fin.delete(x)); add.forEach(x => fin.add(x));
      if (fin.size > MAXM) return res.status(400).json({ error: 'الجروب لحد ' + MAXM + ' عضو' });
      if (!B.meta || !b64ok(B.meta.iv, 40) || !b64ok(B.meta.ct, 600)) return res.status(400).json({ error: 'اسم الجروب غلط' });
      for (const m of fin) if (!wrapOk(B.wraps && B.wraps[m])) return res.status(400).json({ error: 'مفاتيح ناقصة' });
      for (const m of add) { if (g.members[m]) continue; const p = await profile(m); if (!p || !p.pub) return res.status(400).json({ error: 'في عضو لسه ما فعّلش الدردشة المشفّرة' }); if (await isBanned(m)) return res.status(400).json({ error: 'في عضو حسابه موقوف' }); const c = (await ugList(m)).length; if (c >= MAXG) return res.status(400).json({ error: 'العضو ده في محادثات كتير' }); }
      const ep = g.ep + 1, now = Date.now(), gid = req.params.id, ng = clone(g), o = {}; ng.ep = ep; ng.meta = { iv: B.meta.iv, ct: B.meta.ct }; ng.rot = false; ng.rt = now;
      for (const m of rem) { delete ng.members[m]; ugDel(o, m, gid); o[gkPath(gid, m)] = null; }
      for (const m of add) if (!g.members[m]) { ng.members[m] = { r: 'm', j: now }; ugSet(o, m, gid); }
      for (const m of fin) o[gkPath(gid, m) + '/' + ep] = gkWrap({ from: me, iv: B.wraps[m].iv, ct: B.wraps[m].ct });
      gput(o, gid, ng);
      await multi(o); emit([...Object.keys(g.members), ...add], { t: 'gr', g: req.params.id }); res.json({ ok: true, ep });
    } catch (e) { fail(res, e); }
  }));
  app.post('/chat/groups/:id/leave', LK(async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      if (g.type !== 'g') return res.status(400).json({ error: 'المحادثة الفردية متتسابش — بس تقدر تخفيها' });
      const rest = Object.entries(g.members).filter(([k]) => k !== me);
      if (!rest.length) { await wipe(req.params.id, g); return res.json({ ok: true, deleted: true }); }
      const id = req.params.id, ng = clone(g), o = {}; delete ng.members[me]; ugDel(o, me, id); o[gkPath(id, me)] = null; ng.rot = true;
      if (g.owner === me) { rest.sort((a, b) => (a[1].j || 0) - (b[1].j || 0)); ng.owner = rest[0][0]; ng.members[rest[0][0]].r = 'o'; }
      gput(o, id, ng); await multi(o); emit(Object.keys(g.members), { t: 'gr', g: id }); res.json({ ok: true });
    } catch (e) { fail(res, e); }
  }));
  app.delete('/chat/groups/:id', LK(async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      if (g.type === 'dm') { const o = {}; ugDel(o, me, req.params.id); await multi(o); return res.json({ ok: true, hidden: true }); }
      if (g.owner !== me) return res.status(403).json({ error: 'صاحب الجروب بس هو اللي يمسحه' });
      await wipe(req.params.id, g); res.json({ ok: true });
    } catch (e) { fail(res, e); }
  }));

  /* ---- الرسايل (مشفّرة) ---- */
  app.get('/chat/groups/:id/msgs', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      const after = String(req.query.after || ''), before = String(req.query.before || '');
      let q = 'orderBy=%22%24key%22&limitToLast=60';
      if (MID.test(after)) q = 'orderBy=%22%24key%22&startAt=%22' + after + '%22&limitToFirst=101';
      else if (MID.test(before)) q = 'orderBy=%22%24key%22&endAt=%22' + before + '%22&limitToLast=61';
      const d = (await fbReq('GET', 'gmsgs/' + GK(req.params.id) + '?' + q)) || {};
      const nowT = Date.now(), dead = {}; const jt = (g.members[me] && g.members[me].j) || 0; let list = Object.keys(d).sort().filter(k => k !== after && k !== before).map(k => Object.assign({ id: k }, unseal(d[k]))).filter(m => !(m.t < jt));   // العضو الجديد ميشوفش حتى بيانات الرسايل القديمة
      list = list.filter(m => { if (m.x && m.x < nowT) { dead['gmsgs/' + GK(req.params.id) + '/' + m.id] = null; if (m.mid) dead['gmedia/' + GK(req.params.id) + '/' + m.mid] = null; return false; } return true; });
      if (Object.keys(dead).length) multi(dead).catch(() => {});
      res.set('Cache-Control', 'no-store'); res.json({ ep: g.ep, msgs: list });
    } catch (e) { fail(res, e); }
  });
  app.post('/chat/groups/:id/msgs', LK(async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    if (!ulimit(me, 'msg', 45, 60000)) return res.status(429).json({ error: 'بتبعت بسرعة، استنى ثواني' });
    const B = req.body || {};
    if (!['m', 'e', 'd', 'v', 'x', 'p'].includes(B.m) || !ivOk(B.iv) || !b64ok(B.ct, 14000) || B.ct.length < 24) return res.status(400).json({ error: 'رسالة غلط' });
    try {
      const g = await member(req, res, me); if (!g) return;
      if (+B.ep !== g.ep) return res.status(409).json({ error: 'مفاتيح الجروب اتغيّرت، جرّب تاني', ep: g.ep });
      { const st = g.set || {}, plain = g.type === 'g' && g.members[me].r === 'm';
        if (plain && st.ao && ['m', 'v', 'x', 'p'].includes(B.m)) return res.status(403).json({ error: 'الجروب للمشرفين بس دلوقتي' });
        if (plain && st.img && B.mid) return res.status(403).json({ error: 'إرسال الصور والملفات ممنوع في الجروب ده' }); }
      const gid = req.params.id, id = mkIdG(g), t = Date.now(), msg = { u: me, ep: g.ep, iv: B.iv, ct: B.ct, m: B.m, t };
      if (+B.v === 2) msg.v = 2;
      if (B.m === 'p' && g.type === 'g' && g.members[me].r === 'm') return res.status(403).json({ error: 'التثبيت للمشرفين وصاحب الجروب بس' });
      if (B.x !== undefined && B.x !== null && B.m === 'm') { const x = +B.x; if (Number.isFinite(x) && x > t + 1000 && x < t + 32 * 864e5) msg.x = Math.floor(x); else if (msg.v === 2) return res.status(400).json({ error: 'مدة التبخّر غلط' }); }
      const o = {};
      if (B.mid) { if (!MID.test(B.mid)) return res.status(400).json({ error: 'ملف غلط' }); const mm = await ownerOf(gid, B.mid); if (mm !== me) return res.status(400).json({ error: 'الملف مش بتاعك' }); msg.mid = B.mid; }
      if (B.m === 'd') {
        if (!MID.test(B.del)) return res.status(400).json({ error: 'رسالة غلط' });
        const tg = unseal(await fbReq('GET', 'gmsgs/' + GK(gid) + '/' + B.del));
        if (tg && tg.u === me) { o['gmsgs/' + GK(gid) + '/' + B.del] = null; if (tg.mid) o['gmedia/' + GK(gid) + '/' + tg.mid] = null; }
        msg.del = B.del;
      }
      if (!ivFresh(gid, g.ep, B.iv)) return res.status(409).json({ error: 'رسالة مكررة (IV اتستخدم قبل كده)', replay: true });
      o['gmsgs/' + GK(gid) + '/' + id] = seal(msg);
      { const ng = clone(g); let ch = false; if (B.m === 'm') { ng.last = { t, u: me, id }; ch = true; } if (!g.rot && t - (g.rt || g.at || t) > ROT_AFTER) { ng.rot = true; ch = true; }   // تدوير دوري للمفتاح
        if (ch) gput(o, gid, ng); }
      await multi(o);
      emit(Object.keys(g.members), { t: 'm', g: gid, id, k: B.m, u: me });
      if (B.m === 'm') push.notify(Object.keys(g.members).filter(x => x !== me), { title: 'ماي شات', body: 'رسالة جديدة من ' + dnm(me), tag: 'fc' + gid, go: '#/forum/' + gid }, gid).catch(() => {});
      if (Math.random() < 0.03) prune(gid).catch(() => {});
      res.json({ id, t });
    } catch (e) { fail(res, e); }
  }));
  app.post('/chat/groups/:id/typing', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    if (!ulimit(me, 'ty', 20, 30000)) return res.json({ ok: true });
    try { const g = await member(req, res, me); if (!g) return; emit(Object.keys(g.members).filter(x => x !== me), { t: 'ty', g: req.params.id, u: me, v: req.body && req.body.v === 'rec' ? 'rec' : 'txt' }); res.json({ ok: true }); } catch (e) { fail(res, e); }
  });
  /* v13.60: مكالمات صوتية 30 ثانية — السيرفر وسيط إشارات بس (SDP/ICE)، الصوت نفسه WebRTC من جهاز لجهاز ومشفّر DTLS-SRTP */
  app.get('/chat/security', async (req, res) => {   // حالة الحماية الحقيقية (للشاشة التعريفية): بتقول لو تشفير الميتاداتا شغال فعلاً
    const me = await acAuth(req, res); if (!me) return; res.json({ e2e: true, meta: SEALED, ver: 1 });
  });
  app.get('/chat/call/ice', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    const ice = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
    const T = String(process.env.TURN_URLS || '').split(',').map(x => x.trim()).filter(x => /^turns?:/i.test(x));
    if (T.length && process.env.TURN_USER && process.env.TURN_CRED) ice.push({ urls: T, username: process.env.TURN_USER, credential: process.env.TURN_CRED });
    res.json({ ice });
  });
  const rings = new Map();   // gid -> {c,u,t,members} — الرنة الحالية (للي مش فاتح الموقع: بيجيبها أول ما يفتح)
  const RING_MS = 30000;
  app.get('/chat/call/pending', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return; const now = Date.now(), out = [];
    for (const [g, r] of rings) { if (now - r.t > RING_MS) { rings.delete(g); continue; } if (r.members.includes(me) && r.u !== me) out.push({ g, c: r.c, u: r.u, n: dnm(r.u), grp: r.grp ? 1 : 0, age: now - r.t }); }
    res.json({ calls: out });
  });
  /* v13.63: سجل المكالمات — السيرفر هو اللي بيحسب النتيجة (ردّ/فاتت/رفض) ويخزّنها لكل مشارك، فتظهر على كل أجهزته حتى لو كان مقفول الموقع */
  const callTr = new Map();
  async function callDone(c) {
    const r = callTr.get(c); if (!r) return; callTr.delete(c); clearTimeout(r.tm);
    const first = r.ans.size ? Math.min(...r.ans.values()) : 0, dur = first ? Math.max(0, Math.round((Date.now() - first) / 1000)) : 0, upd = {};
    for (const u of r.members) { const mine = u === r.from, st = mine ? (r.ans.size ? 'ans' : 'noans') : r.ans.has(u) ? 'ans' : r.dec.has(u) ? 'dec' : 'miss'; upd['calllog/' + UH(u) + '/' + c] = seal({ g: r.g, f: r.from, o: mine ? 1 : 0, s: st, t: r.t, d: st === 'ans' ? dur : 0, grp: r.grp ? 1 : 0 }); }
    try { await multi(upd); } catch (e) { log.warn('calllog: ' + String((e && e.message) || e)); }
    const miss = r.members.filter(u => u !== r.from && !r.ans.has(u) && !r.dec.has(u));
    if (miss.length) push.notify(miss, { title: 'ماي شات', body: 'مكالمة فائتة من ' + dnm(r.from), tag: 'fmiss' + r.g, go: '#/forum/' + r.g }, r.g + 'miss' + c).catch(() => {});
  }
  app.get('/chat/calls', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    if (!ulimit(me, 'clg', 30, 60000)) return res.status(429).json({ error: 'كتير قوي، استنى شوية' });
    try {
      const raw = (await fbReq('GET', 'calllog/' + UH(me))) || {}, o = {}; for (const [k, v] of Object.entries(raw)) { try { o[k] = unseal(v); } catch {} }
      const ks = Object.keys(o).filter(k => o[k] && o[k].t).sort((a, b) => o[b].t - o[a].t), drop = ks.slice(40);
      if (drop.length) { const u = {}; drop.forEach(k => { u['calllog/' + UH(me) + '/' + k] = null; }); multi(u).catch(() => {}); }
      res.set('Cache-Control', 'no-store'); res.json({ calls: ks.slice(0, 40).map(k => Object.assign({ c: k }, o[k])) });
    } catch (e) { fail(res, e); }
  });
  app.post('/chat/calls/clear', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    if (!ulimit(me, 'clc', 6, 60000)) return res.status(429).json({ error: 'كتير قوي، استنى شوية' });
    try { await fbReq('DELETE', 'calllog/' + UH(me)); res.json({ ok: true }); } catch (e) { fail(res, e); }
  });
  app.post('/chat/groups/:id/call', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    const B = req.body || {}, k = String(B.k || ''), c = String(B.c || ''), to = B.to == null ? '' : String(B.to);
    if (!['ring', 'join', 'offer', 'answer', 'ice', 'end', 'busy'].includes(k) || !/^[A-Za-z0-9]{6,24}$/.test(c)) return res.status(400).json({ error: 'طلب غلط' });
    const d = B.d == null ? null : String(typeof B.d === 'string' ? B.d : JSON.stringify(B.d)); if (d && d.length > 12000) return res.status(413).json({ error: 'كبير' });
    if (!ulimit(me, 'call' + (k === 'ring' ? 'o' : ''), k === 'ring' ? 6 : 400, k === 'ring' ? 300000 : 60000)) return res.status(429).json({ error: 'كتير قوي، استنى شوية' });
    try {
      const g = await member(req, res, me); if (!g) return; const gid = req.params.id, all = Object.keys(g.members);
      if (all.length > 12) return res.status(400).json({ error: 'المحادثة كبيرة قوي للمكالمات' });
      const others = all.filter(x => x !== me);
      if (['offer', 'answer', 'ice'].includes(k) && !others.includes(to)) return res.status(400).json({ error: 'مستلم غلط' });
      const dest = to && others.includes(to) ? [to] : others;
      if (k === 'ring') {
        const cur = rings.get(gid); if (cur && Date.now() - cur.t < RING_MS && cur.u !== me) return res.status(409).json({ error: 'في مكالمة شغالة في المحادثة دي' });
        if (rings.size > 300) for (const [x, v] of rings) if (Date.now() - v.t > RING_MS) rings.delete(x);
        rings.set(gid, { c, u: me, t: Date.now(), members: all, grp: g.type !== 'dm' });
        if (callTr.size > 400) for (const [x, v] of callTr) if (Date.now() - v.t > 120000) { clearTimeout(v.tm); callTr.delete(x); }
        callTr.set(c, { g: gid, from: me, t: Date.now(), members: all, grp: g.type !== 'dm', ans: new Map(), dec: new Set(), tm: setTimeout(() => callDone(c), 80000) });
        const ttl = g.type === 'dm' ? 'مكالمة واردة من ' + dnm(me) : 'مكالمة جماعية من ' + dnm(me);
        [0, 9000, 18000].forEach((w, i) => setTimeout(() => { const r = rings.get(gid); if (r && r.c === c) push.notify(others, { title: 'ماي شات', body: ttl, tag: 'fcall' + gid, go: '#/forum/' + gid, force: 1, call: 1 }, gid + 'call' + i).catch(() => {}); }, w));
      } else if (k === 'end') { const r = rings.get(gid); if (r && r.c === c && r.u === me) rings.delete(gid); }
      { const tr = callTr.get(c);
        if (tr && tr.g === gid) {
          if ((k === 'answer' || k === 'join') && me !== tr.from && !tr.ans.has(me)) { tr.ans.set(me, Date.now()); tr.dec.delete(me); if (tr.ans.size === 1) { const r = rings.get(gid); if (r && r.c === c) rings.delete(gid); } }
          else if (k === 'busy' && me !== tr.from && !tr.ans.has(me)) tr.dec.add(me);
          else if (k === 'end') { if (me !== tr.from && !tr.ans.has(me)) tr.dec.add(me); if (me === tr.from || g.type === 'dm') setTimeout(() => callDone(c), 400); }
        } }
      emit(dest, { t: 'call', g: gid, u: me, n: dnm(me), k, c, d, grp: g.type !== 'dm' ? 1 : 0, to: to || undefined });
      res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });
  app.post('/chat/groups/:id/read', LK(async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    const id = String((req.body && req.body.id) || ''); if (!MID.test(id)) return res.status(400).json({ error: 'رسالة غلط' });
    if (!ulimit(me, 'rd', 40, 60000)) return res.json({ ok: true });
    try { const g = await member(req, res, me); if (!g) return; if ((g.rd && g.rd[me] || '') >= id) return res.json({ ok: true }); { const ng = clone(g); ng.rd = Object.assign({}, ng.rd, { [me]: id }); const o = {}; gput(o, req.params.id, ng); await multi(o); } emit(Object.keys(g.members).filter(x => x !== me), { t: 'rd', g: req.params.id, u: me, id }); res.json({ ok: true }); } catch (e) { fail(res, e); }
  }));
  app.post('/chat/groups/:id/role', LK(async (req, res) => {
    if (!acLimit(req, res, 30, 'k8')) return;
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      const u = String((req.body && req.body.u) || ''), r = req.body && req.body.role === 'a' ? 'a' : 'm';
      if (g.type !== 'g' || g.owner !== me) return res.status(403).json({ error: 'صاحب الجروب بس هو اللي يعيّن المشرفين' });
      if (!g.members[u] || u === me) return res.status(400).json({ error: 'عضو غلط' });
      { const ng = clone(g); ng.members[u].r = r; const o = {}; gput(o, req.params.id, ng); await multi(o); } emit(Object.keys(g.members), { t: 'gr', g: req.params.id }); res.json({ ok: true });
    } catch (e) { fail(res, e); }
  }));

  /* v13.91 — إعدادات إدارة الجروب + روابط الدعوة (المفتاح بيتغلّف بسرّ في الـ # من الرابط، السيرفر عمره ما يشوفه) */
  app.post('/chat/groups/:id/settings', LK(async (req, res) => {
    if (!acLimit(req, res, 30, 'k9')) return;
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      if (g.type !== 'g' || (g.members[me].r !== 'o' && g.members[me].r !== 'a')) return res.status(403).json({ error: 'صاحب الجروب أو المشرفين بس' });
      const B = req.body || {}, set = { img: B.img ? 1 : 0, emo: B.emo ? 1 : 0, ao: B.ao ? 1 : 0, inv: B.inv === 0 || B.inv === false ? 0 : 1 };
      { const ng = clone(g); ng.set = set; const o = {}; gput(o, req.params.id, ng); await multi(o); } emit(Object.keys(g.members), { t: 'gr', g: req.params.id }); res.json({ ok: true, set });
    } catch (e) { fail(res, e); }
  }));
  const invAll = async gid => { const raw = (await fbReq('GET', 'ginv/' + GK(gid))) || {}, o = {}; for (const [k, v] of Object.entries(raw)) { try { o[k] = unseal(v); } catch {} } return o; };
  const IID = /^[0-9a-f]{16}$/, TTLS = [36e5, 864e5, 7 * 864e5, 30 * 864e5];
  app.post('/chat/groups/:id/invite', LK(async (req, res) => {
    if (!acLimit(req, res, 30, 'k10')) return;
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      if (g.type !== 'g' || (g.members[me].r !== 'o' && g.members[me].r !== 'a')) return res.status(403).json({ error: 'صاحب الجروب أو المشرفين بس يعملوا لينك دعوة' });
      if (g.set && g.set.inv === 0) return res.status(403).json({ error: 'روابط الدعوة متقفلة في الجروب ده' });
      const B = req.body || {}, ttl = +B.ttl; if (!TTLS.includes(ttl)) return res.status(400).json({ error: 'مدة غلط' });
      if (+B.ep !== g.ep || !ivOk(B.iv) || !b64ok(B.ct, 400)) return res.status(409).json({ error: 'الجروب اتغيّر، حدّث وجرّب تاني', ep: g.ep });
      const cur = await invAll(req.params.id), now = Date.now(), o = {}; let live = 0;
      for (const [k, v] of Object.entries(cur)) { if (!v || v.exp < now) o['ginv/' + GK(req.params.id) + '/' + k] = null; else live++; }
      if (live >= 10) return res.status(400).json({ error: 'عندك 10 روابط شغّالة، الغي واحد الأول' });
      const iid = nodeCrypto.randomBytes(8).toString('hex'), max = Math.max(0, Math.min(MAXM, +B.max | 0));
      o['ginv/' + GK(req.params.id) + '/' + iid] = seal({ by: me, exp: now + ttl, ep: g.ep, iv: B.iv, ct: B.ct, max, used: 0, at: now });
      await multi(o); res.json({ iid, exp: now + ttl });
    } catch (e) { fail(res, e); }
  }));
  app.get('/chat/groups/:id/invites', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      if (g.type !== 'g' || (g.members[me].r !== 'o' && g.members[me].r !== 'a')) return res.status(403).json({ error: 'للمشرفين بس' });
      const cur = await invAll(req.params.id), now = Date.now();
      res.set('Cache-Control', 'no-store'); res.json({ invites: Object.entries(cur).filter(([, v]) => v && v.exp > now).map(([id, v]) => ({ id, exp: v.exp, max: v.max || 0, used: v.used || 0, by: v.by })) });
    } catch (e) { fail(res, e); }
  });
  app.delete('/chat/groups/:id/invite/:iid', LK(async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    try {
      const g = await member(req, res, me); if (!g) return;
      if (g.type !== 'g' || (g.members[me].r !== 'o' && g.members[me].r !== 'a')) return res.status(403).json({ error: 'للمشرفين بس' });
      if (!IID.test(req.params.iid)) return res.status(400).json({ error: 'لينك غلط' });
      await fbReq('DELETE', 'ginv/' + GK(req.params.id) + '/' + req.params.iid); res.json({ ok: true });
    } catch (e) { fail(res, e); }
  }));
  const getInv = async (req, res) => {
    if (!GID.test(req.params.id) || !IID.test(req.params.iid)) { res.status(404).json({ error: 'اللينك مش شغّال' }); return null; }
    const v = unseal(await fbReq('GET', 'ginv/' + GK(req.params.id) + '/' + req.params.iid));
    if (!v || v.exp < Date.now() || (v.max && v.used >= v.max)) { res.status(410).json({ error: 'اللينك ده خلص أو اتلغى' }); return null; }
    const g = await gget(req.params.id);
    if (!g || !g.members || g.type !== 'g' || (g.set && g.set.inv === 0)) { res.status(410).json({ error: 'اللينك ده خلص أو اتلغى' }); return null; }
    return { v, g };
  };
  app.get('/chat/invite/:id/:iid', async (req, res) => {
    if (!acLimit(req, res, 40, 'k11')) return;
    const me = await acAuth(req, res); if (!me) return;
    try {
      const r = await getInv(req, res); if (!r) return;
      res.set('Cache-Control', 'no-store');
      res.json({ ep: r.v.ep, iv: r.v.iv, ct: r.v.ct, exp: r.v.exp, meta: r.g.meta, n: Object.keys(r.g.members).length, already: !!r.g.members[me], gep: r.g.ep });
    } catch (e) { fail(res, e); }
  });
  app.post('/chat/invite/:id/:iid/join', LK(async (req, res) => {
    if (!acLimit(req, res, 15, 'k12')) return;
    const me = await acAuth(req, res); if (!me) return;
    try {
      const r = await getInv(req, res); if (!r) return; const { v, g } = r, gid = req.params.id;
      if (g.members[me]) return res.json({ ok: true, id: gid, already: true });
      if (!wrapOk(req.body && req.body.wrap)) return res.status(400).json({ error: 'مفاتيح ناقصة' });
      if (Object.keys(g.members).length >= MAXM) return res.status(400).json({ error: 'الجروب اتملى (لحد ' + MAXM + ')' });
      if (await isBanned(me)) return res.status(403).json({ error: 'حسابك موقوف' });
      const p = await profile(me); if (!p || !p.pub) return res.status(400).json({ error: 'فعّل الدردشة المشفّرة الأول' });
      if ((await ugList(me)).length >= MAXG) return res.status(400).json({ error: 'وصلت للحد الأقصى من المحادثات' });
      const ng = clone(g), o = {}; ng.members[me] = { r: 'm', j: Date.now() }; ng.rot = true; gput(o, gid, ng); ugSet(o, me, gid);
      o[gkPath(gid, me) + '/' + v.ep] = gkWrap({ from: me, iv: req.body.wrap.iv, ct: req.body.wrap.ct }); o['ginv/' + GK(gid) + '/' + req.params.iid] = seal(Object.assign({}, v, { used: (v.used || 0) + 1 }));
      await multi(o); emit([...Object.keys(g.members), me], { t: 'gr', g: gid }); res.json({ ok: true, id: gid });
    } catch (e) { fail(res, e); }
  }));
  async function prune(gid) {
    const K = GK(gid), ks = Object.keys((await fbReq('GET', 'gmsgs/' + K + '?shallow=true')) || {}).sort();
    if (ks.length <= KEEP) return;
    const drop = ks.slice(0, ks.length - KEEP + 100), o = {};
    for (const k of drop) { o['gmsgs/' + K + '/' + k] = null; }
    const media = (await fbReq('GET', 'gmedia/' + K + '?shallow=true')) || {};
    const mk = Object.keys(media).sort(); if (mk.length > 400) for (const k of mk.slice(0, mk.length - 300)) o['gmedia/' + K + '/' + k] = null;
    await multi(o);
  }
  app.post('/chat/groups/:id/media', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    if (!ulimit(me, 'med', 15, 60000)) return res.status(429).json({ error: 'بتبعت ملفات بسرعة، استنى شوية' });
    const d = req.body && req.body.d;
    if (!b64ok(d, 2600000)) return res.status(413).json({ error: 'الملف كبير (الحد حوالي 1.9 ميجا)' });
    try {
      const g = await member(req, res, me); if (!g) return;
      if (g.type === 'g' && g.members[me].r === 'm' && g.set && (g.set.img || g.set.ao)) return res.status(403).json({ error: 'إرسال الصور والملفات ممنوع في الجروب ده' });
      const id = mkIdG(g); await fbReq('PUT', 'gmedia/' + GK(req.params.id) + '/' + id, SEALED ? { d, s: seal({ u: me, t: Date.now() }).s } : { d, u: me, t: Date.now() }); res.json({ id });
    } catch (e) { fail(res, e); }
  });
  app.get('/chat/groups/:id/media/:mid', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    if (!MID.test(req.params.mid)) return res.status(400).json({ error: 'ملف غلط' });
    try {
      const g = await member(req, res, me); if (!g) return;
      const m = await fbReq('GET', 'gmedia/' + GK(req.params.id) + '/' + req.params.mid);
      if (!m || !m.d) return res.status(404).json({ error: 'الملف اتمسح' });
      res.set('Cache-Control', 'private, max-age=3600'); res.json({ d: m.d });
    } catch (e) { fail(res, e); }
  });

  /* ---- اكتشاف ناس تكلمهم (بدون ما تدوّر باليوزر) ---- */
  let pcache = { t: 0, v: null };
  async function allProfiles() { if (pcache.v && Date.now() - pcache.t < 20000) return pcache.v; const v = (await fbReq('GET', 'profiles')) || {}, b = (await fbReq('GET', 'bans')) || {}; pcache = { t: Date.now(), v: { p: v, b } }; return pcache.v; }
  app.get('/chat/people', async (req, res) => {
    if (!acLimit(req, res, 40, 'k9')) return;
    const me = await acAuth(req, res); if (!me) return;
    try {
      const { p, b } = await allProfiles(), q = String(req.query.q || '').trim().toLowerCase().slice(0, 24), onlyOn = req.query.on === '1', out = []; let onc = 0;
      for (const [u, x] of Object.entries(p)) {
        if (u === me || !x || !x.name || !x.pub || x.nd || b[u] || !UK.test(u)) continue;
        if (onlyOn && (x.hs || !subs.has(u))) continue;
        if (q && !(String(x.name).toLowerCase().includes(q) || String(x.dn || '').toLowerCase().includes(q))) continue;
        const o = pub(u, x); o.on = !x.hs && subs.has(u); if (o.on) onc++; out.push(o);
      }
      out.sort((a, b2) => (b2.on ? 1 : 0) - (a.on ? 1 : 0) || (b2.ver ? 1 : 0) - (a.ver ? 1 : 0) || ((b2.ls || 0) - (a.ls || 0)) || String(a.name).localeCompare(String(b2.name)));
      res.set('Cache-Control', 'no-store'); res.json({ people: out.slice(0, 60), total: out.length, online: onc });
    } catch (e) { fail(res, e); }
  });

  /* ---- لوحة الأدمن: المستخدمين / حظر / مسح (لصاحب الموقع بس) ---- */
  const owner = (req, res) => { if (!req.isOwner) { res.status(403).json({ error: 'للأدمن بس' }); return false; } return true; };
  const isOwnerUser = async u => { const r = await fbReq('GET', 'users/' + u).catch(() => null); return !!(r && OWN.has(String(r.name || '').toLowerCase())); };
  app.get('/admin/whoami', (req, res) => { if (!owner(req, res)) return; res.json({ ok: true }); });
  app.get('/admin/users', async (req, res) => {
    if (!owner(req, res)) return;
    try {
      const [us, ps, bs, ug] = await Promise.all([fbReq('GET', 'users'), fbReq('GET', 'profiles'), fbReq('GET', 'bans'), fbReq('GET', 'ugroups')]);
      const q = String(req.query.q || '').trim().toLowerCase().slice(0, 24), out = [];
      for (const [u, r] of Object.entries(us || {})) {
        if (!r || !r.name) continue; const p = (ps || {})[u] || {};
        if (q && !(String(r.name).toLowerCase().includes(q) || String(p.dn || '').toLowerCase().includes(q))) continue;
        out.push({ u, name: r.name, dn: p.dn || '', at: r.at || 0, ls: p.ls || 0, on: subs.has(u), e2e: !!p.pub, av: p.av || 0, groups: Object.keys((ug || {})[UH(u)] || {}).length, banned: (bs || {})[u] ? { t: bs[u].t, why: bs[u].why || '' } : null, owner: OWN.has(String(r.name).toLowerCase()), ver: VER.has(String(r.name).toLowerCase()) });
      }
      out.sort((a, b) => (b.on ? 1 : 0) - (a.on ? 1 : 0) || (b.ls || b.at) - (a.ls || a.at));
      res.set('Cache-Control', 'no-store'); res.json({ users: out.slice(0, 500), total: out.length });
    } catch (e) { fail(res, e); }
  });
  async function killSessions(u, keep) {
    const ss = (await fbReq('GET', 'sessions')) || {}, o = {}; for (const [h, v] of Object.entries(ss)) if (v && v.u === u && h !== keep) o['sessions/' + h] = null;
    if (Object.keys(o).length) await multi(o);
    gateClear(); const set = subs.get(u); if (set) { for (const r of set) { try { r.end(); } catch {} } subs.delete(u); }
  }
  /* ---- إشعار عام لكل مستخدمي الموقع (الأدمن بيبعت، والكل بيشوفه) ---- */
  let bcCache = { t: 0, list: [] };
  const bcList = async () => {
    if (Date.now() - bcCache.t < 30000) return bcCache.list;
    const o = (await fbReq('GET', 'broadcasts').catch(() => null)) || {};
    bcCache = { t: Date.now(), list: Object.entries(o).filter(([, v]) => v && v.title).map(([id, v]) => ({ id, t: v.t || 0, title: v.title, body: v.body || '', go: v.go || '' })).sort((a, b) => b.t - a.t).slice(0, 15) };
    return bcCache.list;
  };
  app.get('/broadcasts', async (req, res) => {
    try { res.set('Cache-Control', 'public, max-age=20'); res.json({ list: await bcList() }); } catch (e) { res.json({ list: [] }); }
  });
  app.post('/admin/broadcast', async (req, res) => {
    if (!owner(req, res)) return;
    if (!ulimit(req.user || 'k', 'bc', 10, 3600000)) return res.status(429).json({ error: 'بعتّ إشعارات كتير، استنى شوية' });
    const B = req.body || {}, title = String(B.title || '').trim().slice(0, 80), body = String(B.body || '').trim().slice(0, 400); let go = String(B.go || '').trim().slice(0, 300);
    if (!title) return res.status(400).json({ error: 'اكتب عنوان للإشعار' });
    if (go && !/^(#\/|https:\/\/)/.test(go)) return res.status(400).json({ error: 'الرابط لازم يبدأ بـ #/ أو https://' });
    try {
      const id = mkId(); await fbReq('PUT', 'broadcasts/' + id, { t: Date.now(), title, body, go, by: req.user || 'admin' });
      const o = (await fbReq('GET', 'broadcasts').catch(() => null)) || {}, ids = Object.keys(o).sort(); if (ids.length > 30) { const del = {}; ids.slice(0, ids.length - 30).forEach(k => del['broadcasts/' + k] = null); await multi(del).catch(() => {}); }
      bcCache.t = 0; res.json({ ok: true, id });
    } catch (e) { fail(res, e); }
  });
  app.delete('/admin/broadcast/:id', async (req, res) => {
    if (!owner(req, res)) return; const id = String(req.params.id || ''); if (!/^[a-z0-9]{6,20}$/i.test(id)) return res.status(400).json({ error: 'غلط' });
    try { await fbReq('DELETE', 'broadcasts/' + id); bcCache.t = 0; res.json({ ok: true }); } catch (e) { fail(res, e); }
  });
  app.post('/admin/users/:u/ban', async (req, res) => {
    if (!owner(req, res)) return; const u = req.params.u; if (!UK.test(u)) return res.status(400).json({ error: 'مستخدم غلط' });
    if (!ulimit(req.user || 'k', 'adm', 60, 60000)) return res.status(429).json({ error: 'استنى شوية' });
    try {
      if (req.user === u || await isOwnerUser(u)) return res.status(400).json({ error: 'مينفعش تحظر حساب الأدمن' });
      if (!(await fbReq('GET', 'users/' + u))) return res.status(404).json({ error: 'المستخدم مش موجود' });
      const why = clean(req.body && req.body.why, 80);
      await fbReq('PUT', 'bans/' + u, { t: Date.now(), why, by: req.user || 'admin' }); pcache.t = 0; await killSessions(u); log.info && log.info('admin: banned ' + u); res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });
  app.post('/admin/users/:u/unban', async (req, res) => {
    if (!owner(req, res)) return; const u = req.params.u; if (!UK.test(u)) return res.status(400).json({ error: 'مستخدم غلط' });
    try { await fbReq('DELETE', 'bans/' + u); pcache.t = 0; gateClear(); res.json({ ok: true }); } catch (e) { fail(res, e); }
  });
  async function purgeUser(u) {
    const ids = await ugList(u);
    for (const gid of ids) {
      await (async () => {
        const prev = locks.get(gid) || Promise.resolve(); let rel; const mine = new Promise(r => { rel = r; }), chain = prev.then(() => mine); locks.set(gid, chain); await prev.catch(() => {});
        try {
          const g = await gget(gid); if (!g || !g.members) return;
          if (g.type === 'dm') return wipe(gid, g);
          const rest = Object.entries(g.members).filter(([k]) => k !== u);
          if (!rest.length) return wipe(gid, g);
          const ng = clone(g), o = {}; delete ng.members[u]; o[gkPath(gid, u)] = null; ng.rot = true;
          if (g.owner === u) { rest.sort((a, b) => (a[1].j || 0) - (b[1].j || 0)); ng.owner = rest[0][0]; ng.members[rest[0][0]].r = 'o'; }
          gput(o, gid, ng); await multi(o); emit(rest.map(x => x[0]), { t: 'gr', g: gid });
        } finally { rel(); if (locks.get(gid) === chain) locks.delete(gid); }
      })();
    }
    await killSessions(u);
    await multi({ ['users/' + u]: null, ['profiles/' + u]: null, ['avatars/' + u]: null, ['ekeys/' + u]: null, ['userdata/' + u]: null, ['ugroups/' + UH(u)]: null, ['calllog/' + UH(u)]: null, ['bans/' + u]: null });
    pcache.t = 0; gateClear();
  }
  app.delete('/admin/users/:u', async (req, res) => {
    if (!owner(req, res)) return; const u = req.params.u; if (!UK.test(u)) return res.status(400).json({ error: 'مستخدم غلط' });
    if (!ulimit(req.user || 'k', 'adm', 60, 60000)) return res.status(429).json({ error: 'استنى شوية' });
    try {
      if (req.user === u || await isOwnerUser(u)) return res.status(400).json({ error: 'مينفعش تمسح حساب الأدمن' });
      if (!(await fbReq('GET', 'users/' + u))) return res.status(404).json({ error: 'المستخدم مش موجود' });
      await purgeUser(u); log.info && log.info('admin: deleted ' + u); res.json({ ok: true });
    } catch (e) { fail(res, e); }
  });
};
