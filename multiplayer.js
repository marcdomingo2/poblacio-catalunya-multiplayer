(() => {
  const cfg = window.SUPABASE_CONFIG || {};
  const $ = id => document.getElementById(id);
  const fmt = new Intl.NumberFormat('ca-ES');
  const names = {
    circle: 'Cercle',
    square: 'Quadrat',
    rectangle: 'Rectangle',
    triangle: 'Triangle'
  };

  let client;
  let userId;
  let room = null;
  let player = null;
  let isHost = false;
  let map;
  let shapeLayer = null;
  let timerHandle = null;
  let channel = null;
  let state = null;

  // Resultats revelats i intents de consulta per cada ronda.
  const roundActualPopulations = new Map();
  const roundResultsInFlight = new Set();
  const roundResultRetryTimers = new Map();
  const roundResultRetryCounts = new Map();
  // Controla la freqüència de les consultes d'estat després d'una expiració.
  // Es basa en el temps absolut del servidor (ends_at), no en el text del comptador.
  const expiredStateRefreshAt = new Map();
  // Reintents persistents: Safari pot suspendre/reduir timers en segon pla.
  // Quan la pestanya torna a ser visible, els reintents s'acceleren de nou.
  const RESULT_RETRY_INITIAL_DELAY_MS = 1500;
  const RESULT_RETRY_MAX_DELAY_MS = 10000;

  function message(el, text, kind = '') {
    el.textContent = text;
    el.className = `message ${kind}`.trim();
  }

  function show(id, yes) {
    $(id).classList.toggle('hidden', !yes);
  }

  async function invoke(fn, args) {
    const { data, error } = await client.functions.invoke(fn, { body: args });
    if (error) throw new Error(data?.error || error.message);
    if (data?.error) throw new Error(data.error);
    return data;
  }

  async function ensureAuth() {
    const { data: { session } } = await client.auth.getSession();
    if (session) {
      userId = session.user.id;
      return;
    }
    const { data, error } = await client.auth.signInAnonymously();
    if (error) throw error;
    userId = data.user.id;
  }

  function initMap() {
    if (map) return;
    map = L.map('map', { scrollWheelZoom: true }).setView([41.75, 1.55], 8);
    L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      maxZoom: 17,
      attribution: '© OpenStreetMap contributors · © OpenTopoMap'
    }).addTo(map);
  }

  function drawShape(shape) {
    initMap();
    if (shapeLayer) map.removeLayer(shapeLayer);

    const style = {
      color: '#155f9a',
      weight: 3,
      opacity: 1,
      fillColor: '#3e9ad6',
      fillOpacity: 0.28
    };

    if (shape.type === 'circle') {
      shapeLayer = L.circle(shape.center, { ...style, radius: shape.radius });
    } else {
      shapeLayer = L.polygon(shape.latLngs, style);
    }

    shapeLayer.addTo(map);
    map.fitBounds(shapeLayer.getBounds(), { padding: [40, 40], maxZoom: 12 });
    $('shape-name').textContent = `${names[shape.type] || shape.type} · ${shape.description}`;
    $('shape-description').textContent = `Superfície aproximada: ${Number(shape.areaKm2).toLocaleString('ca-ES', { maximumFractionDigits: 1 })} km². Tots els jugadors tenen exactament aquesta mateixa figura.`;
    $('map-note').textContent = `Ronda compartida · ${names[shape.type]} · ${shape.description}`;
    setTimeout(() => map.invalidateSize(), 100);
  }

  function renderPlayers(players) {
    $('players-list').innerHTML = '';
    for (const p of players) {
      const el = document.createElement('span');
      el.className = 'player-chip';
      el.textContent = p.name + (p.user_id === room.host_user_id ? ' ★' : '');
      $('players-list').appendChild(el);
    }
    if (!players.length) $('players-list').textContent = 'Encara no hi ha jugadors.';
    $('host-note').textContent = isHost
      ? 'Ets el creador de la sala. Només tu pots iniciar i avançar les rondes.'
      : 'El creador de la sala controla l’inici i el canvi de rondes.';
  }

  function renderLeaderboard(players, rounds, submissions) {
    const totals = new Map(players.map(p => [p.id, 0]));
    const byRound = new Map();

    for (const s of submissions) {
      totals.set(s.player_id, (totals.get(s.player_id) || 0) + Number(s.score));
      byRound.set(`${s.round_id}:${s.player_id}`, Number(s.score));
    }

    const sorted = [...players].sort((a, b) =>
      (totals.get(b.id) || 0) - (totals.get(a.id) || 0) || a.name.localeCompare(b.name, 'ca')
    );
    const current = rounds.find(r => r.round_number === room.current_round);
    $('leaderboard').innerHTML = '';

    if (!rounds.length) {
      $('leaderboard').innerHTML = '<p class="muted">Les puntuacions apareixeran quan comenci la partida.</p>';
      return;
    }

    sorted.forEach((p, i) => {
      const total = totals.get(p.id) || 0;
      const thisScore = current ? byRound.get(`${current.id}:${p.id}`) : null;
      const row = document.createElement('div');
      row.className = 'rank-row';

      const rank = document.createElement('span');
      rank.textContent = `${i + 1}.`;
      const name = document.createElement('span');
      name.textContent = p.name + (p.user_id === room.host_user_id ? ' ★' : '');
      const score = document.createElement('strong');
      score.textContent = `${total} pts` + (thisScore === undefined || thisScore === null ? '' : ` · ronda ${thisScore}`);

      row.append(rank, name, score);
      $('leaderboard').appendChild(row);
    });

    if (room.status === 'finished') {
      const top = sorted.length ? (totals.get(sorted[0].id) || 0) : 0;
      const winners = sorted.filter(p => (totals.get(p.id) || 0) === top);
      const win = document.createElement('p');
      win.className = 'truth';
      win.textContent = winners.length === 1
        ? `🏆 Guanyador/a: ${winners[0].name} · ${top} punts`
        : `🏆 Empat! Comparteixen la victòria: ${winners.map(p => p.name).join(', ')} · ${top} punts`;
      $('leaderboard').prepend(win);
    }
  }

  function ensureRoundResultsPanel() {
    let panel = $('round-results-history');
    if (panel) return panel;

    panel = document.createElement('section');
    panel.id = 'round-results-history';
    panel.className = 'panel hidden';
    panel.setAttribute('aria-live', 'polite');
    panel.style.marginTop = '12px';
    panel.style.overflowX = 'auto';

    const eyebrow = document.createElement('p');
    eyebrow.className = 'eyebrow';
    eyebrow.textContent = 'RESULTATS DE LES RONDES';
    const heading = document.createElement('h2');
    heading.textContent = 'Estimacions de tots els jugadors';
    heading.style.fontSize = '19px';
    heading.style.margin = '0 0 12px';
    const content = document.createElement('div');
    content.id = 'round-results-content';

    panel.append(eyebrow, heading, content);
    $('round-panel').insertAdjacentElement('afterend', panel);
    return panel;
  }

  function addTableCell(row, tag, text, isHeader = false) {
    const cell = document.createElement(tag);
    cell.textContent = text;
    cell.style.padding = '8px 7px';
    cell.style.borderBottom = '1px solid #e8eeea';
    cell.style.textAlign = tag === 'th' ? 'left' : 'left';
    cell.style.fontSize = '12px';
    if (isHeader) {
      cell.style.color = '#526b5c';
      cell.style.fontWeight = '700';
      cell.style.whiteSpace = 'nowrap';
    }
    row.appendChild(cell);
    return cell;
  }

  function renderRoundResultsHistory() {
    if (!state || !room) return;

    const panel = ensureRoundResultsPanel();
    const content = $('round-results-content');
    content.innerHTML = '';

    const finishedRounds = state.rounds
      .filter(r => Number.isFinite(new Date(r.ends_at).getTime()) && new Date(r.ends_at).getTime() <= Date.now())
      .sort((a, b) => a.round_number - b.round_number);

    if (!finishedRounds.length) {
      show('round-results-history', false);
      return;
    }

    show('round-results-history', true);

    for (const round of finishedRounds) {
      const section = document.createElement('div');
      section.style.marginBottom = '18px';
      section.style.paddingBottom = '14px';
      section.style.borderBottom = '1px solid #e5ebe7';

      const heading = document.createElement('h3');
      heading.textContent = `Ronda ${round.round_number}`;
      heading.style.fontSize = '15px';
      heading.style.margin = '0 0 6px';
      section.appendChild(heading);

      const actual = roundActualPopulations.get(round.id);
      const truth = document.createElement('p');
      truth.className = 'truth';
      truth.style.margin = '0 0 9px';
      const retryCount = roundResultRetryCounts.get(round.id) || 0;
      truth.textContent = actual !== undefined
        ? `Població real de la figura: ${fmt.format(actual)} habitants.`
        : 'Població real: carregant resultats del servidor…';
      section.appendChild(truth);

      const submissions = state.subs
        .filter(s => s.round_id === round.id)
        .sort((a, b) => Number(b.score) - Number(a.score));
      const byPlayer = new Map(submissions.map(s => [s.player_id, s]));
      const orderedPlayers = [...state.players].sort((a, b) => {
        const sa = byPlayer.get(a.id);
        const sb = byPlayer.get(b.id);
        const scoreA = sa ? Number(sa.score) : -1;
        const scoreB = sb ? Number(sb.score) : -1;
        return scoreB - scoreA || a.name.localeCompare(b.name, 'ca');
      });

      const table = document.createElement('table');
      table.style.width = '100%';
      table.style.borderCollapse = 'collapse';
      table.style.marginTop = '4px';
      const thead = document.createElement('thead');
      const headerRow = document.createElement('tr');
      addTableCell(headerRow, 'th', 'Jugador', true);
      addTableCell(headerRow, 'th', 'Població endevinada', true);
      addTableCell(headerRow, 'th', 'Punts', true);
      thead.appendChild(headerRow);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const p of orderedPlayers) {
        const submission = byPlayer.get(p.id);
        const row = document.createElement('tr');
        addTableCell(row, 'td', p.name + (p.user_id === room.host_user_id ? ' ★' : ''));
        addTableCell(row, 'td', submission ? `${fmt.format(Number(submission.guess))} habitants` : 'No ha enviat resposta');
        const pointsCell = addTableCell(row, 'td', submission ? `${Number(submission.score)} pts` : '—');
        pointsCell.style.fontWeight = '700';
        tbody.appendChild(row);
      }
      table.appendChild(tbody);
      section.appendChild(table);
      content.appendChild(section);
    }
  }

  async function fetchRoundResult(round) {
    const roundId = round.id;
    const roomId = room?.id;
    if (!roomId || roundActualPopulations.has(roundId) || roundResultsInFlight.has(roundId) || roundResultRetryTimers.has(roundId)) {
      return;
    }

    roundResultsInFlight.add(roundId);
    try {
      const result = await invoke('round-results', {
        code: room.code,
        roundNumber: round.round_number
      });

      // Ignora la resposta si el jugador ja ha sortit o ha entrat en una altra sala.
      if (!room || room.id !== roomId) return;
      const actual = Number(result.actualPopulation);
      if (!Number.isFinite(actual)) throw new Error('La resposta del servidor no conté una població vàlida.');

      roundActualPopulations.set(roundId, actual);
      roundResultRetryCounts.delete(roundId);
      renderRoundResultsHistory();
    } catch (error) {
      console.warn(`Encara no s’han pogut carregar els resultats de la ronda ${round.round_number}.`, error);
      const attempts = (roundResultRetryCounts.get(roundId) || 0) + 1;
      roundResultRetryCounts.set(roundId, attempts);

      if (room && room.id === roomId) {
        // Reintenta indefinidament amb una espera limitada. Això evita que una
        // diferència entre el rellotge del dispositiu i el servidor, o un
        // timer suspès per Safari, deixi els resultats bloquejats.
        const delay = Math.min(
          RESULT_RETRY_INITIAL_DELAY_MS * Math.pow(1.5, Math.max(0, attempts - 1)),
          RESULT_RETRY_MAX_DELAY_MS
        );
        const timer = setTimeout(() => {
          roundResultRetryTimers.delete(roundId);
          const currentRound = state?.rounds?.find(r => r.id === roundId);
          if (room && room.id === roomId && currentRound && new Date(currentRound.ends_at).getTime() <= Date.now()) {
            fetchRoundResult(currentRound);
          }
        }, delay);
        roundResultRetryTimers.set(roundId, timer);
      }
      renderRoundResultsHistory();
    } finally {
      roundResultsInFlight.delete(roundId);
    }
  }

  function scheduleExpiredRoundResults(rounds) {
    for (const round of rounds) {
      if (new Date(round.ends_at).getTime() <= Date.now()) {
        fetchRoundResult(round);
      }
    }
    renderRoundResultsHistory();
  }

  async function loadState() {
    if (!room) return;

    const [{ data: r }, { data: ps }, { data: rs }] = await Promise.all([
      client.from('rooms').select('*').eq('id', room.id).single(),
      client.from('players').select('*').eq('room_id', room.id).order('joined_at'),
      client.from('rounds').select('*').eq('room_id', room.id).order('round_number')
    ]);
    if (!r) return;

    room = r;
    const rounds = rs || [];
    const players = ps || [];
    let submissions = [];

    if (rounds.length) {
      const ids = rounds.map(x => x.id);
      const { data } = await client.from('submissions').select('*').in('round_id', ids);
      submissions = data || [];
    }

    state = { players, rounds, subs: submissions };
    $('room-code').textContent = room.code;
    $('room-state').textContent = room.status === 'lobby'
      ? '· Sala d’espera'
      : room.status === 'finished'
        ? '· Partida finalitzada'
        : `· Ronda ${room.current_round} de 5`;

    renderPlayers(players);
    renderLeaderboard(players, rounds, submissions);
    scheduleExpiredRoundResults(rounds);

    show('start-round', isHost && room.status === 'lobby');
    $('start-round').textContent = 'Començar la ronda 1';

    if (room.status === 'lobby') {
      $('round-title').textContent = 'Sala d’espera';
      $('shape-name').textContent = 'Encara no ha començat';
      $('shape-description').textContent = 'Quan tothom estigui preparat, el creador començarà la primera ronda.';
      $('map-note').textContent = 'Esperant que comenci la partida…';
      show('answer-form', false);
      show('advance-round', false);
      $('timer').textContent = '—';
      $('round-truth').textContent = '';
      message($('answer-status'), '');
    } else if (room.status === 'finished') {
      $('round-title').textContent = 'Partida finalitzada';
      $('shape-name').textContent = '5 rondes completades';
      $('shape-description').textContent = 'Classificació final amb la suma de les cinc rondes.';
      $('timer').textContent = '00:00';
      show('answer-form', false);
      show('advance-round', false);
      $('round-truth').textContent = 'La partida ha acabat. Enhorabona als guanyadors!';
    } else {
      const current = rounds.find(x => x.round_number === room.current_round);
      if (current) {
        drawShape(current.challenge);
        $('round-title').textContent = `Ronda ${current.round_number} de 5`;
        updateRoundControls(current, players, submissions);
      }
    }

    show('entry-panel', false);
    show('game-panel', true);
  }

  function updateRoundControls(round, players, submissions) {
    const submitted = submissions.find(s => s.round_id === round.id && s.player_id === player.id);
    const remaining = new Date(round.ends_at).getTime() - Date.now();
    const expired = remaining <= 0;

    $('timer').textContent = expired ? '00:00' : formatTime(remaining);
    show('answer-form', !submitted && !expired);

    if (submitted) {
      message($('answer-status'), `Resposta enviada: ${fmt.format(Number(submitted.guess))} habitants · ${submitted.score} punts. Espera que acabi la ronda.`, 'success');
    } else if (expired) {
      message($('answer-status'), 'El temps s’ha acabat. Ja no es poden enviar respostes.');
    } else {
      message($('answer-status'), 'Encara no has enviat la resposta. Tens temps fins que s’acabi el compte enrere.');
    }

    if (expired) {
      show('advance-round', isHost);
      $('advance-round').textContent = round.round_number === 5
        ? 'Finalitzar partida i veure el guanyador'
        : 'Començar la ronda següent';
      $('round-truth').textContent = isHost
        ? 'El temps s’ha acabat. Pots iniciar la ronda següent quan vulguis.'
        : 'El temps s’ha acabat. Espera que el creador iniciï la ronda següent.';
    } else {
      show('advance-round', false);
      $('round-truth').textContent = '';
    }
  }

  function formatTime(ms) {
    // Arrodonim cap amunt perquè no es mostri 00:00 fins que el termini
    // hagi expirat realment (amb floor apareixia fins a 999 ms abans).
    const sec = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h > 0
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function startTimer() {
    if (timerHandle) clearInterval(timerHandle);

    const tick = () => {
      if (!state || !room || room.status !== 'active') return;
      const round = state.rounds.find(x => x.round_number === room.current_round);
      if (!round) return;

      const remaining = new Date(round.ends_at).getTime() - Date.now();
      $('timer').textContent = remaining <= 0 ? '00:00' : formatTime(remaining);

      if (remaining <= 0) {
        // Actualitza immediatament els controls: el botó de la ronda següent
        // no depèn de Realtime ni d'un refresc manual.
        updateRoundControls(round, state.players, state.subs);

        // Demana directament la població real. fetchRoundResult manté els
        // reintents fins que el servidor confirma que la ronda ha acabat.
        fetchRoundResult(round);

        // Refresca les respostes i l'estat de la sala com a màxim cada 5 s,
        // en lloc de fer una única consulta que podria perdre's a Safari.
        const lastRefresh = expiredStateRefreshAt.get(round.id) || 0;
        if (Date.now() - lastRefresh >= 5000) {
          expiredStateRefreshAt.set(round.id, Date.now());
          loadState().catch(error => {
            expiredStateRefreshAt.delete(round.id);
            console.error('No s’ha pogut actualitzar l’estat en acabar la ronda:', error);
          });
        }
      }
    };

    // Executa el primer tick immediatament, també si el jugador entra quan
    // la ronda ja ha acabat. Després actualitza el comptador cada segon.
    tick();
    timerHandle = setInterval(tick, 1000);
  }

  // Safari pot suspendre timers i connexions de xarxa quan la pestanya queda
  // en segon pla. En tornar-hi, comprovem immediatament l'hora absoluta de
  // finalització i reprenem la consulta dels resultats sense recarregar la pàgina.
  function refreshAfterPageResume() {
    if (!room || !state || document.visibilityState === 'hidden') return;

    const now = Date.now();
    const expiredRounds = state.rounds.filter(round =>
      Number.isFinite(new Date(round.ends_at).getTime()) &&
      new Date(round.ends_at).getTime() <= now
    );

    for (const round of expiredRounds) {
      const pendingTimer = roundResultRetryTimers.get(round.id);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        roundResultRetryTimers.delete(round.id);
      }
      fetchRoundResult(round);
    }

    const currentRound = state.rounds.find(round => round.round_number === room.current_round);
    if (room.status === 'active' && currentRound && new Date(currentRound.ends_at).getTime() <= now) {
      updateRoundControls(currentRound, state.players, state.subs);
      const lastRefresh = expiredStateRefreshAt.get(currentRound.id) || 0;
      if (now - lastRefresh >= 1500) {
        expiredStateRefreshAt.set(currentRound.id, now);
        loadState().catch(error => {
          expiredStateRefreshAt.delete(currentRound.id);
          console.error('No s’ha pogut recuperar l’estat en tornar a la pestanya:', error);
        });
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshAfterPageResume();
  });
  window.addEventListener('pageshow', refreshAfterPageResume);
  window.addEventListener('focus', refreshAfterPageResume);

  function subscribe() {
    if (channel) client.removeChannel(channel);
    channel = client.channel(`room-${room.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'rooms', filter: `id=eq.${room.id}` }, () => loadState().catch(console.error))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'players', filter: `room_id=eq.${room.id}` }, () => loadState().catch(console.error))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'rounds', filter: `room_id=eq.${room.id}` }, () => loadState().catch(console.error))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'submissions' }, () => loadState().catch(console.error))
      .subscribe();
  }

  function clearRoundResultRetries() {
    for (const timer of roundResultRetryTimers.values()) clearTimeout(timer);
    roundResultRetryTimers.clear();
    roundResultRetryCounts.clear();
    roundResultsInFlight.clear();
    roundActualPopulations.clear();
    expiredStateRefreshAt.clear();
  }

  async function enter(result) {
    if (room && room.id !== result.room.id) clearRoundResultRetries();
    room = result.room;
    player = result.player;
    isHost = room.host_user_id === userId;
    sessionStorage.setItem('cat-multi-room', JSON.stringify({ id: room.id, code: room.code }));
    await loadState();
    subscribe();
    startTimer();
  }

  async function handleForm(formId, fn) {
    $(formId).addEventListener('submit', async e => {
      e.preventDefault();
      const form = e.currentTarget;
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const result = await fn();
        if (result) await enter(result);
      } catch (err) {
        message($('entry-message'), err.message, 'error');
      } finally {
        button.disabled = false;
      }
    });
  }

  async function init() {
    if (!cfg.url || cfg.url.includes('PROJECT-REF') || !cfg.anonKey || cfg.anonKey.includes('ENGANXA')) {
      $('connection-status').textContent = 'Falta configurar Supabase';
      message($('entry-message'), 'Abans de jugar, configura supabase-config.js amb la URL i la clau pública del projecte.', 'error');
      return;
    }

    client = window.supabase.createClient(cfg.url, cfg.anonKey);
    try {
      await ensureAuth();
      $('connection-status').textContent = 'Connectat';
    } catch (e) {
      $('connection-status').textContent = 'Error de connexió';
      message($('entry-message'), e.message, 'error');
      return;
    }

    handleForm('create-form', async () => invoke('create-room', { name: $('create-name').value.trim() }));
    handleForm('join-form', async () => invoke('join-room', { name: $('join-name').value.trim(), code: $('join-code').value.trim() }));

    $('start-round').addEventListener('click', async () => {
      try {
        $('start-round').disabled = true;
        await invoke('start-round', { code: room.code });
        await loadState();
      } catch (e) {
        message($('answer-status'), e.message, 'error');
      } finally {
        $('start-round').disabled = false;
      }
    });

    $('advance-round').addEventListener('click', async () => {
      try {
        $('advance-round').disabled = true;
        await invoke('advance-round', { code: room.code });
        await loadState();
      } catch (e) {
        message($('answer-status'), e.message, 'error');
      } finally {
        $('advance-round').disabled = false;
      }
    });

    $('answer-form').addEventListener('submit', async e => {
      e.preventDefault();
      try {
        $('submit-answer').disabled = true;
        const guess = Number($('population-guess').value);
        await invoke('submit-answer', { code: room.code, guess });
        $('population-guess').value = '';
        await loadState();
      } catch (err) {
        message($('answer-status'), err.message, 'error');
      } finally {
        $('submit-answer').disabled = false;
      }
    });

    $('copy-code').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(room.code);
        $('copy-code').textContent = 'Copiat!';
        setTimeout(() => $('copy-code').textContent = 'Copiar codi', 1600);
      } catch {
        $('copy-code').textContent = room.code;
      }
    });

    $('leave-room').addEventListener('click', () => {
      if (channel) client.removeChannel(channel);
      if (timerHandle) clearInterval(timerHandle);
      clearRoundResultRetries();
      room = null;
      player = null;
      state = null;
      sessionStorage.removeItem('cat-multi-room');
      show('game-panel', false);
      show('entry-panel', true);
      $('entry-message').textContent = 'Has sortit de la vista de la sala. La teva plaça no s’elimina de la partida.';
    });

    const saved = sessionStorage.getItem('cat-multi-room');
    if (saved) {
      try {
        const s = JSON.parse(saved);
        const { data: r } = await client.from('rooms').select('*').eq('id', s.id).single();
        const { data: p } = await client.from('players').select('*').eq('room_id', s.id).eq('user_id', userId).single();
        if (r && p) {
          room = r;
          player = p;
          isHost = r.host_user_id === userId;
          await loadState();
          subscribe();
          startTimer();
        }
      } catch (e) {
        console.warn('No s’ha pogut recuperar la sala', e);
      }
    }
  }

  window.addEventListener('load', init);
})();
