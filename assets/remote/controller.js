(() => {
  'use strict';
  const R = IvRemote;
  const $ = selector => document.querySelector(selector);
  const host = new URLSearchParams(location.hash.slice(1)).get('pair');
  const storage = 'lyceum.remote.v3.phone.' + location.pathname;
  let channel, identity, key, epoch, pending, lastSeen = 0, ack = 0, stopped = false;
  function status(text) { $('#status').textContent = text; }
  function controls(enabled) { $('#prev').disabled = $('#next').disabled = !enabled; }
  function show(state) {
    if (!state || !Number.isInteger(state.index) || !Number.isInteger(state.total)) return;
    $('#title').textContent = state.title || 'Презентация';
    $('#number').textContent = (state.index + 1) + ' / ' + state.total;
    const notes = $('#notes');
    notes.replaceChildren();
    for (const part of String(state.notes || '').split(/\n\n+/)) {
      const [heading, ...lines] = part.split('\n');
      const section = document.createElement('section');
      const h = document.createElement('h3');
      const p = document.createElement('p');
      section.className = 'speaker-point';
      h.textContent = heading;
      p.textContent = lines.join(' ');
      section.append(h, p);
      notes.append(section);
    }
    const url = R.preview(state.previewUrl);
    const image = $('#preview');
    if (url && image.getAttribute('src') === url) return;
    image.hidden = true;
    $('#fallback').hidden = false;
    $('#fallback').textContent = url ? 'Загрузка статического слайда…' : 'Предпросмотр недоступен.';
    if (url) image.src = url;
    else image.removeAttribute('src');
  }
  $('#preview').onload = () => { $('#preview').hidden = false; $('#fallback').hidden = true; };
  $('#preview').onerror = () => { $('#preview').hidden = true; $('#fallback').hidden = false; $('#fallback').textContent = 'Предпросмотр недоступен.'; };

  function send(message) { return channel?.send(identity.pub, key, message); }
  function lost(limited) {
    if (stopped) return;
    epoch = null;
    controls(false);
    $('#retry').hidden = false;
    status(limited === true ? 'Сервис временно ограничил запросы. На экране доступны стрелки.' : 'Ожидаем экран. При восстановлении сети пульт подключится автоматически.');
  }
  let nextHello = 0, attempts = 0, lastProbe = 0, pendingSince = 0, lastSend = 0;
  function hello() {
    if (stopped) return;
    attempts++;
    nextHello = Date.now() + Math.min(60000, 5000 * 2 ** Math.min(4, attempts - 1));
    send({type:'hello'});
  }
  function stop(message) {
    stopped = true;
    controls(false);
    channel?.close();
    $('#retry').hidden = true;
    status(message);
  }
  async function connect() {
    if (!R.isPublicKey(host)) {
      stop('Откройте пульт по QR с экрана презентации. Кнопка пульта находится слева внизу.');
      return;
    }
    const saved = performance.getEntriesByType('navigation')[0]?.type === 'reload' ? R.read(storage) : null;
    identity = await R.identity(saved?.host === host ? saved.identity : null);
    R.save(storage, {host, identity:identity.saved});
    key = await R.shared(identity.key, host);
    channel = await R.channel({
      host, path:location.pathname, side:'phone', online:hello, offline:lost,
      async receive(client, decrypt) {
        if (stopped || client !== identity.pub) return;
        const msg = await decrypt(key);
        if (stopped || !msg) return;
        attempts = 0;
        lastSeen = Date.now();
        if (msg.type === 'busy') { stop('Этот показ уже занят другим пультом.'); return; }
        if (msg.type === 'ended') { stop('Сеанс завершён. Для нового подключения отсканируйте новый QR.'); return; }
        if (msg.type === 'resync') { lost(); hello(); return; }
        if (msg.type !== 'state' || !Number.isSafeInteger(msg.ack)) return;
        if (epoch === msg.epoch && msg.ack < ack) return;
        if (pending && (pending.epoch !== msg.epoch || msg.ack >= pending.seq || Date.now() - pendingSince > 30000)) pending = null;
        epoch = msg.epoch;
        ack = msg.ack;
        show(msg.state);
        $('#retry').hidden = true;
        status('Подключено · заметки синхронизированы с экраном');
        controls(!pending);
      }
    });
    if (stopped) { channel.close(); return; }
    channel.start();
  }
  function command(direction) {
    if (!epoch || pending || stopped) return;
    controls(false);
    pendingSince = lastSend = Date.now();
    pending = {type:'command', seq:ack + 1, direction, epoch};
    send(pending);
  }
  const timer = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    if (epoch && now - lastSeen > 630000) lost();
    if (!epoch) {
      if (attempts < 6 && now >= nextHello) hello();
    } else if (pending && now - lastSend > 4000) {
      if (now - pendingSince > 30000) {
        pending = null;
        lost();
        hello();
      } else {
        lastSend = now;
        send(pending); // The screen applies this sequence number only once.
      }
    } else if (!pending && now - Math.max(lastSeen, lastProbe) > 600000) {
      lastProbe = now;
      send({type:'ping', epoch});
    }
  }, 4500);
  $('#prev').onclick = () => command('prev');
  $('#next').onclick = () => command('next');
  $('#retry').onclick = hello;
  $('#leave').onclick = async () => {
    if (epoch && !stopped) await send({type:'leave', epoch});
    stop('Вы вышли из режима пульта.');
  };
  window.addEventListener('offline', lost);
  window.addEventListener('online', hello);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) hello(); });
  window.addEventListener('pagehide', event => { if (!event.persisted) { clearInterval(timer); channel?.close(); } });
  window.addEventListener('pageshow', event => { if (event.persisted) hello(); });
  connect().catch(() => stop('Не удалось открыть пульт. Обновите страницу по HTTPS или отсканируйте QR ещё раз.'));
})();
