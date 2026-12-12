/* Paired ECDH keys protect commands and slide state over HTTPS. */
(() => {
  'use strict';
  const relay = 'https://ntfy.sh';
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const curve = {name: 'ECDH', namedCurve: 'P-256'};
  const encode = bytes => btoa(Array.from(new Uint8Array(bytes), n => String.fromCharCode(n)).join(''))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const decode = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  const isPublicKey = value => typeof value === 'string' && /^B[A-Za-z0-9_-]{86}$/.test(value);
  const nonce = () => encode(crypto.getRandomValues(new Uint8Array(16)));
  const digest = async text => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))),
    b => b.toString(16).padStart(2, '0')).join('');

  async function identity(saved) {
    if (saved && isPublicKey(saved.pub) && saved.jwk) {
      const key = await crypto.subtle.importKey('jwk', saved.jwk, curve, false, ['deriveKey']);
      return {pub: saved.pub, key, saved};
    }
    const pair = await crypto.subtle.generateKey(curve, true, ['deriveKey']);
    const pub = encode(await crypto.subtle.exportKey('raw', pair.publicKey));
    return {pub, key: pair.privateKey, saved: {pub, jwk: await crypto.subtle.exportKey('jwk', pair.privateKey)}};
  }
  async function shared(privateKey, pub) {
    const publicKey = await crypto.subtle.importKey('raw', decode(pub), curve, false, []);
    return crypto.subtle.deriveKey({name:'ECDH', public:publicKey}, privateKey, {name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
  }

  // Random per-show topic. The QR key stays in the two browsers, and each
  // controller has its own ECDH key. The relay transports only AES-GCM frames.
  async function channel({host, path, side, receive, online, offline}) {
    const room = await digest('lyceum/remote/v2/' + path + '/' + host);
    const url = relay + '/' + room;
    const aad = (from, client) => encoder.encode(room + '/' + from + '/' + client);
    let stream, closed = false, receiving = Promise.resolve(), outgoing = Promise.resolve();
    let writes = 0;
    function onMessage(event) {
      receiving = receiving.then(async () => {
        if (closed) return;
        const frame = JSON.parse(JSON.parse(event.data).message);
        if (!frame || frame.from !== (side === 'screen' ? 'phone' : 'screen') ||
            !isPublicKey(frame.client) || typeof frame.iv !== 'string' || frame.iv.length !== 16 ||
            typeof frame.data !== 'string' || frame.data.length > 5200) return;
        const decrypt = async key => JSON.parse(decoder.decode(await crypto.subtle.decrypt({
          name:'AES-GCM', iv:decode(frame.iv), additionalData:aad(frame.from, frame.client)
        }, key, decode(frame.data))));
        await receive(frame.client, decrypt);
      }).catch(() => {}); // Invalid or unauthenticated input has no effect on a show.
    }
    return {
      start() {
        stream = new EventSource(url + '/sse');
        stream.addEventListener('open', e => { if (e.data) online(); });
        stream.onmessage = onMessage;
        stream.onerror = () => { if (!closed) offline(); };
      },
      close() { closed = true; stream?.close(); },
      send(client, key, message) {
        if (closed || writes >= 3 || stream?.readyState !== EventSource.OPEN) return;
        writes++;
        outgoing = outgoing.then(async () => {
          if (closed) return;
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const data = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:aad(side, client)}, key, encoder.encode(JSON.stringify(message)));
          if (closed) return;
          const abort = new AbortController();
          const timer = setTimeout(() => abort.abort(), 8000);
          try {
            const response = await fetch(url + '?cache=no&firebase=no', {method:'POST',
              credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', signal:abort.signal,
              body:JSON.stringify({from:side, client, iv:encode(iv), data:encode(data)})});
            if (!response.ok) throw new Error(String(response.status));
          } finally { clearTimeout(timer); }
        }).catch(error => { if (!closed) offline(error.message === '429'); }).finally(() => writes--);
        return outgoing;
      }
    };
  }

  function read(name) {
    try { return JSON.parse(sessionStorage.getItem(name)); } catch (_) { return null; }
  }
  function save(name, value) {
    try {
      if (value) sessionStorage.setItem(name, JSON.stringify(value));
      else sessionStorage.removeItem(name);
    } catch (_) { /* Pairing still works with in-memory keys. */ }
  }
  function preview(value) {
    try {
      const url = new URL(value, location.href);
      return url.origin === location.origin && /\.(jpg|jpeg|png|webp)$/i.test(url.pathname) ? url.href : '';
    } catch (_) { return ''; }
  }
  window.IvRemote = Object.freeze({identity, shared, isPublicKey, nonce, channel, read, save, preview});
})();
