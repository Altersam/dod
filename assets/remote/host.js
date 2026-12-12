/* Presenter pairing and slide control. */
(() => {
  'use strict';
  const base = new URL('.', document.currentScript.src);
  let dependencies;
  function load(path) { return new Promise((resolve,reject) => { const s=document.createElement('script'); s.src=new URL(path,base); s.onload=resolve; s.onerror=reject; document.head.append(s); }); }
  function ready() {
    if (!dependencies) {
      dependencies = Promise.all([load('common.js?v=3'), load('vendor/socket.io-2.5.0.js'), load('vendor/qrcode-1.4.4.js')])
        .catch(error => { dependencies = null; throw error; });
    }
    return dependencies;
  }
  function mount(adapter) {
    for (const key of ['getState','navigate','subscribe','setRemoteMode']) if(typeof adapter[key]!=='function') throw new TypeError('IvRemoteHost: '+key);
    const root=document.createElement('iv-remote-host'); document.body.append(root);
    const dom=root.attachShadow({mode:'open'});
    dom.innerHTML=`<style>
      :host{position:fixed;inset:auto auto max(8px,env(safe-area-inset-bottom)) max(8px,env(safe-area-inset-left));z-index:2147483646;font:16px Golos,Arial,sans-serif;color:#10364c}*{box-sizing:border-box}button{font:inherit;cursor:pointer;border:0;border-radius:14px;background:#d4f5f6;color:#10364c;min-height:44px;padding:10px 18px}button:focus-visible,a:focus-visible{outline:3px solid #007ea4;outline-offset:3px}.tiny{width:36px;min-height:36px;padding:4px;border:1px solid #53b9c9;background:#effbfc;box-shadow:0 2px 10px #063b4c22;font-size:21px;border-radius:50%}.tiny.paired{width:auto;padding:5px 10px;border-radius:22px;font-size:14px;font-weight:600}dialog{border:0;border-radius:24px;padding:28px;max-width:min(92vw,460px);max-height:90dvh;overflow:auto;color:inherit;box-shadow:0 16px 80px #002c5055;background:#f5fcff}dialog::backdrop{background:#092e4c99}h2{font:800 25px Manrope,Arial;margin:0 0 12px}p{line-height:1.55;margin:12px 0}#qr{background:white;padding:14px;border-radius:16px;max-width:290px;margin:16px auto}#qr svg{display:block;width:100%;height:auto}.actions{display:flex;gap:10px;flex-wrap:wrap}#end{background:#103e58;color:white}#status{min-height:48px}a{color:#006f91} [hidden]{display:none!important}
    </style><button class="tiny" aria-label="Пульт с планшета" title="Пульт с планшета">⌁</button><dialog aria-labelledby="heading"><h2 id="heading">Пульт с планшета</h2><p>Наведите камеру телефона на QR. На телефоне появятся стрелки и заметки к текущему слайду.</p><p id="status" role="status">Подготовка подключения…</p><div id="qr" hidden></div><p><a id="link" hidden target="_blank" rel="noopener noreferrer">Открыть пульт на этом устройстве</a></p><div class="actions"><button id="close">Закрыть окно</button><button id="end">Завершить сеанс</button></div></dialog>`;
    const $=s=>dom.querySelector(s), dialog=$('dialog'), status=$('#status');
    const button = $('.tiny');
    const localRoot = new URL('../../', base);
    const published = document.querySelector('a.final-qr')?.href;
    const onComputer = location.protocol === 'file:' || ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
    const phoneRoot = onComputer && /^https:\/\/altersam\.github\.io\/(IV|dod)\/$/.test(published) ? published : localRoot;
    const remoteUrl = adapter.remoteUrl ? new URL(adapter.remoteUrl, base) : new URL('remote.html', phoneRoot);
    const storage = 'lyceum.remote.v3.screen.' + remoteUrl.pathname;
    let session, preparing = false, generation = 0, destroyed = false, connected = false;
    function mode(value) {
      if (value !== connected) adapter.setRemoteMode(value);
      connected = value;
      const s = adapter.getState();
      button.textContent = value ? (s.index + 1) + ' / ' + s.total : '⌁';
      button.classList.toggle('paired', value);
      button.title = value ? 'Управление сеансом пульта' : 'Пульт с планшета';
    }
    function persist(s) {
      IvRemote.save(storage, {identity:s.identity.saved, owner:s.owner, seq:s.seq});
    }
    async function publish() {
      if (!session || !connected) return;
      mode(true);
      const s = session;
      s.changed = true;
      if (s.publishing) return;
      s.publishing = true;
      try {
        while (session === s && connected && s.changed) {
          s.changed = false;
          const {index, total, title, notes, previewUrl} = adapter.getState();
          let preview = IvRemote.preview(previewUrl);
          if (preview.startsWith(localRoot.href)) preview = new URL(preview.slice(localRoot.href.length), remoteUrl).href;
          await s.reply({type:'state', state:{index,total,title,notes,previewUrl:preview}});
        }
      } finally { s.publishing = false; }
    }
    function lost(limited) {
      mode(false);
      status.textContent = limited === true ? 'Сервис временно ограничил запросы. На экране доступны стрелки.' : 'Ожидаем связь с пультом. На экране можно листать стрелками.';
    }
    function disconnect() {
      generation++;
      preparing = false;
      const s = session;
      session = null;
      if (window.IvRemote) IvRemote.save(storage, null);
      if (s) {
        const finished = s.reply?.({type:'ended'});
        Promise.resolve(finished).finally(() => s.channel?.close());
      }
      mode(false);
      $('#qr').hidden = true;
      $('#qr').replaceChildren();
      $('#link').hidden = true;
      $('#link').removeAttribute('href');
      status.textContent = 'Сеанс завершён. Откройте пульт ещё раз для нового QR.';
    }
    async function start(saved) {
      if (session || preparing || destroyed) return;
      preparing = true;
      const gen = ++generation;
      try {
        await ready();
        const R = IvRemote;
        const id = await R.identity(saved?.identity);
        if (gen !== generation) return;
        const s = {identity:id, owner:saved?.owner || null, seq:saved?.seq || 0,
          epoch:R.nonce(), key:null, lastSeen:0, channel:null};
        session = s;
        const url = new URL(remoteUrl);
        url.hash = new URLSearchParams({pair:id.pub});
        const qr = qrcode(0, 'M');
        qr.addData(url.href);
        qr.make();
        $('#qr').innerHTML = qr.createSvgTag({cellSize:4, margin:16, scalable:true});
        $('#qr').hidden = false;
        $('#link').href = url.href;
        $('#link').hidden = false;
        status.textContent = 'Отсканируйте QR. Устанавливаем связь с сервисом показа…';
        s.reply = message => {
          if (s.owner && s.key && s.channel) return s.channel.send(s.owner, s.key, {...message, epoch:s.epoch, ack:s.seq});
        };
        s.channel = await R.channel({
          host:id.pub, path:remoteUrl.pathname, side:'screen',
          online() {
            if (session !== s) return;
            status.textContent = 'Готово. Отсканируйте QR камерой телефона.';
            if (s.owner) {
              const askPhone = () => {
                if (session === s && !connected) s.reply({type:'resync'});
              };
              askPhone();
              setTimeout(askPhone, 5000);
              setTimeout(askPhone, 15000);
            }
          },
          offline(limited) { if (session === s) lost(limited); },
          async receive(client, decrypt) {
            if (session !== s) return;
            const key = client === s.owner && s.key ? s.key : await R.shared(id.key, client);
            const msg = await decrypt(key);
            if (session !== s || !msg) return;
            if (msg.type === 'hello') {
              if (s.owner && s.owner !== client) {
                s.channel.send(client, key, {type:'busy'});
                return;
              }
              s.owner = client;
              s.key = key;
              persist(s);
              s.lastSeen = Date.now();
              mode(true);
              status.textContent = 'Пульт подключён.';
              if (dialog.open) { dialog.close(); button.focus(); }
              publish();
              return;
            }
            if (client !== s.owner) return;
            if (!s.key || msg.epoch !== s.epoch) {
              s.channel.send(client, key, {type:'resync'});
              return;
            }
            s.lastSeen = Date.now();
            mode(true);
            if (msg.type === 'ping') s.reply({type:'pong'});
            if (msg.type === 'leave') disconnect();
            if (msg.type === 'command') {
              if (Number.isSafeInteger(msg.seq) && msg.seq === s.seq + 1 &&
                  (msg.direction === 'prev' || msg.direction === 'next')) {
                s.seq = msg.seq;
                persist(s);
                const before = adapter.getState().index;
                adapter.navigate(msg.direction);
                if (before !== adapter.getState().index) return; // The deck subscription published the new state.
              }
              publish();
            }
          }
        });
        if (s.owner) s.key = await R.shared(id.key, s.owner);
        if (gen !== generation) { s.channel.close(); return; }
        persist(s);
        s.channel.start();
      } catch (_) {
        if (gen === generation) {
          disconnect();
          status.textContent = 'Откройте показ по HTTPS и повторите подключение. На экране доступны стрелки.';
        }
      } finally { if (gen === generation) preparing = false; }
    }
    function openPairing() {
      if (destroyed) return;
      if (!dialog.open) dialog.showModal();
      start();
    }
    const tick = setInterval(() => {
      if (connected && session && Date.now() - session.lastSeen > 660000) lost();
    }, 3000);
    const unsubscribe = adapter.subscribe(publish);
    const onOffline = () => { if (session) lost(); };
    window.addEventListener('offline', onOffline);
    button.onclick = openPairing;
    $('#close').onclick = () => dialog.close();
    $('#end').onclick = () => { disconnect(); dialog.close(); button.focus(); };
    dialog.addEventListener('keydown', event => event.stopPropagation());
    // Restore only the tab being reloaded. A new or duplicated tab starts its own show.
    if (performance.getEntriesByType('navigation')[0]?.type === 'reload') {
      let saved;
      try { saved = JSON.parse(sessionStorage.getItem(storage)); } catch (_) {}
      if (saved?.identity) start(saved);
    } else {
      try { sessionStorage.removeItem(storage); } catch (_) {}
    }
    return {openPairing, disconnect, destroy() {
      destroyed = true;
      disconnect();
      clearInterval(tick);
      unsubscribe?.();
      window.removeEventListener('offline', onOffline);
      root.remove();
    }};
  }
  window.IvRemoteHost = Object.freeze({mount});
})();
