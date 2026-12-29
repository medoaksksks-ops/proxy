/* v13.57 — Web Push للدردشة (الموقع مقفول). VAPID + تشفير aes128gcm (RFC 8291) من غير مكتبات.
   السيرفر مبيعرفش نص الرسايل (E2E)، فالإشعار عام: «رسالة جديدة من فلان». */
const nodeCrypto = require('crypto');
const b64u = b => Buffer.from(b).toString('base64url');
const unb64u = s => Buffer.from(String(s), 'base64url');
const HOST_OK = /^(?:[a-z0-9-]+\.)*(?:googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com|push\.microsoft\.com)$/i;
module.exports = function (app, D, subsMap) {
  const { fbReq, acAuth, log } = D;
  let keys = null;
  async function vapid() {
    if (keys) return keys;
    let k = process.env.VAPID_PRIVATE && process.env.VAPID_PUBLIC ? { d: process.env.VAPID_PRIVATE, pub: process.env.VAPID_PUBLIC } : await fbReq('GET', 'vapid').catch(() => null);
    if (!k || !k.d || !k.pub) {
      const e = nodeCrypto.createECDH('prime256v1'); e.generateKeys();
      k = { d: b64u(e.getPrivateKey()), pub: b64u(e.getPublicKey()) };
      await fbReq('PUT', 'vapid', k);
    }
    const pub = unb64u(k.pub);
    keys = { pub: k.pub, priv: nodeCrypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: k.d, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: 'jwk' }) };
    return keys;
  }
  function jwt(aud, priv) {
    const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), c = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:push@mytubeeee.vercel.app' }));
    const sig = nodeCrypto.sign('sha256', Buffer.from(h + '.' + c), { key: priv, dsaEncoding: 'ieee-p1363' });
    return h + '.' + c + '.' + b64u(sig);
  }
  function encrypt(sub, data) {
    const uaPub = unb64u(sub.p256dh), auth = unb64u(sub.auth), salt = nodeCrypto.randomBytes(16);
    const ecdh = nodeCrypto.createECDH('prime256v1'); ecdh.generateKeys(); const asPub = ecdh.getPublicKey(), secret = ecdh.computeSecret(uaPub);
    const ikm = Buffer.from(nodeCrypto.hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub]), 32));
    const cek = Buffer.from(nodeCrypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(nodeCrypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const ci = nodeCrypto.createCipheriv('aes-128-gcm', cek, nonce), ct = Buffer.concat([ci.update(Buffer.concat([Buffer.from(data), Buffer.from([2])])), ci.final(), ci.getAuthTag()]);
    const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
    return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
  }
  const sk = ep => nodeCrypto.createHash('sha256').update(ep).digest('hex').slice(0, 24);
  async function send(u, id, sub, payload) {
    const k = await vapid(), url = new URL(sub.ep);
    const r = await fetch(sub.ep, { method: 'POST', headers: { Authorization: 'vapid t=' + jwt(url.origin, k.priv) + ', k=' + k.pub, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: payload && payload.call ? '30' : '3600', Urgency: 'high' }, body: encrypt(sub, JSON.stringify(payload)), signal: AbortSignal.timeout(10000) });
    if (r.status === 404 || r.status === 410) await fbReq('PUT', 'push/' + u + '/' + id, null).catch(() => {});
    else if (!r.ok) log.warn && log.warn('push ' + r.status);
    return r.status;
  }
  const last = new Map();
  async function notify(users, payload, gid) {
    for (const u of users) {
      try {
        if (subsMap.get(u) && subsMap.get(u).size) continue;                 // الموقع مفتوح عنده: بيوصله لحظي
        const lk = u + '|' + gid, n = Date.now(); if (n - (last.get(lk) || 0) < 15000) continue; last.set(lk, n); if (last.size > 5000) last.clear();
        const all = await fbReq('GET', 'push/' + u).catch(() => null); if (!all) continue;
        for (const [id, sub] of Object.entries(all)) if (sub && sub.ep) send(u, id, sub, payload).catch(() => {});
      } catch {}
    }
  }
  app.get('/chat/push/key', async (req, res) => { const me = await acAuth(req, res); if (!me) return; try { res.json({ key: (await vapid()).pub }); } catch { res.status(503).json({ error: 'مش متاح دلوقتي' }); } });
  app.post('/chat/push/sub', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return; const B = req.body || {}, K = B.keys || {};
    try {
      const url = new URL(String(B.endpoint || ''));
      if (url.protocol !== 'https:' || !HOST_OK.test(url.hostname) || String(B.endpoint).length > 600) return res.status(400).json({ error: 'endpoint غير مدعوم' });
      if (!/^[A-Za-z0-9_-]{80,100}$/.test(String(K.p256dh || '')) || !/^[A-Za-z0-9_-]{20,30}$/.test(String(K.auth || ''))) return res.status(400).json({ error: 'مفاتيح غلط' });
      const cur = (await fbReq('GET', 'push/' + me).catch(() => null)) || {}, id = sk(B.endpoint);
      if (!cur[id] && Object.keys(cur).length >= 5) { const old = Object.entries(cur).sort((a, b) => (a[1].at || 0) - (b[1].at || 0))[0]; await fbReq('PUT', 'push/' + me + '/' + old[0], null); }
      await fbReq('PUT', 'push/' + me + '/' + id, { ep: B.endpoint, p256dh: K.p256dh, auth: K.auth, at: Date.now() }); res.json({ ok: true });
    } catch { res.status(400).json({ error: 'طلب غلط' }); }
  });
  app.post('/chat/push/unsub', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return; const ep = String((req.body || {}).endpoint || '');
    try { if (ep) await fbReq('PUT', 'push/' + me + '/' + sk(ep), null); else await fbReq('PUT', 'push/' + me, null); res.json({ ok: true }); } catch { res.status(500).json({ error: 'فشل' }); }
  });
  const tl = new Map();
  app.post('/chat/push/test', async (req, res) => {
    const me = await acAuth(req, res); if (!me) return;
    if (Date.now() - (tl.get(me) || 0) < 8000) return res.status(429).json({ error: 'استنى كام ثانية وجرّب تاني' }); tl.set(me, Date.now());
    try {
      const all = (await fbReq('GET', 'push/' + me).catch(() => null)) || {}, ids = Object.entries(all).filter(([, v]) => v && v.ep);
      if (!ids.length) return res.json({ ok: false, n: 0, error: 'مفيش جهاز مسجّل. دوس «فعّل» الأول.' });
      const codes = []; for (const [id, sub] of ids) codes.push(await send(me, id, sub, { title: 'ماي شات', body: 'ده إشعار تجريبي ✓ الإشعارات شغّالة', tag: 'fctest', go: '#/forum', force: 1 }).catch(() => 0));
      res.json({ ok: codes.some(c => c >= 200 && c < 300), n: ids.length, codes });
    } catch { res.status(500).json({ error: 'فشل' }); }
  });
  return { notify, _t: { encrypt, jwt, vapid } };
};
