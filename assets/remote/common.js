/* Paired ECDH keys protect commands and slide state over HTTPS. */
(() => {
  'use strict';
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

  // The QR contains the screen's public key. Both relays see a derived
  // room name and ciphertext. Each phone uses its own ECDH key.
  async function channel({host, path, side, receive, online, offline}) {
    const room = await digest('lyceum/remote/v3/' + path + '/' + host);
    const socketId = await digest(room);
    const notifyUrl = 'https://ntfy.sh/' + room;
    const mux = io('https://multiplex.up.railway.app', {autoConnect:false, forceNew:true,
      transports:['polling','websocket'], jsonp:false, timeout:7000, reconnectionDelayMax:30000});
    const aad = (from, client) => encoder.encode(room + '/' + from + '/' + client);
    const receipts = new Map(), seen = new Set();
    let stream, closed = false, available = false, writes = 0;
    let receiving = Promise.resolve(), outgoing = Promise.resolve(), authenticated = 0;
    function availability() {
      if (closed) return;
      const up = mux.connected || stream?.readyState === EventSource.OPEN;
      if (available === up) return;
      available = up;
      if (up) online(); else offline();
    }
    function emit(frame) {
      mux.emit('multiplex-statechanged', {secret:room, socketId, ...frame});
    }
    function incoming(frame, viaSocket) {
      if (closed || !frame || frame.from !== (side === 'screen' ? 'phone' : 'screen')) return;
      if (viaSocket && typeof frame.receipt === 'string') {
        receipts.get(frame.receipt)?.(true);
        return;
      }
      if (!isPublicKey(frame.client) || typeof frame.iv !== 'string' || frame.iv.length !== 16 ||
          typeof frame.data !== 'string' || frame.data.length > 200000) return;
      receiving = receiving.then(async () => {
        if (closed || seen.has(frame.iv)) return;
        const decrypt = async key => {
          const clear = await crypto.subtle.decrypt({name:'AES-GCM', iv:decode(frame.iv),
            additionalData:aad(frame.from, frame.client)}, key, decode(frame.data));
          const {message, receipt} = JSON.parse(decoder.decode(clear));
          if (typeof receipt !== 'string' || receipt.length !== 22) throw new Error('Invalid frame');
          authenticated++;
          if (viaSocket && mux.connected) emit({from:side, receipt});
          seen.add(frame.iv);
          if (seen.size > 128) seen.delete(seen.values().next().value);
          return message;
        };
        await receive(frame.client, decrypt);
      }).catch(() => {}); // Invalid or unauthenticated input has no effect on a show.
    }
    mux.on(socketId, frame => incoming(frame, true));
    mux.on('connect', availability);
    mux.on('disconnect', availability);
    async function deliver(frame, receipt) {
      if (mux.connected) {
        // Only a peer that decrypted this frame can return the one-use receipt.
        const delivered = await new Promise(resolve => {
          const timer = setTimeout(() => resolve(false), 1800);
          receipts.set(receipt, value => { clearTimeout(timer); resolve(value); });
          emit(frame);
        });
        receipts.delete(receipt);
        if (delivered || closed) return;
      }
      const body = JSON.stringify(frame);
      for (let attempt = 0; !closed; attempt++) {
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), 8000);
        try {
          const response = await fetch(notifyUrl + '?cache=no&firebase=no', {method:'POST',
            credentials:'omit', referrerPolicy:'no-referrer', redirect:'error', signal:abort.signal, body});
          if (response.ok) return;
          if (response.status !== 429 || attempt >= 2 || (await response.json()).code !== 42901) {
            throw new Error(String(response.status));
          }
        } finally { clearTimeout(timer); }
        // A short request burst refills. A daily quota requires the operator's attention.
        await new Promise(resolve => setTimeout(resolve, 5500 * (attempt + 1)));
      }
    }
    return {
      start() {
        mux.connect();
        stream = new EventSource(notifyUrl + '/sse');
        stream.addEventListener('open', e => { if (e.data) availability(); });
        stream.onmessage = event => {
          try { incoming(JSON.parse(JSON.parse(event.data).message), false); } catch (_) {}
        };
        stream.onerror = availability;
      },
      close() {
        closed = true;
        stream?.close();
        mux.off();
        mux.disconnect();
        for (const resolve of receipts.values()) resolve(false);
        receipts.clear();
      },
      send(client, key, message) {
        if (closed || (writes >= 3 && message.type !== 'ended' && message.type !== 'leave')) return;
        const before = authenticated;
        writes++;
        outgoing = outgoing.then(async () => {
          if (closed) return;
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const receipt = nonce();
          const clear = encoder.encode(JSON.stringify({message,receipt}));
          const data = await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:aad(side, client)}, key, clear);
          if (!closed) await deliver({from:side, client, iv:encode(iv), data:encode(data)}, receipt);
        }).catch(error => {
          if (!closed && before === authenticated && message.type !== 'busy' && message.type !== 'ended') {
            offline(error.message === '429');
          }
        }).finally(() => writes--);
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
