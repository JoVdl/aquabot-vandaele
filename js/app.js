'use strict';

// ============================================================
// CLOUD — Firebase Firestore
// ============================================================
const USE_CLOUD = typeof window !== 'undefined' && !!window.db;

// Identifiant fixe du robot physique (un seul robot existe) — les commandes et la télémétrie
// sont rangées sous cet identifiant constant, PAS sous celui de l'étang actif, pour que le
// robot n'ait jamais besoin d'être reconfiguré quand on change d'étang ou qu'on en crée un
// nouveau : l'étang visé est transmis dans le contenu de la commande (voir sendRobotCommand).
const ROBOT_ID = 'robot1';

// Au-delà, même compacté, le tracé envoyé via Firestore devient trop volumineux pour que l'ESP32
// le télécharge/analyse de façon fiable (voir le commentaire dans startSimulation()).
const ROBOT_MAX_PATH_CELLS = 2000;

// Identifiant unique de cet onglet, stable à travers une actualisation de page (sessionStorage,
// pas un simple random réinitialisé à chaque chargement) — sert à savoir qui calcule
// actuellement la simulation (voir claimSimOwnership ci-dessous). Un seul « cerveau » actif à
// la fois, exactement comme pour le robot réel : les autres appareils ne sont que des vues qui
// reflètent le même état et envoient des commandes, jamais une seconde simulation en parallèle.
// La stabilité au fil des actualisations est cruciale : sans elle, actualiser la page pendant
// qu'on pilote fait apparaître cet onglet comme un « étranger » aux yeux de checkAndResumeSim,
// qui attend alors bêtement l'expiration du délai avant de reprendre — d'où la vitesse qui
// semblait « revenir en arrière » et le robot qui paraissait s'arrêter après actualisation.
// sessionStorage (pas localStorage) pour qu'un second onglet du même navigateur obtienne bien
// un identifiant différent, plutôt que d'entrer en conflit avec le premier.
const _deviceSessionId = (() => {
  try {
    let id = sessionStorage.getItem('aquabot_device_id');
    if (!id) {
      id = 'dev_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
      sessionStorage.setItem('aquabot_device_id', id);
    }
    return id;
  } catch {
    return 'dev_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
  }
})();

// Au-delà de ce délai sans nouvelle écriture, on considère qu'un appareil qui prétendait
// piloter est en réalité silencieux (onglet mis en arrière-plan sur mobile, navigateur qui a
// throttle ses timers, perte de connexion...) et qu'un autre appareil peut légitimement
// reprendre la main.
const DRIVER_HEARTBEAT_TIMEOUT_MS = 4000;

// Horodatage de la dernière écriture connue sur aquabot_sim (mis à jour par
// subscribeSimState) — permet à l'affichage de savoir si "robotState: moving" reflète une
// simulation réellement active ou un pilote disparu sans s'arrêter proprement.
let _lastKnownSimHeartbeat = 0;

// Tente de devenir l'unique appareil qui calcule la simulation pour cet étang. Renvoie true si
// la revendication réussit (soit personne d'autre n'est activement en train de piloter là
// maintenant, soit c'est déjà nous) ; false si un autre appareil pilote réellement, là,
// maintenant (heartbeat récent) — dans ce cas on ne démarre PAS de seconde boucle locale.
//
// markRunning (optionnel) : à passer `true` quand l'appelant va, dans la foulée, repasser en
// marche (démarrage ou reprise après pause — voir startSimulation) — sans ça, cette écriture ne
// touchait que driverId/lastUpdate, laissant transitoirement simRunning/robotState à leur ANCIENNE
// valeur ("false"/"paused") dans le document. Si le snapshot listener de CE MÊME appareil traite
// l'écho de cette écriture avant que startSimulation() n'ait eu le temps d'envoyer sa propre
// sauvegarde complète (saveSimState(), juste après), il lit sim.simRunning === false et se
// repause tout seul aussitôt (voir subscribeSimState) — symptôme observé : "Pause puis Reprendre
// ne fait qu'une case et s'arrête à nouveau". En incluant simRunning dans CETTE MÊME écriture, il
// n'existe plus d'état intermédiaire incohérent à lire.
async function claimSimOwnership(pondId, markRunning) {
  if (!USE_CLOUD) return true; // pas de cloud = un seul appareil de toute façon
  try {
    const docRef = window.db.collection('aquabot_sim').doc(pondId);
    const snap = await docRef.get();
    const sim = snap.exists ? snap.data() : null;
    const heldByOther = sim?.simRunning && sim.driverId && sim.driverId !== _deviceSessionId
      && (Date.now() - (sim.lastUpdate || 0)) < DRIVER_HEARTBEAT_TIMEOUT_MS;
    if (heldByOther) return false;
    const patch = { driverId: _deviceSessionId, lastUpdate: Date.now() };
    if (markRunning != null) patch.simRunning = markRunning;
    await docRef.set(patch, { merge: true });
    return true;
  } catch (e) {
    reportFirestoreError(e, 'claimSimOwnership');
    return true; // ne bloque pas l'usage si le réseau/la revendication échoue
  }
}

// Remonte à l'écran une erreur Firestore de type "quota dépassé" (code resource-exhausted),
// même sur un projet passé en Blaze : le quota gratuit y devient un simple seuil de
// facturation plutôt qu'un mur bloquant, mais une limite peut malgré tout être atteinte
// (facturation désactivée, incident Google, etc.) — dans ce cas toute la synchronisation
// cloud s'arrête silencieusement sans que rien ne le signale à l'écran. On limite l'affichage
// à un message toutes les 20s pour ne pas spammer si plusieurs écritures échouent d'un coup.
let _lastQuotaToastAt = 0;
function reportFirestoreError(e, context) {
  console.warn(context + ':', e && e.message);
  const isQuota = e && (e.code === 'resource-exhausted' || /quota/i.test(e.message || ''));
  if (!isQuota || Date.now() - _lastQuotaToastAt < 20000) return;
  _lastQuotaToastAt = Date.now();
  showToast('Limite Firebase atteinte — la synchronisation entre appareils est interrompue pour le moment.', 'error');
}

function updateCloudStatus(status) {
  const el = document.getElementById('cloudStatus');
  if (!el) return;
  const map = {
    connecting: ['cloud-connecting', 'Connexion au cloud…'],
    online:     ['cloud-online',     'Cloud synchronisé ✓'],
    offline:    ['cloud-offline',    'Mode local (pas de config Firebase)'],
    error:      ['cloud-error',      'Erreur de connexion cloud'],
  };
  const [cls, title] = map[status] || map.offline;
  el.className = `cloud-status ${cls}`;
  el.title = title;
}

// Compact cell-selection encoding: store whichever set (selected vs. deselected) is
// smaller, tagged with its mode. A freshly-created pond has every cell selected, so a
// raw index array would list ALL cells — for a real (non-demo) pond with thousands of
// 0.4m cells this can exceed Firestore's 1MB document limit and silently fail to save.
// "exclude" mode collapses that common case down to an empty array.
function encodeSelection(cells) {
  const total = cells.length;
  let selectedCount = 0;
  for (const c of cells) if (c.selected) selectedCount++;
  if (total - selectedCount <= selectedCount) {
    const idx = [];
    for (let i = 0; i < total; i++) if (!cells[i].selected) idx.push(i);
    return { mode: 'exclude', idx };
  }
  const idx = [];
  for (let i = 0; i < total; i++) if (cells[i].selected) idx.push(i);
  return { mode: 'include', idx };
}

// Decode into a Set of selected indices. `total` is the current cell count (needed to
// expand "exclude" mode). Accepts legacy plain-array docs (pre-compaction) as-is.
// Returns null when there's nothing to restore (caller keeps its default state).
function decodeSelection(encoded, total) {
  if (Array.isArray(encoded)) return new Set(encoded);
  if (!encoded) return null;
  if (encoded.mode === 'exclude') {
    const excl = new Set(encoded.idx || []);
    const set = new Set();
    for (let i = 0; i < total; i++) if (!excl.has(i)) set.add(i);
    return set;
  }
  return new Set(encoded.idx || []);
}

// Compacte le tableau de lectures d'un relevé bathymétrique ({water,mud}|null par case) en un
// buffer binaire (2 octets par valeur, en centimètres, sentinelle 0xFFFF = pas de donnée pour
// cette case), encodé en base64 pour le transport JSON — un objet JSON par case
// ({"water":2.36,"mud":0.15}) pèse environ 5x plus, dans le flux stocké, qu'une paire d'entiers
// binaires : avec plusieurs relevés sur un étang réel de plusieurs milliers de cases, cette seule
// différence suffisait à dépasser la limite de 1 Mo par document Firestore (même limite déjà
// rencontrée pour la sélection de cases, voir encodeSelection ci-dessus). Le centimètre est une
// précision largement suffisante pour une sonde de profondeur simulée.
const BATHY_NULL_CM = 0xFFFF;
// Altitude du fond dur (bottomAlt) : seulement pour les relevés réels géoréférencés par le GPS RTK
// (voir updateWaterLevel() dans le firmware). Stockée à part, en centimètres relatifs à une
// référence entière (Int16 : ±327 m autour, largement assez pour un étang) — absente pour les
// relevés sans altitude, dont le format stocké reste ainsi strictement identique.
const BATHY_NULL_ALT = -32768;
function _bytesToB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}
function _b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function encodeBathyReadings(readings) {
  const list = readings || [];
  const n = list.length;
  const buf = new Uint16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const r = list[i];
    if (r) { buf[i * 2] = Math.round(r.water * 100); buf[i * 2 + 1] = Math.round(r.mud * 100); }
    else   { buf[i * 2] = BATHY_NULL_CM; buf[i * 2 + 1] = BATHY_NULL_CM; }
  }
  const out = { n, b64: _bytesToB64(new Uint8Array(buf.buffer)) };
  const firstAlt = list.find(r => r && Number.isFinite(r.bottomAlt));
  if (firstAlt) {
    const refCm = Math.round(firstAlt.bottomAlt * 100);
    const abuf = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      const r = list[i];
      abuf[i] = (r && Number.isFinite(r.bottomAlt))
        ? Math.max(-32767, Math.min(32767, Math.round(r.bottomAlt * 100) - refCm))
        : BATHY_NULL_ALT;
    }
    out.altRefCm = refCm;
    out.altB64 = _bytesToB64(new Uint8Array(abuf.buffer));
  }
  return out;
}
// Accepte aussi les anciens formats (tableau brut {water,mud}|null pré-compaction, ou paire de
// tableaux JSON {w,m} de la compaction précédente) pour ne pas casser les relevés déjà enregistrés.
function decodeBathyReadings(encoded) {
  if (Array.isArray(encoded)) return encoded;
  if (!encoded) return [];
  if (encoded.b64) {
    const buf = new Uint16Array(_b64ToBytes(encoded.b64).buffer);
    const out = new Array(encoded.n);
    for (let i = 0; i < encoded.n; i++) {
      const wCm = buf[i * 2], mCm = buf[i * 2 + 1];
      out[i] = wCm === BATHY_NULL_CM ? null : { water: round3(wCm / 100), mud: round3(mCm / 100) };
    }
    if (encoded.altB64) {
      const abuf = new Int16Array(_b64ToBytes(encoded.altB64).buffer);
      for (let i = 0; i < encoded.n; i++) {
        if (out[i] && abuf[i] !== BATHY_NULL_ALT) out[i].bottomAlt = round3((encoded.altRefCm + abuf[i]) / 100);
      }
    }
    return out;
  }
  if (encoded.w) {
    const { w, m } = encoded;
    return w.map((wCm, i) => (wCm < 0 ? null : { water: round3(wCm / 100), mud: round3(m[i] / 100) }));
  }
  return [];
}

// Convert a local pond object → Firestore document (no cells, compact selections)
function pondToFirestore(pond) {
  return {
    id:       pond.id,
    name:     pond.name,
    origin:   pond.origin   || null,
    polygon:  pond.polygon,
    area:     pond.area     || 0,
    bbox:     pond.bbox,
    hoseAnchor: pond.hoseAnchor || null,
    depositZone: pond.depositZone || null,
    assignedRobotId: pond.assignedRobotId || null,
    bathySurveys: (pond.bathySurveys || []).map(s => ({ ...s, readings: encodeBathyReadings(s.readings) })),
    lastUsed:   pond.lastUsed   || Date.now(),
    lastResetAt: pond.lastResetAt || 0,
    lastJobRecap: pond.lastJobRecap || null,
    work: {
      completedCells: pond.work?.completedCells || [],
      volumePumped:   pond.work?.volumePumped   || 0,
      elapsedSec:     pond.work?.elapsedSec     || 0,
      energyWh:       pond.work?.energyWh       || 0,
    },
    // Live selection state (so other devices see which cells are highlighted)
    currentSelectedIndices: encodeSelection(pond.cells || []),
    // Store selections as compact index sets (far smaller than boolean arrays)
    selections: (pond.selections || []).map(s => ({
      id:        s.id,
      name:      s.name,
      timestamp: s.timestamp,
      count:     s.count,
      selectedIndices: s.cellStates
        ? encodeSelection(s.cellStates.map(sel => ({ selected: sel })))
        : { mode: 'include', idx: s.selectedIndices || [] },
    })),
  };
}

// ============================================================
// REAL-TIME STATE SYNC
// ============================================================

// Save robot/simulation state to aquabot_sim/{pondId}
// _simSaveInFlight (voir simulationTick, seul appelant périodique) : sans repli de pression, un
// nouvel envoi partait toutes les 200ms QUOI QU'IL ARRIVE, même si le précédent n'avait pas encore
// été acquitté par le serveur (connexion lente/instable) — les écritures s'empilaient alors plus
// vite qu'elles ne se vidaient, jusqu'à épuiser la file d'attente du SDK ("Write stream exhausted
// maximum allowed queued writes", observé en continu pendant plusieurs minutes de travail normal,
// pas seulement lors d'une rafale sur le curseur de vitesse déjà corrigée). Le rythme des envois
// DÉCLENCHÉS PAR UNE ACTION UTILISATEUR explicite (Démarrer/Pause/Arrêt) n'est volontairement pas
// concerné par ce filet — seul le battement de cœur périodique doit attendre son tour.
let _simSaveInFlight = false;
function saveSimState() {
  if (!USE_CLOUD || !state.pond) return;
  const completedIdxs = state.cells.map((c,i) => c.completed ? i : -1).filter(i => i !== -1);
  _simSaveInFlight = true;
  window.db.collection('aquabot_sim').doc(state.pond.id).set({
    robotState:     state.robot.state,
    simRunning:     state.sim.running,
    // Number.isFinite (pas juste state.robot.x tel quel) : une position corrompue (NaN) ne doit
    // jamais être écrite ici, sous peine de "recontaminer" tous les autres appareils qui suivent
    // ce document au prochain snapshot (voir finiteOr côté lecture, plus bas dans le fichier).
    x:              Number.isFinite(state.robot.x) ? state.robot.x : 0,
    y:              Number.isFinite(state.robot.y) ? state.robot.y : 0,
    currentCellIdx: state.robot.currentCellIdx,
    pumpState:      state.robot.pumpState,
    pumpDepth:      state.robot.pumpDepth,
    pumpTimer:      state.robot.pumpTimer,
    miniCyclesDone: state.robot.miniCyclesDone,
    heading:        state.robot.heading,
    motors:         state.robot.motors,
    elapsedSec:     state.robot.elapsedSec,
    volumePumped:   state.robot.volumePumped,
    energyWh:       state.robot.energyWh,
    plannedPath:    state.plannedPath,
    completedCells: completedIdxs,
    speed:          state.sim.speed,
    workMode:       params.workMode,
    miniCycles:     params.miniCycles,
    driverId:       _deviceSessionId,
    lastUpdate:     Date.now(),
  }).catch(e => reportFirestoreError(e, 'simState save'))
    .finally(() => { _simSaveInFlight = false; });
}

// Debounced save of current cell selection (called after user changes selection)
function debouncedSaveSelection() {
  if (!USE_CLOUD || !state.pond) return;
  _localSelChanging = true;
  clearTimeout(_selDebounce);
  _selDebounce = setTimeout(() => {
    window.db.collection('aquabot_ponds').doc(state.pond.id)
      .update({ currentSelectedIndices: encodeSelection(state.cells), lastUsed: Date.now() })
      .catch(e => reportFirestoreError(e, 'selSync'));
    // Keep flag for 2s to absorb our own echo from onSnapshot
    setTimeout(() => { _localSelChanging = false; }, 2000);
  }, 500);
}

// Listen to real-time robot state for the active pond
// Listener passif : synchronise l'affichage quand un AUTRE appareil pilote la sim.
// Ne démarre JAMAIS la boucle locale — c'est le rôle de checkAndResumeSim().
function subscribeSimState(pondId) {
  if (_simUnsubscribe) { _simUnsubscribe(); _simUnsubscribe = null; }
  if (!USE_CLOUD) return;
  _simUnsubscribe = window.db.collection('aquabot_sim').doc(pondId)
    .onSnapshot(doc => {
      if (!doc.exists) return;
      const sim = doc.data();
      if (!sim) return;

      // Dernier battement de cœur connu, pour que updateButtonStates() puisse distinguer
      // « ça tourne vraiment, là, maintenant » de « l'affichage montre encore moving/pumping
      // mais plus personne n'écrit depuis un moment » (pilote disparu sans s'arrêter proprement).
      if (sim.lastUpdate) _lastKnownSimHeartbeat = sim.lastUpdate;

      // Ignorer les données antérieures au dernier RAZ
      const pondResetAt = state.pond?.lastResetAt || 0;
      if (pondResetAt > 0 && (sim.lastUpdate || 0) < pondResetAt) return;

      // Commandes distantes (vitesse, mode de travail) : à appliquer même sur l'appareil qui
      // pilote activement la simulation — sinon un changement fait depuis un autre appareil (ou
      // un onglet resté suiveur) se fait aussitôt écraser par la prochaine sauvegarde
      // périodique du pilote, qui continue de réécrire son ancienne valeur locale sans jamais
      // savoir qu'elle a changé ailleurs. C'était la cause du "la vitesse revient à l'ancienne
      // valeur après actualisation" : le pilote ignorait totalement ces snapshots.
      // Tant qu'une demande de vitesse envoyée par CET appareil n'est pas confirmée (voir
      // _sendRemoteSpeedChange), un écho périmé du pilote (son ancienne écriture périodique,
      // partie avant d'avoir reçu notre demande) ne doit pas s'afficher brièvement ici — nos
      // réémissions vont de toute façon bientôt faire converger le pilote vers la bonne valeur.
      if (_pendingSpeedRequest != null && sim.speed !== _pendingSpeedRequest) {
        // ignoré : écho périmé
      } else if (sim.speed && sim.speed !== state.sim.speed) {
        state.sim.speed = sim.speed;
        _pendingSpeedRequest = null;
        const speedEl = document.getElementById('speedSlider');
        if (speedEl) { speedEl.value = sim.speed; setText('speedValue', sim.speed + '×'); }
      } else if (sim.speed === _pendingSpeedRequest) {
        _pendingSpeedRequest = null;
      }
      if (sim.workMode)   params.workMode   = sim.workMode;
      if (sim.miniCycles) params.miniCycles = sim.miniCycles;

      if (state.sim.running) {
        // Pause/arrêt demandé(e) depuis un autre appareil : c'est justement à l'appareil qui
        // pilote de l'exécuter (lui seul a l'état exact) et de rediffuser le résultat correct —
        // voir pauseSimulation()/stopSimulation() côté appareil non-pilote, qui n'envoient
        // qu'un signal minimal plutôt que d'écraser tout le document avec des valeurs suivies.
        if (sim.simRunning === false) {
          if (sim.robotState === 'stopped') _stopLocally(); else _pauseLocally();
          return;
        }
        // Un autre appareil a pris/repris la main (ex. cet appareil a été mis en arrière-plan
        // assez longtemps pour que son battement de cœur expire, voir DRIVER_HEARTBEAT_TIMEOUT_MS)
        // — on arrête notre propre boucle sans rediffuser, pour ne pas se battre avec le nouveau
        // pilote légitime. Sans ça, revenir au premier plan sur mobile pouvait ressusciter une
        // seconde simulation en parallèle de celle qui avait pris le relai entre-temps.
        if (sim.driverId && sim.driverId !== _deviceSessionId) {
          // Arrêt local totalement silencieux jusqu'ici (aucun toast, aucune trace console) —
          // un chantier qui semble "s'arrêter tout seul après quelques cases, sans erreur" est
          // impossible à diagnostiquer sans ce repère : au moins un journal explicite indique
          // que CET onglet a cédé la main à un driverId différent (autre appareil/onglet, ou
          // cet onglet lui-même après une reprise en arrière-plan ayant changé d'ID de session).
          console.warn(
            `[AquaBot] Simulation arrêtée localement : un autre pilote (${sim.driverId}) a pris ` +
            `la main sur cet étang (cet onglet : ${_deviceSessionId}). Si ce n'est pas attendu ` +
            `(un seul onglet/appareil normalement actif), vérifiez qu'aucun autre onglet de ` +
            `l'application n'est resté ouvert sur ce même étang.`
          );
          state.sim.running = false;
          clearInterval(state.sim.intervalId);
          state.sim.intervalId = null;
          // Pas de retour anticipé ici : on laisse la suite du traitement (réservée aux
          // appareils suiveurs) s'appliquer tout de suite avec les données de ce même
          // snapshot, pour refléter sans délai l'état exact du nouveau pilote plutôt que
          // d'attendre une prochaine mise à jour pour sortir de l'affichage figé.
        } else {
          return;
        }
      }

      // Le reste (position, état pompe, cases complétées...) reste réservé aux appareils
      // suiveurs : le pilote ne doit jamais se resynchroniser sur l'écho de ses propres
      // écritures de position/physique, seulement sur les commandes distantes ci-dessus.

      const offlineMs  = Date.now() - (sim.lastUpdate || Date.now());
      const offlineSec = (offlineMs / 1000) * (sim.speed || 1);

      if (sim.simRunning) {
        const completedSet = new Set(sim.completedCells || []);
        state.cells.forEach((c, i) => { c.completed = completedSet.has(i); });
        state.robot.completedCells = completedSet.size;
      } else {
        state.robot.completedCells = state.pond?.work?.completedCells?.length || 0;
      }

      if (sim.plannedPath?.length) state.plannedPath = sim.plannedPath;

      state.robot.state          = sim.robotState  || 'stopped';
      // finiteOr, pas juste sim.elapsedSec tel quel : un champ manquant/invalide dans le document
      // (ancien format, écriture partielle...) donnerait `undefined + offlineSec` = NaN, qui empoisonne
      // ensuite la position du robot via la formule de dérive pendant le pompage (Math.sin(NaN)) — le
      // robot reste alors bloqué indéfiniment sur la case en cours, sans la moindre erreur console.
      state.robot.elapsedSec     = finiteOr(sim.elapsedSec, state.robot.elapsedSec) + (sim.simRunning ? offlineSec : 0);
      state.robot.volumePumped   = sim.volumePumped || 0;
      state.robot.energyWh       = sim.energyWh || 0;
      state.robot.x              = finiteOr(sim.x, state.robot.x);
      state.robot.y              = finiteOr(sim.y, state.robot.y);
      state.robot.pumpDepth      = sim.pumpDepth  ?? 0;
      state.robot.pumpState      = sim.simRunning ? (sim.pumpState || 'idle') : 'idle';
      state.robot.pumpTimer      = sim.pumpTimer  ?? 0;
      state.robot.miniCyclesDone = sim.miniCyclesDone || 0;
      state.robot.currentCellIdx = sim.currentCellIdx || 0;
      state.robot.heading        = sim.heading ?? state.robot.heading;
      state.robot.motors         = sim.motors  ?? state.robot.motors;

      const btnPause = document.getElementById('btnPause');
      if (sim.simRunning) {
        setLED('green', 'En travail');
        if (btnPause) setPauseButton(false);
      } else if (sim.robotState === 'paused') {
        setLED('yellow', 'En pause');
        if (btnPause) setPauseButton(true);
      } else {
        setLED('blue', 'Simulation');
        if (btnPause) setPauseButton(false);
      }
      updateButtonStates();
      renderAllPondCanvases();
      renderSectionCanvas();
      updateUI();
      if (_satModeDash && _leafletMapDash) {
        // Mise à jour légère (style des cases + repositionnement robot/tuyau existants) au
        // lieu d'une reconstruction complète des calques à CHAQUE snapshot (jusqu'à 5/s) : un
        // rebuild complet détruit et recrée des milliers de rectangles Leaflet à chaque fois,
        // ce qui rendait l'affichage très saccadé sur les appareils "suiveurs" (non pilotes) —
        // le pilote, lui, ne fait jamais que repositionner (voir updateRobotMarkerDash).
        if (_cellRectsDash.length) _updateCellStylesDash(); else _rebuildCellLayersDash();
        _rebuildPathLayerDash();
        if (_robotSquareDash) _updateDynamicLayersDashPosition(); else _rebuildDynamicLayersDash();
      }
    }, e => reportFirestoreError(e, 'simState listener'));
}

// En-dessous de ce délai depuis la dernière écriture, on considère qu'un AUTRE appareil est
// encore activement en train de piloter la simulation (il écrit toutes les ~200ms tant qu'il
// tourne) — il ne faut surtout pas démarrer une seconde boucle locale concurrente dans ce cas :
// c'était la vraie cause du décalage entre appareils (chacun calculait sa propre progression
// en parallèle, se recopiant l'un sur l'autre au gré des écritures Firestore).
const ACTIVE_DRIVER_THRESHOLD_MS = 4000;

// Lecture unique au chargement : reprend la simulation si elle était en cours ET que
// personne d'autre ne semble activement la piloter en ce moment (voir le seuil ci-dessus).
// Séparé de subscribeSimState pour éviter tout risque de re-entrance.
function checkAndResumeSim(pondId) {
  if (!USE_CLOUD || !state.pond || state.pond.id !== pondId || state.robotMode === 'real') return;
  console.log('[checkAndResumeSim] Lecture aquabot_sim pour', pondId);
  window.db.collection('aquabot_sim').doc(pondId).get().then(doc => {
    // Le pond actif a pu changer pendant la relecture (première lecture ou nouvelle
    // vérification différée après le délai d'inactivité) — ne rien appliquer si ce n'est
    // plus le même étang, sinon on risquerait de reprendre la simulation du mauvais étang.
    if (!doc.exists || state.sim.running || !state.pond || state.pond.id !== pondId) return;
    const sim = doc.data();
    console.log('[checkAndResumeSim] simRunning=', sim?.simRunning, 'lastUpdate=', sim?.lastUpdate, 'plannedPath.length=', sim?.plannedPath?.length, 'completedCells.length=', sim?.completedCells?.length);
    if (!sim || !sim.simRunning) return;

    const pondResetAt = state.pond?.lastResetAt || 0;
    const offlineMs = Date.now() - (sim.lastUpdate || 0);
    console.log('[checkAndResumeSim] pondResetAt=', pondResetAt, 'offlineMs=', offlineMs);
    if (pondResetAt > 0 && (sim.lastUpdate || 0) < pondResetAt) { console.log('[checkAndResumeSim] SKIP: antérieur au RAZ'); return; }
    if (offlineMs > 7200000) { console.log('[checkAndResumeSim] SKIP: trop ancien (>2h)'); return; }

    // Si le document porte déjà NOTRE identifiant (typiquement : cet onglet vient d'être
    // actualisé pendant qu'il pilotait), aucune ambiguïté possible — on reprend tout de suite,
    // sans attendre l'expiration du délai. Sans ça, actualiser la page pendant le pilotage
    // faisait paraître le robot arrêté et la vitesse « revenue en arrière » pendant plusieurs
    // secondes à chaque fois, alors que l'ancien pilote (cet onglet, avant actualisation) est
    // de toute façon définitivement parti.
    if (offlineMs < ACTIVE_DRIVER_THRESHOLD_MS && sim.driverId !== _deviceSessionId) {
      // Un autre appareil écrit encore là, maintenant — rester simple suiveur passif
      // (subscribeSimState s'en charge déjà) et revérifier une fois passé le délai, au cas
      // où cet appareil s'arrêterait entre-temps sans clôturer proprement la simulation.
      console.log('[checkAndResumeSim] Un autre appareil semble piloter activement — nouvelle vérification dans', ACTIVE_DRIVER_THRESHOLD_MS - offlineMs + 500, 'ms');
      setTimeout(() => checkAndResumeSim(pondId), ACTIVE_DRIVER_THRESHOLD_MS - offlineMs + 500);
      return;
    }

    _resumeSimFromCloud(sim);
  }).catch(e => reportFirestoreError(e, 'checkAndResumeSim'));
}

function _resumeSimFromCloud(sim) {
  console.log('[_resumeSimFromCloud] cells=', state.cells.length, 'running=', state.sim.running);
  if (!state.pond || !state.cells.length || state.sim.running) return;

  // Restaurer le parcours planifié
  if (sim.plannedPath?.length) state.plannedPath = sim.plannedPath;
  if (!state.plannedPath.length) {
    console.warn('[resumeSim] Parcours introuvable, reprise impossible');
    return;
  }
  console.log('[_resumeSimFromCloud] plannedPath.length=', state.plannedPath.length, 'currentCellIdx=', sim.currentCellIdx);

  // Restaurer les paramètres de simulation
  if (sim.speed) {
    state.sim.speed = sim.speed;
    // Sans ça, le curseur affiché reste sur sa valeur HTML par défaut (1×) tant que
    // subscribeSimState() n'a pas reçu son propre snapshot — une course selon l'ordre
    // d'arrivée des deux lectures Firestore, d'où la vitesse qui semblait se réinitialiser.
    const speedEl = document.getElementById('speedSlider');
    if (speedEl) { speedEl.value = sim.speed; setText('speedValue', sim.speed + '×'); }
  }
  if (sim.workMode)   params.workMode    = sim.workMode;
  if (sim.miniCycles) params.miniCycles  = sim.miniCycles;

  // Calculer les ghost cells (cases traitées hors-ligne)
  const offlineMs  = Date.now() - (sim.lastUpdate || Date.now());
  const offlineSec = (offlineMs / 1000) * (sim.speed || 1);
  const completedSet = new Set(sim.completedCells || []);

  if (offlineMs > 3000) {
    const doneBefore = sim.completedCells?.length || 0;
    if (doneBefore > 0 && sim.elapsedSec > 0) {
      const secPerCell = sim.elapsedSec / doneBefore;
      const ghostCells = Math.floor(offlineSec / secPerCell);
      const path = sim.plannedPath || [];
      for (let i = doneBefore; i < Math.min(doneBefore + ghostCells, path.length); i++) {
        if (path[i] !== undefined) completedSet.add(path[i]);
      }
      const added = completedSet.size - doneBefore;
      if (added > 0) showToast(`Reprise : ~${added} cases traitées hors ligne`, 'success');
    }
  }

  // Appliquer les cases complétées
  state.cells.forEach((c, i) => { c.completed = completedSet.has(i); });
  state.robot.completedCells = completedSet.size;

  // Restaurer la position et l'état du robot
  state.robot.x              = finiteOr(sim.x, state.robot.x);
  state.robot.y              = finiteOr(sim.y, state.robot.y);
  state.robot.currentCellIdx = sim.currentCellIdx || 0;
  state.robot.pumpState      = sim.pumpState      || 'idle';
  state.robot.pumpDepth      = sim.pumpDepth      ?? 0;
  state.robot.miniCyclesDone = sim.miniCyclesDone || 0;
  state.robot.pumpTimer      = 0;   // timer inconnu après déconnexion, redémarre le cycle
  state.robot.elapsedSec     = finiteOr(sim.elapsedSec, state.robot.elapsedSec) + offlineSec;
  state.robot.volumePumped   = sim.volumePumped || 0;
  state.robot.energyWh       = sim.energyWh || 0;
  state.robot.heading        = sim.heading ?? state.robot.heading;
  state.robot.motors         = sim.motors  ?? state.robot.motors;

  // Avancer currentCellIdx au-delà des cases déjà complétées (y compris ghost cells)
  const path = state.plannedPath;
  while (state.robot.currentCellIdx < path.length && completedSet.has(path[state.robot.currentCellIdx])) {
    state.robot.currentCellIdx++;
  }

  if (state.robot.currentCellIdx >= path.length) {
    finishSimulation();
    return;
  }

  // Persister la progression (ghost cells incluses) avant de reprendre
  if (offlineMs > 3000) saveWork();

  // Relancer la boucle de simulation
  state.robot.state     = 'moving';
  state.sim.running     = true;
  state.sim.lastSimSave = Date.now();
  state.sim.lastTick    = performance.now();
  if (!state.sim.intervalId) {
    state.sim.intervalId = setInterval(simulationTick, SIM_TICK_MS);
  }

  setLED('green', 'En travail');
  const btnPause = document.getElementById('btnPause');
  if (btnPause) setPauseButton(false);
  updateButtonStates();
  renderAllPondCanvases();
  renderSectionCanvas();
  updateUI();
  if (_satModeDash && _leafletMapDash) {
    _rebuildCellLayersDash(); _rebuildPathLayerDash(); _rebuildDynamicLayersDash();
  }
  showToast('Simulation reprise automatiquement', 'success');
}

// ============================================================
// MODE ROBOT RÉEL
// ============================================================

// Bascule simulation ↔ robot réel
function setRobotMode(mode) {
  state.robotMode = mode;
  const isReal = mode === 'real';
  document.getElementById('modeSimBtn')?.classList.toggle('active', !isReal);
  document.getElementById('modeRealBtn')?.classList.toggle('active',  isReal);
  // Panneau de contrôle : on n'affiche que ce qui sert au mode choisi (vitesse en simulation,
  // présence/allocation/pilotage manuel en réel) — il dépassait l'écran sur mobile.
  document.getElementById('controlPopover')?.classList.toggle('mode-real', isReal);
  document.getElementById('controlPopover')?.classList.toggle('mode-sim', !isReal);
  setText('ledLabel', isReal ? 'Robot réel' : 'Simulation');

  if (isReal && state.pond) {
    subscribeRobotTelemetry(state.pond.id);
  } else if (_telemetryUnsubscribe) {
    _telemetryUnsubscribe();
    _telemetryUnsubscribe = null;
  }
  updateButtonStates();
  updateRobotPresenceUI(); // (dis)paraît/réapparaît le marqueur réel immédiatement, voir plus haut
}

// Bouton Pause en icône seule : ⏸ pendant le travail, ▶ pour reprendre (libellé dans l'infobulle).
function setPauseButton(paused) {
  const b = document.getElementById('btnPause');
  if (!b) return;
  const label = paused ? 'Reprendre' : 'Pause';
  b.innerHTML = paused
    ? '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 4.2v11.6c0 .7.8 1.2 1.4.8l9-5.8c.6-.4.6-1.2 0-1.6l-9-5.8C6.8 3 6 3.5 6 4.2z"/></svg>'
    : '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="5" y="4" width="3.6" height="12" rx="1"/><rect x="11.4" y="4" width="3.6" height="12" rx="1"/></svg>';
  b.title = label;
  b.setAttribute('aria-label', label);
}

// Détails GPS/capteurs du robot dans le panneau de contrôle : repliés par défaut (déjà visibles
// dans le panneau Robot flottant de la carte), choix mémorisé sur l'appareil.
function toggleCtrlRobotDetails(force) {
  const pop = document.getElementById('controlPopover');
  if (!pop) return;
  const open = typeof force === 'boolean' ? force : !pop.classList.contains('details-open');
  pop.classList.toggle('details-open', open);
  document.getElementById('ctrlDetailsToggle')?.setAttribute('aria-expanded', String(open));
  try { localStorage.setItem('aquabot_ctrl_details_open', open ? '1' : '0'); } catch {}
}

// Envoyer une commande vers le robot via Firestore
// `extra` : champs supplémentaires à fusionner dans le document (ex. manualLeft/manualPump...
// pour cmd==="manual", voir sendManualCommand()).
function sendRobotCommand(cmd, extra) {
  if (!USE_CLOUD || !state.pond) return;
  const doc = {
    command:   cmd,
    pondId:    state.pond.id,
    pondName:  state.pond.name || '',
    originLat: state.pond.origin?.lat || 0,
    originLng: state.pond.origin?.lng || 0,
    timestamp: Date.now(),
    antennaHeight: params.antennaHeight,
  };
  // Disposition des moteurs (le robot en déduit comment se déplacer) et puissance max
  doc.motors      = encodeMotorLayout();
  doc.motorMaxPct = Math.max(10, Math.min(100, params.motorMaxPct || 60));
  // Tuyau : ancre sur la berge (lat/lng), sortie sur le robot, rotation max — le robot s'oriente
  // pour ne jamais vriller le tuyau (voir hoseSteer côté firmware, même logique qu'ici).
  const anchorLL = state.pond.hoseAnchor ? metersToLatLng(state.pond.hoseAnchor.x, state.pond.hoseAnchor.y) : null;
  if (anchorLL) {
    doc.hoseAnchorLat   = anchorLL.lat;
    doc.hoseAnchorLng   = anchorLL.lng;
    doc.hoseOutletAngle = params.hoseOutletAngle;
    doc.hoseTwistMax    = hoseTwistMaxParam();
  }
  let targets = null;
  if (cmd === 'start' && state.plannedPath.length) {
    // Encodage compact ("x,y;x,y;...") plutôt qu'un tableau Firestore de maps imbriquées :
    // un tracé de quelques centaines de cases dépassait 60 Ko une fois mis en forme par
    // l'API REST Firestore (~100 octets/case avec l'emballage mapValue/fields/doubleValue),
    // ce qui dépassait le délai de téléchargement et le buffer JSON côté ESP32 — silencieusement
    // abandonné. Cette forme ne coûte qu'une quinzaine d'octets par case.
    // 1 décimale (~10cm) suffit largement pour des cases de cette taille, et coûte moins cher
    // que les 3 précédentes — un tracé de plusieurs milliers de cases reste malgré tout
    // volumineux, voir le plafond ROBOT_MAX_PATH_CELLS dans startSimulation().
    doc.pathCompact = state.plannedPath.map(idx => {
      const c = state.cells[idx];
      return c.cx.toFixed(1) + ',' + c.cy.toFixed(1);
    }).join(';');
    doc.pumpTime         = params.pumpTime;
    doc.waterDepth       = params.waterDepth;
    doc.mudDepth         = params.mudDepth;
    doc.pumpDescentSpeed = params.pumpDescentSpeed;
    doc.pumpAscentSpeed  = params.pumpAscentSpeed;
    doc.miniCycles       = params.miniCycles;
    doc.pumpFlow         = params.pumpFlow;
    targets = { job: String(doc.timestamp), ...buildCellTargets(state.plannedPath) };
    doc.targetsJob = targets.job;
  }
  if (extra) Object.assign(doc, extra);
  const robotId = getActiveRobotId();
  const commands = window.db.collection('aquabot_commands');
  // Écriture atomique : le robot ne doit jamais voir la commande "start" sans le document de
  // cibles qu'elle référence (targetsJob), voir fetchCellTargets() dans le firmware.
  const batch = window.db.batch();
  if (targets) batch.set(commands.doc(`${robotId}_targets`), targets);
  batch.set(commands.doc(robotId), doc);
  batch.commit().catch(e => reportFirestoreError(e, 'Robot command error'));
  // Les commandes "manual" sont réémises en continu (toutes les ~900ms) tant que le mode manuel
  // est ouvert, pour respecter le watchdog 2s du firmware — un toast à chaque envoi spammerait
  // l'utilisateur, donc on les passe sous silence (les vrais changements d'action restent
  // visibles directement sur les boutons du panneau, voir manualToggle()/manualPress()).
  if (cmd !== 'manual') {
    showToast(cmd === 'assign' ? `Robot alloué à « ${state.pond.name} »` : `Commande "${cmd}" envoyée au robot`, 'success');
  }
}

// Cibles de pompage de chaque case du tracé, pour le robot réel — même logique que la simulation
// (getCellBathyBaseline + computeCleaningResult) : descendre jusqu'au fond de curage visé, et
// remonter au-dessus de la vase entre deux mini-cycles. Format compact attendu par le firmware
// (fetchCellTargets) : "pleine,partielle" en cm par case, séparées par ";".
// Quand la case vient d'un relevé géoréférencé (altitude du fond dur connue), ses profondeurs sont
// exprimées sous un niveau d'eau de référence commun (waterAltRef) : le robot n'a plus qu'à les
// décaler de la variation du niveau d'eau qu'il mesure en direct par l'altitude RTK. Sinon,
// préfixe "d" : profondeurs telles que relevées, que le robot ne peut pas corriger.
function buildCellTargets(path) {
  const items = path.map(idx => {
    const base = getCellBathyBaseline(idx);
    return { base, res: computeCleaningResult(base) };
  });
  const surveyWaterAlts = items
    .filter(it => Number.isFinite(it.base.bottomAlt))
    .map(it => it.base.bottomAlt + it.base.mud + it.base.water);
  const hasWaterAltRef = surveyWaterAlts.length > 0;
  const waterAltRef = hasWaterAltRef
    ? round3(surveyWaterAlts.reduce((a, b) => a + b, 0) / surveyWaterAlts.length)
    : 0;
  const cm = m => Math.round(m * 100);
  const cellTargets = items.map(({ base, res }) => {
    if (hasWaterAltRef && Number.isFinite(base.bottomAlt)) {
      return cm(waterAltRef - (base.bottomAlt + res.mud)) + ',' + cm(waterAltRef - (base.bottomAlt + base.mud));
    }
    return 'd' + cm(res.water) + ',' + cm(base.water);
  }).join(';');
  return { cellTargets, waterAltRef, hasWaterAltRef };
}

// ── Liste des robots ─────────────────────────────────────────────────────────
// Un seul robot existe pour l'instant, mais chaque étang peut se voir allouer un robot différent
// (pond.assignedRobotId) — aucun changement firmware nécessaire pour en ajouter : chaque robot
// physique a juste son propre ROBOT_ID dans son config.h (voir arduino/aquabot_esp32/config.h).
// Repli local (comme aquabot_robotProcurement) : si la collection aquabot_robots n'est pas
// accessible (ex. règles Firestore pas à jour), on ne doit pas perdre la liste à chaque
// rechargement de page — elle est donc mise en cache ici en plus d'être synchronisée.
function _persistRobotsCache() {
  try { localStorage.setItem('aquabot_robots_cache', JSON.stringify(state.robots)); } catch {}
}

function subscribeRobots() {
  if (!USE_CLOUD) {
    seedDefaultRobotIfEmpty();
    _migrateRobotProcurementIfNeeded();
    renderRobotsSwitchList();
    return;
  }
  window.db.collection('aquabot_robots').onSnapshot(snap => {
    state.robots = snap.docs.map(d => d.data()).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    seedDefaultRobotIfEmpty();
    _migrateRobotProcurementIfNeeded();
    _persistRobotsCache();
    renderRobotPicker();
    renderRobotsSwitchList();
    renderRobotProcurementRecap();
    _resubscribeRobotPresence();
  }, e => {
    reportFirestoreError(e, 'Robots listener');
    // Si la collection est inaccessible (ex. règles Firestore incomplètes), ce callback
    // d'erreur ne sera appelé qu'une fois et state.robots resterait vide indéfiniment sans
    // ce repli — comme si USE_CLOUD était faux, pour garder l'onglet Robot utilisable.
    if (!state.robots.length) {
      seedDefaultRobotIfEmpty();
      _migrateRobotProcurementIfNeeded();
      renderRobotPicker();
      renderRobotsSwitchList();
      renderRobotProcurementRecap();
    }
  });
}

// Garantit qu'il existe toujours au moins un robot — migration transparente pour les
// installations déjà en service sous l'ancien identifiant fixe ROBOT_ID (le robot déjà utilisé
// devient simplement "Robot 1" dans la liste, sans rien à reconfigurer côté firmware).
function seedDefaultRobotIfEmpty() {
  if (state.robots.length > 0) return;
  const robot = { id: ROBOT_ID, name: 'Robot 1', createdAt: Date.now() };
  state.robots = [robot];
  _persistRobotsCache();
  if (USE_CLOUD) {
    window.db.collection('aquabot_robots').doc(robot.id).set(robot)
      .catch(e => reportFirestoreError(e, 'Robot seed error'));
  }
}

function _nextRobotId() {
  let max = 0;
  for (const r of state.robots) {
    const m = /^robot(\d+)$/.exec(r.id);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return `robot${max + 1}`;
}

function addRobot() {
  const input = document.getElementById('newRobotNameInput');
  const name = (input?.value || '').trim();
  if (!name) { showToast('Donnez un nom au robot', 'error'); return; }
  const id = _nextRobotId();
  const robot = { id, name, createdAt: Date.now() };
  state.robots.push(robot);
  _persistRobotsCache();
  if (input) input.value = '';
  renderRobotsSwitchList();
  renderRobotPicker();
  if (USE_CLOUD) {
    window.db.collection('aquabot_robots').doc(id).set(robot)
      .catch(e => reportFirestoreError(e, 'Robot add error'));
  }
  showToast(`Robot « ${name} » ajouté — identifiant « ${id} » à reporter dans son config.h (ROBOT_ID)`, 'success');
}

function renameRobot(id) {
  const robot = state.robots.find(r => r.id === id);
  if (!robot) return;
  const name = prompt('Nouveau nom du robot', robot.name);
  if (!name || !name.trim() || name.trim() === robot.name) return;
  robot.name = name.trim();
  _persistRobotsCache();
  renderRobotsSwitchList();
  renderRobotPicker();
  if (state.robotView.selectedRobotId === id) _syncRobotTabRobotNameLabels();
  if (USE_CLOUD) {
    window.db.collection('aquabot_robots').doc(id).set(robot)
      .catch(e => reportFirestoreError(e, 'Robot rename error'));
  }
}

function deleteRobot(id) {
  if (state.robots.length <= 1) { showToast('Impossible de supprimer le dernier robot', 'error'); return; }
  const robot = state.robots.find(r => r.id === id);
  const assignedPonds = state.ponds.filter(p => p.assignedRobotId === id);
  const warn = assignedPonds.length
    ? ` Il est actuellement alloué à : ${assignedPonds.map(p => p.name).join(', ')}.`
    : '';
  if (!confirm(`Supprimer le robot « ${robot?.name || id} » ? Son suivi d'achat sera perdu.${warn}`)) return;
  state.robots = state.robots.filter(r => r.id !== id);
  _persistRobotsCache();
  assignedPonds.forEach(p => { p.assignedRobotId = null; });
  if (assignedPonds.length) savePonds();
  delete robotProcurement[id];
  persistRobotProcurement();
  if (state.robotView.selectedRobotId === id) state.robotView.selectedRobotId = null;
  renderRobotsSwitchList();
  renderRobotPicker();
  renderRobotProcurementRecap();
  renderRobotPartList();
  _resubscribeRobotPresence();
  if (USE_CLOUD) {
    window.db.collection('aquabot_robots').doc(id).delete()
      .catch(e => reportFirestoreError(e, 'Robot delete error'));
  }
}

// N'affiche le sélecteur que s'il y a un vrai choix à faire — avec un seul robot (cas actuel),
// rien ne change visuellement par rapport à avant cette fonctionnalité.
function renderRobotPicker() {
  const sel = document.getElementById('selRobotPicker');
  if (!sel) return;
  if (state.robots.length <= 1) { sel.style.display = 'none'; return; }
  sel.style.display = '';
  const current = state.pond?.assignedRobotId || state.robots[0].id;
  sel.innerHTML = state.robots.map(r => `<option value="${r.id}"${r.id === current ? ' selected' : ''}>${r.name}</option>`).join('');
}

// Robot actif pour l'étang actuellement ouvert — résolu dynamiquement (plutôt que figé sur
// ROBOT_ID) pour permettre d'allouer des étangs différents à des robots différents. Replie sur
// le 1er robot connu si l'étang n'a encore aucune allocation explicite (cas d'un seul robot, ou
// étang jamais alloué) — c'est ce qui garde le comportement actuel identique tant qu'il n'y a
// qu'un robot.
function getActiveRobotId() {
  return state.pond?.assignedRobotId || state.robots[0]?.id || ROBOT_ID;
}

// ── Onglet Robot : sélecteur multi-robots ────────────────────────────────────
// Robot dont on affiche le modèle/suivi d'achat dans l'onglet Robot — concept séparé de
// getActiveRobotId() ci-dessus (qui concerne l'étang ouvert) : on peut vouloir consulter la
// liste de courses d'un robot qui n'est déployé sur aucun chantier.
function _robotsTabRobotId() {
  return state.robotView.selectedRobotId || state.robots[0]?.id || ROBOT_ID;
}

function _robotProcurementStatsFor(robotId) {
  const bucket = robotProcurement[robotId] || {};
  let ownedCount = 0;
  for (const id of ROBOT_PROCUREMENT_IDS) if ((bucket[id] || 'todo') === 'owned') ownedCount++;
  return { ownedCount, totalCount: ROBOT_PROCUREMENT_IDS.length };
}

function renderRobotsSwitchList() {
  const list = document.getElementById('robotsSwitchList');
  if (!list) return;
  const selectedId = _robotsTabRobotId();
  list.innerHTML = state.robots.map(r => {
    const pond = state.ponds.find(p => p.assignedRobotId === r.id);
    const stats = _robotProcurementStatsFor(r.id);
    const locInfo = pond ? `📍 ${pond.name}` : 'non déployé';
    return `
    <div class="robots-list-item${r.id === selectedId ? ' active' : ''}" onclick="selectRobotsTabRobot('${r.id}')">
      <div class="robots-list-info">
        <div class="robots-list-name">${r.name}</div>
        <div class="robots-list-id">${r.id} · ${stats.ownedCount}/${stats.totalCount} composants en stock · ${locInfo}</div>
      </div>
      <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation(); locateRobot('${r.id}')" ${pond ? '' : 'disabled'}
        title="${pond ? 'Aller voir sa position sur la carte' : 'Pas déployé sur un chantier actuellement'}">🧭</button>
      <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation(); renameRobot('${r.id}')" title="Renommer">✎</button>
      <button class="btn btn-ghost btn-sm" onclick="event.stopPropagation(); deleteRobot('${r.id}')" title="Supprimer">🗑</button>
    </div>`;
  }).join('');
}

function _syncRobotTabRobotNameLabels() {
  const robot = state.robots.find(r => r.id === _robotsTabRobotId());
  [document.getElementById('robotRecapRobotName'), document.getElementById('robotPartListRobotName')]
    .forEach(el => { if (el) el.textContent = robot ? robot.name : ''; });
}

function selectRobotsTabRobot(id) {
  if (!state.robots.find(r => r.id === id)) return;
  state.robotView.selectedRobotId = id;
  renderRobotsSwitchList();
  renderRobotProcurementRecap();
  renderRobotPartList();
  _syncRobotTabRobotNameLabels();
  if (state.robotView.selectedPart) renderRobotDetailPanel(state.robotView.selectedPart);
}

// Amène directement à l'étang où ce robot est actuellement déployé (s'il l'est) — clic sur un
// robot de la liste dans l'onglet Robot.
function locateRobot(id) {
  const pond = state.ponds.find(p => p.assignedRobotId === id);
  if (!pond) { showToast('Ce robot n\'est pas déployé sur un chantier actuellement', 'error'); return; }
  loadPondById(pond.id);
  showToast(`Localisation : « ${pond.name} »`, 'success');
}

// Alloue un robot à l'étang ouvert, sans démarrer de chantier — pour pouvoir le positionner/
// tester manuellement avant de lancer un vrai curage. Contrairement à "start", le firmware
// l'accepte à tout moment (voir cmd=="assign" dans aquabot_esp32.ino), y compris en pleine
// manip sur un autre étang (proprement arrêté d'abord).
function assignRobotToPond() {
  if (!state.pond) { showToast('Sélectionnez un étang d\'abord', 'error'); return; }
  const sel = document.getElementById('selRobotPicker');
  const robotId = (sel && sel.style.display !== 'none' && sel.value) || getActiveRobotId();
  state.pond.assignedRobotId = robotId;
  savePonds();
  _resubscribeRobotPresence();
  sendRobotCommand('assign');
  // Mise à jour optimiste (même raison que pour "stop", voir stopSimulation) : ne pas attendre
  // le prochain aller-retour de télémétrie pour refléter la réaffectation.
  _robotPresenceData = { ..._robotPresenceData, pondId: state.pond.id, pondName: state.pond.name, robotState: 'stopped' };
  updateRobotPresenceUI();
  const robotName = state.robots.find(r => r.id === robotId)?.name;
  showToast(robotName ? `Robot « ${robotName} » alloué à « ${state.pond.name} »` : `Robot alloué à « ${state.pond.name} »`, 'success');
}

// ── Mode manuel ──────────────────────────────────────────────────────────────
// Pilotage direct fonction par fonction (déplacement, pompe, malaxeur, montée/descente pompe
// et sonde bathy), pour tester le robot sur le terrain sans lancer un vrai chantier — voir
// STATE_MANUAL côté firmware. Le firmware remet tout à l'arrêt si aucune commande "manual"
// fraîche n'arrive depuis plus de 2s (MANUAL_TIMEOUT_MS) : on en réémet donc une en continu
// tant que le panneau est ouvert, à un rythme plus rapide que ce délai (MANUAL_SEND_MS).
const MANUAL_SEND_MS = 900;
let _manualState = { left: 0, right: 0, pump: false, mixer: false, lift: 'stop', bathyLift: 'stop' };
let _manualSendInterval = null;

// ── Test des sorties (onglet Robot) ──────────────────────────────────────────
// Active UNE sortie à la fois via la commande "manual" du firmware (même format que le mode
// manuel, mais moteur par moteur et sans étang ouvert), pour repérer au multimètre où chaque
// commande ressort sur la carte avant de brancher les vrais moteurs et le 230 V. Arrêt auto 15 s ;
// la commande est réémise toutes les 900 ms (le firmware coupe tout après 2 s sans commande).
// Broches = celles du firmware (config.h) : affichées pour faire le lien avec la carte.
const TEST_OUTPUTS = [
  { id: 'm1',    name: 'Moteur 1',             pins: 'GPIO 25 (avant) · 26 (arrière) · 27 (activation)', kind: 'motor', a: 'Avant', b: 'Arrière' },
  { id: 'm2',    name: 'Moteur 2',             pins: 'GPIO 32 (avant) · 33 (arrière) · 15 (activation)', kind: 'motor', a: 'Avant', b: 'Arrière' },
  { id: 'lift',  name: 'Moteur de la pompe',   pins: 'GPIO 13 (descente) · 12 (remontée) · 14 (activation)', kind: 'lift', a: 'Descente', b: 'Remontée' },
  { id: 'bathy', name: 'Moteur de la sonde',   pins: 'GPIO 2 (descente) · 0 (remontée)', kind: 'lift', a: 'Descente', b: 'Remontée' },
  { id: 'pump',  name: 'Relais de la pompe',   pins: 'GPIO 4', kind: 'relay' },
  { id: 'mixer', name: 'Relais du malaxeur',   pins: 'GPIO 5', kind: 'relay' },
];
const TEST_OUT_DURATION_MS = 15000;
let _testOut = null;          // { id, dir: 1 | -1, until }
let _testOutTimer = null;
let _testOutPower = 0.5;
function setTestOutPower(v) {
  _testOutPower = Math.max(0.3, Math.min(1, v / 100));
  setText('testOutPowerVal', `${Math.round(_testOutPower * 100)} %`);
  if (_testOut) _sendTestOut();
}
function _testRobotReady() {
  const t = _robotPresenceData;
  const fresh = _robotLastSeenAt && (Date.now() - _robotLastSeenAt) < ROBOT_STALE_MS;
  if (!USE_CLOUD || !t || !fresh) return 'Robot hors ligne';
  if (['moving', 'pumping', 'paused'].includes(t.robotState)) return 'Robot occupé : arrêtez-le d\'abord';
  return null;
}
function _sendTestOut() {
  const o = _testOut;
  const pwm = Math.round(_testOutPower * 200); // échelle ±200 du mode manuel (MAX_PWM du firmware)
  const doc = {
    command: 'manual', timestamp: Date.now(),
    manualLeft:  o?.id === 'm1' ? o.dir * pwm : 0,
    manualRight: o?.id === 'm2' ? o.dir * pwm : 0,
    manualPump:  o?.id === 'pump',
    manualMixer: o?.id === 'mixer',
    manualLift:      o?.id === 'lift'  ? (o.dir > 0 ? 'descend' : 'ascend') : 'stop',
    manualBathyLift: o?.id === 'bathy' ? (o.dir > 0 ? 'descend' : 'ascend') : 'stop',
  };
  window.db.collection('aquabot_commands').doc(_presenceRobotId || getActiveRobotId()).set(doc)
    .catch(e => reportFirestoreError(e, 'Robot command error'));
}
function testOutStart(id, dir) {
  const err = _testRobotReady();
  if (err) { showToast(err, 'error'); return; }
  if (_testOut && _testOut.id === id && _testOut.dir === dir) { testOutStopAll(); return; } // re-clic = arrêt
  _testOut = { id, dir, until: Date.now() + TEST_OUT_DURATION_MS };
  _sendTestOut();
  if (!_testOutTimer) {
    _testOutTimer = setInterval(() => {
      if (!_testOut) return;
      if (Date.now() > _testOut.until) { testOutStopAll(); return; }
      _sendTestOut();
      renderTestOutputs();
    }, MANUAL_SEND_MS);
  }
  renderTestOutputs();
}
function testOutStopAll() {
  const wasActive = !!_testOut;
  _testOut = null;
  if (_testOutTimer) { clearInterval(_testOutTimer); _testOutTimer = null; }
  if (USE_CLOUD && (wasActive || _robotPresenceData?.robotState === 'manual')) {
    _sendTestOut(); // tout à zéro…
    window.db.collection('aquabot_commands').doc(_presenceRobotId || getActiveRobotId())
      .set({ command: 'manual_exit', timestamp: Date.now() + 1 })
      .catch(e => reportFirestoreError(e, 'Robot command error'));
  }
  renderTestOutputs();
}
function renderTestOutputs() {
  const list = document.getElementById('testOutList');
  if (!list) return;
  const err = _testRobotReady();
  const st = document.getElementById('testOutStatus');
  if (st) {
    st.textContent = _testOut ? 'Sortie active' : (err || 'Prêt');
    st.className = 'compass-status ' + (_testOut ? 'ok' : err ? 'off' : 'ok');
  }
  const left = _testOut ? Math.max(0, Math.ceil((_testOut.until - Date.now()) / 1000)) : 0;
  list.innerHTML = TEST_OUTPUTS.map(o => {
    const on = d => _testOut && _testOut.id === o.id && _testOut.dir === d;
    const btn = (d, label) => `<button class="test-out-btn${on(d) ? ' on' : ''}" onclick="testOutStart('${o.id}', ${d})">${on(d) ? `■ ${left} s` : label}</button>`;
    const btns = o.kind === 'relay' ? btn(1, 'Marche') : btn(1, o.a) + btn(-1, o.b);
    return `<div class="test-out-row${_testOut && _testOut.id === o.id ? ' active' : ''}">
      <div class="test-out-name">${o.name}<span>${o.pins}</span></div>
      <div class="test-out-btns">${btns}</div>
    </div>`;
  }).join('');
}

// Boutons du pilotage manuel selon la disposition des moteurs : avance/recule toujours, et
// gauche/droite = pivoter (différentiel) ou se décaler sur le côté (avant/arrière + latéral).
// Valeurs en PWM sur ±200 (MAX_PWM du firmware), comme avant.
function configureManualDpad() {
  const translation = propulsionMode() === 'translation';
  const set = (sel, w, power, label) => {
    const btn = document.querySelector(sel);
    if (!btn) return;
    const u = allocateThrust(w, power).map(v => Math.round(v * 200));
    btn.dataset.ml = u[0]; btn.dataset.mr = u[1];
    if (label) btn.textContent = label;
  };
  set('.manual-dpad-up',   [0, 1, 0],  0.8);
  set('.manual-dpad-down', [0, -1, 0], 0.8);
  set('.manual-dpad-left',  translation ? [-1, 0, 0] : [0, 0, -1], translation ? 0.8 : 0.6, translation ? '◀ Gauche' : '◀ Pivote');
  set('.manual-dpad-right', translation ? [1, 0, 0]  : [0, 0, 1],  translation ? 0.8 : 0.6, translation ? 'Droite ▶' : 'Pivote ▶');
}

function openManualMode() {
  if (!USE_CLOUD || state.robotMode !== 'real') { showToast('Le mode manuel nécessite le mode "Robot réel"', 'error'); return; }
  if (!state.pond) { showToast('Sélectionnez un étang d\'abord', 'error'); return; }
  _manualState = { left: 0, right: 0, pump: false, mixer: false, lift: 'stop', bathyLift: 'stop' };
  configureManualDpad();
  document.getElementById('manualPumpBtn')?.classList.remove('btn-success');
  document.getElementById('manualMixerBtn')?.classList.remove('btn-success');
  const pumpBtn = document.getElementById('manualPumpBtn');
  if (pumpBtn) pumpBtn.textContent = '⭘ Pompe : à l\'arrêt';
  const mixerBtn = document.getElementById('manualMixerBtn');
  if (mixerBtn) mixerBtn.textContent = '⭘ Malaxeur : à l\'arrêt';
  document.getElementById('manualModeOverlay').style.display = 'flex';
  sendManualCommand();
  _manualSendInterval = setInterval(sendManualCommand, MANUAL_SEND_MS);
}

function closeManualMode() {
  if (_manualSendInterval) { clearInterval(_manualSendInterval); _manualSendInterval = null; }
  const overlay = document.getElementById('manualModeOverlay');
  if (overlay) overlay.style.display = 'none';
  sendRobotCommand('manual_exit');
}

function sendManualCommand() {
  sendRobotCommand('manual', {
    manualLeft:      _manualState.left,
    manualRight:     _manualState.right,
    manualPump:      _manualState.pump,
    manualMixer:     _manualState.mixer,
    manualLift:      _manualState.lift,
    manualBathyLift: _manualState.bathyLift,
  });
}

// Déplacement : maintenu (pointerdown/up/leave) — relâcher coupe immédiatement les moteurs
// plutôt que d'attendre le watchdog firmware, pour un ressenti réactif.
function manualPress(btn) {
  _manualState.left  = parseInt(btn.dataset.ml, 10) || 0;
  _manualState.right = parseInt(btn.dataset.mr, 10) || 0;
  sendManualCommand();
}
function manualRelease() {
  _manualState.left = 0;
  _manualState.right = 0;
  sendManualCommand();
}
function manualStopMove() { manualRelease(); }

// Pompe / malaxeur : bascule simple on/off (reste actif jusqu'au prochain clic, contrairement
// au déplacement et aux vérins qui ne sont actifs que maintenus).
function manualToggle(which) {
  if (which === 'pump') {
    _manualState.pump = !_manualState.pump;
    const btn = document.getElementById('manualPumpBtn');
    btn.textContent = _manualState.pump ? '⬤ Pompe : en marche' : '⭘ Pompe : à l\'arrêt';
    btn.classList.toggle('btn-success', _manualState.pump);
  } else if (which === 'mixer') {
    _manualState.mixer = !_manualState.mixer;
    const btn = document.getElementById('manualMixerBtn');
    btn.textContent = _manualState.mixer ? '⬤ Malaxeur : en marche' : '⭘ Malaxeur : à l\'arrêt';
    btn.classList.toggle('btn-success', _manualState.mixer);
  }
  sendManualCommand();
}

// Vérins (portique pompe / sonde bathy) : maintenu, comme le déplacement — pas de capteur de
// position absolue côté firmware (uniquement détection fond/haut par courant en mode auto),
// donc on positionne "à vue" en maintenant descendre/monter jusqu'à la hauteur voulue.
function manualJogPress(which, dir) {
  _manualState[which] = dir;
  sendManualCommand();
}
function manualJogRelease(which) {
  _manualState[which] = 'stop';
  sendManualCommand();
}

// ── Présence du robot (connecté / hors ligne) ──────────────────────────────
// Indépendant du mode (simulation/robot réel) et de l'étang ouvert : montre si LE robot
// physique (identifiant fixe ROBOT_ID) envoie encore de la télémétrie en ce moment, pour que
// l'utilisateur voie l'état réel de la liaison sans avoir à ouvrir le moniteur série.
// En pratique, chaque écriture Firestore depuis l'ESP32 (poignée de main TLS incluse) peut
// prendre plusieurs secondes — un seuil de 3s faisait clignoter connecté/hors ligne en
// permanence alors que la liaison était bien vivante. 12s tolère ces à-coups tout en détectant
// une vraie coupure assez vite.
const ROBOT_STALE_MS = 12000;
const ROBOT_STATE_LABELS = {
  moving:  'en déplacement',
  pumping: 'curage en cours',
  paused:  'en pause',
  stopped: 'à l’arrêt',
  manual:  'mode manuel',
};
let _robotLastSeenAt   = null;
let _robotPresenceData = null;
let _robotWasFresh     = null; // null = pas encore su, pour ne pas alerter dès le premier chargement
let _presenceUnsubscribe = null;
let _presenceRobotId     = null; // robot actuellement suivi par le widget (voir _resubscribeRobotPresence)

function subscribeRobotPresence() {
  _resubscribeRobotPresence();
  // Un onSnapshot ne se redéclenche pas tout seul si le robot arrête d'écrire — ce tick
  // périodique est ce qui fait basculer l'indicateur sur « hors ligne » après coup, et qui
  // détecte la transition pour l'alerte ci-dessous.
  setInterval(updateRobotPresenceUI, 1000);
}

// Reconnecte le widget de présence au robot actif (voir getActiveRobotId) — appelé à l'ouverture
// d'un étang et à chaque (ré)allocation de robot, puisque chaque étang peut désormais avoir son
// propre robot assigné plutôt qu'un identifiant figé (ROBOT_ID) pour toute l'appli.
function _resubscribeRobotPresence() {
  const robotId = getActiveRobotId();
  if (_presenceUnsubscribe && _presenceRobotId === robotId) { updateRobotPresenceUI(); return; }
  if (_presenceUnsubscribe) { _presenceUnsubscribe(); _presenceUnsubscribe = null; }
  _presenceRobotId    = robotId;
  _robotLastSeenAt    = null;
  _robotPresenceData  = null;
  _robotWasFresh       = null;
  updateRobotPresenceUI();
  if (!USE_CLOUD) return;
  _presenceUnsubscribe = window.db.collection('aquabot_telemetry').doc(robotId).onSnapshot(doc => {
    if (doc.exists) {
      _robotLastSeenAt   = Date.now();
      _robotPresenceData = doc.data();
      _recordGpsHistory(_robotPresenceData);
    }
    updateRobotPresenceUI();
  });
}

// ── État GPS/RTK coloré + historique ─────────────────────────────────────────
// Niveau : 0 pas de position (rouge), 1 GPS 3D (orange), 2 RTK flottant (jaune), 3 RTK fixé (vert).
const GPS_LEVELS = [
  { label: 'Pas de position', cls: 'gps-lvl-0' },
  { label: 'GPS 3D',          cls: 'gps-lvl-1' },
  { label: 'RTK flottant',    cls: 'gps-lvl-2' },
  { label: 'RTK fixé',        cls: 'gps-lvl-3' },
];
function gpsLevel(t) {
  if (!t || !t.gpsDetected) return 0;
  if (t.carrierType === 2) return 3;
  if (t.carrierType === 1) return 2;
  return t.fixType >= 3 ? 1 : 0;
}

// Un échantillon toutes les 3 s sur 10 min, pour voir si la précision converge ou oscille.
const GPS_HISTORY_MS = 10 * 60 * 1000;
const GPS_HISTORY_STEP_MS = 3000;
let _gpsHistory = [];
function _recordGpsHistory(t) {
  const now = Date.now();
  const last = _gpsHistory[_gpsHistory.length - 1];
  if (last && now - last.ts < GPS_HISTORY_STEP_MS) return;
  _gpsHistory.push({ ts: now, level: gpsLevel(t), acc: t.accuracy });
  while (_gpsHistory.length && now - _gpsHistory[0].ts > GPS_HISTORY_MS) _gpsHistory.shift();
}

// Barres de l'historique : couleur = niveau, hauteur = précision (échelle log, de ±10 m en bas à
// ±1 cm en haut — plus haut = plus précis).
function _gpsHistorySVG() {
  const W = 200, H = 26, n = GPS_HISTORY_MS / GPS_HISTORY_STEP_MS, bw = W / n;
  const bars = _gpsHistory.map((s, i) => {
    const ok = s.level > 0 && Number.isFinite(s.acc) && s.acc > 0;
    const frac = ok ? Math.max(0, Math.min(1, 1 - (Math.log10(s.acc) + 2) / 3)) : 0;
    const h = 3 + frac * (H - 3);
    return `<rect class="${GPS_LEVELS[s.level].cls}" x="${(i * bw).toFixed(2)}" y="${(H - h).toFixed(1)}" width="${Math.max(bw - 0.3, 0.6).toFixed(2)}" height="${h.toFixed(1)}"/>`;
  }).join('');
  return `<svg class="gps-history" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Précision GPS sur les 10 dernières minutes">${bars}</svg>`;
}

function gpsStatusHTML(t) {
  const level = gpsLevel(t);
  const lv = GPS_LEVELS[level];
  const acc = level > 0 ? formatGpsAccuracy(t.accuracy) : null;
  const sats = Number.isFinite(t.satellites) ? `${t.satellites} sat.` : '';
  // GPS détecté mais plus aucune position reçue (firmware récent : gpsPvtAge, -1 = jamais) :
  // liaison I2C bloquée, le robot relance le GPS tout seul (voir gpsWatchdog côté firmware).
  const silent = t.gpsDetected && Number.isFinite(t.gpsPvtAge) && (t.gpsPvtAge < 0 || t.gpsPvtAge > 5);
  const head = !t.gpsDetected ? 'GPS non détecté' : silent ? 'GPS muet' : lv.label;
  // Libellés courts (widget étroit) ; le nom complet est dans l'infobulle.
  const steps = [
    { label: 'Position', title: 'Position GPS (3D)',      done: level >= 1 },
    { label: 'Correct.', title: 'Corrections RTK reçues', done: !!t.ntripOk },
    { label: 'Flottant', title: 'RTK flottant',           done: level >= 2 },
    { label: 'Fixé',     title: 'RTK fixé (centimètre)',  done: level >= 3 },
  ];
  let hint;
  if (!t.gpsDetected)       hint = 'Vérifier le câblage de la carte GPS' + (t.gpsReinits ? ` — nouvel essai automatique (n° ${t.gpsReinits})` : '');
  else if (silent)          hint = `Le GPS ne transmet plus sa position (${t.gpsPvtAge < 0 ? 'rien reçu depuis le démarrage' : `depuis ${t.gpsPvtAge} s`}) — relance automatique${t.gpsReinits ? ` n° ${t.gpsReinits}` : ''}${t.gpsPolling ? ', mode interrogation' : ''}`;
  else if (level === 0)     hint = 'Antenne dehors, ciel dégagé — la position arrive en 1 à 5 min';
  else if (level === 3)     hint = 'Précision centimétrique';
  else if (!t.ntripOk)      hint = 'En attente des corrections RTK';
  else if (level === 1)     hint = 'Corrections reçues — passage en RTK avec un ciel bien dégagé';
  else                      hint = 'Presque — se verrouille en RTK fixé avec un ciel bien dégagé';
  return `<div class="gps-status ${lv.cls}">
    <div class="gps-status-head">
      <span class="gps-status-badge">${head}</span>
      <span class="gps-status-meta">${[acc, sats].filter(Boolean).join(' · ')}</span>
    </div>
    <div class="gps-steps">${steps.map(s => `<span class="gps-step${s.done ? ' done' : ''}" title="${s.title}">${s.label}</span>`).join('')}</div>
    ${_gpsHistorySVG()}
    <div class="gps-history-legend"><span>−10 min</span><span>plus haut = plus précis</span><span>maintenant</span></div>
    <div class="gps-status-hint">${hint}</div>
  </div>`;
}

function updateRobotPresenceUI() {
  const fresh = _robotLastSeenAt && (Date.now() - _robotLastSeenAt) < ROBOT_STALE_MS;
  const t = _robotPresenceData;
  const dotClass = !_robotLastSeenAt ? 'robot-presence-unknown' :
                   fresh             ? 'robot-presence-online'  :
                                       'robot-presence-offline';

  // Alerte si la liaison tombe pendant qu'un travail était en cours — c'est le cas qui compte
  // vraiment (un robot à l'arrêt qui se déconnecte n'a rien d'urgent).
  if (_robotWasFresh === true && !fresh && (t?.robotState === 'moving' || t?.robotState === 'pumping')) {
    showToast('⚠ Le robot a perdu la liaison pendant un curage en cours', 'error');
  }
  _robotWasFresh = fresh;

  // Nom du robot suivi (liste des robots, onglet Robot) plutôt qu'un « Robot » générique.
  const robotName = state.robots.find(r => r.id === _presenceRobotId)?.name || 'Robot';
  let longLabel;
  if (!_robotLastSeenAt) {
    longLabel = `${robotName} : non détecté`;
  } else if (fresh) {
    const onOtherPond = t?.pondId && state.pond && t.pondId !== state.pond.id;
    longLabel = onOtherPond ? `${robotName} connecté (autre étang)` : `${robotName} connecté`;
  } else {
    const secs = Math.round((Date.now() - _robotLastSeenAt) / 1000);
    longLabel = `${robotName} hors ligne (vu il y a ${secs}s)`;
  }

  // Pastille repliée dans le popover Mode + widget flottant toujours visible sur la carte
  // (voir robotStatusWidget dans index.html) — les deux affichent le même niveau de détail.
  for (const [dotId, labelId, detailsId] of [
    ['robotPresenceDot', 'robotPresenceLabel', 'robotPresenceDetails'],
    ['dashRobotDot',     'dashRobotLabel',     'dashRobotDetails'],
  ]) {
    const dot = document.getElementById(dotId), label = document.getElementById(labelId);
    const details = document.getElementById(detailsId);
    if (dot)     dot.className = 'robot-presence-dot ' + dotClass;
    if (label)   label.textContent = longLabel;
    if (details) details.innerHTML = (fresh && t) ? robotPresenceDetailsHTML(t) : '';
  }

  _updateRobotRealGhostMarker(fresh, t);
  _updateCompassCard(fresh, t, robotName);
  if (!_testOut) renderTestOutputs();
}

// ── Boussole détaillée (onglet Robot) ────────────────────────────────────────
// Rose fixe (Nord en haut, comme la carte) et silhouette du robot qui tourne selon le cap reçu
// en télémétrie. Rafraîchie par updateRobotPresenceUI (chaque message + tick d'1 s).
const COMPASS_POINTS_16 = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSO','SO','OSO','O','ONO','NO','NNO'];
// Même découpage (16 directions) pour l'abréviation et le nom complet : « ESE · Est » mélangeait
// 16 et 8 directions et prêtait à confusion.
const COMPASS_NAMES_16  = ['Nord','Nord-Nord-Est','Nord-Est','Est-Nord-Est','Est','Est-Sud-Est','Sud-Est','Sud-Sud-Est',
                           'Sud','Sud-Sud-Ouest','Sud-Ouest','Ouest-Sud-Ouest','Ouest','Ouest-Nord-Ouest','Nord-Ouest','Nord-Nord-Ouest'];
function compassPointLabel(deg) {
  const d = ((deg % 360) + 360) % 360;
  const i = Math.round(d / 22.5) % 16;
  return { short: COMPASS_POINTS_16[i], long: COMPASS_NAMES_16[i] };
}

let _compassRoseBuilt = false;
function _buildCompassRose() {
  const svg = document.getElementById('compassRose');
  if (!svg || _compassRoseBuilt) return;
  const C = 120, R = 110;
  const pt = (deg, r) => {
    const a = (deg - 90) * Math.PI / 180;
    return [(C + r * Math.cos(a)).toFixed(2), (C + r * Math.sin(a)).toFixed(2)];
  };
  let out = `<circle cx="${C}" cy="${C}" r="${R}" class="compass-ring"/>`;
  out += `<circle cx="${C}" cy="${C}" r="${R - 34}" class="compass-inner"/>`;
  for (let d = 0; d < 360; d += 5) {
    const len = d % 30 === 0 ? 12 : d % 10 === 0 ? 8 : 4;
    const [x1, y1] = pt(d, R - 1), [x2, y2] = pt(d, R - 1 - len);
    out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="compass-tick${d % 30 === 0 ? ' major' : ''}"/>`;
  }
  // Degrés tous les 30° (sauf sur les points cardinaux, déjà marqués par leur lettre)
  for (let d = 30; d < 360; d += 30) {
    if (d % 90 === 0) continue;
    const [x, y] = pt(d, R - 22);
    out += `<text x="${x}" y="${y}" class="compass-num">${d}</text>`;
  }
  for (const [d, l] of [[0,'N'],[90,'E'],[180,'S'],[270,'O']]) {
    const [x, y] = pt(d, R - 24);
    out += `<text x="${x}" y="${y}" class="compass-card${d === 0 ? ' north' : ''}">${l}</text>`;
  }
  for (const [d, l] of [[45,'NE'],[135,'SE'],[225,'SO'],[315,'NO']]) {
    const [x, y] = pt(d, R - 46);
    out += `<text x="${x}" y="${y}" class="compass-inter">${l}</text>`;
  }
  svg.innerHTML = out;
  _compassRoseBuilt = true;
}

// Angle cumulé (pas ramené à 0–360) pour que l'animation passe par le plus court chemin :
// de 358° à 2°, la silhouette tourne de 4°, pas d'un tour complet à l'envers.
let _compassAngle = null;
function _updateCompassCard(fresh, t, robotName) {
  const card = document.querySelector('.robot-compass-card');
  if (!card) return;
  _buildCompassRose();
  setText('compassRobotName', robotName || '');
  const status = document.getElementById('compassStatus');
  const heading = Number(t?.heading);
  const hasHeading = !!t && Number.isFinite(heading);
  card.classList.toggle('stale', !fresh || !hasHeading);

  let statusText, statusCls;
  if (!t)                          { statusText = 'Robot non détecté';  statusCls = 'off'; }
  else if (!fresh)                 { statusText = 'Robot hors ligne';   statusCls = 'off'; }
  else if (t.compassReady === false) { statusText = 'Boussole absente'; statusCls = 'ko'; }
  else                             { statusText = 'Temps réel';         statusCls = 'ok'; }
  if (status) { status.textContent = statusText; status.className = 'compass-status ' + statusCls; }

  if (!hasHeading) {
    setText('compassDeg', '—'); setText('compassDir', '—');
    setText('compassMeta', t ? 'Cap non reçu' : 'En attente du robot');
    return;
  }
  const h = ((heading % 360) + 360) % 360;
  const lbl = compassPointLabel(h);
  setText('compassDeg', String(Math.round(h) % 360));
  setText('compassDir', `${lbl.short} · ${lbl.long}`);

  let meta;
  if (!fresh) {
    const secs = Math.round((Date.now() - _robotLastSeenAt) / 1000);
    meta = `Dernier cap connu (il y a ${secs} s)`;
  } else if (t.compassReady === false) {
    meta = 'Pas de boussole détectée : cap GPS, seulement quand le robot avance';
  } else {
    meta = 'Mesuré par la boussole';
  }
  if (Number.isFinite(t.compassField) && t.compassField > 0 && t.compassCal !== 'running') {
    const f = t.compassField;
    // Composante horizontale du champ terrestre ≈ 20 µT en France : très loin de ça, la
    // boussole est perturbée (métal, aimant, moteur) ou pas encore étalonnée.
    meta += ` · champ ${Math.round(f)} µT${(f < 10 || f > 40) ? ' (perturbé)' : ''}`;
  }
  setText('compassMeta', meta);
  const actions = document.getElementById('compassActions');
  if (actions) {
    const html = fresh ? compassCalControlsHTML(t) : '';
    if (actions.innerHTML !== html) actions.innerHTML = html;
  }

  if (_compassAngle === null) _compassAngle = h;
  else _compassAngle += ((h - _compassAngle) % 360 + 540) % 360 - 180;
  const boat = document.getElementById('compassBoat');
  if (boat) boat.style.transform = `rotate(${_compassAngle.toFixed(1)}deg)`;
}

// Position GPS réelle du robot, toujours visible sur la carte dès qu'il a un fix : en simulation,
// avant toute allocation (robot pas encore rattaché à un étang), ou quand un autre étang est
// ouvert. Seule exception : en mode Robot réel sur l'étang où il travaille, le marqueur robot
// habituel (_rebuildDynamicLayersDash) est déjà à cette position — pas de doublon.
let _robotRealGhostMarker = null;
function _updateRobotRealGhostMarker(fresh, t) {
  if (typeof _leafletMapDash === 'undefined' || !_leafletMapDash) return;
  const hasFix = fresh && t && Number.isFinite(t.lat) && Number.isFinite(t.lng) && (t.lat || t.lng);
  const shownByMainMarker = state.robotMode === 'real' && state.pond && t?.pondId === state.pond.id;
  const show = hasFix && !shownByMainMarker;
  if (_robotRealGhostMarker) { try { _leafletMapDash.removeLayer(_robotRealGhostMarker); } catch {} _robotRealGhostMarker = null; }
  if (!show) return;
  // Petit triangle autour du marqueur, tourné selon le cap : on voit où pointe l'avant du robot.
  const hdg = Number(t.heading);
  const pointer = Number.isFinite(hdg)
    ? `<div class="robot-ghost-heading" style="transform:rotate(${hdg.toFixed(1)}deg)"></div>` : '';
  const icon = L.divIcon({
    html: `<div class="robot-ghost-marker" title="Position réelle du robot">${pointer}🤖</div>`,
    className: '', iconSize: [26, 26], iconAnchor: [13, 13],
  });
  _robotRealGhostMarker = L.marker([t.lat, t.lng], { icon, zIndexOffset: 980 }).addTo(_leafletMapDash);
}

// Précision GPS lisible : cm en-dessous d'1m (cas RTK — quelques cm à quelques dizaines de cm),
// m au-delà (cas fix flottant/dégradé ou position de secours WiFi, qui peut être à plusieurs
// dizaines de mètres — "±4200 cm" serait illisible là où "±42 m" se lit d'un coup d'œil).
function formatGpsAccuracy(m) {
  if (m === undefined || m === null || !Number.isFinite(m)) return null;
  return m < 1 ? `±${Math.round(m * 100)} cm` : `±${m.toFixed(1)} m`;
}

// Texte venant de l'extérieur (nom d'étang saisi, nom du WiFi du robot) inséré dans du HTML.
function escapeHTML(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Qualité du signal WiFi en barres, plus parlant que des dBm.
function _wifiQuality(rssi) {
  if (!Number.isFinite(rssi)) return null;
  if (rssi >= -60) return { bars: 4, label: 'excellent' };
  if (rssi >= -70) return { bars: 3, label: 'bon' };
  if (rssi >= -80) return { bars: 2, label: 'faible' };
  return { bars: 1, label: 'très faible' };
}

function _rpRow(label, value) {
  return `<div class="rp-row"><span class="rp-lbl">${label}</span><span class="rp-val">${value}</span></div>`;
}

// Panneau Robot : état en pastille, bloc GPS/RTK coloré, puis lignes libellé/valeur — seulement ce
// qui apporte une information (pas de « 0 Wh » ni de « malaxeur à l'arrêt » quand rien ne tourne).
// ── Étalonnage / sens de la boussole ─────────────────────────────────────────
// Commandes envoyées au robot suivi (même document que sendRobotCommand), sans exiger d'étang
// ouvert : l'étalonnage se fait souvent à l'atelier. Voir compassCalStart() côté firmware.
function sendCompassCommand(cmd) {
  if (!USE_CLOUD) { showToast('Disponible uniquement avec le robot réel', 'error'); return; }
  const t = _robotPresenceData;
  const fresh = _robotLastSeenAt && (Date.now() - _robotLastSeenAt) < ROBOT_STALE_MS;
  if (!t || !fresh) { showToast('Robot hors ligne', 'error'); return; }
  if (cmd === 'compass_cal_start' && !t.compassReady) { showToast('Boussole non détectée sur le robot', 'error'); return; }
  if (cmd === 'compass_cal_start' && !['stopped', 'idle', 'done', undefined].includes(t.robotState)) {
    showToast('Arrêtez le robot avant d\'étalonner la boussole', 'error'); return;
  }
  const doc = { command: cmd, timestamp: Date.now() };
  if (state.pond) { doc.pondId = state.pond.id; doc.pondName = state.pond.name || ''; }
  window.db.collection('aquabot_commands').doc(_presenceRobotId || getActiveRobotId()).set(doc)
    .catch(e => reportFirestoreError(e, 'Robot command error'));
  showToast({
    compass_cal_start: 'Étalonnage lancé : faites 2 tours lents, à plat',
    compass_cal_stop:  'Fin de l\'étalonnage demandée',
    compass_invert:    'Sens de la boussole inversé',
  }[cmd] || 'Commande envoyée', 'success');
}

// Boutons + état de l'étalonnage, communs au panneau Robot de la carte et à l'onglet Robot.
function compassCalControlsHTML(t) {
  if (!t || !t.compassReady || t.compassCal === undefined) return '';
  if (t.compassCal === 'running') {
    const pct = Math.max(0, Math.min(100, t.compassCalPct || 0));
    return `<div class="cc-run">
      <div class="cc-run-txt">Tournez lentement, à plat… <b>${pct} %</b></div>
      <div class="cc-bar"><i style="width:${pct}%"></i></div>
      <button class="cc-btn" onclick="sendCompassCommand('compass_cal_stop')">Terminer</button>
    </div>`;
  }
  let status;
  if (t.compassCal === 'failed')    status = '<span class="cc-chip ko">Étalonnage raté : tour incomplet</span>';
  else if (t.compassCalibrated)     status = '<span class="cc-chip ok">Étalonnée</span>';
  else                              status = '<span class="cc-chip warn">Pas étalonnée</span>';
  return `<div class="cc-row">
    ${status}
    <span class="cc-actions">
      <button class="cc-btn" onclick="sendCompassCommand('compass_cal_start')" title="2 tours lents à plat pour corriger les perturbations du métal proche">Étalonner</button>
      <button class="cc-btn cc-btn-ghost" onclick="sendCompassCommand('compass_invert')" title="Si le cap tourne dans le mauvais sens">⇄ Sens</button>
    </span>
  </div>`;
}

// Boussole compacte du panneau Robot de la carte : petite rose (Nord en haut, comme la carte),
// silhouette du robot tournée selon le cap, et le cap en degrés + direction en clair.
function compassMiniHTML(t) {
  const h = Number(t?.heading);
  if (!t || !Number.isFinite(h) || (!t.compassReady && !h)) {
    return t?.compassReady === false
      ? '<div class="rp-compass rp-compass-off"><span class="rp-muted">Boussole non détectée</span></div>' : '';
  }
  const hd = ((h % 360) + 360) % 360;
  const lbl = compassPointLabel(hd);
  let ticks = '';
  for (let d = 0; d < 360; d += 30) {
    const a = (d - 90) * Math.PI / 180, r1 = d % 90 === 0 ? 40 : 43, r2 = 47;
    ticks += `<line x1="${(50 + r1 * Math.cos(a)).toFixed(1)}" y1="${(50 + r1 * Math.sin(a)).toFixed(1)}" x2="${(50 + r2 * Math.cos(a)).toFixed(1)}" y2="${(50 + r2 * Math.sin(a)).toFixed(1)}"/>`;
  }
  return `<div class="rp-compass" title="Cap de l'avant du robot (0° = Nord)">
    <svg class="rp-compass-dial" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="48" class="rpc-ring"/>
      <g class="rpc-ticks">${ticks}</g>
      <text x="50" y="16" class="rpc-n">N</text><text x="85" y="51" class="rpc-l">E</text>
      <text x="50" y="86" class="rpc-l">S</text><text x="15" y="51" class="rpc-l">O</text>
      <g transform="rotate(${hd.toFixed(1)} 50 50)">
        <path d="M50 24 C56 30 58 38 58 46 L58 70 Q58 75 53 75 L47 75 Q42 75 42 70 L42 46 C42 38 44 30 50 24 Z" class="rpc-hull"/>
      </g>
    </svg>
    <div class="rp-compass-txt">
      <div class="rp-compass-deg">${Math.round(hd) % 360}°</div>
      <div class="rp-compass-dir">${lbl.short} · ${lbl.long}</div>
      ${t.compassReady === false ? '<div class="rp-sub">cap GPS (pas de boussole)</div>' : ''}
    </div>
  </div>${compassCalControlsHTML(t)}`;
}

function robotPresenceDetailsHTML(t) {
  const pond = t.pondId ? state.ponds.find(p => p.id === t.pondId) : null;
  const working = ['moving', 'pumping', 'paused'].includes(t.robotState);
  const stateLabel = ROBOT_STATE_LABELS[t.robotState] || t.robotState || '—';
  let html = `<div class="rp-state">
    <span class="rp-chip rp-chip-${escapeHTML(t.robotState || 'stopped')}">${escapeHTML(stateLabel.charAt(0).toUpperCase() + stateLabel.slice(1))}</span>
    ${pond ? `<span class="rp-pond" title="Étang alloué">${escapeHTML(pond.name)}</span>` : ''}
  </div>`;
  if (t.hoseAlarm) {
    html += '<div class="rp-alert">Tuyau trop vrillé : robot en pause. Dévrillez le tuyau puis « Reprendre » (1 min pour repartir).</div>';
  }
  if (t.targetsSource === 'uniform' && working) {
    html += '<div class="rp-alert">Cibles par case non reçues — profondeur uniforme des paramètres utilisée</div>';
  }
  html += gpsStatusHTML(t);
  html += compassMiniHTML(t);

  const rows = [];
  if (working && t.currentCellIdx) rows.push(_rpRow('Case', `n° ${t.currentCellIdx}`));
  if (t.volumePumped > 0) rows.push(_rpRow('Pompé', `${Math.round(t.volumePumped)} L`));
  if (t.energyWh > 0)     rows.push(_rpRow('Énergie', `${Math.round(t.energyWh)} Wh`));
  if (t.mixerOn)          rows.push(_rpRow('Malaxeur', 'en marche'));

  // Niveau d'eau mesuré par l'altitude RTK (voir updateWaterLevel() dans le firmware), et sa
  // variation depuis le relevé bathymétrique qui sert de référence aux profondeurs de la pompe.
  if (t.waterLevelOk && Number.isFinite(t.waterSurfaceAlt)) {
    let v = `${t.waterSurfaceAlt.toFixed(2)} m`;
    if (t.waterAltRef) {
      const d = Math.round((t.waterSurfaceAlt - t.waterAltRef) * 100);
      v += ` <span class="rp-sub">${d >= 0 ? '+' : ''}${d} cm vs relevé</span>`;
    }
    rows.push(_rpRow('Niveau d\'eau', v));
  } else if (t.gpsDetected) {
    rows.push(_rpRow('Niveau d\'eau', '<span class="rp-muted">attend le RTK fixé</span>'));
  }

  // Rotation du robot par rapport au tuyau (voir hoseSteer côté firmware) : 0° = sortie du tuyau
  // tournée vers l'ancre sur la berge ; le signe dit dans quel sens le tuyau se vrille.
  if (Number.isFinite(t.hoseTwist)) {
    const tw = Math.round(t.hoseTwist);
    const max = Number.isFinite(t.hoseTwistMax) ? t.hoseTwistMax : hoseTwistMaxParam();
    const over = Math.abs(tw) > max;
    let v = `${tw > 0 ? '+' : ''}${tw}°`;
    v += over ? ' <span class="rp-warn">trop vrillé</span>' : ` <span class="rp-sub">max ±${Math.round(max)}°</span>`;
    if (t.hoseReverse && working) v += ' <span class="rp-sub rp-block">recule pour ménager le tuyau</span>';
    rows.push(_rpRow('Tuyau', v));
  }

  if (t.ntripBase) {
    const km = t.ntripBaseKm > 0 ? ` · ${t.ntripBaseKm.toFixed(1).replace('.', ',')} km` : '';
    // Au-delà de ~35 km de la base, le RTK centimétrique n'est plus garanti.
    const far = t.ntripBaseKm > 35 ? ' <span class="rp-warn">trop loin</span>' : '';
    const nearby = (Number.isFinite(t.ntripBasesNearby) && t.ntripBaseKm > 0)
      ? `<span class="rp-sub rp-block">${t.ntripBasesNearby} base${t.ntripBasesNearby > 1 ? 's' : ''} à moins de 35 km</span>` : '';
    rows.push(_rpRow('Base RTK', `${escapeHTML(t.ntripBase)}${km}${far}${nearby}`));
  }

  // Diagnostic matériel — uniquement ce que le firmware peut réellement vérifier (une poignée de
  // main I2C) : les moteurs n'ont pas de capteur de retour, on ne peut pas dire s'ils sont branchés.
  const sensors = [];
  if (t.gpsDetected !== undefined)  sensors.push(`<span class="rp-sensor ${t.gpsDetected ? 'ok' : 'ko'}">GPS</span>`);
  if (t.compassReady !== undefined) sensors.push(`<span class="rp-sensor ${t.compassReady ? 'ok' : 'ko'}">Boussole</span>`);
  if (sensors.length) rows.push(_rpRow('Capteurs', sensors.join('')));

  if (t.wifiSsid) {
    const q = _wifiQuality(t.wifiRssi);
    const bars = q ? `<span class="wifi-bars" title="Signal ${q.label} (${t.wifiRssi} dBm)">${[1, 2, 3, 4].map(i => `<i class="${i <= q.bars ? 'on' : ''}"></i>`).join('')}</span>` : '';
    rows.push(_rpRow('Réseau', `${bars}<span title="${t.wifiIp ? 'IP ' + escapeHTML(t.wifiIp) : ''}">${escapeHTML(t.wifiSsid)}</span>`));
  }
  if (Number.isFinite(t.lat) && Number.isFinite(t.lng) && (t.lat || t.lng)) {
    rows.push(_rpRow('Position', `<span class="rp-coord">${t.lat.toFixed(6)}, ${t.lng.toFixed(6)}</span>`));
  }
  return html + `<div class="rp-rows">${rows.join('')}</div>`;
}

// Écouter la télémétrie GPS du robot en temps réel
function subscribeRobotTelemetry(pondId) {
  if (_telemetryUnsubscribe) { _telemetryUnsubscribe(); _telemetryUnsubscribe = null; }
  if (!USE_CLOUD) return;
  _telemetryUnsubscribe = window.db.collection('aquabot_telemetry').doc(getActiveRobotId())
    .onSnapshot(doc => {
      if (!doc.exists) return;
      const t = doc.data();
      // Le robot (unique) peut travailler sur un autre étang que celui actuellement ouvert
      // dans cet onglet — on ignore alors sa télémétrie pour ne pas mélanger les données.
      if (t.pondId && t.pondId !== pondId) return;

      // Position recalculée ici depuis lat/lng (même formule que le firmware) plutôt que les x/y
      // envoyés par le robot : ceux-ci restent à 0 tant que le robot n'a pas reçu l'origine de
      // l'étang (après un redémarrage, avant toute commande), et le marqueur restait bloqué au
      // coin de l'étang. Sans fix, repli sur x/y — jamais de NaN (voir finiteOr).
      const hasFix = Number.isFinite(t.lat) && Number.isFinite(t.lng) && (t.lat || t.lng);
      if (hasFix && isValidOrigin(state.pond?.origin)) {
        const m = latLngToMeters(t.lat, t.lng, state.pond.origin.lat, state.pond.origin.lng);
        state.robot.x = m.x;
        state.robot.y = m.y;
      } else {
        state.robot.x = finiteOr(t.x, state.robot.x);
        state.robot.y = finiteOr(t.y, state.robot.y);
      }
      state.robot.state     = t.robotState ?? 'stopped';
      state.robot.pumpState = t.pumpState  ?? 'idle';
      state.robot.pumpDepth = t.pumpDepth  ?? 0;
      state.robot.pumpTimer = t.pumpTimer  ?? 0;
      state.robot.energyWh       = t.energyWh      ?? state.robot.energyWh;
      state.robot.volumePumped  = t.volumePumped  ?? state.robot.volumePumped;
      state.robot.miniCyclesDone = t.miniCyclesDone ?? 0;
      state.robot.currentCellIdx = t.currentCellIdx ?? 0;
      state.robot.heading   = t.heading ?? state.robot.heading;
      // motor0/motor1 = gauche/droite (différentiel) ; motor2/motor3 toujours à 0 côté firmware
      // (anciens emplacements des propulseurs 3/4, non utilisés depuis le passage à 2 moteurs).
      state.robot.motors    = [t.motor0, t.motor1].map(v => v ?? 0);

      // Statut GPS
      setText('gpsFixLabel',   t.fixLabel  || '—');
      setText('gpsAccuracy',   formatGpsAccuracy(t.accuracy) || '—');

      // Cases complétées depuis le robot
      if (t.currentCellIdx > 0 && state.plannedPath.length) {
        for (let i = 0; i < Math.min(t.currentCellIdx, state.plannedPath.length); i++) {
          const idx = state.plannedPath[i];
          if (state.cells[idx]) state.cells[idx].completed = true;
        }
        state.robot.completedCells = t.currentCellIdx;
      }

      // Relevé bathymétrique réel en cours (voir startRealBathySurvey) — suivi par télémétrie
      // plutôt que par le minuteur local utilisé en simulation. Jamais vérifié sur la sonde
      // réelle (pas encore câblée) — en particulier le calage exact entre bathyCellIdx et
      // l'arrivée de la lecture water/mud associée, à confirmer au premier essai matériel.
      if (state.bathy.running && state.bathy.real) {
        const b = state.bathy;
        if (t.bathyCellIdx > b.currentStep && b.order.length) {
          for (let i = b.currentStep; i < Math.min(t.bathyCellIdx, b.order.length); i++) {
            b.pendingReadings[b.order[i]] = {
              water: t.bathyWaterDepth ?? 0, mud: t.bathyMudDepth ?? 0,
              ...(t.bathyHasAlt && Number.isFinite(t.bathyBottomAlt) ? { bottomAlt: t.bathyBottomAlt } : {}),
            };
          }
          b.currentStep = t.bathyCellIdx;
          b.markerIdx    = b.order[Math.min(b.currentStep, b.order.length - 1)];
          const pct = Math.round((b.currentStep / b.order.length) * 100);
          setText('bathyScanPct', pct + '%');
          setText('bathyScanCellLabel', `Case ${b.currentStep}/${b.order.length}`);
          const bar = document.getElementById('bathyScanBar'); if (bar) bar.style.width = pct + '%';
          renderBathyCanvas();
          updateBathyLegend();
          _updateBathyScanMarker();
        }
        if (t.bathyState === 'done') finishBathySurvey();
      }

      // LED selon état robot réel
      if (t.simRunning)              setLED('green',  'En travail');
      else if (t.robotState === 'paused') setLED('yellow', 'En pause');
      else                            setLED('blue',   'Robot réel');

      updateButtonStates();
      renderAllPondCanvases();
      renderSectionCanvas();
      updateUI();
    }, e => reportFirestoreError(e, 'Telemetry listener'));
}

// Rebuild a full local pond object from a Firestore document
function pondFromFirestore(data) {
  const cells = generateGrid(data.polygon);
  const completedSet = new Set(data.work?.completedCells || []);
  cells.forEach((c, i) => { c.completed = completedSet.has(i); });
  // Restore live selection state from remote
  const selectedSet = decodeSelection(data.currentSelectedIndices, cells.length);
  // Une case inatteignable ne doit jamais être resélectionnée par une synchronisation distante
  // (ex. sélection encodée par un ancien client sans cette notion de portée du robot).
  if (selectedSet && selectedSet.size > 0) cells.forEach((c, i) => { c.selected = selectedSet.has(i) && c.reachable; });
  return {
    ...data,
    cells,
    lastResetAt: data.lastResetAt || 0,
    bathySurveys: (data.bathySurveys || []).map(s => ({ ...s, readings: decodeBathyReadings(s.readings) })),
    work: data.work || { completedCells: [], volumePumped: 0, elapsedSec: 0, energyWh: 0 },
    selections: (data.selections || []).map(s => {
      const set = decodeSelection(s.selectedIndices, cells.length) || new Set();
      return { ...s, cellStates: cells.map((_, i) => set.has(i)) };
    }),
  };
}

// ============================================================
// CONSTANTS
// ============================================================
const ROBOT_SIZE  = 2.0;
const CELL_SIZE   = 0.4;
const SIM_TICK_MS = 50;
// Intervalle entre deux écritures Firestore de miroir cross-appareils pendant la simulation
// (voir simulationTick). Valeur d'origine (200ms) pour retrouver la fluidité initiale entre
// appareils, maintenant que le plan Blaze facture simplement l'usage au lieu de le bloquer.
const SIM_SAVE_INTERVAL_MS = 200;
const CANVAS_IDS  = ['dashPondCanvas'];

// 2 moteurs montés à l'arrière, pilotage différentiel gauche/droite (v1 du robot — plus de
// montage en X à 4 propulseurs, voir controlThrusters() dans le firmware)
const MOTOR_LABELS = ['Gauche', 'Droite'];

// ============================================================
// CONSOMMATION ÉLECTRIQUE (estimation — pas de télémétrie réelle)
// ============================================================
// Puissances nominales estimées par composant, à pleine charge (W). Pompe : moteur 1800W en
// 220V (secteur/onduleur), valeur communiquée pour le robot réel — les autres restent des
// estimations plausibles (propulseurs ROV compacts). Affichées comme telles dans l'UI, pas
// comme des mesures réelles tant qu'aucun capteur de courant n'est câblé sur le robot physique.
const POWER_SPECS = {
  thrusterMaxW: 420,   // W par moteur à 100 % — Orangemarine 35 lbs ≈ 35 A × 12 V (estimé d'après l'autonomie annoncée)
  pumpW:       1800,   // W pompe d'aspiration, moteur 220V — voir computeInstantPowerBreakdown
  pumpVoltage:  220,   // V — alimentation secteur/onduleur, pas du DC batterie direct
  winchW:        80,   // W moteur de profondeur (descente/remontée du bras de pompage)
  bathyProbeW:   80,   // W moteur de sonde bathymétrique (même type que le moteur de pompe :
                       // portail 12V + crémaillère verticale, actionneur dédié séparé)
  electronicsW:   8,   // W électronique de contrôle (ESP32, capteurs, wifi, LED) — en veille
};

// Répartition de la puissance instantanée par composant (W). La poussée d'un propulseur ne
// consomme pas linéairement avec le %, la puissance suit plutôt le cube de la vitesse pour une
// hélice — on prend un exposant 1.5 comme compromis simple et lisible entre linéaire et cubique.
function computeInstantPowerBreakdown(robot) {
  const thrusterWs = (robot.motors || [0, 0]).map(m => {
    const frac = Math.min(1, Math.abs(m) / 100);
    return POWER_SPECS.thrusterMaxW * Math.pow(frac, 1.5);
  });
  const thrustersTotalW = thrusterWs.reduce((a, b) => a + b, 0);
  // La pompe d'aspiration reste allumée en continu tout au long des mini-cycles d'une même
  // case (descente → pompage → remontée partielle → redescente...) — elle ne s'arrête
  // vraiment qu'entre deux cases (pumpState 'idle'). Des coupures courtes et répétées
  // risqueraient de laisser la vase déjà aspirée refluer dans le tuyau à chaque arrêt.
  const pumpActive  = robot.pumpState !== 'idle';
  const winchActive = robot.pumpState === 'descending' || robot.pumpState === 'ascending' || robot.pumpState === 'partial_ascending';
  const pumpW         = pumpActive  ? POWER_SPECS.pumpW  : 0;
  const winchW         = winchActive ? POWER_SPECS.winchW : 0;
  const electronicsW  = POWER_SPECS.electronicsW; // toujours actif tant que le robot est allumé
  const totalW = thrustersTotalW + pumpW + winchW + electronicsW;
  return { thrusterWs, thrustersTotalW, pumpW, winchW, electronicsW, totalW };
}

/// Estimation théorique de l'énergie nécessaire pour traiter UNE case, à partir du modèle de
// puissance et de la durée de chaque phase du mini-cycle (descente → pompage → remontée
// partielle → redescente... → remontée finale). Ignore le déplacement entre cases (quelques
// secondes de propulseurs à 55W max, négligeable face à la pompe à 1800W pendant tout le
// cycle) — sert de base aux estimations "étang complet" / "zone sélectionnée" de l'onglet
// Énergie, avant même d'avoir une seule case réellement terminée pour mesurer un vrai rythme.
function computeCellCycleEnergyWh() {
  const fullDepth    = params.waterDepth + params.mudDepth;
  const partialDepth = params.waterDepth;
  const nbCycles     = effectiveMiniCycles();
  const idle = pumpState => ({ pumpState, motors: [0, 0] });

  const descentTime       = params.pumpDescentSpeed > 0 ? fullDepth / params.pumpDescentSpeed : 0;
  const pumpingTime        = params.pumpTime;
  const partialAscentTime  = params.pumpAscentSpeed > 0 ? (fullDepth - partialDepth) / params.pumpAscentSpeed : 0;
  const finalAscentTime    = params.pumpAscentSpeed > 0 ? fullDepth / params.pumpAscentSpeed : 0;
  const partialAscents     = Math.max(0, nbCycles - 1);

  const pDescent = computeInstantPowerBreakdown(idle('descending')).totalW;
  const pPumping = computeInstantPowerBreakdown(idle('pumping')).totalW;
  const pPartial = computeInstantPowerBreakdown(idle('partial_ascending')).totalW;
  const pFinal   = computeInstantPowerBreakdown(idle('ascending')).totalW;

  const totalWs = (pDescent * descentTime + pPumping * pumpingTime) * nbCycles
                + pPartial * partialAscentTime * partialAscents
                + pFinal * finalAscentTime;
  return (totalWs / 3600) * passes();
}

// Puissance de pointe (pic simultané max : 2 propulseurs à 100% + pompe + treuil + électronique)
// — c'est la capacité minimale que doit fournir l'alimentation/batterie pour ne jamais être
// sous-dimensionnée, pas la consommation "normale" de fonctionnement.
function computePeakPowerW() {
  return POWER_SPECS.thrusterMaxW * 2 + POWER_SPECS.pumpW + POWER_SPECS.winchW
       + POWER_SPECS.bathyProbeW + POWER_SPECS.electronicsW;
}

// Sauvegarde les réglages localement ET les diffuse en direct à tous les appareils connectés
// (onglet Paramètres, tarif, faisabilité solaire...) — exactement le même principe que l'état
// de simulation : on doit voir la même chose partout, sans avoir à recharger la page.
function persistParams() {
  localStorage.setItem('aquabot_params', JSON.stringify(params));
  if (USE_CLOUD) {
    window.db.collection('aquabot_meta').doc('params').set(params)
      .catch(e => reportFirestoreError(e, 'persistParams'));
  }
}

function updateElecTariff(value) {
  const v = parseFloat(value);
  params.elecTariff = Number.isFinite(v) && v >= 0 ? v : 0;
  persistParams();
  updateEnergyTab();
}

function updateSolarParam(key, value) {
  const v = parseFloat(value);
  if (Number.isFinite(v) && v >= 0) params[key] = v;
  // Une fois modifié à la main, l'ensoleillement n'est plus ré-écrasé par l'estimation météo
  // automatique tant qu'un nouvel étang (nouvelle position) n'est pas chargé.
  if (key === 'solarPeakSunHours') params.solarPeakSunHoursAuto = false;
  persistParams();
  updateEnergyTab();
}

// Cache mémoire (pas persisté) de la dernière estimation météo récupérée, par position —
// évite de refaire l'appel réseau à chaque frame ou à chaque passage sur l'onglet.
let _solarIrradianceCache = null;      // { key, peakSunHours, sampleCount, fetchedAt }
let _solarIrradianceFetching = null;   // clé en cours de récupération, pour ne pas dupliquer l'appel

// Estimation de l'ensoleillement exploitable (heures crête/jour) à partir de vraies données
// météo pour la position exacte de l'étang, autour de la date du jour. Utilise l'API Open-Meteo
// (gratuite, sans clé, sans backend nécessaire) : moyenne du rayonnement solaire journalier
// (shortwave_radiation_sum, MJ/m²) sur une fenêtre de ±15 jours autour d'aujourd'hui, sur les
// 3 dernières années — un « aujourd'hui » sur plusieurs années passées pour lisser la météo du
// jour tout en restant représentatif de la saison et du lieu. 1 kWh/m²/jour = 1 heure crête
// (par définition du "peak sun hour" : irradiance de référence 1000 W/m²).
async function fetchSolarPeakSunHours(lat, lng) {
  const cacheKey = `${lat.toFixed(2)},${lng.toFixed(2)}`;
  if (_solarIrradianceCache?.key === cacheKey) return _solarIrradianceCache;
  if (_solarIrradianceFetching === cacheKey) return null;
  _solarIrradianceFetching = cacheKey;

  try {
    const today = new Date();
    const fmt = (d) => d.toISOString().slice(0, 10);
    const windowDays = 15;
    const requests = [1, 2, 3].map(yearsAgo => {
      const center = new Date(today.getFullYear() - yearsAgo, today.getMonth(), today.getDate());
      const start = new Date(center); start.setDate(start.getDate() - windowDays);
      const end   = new Date(center); end.setDate(end.getDate() + windowDays);
      const url = `https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lng}`
        + `&start_date=${fmt(start)}&end_date=${fmt(end)}&daily=shortwave_radiation_sum&timezone=auto`;
      return fetch(url).then(r => (r.ok ? r.json() : null)).catch(() => null);
    });
    const results = await Promise.all(requests);
    const values = [];
    for (const res of results) {
      const arr = res?.daily?.shortwave_radiation_sum;
      if (Array.isArray(arr)) for (const v of arr) if (typeof v === 'number' && Number.isFinite(v)) values.push(v);
    }
    _solarIrradianceFetching = null;
    if (!values.length) return null;
    const avgMJ = values.reduce((a, b) => a + b, 0) / values.length;
    _solarIrradianceCache = { key: cacheKey, peakSunHours: avgMJ / 3.6, sampleCount: values.length, fetchedAt: Date.now() };
    return _solarIrradianceCache;
  } catch (e) {
    console.warn('fetchSolarPeakSunHours:', e.message);
    _solarIrradianceFetching = null;
    return null;
  }
}

// Déclenche la récupération météo pour l'étang actif (si position GPS connue) et applique le
// résultat à l'ensoleillement exploitable, sauf si l'utilisateur l'a déjà modifié à la main.
function refreshSolarIrradianceForPond() {
  const origin = state.pond?.origin;
  if (!isValidOrigin(origin) || !params.solarPeakSunHoursAuto) return;
  fetchSolarPeakSunHours(origin.lat, origin.lng).then(result => {
    if (result && params.solarPeakSunHoursAuto) {
      params.solarPeakSunHours = result.peakSunHours;
      persistParams();
    }
    // Réaffiche dans tous les cas (y compris échec) pour sortir du message "Récupération…"
    // même si l'appel météo n'a rien donné.
    updateEnergyTab();
  });
}

// Estimation de faisabilité solaire — panneaux + onduleur + batterie nécessaires pour couvrir
// le travail quotidien estimé. Volontairement indépendant de l'état de la simulation (marche
// même sans étang chargé) : c'est un dimensionnement de l'installation, pas une mesure live.
function computeSolarEstimate() {
  // Puissance moyenne pendant le travail actif — la pompe (quasi continue, voir
  // computeInstantPowerBreakdown) domine très largement le total ; treuil et propulseurs
  // n'interviennent que par intermittence, on ne compte qu'une fraction de leur maximum.
  const avgWorkingW = POWER_SPECS.pumpW + POWER_SPECS.electronicsW
    + POWER_SPECS.winchW * 0.4 + POWER_SPECS.thrusterMaxW * 2 * 0.15;

  const hoursPerDay  = params.solarHoursPerDay    || 0;
  const peakSunHours = params.solarPeakSunHours   || 0;
  const sysEff       = (params.solarSystemEffPct  || 0) / 100;

  const dailyEnergyWh = avgWorkingW * hoursPerDay;
  const peakWc = (peakSunHours > 0 && sysEff > 0) ? dailyEnergyWh / peakSunHours / sysEff : 0;
  const panelCount = Math.ceil(peakWc / 400); // panneaux courants ≈ 400 Wc, ≈ 1.9 m² pièce
  const areaM2 = panelCount * 1.9;

  // Démarrage d'un moteur asynchrone : appel de courant transitoire ≈ 3× la puissance
  // nominale — l'onduleur doit encaisser ce pic, pas seulement la puissance de régime.
  const inverterMinW = POWER_SPECS.pumpW * 3;

  // Batterie tampon pour ~1 jour d'autonomie sans soleil direct (nuit/couvert), avec une
  // marge de décharge utile de 60% (raisonnable pour un compromis plomb/lithium générique).
  const batteryKWh = sysEff > 0 ? (dailyEnergyWh / 1000) / 0.6 : 0;

  return { avgWorkingW, dailyEnergyWh, peakWc, panelCount, areaM2, inverterMinW, batteryKWh };
}

const ENERGY_STATE_LABELS = {
  stopped: 'À l\'arrêt — électronique en veille',
  moving:  'En déplacement',
  pumping: 'En pompage',
  paused:  'En pause',
  error:   'Erreur',
};

// Rafraîchit tout l'onglet Énergie. Appelé depuis updateUI() (donc à chaque tick de simulation
// ET à chaque snapshot Firestore reçu par un appareil suiveur) mais se coupe immédiatement si
// l'onglet n'est pas affiché — pas la peine de reconstruire cette liste à chaque frame pour rien.
function updateEnergyTab() {
  if (state.activeTab !== 'energy') return;
  const elTotal = document.getElementById('energyTotalW');
  if (!elTotal) return;

  const robot = state.robot;
  const hasPond = !!state.pond;
  const breakdown = computeInstantPowerBreakdown(robot);

  // Ne pas écraser la saisie en cours si l'utilisateur est en train de modifier le tarif
  const tariffInput = document.getElementById('pElecTariff');
  if (tariffInput && document.activeElement !== tariffInput) tariffInput.value = params.elecTariff;

  elTotal.textContent = hasPond ? Math.round(breakdown.totalW).toLocaleString('fr-FR') : '0';
  setText('energyLiveStatus', hasPond ? (ENERGY_STATE_LABELS[robot.state] || '—') : 'Aucun étang chargé');

  // Répartition par composant
  const rows = [
    ...motorLabels().map((lbl, i) => ({ label: `Moteur ${lbl.toLowerCase()}`, w: breakdown.thrusterWs[i], max: POWER_SPECS.thrusterMaxW })),
    { label: 'Pompe d\'aspiration (220V)', w: breakdown.pumpW,       max: POWER_SPECS.pumpW },
    { label: 'Moteur de profondeur',     w: breakdown.winchW,       max: POWER_SPECS.winchW },
    { label: 'Électronique de contrôle', w: breakdown.electronicsW, max: POWER_SPECS.electronicsW },
  ];
  const listEl = document.getElementById('energyComponentList');
  if (listEl) {
    listEl.innerHTML = rows.map(r => {
      const barPct = r.max > 0 ? Math.min(100, (r.w / r.max) * 100) : 0;
      const sharePct = breakdown.totalW > 0 ? (r.w / breakdown.totalW) * 100 : 0;
      return `
        <div class="energy-comp-row">
          <span class="energy-comp-lbl">${r.label}</span>
          <div class="energy-comp-bar-wrap"><div class="energy-comp-bar" style="width:${barPct.toFixed(0)}%"></div></div>
          <span class="energy-comp-val">${r.w.toFixed(1)} W <span class="energy-comp-pct">(${sharePct.toFixed(0)}%)</span></span>
        </div>`;
    }).join('');
  }

  setText('energyIdleW', `${POWER_SPECS.electronicsW} W`);
  setText('energyPeakW', `${computePeakPowerW()} W`);

  // Partie en cours (depuis l'ouverture de cet étang) — dérivée d'un instantané pris au
  // chargement, pas d'un compteur séparé : fonctionne aussi bien sur un appareil suiveur.
  const sessionWh  = Math.max(0, robot.energyWh - state.sim.sessionEnergyBaselineWh);
  const sessionSec = Math.max(0, robot.elapsedSec - state.sim.sessionElapsedBaselineSec);
  const tariff = params.elecTariff || 0;

  // Débit horaire — puissance moyenne réelle de la partie en cours (énergie/durée), pas la
  // puissance instantanée qui saute sans arrêt selon la phase du cycle en cours.
  const avgW = sessionSec > 0 ? (sessionWh * 3600) / sessionSec : 0;
  setText('energyRateHour', avgW > 0 ? `${avgW.toFixed(0)} Wh` : '—');
  setText('energyRateDay',  avgW > 0 ? `${(avgW * 24 / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} kWh` : '—');

  setText('energySessionWh',   hasPond ? formatEnergyWh(sessionWh) : '—');
  setText('energySessionCost', hasPond ? formatEnergyCost(sessionWh, tariff) : '—');
  setText('energyTotalWh',     hasPond ? formatEnergyWh(robot.energyWh) : '—');
  setText('energyTotalCost',   hasPond ? formatEnergyCost(robot.energyWh, tariff) : '—');

  // Stats — sur le cumul total de l'étang (plus stable qu'une session qui vient de commencer)
  const doneCells  = robot.completedCells || 0;
  const totalCost  = (robot.energyWh / 1000) * tariff;
  setText('energyCostPerCell', doneCells > 0 ? `${(totalCost / doneCells).toFixed(3)} €` : '—');
  const m3Pumped = (robot.volumePumped || 0) / 1000;
  setText('energyPerM3', m3Pumped > 0.001 ? `${(robot.energyWh / m3Pumped).toFixed(0)} Wh/m³` : '—');
  // Répartition instantanée (pas un cumul par composant, qu'on ne suit pas séparément) — donne
  // une idée de "où part l'énergie" pendant que le robot travaille activement.
  setText('energyPumpVsThrust', breakdown.totalW > 0
    ? `Pompe ${(breakdown.pumpW / breakdown.totalW * 100).toFixed(0)}% · Propulsion ${(breakdown.thrustersTotalW / breakdown.totalW * 100).toFixed(0)}%`
    : '—');

  // Estimations — étang complet / zone actuellement sélectionnée, à partir du modèle de
  // puissance théorique (pas d'un rythme mesuré) : utile dès avant le premier coup de pompe.
  const cellWh        = hasPond ? computeCellCycleEnergyWh() : 0;
  const totalCells    = state.cells.filter(c => c.reachable !== false).length;
  const selectedCells = state.cells.filter(c => c.selected).length;
  setText('energyEstPondCells', hasPond ? totalCells.toLocaleString('fr-FR') : '—');
  setText('energyEstPondWh',    hasPond ? formatEnergyWh(cellWh * totalCells) : '—');
  setText('energyEstPondCost',  hasPond ? formatEnergyCost(cellWh * totalCells, tariff) : '—');
  setText('energyEstSelCells',  hasPond ? selectedCells.toLocaleString('fr-FR') : '—');
  setText('energyEstSelWh',     hasPond ? formatEnergyWh(cellWh * selectedCells) : '—');
  setText('energyEstSelCost',   hasPond ? formatEnergyCost(cellWh * selectedCells, tariff) : '—');

  // Panneaux solaires — dimensionnement indépendant de l'état de la simulation
  ['pSolarHours', 'pSolarPeakSun', 'pSolarEff'].forEach((id, i) => {
    const el = document.getElementById(id);
    const key = ['solarHoursPerDay', 'solarPeakSunHours', 'solarSystemEffPct'][i];
    if (el && document.activeElement !== el) el.value = Math.round((params[key] || 0) * 10) / 10;
  });
  const solar = computeSolarEstimate();

  // D'où vient la valeur d'ensoleillement affichée — transparence sur l'origine de la donnée.
  const origin = state.pond?.origin;
  let sunSource;
  if (!params.solarPeakSunHoursAuto) {
    sunSource = 'Valeur personnalisée';
  } else if (!isValidOrigin(origin)) {
    sunSource = 'Étang sans position GPS — valeur générique';
  } else {
    const cacheKey = `${origin.lat.toFixed(2)},${origin.lng.toFixed(2)}`;
    if (_solarIrradianceCache?.key === cacheKey) {
      sunSource = `Météo réelle pour cette position (Open-Meteo, ${_solarIrradianceCache.sampleCount} j sur 3 ans autour d'aujourd'hui)`;
    } else if (_solarIrradianceFetching === cacheKey) {
      sunSource = 'Récupération des données météo…';
    } else {
      sunSource = 'Données météo indisponibles — valeur générique';
    }
  }
  setText('solarSunSource', sunSource);

  setText('solarAvgWorkingW', `${solar.avgWorkingW.toFixed(0)} W`);
  setText('solarDailyKWh', `${(solar.dailyEnergyWh / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} kWh`);
  setText('solarPeakWc', solar.peakWc > 0 ? `${solar.peakWc.toLocaleString('fr-FR', { maximumFractionDigits: 0 })} Wc` : '—');
  setText('solarPanelCount', solar.panelCount > 0
    ? `${solar.panelCount} panneau${solar.panelCount > 1 ? 'x' : ''} ≈400 Wc (≈${solar.areaM2.toFixed(1)} m²)`
    : '—');
  setText('solarInverterW', `≥ ${(solar.inverterMinW / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} kW (pic démarrage moteur)`);
  setText('solarBatteryKWh', solar.batteryKWh > 0 ? `≈ ${solar.batteryKWh.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} kWh utiles (1 jour d'autonomie)` : '—');

  const verdictEl = document.getElementById('solarVerdict');
  if (verdictEl) {
    verdictEl.textContent = solar.panelCount > 0
      ? `Techniquement faisable, mais le dimensionnement est dominé par la pompe 1800W/220V, pas par les panneaux seuls : compter un onduleur costaud (démarrage moteur) et une batterie substantielle pour couvrir les besoins hors ensoleillement direct — un investissement bien plus conséquent que "quelques panneaux".`
      : `Renseignez les heures de travail et l'ensoleillement exploitable ci-dessus pour estimer le dimensionnement.`;
  }
}

function formatEnergyWh(wh) {
  return wh >= 1000 ? `${(wh / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} kWh` : `${wh.toFixed(1)} Wh`;
}
function formatEnergyCost(wh, tariff) {
  return `${((wh / 1000) * tariff).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} €`;
}

// ============================================================
// STATE
// ============================================================
const state = {
  activeTab:  'dashboard',
  robotMode:  'real',         // 'simulation' | 'real' — réel par défaut, la simulation se choisit
  // Liste des robots physiques possédés (voir aquabot_robots) — un seul pour l'instant, mais
  // l'architecture (ROBOT_ID dynamique par étang via getActiveRobotId()) supporte déjà d'en
  // ajouter d'autres sans changement de firmware (chaque robot a juste son propre ROBOT_ID
  // dans son config.h). Rempli par subscribeRobots(), jamais vide après le premier chargement
  // (voir seedDefaultRobotIfEmpty).
  robots: [],
  pond: null,
  ponds: [],
  cells: [],
  plannedPath: [],
  // Vue 3D en direct du tableau de bord — voir renderDash3D(). Partage rotation3D/tilt3D avec
  // l'onglet Bathymétrie (même scène 3D du fond de l'étang), pas de duplication de ces réglages.
  dash3D: { active: false, _lastRenderAt: 0 },
  robot: {
    x: 0, y: 0,
    pumpDepth: 0,
    // idle | descending | pumping | partial_ascending | ascending
    pumpState: 'idle',
    // stopped | moving | pumping | paused | error
    state: 'stopped',
    currentCellIdx: 0,
    completedCells: 0,
    volumePumped: 0,
    energyWh: 0,          // énergie cumulée depuis le dernier RAZ (persistée), voir sessionEnergyWh
    elapsedSec: 0,
    pumpTimer: 0,
    miniCyclesDone: 0,   // mini-cycles completed at current cell
    passNumber: 1,       // for double-pass modes
    heading: 0,          // cap boussole, degrés (0 = Nord)
    motors: [0, 0],      // poussée gauche/droite, % (-100..100)
  },
  sim: {
    running: false, speed: 1, intervalId: null, lastTick: 0, sessionElapsedAtStart: 0, lastSimSave: 0,
    // Rythme de travail (secondes/case) pour l'estimation restant/fin — recalculé
    // seulement quand une case vient de se terminer, voir updateUI().
    paceDoneCount: 0, paceSecPerCell: null,
    // Valeur de robot.energyWh au moment de l'ouverture de cet étang — la « partie en cours »
    // affichée est dérivée (energyWh - sessionEnergyBaselineWh), pas accumulée séparément :
    // ça marche aussi bien sur l'appareil qui pilote que sur un appareil suiveur (qui ne fait
    // jamais tourner simulationTick() localement, seulement robot.energyWh via Firestore).
    sessionEnergyBaselineWh: 0,
    // Même principe pour le temps écoulé, afin de calculer une puissance moyenne sur cette
    // partie (énergie / durée) plutôt que d'extrapoler depuis la puissance instantanée, qui
    // fluctue sans arrêt selon la phase du cycle (déplacement/descente/pompage/remontée).
    sessionElapsedBaselineSec: 0,
    // Repères capturés au départ du CHANTIER en cours (pas de l'ouverture de l'étang, voir
    // startSimulation) — utilisés par le récap de fin de chantier (finishSimulation) pour
    // n'afficher que ce qui vient d'être fait sur ce chantier précis.
    jobVolumeAtStart: 0, jobEnergyAtStart: 0, jobBeforeReadings: null,
  },
  view: { offsetX: 0, offsetY: 0, scale: 10, canvasH: 600, mode: 'view' }, // 'view' (déplacer) par défaut, 'select' à la demande
  drag: { active: false, mode: 'add' }, // for drag-select
  hose: { dragging: false }, // déplacement à la main de l'ancrage du tuyau d'évacuation
  // Relevé bathymétrique — balayage animé de la sélection (comme le curage) qui génère des
  // profondeurs d'eau/vase simulées mais cohérentes par case, voir section BATHYMÉTRIE.
  bathy: {
    running: false, order: [], currentStep: 0, intervalId: null,
    pendingReadings: [], pendingType: null, markerIdx: null,
    // Vue par défaut : 3D / profondeur totale / surface lisse — la plus lisible pour se rendre
    // compte visuellement de l'épaisseur de vase (voir index.html pour les classes/valeurs HTML
    // statiques qui doivent rester synchronisées avec ces valeurs par défaut).
    metric: 'total', mode: '3d', palette: 'classic', rotation3D: 45, show3DMap: true,
    zoom3D: 1, pan3D: { x: 0, y: 0 },
    style3D: 'mesh', tilt3D: 28, // 'columns' | 'mesh' — tilt3D partagé par les deux styles
    selectedSurveyId: null, compareBeforeId: null, compareAfterId: null,
    _lastMin: null, _lastMax: null,
    // Suivi bathymétrique en direct pendant le curage — voir startSimulation()/simulationTick().
    // Actif par défaut (comportement normal du curage : le relevé "en cours" se met à jour case
    // par case et devient le relevé "après travaux" en fin de chantier, voir finishSimulation) —
    // décochable si besoin, mais pas persisté d'une session à l'autre.
    liveDuringWork: true,
    _liveSurveyId: null,
  },
  // Onglet Robot — vue 3D interactive des composants (voir "ROBOT 3D" plus bas). Indépendante
  // de state.bathy : rotation/inclinaison/zoom/pan propres à cette scène, plus la pièce
  // actuellement sélectionnée et l'état ouvert/fermé du boîtier électronique.
  robotView: {
    rotation: 35, tilt: 24, zoom: 1, pan: { x: 0, y: 0 },
    selectedPart: null, boxOpen: false, editMode: false,
    _layout: null, _anim: null, _dragInit: false,
    // Robot dont on regarde le suivi d'achat/BOM dans l'onglet Robot — indépendant du robot
    // réellement alloué à l'étang ouvert (getActiveRobotId()) : on peut consulter la liste de
    // courses d'un robot qu'on n'a pas encore déployé. null => premier robot de la liste.
    selectedRobotId: null,
  },
  // Modifications du modèle 3D faites par l'utilisateur en mode édition (voir "ROBOT ÉDITION" plus
  // bas) : décalage/échelle appliqués aux pièces existantes + pièces personnalisées ajoutées.
  // null tant que l'onglet Robot n'a pas encore été ouvert une première fois (voir
  // initRobotSceneIfNeeded, qui charge depuis localStorage — ces réglages sont propres à cet
  // appareil, pas synchronisés entre appareils).
  robotEdits: null,
};

// ============================================================
// PARAMETERS
// ============================================================
let params = {
  seuilR: 300, seuilD: 280, nbDepas: 1, nbTours: 60, nbToursMax: 500,
  pwmDemR: 300, pwmDemD: 300, pwmMaxR: 1020, pwmMaxD: 500,
  pasNormR: 25, pasNormD: 25, pasRapR: 100, pasRapD: 100,
  pwmManLR: 400, pwmManLD: 400, pwmManRR: 1020, pwmManRD: 1020,
  miniCycles: 3, toursRedesc: 50, freqTrait: 100,
  waterDepth: 2.0, mudDepth: 0.3, pumpTime: 30,
  pumpDescentSpeed: 0.05, pumpAscentSpeed: 0.08,
  pumpFlow: 500, robotSpeed: 0.20, cellSize: 0.4,
  // Hauteur de l'antenne GPS au-dessus de l'eau (m) — sert à afficher des altitudes absolues
  // (niveau d'eau, fond) ; les corrections de profondeur de la pompe n'en dépendent pas, car elle
  // s'annule entre le relevé et le chantier tant qu'elle ne change pas.
  antennaHeight: 0.9,
  // Sortie du tuyau d'évacuation sur le robot, en degrés par rapport à l'avant, sens horaire
  // (180 = arrière, 0 = avant, 90 = droite, 270 = gauche) — voir hoseSteer().
  hoseOutletAngle: 180,
  // Rotation maximale tolérée du robot par rapport à la ligne du tuyau (°, de part et d'autre) :
  // au-delà, il recule ou tourne dans l'autre sens plutôt que de vriller/enrouler le tuyau.
  hoseTwistMax: 120,
  // Disposition des 2 moteurs sur le robot (voir MOTOR_PRESETS, éditable dans le modèle 3D de
  // l'onglet Robot) — envoyée au robot, qui répartit la poussée en conséquence.
  motorLayout: null,
  // Puissance max des moteurs (% du PWM max) : les ponts en H BTS7960 sont justes pour des
  // moteurs de barque 35 lbs (~35 A à fond), on limite pour les premiers essais.
  motorMaxPct: 60,
  workMode: 'mini-cycles',   // standard | mini-cycles | double-pass | intensive
  // Forme du parcours planifié (voir planPath) : 'lines' = balayage en lignes (boustrophedon) ;
  // 'spiral' = anneaux concentriques depuis l'ANCRE du tuyau (berge), vers l'extérieur — respecte
  // la contrainte physique du tuyau (distance à l'ancre toujours croissante, jamais de retour en
  // arrière) ; 'spiral-center' = anneaux concentriques depuis le CENTRE de la sélection, vers
  // l'extérieur — ne suit plus forcément cette contrainte (le centre n'est pas l'ancre), à
  // réserver aux cas où la longueur de tuyau n'est pas le facteur limitant.
  routeType: 'lines',        // lines | spiral | spiral-center
  // Objectif de curage — voir getCellBathyBaseline()/simulationTick : si un relevé bathymétrique
  // existe pour une case, le robot cible désormais sa profondeur RÉELLEMENT mesurée plutôt que la
  // profondeur globale uniforme ci-dessus (waterDepth/mudDepth, qui restent le repli pour les
  // cases sans donnée). 'integral' = retire toute la vase mesurée ; 'partiel' = n'en laisse que
  // curageResidualMud (m) d'épaisseur (ex. curage "à -20cm").
  curageMode: 'integral',    // integral | partiel
  curageResidualMud: 0.05,
  wifiType: 'ap', wifiSSID: 'WETAP-ESP8266',
  wifiPassword: '507317123456789', wifiIP: '192.168.42.1',
  elecTariff: 0.20,   // €/kWh — tarif estimé, modifiable dans l'onglet Énergie
  // Faisabilité solaire (onglet Énergie), modifiables
  solarHoursPerDay:    20,   // h de travail effectif estimées par jour — fonctionnement idéal visé
  solarPeakSunHours:    4,   // h crête exploitables par jour — remplacé par une estimation météo
                             // réelle (position + date de l'étang) dès que possible, voir
                             // fetchSolarPeakSunHours() ; valeur générique tant qu'aucune donnée
                             // n'a encore été récupérée ou si l'étang n'a pas de position GPS.
  solarPeakSunHoursAuto: true, // false dès que l'utilisateur modifie le champ à la main
  solarSystemEffPct:  75,    // % — pertes onduleur/régulateur/câblage/batterie cumulées
};

// ============================================================
// WORK MODES
// ============================================================
const WORK_MODES = {
  standard: {
    label: 'Standard — 1 pompage / case',
    icon: '○',
    color: '#0ea5e9',
    desc: 'Une descente dans la vase, un pompage, case suivante. Rapide, pour couche fine < 15 cm.',
  },
  'mini-cycles': {
    label: 'Mini-cycles — N pompages / case',
    icon: '◎',
    color: '#10b981',
    desc: 'N descentes par case avec remontée partielle entre chaque. Idéal pour vase de 15–40 cm.',
  },
  'double-pass': {
    label: 'Double passage — 2 passes complètes',
    icon: '⟳',
    color: '#f59e0b',
    desc: 'Parcourt toute la sélection deux fois (1 pompage/case/passe). Pour vase épaisse ou résistante > 30 cm.',
  },
  intensive: {
    label: 'Intensif — Mini-cycles × double passage',
    icon: '⚡',
    color: '#ef4444',
    desc: 'Combine mini-cycles et 2 passes complètes. Pour vase compactée ou très épaisse > 50 cm.',
  },
};

// ---- Volume helpers ----
function effectiveMiniCycles() {
  return (params.workMode === 'standard') ? 1 : params.miniCycles;
}
function passes() {
  return (params.workMode === 'double-pass' || params.workMode === 'intensive') ? 2 : 1;
}
function volumePerCell() {
  // Litres pompés par case
  return (params.pumpFlow / 60) * params.pumpTime * effectiveMiniCycles();
}
function totalVolumeForCells(n) { return volumePerCell() * n; }
function mudVolumeForCells(n)   { return n * params.cellSize * params.cellSize * params.mudDepth; } // m³

// ============================================================
// UTILS
// ============================================================
function dist(ax, ay, bx, by) { return Math.sqrt((bx-ax)**2 + (by-ay)**2); }

function latLngToMeters(lat, lng, lat0, lng0) {
  return {
    x: (lng - lng0) * Math.cos((lat0 * Math.PI) / 180) * 111320,
    y: (lat - lat0) * 110540,
  };
}

function pointInPolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    if ((yi > py) !== (yj > py) && px < ((xj-xi)*(py-yi))/(yj-yi)+xi) inside = !inside;
  }
  return inside;
}

function polygonArea(poly) {
  let a = 0;
  for (let i = 0, j = poly.length-1; i < poly.length; j = i++)
    a += (poly[j].x+poly[i].x) * (poly[j].y-poly[i].y);
  return Math.abs(a/2);
}

// Bbox d'un étang — recalculée depuis son polygone si le champ stocké est absent ou
// incomplet (étang enregistré avant l'ajout de ce champ). Ne jamais laisser une bbox
// manquante planter fitPond()/planPath()/les vignettes de la liste des étangs.
function getPondBbox(pond) {
  const b = pond.bbox;
  if (b && b.minX !== undefined && b.maxX !== undefined && b.minY !== undefined && b.maxY !== undefined) return b;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pond.polygon) {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  return { minX, maxX, minY, maxY };
}

// Point le plus proche de (px,py) sur le contour du polygone (la berge) — utilisé pour
// contraindre l'ancre du tuyau à toujours rester physiquement sur le bord de l'étang.
function nearestPointOnPolygon(poly, px, py) {
  let best = null, bestDist = Infinity;
  for (let i = 0; i < poly.length - 1; i++) {
    const a = poly[i], b = poly[i+1];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx*dx + dy*dy;
    let t = len2 > 0 ? ((px-a.x)*dx + (py-a.y)*dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const qx = a.x + t*dx, qy = a.y + t*dy;
    const d = Math.hypot(px-qx, py-qy);
    if (d < bestDist) { bestDist = d; best = { x: qx, y: qy }; }
  }
  return best || { x: px, y: py };
}

// Longueur de tuyau requise pour couvrir tout l'étang (case la plus éloignée), mise en cache
// par updateHoseLengthDisplay() — ne dépend que de l'ancre/des cases, jamais de la position du
// robot, donc pas besoin de la recalculer (coûteux, O(cases)) à chaque frame de rendu.
let _hoseRequiredLenCache = 0;

// Points d'une courbe légèrement sinueuse entre l'ancre (berge) et le robot — un tuyau qui
// flotte ne file jamais droit, il ondule doucement ; l'amplitude retombe à zéro aux deux
// bouts (sin(πt)) pour que la courbe reste toujours accrochée exactement à l'ancre et au robot.
//
// Si targetLen est fourni (longueur physique totale du tuyau déployé — la longueur nécessaire
// pour atteindre la case la plus éloignée), la courbe ondule davantage pour que sa longueur
// réelle approche targetLen même quand le robot est près de l'ancre : un tuyau déjà déroulé sur
// toute sa longueur ne se raccourcit pas quand le robot s'approche du bord, il forme du mou.
function computeHoseCurvePoints(anchor, robot, segments = 24, targetLen = null) {
  const dx = robot.x - anchor.x, dy = robot.y - anchor.y;
  const L  = Math.hypot(dx, dy) || 0.001;
  const ux = dx / L, uy = dy / L;   // direction
  const nx = -uy, ny = ux;          // perpendiculaire

  const slackRatio = targetLen ? Math.max(0, (targetLen - L) / L) : 0;
  const freqScale = 1 + Math.min(slackRatio, 8);
  const segs = slackRatio > 0.15 ? Math.min(Math.round(segments * (1 + Math.min(slackRatio, 8))), 160) : segments;

  const buildPoints = (amp) => {
    const out = [];
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const win  = Math.sin(Math.PI * t);
      const wave = win * (Math.sin(t * 5.3 * freqScale + L * 0.7) * amp + Math.sin(t * 2.1 * freqScale + L * 0.3) * amp * 0.4);
      out.push({ x: anchor.x + dx * t + nx * wave, y: anchor.y + dy * t + ny * wave });
    }
    return out;
  };
  const pointsLen = (pts) => {
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += dist(pts[i-1].x, pts[i-1].y, pts[i].x, pts[i].y);
    return len;
  };

  let amp = Math.min(L * 0.12, 1.5);
  if (slackRatio > 0) {
    // Recherche par dichotomie de l'amplitude d'ondulation qui donne une longueur de courbe
    // ≈ targetLen ; si même l'amplitude plafond n'y suffit pas (mou très important), on s'y
    // tient plutôt que de faire onduler le tuyau de façon irréaliste. Le plafond suit la
    // longueur totale visée (donc l'échelle de l'étang), pas la distance actuelle au robot —
    // c'est justement quand le robot est proche de l'ancre (distance actuelle minime) qu'il
    // faut le plus de mou pour représenter la longueur déployée.
    let ampCap = Math.min(Math.max(targetLen * 0.2, L * 0.9 + 2), 15);
    ampCap = _clampHoseAmpToPolygon(buildPoints, ampCap);
    if (pointsLen(buildPoints(ampCap)) < targetLen) {
      amp = ampCap;
    } else {
      let lo = 0, hi = ampCap;
      for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2;
        if (pointsLen(buildPoints(mid)) < targetLen) lo = mid; else hi = mid;
      }
      amp = (lo + hi) / 2;
    }
  } else {
    amp = _clampHoseAmpToPolygon(buildPoints, amp);
  }
  // Filet de sécurité GARANTI, quelle que soit la forme du contour (y compris un étang tout en
  // longueur légèrement courbe, où même la ligne droite ancre-robot peut ressortir par endroits
  // du polygone — la seule réduction d'amplitude ci-dessus ne suffisait pas dans ce cas, laissant
  // le tuyau déborder sur la berge/un bâtiment voisin, comme signalé) : tout point qui tombe hors
  // de l'étang est ramené sur le bord le plus proche du polygone, jamais laissé hors de l'eau.
  return _clampHosePointsToPolygon(buildPoints(amp));
}

// Réduit l'amplitude d'ondulation par dichotomie jusqu'à ce que TOUS les points de la courbe
// retombent dans le polygone de l'étang — un premier passage qui garde la courbe lisse quand
// c'est possible ; voir _clampHosePointsToPolygon pour la garantie finale (qui s'applique même
// quand ce premier passage n'y arrive pas complètement).
function _clampHoseAmpToPolygon(buildPoints, ampCap) {
  const poly = state.pond?.polygon;
  if (!poly || poly.length < 3) return ampCap;
  const fits = pts => pts.every(p => pointInPolygon(p.x, p.y, poly));
  if (fits(buildPoints(ampCap))) return ampCap;
  let lo = 0, hi = ampCap;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2;
    if (fits(buildPoints(mid))) lo = mid; else hi = mid;
  }
  return lo;
}

// true si poly est parcouru dans le sens direct (anti-horaire, aire signée positive) — détermine
// quel côté de chaque arête est "l'intérieur" (voir _clampHosePointsToPolygon).
function _polygonIsCCW(poly) {
  let area2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return area2 > 0;
}

// Point le plus proche de (px,py) sur le contour de poly, ramené d'un peu (inset, mètres) vers
// l'INTÉRIEUR réel du polygone — pas juste pile sur le bord, qui peut encore échouer au test
// point-dans-polygone (précision flottante du ray-casting sur les bords), ni vers le centroïde
// (qui peut lui-même tomber hors d'un étang tout en longueur/coudé, où la moyenne des sommets
// n'est pas dans l'eau). Le "bon côté" (gauche ou droite de chaque arête) dépend du sens de
// parcours du polygone (voir _polygonIsCCW), déterminé une seule fois par appel.
function _nearestInsidePointOnPolygon(poly, px, py, inset, ccw) {
  let best = null, bestDist = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const qx = a.x + t * dx, qy = a.y + t * dy;
    const d = Math.hypot(px - qx, py - qy);
    if (d < bestDist) {
      bestDist = d;
      const segLen = Math.hypot(dx, dy) || 1;
      // Perpendiculaire gauche (-dy,dx) si CCW, droite (dy,-dx) sinon — voir _polygonIsCCW.
      const nx = ccw ? -dy / segLen : dy / segLen;
      const ny = ccw ?  dx / segLen : -dx / segLen;
      best = { x: qx + nx * inset, y: qy + ny * inset };
    }
  }
  return best || { x: px, y: py };
}

// Ramène tout point hors du polygone de l'étang à l'intérieur, près du bord le plus proche —
// garantie finale, fonctionne quelle que soit la forme du contour (contrairement à
// _clampHoseAmpToPolygon, qui suppose implicitement une ligne droite ancre-robot déjà dans
// l'étang pour rester lisse).
function _clampHosePointsToPolygon(pts) {
  const poly = state.pond?.polygon;
  if (!poly || poly.length < 3) return pts;
  const ccw = _polygonIsCCW(poly);
  const inset = 0.15; // m
  return pts.map(p => {
    if (pointInPolygon(p.x, p.y, poly)) return p;
    let inner = _nearestInsidePointOnPolygon(poly, p.x, p.y, inset, ccw);
    if (!pointInPolygon(inner.x, inner.y, poly)) {
      // Bord anguleux/concave où même ce point nudgé rate encore (rare) : on pousse davantage.
      inner = _nearestInsidePointOnPolygon(poly, p.x, p.y, inset * 4, ccw);
    }
    return inner;
  });
}

// Longueur réelle de la courbe (pas la distance à vol d'oiseau) entre deux points —
// la longueur physique de tuyau nécessaire suit les ondulations, pas une ligne droite.
function _hoseCurveLength(anchor, target) {
  const pts = computeHoseCurvePoints(anchor, target);
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += dist(pts[i-1].x, pts[i-1].y, pts[i].x, pts[i].y);
  return len;
}

// Longueur de tuyau flottant nécessaire pour que le robot puisse atteindre n'importe quelle
// case de l'étang depuis le point de sortie actuel sur la berge (hoseAnchor) — le pire cas,
// donc la case la plus éloignée. Se recalcule à chaque déplacement de l'ancre.
function computeRequiredHoseLength(pond) {
  if (!pond?.hoseAnchor || !pond.cells?.length) return 0;
  let maxLen = 0;
  for (const cell of pond.cells) {
    const len = _hoseCurveLength(pond.hoseAnchor, { x: cell.cx, y: cell.cy });
    if (len > maxLen) maxLen = len;
  }
  return maxLen;
}

// Recalcule et affiche la longueur de tuyau nécessaire partout où elle apparaît — appelé
// au chargement de l'étang et chaque fois que l'ancre (ou la zone de dépôt, qui la
// recalcule) bouge, jamais à chaque tick (coût O(cases), inutile de le refaire en continu).
// Affichée dans le mini-widget du tableau de bord, le popover Progression, et — par étang —
// dans la fiche de l'onglet Étangs (updatePondsList()).
function updateHoseLengthDisplay() {
  const dashBadge = document.getElementById('dashHoseLengthBadge');
  const dashStat  = document.getElementById('dashHoseLengthNeeded');
  if (!state.pond) {
    _hoseRequiredLenCache = 0;
    if (dashBadge) dashBadge.textContent = '—';
    if (dashStat)  dashStat.textContent  = '—';
    return;
  }
  const lenM = computeRequiredHoseLength(state.pond);
  _hoseRequiredLenCache = lenM;
  const txt = lenM > 0 ? `${Math.ceil(lenM)} m` : '—';
  if (dashBadge) dashBadge.textContent = lenM > 0 ? Math.ceil(lenM) : '—';
  if (dashStat)  dashStat.textContent  = txt;
}

function formatTime(sec) {
  const s = Math.floor(Math.abs(sec));
  const days = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const hms = `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(ss).padStart(2,'0')}`;
  return days > 0 ? `${days}j ${hms}` : hms;
}

function formatVolume(l) {
  return l >= 1000 ? `${(l/1000).toFixed(2)} m³` : `${Math.round(l)} L`;
}

// Pompé/total avec la même unité pour les deux valeurs — comparer "1 250 L" à
// "4.80 m³" au premier coup d'œil est trompeur, on choisit l'unité selon le total.
function formatVolumePair(pumped, total) {
  if (total >= 1000) return `${(pumped/1000).toFixed(2)} / ${(total/1000).toFixed(2)} m³`;
  return `${Math.round(pumped)} / ${Math.round(total)} L`;
}

function setText(id, val) { const e = document.getElementById(id); if (e) e.textContent = val; }


// ============================================================
// KML PARSER
// ============================================================
function parseKML(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Fichier KML invalide');

  let coordEl = doc.querySelector('coordinates');
  if (!coordEl) throw new Error('Aucune coordonnée trouvée dans le KML');

  const coords = [];
  for (const token of coordEl.textContent.trim().split(/\s+/)) {
    const p = token.split(',');
    if (p.length >= 2) {
      const lng = parseFloat(p[0]), lat = parseFloat(p[1]);
      if (!isNaN(lat) && !isNaN(lng)) coords.push({ lat, lng });
    }
  }
  if (coords.length < 3) throw new Error('Polygone trop petit (< 3 points)');

  const nameEl = doc.querySelector('name');
  const name = nameEl?.textContent.trim() || 'Étang';

  const origin = coords[0];
  const polygon = coords.map(c => latLngToMeters(c.lat, c.lng, origin.lat, origin.lng));
  const first = polygon[0], last = polygon[polygon.length-1];
  if (dist(first.x, first.y, last.x, last.y) > 0.1) polygon.push({ ...first });

  return { name, polygon, origin };
}

// ============================================================
// GRID
// ============================================================
// Une case est physiquement atteignable seulement si son centre est à au moins
// ROBOT_REAL_HALF_X (demi-largeur du robot, la plus petite des deux dimensions — on suppose
// qu'il peut orienter son côté étroit vers la berge) de la berge : la pompe est centrée sur le
// robot, donc les flotteurs/la coque touchent la berge avant que la pompe (le centre) n'atteigne
// une case trop proche du bord. Pas de calcul d'orientation : simple rayon de dégagement uniforme.
function isCellReachable(cx, cy, polygon) {
  const q = nearestPointOnPolygon(polygon, cx, cy);
  return Math.hypot(cx - q.x, cy - q.y) >= ROBOT_REAL_HALF_X;
}

function generateGrid(polygon) {
  const cs = params.cellSize;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of polygon) {
    minX = Math.min(minX,p.x); maxX = Math.max(maxX,p.x);
    minY = Math.min(minY,p.y); maxY = Math.max(maxY,p.y);
  }
  const cells = [];
  const cols = Math.ceil((maxX-minX)/cs), rows = Math.ceil((maxY-minY)/cs);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cx = minX + col*cs + cs/2;
      const cy = minY + row*cs + cs/2;
      if (pointInPolygon(cx, cy, polygon)) {
        const reachable = isCellReachable(cx, cy, polygon);
        cells.push({ col, row, cx, cy, selected: reachable, completed: false, reachable });
      }
    }
  }
  return cells;
}

// ============================================================
// PATH PLANNER — plusieurs formes de parcours, toutes orientées pour ne jamais enrouler le tuyau
// ============================================================
// Le tuyau relie une ancre fixe (berge) au robot : quelle que soit la forme choisie
// (params.routeType), le parcours doit toujours avancer en s'éloignant progressivement de
// l'ancre, sans jamais revenir en arrière — sous peine d'enrouler/emmêler le tuyau autour du
// robot ou d'un obstacle déjà dépassé.
// ── Disposition des moteurs et répartition de la poussée ─────────────────────
// Repère du robot : x vers la droite, y vers l'avant (mètres, origine au centre). Pour chaque
// moteur, `angle` = direction dans laquelle il POUSSE le robot quand il tourne en marche avant
// (° depuis l'avant, sens horaire : 0 avant, 90 droite, 180 arrière, 270 gauche). Le pilotage
// (simulation ici, firmware sur le robot) se déduit de cette géométrie : il n'y a pas de « mode »
// codé en dur, seulement ce que la disposition permet de faire.
const MOTOR_PRESETS = {
  differential: { label: 'Différentiel : un moteur sur chaque côté',
                  motors: [{ x: -1.0, y: -0.72, angle: 0 }, { x: 1.0, y: -0.72, angle: 0 }] },
  rearLateral:  { label: 'Arrière au centre + latéral au milieu',
                  motors: [{ x: 0, y: -1.25, angle: 0 }, { x: -0.73, y: 0, angle: 90 }] },
};
function getMotorLayout() {
  const l = params.motorLayout;
  const ok = Array.isArray(l) && l.length === 2 && l.every(m => m && [m.x, m.y, m.angle].every(Number.isFinite));
  return ok ? l : MOTOR_PRESETS.differential.motors;
}
// Nom lisible d'un moteur d'après sa place (pour les jauges et le pilotage manuel).
function motorLabel(m) {
  const a = ((m.angle % 360) + 360) % 360;
  if (a === 90 || a === 270) return 'Latéral';
  if (Math.abs(m.x) > 0.2) return m.x < 0 ? 'Gauche' : 'Droite';
  return m.y < 0 ? 'Arrière' : 'Avant';
}
function motorLabels() {
  const l = getMotorLayout().map(motorLabel);
  if (l[0] === l[1]) return [l[0] + ' 1', l[1] + ' 2'];
  return l;
}
// Colonne de chaque moteur : [poussée vers la droite, poussée vers l'avant, couple horaire]
// pour une commande unitaire.
function motorColumns(layout) {
  return layout.map(m => {
    const a = m.angle * Math.PI / 180, dx = Math.sin(a), dy = Math.cos(a);
    return [dx, dy, m.y * dx - m.x * dy];
  });
}
// Moindres carrés : commandes des 2 moteurs qui approchent au mieux l'effort voulu
// w = [droite, avant, couple horaire].
function _solveThrust(cols, w) {
  const [c0, c1] = cols;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const a = dot(c0, c0) + 1e-6, b = dot(c0, c1), d = dot(c1, c1) + 1e-6;
  const r0 = dot(c0, w), r1 = dot(c1, w), det = a * d - b * b;
  return [(d * r0 - b * r1) / det, (a * r1 - b * r0) / det];
}
// Ce que la disposition sait faire (1 = parfaitement, 0 = pas du tout) : avancer, aller sur le
// côté, pivoter sur place.
function motorCapabilities(layout = getMotorLayout()) {
  const cols = motorColumns(layout);
  const cap = w => {
    const u = _solveThrust(cols, w);
    const r = [0, 1, 2].map(k => cols[0][k] * u[0] + cols[1][k] * u[1]);
    return Math.max(0, 1 - Math.hypot(r[0] - w[0], r[1] - w[1], r[2] - w[2]));
  };
  return { forward: cap([0, 1, 0]), lateral: cap([1, 0, 0]), yaw: cap([0, 0, 1]) };
}
// 'translation' : va directement dans toutes les directions sans pivoter (avant/arrière +
// latéral) ; 'pivot' : pivote vers la cible puis avance (différentiel, ou latéral à l'avant).
function propulsionMode(layout = getMotorLayout()) {
  const c = motorCapabilities(layout);
  return (c.forward > 0.7 && c.lateral > 0.7) ? 'translation' : 'pivot';
}
// Commandes moteurs (-1..1) pour un effort voulu, mises à l'échelle pour que le plus sollicité
// des deux tourne à `effort` (0..1) — garde les proportions entre moteurs.
function allocateThrust(w, effort, layout = getMotorLayout()) {
  const u = _solveThrust(motorColumns(layout), w);
  const m = Math.max(Math.abs(u[0]), Math.abs(u[1]));
  if (m < 1e-6 || effort <= 0) return [0, 0];
  return u.map(v => v / m * Math.min(1, effort));
}
// Effort réellement produit par des commandes moteurs [droite, avant, couple].
function thrustWrench(u, layout = getMotorLayout()) {
  const cols = motorColumns(layout);
  return [0, 1, 2].map(k => cols[0][k] * u[0] + cols[1][k] * u[1]);
}
// Encodage compact envoyé au robot : "x,y,angle;x,y,angle" (cm, cm, degrés).
function encodeMotorLayout(layout = getMotorLayout()) {
  return layout.map(m => `${Math.round(m.x * 100)},${Math.round(m.y * 100)},${Math.round(m.angle)}`).join(';');
}
function updateMotorLabelsUI() {
  const labels = motorLabels();
  document.querySelectorAll('[data-motor-lbl]').forEach(el => { el.textContent = labels[+el.dataset.motorLbl] || ''; });
}

// ── Orientation du robot par rapport au tuyau ────────────────────────────────
// Le tuyau flottant part d'une ancre fixe sur la berge et arrive sur le robot par une sortie
// (params.hoseOutletAngle). Si le robot fait des tours sur lui-même, le tuyau se vrille et
// s'enroule. On suit donc en continu la « rotation du tuyau » : l'écart, cumulé sans jamais
// revenir à 0 après un tour, entre la direction de la sortie et la direction de l'ancre.
// Pour chaque nouvelle cible, le robot choisit parmi 4 manœuvres (avancer/reculer × tourner à
// gauche/à droite) celle qui tourne le moins tout en gardant cette rotation sous hoseTwistMax ;
// la marche arrière est un peu pénalisée (hélices moins efficaces). Même logique que hoseSteer()
// dans le firmware.
const HOSE_REVERSE_PENALTY_DEG = 60;
function wrap180(a) { return ((a + 180) % 360 + 360) % 360 - 180; }
function hoseMisalignDeg(x, y, headingDeg, anchor, outletDeg) {
  const hoseDir = Math.atan2(anchor.x - x, anchor.y - y) * 180 / Math.PI;
  return wrap180(headingDeg + outletDeg - hoseDir);
}
function hoseTwistMaxParam() { return Math.max(60, Math.min(170, params.hoseTwistMax || 120)); }
function newHoseNav() { return { twist: 0, prevE: null, mode: null, targetKey: null }; }
// Met à jour la rotation cumulée — à appeler à chaque pas, même à l'arrêt (vent, tuyau qui tire).
function hoseTrackTwist(nav, x, y, headingDeg, anchor, outletDeg) {
  const e = hoseMisalignDeg(x, y, headingDeg, anchor, outletDeg);
  // Départ : en disposition qui pivote, on part de l'écart réel (le robot va réaligner la sortie
  // vers l'ancre) ; en avant/arrière + latéral (pas de pivot possible), on compte la rotation
  // depuis le départ — tuyau supposé posé sans torsion, quelle que soit l'orientation du robot.
  nav.twist = nav.prevE === null ? (propulsionMode() === 'translation' ? 0 : e) : nav.twist + wrap180(e - nav.prevE);
  nav.prevE = e;
}
// Choix de la manœuvre pour une nouvelle cible. La rotation du tuyau évolue aussi pendant le
// trajet (en tournant autour de l'ancre, la ligne du tuyau pivote) : on vérifie donc la limite
// juste après le pivot ET à l'arrivée sur la cible.
function _hoseChooseMode(nav, x, y, headingDeg, target, anchor, twistMax) {
  const bearing = Math.atan2(target.x - x, target.y - y) * 180 / Math.PI;
  const hoseNow = Math.atan2(anchor.x - x, anchor.y - y) * 180 / Math.PI;
  const hoseAtTarget = Math.atan2(anchor.x - target.x, anchor.y - target.y) * 180 / Math.PI;
  const sweep = wrap180(hoseAtTarget - hoseNow);
  let best = null;
  for (const reverse of [false, true]) {
    const d = wrap180((reverse ? bearing + 180 : bearing) - headingDeg);
    for (const delta of [d, d - (d >= 0 ? 360 : -360)]) {
      const afterPivot = nav.twist + delta;
      const worst = Math.max(Math.abs(afterPivot), Math.abs(afterPivot - sweep));
      const cost = (worst <= twistMax - 10 ? 0 : 10000 + worst)   // 10° de marge (pivot imparfait)
                 + Math.abs(delta) + (reverse ? HOSE_REVERSE_PENALTY_DEG : 0);
      if (!best || cost < best.cost) best = { cost, reverse, desiredTwist: afterPivot };
    }
  }
  return best;
}
// Renvoie l'erreur de cap à corriger (°, >0 = pivoter à droite ; peut dépasser 180 quand le
// robot doit faire « le grand tour » pour dévriller) et le sens de marche. La manœuvre est
// choisie une fois par cible — la remettre en cause en plein trajet faisait hésiter le robot
// (pivots inutiles) ; seule exception, une seule fois par cible : rotation devenue excessive
// (vent, tuyau qui tire), on rechoisit pour dévriller.
function hoseSteer(nav, x, y, headingDeg, target, targetKey, twistMax, anchor) {
  const bearing = Math.atan2(target.x - x, target.y - y) * 180 / Math.PI;
  const fresh = !nav.mode || nav.targetKey !== targetKey;
  const unsafe = Math.abs(nav.twist) > twistMax + 40 && !nav.safetyUsed;
  if (fresh || unsafe) {
    nav.mode = _hoseChooseMode(nav, x, y, headingDeg, target, anchor, twistMax);
    nav.safetyUsed = fresh ? false : true;
    nav.targetKey = targetKey;
  }
  const d = wrap180((nav.mode.reverse ? bearing + 180 : bearing) - headingDeg);
  let want = nav.twist + d;
  while (want - nav.mode.desiredTwist > 180)  want -= 360;   // reste sur la branche choisie
  while (want - nav.mode.desiredTwist < -180) want += 360;
  nav.mode.desiredTwist = want;
  return { errDeg: want - nav.twist, reverse: nav.mode.reverse };
}

// Point de sortie du tuyau sur le robot (bord du robot, du côté de params.hoseOutletAngle), en
// mètres — le tuyau dessiné part de là plutôt que du centre.
function hoseOutletPoint(robot) {
  const o = (params.hoseOutletAngle || 0) * Math.PI / 180;
  const lx = Math.sin(o) * ROBOT_REAL_HALF_X, ly = Math.cos(o) * ROBOT_REAL_HALF_Y;
  const h = (robot.heading || 0) * Math.PI / 180;
  return { x: robot.x + lx * Math.cos(h) + ly * Math.sin(h), y: robot.y - lx * Math.sin(h) + ly * Math.cos(h) };
}

function planPath(cells) {
  if (params.routeType === 'spiral') return planPathSpiral(cells);
  if (params.routeType === 'spiral-center') return planPathSpiralCenter(cells);
  return planPathLines(cells);
}

// Balayage en lignes (boustrophedon) — forme par défaut. On choisit l'axe de balayage (rangées
// ou colonnes) selon que l'ancre est plutôt sur un bord haut/bas ou gauche/droite de l'étang,
// puis on ordonne les lignes de la plus proche de l'ancre à la plus lointaine.
function planPathLines(cells) {
  const selected = cells.filter(c => c.selected && !c.completed && c.reachable !== false);
  if (!selected.length) return [];

  const anchor = state.pond?.hoseAnchor;
  let useCols = false;
  if (anchor && state.pond?.bbox) {
    const { minX, maxX, minY, maxY } = state.pond.bbox;
    const spanX = maxX - minX || 1, spanY = maxY - minY || 1;
    const edgeDistX = Math.min(anchor.x - minX, maxX - anchor.x) / spanX;
    const edgeDistY = Math.min(anchor.y - minY, maxY - anchor.y) / spanY;
    useCols = edgeDistX < edgeDistY; // ancre proche d'un bord gauche/droit → balayer par colonnes
  }
  const groupKey = useCols ? 'col' : 'row';
  const sweepKey = useCols ? 'row' : 'col';

  const byGroup = {};
  for (const c of selected) {
    if (!byGroup[c[groupKey]]) byGroup[c[groupKey]] = [];
    byGroup[c[groupKey]].push(c);
  }

  let groupIdxs = Object.keys(byGroup).map(Number);
  if (anchor && state.pond?.bbox) {
    const cs = params.cellSize;
    const { minX, minY } = state.pond.bbox;
    const anchorGroupCoord = useCols ? (anchor.x - minX) / cs : (anchor.y - minY) / cs;
    groupIdxs.sort((a,b) => Math.abs(a - anchorGroupCoord) - Math.abs(b - anchorGroupCoord));
  } else {
    groupIdxs.sort((a,b) => a-b);
  }

  const path = [];
  let forward = true;
  for (const idx of groupIdxs) {
    const group = byGroup[idx].sort((a,b) => forward ? a[sweepKey]-b[sweepKey] : b[sweepKey]-a[sweepKey]);
    path.push(...group.map(c => cells.indexOf(c)));
    forward = !forward;
  }
  return path.filter(i => i !== -1);
}

// Spirale — regroupe les cases par anneau de distance à l'ancre (même résolution que la grille,
// cellSize) plutôt que par ligne/colonne, puis balaie chaque anneau par angle autour de l'ancre en
// alternant le sens à chaque anneau (même principe d'alternance que le balayage en lignes) : le
// robot tourne autour de l'ancre en s'en éloignant progressivement, anneau après anneau — jamais de
// retour vers une distance déjà dépassée. Sans ancre définie, rien à spiraler autour : repli sur le
// balayage en lignes.
function planPathSpiral(cells) {
  const anchor = state.pond?.hoseAnchor;
  if (!anchor) return planPathLines(cells);
  const selected = cells.filter(c => c.selected && !c.completed && c.reachable !== false);
  if (!selected.length) return [];

  const cs = params.cellSize;
  const byRing = {};
  for (const c of selected) {
    const ring = Math.floor(Math.hypot(c.cx - anchor.x, c.cy - anchor.y) / cs);
    if (!byRing[ring]) byRing[ring] = [];
    byRing[ring].push(c);
  }
  const ringIdxs = Object.keys(byRing).map(Number).sort((a, b) => a - b);

  const path = [];
  let forward = true;
  for (const ring of ringIdxs) {
    const group = byRing[ring].sort((a, b) => {
      const angA = Math.atan2(a.cy - anchor.y, a.cx - anchor.x);
      const angB = Math.atan2(b.cy - anchor.y, b.cx - anchor.x);
      return forward ? angA - angB : angB - angA;
    });
    path.push(...group.map(c => cells.indexOf(c)));
    forward = !forward;
  }
  return path.filter(i => i !== -1);
}

// Spirale depuis le CENTRE de la sélection (et non l'ancre du tuyau) — même principe que
// planPathSpiral (anneaux de distance, balayés par angle en alternant le sens), mais autour du
// centroïde des cases sélectionnées : le robot part du milieu de la zone à nettoyer et s'en
// éloigne en spirale, anneau après anneau. Ne respecte plus forcément la contrainte "distance à
// l'ancre toujours croissante" du tuyau (le centre de la sélection n'est en général pas l'ancre)
// — à utiliser quand la longueur de tuyau n'est pas le facteur limitant.
function planPathSpiralCenter(cells) {
  const selected = cells.filter(c => c.selected && !c.completed && c.reachable !== false);
  if (!selected.length) return [];

  const cx = selected.reduce((s, c) => s + c.cx, 0) / selected.length;
  const cy = selected.reduce((s, c) => s + c.cy, 0) / selected.length;

  const cs = params.cellSize;
  const byRing = {};
  for (const c of selected) {
    const ring = Math.floor(Math.hypot(c.cx - cx, c.cy - cy) / cs);
    if (!byRing[ring]) byRing[ring] = [];
    byRing[ring].push(c);
  }
  const ringIdxs = Object.keys(byRing).map(Number).sort((a, b) => a - b);

  const path = [];
  let forward = true;
  for (const ring of ringIdxs) {
    const group = byRing[ring].sort((a, b) => {
      const angA = Math.atan2(a.cy - cy, a.cx - cx);
      const angB = Math.atan2(b.cy - cy, b.cx - cx);
      return forward ? angA - angB : angB - angA;
    });
    path.push(...group.map(c => cells.indexOf(c)));
    forward = !forward;
  }
  return path.filter(i => i !== -1);
}

// Choix de la forme du parcours (voir planPath) — n'affecte que le PROCHAIN calcul de parcours
// (Planifier/Démarrer) : ne recalcule pas un parcours déjà en cours, pour ne pas changer la
// trajectoire sous le robot en plein travail.
function setRouteType(type) {
  params.routeType = type;
  document.querySelectorAll('.route-type-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.routeType === type));
  persistParams();
}

// ============================================================
// POND MANAGEMENT
// ============================================================
function createPondFromKML({ name, polygon, origin }) {
  const area = polygonArea(polygon);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of polygon) {
    minX = Math.min(minX,p.x); maxX = Math.max(maxX,p.x);
    minY = Math.min(minY,p.y); maxY = Math.max(maxY,p.y);
  }
  const cells = generateGrid(polygon);
  return {
    id: Date.now().toString(), name, origin, polygon, area, cells,
    work: { completedCells: [], volumePumped: 0, elapsedSec: 0, energyWh: 0 },
    selections: [],
    lastUsed: Date.now(),
    bbox: { minX, maxX, minY, maxY },
    // Point d'entrée par défaut du tuyau d'évacuation (berge la plus proche du bord gauche) —
    // à ajuster ensuite à la main vers l'emplacement réel.
    hoseAnchor: nearestPointOnPolygon(polygon, minX, (minY + maxY) / 2),
  };
}

function loadPond(pond) {
  state.pond = pond;
  // Reprise défensive : un étang enregistré avant l'ajout de ces champs peut ne pas avoir
  // de bbox valide — on la recalcule depuis le polygone pour ne jamais laisser fitPond(),
  // planPath() ou le tuyau silencieusement casser/disparaître sur un vieil étang.
  try {
    pond.bbox = getPondBbox(pond);
    if (!pond.hoseAnchor) {
      const { minX, minY, maxY } = pond.bbox;
      pond.hoseAnchor = nearestPointOnPolygon(pond.polygon, minX, (minY + maxY) / 2);
    }
  } catch (e) { console.warn('bbox/hoseAnchor backfill:', e.message); }
  state.cells = pond.cells.map(c => ({ ...c }));
  // Reprise défensive : un étang enregistré avant l'ajout de `reachable` n'a pas ce champ —
  // on le calcule à la volée, et on désélectionne au passage les cases devenues inatteignables
  // (une sélection persistée ne doit jamais faire survivre une case hors de portée du robot).
  if (state.cells.length && state.cells.some(c => c.reachable === undefined)) {
    for (const c of state.cells) {
      c.reachable = isCellReachable(c.cx, c.cy, pond.polygon);
      if (!c.reachable) c.selected = false;
    }
  }

  // Restore completed cells
  for (const idx of (pond.work.completedCells || [])) {
    if (state.cells[idx]) state.cells[idx].completed = true;
  }

  state.robot.completedCells = pond.work.completedCells?.length || 0;
  state.robot.volumePumped   = pond.work.volumePumped  || 0;
  state.robot.energyWh       = pond.work.energyWh      || 0;
  state.robot.elapsedSec     = pond.work.elapsedSec    || 0;
  state.plannedPath = [];
  // Repli local avant que subscribeSimState()/checkAndResumeSim() (plus bas) ne restaurent
  // l'état RÉEL de CET étang depuis Firestore, si un vrai chantier y est en cours/en pause —
  // sans ce repli, un robot.state resté "paused"/"moving" au moment de quitter l'étang PRÉCÉDENT
  // (ex. job mis en pause puis abandonné sans Stop explicite) survit au changement d'étang :
  // startSimulation() sur ce nouvel étang le lirait comme `isResume === true` et réutiliserait
  // tel quel l'ANCIEN plannedPath (celui de l'étang précédent, sans rapport avec celui-ci) au lieu
  // d'en recalculer un nouveau — le robot "termine" alors silencieusement après seulement les
  // quelques cases de cet ancien parcours, sans la moindre erreur.
  if (state.sim.intervalId) { clearInterval(state.sim.intervalId); state.sim.intervalId = null; }
  state.sim.running          = false;
  state.robot.state          = 'stopped';
  state.robot.currentCellIdx = 0;
  state.robot.pumpState      = 'idle';
  state.robot.pumpDepth      = 0;
  state.robot.motors         = [0, 0];
  // « Partie en cours » : repart de zéro à chaque (ré)ouverture de cet étang, distincte du
  // cumul persistant ci-dessus qui, lui, ne se remet à zéro qu'au RAZ.
  state.sim.sessionEnergyBaselineWh   = state.robot.energyWh;
  state.sim.sessionElapsedBaselineSec = state.robot.elapsedSec;

  // Un nouvel étang mérite une nouvelle estimation météo (position différente) même si
  // l'ensoleillement avait été modifié à la main pour l'étang précédent.
  params.solarPeakSunHoursAuto = true;
  refreshSolarIrradianceForPond();

  subscribeSimState(pond.id);
  checkAndResumeSim(pond.id);
  renderRobotPicker();
  _resubscribeRobotPresence();
  if (state.robotMode === 'real') subscribeRobotTelemetry(pond.id);
  if (_satModeDash && _leafletMapDash) updateLeafletOverlayDash();
  resizeSectionCanvas();
  requestAnimationFrame(() => fitPond());
  renderSectionCanvas();
  updateUI();
  updateButtonStates();
  updatePondsList();
  renderSelectionHistory();

  const pName = pond.name;
  setText('currentPondName', pName);
  setText('dashPondBadge', pName);

  // Show pond-specific elements
  document.getElementById('dashCanvasEmptyState').style.display = 'none';
  ['btnSelectAll','btnSelectRemaining','btnDeselectAll','btnPlanRoute'].forEach(id => {
    const el = document.getElementById(id); if (el) el.disabled = false;
  });

  // Mode Vue par défaut (on se déplace librement sur la carte) ; Sélection seulement à la demande.
  setMode('view');
  updateHoseLengthDisplay();

  // Les relevés bathymétriques sont propres à chaque étang — repartir de la dernière sélection
  // de cet étang plutôt que de garder celle de l'étang précédemment ouvert.
  state.bathy.selectedSurveyId = null;
  state.bathy.compareBeforeId  = null;
  state.bathy.compareAfterId   = null;
  if (state.activeTab === 'bathymetry') renderBathyTab();

  showToast(`Étang "${pName}" chargé — ${state.cells.length} cases`, 'success');
}

// ============================================================
// WORK PERSISTENCE
// ============================================================
function saveWork() {
  if (!state.pond) return;
  const completedIdxs = state.cells
    .map((c, i) => c.completed ? i : -1)
    .filter(i => i !== -1);
  state.pond.work = {
    completedCells: completedIdxs,
    volumePumped: state.robot.volumePumped,
    elapsedSec: state.robot.elapsedSec,
    energyWh: state.robot.energyWh,
  };
  // Persist cell completion state into pond.cells
  state.pond.cells = state.cells.map(c => ({ ...c }));
  state.pond.lastUsed = Date.now();
  const idx = state.ponds.findIndex(p => p.id === state.pond.id);
  if (idx !== -1) state.ponds[idx] = state.pond;
  savePonds();
}

function resetWork(pondId) {
  if (!confirm('Remettre à zéro toute la progression de cet étang ?\nCette action est irréversible.')) return;
  const pond = state.ponds.find(p => p.id === pondId);
  if (!pond) return;

  // Arrêter la simulation locale en premier pour éviter que saveWork() réécrive les données
  if (state.sim.running && state.pond?.id === pondId) {
    state.sim.running = false;
    clearInterval(state.sim.intervalId);
    state.sim.intervalId = null;
    state.robot.state = 'stopped';
  }

  pond.work = { completedCells: [], volumePumped: 0, elapsedSec: 0, energyWh: 0 };
  pond.cells?.forEach(c => { c.completed = false; });
  pond.lastResetAt = Date.now();
  pond.lastUsed    = Date.now();

  // Le relevé "en direct" (type 'live') suit la progression du curage case par case — un RAZ du
  // curage doit donc aussi le faire repartir de zéro, sinon il continue d'afficher (et de
  // réutiliser, voir startLiveBathySurveyIfEnabled) l'état d'AVANT le RAZ au prochain chantier. Les
  // relevés manuels ('before'/'after'/'control', déclenchés exprès par l'utilisateur — ex. "Avant
  // travaux") ne sont volontairement PAS concernés : c'est justement ce qu'on veut garder pour ne
  // pas avoir à refaire un relevé complet.
  if (pond.bathySurveys?.length) {
    pond.bathySurveys = pond.bathySurveys.filter(s => s.type !== 'live');
  }

  if (state.pond?.id === pondId) {
    state.pond.lastResetAt = pond.lastResetAt;
    state.pond.work        = pond.work;
    state.pond.bathySurveys = pond.bathySurveys;
    state.cells.forEach(c => { c.completed = false; });
    state.robot.completedCells = 0;
    state.robot.volumePumped   = 0;
    state.robot.energyWh       = 0;
    state.robot.elapsedSec     = 0;
    state.sim.sessionEnergyBaselineWh   = 0;
    state.sim.sessionElapsedBaselineSec = 0;
    state.plannedPath = [];
    state.bathy._liveSurveyId = null;
    if (!state.pond.bathySurveys.some(s => s.id === state.bathy.selectedSurveyId)) {
      state.bathy.selectedSurveyId = null;
    }
    renderAllPondCanvases();
    updateUI();
    updateButtonStates();
    if (state.activeTab === 'bathymetry') renderBathyTab();
  }

  // Persiste la progression dans aquabot_ponds
  savePonds();

  // Réinitialise aussi aquabot_sim pour éviter que subscribeSimState restaure l'ancienne progression
  if (USE_CLOUD) {
    window.db.collection('aquabot_sim').doc(pondId).set({
      robotState:     'stopped',
      simRunning:     false,
      completedCells: [],
      volumePumped:   0,
      energyWh:       0,
      elapsedSec:     0,
      pumpDepth:      0,
      pumpState:      'idle',
      miniCyclesDone: 0,
      currentCellIdx: 0,
      plannedPath:    [],
      lastUpdate:     Date.now(),
    }).catch(e => reportFirestoreError(e, 'resetWork sim'));
  }

  if (_satModeDash && _leafletMapDash) { _rebuildPathLayerDash(); _rebuildDynamicLayersDash(); _rebuildCellLayersDash(); }
  updatePondsList();
  showToast('Progression remise à zéro', 'success');
}

// ============================================================
// BATHYMÉTRIE — relevé de profondeur simulé (eau + vase), case par case
// ============================================================
// Pas de sonde réelle branchée pour l'instant (voir arduino/aquabot_esp32/aquabot_esp32.ino,
// mécanisme bathyTick() côté firmware) : les profondeurs sont générées ici par un modèle de
// bruit spatialement cohérent (même principe qu'un terrain procédural), pas mesurées. Chaque
// étang a un "terrain" reproductible (dérivé de pond.id) pour que deux relevés "avant travaux"
// du même étang donnent des valeurs cohérentes entre elles.

const BATHY_SCAN_TICK_MS = 130;

function hashStr(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return h;
}
// Hash déterministe → pseudo-aléatoire [0,1), pas de dépendance d'état (contrairement à un PRNG
// classique) : reproductible à l'identique pour une même case/seed, quel que soit l'ordre d'appel.
function pseudoRandom01(a, b, seed) {
  const x = Math.sin(a * 127.1 + b * 311.7 + seed * 0.0001 + 1) * 43758.5453;
  return x - Math.floor(x);
}
// Bruit lissé (somme de sinusoïdes déphasées par seed) → relief "naturel" par case plutôt que du
// bruit blanc case à case, qui ne ressemblerait à aucune bathymétrie réelle.
function bathyTerrainNoise(x, y, seed) {
  const p = (seed % 997) * 0.01;
  return Math.sin(x * 0.18 + p * 3.1) * Math.cos(y * 0.14 + p * 1.7) * 0.6
       + Math.sin(x * 0.35 - y * 0.28 + p * 5.3) * 0.25
       + Math.sin(x * 0.8  + y * 0.55 + p * 2.2) * 0.15;
}
function pondBathySeed(pond) { return hashStr(pond?.id || '0'); }

function round3(v) { return Math.round(v * 1000) / 1000; }

// Fond réel bruité (bosses/creux locaux) — indépendant de la répartition eau/vase, voir
// generateBathyBaseReading et computeBathyFloodLevel ci-dessous.
function bathyTerrainTotalDepth(cell, seed) {
  const nFloor  = bathyTerrainNoise(cell.cx, cell.cy, seed + 11);
  const jitterF = (pseudoRandom01(cell.col, cell.row, seed + 5) - 0.5) * 0.05;
  const nominalTotal = params.waterDepth + params.mudDepth;
  return Math.max(0.25, nominalTotal + nFloor * nominalTotal * 0.3 + jitterF);
}
// La vase ne suit PAS les aspérités du fond avec une épaisseur constante : elle comble d'abord les
// creux les plus profonds du fond réel, jusqu'à un niveau commun (mudLevel, une profondeur depuis
// la surface) — sur les hauts-fonds où le fond réel est moins profond que ce niveau, il n'y a pas
// de vase (roche à nu) et le fond réel affleure directement. La surface de la vase (donc la
// profondeur d'eau) est ainsi plate là où il y a de la vase, et ne suit le fond réel que là où
// celui-ci dépasse le niveau — cohérent avec la façon dont un sédiment se dépose et se stabilise
// dans un bassin irrégulier, plutôt qu'une couche d'épaisseur uniforme plaquée sur le relief.
function bathySplitAtLevel(total, level) {
  const MIN_MUD = 0.02, MIN_WATER = 0.05;
  let water = Math.min(total, level);
  let mud = total - water;
  if (mud < MIN_MUD) { mud = MIN_MUD; water = total - mud; }
  if (water < MIN_WATER) { water = MIN_WATER; mud = total - water; }
  return { water: round3(water), mud: round3(mud) };
}
// Recherche par bissection du niveau de nivellement (mudLevel) tel que la vase moyenne obtenue en
// comblant chaque profondeur totale jusqu'à ce niveau corresponde à targetMeanMud — la fonction
// (niveau → vase moyenne) est strictement décroissante, donc la bissection converge toujours.
function computeBathyFloodLevel(totals, targetMeanMud) {
  const valid = totals.filter(t => t != null);
  if (!valid.length) return 0;
  const minTotal = Math.min(...valid), maxTotal = Math.max(...valid);
  let lo = minTotal - (maxTotal - minTotal) - Math.max(targetMeanMud, 1) * 4 - 1;
  let hi = maxTotal;
  const meanMudForLevel = L => valid.reduce((s, t) => s + Math.max(0, t - L), 0) / valid.length;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (meanMudForLevel(mid) > targetMeanMud) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
// mudLevel est précalculé une fois par relevé (voir startBathySurvey) sur l'ensemble des cases
// balayées, pour que la vase moyenne simulée corresponde à params.mudDepth. Repli sans mudLevel
// (appel isolé, hors balayage) : niveau naïf donnant une vase proche de params.mudDepth sans forme
// de nivellement.
function generateBathyBaseReading(cell, seed, mudLevel) {
  const totalDepth = bathyTerrainTotalDepth(cell, seed);
  const level = mudLevel != null ? mudLevel : totalDepth - params.mudDepth;
  return bathySplitAtLevel(totalDepth, level);
}
// Relevé "après travaux" : cases traitées → résidu de vase faible (3-9%), profondeur d'eau
// augmentée d'autant (la vase retirée devient de l'eau) ; cases non traitées → inchangées.
function generateBathyAfterReading(beforeReading, cell, treated, seed) {
  if (!treated) return { ...beforeReading };
  const residualFrac = 0.03 + pseudoRandom01(cell.col, cell.row, seed + 201) * 0.06;
  const residualMud  = round3(beforeReading.mud * residualFrac);
  const water        = round3(beforeReading.water + (beforeReading.mud - residualMud));
  return withBottomAlt({ water, mud: residualMud }, beforeReading);
}

// Passage effectif de la machine sur une zone : retire une épaisseur de vase ABSOLUE (pas un
// pourcentage) — une case à 10cm de vase et une case à 80cm perdent toutes les deux ~reductionAvg
// m, comme un outil qui racle une épaisseur donnée plutôt qu'une proportion. Un tout petit fond
// résiduel est toujours conservé (jamais totalement à sec), comme en réalité.
function generateBathyAfterReadingAbsolute(beforeReading, cell, reductionAvg, seed) {
  const jitter = (pseudoRandom01(cell.col, cell.row, seed + 401) - 0.5) * 0.1; // ± 5 cm autour de la moyenne visée
  const reduction = Math.max(0, reductionAvg + jitter);
  const MIN_MUD = 0.02;
  const residual = Math.max(MIN_MUD, round3(beforeReading.mud * 0.06));
  const mud = Math.max(residual, round3(beforeReading.mud - reduction));
  const water = round3(beforeReading.water + (beforeReading.mud - mud));
  return withBottomAlt({ water, mud: round3(mud) }, beforeReading);
}

// Génère INSTANTANÉMENT (sans balayage animé) un relevé "après travaux" simulé, à partir du
// dernier relevé "avant travaux" de l'étang — pratique pour visualiser rapidement l'effet attendu
// sans relancer un vrai relevé qui prendrait plusieurs minutes case par case.
// scope='zone' : seules les cases déjà nettoyées par le robot dans le chantier en cours
// (cell.completed) sont retravaillées, avec une réduction ABSOLUE de vase (reductionAvg) ; le
// reste de l'étang reste identique au relevé "avant travaux".
// scope='pond'  : la totalité de l'étang est considérée terminée (même modèle que le relevé
// "après travaux" animé existant — résidu de vase variable par endroit, jamais parfaitement à sec).
function generateQuickBathyAfterSurvey(scope, reductionAvg) {
  const pond = state.pond;
  if (!pond) { showToast('Aucun étang chargé', 'error'); return; }
  const before = latestBathySurvey(pond, 'before');
  if (!before) { showToast('Aucun relevé "avant travaux" pour cet étang', 'error'); return; }
  if (scope === 'zone' && !state.cells.some(c => c.completed)) {
    showToast('Aucune case marquée comme nettoyée pour l’instant', 'error');
    return;
  }

  const seed = pondBathySeed(pond);
  const readings = new Array(state.cells.length).fill(null);
  let treatedCount = 0;
  state.cells.forEach((cell, i) => {
    const beforeReading = before.readings[i];
    if (!beforeReading) return;
    const treat = scope === 'pond' || (scope === 'zone' && cell.completed);
    if (!treat) { readings[i] = { ...beforeReading }; return; }
    readings[i] = scope === 'zone'
      ? generateBathyAfterReadingAbsolute(beforeReading, cell, reductionAvg, seed)
      : generateBathyAfterReading(beforeReading, cell, true, seed);
    treatedCount++;
  });

  const dateStr = new Date().toLocaleDateString('fr-FR');
  const label = scope === 'zone'
    ? `Après travaux — zone en cours — ${dateStr}`
    : `Après travaux — étang complet — ${dateStr}`;
  const survey = { id: Date.now().toString(), type: 'after', label, date: Date.now(), readings };
  if (!pond.bathySurveys) pond.bathySurveys = [];
  pond.bathySurveys.push(survey);
  state.bathy.selectedSurveyId = survey.id;
  state.bathy.compareBeforeId  = before.id;
  state.bathy.compareAfterId   = survey.id;
  persistPondSurveys();
  renderBathyTab();
  showToast(`"${label}" généré — ${treatedCount} case(s) traitée(s)`, 'success');
}
function quickBathyAfterZone() {
  const input = prompt(
    'Épaisseur moyenne de vase retirée par le passage de la machine sur la zone déjà traitée (en m) ?\n\nUn tout petit fond résiduel sera toujours conservé, comme en réalité. Le reste de l’étang (zone non encore traitée) reste inchangé.',
    '0.45'
  );
  if (input == null) return;
  const reductionAvg = parseFloat(String(input).replace(',', '.'));
  if (!isFinite(reductionAvg) || reductionAvg < 0) { showToast('Valeur invalide', 'error'); return; }
  generateQuickBathyAfterSurvey('zone', reductionAvg);
}
function quickBathyAfterPond() {
  generateQuickBathyAfterSurvey('pond');
}

function latestBathySurvey(pond, type) {
  const list = (pond?.bathySurveys || []).filter(s => s.type === type);
  return list.length ? list[list.length - 1] : null;
}
// Profondeur eau/vase de référence pour une case donnée, utilisée par le robot pour adapter sa
// cible de curage à la vase réellement présente (voir simulationTick) : le relevé bathymétrique
// le plus RÉCENT (toutes types confondus — avant/contrôle/après/en direct), s'il couvre cette
// case ; à défaut (aucun relevé, ou case non couverte par le plus récent), repli sur la
// profondeur globale uniforme des paramètres — comportement inchangé pour un étang sans
// bathymétrie.
function getCellBathyBaseline(cellIdx) {
  // Le relevé "en direct" (voir startLiveBathySurveyIfEnabled) est une bathymétrie UNIQUE qui
  // évolue au fil des chantiers successifs, pas un instantané isolé du chantier en cours — il doit
  // donc bien participer normalement à "le plus récent", y compris pour une case déjà nettoyée
  // lors d'un chantier précédent (sa vase déjà réduite EST la vraie référence actuelle, pas la
  // valeur d'avant-travaux d'origine).
  const surveys = state.pond?.bathySurveys || [];
  if (surveys.length) {
    const latest = surveys.reduce((a, b) => (b.date > a.date ? b : a));
    const r = latest.readings[cellIdx];
    if (r) return withBottomAlt({ water: r.water, mud: r.mud }, r);
  }
  return { water: params.waterDepth, mud: params.mudDepth };
}
// Le fond dur ne bouge pas quand on retire de la vase : une lecture dérivée d'une lecture
// géoréférencée (relevé réel avec fix RTK) garde son altitude de fond — c'est ce repère fixe
// qui rend les cibles de pompage indépendantes du niveau d'eau (voir buildCellTargets).
function withBottomAlt(reading, source) {
  if (source && Number.isFinite(source.bottomAlt)) reading.bottomAlt = source.bottomAlt;
  return reading;
}
// Niveau d'eau mesuré en direct par le robot réel (altitude RTK, voir updateWaterLevel() dans le
// firmware), ou null s'il n'est pas disponible/récent ou concerne un autre étang.
function liveWaterSurfaceAlt() {
  if (state.robotMode !== 'real') return null;
  const t = _robotPresenceData;
  if (!t || !t.waterLevelOk || !Number.isFinite(t.waterSurfaceAlt)) return null;
  if (state.pond && t.pondId && t.pondId !== state.pond.id) return null;
  if (!_robotLastSeenAt || Date.now() - _robotLastSeenAt > 30000) return null;
  return t.waterSurfaceAlt;
}

// Sommes du dernier relevé de l'étang, mises en cache (la coupe se redessine en continu).
let _sectionAvgCache = null;
function _latestSurveyTotals() {
  const surveys = state.pond?.bathySurveys || [];
  if (!surveys.length) return null;
  const latest = surveys.reduce((a, b) => (b.date > a.date ? b : a));
  const key = `${state.pond.id}:${latest.id}:${latest.date}:${state.bathy._liveRevision || 0}`;
  if (_sectionAvgCache?.key === key) return _sectionAvgCache;
  const c = { key, n: 0, sumWater: 0, sumMud: 0, geoN: 0, sumSurveyLevel: 0 };
  for (const r of latest.readings) {
    if (!r) continue;
    c.n++; c.sumWater += r.water; c.sumMud += r.mud;
    if (Number.isFinite(r.bottomAlt)) { c.geoN++; c.sumSurveyLevel += r.bottomAlt + r.mud + r.water; }
  }
  _sectionAvgCache = c;
  return c;
}

// Profondeurs affichées dans la coupe verticale — plus de valeurs figées des paramètres :
// pendant le travail d'une case, son dernier relevé ; sinon, la moyenne de l'étang sur le dernier
// relevé. En mode Robot réel, l'eau est recalculée avec le niveau d'eau mesuré en direct pour les
// cases dont le relevé est géoréférencé (le fond dur ne bouge pas, seul le niveau d'eau varie).
// Recalculé à la demande plutôt que lu depuis robot._cellBaseline, cache local à l'appareil qui
// pilote la simulation (un appareil spectateur ne l'aurait jamais).
function sectionDisplayDepths() {
  const live = liveWaterSurfaceAlt();
  const path = state.plannedPath, idx = state.robot.currentCellIdx;
  if (state.robot.pumpState !== 'idle' && path && idx < path.length) {
    const b = getCellBathyBaseline(path[idx]);
    const shift = (live !== null && Number.isFinite(b.bottomAlt)) ? live - (b.bottomAlt + b.mud + b.water) : null;
    return { water: Math.max(0, b.water + (shift ?? 0)), mud: b.mud, source: 'Case en cours', shift, fromSurvey: true };
  }
  const c = _latestSurveyTotals();
  if (c && c.n) {
    const shift = (live !== null && c.geoN) ? live - c.sumSurveyLevel / c.geoN : null;
    const water = shift !== null ? (c.sumWater + c.geoN * live - c.sumSurveyLevel) / c.n : c.sumWater / c.n;
    return { water: Math.max(0, water), mud: c.sumMud / c.n, source: 'Moyenne de l\'étang', shift, fromSurvey: true };
  }
  return { water: params.waterDepth, mud: params.mudDepth, source: 'Valeurs par défaut (aucun relevé)', shift: null, fromSurvey: false };
}
function sectionDepthSourceLabel(d) {
  if (d.shift !== null) {
    const cm = Math.round(d.shift * 100);
    return `${d.source} · eau au niveau actuel (${cm >= 0 ? '+' : ''}${cm} cm vs relevé)`;
  }
  return d.fromSurvey ? `${d.source} · niveau d'eau du relevé` : d.source;
}
// Résultat physique du nettoyage d'une case selon l'objectif de curage courant (params.curageMode)
// — utilisé à la fois pour fixer la profondeur cible du robot (voir simulationTick) et, si le
// suivi bathymétrique en direct est actif, pour enregistrer une lecture réaliste après coup
// (voir _recordLiveBathyReading). La profondeur totale (eau + vase) ne change jamais — seule sa
// répartition eau/vase est modifiée, exactement comme pour un curage réel.
function computeCleaningResult(baseline) {
  const total = baseline.water + baseline.mud;
  const MIN_MUD = 0.02;
  let mud = params.curageMode === 'partiel'
    // Ne peut pas laisser plus de vase qu'il n'y en avait déjà (rien à retirer dans ce cas).
    ? Math.min(baseline.mud, params.curageResidualMud)
    // Curage intégral : petit fond résiduel réaliste, un curage parfait à 0 n'existe pas.
    : Math.max(MIN_MUD, round3(baseline.mud * 0.05));
  mud = Math.min(mud, baseline.mud);
  const water = round3(total - mud);
  return withBottomAlt({ water, mud: round3(mud) }, baseline);
}

// Coche/décoche le suivi bathymétrique en direct — pris en compte au PROCHAIN démarrage
// (startLiveBathySurveyIfEnabled), pas rétroactivement sur un travail déjà en cours.
function setBathyLiveDuringWork(checked) {
  state.bathy.liveDuringWork = !!checked;
}

// Bathymétrie "en direct" : une UNIQUE bathymétrie par étang, qui évolue case par case au fil des
// chantiers successifs (voir _recordLiveBathyReading) si l'utilisateur a coché le suivi en direct
// — pas un nouveau relevé à chaque "Démarrer" (voir startSimulation). Les bathymétries manuelles
// (relevé "avant travaux", contrôle, génération rapide) restent des instantanés distincts, propres
// à l'historique ; celle-ci est la seule qui se met à jour en continu et s'affiche comme la
// dernière bathymétrie de l'étang.
function startLiveBathySurveyIfEnabled() {
  if (!state.bathy.liveDuringWork || !state.pond) { state.bathy._liveSurveyId = null; return; }
  const existing = state.pond.bathySurveys?.find(s => s.type === 'live');
  if (existing) {
    // Déjà une bathymétrie en direct pour cet étang (d'un chantier précédent) : on continue de
    // l'alimenter, pas de nouvelle copie.
    state.bathy._liveSurveyId    = existing.id;
    state.bathy.selectedSurveyId = existing.id;
    existing.date  = Date.now();
    existing.label = bathyTypeLabel('live');
    persistPondSurveys();
    return;
  }
  // Toute première bathymétrie en direct pour cet étang : partie d'une COPIE du relevé le plus
  // récent existant, pas d'un tableau vide — sur un petit chantier ne couvrant qu'une poignée de
  // cases, un relevé vide ne contenait ensuite que ces quelques cases, tout le reste de l'étang
  // restant à null, et l'aperçu bathymétrique (qui affiche le DERNIER relevé) se retrouvait quasi
  // vide dès la création, avant même la moindre case nettoyée.
  const latest = state.pond.bathySurveys?.length
    ? state.pond.bathySurveys.reduce((a, b) => (b.date > a.date ? b : a))
    : null;
  const survey = {
    id: Date.now().toString(),
    type: 'live',
    label: bathyTypeLabel('live'),
    date: Date.now(),
    readings: state.cells.map((c, i) => (latest?.readings[i] ? { ...latest.readings[i] } : null)),
  };
  if (!state.pond.bathySurveys) state.pond.bathySurveys = [];
  state.pond.bathySurveys.push(survey);
  state.bathy._liveSurveyId   = survey.id;
  state.bathy.selectedSurveyId = survey.id;
  persistPondSurveys();
}

// Enregistre le résultat du nettoyage d'une case dans le relevé en direct, s'il y en a un —
// appelé par simulationTick() juste après qu'une case soit marquée terminée. Ne persiste pas à
// chaque case (trop coûteux en écritures Firestore) : réutilise le même rythme que la sauvegarde
// périodique de la progression (voir simulationTick, robot.completedCells % 10).
function _recordLiveBathyReading(cellIdx, result) {
  if (!state.bathy._liveSurveyId || !state.pond) return;
  const survey = state.pond.bathySurveys?.find(s => s.id === state.bathy._liveSurveyId);
  if (!survey) { state.bathy._liveSurveyId = null; return; }
  survey.readings[cellIdx] = result;
  // Invalide le cache du fond 3D tableau de bord (voir renderDash3DBackdropCached) dès qu'une case
  // vient d'être relevée, pour que la progression reste visible sans attendre le filet de sécurité.
  state.bathy._liveRevision = (state.bathy._liveRevision || 0) + 1;
  if (state.activeTab === 'bathymetry') { renderBathyCanvas(); updateBathyLegend(); }
}
function bathyTypeLabel(type) {
  const d = new Date();
  const dateStr = d.toLocaleDateString('fr-FR');
  if (type === 'before') return `Avant travaux — ${dateStr}`;
  if (type === 'after')  return `Après travaux — ${dateStr}`;
  if (type === 'live')   return `Suivi en direct — ${dateStr} ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  return `Contrôle — ${dateStr} ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
}
function formatVolM3(m3) { return m3 >= 1 ? m3.toFixed(2) + ' m³' : (m3 * 1000).toFixed(0) + ' L'; }

function persistPondSurveys() {
  // state.pond.cells n'est normalement resynchronisé depuis state.cells que par saveWork() —
  // sans cette ligne, un relevé bathymétrique écrivait un instantané de sélection périmé dans
  // Firestore (currentSelectedIndices), et l'écho du listener onSnapshot revenait alors écraser
  // la sélection en cours localement (voir loadPonds()) : la sélection semblait "annulée" après
  // un relevé alors qu'elle n'avait en fait jamais changé.
  state.pond.cells = state.cells.map(c => ({ ...c }));
  const idx = state.ponds.findIndex(p => p.id === state.pond.id);
  if (idx !== -1) state.ponds[idx] = state.pond;
  savePonds();
  // Avertit tôt (avant même que Firestore ne rejette l'écriture) si l'historique des relevés
  // bathymétriques approche la limite de 1 Mo/document — l'utilisateur peut alors nettoyer
  // immédiatement via cleanupOldBathySurveys() au lieu de découvrir l'échec après coup.
  if (USE_CLOUD && estimateBathyPayloadBytes(state.pond) > BATHY_PAYLOAD_SAFE_BYTES) {
    showToast('Historique des relevés bathymétriques proche de la limite d’enregistrement cloud — cliquez sur "🧹 Réduire l’historique" pour supprimer les plus anciens.', 'error');
  }
}

// Taille (en octets) du document Firestore compacté que produirait cet étang — sert à prévenir
// l'utilisateur AVANT l'échec Firestore ("exceeds the maximum allowed size"), voir persistPondSurveys.
function estimateBathyPayloadBytes(pond) {
  try { return JSON.stringify(pondToFirestore(pond)).length; } catch { return 0; }
}
const BATHY_PAYLOAD_SAFE_BYTES = 900000; // marge sous la limite Firestore de 1 048 576 octets

// Supprime les relevés bathymétriques les plus anciens (par date) jusqu'à repasser sous un budget
// sûr — jamais silencieusement : liste toujours ce qui sera supprimé et demande confirmation.
// Utile quand l'historique accumulé (avant/contrôle/après, y compris les relevés générés
// rapidement) fait dépasser la limite Firestore malgré la compaction (voir encodeBathyReadings).
function cleanupOldBathySurveys() {
  const pond = state.pond;
  if (!pond?.bathySurveys?.length) { showToast('Aucun relevé à nettoyer', ''); return; }
  const sorted = [...pond.bathySurveys].sort((a, b) => a.date - b.date);
  const toDelete = [];
  let remaining = sorted;
  while (remaining.length > 1 && estimateBathyPayloadBytes({ ...pond, bathySurveys: remaining }) > BATHY_PAYLOAD_SAFE_BYTES) {
    toDelete.push(remaining[0]);
    remaining = remaining.slice(1);
  }
  if (!toDelete.length) { showToast('Les relevés actuels tiennent déjà sous la limite d’enregistrement cloud', 'success'); return; }
  const list = toDelete.map(s => `• ${s.label}`).join('\n');
  if (!confirm(`Supprimer ${toDelete.length} relevé(s) — le(s) plus ancien(s) — pour repasser sous la limite d'enregistrement cloud (1 Mo) ?\n\n${list}\n\nCeci ne peut pas être annulé.`)) return;
  const toDeleteIds = new Set(toDelete.map(s => s.id));
  pond.bathySurveys = pond.bathySurveys.filter(s => !toDeleteIds.has(s.id));
  const b = state.bathy;
  if (toDeleteIds.has(b.selectedSurveyId)) b.selectedSurveyId = null;
  if (toDeleteIds.has(b.compareBeforeId))  b.compareBeforeId  = null;
  if (toDeleteIds.has(b.compareAfterId))   b.compareAfterId   = null;
  persistPondSurveys();
  renderBathyTab();
  showToast(`${toDelete.length} ancien(s) relevé(s) supprimé(s) — enregistrement cloud à nouveau possible`, 'success');
}

// Énergie estimée pour un relevé de N cases — même modèle physique que computeCellCycleEnergyWh
// (descente/mesure/remontée), mais avec la puissance du moteur de sonde bathymétrique.
function computeBathySurveyEnergyWh(cellCount) {
  const fullDepth   = params.waterDepth + params.mudDepth;
  const descentTime = params.pumpDescentSpeed > 0 ? fullDepth / params.pumpDescentSpeed : 0;
  const ascentTime  = params.pumpAscentSpeed  > 0 ? fullDepth / params.pumpAscentSpeed  : 0;
  const measureTime = 2; // s — pause de mesure au contact du fond dur
  const probeW      = POWER_SPECS.bathyProbeW + POWER_SPECS.electronicsW;
  const perCellWs   = probeW * (descentTime + ascentTime + measureTime);
  return (perCellWs * cellCount) / 3600;
}

// ── Relevé réel (envoie "bathy_start" au robot, voir cmd=="bathy_start" dans aquabot_esp32.ino)
// — suivi par télémétrie (bathyState/bathyCellIdx/bathyWaterDepth/bathyMudDepth, voir
// subscribeRobotTelemetry) plutôt que par le minuteur local utilisé en simulation. Jamais testé
// sur la sonde réelle (pas encore câblée au moment d'écrire ceci) — à vérifier au premier essai
// matériel, en particulier le calage exact entre bathyCellIdx et l'arrivée de la lecture associée.
function startRealBathySurvey(type, order) {
  const busyElsewhere = _robotPresenceData?.pondId && _robotPresenceData.pondId !== state.pond.id
    && ['moving', 'pumping', 'paused'].includes(_robotPresenceData.robotState)
    && _robotLastSeenAt && (Date.now() - _robotLastSeenAt) < ROBOT_STALE_MS;
  if (busyElsewhere) {
    const otherPond = state.ponds.find(p => p.id === _robotPresenceData.pondId);
    showToast(`Le robot travaille encore sur « ${otherPond?.name || 'un autre étang'} » — arrête-le d'abord`, 'error');
    return;
  }
  if (order.length > ROBOT_MAX_PATH_CELLS) {
    showToast(`Sélection trop grande pour le robot réel (${order.length} cases, max ${ROBOT_MAX_PATH_CELLS})`, 'error');
    return;
  }

  // Même encodage compact que pathCompact (voir sendRobotCommand) — 1 décimale suffisante.
  const bathyPathCompact = order.map(idx => {
    const c = state.cells[idx];
    return c.cx.toFixed(1) + ',' + c.cy.toFixed(1);
  }).join(';');
  sendRobotCommand('bathy_start', { bathyPathCompact });

  const b = state.bathy;
  b.running         = true;
  b.real            = true;
  b.order           = order;
  b.currentStep     = 0;
  b.pendingType     = type;
  b.pendingReadings = new Array(state.cells.length).fill(null);
  b.markerIdx       = order[0];
  const seedForLevel = pondBathySeed(state.pond);
  const totalsForLevel = order.map(i => bathyTerrainTotalDepth(state.cells[i], seedForLevel));
  b.mudLevel = computeBathyFloodLevel(totalsForLevel, params.mudDepth);

  const progEl = document.getElementById('bathyScanProgress');
  if (progEl) progEl.style.display = 'flex';
  ['btnBathyBefore', 'btnBathyCheck', 'btnBathyAfter'].forEach(id => {
    const el = document.getElementById(id); if (el) el.disabled = true;
  });
  showToast(`Relevé réel "${bathyTypeLabel(type)}" envoyé au robot — ${order.length} cases`, 'success');
}

// ── Balayage animé (comme le curage : ordre en boustrophedon partant de l'ancre) ───────────
function startBathySurvey(type) {
  if (!state.pond) { showToast('Aucun étang chargé', 'error'); return; }
  if (state.bathy.running) { showToast('Un relevé est déjà en cours', 'error'); return; }
  const scanCells = state.cells.map(c => ({ ...c, completed: false }));
  const order = planPath(scanCells).filter(i => state.cells[i].selected);
  if (!order.length) { showToast('Aucune case sélectionnée', 'error'); return; }

  if (state.robotMode === 'real') {
    startRealBathySurvey(type, order);
    return;
  }

  const b = state.bathy;
  b.running         = true;
  b.order           = order;
  b.currentStep     = 0;
  b.pendingType     = type;
  b.pendingReadings = new Array(state.cells.length).fill(null);
  b.markerIdx       = order[0];
  // Niveau de nivellement de la vase calculé une seule fois pour tout le relevé (voir
  // bathySplitAtLevel) — pas par case, sinon chaque case choisirait sa propre vase locale au lieu
  // de partager un même niveau commun sur l'ensemble du balayage.
  const seedForLevel = pondBathySeed(state.pond);
  const totalsForLevel = order.map(i => bathyTerrainTotalDepth(state.cells[i], seedForLevel));
  b.mudLevel = computeBathyFloodLevel(totalsForLevel, params.mudDepth);

  const progEl = document.getElementById('bathyScanProgress');
  if (progEl) progEl.style.display = 'flex';
  ['btnBathyBefore', 'btnBathyCheck', 'btnBathyAfter'].forEach(id => {
    const el = document.getElementById(id); if (el) el.disabled = true;
  });

  b.intervalId = setInterval(bathyScanTick, BATHY_SCAN_TICK_MS);
  showToast(`Relevé "${bathyTypeLabel(type)}" démarré — ${order.length} cases`, 'success');
}

function bathyScanTick() {
  const b = state.bathy;
  if (!state.pond) { clearInterval(b.intervalId); b.running = false; return; }
  if (b.currentStep >= b.order.length) { finishBathySurvey(); return; }

  const idx  = b.order[b.currentStep];
  const cell = state.cells[idx];
  const seed = pondBathySeed(state.pond);

  let reading;
  if (b.pendingType === 'after') {
    const before = latestBathySurvey(state.pond, 'before');
    const beforeReading = (before && before.readings[idx]) || generateBathyBaseReading(cell, seed, b.mudLevel);
    reading = generateBathyAfterReading(beforeReading, cell, !!cell.completed, seed);
  } else {
    reading = generateBathyBaseReading(cell, seed, b.mudLevel);
  }
  b.pendingReadings[idx] = reading;
  b.markerIdx = idx;
  b.currentStep++;

  const pct = Math.round((b.currentStep / b.order.length) * 100);
  setText('bathyScanPct', pct + '%');
  setText('bathyScanCellLabel', `Case ${b.currentStep}/${b.order.length}`);
  const bar = document.getElementById('bathyScanBar'); if (bar) bar.style.width = pct + '%';

  renderBathyCanvas();
  updateBathyLegend();
  _updateBathyScanMarker();
}

function finishBathySurvey() {
  const b = state.bathy;
  clearInterval(b.intervalId);
  b.running = false; b.intervalId = null; b.real = false;

  const survey = {
    id: Date.now().toString(),
    type: b.pendingType,
    label: bathyTypeLabel(b.pendingType),
    date: Date.now(),
    readings: b.pendingReadings,
  };
  if (!state.pond.bathySurveys) state.pond.bathySurveys = [];
  state.pond.bathySurveys.push(survey);
  persistPondSurveys();

  b.selectedSurveyId = survey.id;
  if (survey.type === 'before') b.compareBeforeId = survey.id;
  if (survey.type === 'after')  b.compareAfterId  = survey.id;

  const progEl = document.getElementById('bathyScanProgress');
  if (progEl) progEl.style.display = 'none';
  ['btnBathyBefore', 'btnBathyCheck', 'btnBathyAfter'].forEach(id => {
    const el = document.getElementById(id); if (el) el.disabled = false;
  });
  _removeBathyScanMarker();

  showToast(`Relevé "${survey.label}" enregistré — ${b.order.length} cases`, 'success');
  renderBathyTab();
}

function cancelBathySurvey() {
  const b = state.bathy;
  if (!b.running) return;
  if (b.real) sendRobotCommand('bathy_stop');
  clearInterval(b.intervalId);
  b.running = false; b.intervalId = null; b.real = false;
  const progEl = document.getElementById('bathyScanProgress');
  if (progEl) progEl.style.display = 'none';
  ['btnBathyBefore', 'btnBathyCheck', 'btnBathyAfter'].forEach(id => {
    const el = document.getElementById(id); if (el) el.disabled = false;
  });
  _removeBathyScanMarker();
  showToast('Relevé annulé', '');
}

function deleteBathySurvey(id) {
  if (!state.pond?.bathySurveys) return;
  if (!confirm('Supprimer ce relevé ?')) return;
  state.pond.bathySurveys = state.pond.bathySurveys.filter(s => s.id !== id);
  const b = state.bathy;
  if (b.selectedSurveyId === id) b.selectedSurveyId = null;
  if (b.compareBeforeId  === id) b.compareBeforeId  = null;
  if (b.compareAfterId   === id) b.compareAfterId   = null;
  persistPondSurveys();
  renderBathyTab();
  showToast('Relevé supprimé', '');
}

// Recalcule la répartition eau/vase d'un relevé DÉJÀ enregistré, sans nouveau scan : la
// profondeur totale (eau+vase) de chaque case reste inchangée (c'est la mesure, le fond réel).
// Seule la façon dont elle se répartit entre eau et vase est recalculée : la vase comble d'abord
// les creux les plus profonds du fond réel jusqu'à un niveau commun (voir bathySplitAtLevel et
// computeBathyFloodLevel) — pas une épaisseur constante plaquée sur le relief. Sur les hauts-fonds
// (fond réel moins profond que ce niveau), il n'y a pas de vase et le fond affleure directement.
function relevelBathySurveyReadings(readings, targetMeanMud) {
  const totals = readings.map(r => r ? round3(r.water + r.mud) : null);
  const level = computeBathyFloodLevel(totals, targetMeanMud);
  return readings.map((r, i) => r ? bathySplitAtLevel(totals[i], level) : null);
}
function relevelCurrentBathySurvey() {
  const pond = state.pond;
  if (!pond) return;
  const survey = pond.bathySurveys?.find(s => s.id === state.bathy.selectedSurveyId)
              || pond.bathySurveys?.[pond.bathySurveys.length - 1];
  if (!survey) { showToast('Aucun relevé sélectionné', 'error'); return; }

  const currentMuds = survey.readings.filter(Boolean).map(r => r.mud);
  const currentAvgMud = currentMuds.length ? currentMuds.reduce((a, b) => a + b, 0) / currentMuds.length : 0.5;
  const input = prompt(
    `Profondeur moyenne de vase visée pour ce relevé (en m) ?\n\nLa profondeur totale (eau + vase) de chaque case reste inchangée (c'est la mesure du fond réel) — la vase comble d'abord les creux les plus profonds jusqu'à un niveau commun, laissant les hauts-fonds à nu, plutôt qu'une épaisseur constante partout.`,
    currentAvgMud.toFixed(2)
  );
  if (input == null) return;
  const targetMeanMud = parseFloat(String(input).replace(',', '.'));
  if (!isFinite(targetMeanMud) || targetMeanMud < 0) { showToast('Valeur invalide', 'error'); return; }

  if (!confirm(`Relisser la répartition eau/vase du relevé "${survey.label}" autour d'une moyenne de ${targetMeanMud.toFixed(2)} m de vase ?\n\nCeci modifie les données enregistrées de ce relevé.`)) return;
  survey.readings = relevelBathySurveyReadings(survey.readings, targetMeanMud);
  persistPondSurveys();
  renderBathyTab();
  showToast('Répartition eau/vase relissée pour ce relevé', 'success');
}

// ── Vue (2D / 3D), métrique affichée, sélection des relevés comparés ───────────────────────
function setBathyMode(mode) {
  state.bathy.mode = mode;
  document.getElementById('btnBathy2D')?.classList.toggle('active', mode === '2d');
  document.getElementById('btnBathy3D')?.classList.toggle('active', mode === '3d');
  const rotRow = document.getElementById('bathyRotationRow');
  if (rotRow) rotRow.style.display = mode === '3d' ? 'flex' : 'none';
  const styleRow = document.getElementById('bathy3DStyleRow');
  if (styleRow) styleRow.style.display = mode === '3d' ? 'flex' : 'none';
  const tiltRow = document.getElementById('bathyTiltRow');
  if (tiltRow) tiltRow.style.display = mode === '3d' ? 'flex' : 'none';
  const disclaimer = document.getElementById('bathyTiltDisclaimer');
  if (disclaimer) disclaimer.style.display = state.bathy.style3D === 'mesh' ? 'block' : 'none';
  const canvas = document.getElementById('bathyCanvas');
  if (canvas) canvas.style.cursor = mode === '3d' ? 'grab' : '';
  renderBathyCanvas();
}
// Rotation de la vue 3D (isométrique) — mathématiquement correcte à n'importe quel angle, voir
// bathyIsoPoint(). La vue 2D (carte Leaflet réelle) n'est volontairement pas pivotable : sans le
// plugin dédié (leaflet-rotate, non disponible ici), une simple rotation CSS désynchroniserait
// le glisser/zoom de la souris avec l'affichage — pire que pas de rotation du tout.
function setBathy3DRotation(deg) {
  state.bathy.rotation3D = parseFloat(deg) || 0;
  setText('bathyRotationVal', Math.round(state.bathy.rotation3D) + '°');
  renderBathyCanvas();
}
// NB: _syncBathyRotationUI (voir plus bas) fait la même chose que les deux lignes ci-dessus
// mais met aussi à jour le curseur — utilisé par le pivot tactile à deux doigts, qui doit
// garder le curseur synchronisé avec un angle changé par un autre geste que lui.

// Deux styles de vue 3D : "columns" (colonnes extrudées, avec fond satellite et transparence
// eau/vase) et "mesh" (surface continue triangulée + éclairage simulé, façon relevé sonar
// classique — un seul canal de profondeur à la fois). Le fond satellite est disponible dans
// les deux styles : pour "mesh", il est calé sur la même projection (rotation+inclinaison+
// échelle) que le relief lui-même — voir renderBathyMeshSatelliteFloor. L'inclinaison
// (tilt3D) est elle aussi partagée par les deux styles — voir BATHY_COLUMNS_TILT_REF_DEG pour
// comment "columns" reste identique à son rendu historique au réglage par défaut.
function setBathy3DStyle(style) {
  state.bathy.style3D = style;
  document.getElementById('btnBathy3DColumns')?.classList.toggle('active', style === 'columns');
  document.getElementById('btnBathy3DMesh')?.classList.toggle('active', style === 'mesh');
  const disclaimer = document.getElementById('bathyTiltDisclaimer');
  if (disclaimer) disclaimer.style.display = style === 'mesh' ? 'block' : 'none';
  renderBathyCanvas();
}
// Bornes du curseur d'inclinaison, partagées avec bathyMapAlphaForTilt ci-dessous.
const BATHY_TILT_MIN = 5, BATHY_TILT_MAX = 80;
function setBathy3DTilt(deg) {
  // Descendre jusqu'à une quasi vue latérale (coupe du relief) reste utile — le fond satellite
  // s'estompe désormais automatiquement à faible inclinaison (voir bathyMapAlphaForTilt), donc
  // ça ne laisse plus un grand vide gris disgracieux comme quand la carte restait pleinement
  // opaque à un angle aussi rasant.
  state.bathy.tilt3D = Math.max(BATHY_TILT_MIN, Math.min(BATHY_TILT_MAX, parseFloat(deg) || BATHY_TILT_MIN));
  setText('bathyTiltVal', Math.round(state.bathy.tilt3D) + '°');
  renderBathyCanvas();
}

// Le fond satellite s'estompe progressivement aux faibles inclinaisons (vue de relief
// spectaculaire, quasi latérale, où la carte plaquée à plat gênerait plus qu'elle n'aiderait) et
// reste bien visible aux fortes inclinaisons (vue plus "de dessus", où elle sert surtout de
// repère d'orientation réelle) — même comportement pour les styles Colonnes et Surface lisse.
const BATHY_MAP_ALPHA_AT_MIN_TILT = 0.05, BATHY_MAP_ALPHA_AT_MAX_TILT = 1;
function bathyMapAlphaForTilt(tiltDeg) {
  const t = Math.max(0, Math.min(1, (tiltDeg - BATHY_TILT_MIN) / (BATHY_TILT_MAX - BATHY_TILT_MIN)));
  return BATHY_MAP_ALPHA_AT_MIN_TILT + t * (BATHY_MAP_ALPHA_AT_MAX_TILT - BATHY_MAP_ALPHA_AT_MIN_TILT);
}

// ── Zoom / pan / rotation à la souris et au doigt sur la vue 3D isométrique ────────────────
// Un canevas personnalisé n'a pas de zoom/pan natif comme Leaflet : on l'implémente à la main,
// comme une transform globale appliquée par renderBathyCanvas() par-dessus l'ajustement
// automatique de computeBathyIsoLayout (qui reste le cadrage de départ, zoom=1/pan=0).
const BATHY_ZOOM_MIN = 0.15, BATHY_ZOOM_MAX = 6;

function _syncBathyRotationUI(deg) {
  setText('bathyRotationVal', Math.round(deg) + '°');
  const slider = document.getElementById('bathyRotationSlider');
  if (slider) slider.value = deg;
}

function resetBathy3DView() {
  state.bathy.zoom3D = 1;
  state.bathy.pan3D = { x: 0, y: 0 };
  renderBathyCanvas();
}

// Renvoie le point en pixels CSS/logiques (pas les pixels du bitmap du canevas) — le repère
// utilisé par tout le calcul de layout 3D (fitScale/offX/offY, pan3D...). Sans cette distinction,
// un canevas dont le bitmap est mis à l'échelle DPR (voir dash3DPixelRatio) ferait dériver tout
// le hit-test/pan/zoom d'un facteur dpr par rapport au repère réellement utilisé pour le rendu.
function _bathyCanvasPoint(e, canvas) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: e.clientX - rect.left,
    y: e.clientY - rect.top,
  };
}

// Zoom centré sur un point écran donné (curseur ou milieu du pincement) — recalcule le pan
// pour que ce point reste visuellement fixe pendant le zoom, comme une carte/visionneuse photo.
// Point écran (en pixels CSS/logiques) → coordonnées "locales", c'est-à-dire dans le repère
// utilisé par computeBathyIsoLayout/renderBathy3DMesh AVANT la transform zoom/pan utilisateur
// appliquée par renderBathyCanvas — inverse exact de cette transform. W/H viennent de la taille
// CSS affichée (getBoundingClientRect), pas de canvas.width/height qui peuvent être mis à
// l'échelle DPR (voir dash3DPixelRatio) et ne représentent alors plus ce même repère logique.
function _bathy3DScreenToLocal(sx, sy, canvas) {
  const { zoom3D, pan3D } = state.bathy;
  const rect = canvas.getBoundingClientRect();
  const W = rect.width, H = rect.height;
  return {
    x: (sx - W / 2 - pan3D.x) / zoom3D + W / 2,
    y: (sy - H / 2 - pan3D.y) / zoom3D + H / 2,
  };
}

// Hit-test pour le mode Vue en 3D "Colonnes" : reconstruit le même layout iso qu'au rendu
// (même angle, même formule d'offset selon la métrique) et cherche la case projetée la plus
// proche du clic, dans un rayon raisonnable (sinon : clic hors du relief, on ignore).
function _bathyHitTest3DColumns(px, py, W, H) {
  const theta = state.bathy.rotation3D, maxH = 70, metric = state.bathy.metric;
  const tiltDeg = state.bathy.tilt3D;
  const heightFactor = Math.cos(tiltDeg * Math.PI / 180) / Math.cos(BATHY_COLUMNS_TILT_REF_DEG * Math.PI / 180);
  const layout = computeBathyIsoLayout(W, H, theta, maxH * heightFactor, tiltDeg);
  let offX, offY;
  if (metric === 'total') {
    offX = W / 2 - (layout.minIx + layout.maxIx) / 2;
    offY = H * 0.32 - (layout.minIy + layout.maxIy) / 2;
  } else {
    offX = W / 2 - (layout.minIx + layout.maxIx) / 2;
    offY = H * 0.78 - (layout.minIy + layout.maxIy) / 2 - (maxH * heightFactor) / 2;
  }
  const values = computeBathyDisplayValues();
  if (!values) return null;
  let best = null, bestDist = Infinity;
  for (const p of layout.pts) {
    if (values[p.i] == null) continue;
    const d = Math.hypot(p.ix + offX - px, p.iy + offY - py);
    if (d < bestDist) { bestDist = d; best = p.i; }
  }
  const thresh = Math.max(layout.tileW, layout.tileH) * 1.6;
  return bestDist <= thresh ? best : null;
}

// Hit-test pour le mode Vue en 3D "Surface lisse" : réutilise le layout mis en cache par le
// dernier rendu du maillage (state.bathy._meshLayout, voir renderBathy3DMesh) et la même
// fonction de projection que les sommets du maillage — sinon disponible qu'après un premier
// rendu (toujours le cas ici, le canevas est déjà affiché avant qu'un clic soit possible).
function _bathyHitTest3DMesh(px, py) {
  const L = state.bathy._meshLayout;
  if (!L || !state.pond) return null;
  const thetaRad = state.bathy.rotation3D * Math.PI / 180;
  const tiltRad  = state.bathy.tilt3D     * Math.PI / 180;
  const cs = params.cellSize;
  const values = computeBathyDisplayValues();
  if (!values) return null;
  // En "profondeur totale", le rendu du socle utilise (val - totalMin) comme référence, pas val
  // brut (voir renderBathy3DMeshStacked) — sans reproduire ce même décalage ici, le clic visait
  // une position différente de ce qui est réellement affiché.
  const valOffset = L.totalMin != null ? L.totalMin : 0;
  let best = null, bestDist = Infinity;
  state.cells.forEach((c, i) => {
    if (values[i] == null) return;
    const p = bathyMeshProjectXY(c.col, c.row, values[i] - valOffset, thetaRad, tiltRad, L.heightScale, cs);
    const x = p.x * L.fitScale + L.offX, y = p.y * L.fitScale + L.offY;
    const d = Math.hypot(x - px, y - py);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  const thresh = Math.max(8, cs * L.fitScale * 0.7);
  return bestDist <= thresh ? best : null;
}

// Point d'entrée commun clic (souris/tactile) en 3D — routé vers le hit-test du style actif.
function _handleBathy3DClick(clientX, clientY, canvas) {
  if (!state.pond) return;
  const rect = canvas.getBoundingClientRect();
  const raw = { x: clientX - rect.left, y: clientY - rect.top };
  const local = _bathy3DScreenToLocal(raw.x, raw.y, canvas);
  const idx = state.bathy.style3D === 'mesh'
    ? _bathyHitTest3DMesh(local.x, local.y)
    : _bathyHitTest3DColumns(local.x, local.y, rect.width, rect.height);
  if (idx != null) showBathyCellInfo(idx); else closeBathyCellInfo();
}

function _zoomBathy3DAt(px, py, canvas, factor, renderFn = renderBathyCanvas) {
  const b = state.bathy;
  const oldZoom = b.zoom3D;
  const newZoom = Math.max(BATHY_ZOOM_MIN, Math.min(BATHY_ZOOM_MAX, oldZoom * factor));
  if (newZoom === oldZoom) return;
  const rect = canvas.getBoundingClientRect();
  const W = rect.width, H = rect.height;
  const wx = (px - W / 2 - b.pan3D.x) / oldZoom;
  const wy = (py - H / 2 - b.pan3D.y) / oldZoom;
  b.pan3D.x = px - W / 2 - wx * newZoom;
  b.pan3D.y = py - H / 2 - wy * newZoom;
  b.zoom3D = newZoom;
  renderFn();
}

let _bathy3DDrag  = null; // glisser souris
let _bathy3DTouch = null; // glisser/pincer tactile

function _initBathy3DPanZoomEvents() {
  const canvas = document.getElementById('bathyCanvas');
  if (!canvas) return;

  canvas.addEventListener('wheel', e => {
    if (state.bathy.mode !== '3d') return;
    e.preventDefault();
    const p = _bathyCanvasPoint(e, canvas);
    _zoomBathy3DAt(p.x, p.y, canvas, e.deltaY < 0 ? 1.12 : 1 / 1.12);
  }, { passive: false });

  canvas.addEventListener('mousedown', e => {
    if (state.bathy.mode !== '3d' || e.button !== 0) return;
    _bathy3DDrag = { startX: e.clientX, startY: e.clientY, panX: state.bathy.pan3D.x, panY: state.bathy.pan3D.y };
    canvas.style.cursor = 'grabbing';
  });
  window.addEventListener('mousemove', e => {
    if (!_bathy3DDrag) return;
    state.bathy.pan3D.x = _bathy3DDrag.panX + (e.clientX - _bathy3DDrag.startX);
    state.bathy.pan3D.y = _bathy3DDrag.panY + (e.clientY - _bathy3DDrag.startY);
    renderBathyCanvas();
  });
  window.addEventListener('mouseup', e => {
    if (_bathy3DDrag) {
      // Distinction clic/glisser : un déplacement minime depuis le mousedown est traité comme
      // un clic (fiche d'info en mode Vue) plutôt qu'un geste de pan, pour rester utilisable
      // sans que le moindre tremblement de souris ne fasse rater le clic.
      const moved = Math.hypot(e.clientX - _bathy3DDrag.startX, e.clientY - _bathy3DDrag.startY);
      _bathy3DDrag = null;
      canvas.style.cursor = state.bathy.mode === '3d' ? 'grab' : '';
      if (moved < 6 && state.bathy.mode === '3d') _handleBathy3DClick(e.clientX, e.clientY, canvas);
    }
  });

  canvas.addEventListener('touchstart', e => {
    if (state.bathy.mode !== '3d') return;
    if (e.touches.length === 1) {
      const t = e.touches[0];
      _bathy3DTouch = { mode: 'pan', x: t.clientX, y: t.clientY, panX: state.bathy.pan3D.x, panY: state.bathy.pan3D.y };
    } else if (e.touches.length === 2) {
      const [a, b] = e.touches;
      _bathy3DTouch = {
        mode: 'pinch',
        dist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
        zoom: state.bathy.zoom3D,
        // Angle initial entre les deux doigts — tourner les doigts l'un autour de l'autre
        // (comme pivoter une photo) fait tourner la vue 3D, en plus du pincement pour zoomer.
        angle: Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX) * 180 / Math.PI,
        rotation: state.bathy.rotation3D,
      };
    }
  }, { passive: true });

  canvas.addEventListener('touchmove', e => {
    if (state.bathy.mode !== '3d' || !_bathy3DTouch) return;
    if (_bathy3DTouch.mode === 'pan' && e.touches.length === 1) {
      const t = e.touches[0];
      state.bathy.pan3D.x = _bathy3DTouch.panX + (t.clientX - _bathy3DTouch.x);
      state.bathy.pan3D.y = _bathy3DTouch.panY + (t.clientY - _bathy3DTouch.y);
      renderBathyCanvas();
    } else if (_bathy3DTouch.mode === 'pinch' && e.touches.length === 2) {
      const [a, b] = e.touches;
      const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
      state.bathy.zoom3D = Math.max(BATHY_ZOOM_MIN, Math.min(BATHY_ZOOM_MAX, _bathy3DTouch.zoom * (dist / _bathy3DTouch.dist)));

      const angle = Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX) * 180 / Math.PI;
      let rotation = (_bathy3DTouch.rotation + (angle - _bathy3DTouch.angle)) % 360;
      if (rotation < 0) rotation += 360;
      state.bathy.rotation3D = rotation;
      _syncBathyRotationUI(rotation);

      renderBathyCanvas();
    }
    e.preventDefault();
  }, { passive: false });

  canvas.addEventListener('touchend', e => {
    // Tap (déplacement minime depuis touchstart, un seul doigt) = clic → fiche d'info, comme
    // pour la souris ; un vrai glisser/pincement ne déclenche pas la fiche.
    if (_bathy3DTouch && _bathy3DTouch.mode === 'pan' && e.changedTouches.length) {
      const t = e.changedTouches[0];
      const moved = Math.hypot(t.clientX - _bathy3DTouch.x, t.clientY - _bathy3DTouch.y);
      if (moved < 8) _handleBathy3DClick(t.clientX, t.clientY, canvas);
    }
    _bathy3DTouch = null;
  });
}
function setBathyMetric(metric) {
  state.bathy.metric = metric;
  const diffRow = document.getElementById('bathyDiffRow');
  if (diffRow) diffRow.style.display = metric === 'diff' ? 'flex' : 'none';
  renderBathyCanvas();
  updateBathyLegend();
}
function setBathySurvey(id) {
  state.bathy.selectedSurveyId = id;
  renderBathyCanvas();
  updateBathyLegend();
  updateBathySurveyStats();
}
function setBathyCompare(which, id) {
  if (which === 'before') state.bathy.compareBeforeId = id;
  else state.bathy.compareAfterId = id;
  renderBathyCanvas();
  updateBathyLegend();
  updateBathyCompareStats();
}

function getBathyMetricValue(reading, metric) {
  if (!reading) return null;
  if (metric === 'water') return reading.water;
  if (metric === 'mud')   return reading.mud;
  if (metric === 'total') return reading.water + reading.mud;
  return null;
}
function computeBathyDisplayValues() {
  const pond = state.pond, b = state.bathy;
  if (!pond) return null;
  if (b.metric === 'diff') {
    const before = pond.bathySurveys?.find(s => s.id === b.compareBeforeId);
    const after  = pond.bathySurveys?.find(s => s.id === b.compareAfterId);
    if (!before || !after) return null;
    return state.cells.map((c, i) => {
      const rb = before.readings[i], ra = after.readings[i];
      return (rb && ra) ? Math.max(0, rb.mud - ra.mud) : null;
    });
  }
  const survey = pond.bathySurveys?.find(s => s.id === b.selectedSurveyId)
              || pond.bathySurveys?.[pond.bathySurveys.length - 1];
  if (!survey) return null;
  return state.cells.map((c, i) => getBathyMetricValue(survey.readings[i], b.metric));
}
// Lectures brutes {water,mud} du relevé actuellement affiché — utilisé par la vue 3D empilée
// "profondeur totale" (voir renderBathy3DStacked), qui a besoin des deux composantes séparément.
function computeBathyRawReadings() {
  const pond = state.pond, b = state.bathy;
  if (!pond) return null;
  const survey = pond.bathySurveys?.find(s => s.id === b.selectedSurveyId)
              || pond.bathySurveys?.[pond.bathySurveys.length - 1];
  return survey ? survey.readings : null;
}

// ── Fiche d'information d'une case (mode Vue) — coordonnées + profondeurs du relevé affiché,
// plus la comparaison avant/après si les deux relevés existent pour cette case. Disponible en
// 2D (carte réelle ou repli canevas) et en 3D (colonnes ou surface lisse) — voir les points
// d'entrée showBathyCellInfo() (appelé après un hit-test propre à chaque vue).
function bathyCellInfoHTML(idx) {
  const cell = state.cells[idx];
  const pond = state.pond;
  if (!cell || !pond) return '';
  const fmt = v => v.toFixed(2) + ' m';

  let html = `<div class="bathy-cell-info-coords">Case (col ${cell.col}, ligne ${cell.row}) — ${cell.cx.toFixed(1)} m, ${cell.cy.toFixed(1)} m</div>`;

  const survey = pond.bathySurveys?.find(s => s.id === state.bathy.selectedSurveyId)
              || pond.bathySurveys?.[pond.bathySurveys.length - 1];
  const current = survey ? survey.readings[idx] : null;
  if (current) {
    html += `<div class="bathy-cell-info-row"><span>💧 Eau</span><b>${fmt(current.water)}</b></div>`;
    html += `<div class="bathy-cell-info-row"><span>🟤 Vase</span><b>${fmt(current.mud)}</b></div>`;
  } else {
    html += `<div class="bathy-cell-info-empty">Aucun relevé pour cette case.</div>`;
  }

  const before = latestBathySurvey(pond, 'before');
  const after  = latestBathySurvey(pond, 'after');
  const rb = before?.readings[idx], ra = after?.readings[idx];
  if (rb || ra) {
    html += `<div class="bathy-cell-info-sep"></div>`;
    if (rb) html += `<div class="bathy-cell-info-row"><span>📍 Avant — eau / vase</span><b>${rb.water.toFixed(2)} / ${rb.mud.toFixed(2)} m</b></div>`;
    if (ra) html += `<div class="bathy-cell-info-row"><span>✅ Après — eau / vase</span><b>${ra.water.toFixed(2)} / ${ra.mud.toFixed(2)} m</b></div>`;
    if (rb && ra) {
      // Diff calculée à partir des valeurs déjà arrondies à 2 décimales (celles affichées
      // ci-dessus) — sinon l'utilisateur voit deux nombres qui ne "s'additionnent" pas
      // exactement à cause du bruit de précision flottante sous-jacent.
      const rbMud = Math.round(rb.mud * 100) / 100, raMud = Math.round(ra.mud * 100) / 100;
      const diffMud = rbMud - raMud;
      const sign = diffMud >= 0 ? '−' : '+';
      html += `<div class="bathy-cell-info-row bathy-cell-info-diff"><span>Vase retirée</span><b>${sign}${Math.abs(diffMud).toFixed(2)} m</b></div>`;
    }
  }
  return html;
}
function showBathyCellInfo(idx) {
  const card = document.getElementById('bathyCellInfo');
  const body = document.getElementById('bathyCellInfoBody');
  if (!card || !body) return;
  body.innerHTML = bathyCellInfoHTML(idx);
  card.style.display = 'block';
}
function closeBathyCellInfo() {
  const card = document.getElementById('bathyCellInfo');
  if (card) card.style.display = 'none';
}

// ── Échelle de couleurs — plusieurs jeux de couleurs sélectionnables ───────────────────────
// "classic" garde une teinte HSL dédiée par métrique (bleu eau / brun vase / sarcelle total /
// vert différence). "rainbow"/"viridis" sont des dégradés multi-teintes universels (mêmes
// couleurs quelle que soit la métrique), calqués sur les logiciels de bathymétrie classiques
// (rouge/orange peu profond → bleu foncé profond, voir légende).
const BATHY_HSL_SCALES = {
  water: { h0: 205, h1: 215, s: 70, lMin: 84, lMax: 30 },
  mud:   { h0: 38,  h1: 22,  s: 62, lMin: 84, lMax: 24 },
  total: { h0: 172, h1: 190, s: 55, lMin: 84, lMax: 26 },
  diff:  { h0: 140, h1: 140, s: 55, lMin: 90, lMax: 30 },
};
const BATHY_PALETTES = {
  classic: { label: 'Classique (bleu / brun)', kind: 'per-metric' },
  rainbow: {
    label: 'Bathymétrique (arc-en-ciel)', kind: 'stops',
    stops: [
      [0.00, '#c62828'], [0.15, '#ef6c00'], [0.30, '#fdd835'],
      [0.45, '#9ccc65'], [0.60, '#26a69a'], [0.75, '#29b6f6'],
      [0.90, '#1565c0'], [1.00, '#0d1b6e'],
    ],
  },
  viridis: {
    label: 'Viridis', kind: 'stops',
    stops: [
      [0.00, '#440154'], [0.25, '#3b528b'], [0.50, '#21908c'],
      [0.75, '#5dc963'], [1.00, '#fde725'],
    ],
  },
};

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360;
  const a = s * Math.min(l, 1 - l);
  const f = n => {
    const k = (n + h * 12) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255 };
}
function lerpRgb(c0, c1, t) {
  return { r: c0.r + (c1.r - c0.r) * t, g: c0.g + (c1.g - c0.g) * t, b: c0.b + (c1.b - c0.b) * t };
}
function rgbCss(c) { return `rgb(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)})`; }
function rgbShade(c, factor) { return { r: c.r * factor, g: c.g * factor, b: c.b * factor }; }

// Couleur (objet {r,g,b}) pour une métrique donnée et une fraction [0,1] de sa plage de valeurs,
// selon la palette actuellement choisie (state.bathy.palette).
function bathyColorRGB(metric, frac) {
  frac = Math.max(0, Math.min(1, frac));
  const palette = BATHY_PALETTES[state.bathy.palette] || BATHY_PALETTES.classic;
  if (palette.kind === 'per-metric') {
    const s = BATHY_HSL_SCALES[metric] || BATHY_HSL_SCALES.mud;
    const h = s.h0 + (s.h1 - s.h0) * frac;
    const l = (s.lMin + (s.lMax - s.lMin) * frac) / 100;
    return hslToRgb(h, s.s / 100, l);
  }
  const stops = palette.stops;
  for (let i = 0; i < stops.length - 1; i++) {
    const [f0, c0] = stops[i], [f1, c1] = stops[i + 1];
    if (frac >= f0 && frac <= f1) return lerpRgb(hexToRgb(c0), hexToRgb(c1), (frac - f0) / ((f1 - f0) || 1));
  }
  return hexToRgb(stops[stops.length - 1][1]);
}
function bathyColorForFrac(metric, frac) { return rgbCss(bathyColorRGB(metric, frac)); }

// Dégradé CSS multi-arrêts pour la légende, cohérent avec la palette/métrique choisie
function bathyLegendGradientCSS(metric) {
  const steps = 8;
  const stops = [];
  for (let i = 0; i <= steps; i++) {
    const frac = i / steps;
    stops.push(`${rgbCss(bathyColorRGB(metric, frac))} ${(frac * 100).toFixed(0)}%`);
  }
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

function bathyMetricUnit(metric)  { return metric === 'diff' ? 'm retirés' : 'm'; }
function bathyMetricLabel(metric) {
  return { water: "Profondeur d'eau", mud: 'Profondeur de vase', total: 'Profondeur totale', diff: 'Vase retirée' }[metric] || '';
}
function setBathyPalette(palette) {
  state.bathy.palette = palette;
  document.querySelectorAll('.bathy-palette-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.palette === palette));
  renderBathyCanvas();
  updateBathyLegend();
  if (_leafletMapBathy) _updateBathyCellStyles();
  if (state.dash3D.active) renderDash3D();
}

// Aperçus de couleurs des 3 boutons de palette (voir index.html) — construits une fois au
// chargement à partir de BATHY_PALETTES/BATHY_HSL_SCALES (source unique), plutôt que de dupliquer
// les valeurs de couleur dans le HTML : un simple nom dans une liste déroulante n'indiquait pas à
// quoi ressemblait réellement chaque palette avant de la choisir.
function initBathyPaletteButtons() {
  const stopsToGradient = stops => `linear-gradient(90deg, ${stops.map(([f, c]) => `${c} ${f * 100}%`).join(', ')})`;
  const waterC = f => rgbCss(bathyColorRGBForScale(BATHY_HSL_SCALES.water, f));
  const mudC   = f => rgbCss(bathyColorRGBForScale(BATHY_HSL_SCALES.mud, f));
  // "Classique" module la teinte par métrique (bleu pour l'eau, brun pour la vase) plutôt qu'une
  // seule échelle fixe — l'aperçu montre donc les deux còte à còte, fidèle au nom "bleu / brun".
  for (const prefix of ['bathyPaletteSwatch', 'dash3DPaletteSwatch']) {
    const rainbow = document.getElementById(prefix + 'Rainbow');
    if (rainbow) rainbow.style.background = stopsToGradient(BATHY_PALETTES.rainbow.stops);
    const viridis = document.getElementById(prefix + 'Viridis');
    if (viridis) viridis.style.background = stopsToGradient(BATHY_PALETTES.viridis.stops);
    const classic = document.getElementById(prefix + 'Classic');
    if (classic) classic.style.background = `linear-gradient(90deg, ${waterC(0)} 0%, ${waterC(1)} 46%, ${mudC(0)} 54%, ${mudC(1)} 100%)`;
  }
}
function bathyColorRGBForScale(s, frac) {
  const h = s.h0 + (s.h1 - s.h0) * frac;
  const l = (s.lMin + (s.lMax - s.lMin) * frac) / 100;
  return hslToRgb(h, s.s / 100, l);
}

// ── Rendu canevas (2D à plat ou 3D isométrique — pas de WebGL, juste un canevas 2D extrudé) ─
// Vue 2D : vraie carte satellite/plan (Leaflet, mêmes fonds que le tableau de bord) quand
// l'étang a une position GPS valide — zoom/pan natifs, à l'échelle. Sans position (repli), un
// rendu canevas simple est utilisé à la place. La vue 3D reste toujours un rendu canevas isométrique.
function renderBathyCanvas() {
  const pond = state.pond;
  const wrap = document.getElementById('bathyCanvasWrap');
  const canvas = document.getElementById('bathyCanvas');
  const leafletDiv = document.getElementById('leaflet-container-bathy');
  if (!wrap || !canvas) return;
  if (!wrap.clientWidth) return; // onglet caché — rien à dessiner pour l'instant

  const values = pond ? computeBathyDisplayValues() : null;
  const empty = document.getElementById('bathyEmptyState');
  if (empty) empty.style.display = values ? 'none' : 'flex';

  const defined = values ? values.filter(v => v != null) : [];
  state.bathy._lastMin = defined.length ? Math.min(...defined) : null;
  state.bathy._lastMax = defined.length ? Math.max(...defined) : null;

  // Repli sur le rendu canevas si Leaflet n'a pas pu charger (CDN indisponible) — mieux qu'une
  // zone vide silencieuse.
  const useLeaflet = state.bathy.mode === '2d' && pond && isValidOrigin(pond.origin) && typeof L !== 'undefined';
  if (leafletDiv) leafletDiv.style.display = useLeaflet ? 'block' : 'none';
  canvas.style.display = useLeaflet ? 'none' : 'block';

  if (useLeaflet) {
    initLeafletMapBathy();
    _updateBathyCellStyles();
    return;
  }

  canvas.width  = wrap.clientWidth;
  canvas.height = wrap.clientHeight || 320;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (!pond || !defined.length) return;

  const min = state.bathy._lastMin;
  const range = (state.bathy._lastMax - min) || (Math.abs(state.bathy._lastMax) || 1) * 0.05 || 1;

  if (state.bathy.mode === '3d') {
    // Zoom/pan utilisateur — appliqués comme une transform globale autour du centre du
    // canevas, par-dessus la mise à l'échelle automatique de computeBathyIsoLayout (qui reste
    // le point de départ par défaut). Voir _initBathy3DPanZoomEvents pour les gestes.
    const { zoom3D, pan3D } = state.bathy;
    ctx.save();
    ctx.translate(canvas.width / 2 + pan3D.x, canvas.height / 2 + pan3D.y);
    ctx.scale(zoom3D, zoom3D);
    ctx.translate(-canvas.width / 2, -canvas.height / 2);
    state.bathy._floorTilesDrawn = 0;
    if (state.bathy.style3D === 'mesh') renderBathy3DMesh(ctx, canvas.width, canvas.height, values, min, range);
    else                                 renderBathy3D(ctx, canvas.width, canvas.height, values, min, range);
    ctx.restore();
    // Le voile d'assombrissement du fond satellite se dessine hors de la transform zoom/pan
    // (espace identité) pour toujours couvrir tout le canevas physique, quel que soit le niveau
    // de zoom/pan courant.
    if (state.bathy._floorTilesDrawn) {
      ctx.fillStyle = 'rgba(8,12,20,0.32)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  } else {
    renderBathy2D(ctx, canvas.width, canvas.height, values, min, range);
  }
}

// Repli sans position GPS : rendu canevas 2D simple (mêmes couleurs, pas de fond satellite,
// pas de zoom/pan — juste le contour de l'étang à plat).
// Transform monde→écran du repli canevas (2D sans position GPS) — factorisé pour rester
// identique entre le dessin (renderBathy2D) et la détection de clic (_initBathyCanvasSelectionEvents).
function _bathyCanvasFallbackTransform(W, H) {
  const bbox = getPondBbox(state.pond);
  const bw = (bbox.maxX - bbox.minX) || 1, bh = (bbox.maxY - bbox.minY) || 1;
  const scale = Math.min(W / bw, H / bh) * 0.9;
  const offX = W / 2 - ((bbox.minX + bbox.maxX) / 2) * scale;
  const offY = H / 2 + ((bbox.minY + bbox.maxY) / 2) * scale;
  return {
    scale,
    toScreen: (x, y) => ({ x: x * scale + offX, y: offY - y * scale }),
    toWorld:  (sx, sy) => ({ x: (sx - offX) / scale, y: (offY - sy) / scale }),
  };
}

function renderBathy2D(ctx, W, H, values, min, range) {
  const { scale, toScreen } = _bathyCanvasFallbackTransform(W, H);
  const cs = params.cellSize, cpx = cs * scale, metric = state.bathy.metric;

  state.cells.forEach((cell, i) => {
    const v = values[i];
    const s = toScreen(cell.cx - cs / 2, cell.cy + cs / 2);
    if (v == null) ctx.fillStyle = 'rgba(255,255,255,0.04)';
    else ctx.fillStyle = bathyColorForFrac(metric, Math.max(0, Math.min(1, (v - min) / range)));
    ctx.fillRect(s.x, s.y, cpx, cpx);
    if (cell.selected) {
      ctx.strokeStyle = '#0ea5e9'; ctx.lineWidth = Math.max(1, cpx * 0.08);
      ctx.strokeRect(s.x, s.y, cpx, cpx);
    }
  });

  ctx.beginPath();
  state.pond.polygon.forEach((p, i) => {
    const s = toScreen(p.x, p.y);
    i === 0 ? ctx.moveTo(s.x, s.y) : ctx.lineTo(s.x, s.y);
  });
  ctx.closePath();
  ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1.5; ctx.stroke();

  if (state.bathy.running && state.bathy.markerIdx != null) {
    const cell = state.cells[state.bathy.markerIdx];
    if (cell) {
      const s = toScreen(cell.cx, cell.cy);
      ctx.beginPath(); ctx.arc(s.x, s.y, Math.max(4, cpx * 0.35), 0, Math.PI * 2);
      ctx.fillStyle = '#f59e0b'; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }
}

// Sélection au clic sur le repli canevas (étang sans position GPS, ou Leaflet indisponible) —
// quand la vraie carte est utilisée, c'est _addSelectionHandlersBathy() qui gère la sélection.
function _initBathyCanvasSelectionEvents() {
  const canvas = document.getElementById('bathyCanvas');
  if (!canvas) return;
  canvas.addEventListener('click', e => {
    if (state.bathy.mode !== '2d' || !state.pond) return;
    if (isValidOrigin(state.pond.origin) && typeof L !== 'undefined') return; // géré par la carte Leaflet
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    const { toWorld } = _bathyCanvasFallbackTransform(canvas.width, canvas.height);
    const w = toWorld(sx, sy);
    const hcs = params.cellSize / 2;
    const idx = state.cells.findIndex(c => Math.abs(c.cx - w.x) <= hcs && Math.abs(c.cy - w.y) <= hcs);

    if (state.view.mode === 'view') {
      if (idx !== -1) showBathyCellInfo(idx); else closeBathyCellInfo();
      return;
    }
    if (state.view.mode !== 'select' || idx === -1) return;
    const cell = state.cells[idx];
    if (cell.reachable === false) return;
    cell.selected = !cell.selected;
    renderBathyCanvas();
    renderAllPondCanvases();
    if (_satModeDash && typeof L !== 'undefined') _rebuildCellLayersDash();
    debouncedSaveSelection();
  });
}

// Projection isométrique paramétrée par un angle de vue (rotation autour de l'axe vertical) —
// rotation continue mathématiquement correcte : on tourne les coordonnées de grille (col,row)
// AVANT d'appliquer l'aplatissement iso fixe (tileW/tileH), plutôt que de tourner les points déjà
// projetés (ce qui déformerait la vue à tout angle qui n'est pas un multiple de 90°).
// Réglage par défaut du curseur d'inclinaison partagé (state.bathy.tilt3D) — à cette valeur,
// le style "Colonnes" reproduit EXACTEMENT son rendu iso fixe historique (aucune régression
// pour qui ne touche pas le curseur). L'ajuster change la "pente" du plan de sol (comme pour
// le style Surface lisse), voir tiltFactor ci-dessous.
const BATHY_COLUMNS_TILT_REF_DEG = 28;
function bathyIsoPoint(col, row, thetaDeg, tileW, tileH, tiltDeg = BATHY_COLUMNS_TILT_REF_DEG) {
  const rad = thetaDeg * Math.PI / 180;
  const rx = col * Math.cos(rad) - row * Math.sin(rad);
  const ry = col * Math.sin(rad) + row * Math.cos(rad);
  const tiltFactor = Math.sin(tiltDeg * Math.PI / 180) / Math.sin(BATHY_COLUMNS_TILT_REF_DEG * Math.PI / 180);
  return { ix: rx * tileW, iy: ry * tileH * tiltFactor };
}

// La rotation change la forme de l'empreinte projetée à l'écran (une grille rectangulaire
// tournée peut devenir bien plus large ou plus haute) : on calcule donc une échelle de tuile
// adaptée à l'angle courant pour que l'étang tienne toujours dans le canevas, quel que soit
// l'angle de vue — sans ça, certains angles débordaient hors cadre.
function computeBathyIsoLayout(W, H, thetaDeg, maxH, tiltDeg = BATHY_COLUMNS_TILT_REF_DEG) {
  const unitW = 2, unitH = 1;
  const rawPts = state.cells.map(c => bathyIsoPoint(c.col, c.row, thetaDeg, unitW, unitH, tiltDeg));
  const rxs = rawPts.map(p => p.ix), rys = rawPts.map(p => p.iy);
  const spanX = (Math.max(...rxs) - Math.min(...rxs)) || 1;
  const spanY = (Math.max(...rys) - Math.min(...rys)) || 1;
  const availW = W * 0.90;
  const availH = Math.max(40, H * 0.85 - maxH);
  const fitScale = Math.max(1.5, Math.min(availW / spanX, availH / spanY));
  const tileW = unitW * fitScale, tileH = unitH * fitScale;

  const pts = state.cells.map((c, i) => {
    const { ix, iy } = bathyIsoPoint(c.col, c.row, thetaDeg, tileW, tileH, tiltDeg);
    return { ix, iy, c, i };
  });
  const pxs = pts.map(p => p.ix), pys = pts.map(p => p.iy);
  return {
    tileW, tileH, pts,
    minIx: Math.min(...pxs), maxIx: Math.max(...pxs),
    minIy: Math.min(...pys), maxIy: Math.max(...pys),
  };
}

// ── Fond satellite plaqué sur le plan de sol isométrique 3D ────────────────────────────────
// Principe : une tuile satellite est une image carrée alignée nord/est en lat/lng. Le plan de
// sol isométrique est une transformation LINÉAIRE des mètres locaux (voir bathyIsoPoint), donc
// l'image d'un rectangle par cette transformation est un parallélogramme — exactement ce que
// canvas sait dessiner nativement via setTransform (3 coins suffisent, le 4ème est impliqué).
// Pas de déformation manuelle pixel par pixel : c'est canvas qui fait l'interpolation.
function lonLatToTileXY(lng, lat, z) {
  const n = 2 ** z;
  const x = (lng + 180) / 360 * n;
  const latRad = lat * Math.PI / 180;
  const y = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;
  return { x, y };
}
function tileXYToLonLat(tx, ty, z) {
  const n = 2 ** z;
  const lng = tx / n * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n)));
  return { lng, lat: latRad * 180 / Math.PI };
}

const _bathy3DTileCache = new Map(); // "z/x/y" → { img, loaded, failed, tx, ty, z }
let _bathy3DTileList     = [];
let _bathy3DTilesReady   = false;
let _bathy3DTileZ        = null;
let _bathy3DTilesPondId  = null;

// Récupère (une seule fois par étang) les tuiles couvrant l'emprise de l'étang, au zoom natif
// maximal du fond de carte choisi (mêmes fonds que le tableau de bord/la carte 2D). Un étang
// résidentiel classique ne demande que quelques tuiles à ce zoom.
function ensureBathy3DTiles() {
  const pond = state.pond;
  if (!pond || !isValidOrigin(pond.origin)) { _bathy3DTileList = []; return; }
  const style = MAP_STYLES[_currentMapStyle];
  const z = style.maxNativeZoom;
  if (_bathy3DTilesPondId === pond.id && _bathy3DTileZ === z && _bathy3DTilesReady) return;
  _bathy3DTilesPondId = pond.id; _bathy3DTileZ = z;

  const bbox = getPondBbox(pond);
  const corners = [
    { x: bbox.minX, y: bbox.minY }, { x: bbox.maxX, y: bbox.minY },
    { x: bbox.minX, y: bbox.maxY }, { x: bbox.maxX, y: bbox.maxY },
  ].map(p => metersToLatLng(p.x, p.y)).filter(Boolean);
  if (!corners.length) { _bathy3DTileList = []; return; }

  let minTx = Infinity, maxTx = -Infinity, minTy = Infinity, maxTy = -Infinity;
  corners.forEach(c => {
    const t = lonLatToTileXY(c.lng, c.lat, z);
    minTx = Math.min(minTx, Math.floor(t.x)); maxTx = Math.max(maxTx, Math.floor(t.x));
    minTy = Math.min(minTy, Math.floor(t.y)); maxTy = Math.max(maxTy, Math.floor(t.y));
  });
  minTx--; minTy--; maxTx++; maxTy++; // marge d'une tuile pour ne pas couper les bords

  // Garde-fou : un étang anormalement grand (ou un zoom mal calculé) ne doit jamais déclencher
  // des dizaines de requêtes d'un coup.
  if ((maxTx - minTx + 1) * (maxTy - minTy + 1) > 60) { _bathy3DTileList = []; return; }

  const list = [];
  for (let tx = minTx; tx <= maxTx; tx++) {
    for (let ty = minTy; ty <= maxTy; ty++) {
      const key = `${z}/${tx}/${ty}`;
      if (!_bathy3DTileCache.has(key)) {
        const img = new Image(); // pas de crossOrigin : on affiche, on ne relit pas les pixels
        const entry = { img, loaded: false, failed: false, tx, ty, z };
        img.onload  = () => { entry.loaded = true; renderBathyCanvas(); };
        img.onerror = () => { entry.failed = true; };
        img.src = style.url.replace('{z}', z).replace('{y}', ty).replace('{x}', tx);
        _bathy3DTileCache.set(key, entry);
      }
      list.push(_bathy3DTileCache.get(key));
    }
  }
  _bathy3DTileList = list;
  _bathy3DTilesReady = true;
}

// Mètres locaux → point écran isométrique — même transform linéaire que les colonnes (col,row
// = mètres/cellSize ; ça reste valable pour des points hors grille comme les coins de tuiles).
function bathyWorldToIso(wx, wy, thetaDeg, tileW, tileH, offX, offY, tiltDeg = BATHY_COLUMNS_TILT_REF_DEG) {
  // Les colonnes utilisent cell.col/row, pas des mètres bruts divisés par cellSize — et
  // generateGrid() calcule cx = bbox.minX + col*cellSize + cellSize/2 (voir plus haut), donc
  // col = (cx - bbox.minX)/cellSize - 0.5. Sans ce même décalage ici, le plancher satellite et
  // les colonnes mesurées étaient chacun dans un repère différent (décalage constant visible à
  // l'écran, la vase et l'eau du fond satellite ne coïncidaient jamais avec les colonnes).
  const bbox = getPondBbox(state.pond);
  const cs = params.cellSize;
  const colEquiv = (wx - bbox.minX) / cs - 0.5;
  const rowEquiv = (wy - bbox.minY) / cs - 0.5;
  const p = bathyIsoPoint(colEquiv, rowEquiv, thetaDeg, tileW, tileH, tiltDeg);
  return { x: p.ix + offX, y: p.iy + offY };
}

function renderBathy3DSatelliteFloor(ctx, thetaDeg, tileW, tileH, offX, offY, tiltDeg = BATHY_COLUMNS_TILT_REF_DEG) {
  const pond = state.pond;
  if (!state.bathy.show3DMap || !pond || !isValidOrigin(pond.origin)) return;
  ensureBathy3DTiles();
  if (!_bathy3DTileList.length) return;
  const origin = pond.origin;
  const size = 256;
  let drawn = 0;
  const mapAlpha = bathyMapAlphaForTilt(tiltDeg);

  for (const tile of _bathy3DTileList) {
    if (!tile.loaded || tile.failed) continue;
    drawn++;
    const nw = tileXYToLonLat(tile.tx,     tile.ty,     tile.z);
    const ne = tileXYToLonLat(tile.tx + 1, tile.ty,     tile.z);
    const sw = tileXYToLonLat(tile.tx,     tile.ty + 1, tile.z);
    const mNw = latLngToMeters(nw.lat, nw.lng, origin.lat, origin.lng);
    const mNe = latLngToMeters(ne.lat, ne.lng, origin.lat, origin.lng);
    const mSw = latLngToMeters(sw.lat, sw.lng, origin.lat, origin.lng);
    const P00 = bathyWorldToIso(mNw.x, mNw.y, thetaDeg, tileW, tileH, offX, offY, tiltDeg);
    const P10 = bathyWorldToIso(mNe.x, mNe.y, thetaDeg, tileW, tileH, offX, offY, tiltDeg);
    const P01 = bathyWorldToIso(mSw.x, mSw.y, thetaDeg, tileW, tileH, offX, offY, tiltDeg);

    // Transform affine : 3 coins suffisent (a,b = vecteur colonne image ; c,d = vecteur ligne
    // image ; e,f = origine) — le 4ème coin du parallélogramme en découle automatiquement.
    // ctx.transform() (pas setTransform) : on compose sur la transform déjà active plutôt que
    // de l'écraser, pour que le zoom/pan utilisateur (voir renderBathyCanvas) s'applique aussi
    // au fond satellite, pas seulement aux colonnes.
    const a = (P10.x - P00.x) / size, b = (P10.y - P00.y) / size;
    const c = (P01.x - P00.x) / size, d = (P01.y - P00.y) / size;
    ctx.save();
    ctx.globalAlpha = mapAlpha;
    ctx.transform(a, b, c, d, P00.x, P00.y);
    ctx.drawImage(tile.img, 0, 0, size, size);
    ctx.restore();
  }
  // Le voile d'assombrissement est dessiné par l'appelant (renderBathyCanvas), hors de la
  // transform zoom/pan, pour couvrir tout le canevas quel que soit le niveau de zoom courant.
  state.bathy._floorTilesDrawn = drawn;
}
function setBathy3DSatellite(checked) {
  state.bathy.show3DMap = checked;
  renderBathyCanvas();
}

// Dessine un segment de colonne isométrique (faces gauche/droite assombries + éventuel plafond
// coloré) entre deux hauteurs d'écran — brique de base réutilisée pour les colonnes simples
// (une seule teinte) et les colonnes empilées eau+vase à plafond plat (voir renderBathy3DStacked).
function drawIsoColumnSegment(ctx, x, yTopScreen, yBottomScreen, tileW, tileH, colorRGB, capTop, alpha = 1) {
  const prevAlpha = ctx.globalAlpha;
  ctx.globalAlpha = prevAlpha * alpha;

  ctx.fillStyle = rgbCss(rgbShade(colorRGB, 0.72));
  ctx.beginPath();
  ctx.moveTo(x - tileW, yBottomScreen); ctx.lineTo(x, yBottomScreen + tileH);
  ctx.lineTo(x, yTopScreen + tileH);    ctx.lineTo(x - tileW, yTopScreen);
  ctx.closePath(); ctx.fill();

  ctx.fillStyle = rgbCss(rgbShade(colorRGB, 0.55));
  ctx.beginPath();
  ctx.moveTo(x, yBottomScreen + tileH); ctx.lineTo(x + tileW, yBottomScreen);
  ctx.lineTo(x + tileW, yTopScreen);    ctx.lineTo(x, yTopScreen + tileH);
  ctx.closePath(); ctx.fill();

  if (capTop) {
    ctx.fillStyle = rgbCss(colorRGB);
    ctx.beginPath();
    ctx.moveTo(x, yTopScreen - tileH); ctx.lineTo(x + tileW, yTopScreen);
    ctx.lineTo(x, yTopScreen + tileH); ctx.lineTo(x - tileW, yTopScreen);
    ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(0,0,0,0.22)'; ctx.lineWidth = 0.5; ctx.stroke();
  }

  ctx.globalAlpha = prevAlpha;
}

// Isométrique : chaque case devient une petite colonne extrudée (hauteur = profondeur), triée
// arrière→avant pour un empilement visuel correct. Pas une vraie 3D (aucun WebGL/three.js
// disponible ici), mais un rendu canevas 2D classique qui donne un vrai effet de relief lisible.
// "Profondeur totale" est un cas particulier : voir renderBathy3DStacked (surface d'eau plate).
function renderBathy3D(ctx, W, H, values, min, range) {
  const metric = state.bathy.metric;
  const theta  = state.bathy.rotation3D;
  const tiltDeg = state.bathy.tilt3D;
  // Comme pour le style Surface lisse : à l'inclinaison de référence, facteur = 1 (rendu
  // historique inchangé) ; s'incliner plus (vue plus de dessus) aplatit les colonnes, s'incliner
  // moins (vue plus rasante) les accentue — cohérent avec l'effet sur le plan de sol.
  const heightFactor = Math.cos(tiltDeg * Math.PI / 180) / Math.cos(BATHY_COLUMNS_TILT_REF_DEG * Math.PI / 180);
  const maxH = 70;

  if (metric === 'total') {
    const raw = computeBathyRawReadings();
    if (raw) { renderBathy3DStacked(ctx, W, H, raw, theta, maxH, tiltDeg); return; }
  }

  const layout = computeBathyIsoLayout(W, H, theta, maxH * heightFactor, tiltDeg);
  const { tileW, tileH } = layout;
  const offX = W / 2 - (layout.minIx + layout.maxIx) / 2;
  const offY = H * 0.78 - (layout.minIy + layout.maxIy) / 2 - (maxH * heightFactor) / 2;

  renderBathy3DSatelliteFloor(ctx, theta, tileW, tileH, offX, offY, tiltDeg);

  const pts = layout.pts.map(p => ({ ...p, v: values[p.i] }));
  // Tri par profondeur écran (valable à n'importe quel angle de rotation, contrairement à un
  // tri fixe sur col+row qui ne fonctionnait que pour la vue à 45°).
  pts.sort((a, b) => a.iy - b.iy);

  for (const p of pts) {
    if (p.v == null) continue;
    const frac = Math.max(0, Math.min(1, (p.v - min) / range));
    const h = (4 + frac * maxH) * heightFactor;
    const x = p.ix + offX, yBase = p.iy + offY, yTop = yBase - h;
    drawIsoColumnSegment(ctx, x, yTop, yBase, tileW, tileH, bathyColorRGB(metric, frac), true);
  }
}

// "Profondeur totale" empile les deux couches (vase sous l'eau) avec un plafond commun plat —
// la surface de l'eau étant globalement de niveau, seul le fond varie d'une case à l'autre.
function renderBathy3DStacked(ctx, W, H, raw, theta, maxH, tiltDeg = BATHY_COLUMNS_TILT_REF_DEG) {
  const waterVals = [], mudVals = [], totalVals = [];
  raw.forEach(r => { if (r) { waterVals.push(r.water); mudVals.push(r.mud); totalVals.push(r.water + r.mud); } });
  if (!totalVals.length) return;
  const wMin = Math.min(...waterVals), wRange = (Math.max(...waterVals) - wMin) || 1;
  const mMin = Math.min(...mudVals),   mRange = (Math.max(...mudVals)   - mMin) || 1;
  const maxTotal = Math.max(...totalVals) || 1;
  const heightFactor = Math.cos(tiltDeg * Math.PI / 180) / Math.cos(BATHY_COLUMNS_TILT_REF_DEG * Math.PI / 180);

  const layout = computeBathyIsoLayout(W, H, theta, maxH * heightFactor, tiltDeg);
  const { tileW, tileH } = layout;
  const offX = W / 2 - (layout.minIx + layout.maxIx) / 2;
  // Les colonnes pendent SOUS le plafond plat (surface) au lieu de monter depuis une base —
  // on décale donc la référence vers le haut du canevas pour laisser la place en dessous.
  const offY = H * 0.32 - (layout.minIy + layout.maxIy) / 2;

  renderBathy3DSatelliteFloor(ctx, theta, tileW, tileH, offX, offY, tiltDeg);

  const pts = layout.pts.map(p => ({ ...p, r: raw[p.i] }));
  pts.sort((a, b) => a.iy - b.iy);

  // L'eau est semi-transparente : on voit la vase par transparence, comme si on regardait à
  // l'intérieur de l'étang — pour ça, la colonne "vase" est dessinée sur toute la hauteur (pas
  // seulement sa propre épaisseur), et le voile d'eau translucide vient juste se superposer par
  // dessus sur la partie eau. Sans cette pleine hauteur en dessous, il n'y aurait rien à voir
  // en transparence : juste le fond du canevas.
  const WATER_ALPHA = 0.14;
  for (const p of pts) {
    if (!p.r) continue;
    const total = p.r.water + p.r.mud;
    const colH   = (4 + (total / maxTotal) * maxH) * heightFactor;
    const waterH = total > 0 ? colH * (p.r.water / total) : 0;

    const x = p.ix + offX, yTop = p.iy + offY; // plafond plat commun — surface de l'eau
    const yWaterBottom = yTop + waterH;
    const yMudBottom   = yTop + colH;

    const waterFrac = (p.r.water - wMin) / wRange;
    const mudFrac   = (p.r.mud   - mMin) / mRange;

    drawIsoColumnSegment(ctx, x, yTop, yMudBottom,    tileW, tileH, bathyColorRGB('mud', mudFrac), false);
    drawIsoColumnSegment(ctx, x, yTop, yWaterBottom,  tileW, tileH, bathyColorRGB('water', waterFrac), true, WATER_ALPHA);
  }

  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = 'rgba(255,255,255,0.5)';
  ctx.fillText('surface de l\'eau (plafond plat)', 8, layout.minIy + offY - 6);
}

// ── Style "Surface lisse" — maillage triangulé continu + éclairage simulé, façon relevé
// bathymétrique sonar classique (une seule teinte de profondeur à la fois, ombrage selon la
// pente locale). Pas de transparence eau/vase combinée ici — voir renderBathy3D /
// renderBathy3DStacked pour le style "Colonnes" qui a cette fonctionnalité.
//
// Fond satellite : contrairement aux colonnes (plan de sol fixe, iso à angle fixe), le
// maillage utilise sa propre projection (rotation + inclinaison variable + échelle ajustée à
// l'étendue du relief). Pour que le relief ait l'air réellement "creusé" dans la vraie carte
// (et pas posé au-dessus d'un rectangle séparé), les tuiles satellite sont projetées avec
// EXACTEMENT la même fonction et la même échelle que les sommets du maillage — voir
// renderBathyMeshSatelliteFloor(), appelée depuis renderBathy3DMesh avec son "project" local.
function renderBathyMeshSatelliteFloor(ctx, project, fitScale, offX, offY) {
  const pond = state.pond;
  if (!state.bathy.show3DMap || !pond || !isValidOrigin(pond.origin)) return;
  ensureBathy3DTiles();
  if (!_bathy3DTileList.length) return;
  const origin = pond.origin;
  const bbox = getPondBbox(pond);
  const cs = params.cellSize;
  const size = 256;
  let drawn = 0;
  const mapAlpha = bathyMapAlphaForTilt(state.bathy.tilt3D);

  // Même conversion mètres→col/row que bathyWorldToIso, mais projetée via la fonction du
  // maillage (val=0 : le plan de sol correspond à une profondeur nulle) plutôt que via
  // bathyIsoPoint — c'est ce qui garantit l'alignement avec le relief.
  function toScreen(wx, wy) {
    const colEquiv = (wx - bbox.minX) / cs - 0.5;
    const rowEquiv = (wy - bbox.minY) / cs - 0.5;
    const p = project(colEquiv, rowEquiv, 0);
    return { x: p.x * fitScale + offX, y: p.y * fitScale + offY };
  }

  for (const tile of _bathy3DTileList) {
    if (!tile.loaded || tile.failed) continue;
    drawn++;
    const nw = tileXYToLonLat(tile.tx,     tile.ty,     tile.z);
    const ne = tileXYToLonLat(tile.tx + 1, tile.ty,     tile.z);
    const sw = tileXYToLonLat(tile.tx,     tile.ty + 1, tile.z);
    const mNw = latLngToMeters(nw.lat, nw.lng, origin.lat, origin.lng);
    const mNe = latLngToMeters(ne.lat, ne.lng, origin.lat, origin.lng);
    const mSw = latLngToMeters(sw.lat, sw.lng, origin.lat, origin.lng);
    const P00 = toScreen(mNw.x, mNw.y);
    const P10 = toScreen(mNe.x, mNe.y);
    const P01 = toScreen(mSw.x, mSw.y);

    const a = (P10.x - P00.x) / size, b = (P10.y - P00.y) / size;
    const c = (P01.x - P00.x) / size, d = (P01.y - P00.y) / size;
    ctx.save();
    ctx.globalAlpha = mapAlpha;
    ctx.transform(a, b, c, d, P00.x, P00.y);
    ctx.drawImage(tile.img, 0, 0, size, size);
    ctx.restore();
  }
  state.bathy._floorTilesDrawn = drawn;
}

const BATHY_MESH_LIGHT = (() => {
  const v = { x: -0.4, y: -0.55, z: 0.73 }; // lumière fixe côté caméra (pas le monde), depuis le
                                             // haut-gauche — reste cohérente quel que soit l'angle
  const len = Math.hypot(v.x, v.y, v.z);
  return { x: v.x / len, y: v.y / len, z: v.z / len };
})();

// Projection (col,row,val) → point écran (avant échelle/offset de rendu) — fonction pure,
// partagée entre le rendu du maillage (project(), ci-dessous) et le hit-test au clic
// (_bathyHitTest3DMesh) : les deux DOIVENT utiliser exactement la même formule, sous peine de
// désynchronisation entre ce qui est affiché et la case retrouvée au clic.
function bathyMeshProjectXY(col, row, val, thetaRad, tiltRad, heightScale, cs) {
  const wx = col * cs, wy = row * cs;
  const rx = wx * Math.cos(thetaRad) - wy * Math.sin(thetaRad);
  const ry = wx * Math.sin(thetaRad) + wy * Math.cos(thetaRad);
  const z  = -val * heightScale; // plus profond → vers le bas, comme un vrai creux
  return { x: rx, y: ry * Math.sin(tiltRad) - z * Math.cos(tiltRad), rx, ry, z };
}

// Colonnes/lignes de la zone de chantier en cours (state.plannedPath), pour forcer une résolution
// fine LOCALE dans le maillage principal sans passage superposé (voir bathyAdaptiveSampleAxis) —
// sur un grand étang, le pas d'échantillonnage uniforme (stride > 1) saute la plupart des cases :
// une case tout juste nettoyée par le robot ne coïncide presque jamais avec un sommet échantillonné
// et son changement de profondeur/couleur reste invisible, même si la donnée sous-jacente est bien
// à jour (signalé par l'utilisateur sur les deux onglets, Tableau de bord ET Bathymétrie). Renvoie
// null si aucun chantier actif.
function bathyJobPriorityColsRows() {
  const path = state.plannedPath;
  if (!path || !path.length) return null;
  const cols = new Set(), rows = new Set();
  for (const idx of path) {
    const c = state.cells[idx];
    if (!c) continue;
    cols.add(c.col); rows.add(c.row);
  }
  return cols.size ? { cols, rows } : null;
}

// Axe d'échantillonnage adaptatif : le pas uniforme habituel (stride, pour rester fluide sur un
// grand étang), complété par les colonnes/lignes exactes de la zone de chantier en cours — un seul
// maillage continu (les quads se forment entre valeurs ADJACENTES de ce tableau, uniforme ou non),
// donc pas de couture ni de double calcul d'échelle : juste des quads plus petits localement, là où
// le travail est en cours, et plus grands ailleurs.
function bathyAdaptiveSampleAxis(minV, maxV, stride, priority) {
  const set = new Set();
  for (let v = minV; v <= maxV; v += stride) set.add(v);
  if (priority) for (const v of priority) if (v >= minV && v <= maxV) set.add(v);
  return Array.from(set).sort((a, b) => a - b);
}

// Position (val, dans le même repère décalé par totalMin que projectVal) de la surface de vase —
// juste au-dessus du socle, à une distance du socle proportionnelle à l'épaisseur de vase
// (mud/total), avec une exagération modérée pour rester perceptible même quand elle est fine
// comparée à la hauteur d'eau au-dessus. Partagée entre renderBathy3DMeshStacked (le maillage
// lui-même) et drawDashRobot3D (pour que le robot pénètre visuellement la vase exactement là où
// sa surface est réellement dessinée, pas une approximation indépendante).
const MUD_LAYER_EXAGGERATION = 1.6;
function bathyMudTopVal(water, mud, totalMin) {
  const total = water + mud;
  if (total <= 0) return totalMin;
  const mudFraction = Math.min(1, (mud / total) * MUD_LAYER_EXAGGERATION);
  return totalMin + (total - totalMin) * (1 - mudFraction);
}

// "Profondeur totale" pour le maillage : le fond dur (relief coloré par la vase — pour qu'elle
// reste bien visible et perceptible, comme demandé) est dessiné sous un plafond d'eau plat et
// semi-transparent, façon vraie photo de fond marin peu profond où l'on voit le relief à
// travers l'eau turquoise. Même principe physique que renderBathy3DStacked pour les Colonnes
// (la surface de l'eau est globalement de niveau, seul le fond dur varie d'une case à l'autre),
// porté au style Surface lisse.
function renderBathy3DMeshStacked(ctx, W, H, raw, thetaRad, tiltRad, cs) {
  const pond = state.pond;
  const waterVals = [], mudVals = [], totalVals = [];
  raw.forEach(r => { if (r) { waterVals.push(r.water); mudVals.push(r.mud); totalVals.push(r.water + r.mud); } });
  if (!totalVals.length) return;
  const wMin = Math.min(...waterVals);
  const wRange = (Math.max(...waterVals) - wMin) || 1;
  const mMin = Math.min(...mudVals);
  const mRange = (Math.max(...mudVals) - mMin) || 1;
  const totalMin = Math.min(...totalVals);
  const totalRange = (Math.max(...totalVals) - totalMin) || 1;

  // Emprise des seules cases relevées (pas tout l'étang) — voir renderBathy3DMesh pour le
  // raisonnement complet ; même souci ici pour l'exagération verticale et la décimation.
  let minCol = Infinity, maxCol = -Infinity, minRow = Infinity, maxRow = -Infinity;
  const gridWater = new Map(), gridMud = new Map();
  state.cells.forEach((c, i) => {
    const r = raw[i];
    gridWater.set(c.col + ',' + c.row, r ? r.water : null);
    gridMud.set(c.col + ',' + c.row, r ? r.mud : null);
    if (!r) return;
    minCol = Math.min(minCol, c.col); maxCol = Math.max(maxCol, c.col);
    minRow = Math.min(minRow, c.row); maxRow = Math.max(maxRow, c.row);
  });
  if (!isFinite(minCol)) return;

  const horizontalSpan = Math.max((maxCol - minCol) * cs, (maxRow - minRow) * cs) || 1;
  const heightScale = totalRange > 0 ? (horizontalSpan * 0.22) / totalRange : 1;

  const spanCols = maxCol - minCol + 1, spanRows = maxRow - minRow + 1;
  const stride = Math.max(1, Math.ceil(Math.sqrt((spanCols * spanRows) / 3000)));
  const priority = bathyJobPriorityColsRows();
  const sampleCols = bathyAdaptiveSampleAxis(minCol, maxCol, stride, priority?.cols);
  const sampleRows = bathyAdaptiveSampleAxis(minRow, maxRow, stride, priority?.rows);

  // val est compté à partir de totalMin (la case la moins profonde), pas de zéro absolu — sinon
  // le fond (creusé de plusieurs mètres en valeur absolue) et le plafond d'eau (val=0 littéral)
  // se retrouvaient à des altitudes totalement différentes une fois inclinés/projetés, comme
  // deux formes disjointes au lieu d'une eau qui recouvre le relief. Avec ce décalage, la case
  // la moins profonde touche presque le plafond d'eau, et seul l'écart de profondeur RELATIF
  // (exagéré par heightScale) enfonce le fond en dessous — c'est cet écart qui doit être visible,
  // pas la profondeur absolue de l'étang.
  function projectVal(col, row, val) {
    const p = bathyMeshProjectXY(col, row, val - totalMin, thetaRad, tiltRad, heightScale, cs);
    return { x: p.x, y: p.y, depth: p.ry * Math.cos(tiltRad) + p.z * Math.sin(tiltRad), rx: p.rx, ry: p.ry, z: p.z };
  }

  // Trois maillages avec la même topologie (mêmes cases, mêmes trous) : le fond dur/socle de
  // l'étang (val = eau+vase, plus profond = plus creux), la surface de la vase (le dessus du
  // sédiment, entre le socle et l'eau claire — pour qu'on perçoive l'épaisseur de vase comme un
  // vrai volume, pas juste une teinte) et la surface de l'eau (val = totalMin partout — plafond
  // plat commun au niveau de la case la moins profonde, l'eau trouve son niveau).
  //
  // La position de la surface de vase est calculée comme une fraction du chemin entre l'eau
  // (0) et le socle (offset_floor), proportionnelle à mud/(eau+vase) — comme pour les Colonnes
  // (waterH = colH*(water/total)) plutôt qu'avec la profondeur de vase absolue : les valeurs
  // d'eau et de vase n'ont pas la même échelle (l'eau domine largement en valeur absolue), donc
  // un simple val=mud aurait recréé le même décalage réglé plus haut entre plancher et relief.
  const floorTris = [], mudTopTris = [], waterTris = [];
  for (let ci = 0; ci < sampleCols.length - 1; ci++) {
    const c0 = sampleCols[ci], c1 = sampleCols[ci + 1];
    for (let ri = 0; ri < sampleRows.length - 1; ri++) {
      const r0 = sampleRows[ri], r1 = sampleRows[ri + 1];
      const w00 = gridWater.get(c0 + ',' + r0), w10 = gridWater.get(c1 + ',' + r0);
      const w01 = gridWater.get(c0 + ',' + r1), w11 = gridWater.get(c1 + ',' + r1);
      const m00 = gridMud.get(c0 + ',' + r0), m10 = gridMud.get(c1 + ',' + r0);
      const m01 = gridMud.get(c0 + ',' + r1), m11 = gridMud.get(c1 + ',' + r1);
      if (w00 == null || w10 == null || w01 == null || w11 == null) continue;

      const b00 = projectVal(c0, r0, w00 + m00), b10 = projectVal(c1, r0, w10 + m10);
      const b01 = projectVal(c0, r1, w01 + m01), b11 = projectVal(c1, r1, w11 + m11);
      floorTris.push({ a: b00, b: b10, c: b01 });
      floorTris.push({ a: b10, b: b11, c: b01 });

      // La surface de vase — voir bathyMudTopVal — se situe juste au-dessus du socle, à une
      // distance proportionnelle à l'épaisseur de vase (mud/total), avec une exagération
      // modérée pour rester perceptible même quand elle est fine comparée à la hauteur d'eau.
      const mudTopVal = (w, m) => bathyMudTopVal(w, m, totalMin);
      const t00 = projectVal(c0, r0, mudTopVal(w00, m00)), t10 = projectVal(c1, r0, mudTopVal(w10, m10));
      const t01 = projectVal(c0, r1, mudTopVal(w01, m01)), t11 = projectVal(c1, r1, mudTopVal(w11, m11));
      mudTopTris.push({ a: t00, b: t10, c: t01, val: (m00 + m10 + m01) / 3 });
      mudTopTris.push({ a: t10, b: t11, c: t01, val: (m10 + m11 + m01) / 3 });

      const s00 = projectVal(c0, r0, totalMin), s10 = projectVal(c1, r0, totalMin);
      const s01 = projectVal(c0, r1, totalMin), s11 = projectVal(c1, r1, totalMin);
      waterTris.push({ a: s00, b: s10, c: s01, val: (w00 + w10 + w01) / 3 });
      waterTris.push({ a: s10, b: s11, c: s01, val: (w10 + w11 + w01) / 3 });
    }
  }
  if (!floorTris.length) return;

  function shadeAndSort(tris) {
    for (const t of tris) {
      const e1x = t.b.rx - t.a.rx, e1y = t.b.ry - t.a.ry, e1z = t.b.z - t.a.z;
      const e2x = t.c.rx - t.a.rx, e2y = t.c.ry - t.a.ry, e2z = t.c.z - t.a.z;
      let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      const nLen = Math.hypot(nx, ny, nz) || 1;
      nx /= nLen; ny /= nLen; nz /= nLen;
      let dot = nx * BATHY_MESH_LIGHT.x + ny * BATHY_MESH_LIGHT.y + nz * BATHY_MESH_LIGHT.z;
      if (dot < 0) dot = -dot;
      t.shade = Math.max(0.35, Math.min(1, dot));
      t.screenDepth = (t.a.depth + t.b.depth + t.c.depth) / 3;
    }
    tris.sort((p, q) => p.screenDepth - q.screenDepth);
  }
  shadeAndSort(floorTris);
  shadeAndSort(mudTopTris);
  shadeAndSort(waterTris);

  // Ajustement à l'échelle : les trois maillages (socle + vase + eau) et, si le fond satellite
  // est actif, l'emprise réelle de l'étang — voir renderBathy3DMesh pour le raisonnement complet.
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const tris of [floorTris, mudTopTris, waterTris]) {
    for (const t of tris) {
      for (const p of [t.a, t.b, t.c]) {
        if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
      }
    }
  }
  if (state.bathy.show3DMap && isValidOrigin(pond.origin)) {
    const pbbox = getPondBbox(pond);
    const corners = [
      [pbbox.minX, pbbox.minY], [pbbox.maxX, pbbox.minY],
      [pbbox.minX, pbbox.maxY], [pbbox.maxX, pbbox.maxY],
    ];
    for (const [wx, wy] of corners) {
      const colEquiv = (wx - pbbox.minX) / cs - 0.5;
      const rowEquiv = (wy - pbbox.minY) / cs - 0.5;
      const p = projectVal(colEquiv, rowEquiv, totalMin); // même référence que le plafond d'eau
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
  }
  const spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
  const fitScale = Math.min((W * 0.88) / spanX, (H * 0.82) / spanY);
  const offX = W / 2 - ((minX + maxX) / 2) * fitScale;
  const offY = H / 2 - ((minY + maxY) / 2) * fitScale;

  // totalMin mis en cache pour le hit-test au clic (_bathyHitTest3DMesh) — le rendu du socle
  // utilise (val - totalMin), pas val brut ; sans ce décalage aussi côté hit-test, le clic
  // visait une position complètement différente de ce qui est réellement affiché ici.
  state.bathy._meshLayout = { heightScale, fitScale, offX, offY, totalMin, wMin, wRange, mMin, mRange, totalRange };

  // Le plancher satellite se cale lui aussi sur le plafond d'eau (val=0 demandé par
  // renderBathyMeshSatelliteFloor → correspond ici à totalMin, pas à zéro absolu).
  function projectForFloor(col, row, val) { return projectVal(col, row, val + totalMin); }
  renderBathyMeshSatelliteFloor(ctx, projectForFloor, fitScale, offX, offY);

  // Trois passes, du plus profond au plus proche : le socle (roche/argile d'origine, opaque,
  // teinte neutre — sert de référence "fond de l'étang", pas de la vase), la surface de vase
  // (semi-transparente, teinte marron habituelle — laisse deviner le socle en dessous, donnant
  // une vraie impression d'épaisseur) puis l'eau (très transparente, teinte bleue, par-dessus
  // tout). Même stratégie de superposition que drawIsoColumnSegment pour les Colonnes.
  const drawLayer = (tris, alpha, stroke) => {
    const prevAlpha = ctx.globalAlpha;
    ctx.globalAlpha = prevAlpha * alpha;
    for (const t of tris.fill) {
      ctx.fillStyle = t.color;
      if (stroke) { ctx.strokeStyle = t.color; ctx.lineWidth = 0.75; }
      ctx.beginPath();
      ctx.moveTo(t.a.x * fitScale + offX, t.a.y * fitScale + offY);
      ctx.lineTo(t.b.x * fitScale + offX, t.b.y * fitScale + offY);
      ctx.lineTo(t.c.x * fitScale + offX, t.c.y * fitScale + offY);
      ctx.closePath(); ctx.fill();
      if (stroke) ctx.stroke();
    }
    ctx.globalAlpha = prevAlpha;
  };

  // Teinte grise/bleutée nettement différente du marron de la vase (sinon les deux couches se
  // confondent visuellement en "beaucoup de vase" à l'oeil, même quand la vase est fine) — et
  // un ombrage borné (jamais en dessous de 0.6) pour que le socle reste identifiable comme un
  // vrai fond neutre plutôt que de virer au noir aux pentes les plus sombres.
  const BATHY_FLOOR_RGB = { r: 100, g: 104, b: 110 };
  drawLayer({ fill: floorTris.map(t => ({ ...t, color: rgbCss(rgbShade(BATHY_FLOOR_RGB, Math.max(0.6, t.shade))) })) }, 1, true);

  const mudFrac = v => Math.max(0, Math.min(1, (v - mMin) / mRange));
  const MUD_TOP_ALPHA = 0.78;
  drawLayer({ fill: mudTopTris.map(t => ({ ...t, color: rgbCss(rgbShade(bathyColorRGB('mud', mudFrac(t.val)), t.shade)) })) }, MUD_TOP_ALPHA, true);

  // Beaucoup plus transparente que la vase, et un ombrage aplati (pas la pleine variation de
  // pente) : une eau plate qui bouge peu de teinte facette à facette lit comme une nappe d'eau
  // lisse plutôt que comme un maillage texturé — pas de trait de contour, pour éviter l'effet
  // grille/quadrillage.
  const WATER_ALPHA = 0.16;
  const waterFrac = v => Math.max(0, Math.min(1, (v - wMin) / wRange));
  drawLayer({ fill: waterTris.map(t => ({ ...t, color: rgbCss(rgbShade(bathyColorRGB('water', waterFrac(t.val)), 0.8 + t.shade * 0.2)) })) }, WATER_ALPHA, false);
}

function renderBathy3DMesh(ctx, W, H, values, min, range) {
  const pond = state.pond;
  if (!pond) return;
  const metric = state.bathy.metric;
  const thetaRad = state.bathy.rotation3D * Math.PI / 180;
  const tiltRad  = state.bathy.tilt3D     * Math.PI / 180;
  const cs = params.cellSize;

  if (metric === 'total') {
    const raw = computeBathyRawReadings();
    if (raw) { renderBathy3DMeshStacked(ctx, W, H, raw, thetaRad, tiltRad, cs); return; }
  }

  // Emprise des SEULES cases avec une donnée (pas tout l'étang) — l'exagération verticale et
  // la décimation doivent correspondre à ce qui est réellement dessiné. Se baser sur l'étang
  // entier ici produisait un relief démesurément exagéré dès qu'un petit relevé ne couvre
  // qu'une fraction d'un grand étang (un pic minuscule traité comme s'il occupait tout
  // l'étang), qui devenait visuellement incohérent avec le fond satellite (voir
  // renderBathyMeshSatelliteFloor, lui bien calé sur l'emprise réelle) — surtout marqué à
  // faible inclinaison, où le plancher se compresse mais pas ce relief surexagéré.
  let minCol = Infinity, maxCol = -Infinity, minRow = Infinity, maxRow = -Infinity;
  const grid = new Map();
  state.cells.forEach((c, i) => {
    grid.set(c.col + ',' + c.row, values[i]);
    if (values[i] == null) return;
    minCol = Math.min(minCol, c.col); maxCol = Math.max(maxCol, c.col);
    minRow = Math.min(minRow, c.row); maxRow = Math.max(maxRow, c.row);
  });
  if (!isFinite(minCol)) return;

  const horizontalSpan = Math.max((maxCol - minCol) * cs, (maxRow - minRow) * cs) || 1;
  const heightScale = range > 0 ? (horizontalSpan * 0.22) / range : 1;

  // Décimation si la grille est très dense, pour rester fluide pendant la rotation/le zoom —
  // un triangle par case n'est pas nécessaire pour lire le relief global. Les colonnes/lignes de
  // la zone de chantier en cours (voir bathyJobPriorityColsRows) sont ajoutées telles quelles à
  // cette grille par ailleurs uniforme (voir bathyAdaptiveSampleAxis) : un seul maillage continu,
  // localement plus fin là où le robot travaille, sans passage superposé ni couture.
  const spanCols = maxCol - minCol + 1, spanRows = maxRow - minRow + 1;
  const stride = Math.max(1, Math.ceil(Math.sqrt((spanCols * spanRows) / 3000)));
  const priority = bathyJobPriorityColsRows();
  const sampleCols = bathyAdaptiveSampleAxis(minCol, maxCol, stride, priority?.cols);
  const sampleRows = bathyAdaptiveSampleAxis(minRow, maxRow, stride, priority?.rows);

  function project(col, row, val) {
    const p = bathyMeshProjectXY(col, row, val, thetaRad, tiltRad, heightScale, cs);
    return {
      x: p.x, y: p.y,
      depth: p.ry * Math.cos(tiltRad) + p.z * Math.sin(tiltRad), // pour le tri peintre
      rx: p.rx, ry: p.ry, z: p.z,
    };
  }

  // Deux triangles par quad de 4 cases voisines — seulement si les 4 coins ont une valeur (un
  // trou dans la sélection/le relevé laisse un vrai trou dans le maillage, pas une valeur inventée).
  const tris = [];
  for (let ci = 0; ci < sampleCols.length - 1; ci++) {
    const c0 = sampleCols[ci], c1 = sampleCols[ci + 1];
    for (let ri = 0; ri < sampleRows.length - 1; ri++) {
      const r0 = sampleRows[ri], r1 = sampleRows[ri + 1];
      const v00 = grid.get(c0 + ',' + r0), v10 = grid.get(c1 + ',' + r0);
      const v01 = grid.get(c0 + ',' + r1), v11 = grid.get(c1 + ',' + r1);
      if (v00 == null || v10 == null || v01 == null || v11 == null) continue;
      const p00 = project(c0, r0, v00), p10 = project(c1, r0, v10);
      const p01 = project(c0, r1, v01), p11 = project(c1, r1, v11);
      tris.push({ a: p00, b: p10, c: p01, val: (v00 + v10 + v01) / 3 });
      tris.push({ a: p10, b: p11, c: p01, val: (v10 + v11 + v01) / 3 });
    }
  }
  if (!tris.length) return;

  // Éclairage : normale par triangle (produit vectoriel de deux arêtes en repère "caméra",
  // c'est-à-dire après rotation d'azimut mais avant inclinaison), produit scalaire avec la
  // lumière fixe → plus la pente fait face à la lumière, plus la facette est claire.
  for (const t of tris) {
    const e1x = t.b.rx - t.a.rx, e1y = t.b.ry - t.a.ry, e1z = t.b.z - t.a.z;
    const e2x = t.c.rx - t.a.rx, e2y = t.c.ry - t.a.ry, e2z = t.c.z - t.a.z;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    nx /= nLen; ny /= nLen; nz /= nLen;
    let dot = nx * BATHY_MESH_LIGHT.x + ny * BATHY_MESH_LIGHT.y + nz * BATHY_MESH_LIGHT.z;
    if (dot < 0) dot = -dot; // pas de "face arrière" visible sur un maillage de terrain
    t.shade = Math.max(0.35, Math.min(1, dot));
    t.screenDepth = (t.a.depth + t.b.depth + t.c.depth) / 3;
  }
  tris.sort((p, q) => p.screenDepth - q.screenDepth); // peintre : loin → près

  // Ajustement à l'échelle du canevas (min/max calculés à la main, pas par spread — jusqu'à
  // ~18 000 points pour une grosse grille, l'opérateur spread s'y risquerait inutilement).
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const t of tris) {
    for (const p of [t.a, t.b, t.c]) {
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
  }
  // Si le fond satellite est actif, l'emprise réelle de l'étang entre aussi dans le calcul
  // d'échelle — pas seulement les cases relevées. Sans ça, quand seule une petite partie de
  // l'étang a un relevé, le maillage (petit) fixe l'échelle tout seul et le plancher satellite
  // (toute l'emprise réelle, généralement bien plus grande) se retrouve à une échelle
  // incohérente avec lui : le sol déborde du cadre ou semble décalé par rapport au relief,
  // un décalage qui varie avec l'inclinaison puisque la hauteur du relief (via z) et l'étendue
  // au sol (via ry) ne sont pas affectées de la même façon par sin/cos(inclinaison).
  if (state.bathy.show3DMap && isValidOrigin(pond.origin)) {
    const pbbox = getPondBbox(pond);
    const corners = [
      [pbbox.minX, pbbox.minY], [pbbox.maxX, pbbox.minY],
      [pbbox.minX, pbbox.maxY], [pbbox.maxX, pbbox.maxY],
    ];
    for (const [wx, wy] of corners) {
      const colEquiv = (wx - pbbox.minX) / cs - 0.5;
      const rowEquiv = (wy - pbbox.minY) / cs - 0.5;
      const p = bathyMeshProjectXY(colEquiv, rowEquiv, 0, thetaRad, tiltRad, heightScale, cs);
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
  }
  const spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
  const fitScale = Math.min((W * 0.88) / spanX, (H * 0.82) / spanY);
  const offX = W / 2 - ((minX + maxX) / 2) * fitScale;
  const offY = H / 2 - ((minY + maxY) / 2) * fitScale;

  // Mis en cache pour le hit-test au clic (mode Vue, voir _bathyHitTest3DMesh) — même échelle
  // et mêmes paramètres qu'à l'instant du rendu, pour retrouver la bonne case sous le clic.
  state.bathy._meshLayout = { heightScale, fitScale, offX, offY };

  // Dessiné avant le relief : la vraie carte n'apparaît qu'aux endroits sans triangle
  // (bords de l'étendue relevée, trous de sélection) — c'est ce qui donne l'impression que le
  // relief est creusé dans la carte plutôt que posé par-dessus.
  renderBathyMeshSatelliteFloor(ctx, project, fitScale, offX, offY);

  const frac = v => Math.max(0, Math.min(1, (v - min) / range));
  for (const t of tris) {
    const shaded = rgbCss(rgbShade(bathyColorRGB(metric, frac(t.val)), t.shade));
    ctx.fillStyle = shaded;
    ctx.strokeStyle = shaded; // masque les fines coutures d'antialiasing entre triangles voisins
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    ctx.moveTo(t.a.x * fitScale + offX, t.a.y * fitScale + offY);
    ctx.lineTo(t.b.x * fitScale + offX, t.b.y * fitScale + offY);
    ctx.lineTo(t.c.x * fitScale + offX, t.c.y * fitScale + offY);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  }
}

// ============================================================
// TABLEAU DE BORD — VUE 3D EN DIRECT (vase qui évolue en direct + robot qui plonge)
// ============================================================
// Réutilise la même projection isométrique que la bathymétrie (bathyMeshProjectXY) mais avec son
// propre pipeline de rendu, volontairement indépendant de state.bathy.metric/selectedSurveyId
// (choix de l'onglet Bathymétrie, pas forcément pertinents ici) : source de données = le relevé
// "en cours" pendant un chantier actif (state.bathy._liveSurveyId), sinon le dernier "avant
// travaux" connu, sinon rien (juste le contour de l'étang). Partage rotation3D/tilt3D avec
// l'onglet Bathymétrie (voir state.dash3D) — c'est la même scène 3D du fond de l'étang.
// Rendu volontairement throttlé (DASH3D_THROTTLE_MS) : la triangulation d'un maillage de
// plusieurs milliers de cases n'est pas gratuite, inutile de la refaire à chaque tick de
// simulation (50ms) — le ralentissement du navigateur constaté plus tôt dans ce projet vient
// justement de rendus coûteux répétés sans nécessité.
const DASH3D_THROTTLE_MS = 200;

// Résolution du canevas 3D vs résolution physique de l'écran — sans ce facteur, canvas.width en
// pixels CSS produit un bitmap basse résolution que le navigateur doit ensuite ré-échantillonner
// pour remplir les pixels physiques d'un écran Retina/mobile, ce qui rend le maillage 3D flou et
// crénelé (chaque arête de triangle devient un escalier visible — signalé sur téléphone). Plafonné
// à 3 (la plupart des téléphones, iPhone compris) : au-delà le gain de netteté est imperceptible
// mais le coût de remplissage du maillage augmente avec le carré de la résolution. Un plafond de 2
// laissait les écrans à devicePixelRatio 3 (la plupart des iPhones) sensiblement moins nets que le
// bureau (où devicePixelRatio vaut typiquement 1, donc déjà "natif" sans aucune mise à l'échelle).
function dash3DPixelRatio() { return Math.min(window.devicePixelRatio || 1, 3); }

function toggleDash3D() {
  state.dash3D.active = !state.dash3D.active;
  document.getElementById('btnDash3D')?.classList.toggle('active', state.dash3D.active);
  const controls = document.getElementById('dash3DControlsGroup');
  if (controls) controls.style.display = state.dash3D.active ? 'flex' : 'none';
  const canvas = document.getElementById('dashPondCanvas');
  const leafletDiv = document.getElementById('leaflet-container-dash');
  const schemaZoom = document.getElementById('dashSchemaZoom');
  const styleGroupDash = document.getElementById('dashMapStyleGroup');
  if (state.dash3D.active) {
    document.getElementById('btnSchemaViewDash')?.classList.remove('active');
    document.getElementById('btnSatViewDash')?.classList.remove('active');
    if (leafletDiv)     leafletDiv.style.display = 'none';
    if (canvas)         canvas.style.visibility = '';
    if (schemaZoom)     schemaZoom.style.display = 'none';
    if (styleGroupDash) styleGroupDash.style.display = 'none';
    setText('dash3DTiltVal', Math.round(state.bathy.tilt3D) + '°');
    setText('dash3DRotationVal', Math.round(state.bathy.rotation3D) + '°');
    const tiltEl = document.getElementById('dash3DTiltSlider'); if (tiltEl) tiltEl.value = state.bathy.tilt3D;
    const rotEl  = document.getElementById('dash3DRotationSlider'); if (rotEl) rotEl.value = state.bathy.rotation3D;
    if (canvas) canvas.style.cursor = 'grab';
    state.dash3D._lastRenderAt = 0; // force un rendu immédiat plutôt que d'attendre le throttle
    renderDash3D();
  } else {
    if (canvas) canvas.style.cursor = '';
    closeDashCellInfo();
    // Restaure proprement l'affichage 2D précédent (Schéma ou Satellite) — réutilise la logique
    // déjà en place plutôt que de la dupliquer.
    toggleSatelliteViewDash(_satModeDash);
  }
}

function setDash3DRotation(deg) {
  state.bathy.rotation3D = parseFloat(deg) || 0;
  setText('dash3DRotationVal', Math.round(state.bathy.rotation3D) + '°');
  const rotEl = document.getElementById('bathyRotationSlider'); if (rotEl) rotEl.value = state.bathy.rotation3D;
  setText('bathyRotationVal', Math.round(state.bathy.rotation3D) + '°');
  state.dash3D._lastRenderAt = 0;
  renderDash3D();
}
function setDash3DTilt(deg) {
  state.bathy.tilt3D = Math.max(BATHY_TILT_MIN, Math.min(BATHY_TILT_MAX, parseFloat(deg) || BATHY_TILT_MIN));
  setText('dash3DTiltVal', Math.round(state.bathy.tilt3D) + '°');
  const tiltEl = document.getElementById('bathyTiltSlider'); if (tiltEl) tiltEl.value = state.bathy.tilt3D;
  setText('bathyTiltVal', Math.round(state.bathy.tilt3D) + '°');
  state.dash3D._lastRenderAt = 0;
  renderDash3D();
}

// Profondeur eau/vase par case pour la vue 3D en direct — le relevé le plus récent, tous types
// confondus, pour l'étang ENTIER. La bathymétrie "en direct" (voir startLiveBathySurveyIfEnabled)
// est une bathymétrie UNIQUE, toujours complète (jamais de case à null), dont la date se
// rafraîchit à chaque chantier : elle ressort donc naturellement comme "la plus récente" pendant
// et après un chantier suivi, sans logique de fusion séparée à maintenir ici.
function computeDashLiveRawReadings() {
  const pond = state.pond;
  if (!pond?.bathySurveys?.length) return null;
  const latest = pond.bathySurveys.reduce((a, b) => (b.date > a.date ? b : a));
  return latest.readings;
}

// Rendu de l'étang ENTIER (une seule résolution, un seul passage — comme l'onglet Bathymétrie)
// mis en cache sur un canevas hors-écran, en espace LOCAL (zoom3D=1, pan3D={0,0}) — le zoom/pan
// utilisateur s'applique à la COMPOSITION (ctx.drawImage, à l'intérieur de la même transform que
// le reste), pas au calcul, donc zoomer/déplacer la vue ne force jamais un recalcul. Recalculé
// quand la caméra (rotation/inclinaison), la taille du canevas, la palette ou l'étang changent,
// OU dès qu'une case vient d'être relevée pendant le travail (state.bathy._liveRevision, incrémenté
// par _recordLiveBathyReading) — mais pas plus souvent que MIN_REFRESH_MS même si des cases se
// terminent en continu (chantier rapide sur un grand étang) : un maillage fin superposé au maillage
// grossier a déjà été essayé (v77) pour donner un retour instantané case par case, mais crée une
// "couture" visible à la frontière (facettes fines et texturées d'un côté, larges facettes lisses
// de l'autre) même une fois couleur/hauteur/cadrage unifiés — signalé explicitement par l'utilisateur.
// Un seul passage, une seule résolution (comme l'onglet Bathymétrie), rafraîchi fréquemment plutôt
// que superposé : la couture disparaît, la mise à jour reste visible en quelques centaines de ms.
const DASH3D_BG_MIN_REFRESH_MS = 500;
const DASH3D_BG_MAX_STALE_MS = 3000;
function renderDash3DBackdropCached(W, H, raw, thetaRad, tiltRad, cs) {
  const key = [state.pond?.id, W, H, thetaRad.toFixed(3), tiltRad.toFixed(3), state.bathy.palette, state.bathy.show3DMap].join('|');
  const now = performance.now();
  const cache = state.dash3D._bg;
  const rev = state.bathy._liveRevision || 0;
  if (cache && cache.key === key) {
    const age = now - cache.at;
    const dataUnchanged = cache.rev === rev;
    if (age < DASH3D_BG_MAX_STALE_MS && (dataUnchanged || age < DASH3D_BG_MIN_REFRESH_MS)) return cache;
  }
  if (!state.dash3D._bgCanvas) state.dash3D._bgCanvas = document.createElement('canvas');
  const bgCanvas = state.dash3D._bgCanvas;
  const dpr = dash3DPixelRatio();
  bgCanvas.width  = Math.round(W * dpr);
  bgCanvas.height = Math.round(H * dpr);
  const bctx = bgCanvas.getContext('2d');
  bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  bctx.clearRect(0, 0, W, H);
  state.bathy._floorTilesDrawn = 0;
  renderBathy3DMeshStacked(bctx, W, H, raw, thetaRad, tiltRad, cs);
  const next = { key, at: now, rev, canvas: bgCanvas, floorTilesDrawn: state.bathy._floorTilesDrawn };
  state.dash3D._bg = next;
  return next;
}

// Vue 3D du tableau de bord — réutilise directement renderBathy3DMeshStacked (socle + vase +
// eau, fond satellite qui s'estompe avec l'inclinaison, palette courante) : même rendu que
// l'onglet Bathymétrie en "Profondeur totale", pas une réimplémentation séparée. state.bathy._
// meshLayout (posé par cette fonction) donne ensuite le repère exact (totalMin compris) pour
// placer le robot au bon niveau, y compris à l'intérieur de la vase.
function renderDash3D() {
  const canvas = document.getElementById('dashPondCanvas');
  const wrap   = document.getElementById('dashCanvasWrap');
  if (!canvas || !wrap || !state.dash3D.active) return;
  if (!wrap.clientWidth) return; // onglet caché — rien à dessiner pour l'instant

  const now = performance.now();
  if (now - state.dash3D._lastRenderAt < DASH3D_THROTTLE_MS) return;
  state.dash3D._lastRenderAt = now;

  // W/H restent le repère logique (pixels CSS) utilisé par tout le reste de cette fonction
  // (fitScale, offX/offY, dessin du robot...) — seul le bitmap réel du canevas (canvas.width/
  // height) est agrandi d'un facteur dpr, via une transform posée une fois ici, pour un rendu
  // net sur écran Retina/mobile (voir dash3DPixelRatio).
  const W = wrap.clientWidth, H = wrap.clientHeight;
  const dpr = dash3DPixelRatio();
  canvas.width  = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  canvas.style.width  = W + 'px';
  canvas.style.height = H + 'px';
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0d1424'; ctx.fillRect(0, 0, W, H);

  const pond = state.pond;
  if (!pond || !state.cells.length) return;

  const thetaRad = state.bathy.rotation3D * Math.PI / 180;
  const tiltRad  = state.bathy.tilt3D     * Math.PI / 180;
  const cs = params.cellSize;
  const bbox = getPondBbox(pond);
  const raw = computeDashLiveRawReadings();

  // Zoom/pan utilisateur — même transform et mêmes valeurs partagées (state.bathy.zoom3D/pan3D)
  // que l'onglet Bathymétrie (voir renderBathyCanvas) : zoomer/déplacer la vue 3D depuis l'un des
  // deux onglets se retrouve dans l'autre, comme une seule et même caméra 3D.
  const { zoom3D, pan3D } = state.bathy;
  ctx.save();
  ctx.translate(W / 2 + pan3D.x, H / 2 + pan3D.y);
  ctx.scale(zoom3D, zoom3D);
  ctx.translate(-W / 2, -H / 2);
  state.bathy._floorTilesDrawn = 0;

  if (!raw || !raw.some(Boolean)) {
    renderDash3DFlatFallback(ctx, W, H, thetaRad, tiltRad, cs, bbox);
  } else {
    // Étang entier, un seul passage à une seule résolution — mis en cache (voir
    // renderDash3DBackdropCached) car ce passage coûte ~150-400ms sur un grand étang réel (même
    // décimé, il doit parcourir chaque case pour connaître l'emprise et les valeurs), bien trop
    // pour le refaire à chaque tick throttlé (~200ms). Se rafraîchit tout seul au bout de 3s pour
    // rester "vivant" pendant un chantier, sans le défaut d'un second maillage plus fin superposé
    // (testé en v77 : même une fois couleur/hauteur/cadrage unifiés entre les deux passages, la
    // différence de résolution des mailles créait encore une "couture" visible à la frontière —
    // signalé par l'utilisateur, qui disparaissait dès que ce second passage ne se déclenchait
    // plus, une fois la zone terminée). Un seul passage, comme l'onglet Bathymétrie.
    const bg = renderDash3DBackdropCached(W, H, raw, thetaRad, tiltRad, cs);
    // Taille de destination explicite (W,H logiques) : bg.canvas a un bitmap dpr× plus grand
    // (voir renderDash3DBackdropCached) — sans ces arguments, drawImage utiliserait sa taille
    // intrinsèque comme taille de destination dans notre repère déjà mis à l'échelle par dpr,
    // ce qui dessinerait l'image dpr fois trop grande.
    ctx.drawImage(bg.canvas, 0, 0, W, H);
    state.bathy._floorTilesDrawn = state.bathy._floorTilesDrawn || bg.floorTilesDrawn;
    const layout = state.bathy._meshLayout;
    if (layout) {
      drawDashRobot3D(ctx, thetaRad, tiltRad, layout.heightScale, cs, bbox, layout.fitScale, layout.offX, layout.offY, layout.totalMin ?? 0, raw);
    }
  }
  ctx.restore();

  // Voile d'assombrissement du fond satellite hors de la transform zoom/pan (espace identité),
  // pour toujours couvrir tout le canevas physique quel que soit le niveau de zoom/pan courant —
  // même raisonnement que renderBathyCanvas.
  if (state.bathy._floorTilesDrawn) {
    ctx.fillStyle = 'rgba(8,12,20,0.32)';
    ctx.fillRect(0, 0, W, H);
  }
}

// Repli quand aucun relevé bathymétrique n'est disponible : juste le contour de l'étang à plat,
// pour situer le robot malgré tout plutôt que de laisser un écran vide.
function renderDash3DFlatFallback(ctx, W, H, thetaRad, tiltRad, cs, bbox) {
  const corners = [[bbox.minX, bbox.minY], [bbox.maxX, bbox.minY], [bbox.maxX, bbox.maxY], [bbox.minX, bbox.maxY]];
  const pts = corners.map(([wx, wy]) => {
    const colF = (wx - bbox.minX) / cs - 0.5, rowF = (wy - bbox.minY) / cs - 0.5;
    return bathyMeshProjectXY(colF, rowF, 0, thetaRad, tiltRad, 1, cs);
  });
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  pts.forEach(p => { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); });
  const spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
  const fitScale = Math.min((W * 0.86) / spanX, (H * 0.78) / spanY);
  const offX = W / 2 - ((minX + maxX) / 2) * fitScale;
  const offY = H / 2 - ((minY + maxY) / 2) * fitScale;
  ctx.fillStyle = 'rgba(56,189,248,0.12)';
  ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2;
  ctx.beginPath();
  pts.forEach((p, i) => { const x = p.x * fitScale + offX, y = p.y * fitScale + offY; i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y); });
  ctx.closePath(); ctx.fill(); ctx.stroke();
  drawDashRobot3D(ctx, thetaRad, tiltRad, 1, cs, bbox, fitScale, offX, offY, 0, null);
}

// Dimensions RÉELLES du robot (mètres) — mêmes valeurs que le modèle détaillé de l'onglet Robot
// (buildRobotBoxes) : 4 flotteurs Rotax rectangulaires (106×54cm) formant 2 pontons gauche/droite,
// séparés par le couloir central de 92cm où se trouve l'armature/pompe.
const ROBOT_REAL_FLOAT_HALF_X = 0.27, ROBOT_REAL_FLOAT_HALF_Y = 0.53;
const ROBOT_REAL_FLOAT_CENTER_X = 0.73, ROBOT_REAL_FLOAT_CENTER_Y = 0.72;
const ROBOT_REAL_HALF_X = ROBOT_REAL_FLOAT_CENTER_X + ROBOT_REAL_FLOAT_HALF_X; // 1.00m (largeur/2)
const ROBOT_REAL_HALF_Y = ROBOT_REAL_FLOAT_CENTER_Y + ROBOT_REAL_FLOAT_HALF_Y; // 1.25m (longueur/2)

// Offsets (en "cases", donc dépendant de cellSize) des 4 flotteurs — recalculé à chaque appel
// plutôt qu'une constante figée, car la taille réelle du robot (mètres) ne dépend pas de
// cellSize alors que ces offsets si (voir robotOffset/screenAt, qui raisonnent en cases comme le
// maillage bathymétrique).
function dashRobotFloatPolys(cs) {
  const hx = ROBOT_REAL_FLOAT_HALF_X / cs, hy = ROBOT_REAL_FLOAT_HALF_Y / cs;
  const cx = ROBOT_REAL_FLOAT_CENTER_X / cs, cy = ROBOT_REAL_FLOAT_CENTER_Y / cs;
  const out = [];
  for (const [fx, fy] of [[cx, cy], [-cx, cy], [cx, -cy], [-cx, -cy]]) {
    out.push([[fx - hx, fy - hy], [fx + hx, fy - hy], [fx + hx, fy + hy], [fx - hx, fy + hy]]);
  }
  return out;
}

// Modélise le robot en 3D à la surface de l'eau (plateforme modulaire à flotteurs + mât/antenne,
// d'après la photo du robot réel) + pompe qui descend/remonte en direct, projetée dans le MÊME
// repère (val - totalMin) que le maillage à 3 couches — la pompe pénètre donc visuellement la
// vase exactement au niveau où sa surface est réellement dessinée (bathyMudTopVal), pas une
// approximation indépendante : sous la profondeur d'eau réelle de cette case, on interpole entre
// la surface de vase (affichée, donc exagérée) et le socle selon la fraction de vase déjà traversée.
function drawDashRobot3D(ctx, thetaRad, tiltRad, heightScale, cs, bbox, fitScale, offX, offY, totalMin, raw) {
  const robot = state.robot;
  if (!Number.isFinite(robot.x) || !Number.isFinite(robot.y)) return;
  const colF = (robot.x - bbox.minX) / cs - 0.5;
  const rowF = (robot.y - bbox.minY) / cs - 0.5;

  let waterHere = params.waterDepth, mudHere = params.mudDepth;
  if (raw) {
    const nearestCol = Math.round(colF), nearestRow = Math.round(rowF);
    for (let i = 0; i < state.cells.length; i++) {
      const c = state.cells[i];
      if (c.col === nearestCol && c.row === nearestRow && raw[i]) { waterHere = raw[i].water; mudHere = raw[i].mud; break; }
    }
  }

  function screenAt(val) {
    const p = bathyMeshProjectXY(colF, rowF, val - totalMin, thetaRad, tiltRad, heightScale, cs);
    return { x: p.x * fitScale + offX, y: p.y * fitScale + offY };
  }

  const center = screenAt(totalMin);

  // L'icône du robot (flotteurs/mât/pompe) est dessinée comme un repère orienté par la rotation
  // (thetaRad), mais PAS déformé par l'inclinaison (tiltRad) comme une vraie face du maillage.
  // Une plateforme est plate (mêmes 4 coins à la même hauteur) : projetée avec la formule exacte
  // du relief, elle s'écrase en une ligne quasi invisible à faible inclinaison (vue proche du
  // côté) — correct pour le relief (qui a un vrai volume pour compenser), mais ça faisait
  // disparaître le robot lui-même tout en laissant le mât/la pompe (mesurés sur un seul coin,
  // donc pas forcément écrasés pareil selon la rotation) à leur taille normale : robot illisible,
  // pompe qui semblait flotter toute seule bien plus grosse que le reste. `tiltSquash` (plancher
  // 0.55, au lieu de sin(tiltRad) qui peut descendre à ~0.09) garde un soupçon de perspective sans
  // jamais faire disparaître le robot. `platformPxHalf` dérive de cs*fitScale (taille d'une case à
  // l'écran), une mesure stable qui ne dépend pas de l'inclinaison — donc mât/pompe restent
  // proportionnés à une plateforme qui, elle, ne disparaît plus.
  // platformPxHalf dérive maintenant de la vraie demi-largeur du robot (mètres) × fitScale (px
  // par mètre, voir robotOffset ci-dessous), pas d'une fraction arbitraire d'une case — la
  // plateforme est donc à la bonne taille RÉELLE par rapport au maillage/quadrillage, pas juste
  // "à peu près une case".
  const platformPxHalf = Math.max(4, ROBOT_REAL_HALF_X * fitScale);
  const tiltSquash = 0.55 + 0.45 * Math.sin(tiltRad);
  function robotOffset(dc, dr) {
    const wx = dc * cs, wy = dr * cs;
    const rx = wx * Math.cos(thetaRad) - wy * Math.sin(thetaRad);
    const ry = wx * Math.sin(thetaRad) + wy * Math.cos(thetaRad);
    return { x: center.x + rx * fitScale, y: center.y + ry * fitScale * tiltSquash };
  }
  const lw = f => Math.max(1, platformPxHalf * f);

  ctx.save();

  // 4 flotteurs Rotax formant 2 pontons gauche/droite séparés par le couloir central (mêmes
  // proportions réelles que le modèle détaillé de l'onglet Robot), pas un simple carré plein.
  ctx.fillStyle = '#334155';
  ctx.strokeStyle = '#94a3b8';
  ctx.lineWidth = lw(0.05);
  for (const corners of dashRobotFloatPolys(cs)) {
    const pontoon = corners.map(([dc, dr]) => robotOffset(dc, dr));
    ctx.beginPath();
    pontoon.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    ctx.fill(); ctx.stroke();
  }

  // Propulseurs — nord/sud (couloir central, au-delà des flotteurs) et est/ouest (espace entre
  // les 2 flotteurs de chaque ponton), comme sur le modèle détaillé de l'onglet Robot — pas sous
  // les flotteurs eux-mêmes.
  ctx.fillStyle = '#0b0f19';
  ctx.strokeStyle = '#475569';
  ctx.lineWidth = lw(0.04);
  const thrusterR = Math.max(1.5, platformPxHalf * 0.1);
  const thrusterOffsets = [
    [0, ROBOT_REAL_HALF_Y / cs], [0, -ROBOT_REAL_HALF_Y / cs],
    [ROBOT_REAL_FLOAT_CENTER_X / cs, 0], [-ROBOT_REAL_FLOAT_CENTER_X / cs, 0],
  ];
  for (const [dc, dr] of thrusterOffsets) {
    const p = robotOffset(dc, dr);
    ctx.beginPath(); ctx.arc(p.x, p.y, thrusterR, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }

  // Mât central (boîtier électronique + antenne GPS, comme sur la photo) — trait simple en
  // espace écran plutôt qu'une vraie extrusion 3D : juste un repère schématique, pas une pièce
  // du relief à projeter avec la même précision que le maillage. Le mât reste nettement plus
  // petit que l'empreinte de la plateforme (proportions de la photo), pas l'inverse.
  const mastH = platformPxHalf * 0.9;
  const mastTop = { x: center.x, y: center.y - mastH };
  ctx.strokeStyle = '#94a3b8';
  ctx.lineWidth = lw(0.1);
  ctx.beginPath(); ctx.moveTo(center.x, center.y); ctx.lineTo(mastTop.x, mastTop.y); ctx.stroke();
  // Antenne GPS (fine tige qui dépasse du boîtier).
  ctx.lineWidth = lw(0.05);
  ctx.beginPath(); ctx.moveTo(mastTop.x, mastTop.y); ctx.lineTo(mastTop.x, mastTop.y - mastH * 0.35); ctx.stroke();
  // Boîtier électronique + écran.
  ctx.fillStyle = '#0f172a';
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = lw(0.05);
  const boxW = platformPxHalf * 0.5, boxH = platformPxHalf * 0.35;
  ctx.beginPath();
  ctx.roundRect(mastTop.x - boxW / 2, mastTop.y - boxH * 0.3, boxW, boxH, Math.max(1, boxH * 0.2));
  ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#22c55e';
  ctx.beginPath(); ctx.arc(mastTop.x, mastTop.y - boxH * 0.05, Math.max(1, platformPxHalf * 0.08), 0, Math.PI * 2); ctx.fill();

  const pumpDepth = Number.isFinite(robot.pumpDepth) ? robot.pumpDepth : 0;
  if (pumpDepth > 0.02) {
    // Repère commun avec le maillage (val - totalMin, voir renderBathy3DMeshStacked) : le socle
    // de CETTE case est à "total", la surface de vase à bathyMudTopVal(...,totalMin) — passer 0
    // au lieu de totalMin décalait tout le trajet de la pompe d'un offset fixe (l'écart entre le
    // fond de cette case et la case la moins profonde de tout l'étang), l'empêchant de sembler
    // atteindre le vrai fond. La portion "encore en pleine eau" est elle aussi interpolée vers ce
    // même repère (proportionnellement, pas en mètres bruts) pour rester continue à la jonction.
    const total = waterHere + mudHere;
    const mudTop = bathyMudTopVal(waterHere, mudHere, totalMin);
    let pumpVal;
    if (pumpDepth <= waterHere) {
      pumpVal = waterHere > 0 ? totalMin + (pumpDepth / waterHere) * (mudTop - totalMin) : totalMin;
    } else {
      const intoMudFrac = mudHere > 0 ? Math.min(1, (pumpDepth - waterHere) / mudHere) : 1;
      pumpVal = mudTop + intoMudFrac * (total - mudTop);
    }
    const pPump = screenAt(pumpVal);

    ctx.strokeStyle = 'rgba(125,211,252,0.85)';
    ctx.lineWidth = lw(0.12);
    ctx.beginPath(); ctx.moveTo(center.x, center.y); ctx.lineTo(pPump.x, pPump.y); ctx.stroke();

    // Boîtier du moteur/pompe — nettement plus petit que la plateforme (comme le bloc noir sous
    // le robot réel sur la photo), proportionnel à platformPxHalf comme le reste du robot, pas
    // une taille fixe en pixels (c'est ce qui le faisait paraître plus gros que tout le robot une
    // fois dézoomé).
    const pumping = robot.pumpState === 'pumping';
    const inMud = pumpDepth > waterHere;
    const pumpW = platformPxHalf * 0.5, pumpH = platformPxHalf * 0.65;
    ctx.globalAlpha = inMud ? 0.92 : 1; // à peine estompé une fois dans la vase, juste un indice d'immersion
    ctx.fillStyle   = pumping ? '#10b981' : '#2563eb';
    ctx.strokeStyle = pumping ? '#6ee7b7' : '#93c5fd';
    if (pumping) { ctx.shadowColor = '#34d399'; ctx.shadowBlur = Math.max(2, platformPxHalf * 0.2); }
    ctx.beginPath();
    ctx.roundRect(pPump.x - pumpW / 2, pPump.y - pumpH * 0.5, pumpW, pumpH, Math.max(1, pumpW * 0.25));
    ctx.fill(); ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;
  }
  ctx.restore();
}

// Hit-test au clic sur la vue 3D du tableau de bord — même principe que _bathyHitTest3DMesh,
// mais sur les valeurs LIVE (computeDashLiveRawReadings), pas sur le relevé sélectionné dans
// l'onglet Bathymétrie : on veut voir la donnée qui a servi à ce même rendu.
function _dash3DHitTest(px, py) {
  const L = state.bathy._meshLayout;
  if (!L || !state.pond) return null;
  const raw = computeDashLiveRawReadings();
  if (!raw) return null;
  const thetaRad = state.bathy.rotation3D * Math.PI / 180;
  const tiltRad  = state.bathy.tilt3D     * Math.PI / 180;
  const cs = params.cellSize;
  const valOffset = L.totalMin != null ? L.totalMin : 0;
  let best = null, bestDist = Infinity;
  state.cells.forEach((c, i) => {
    if (!raw[i]) return;
    const total = raw[i].water + raw[i].mud;
    const p = bathyMeshProjectXY(c.col, c.row, total - valOffset, thetaRad, tiltRad, L.heightScale, cs);
    const x = p.x * L.fitScale + L.offX, y = p.y * L.fitScale + L.offY;
    const d = Math.hypot(x - px, y - py);
    if (d < bestDist) { bestDist = d; best = i; }
  });
  const thresh = Math.max(8, cs * L.fitScale * 0.7);
  return bestDist <= thresh ? best : null;
}

function dash3DCellInfoHTML(idx) {
  const cell = state.cells[idx];
  const pond = state.pond;
  if (!cell || !pond) return '';
  const fmt = v => v.toFixed(2) + ' m';
  let html = `<div class="bathy-cell-info-coords">Case (col ${cell.col}, ligne ${cell.row})</div>`;

  const raw = computeDashLiveRawReadings();
  const current = raw ? raw[idx] : null;
  if (current) {
    html += `<div class="bathy-cell-info-row"><span>💧 Eau</span><b>${fmt(current.water)}</b></div>`;
    html += `<div class="bathy-cell-info-row"><span>🟤 Vase</span><b>${fmt(current.mud)}</b></div>`;
    html += `<div class="bathy-cell-info-row"><span>Profondeur totale</span><b>${fmt(current.water + current.mud)}</b></div>`;
  } else {
    html += `<div class="bathy-cell-info-empty">Aucun relevé pour cette case.</div>`;
  }

  const before = latestBathySurvey(pond, 'before');
  const rb = before?.readings[idx];
  if (rb && current) {
    const diffMud = Math.round(rb.mud * 100) / 100 - Math.round(current.mud * 100) / 100;
    if (Math.abs(diffMud) > 0.001) {
      const sign = diffMud >= 0 ? '−' : '+';
      html += `<div class="bathy-cell-info-sep"></div>`;
      html += `<div class="bathy-cell-info-row bathy-cell-info-diff"><span>Vase retirée (ce chantier)</span><b>${sign}${Math.abs(diffMud).toFixed(2)} m</b></div>`;
    }
  }
  if (cell.completed) html += `<div class="bathy-cell-info-row"><span>✅ Case nettoyée</span></div>`;
  return html;
}
function showDashCellInfo(idx) {
  const card = document.getElementById('dashCellInfo');
  const body = document.getElementById('dashCellInfoBody');
  if (!card || !body) return;
  body.innerHTML = dash3DCellInfoHTML(idx);
  card.style.display = 'block';
}
function closeDashCellInfo() {
  const card = document.getElementById('dashCellInfo');
  if (card) card.style.display = 'none';
}

// Point d'entrée commun clic (souris/tactile) sur la vue 3D du tableau de bord — voir
// _handleBathy3DClick, même principe.
function _handleDash3DClick(clientX, clientY, canvas) {
  if (!state.pond) return;
  const rect = canvas.getBoundingClientRect();
  const raw = { x: clientX - rect.left, y: clientY - rect.top };
  const local = _bathy3DScreenToLocal(raw.x, raw.y, canvas);
  const idx = _dash3DHitTest(local.x, local.y);
  if (idx != null) showDashCellInfo(idx); else closeDashCellInfo();
}

// Zoom/pan/tap souris + tactile sur la vue 3D du tableau de bord — même mécanique que
// _initBathy3DPanZoomEvents, sur state.bathy.zoom3D/pan3D (partagé avec l'onglet Bathymétrie :
// une seule caméra 3D) mais gérée par state.dash3D.active plutôt que state.bathy.mode. Les rendus
// passent par renderDash3D() (donc restent soumis à son throttle) pour ne pas réintroduire le
// ralentissement déjà corrigé pendant qu'une simulation tourne en parallèle.
let _dash3DDrag = null;
let _dash3DTouch = null;
function _initDash3DPanZoomEvents() {
  const canvas = document.getElementById('dashPondCanvas');
  if (!canvas) return;

  canvas.addEventListener('wheel', e => {
    if (!state.dash3D.active) return;
    e.preventDefault();
    const p = _bathyCanvasPoint(e, canvas);
    _zoomBathy3DAt(p.x, p.y, canvas, e.deltaY < 0 ? 1.12 : 1 / 1.12, renderDash3D);
  }, { passive: false });

  canvas.addEventListener('mousedown', e => {
    if (!state.dash3D.active || e.button !== 0) return;
    _dash3DDrag = { startX: e.clientX, startY: e.clientY, panX: state.bathy.pan3D.x, panY: state.bathy.pan3D.y };
    canvas.style.cursor = 'grabbing';
  });
  window.addEventListener('mousemove', e => {
    if (!_dash3DDrag) return;
    state.bathy.pan3D.x = _dash3DDrag.panX + (e.clientX - _dash3DDrag.startX);
    state.bathy.pan3D.y = _dash3DDrag.panY + (e.clientY - _dash3DDrag.startY);
    renderDash3D();
  });
  window.addEventListener('mouseup', e => {
    if (_dash3DDrag) {
      const moved = Math.hypot(e.clientX - _dash3DDrag.startX, e.clientY - _dash3DDrag.startY);
      _dash3DDrag = null;
      canvas.style.cursor = state.dash3D.active ? 'grab' : '';
      if (moved < 6 && state.dash3D.active) _handleDash3DClick(e.clientX, e.clientY, canvas);
    }
  });

  canvas.addEventListener('touchstart', e => {
    if (!state.dash3D.active) return;
    if (e.touches.length === 1) {
      const t = e.touches[0];
      _dash3DTouch = { mode: 'pan', x: t.clientX, y: t.clientY, panX: state.bathy.pan3D.x, panY: state.bathy.pan3D.y };
    } else if (e.touches.length === 2) {
      const [a, b] = e.touches;
      _dash3DTouch = {
        mode: 'pinch',
        dist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
        zoom: state.bathy.zoom3D,
        angle: Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX) * 180 / Math.PI,
        rotation: state.bathy.rotation3D,
      };
    }
  }, { passive: true });

  canvas.addEventListener('touchmove', e => {
    if (!state.dash3D.active || !_dash3DTouch) return;
    if (_dash3DTouch.mode === 'pan' && e.touches.length === 1) {
      const t = e.touches[0];
      state.bathy.pan3D.x = _dash3DTouch.panX + (t.clientX - _dash3DTouch.x);
      state.bathy.pan3D.y = _dash3DTouch.panY + (t.clientY - _dash3DTouch.y);
      renderDash3D();
    } else if (_dash3DTouch.mode === 'pinch' && e.touches.length === 2) {
      const [a, b] = e.touches;
      const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
      state.bathy.zoom3D = Math.max(BATHY_ZOOM_MIN, Math.min(BATHY_ZOOM_MAX, _dash3DTouch.zoom * (dist / _dash3DTouch.dist)));
      const angle = Math.atan2(b.clientY - a.clientY, b.clientX - a.clientX) * 180 / Math.PI;
      let rotation = (_dash3DTouch.rotation + (angle - _dash3DTouch.angle)) % 360;
      if (rotation < 0) rotation += 360;
      setDash3DRotation(rotation);
    }
    e.preventDefault();
  }, { passive: false });

  canvas.addEventListener('touchend', e => {
    if (_dash3DTouch && _dash3DTouch.mode === 'pan' && e.changedTouches.length) {
      const t = e.changedTouches[0];
      const moved = Math.hypot(t.clientX - _dash3DTouch.x, t.clientY - _dash3DTouch.y);
      if (moved < 8) _handleDash3DClick(t.clientX, t.clientY, canvas);
    }
    _dash3DTouch = null;
  });
}

// Légende graduée — repères de profondeur alignés sur le dégradé (pas juste min/max aux deux
// bouts) pour qu'on puisse lire directement quelle teinte correspond à quelle profondeur,
// comme sur les cartes bathymétriques classiques.
function _bathyLegendTicksHTML(min, max, unit) {
  const steps = 5;
  const range = max - min;
  let html = '';
  for (let i = 0; i <= steps; i++) {
    const frac  = i / steps;
    const val   = min + range * frac;
    const align = i === 0 ? '0%' : i === steps ? '-100%' : '-50%';
    const label = i === steps ? `${val.toFixed(2)} ${unit}` : val.toFixed(2);
    html += `<span class="bathy-legend-tick" style="left:${(frac * 100).toFixed(2)}%;transform:translateX(${align})">${label}</span>`;
  }
  return html;
}

function updateBathyLegend() {
  const bar = document.getElementById('bathyLegendBar');
  const ticksEl = document.getElementById('bathyLegendTicks');
  const titleEl = document.getElementById('bathyLegendTitle');
  if (!bar) return;
  const metric = state.bathy.metric;
  bar.style.background = bathyLegendGradientCSS(metric);
  if (titleEl) titleEl.textContent = bathyMetricLabel(metric);

  const { _lastMin: min, _lastMax: max } = state.bathy;
  const unit = bathyMetricUnit(metric);
  if (ticksEl) ticksEl.innerHTML = (min == null || max == null) ? '' : _bathyLegendTicksHTML(min, max, unit);

  // En "profondeur totale", la vase et l'eau sont fondues dans une seule valeur combinée —
  // on ajoute donc leurs propres graduations (comme sur les Colonnes/Surface lisse qui montrent
  // les deux couches séparément) pour pouvoir lire directement quelle teinte correspond à
  // quelle profondeur de vase ou d'eau, pas seulement au total.
  const mudWrap = document.getElementById('bathyLegendMudWrap');
  const waterWrap = document.getElementById('bathyLegendWaterWrap');
  if (mudWrap && waterWrap) {
    const raw = metric === 'total' ? computeBathyRawReadings() : null;
    if (raw) {
      const waterVals = [], mudVals = [];
      raw.forEach(r => { if (r) { waterVals.push(r.water); mudVals.push(r.mud); } });
      if (waterVals.length) {
        const mMin = Math.min(...mudVals), mMax = Math.max(...mudVals);
        const wMin = Math.min(...waterVals), wMax = Math.max(...waterVals);
        document.getElementById('bathyLegendMudBar').style.background = bathyLegendGradientCSS('mud');
        document.getElementById('bathyLegendMudTicks').innerHTML = _bathyLegendTicksHTML(mMin, mMax, 'm');
        document.getElementById('bathyLegendWaterBar').style.background = bathyLegendGradientCSS('water');
        document.getElementById('bathyLegendWaterTicks').innerHTML = _bathyLegendTicksHTML(wMin, wMax, 'm');
        mudWrap.style.display = 'block';
        waterWrap.style.display = 'block';
      } else {
        mudWrap.style.display = 'none';
        waterWrap.style.display = 'none';
      }
    } else {
      mudWrap.style.display = 'none';
      waterWrap.style.display = 'none';
    }
  }
}

// ── Vue satellite/plan réelle (Leaflet) — même style de fond que le tableau de bord,
// zoom/pan natifs, cases colorées à l'échelle exacte. ──────────────────────────────────────
let _leafletMapBathy   = null;
let _bathyCellRects    = [];
let _bathyCellRenderer = null;
let _bathyBaseLayer    = null;
let _bathyMarkerLayer  = null;

function initLeafletMapBathy() {
  if (_leafletMapBathy) { setTimeout(() => _leafletMapBathy.invalidateSize(), 50); return; }
  const container = document.getElementById('leaflet-container-bathy');
  if (!container || typeof L === 'undefined') return;

  _leafletMapBathy = L.map('leaflet-container-bathy', { zoomControl: false });
  _leafletMapBathy.setView([0, 0], 2);

  const style = MAP_STYLES[_currentMapStyle];
  L.tileLayer(style.url, { attribution: style.attribution, maxZoom: 23, maxNativeZoom: style.maxNativeZoom }).addTo(_leafletMapBathy);
  if (style.labels) {
    L.tileLayer(style.labels, { attribution: '', maxZoom: 23, maxNativeZoom: style.maxNativeZoom, opacity: 0.65 }).addTo(_leafletMapBathy);
  }
  L.control.zoom({ position: 'bottomright' }).addTo(_leafletMapBathy);

  _rebuildBathyBaseLayer();
  _rebuildBathyCellLayers();
  _addSelectionHandlersBathy();
  _applyModeToLeafletBathy();
}

// Même bascule outil Sélection/Vue que le tableau de bord (state.view.mode, partagé) — en mode
// Vue, le glisser Leaflet natif (pan) reste actif ; en mode Sélection, il est désactivé pour
// laisser place au tracé du rectangle de sélection (voir _addSelectionHandlersBathy).
function _applyModeToLeafletBathy() {
  if (!_leafletMapBathy) return;
  if (state.view.mode === 'select') {
    _leafletMapBathy.dragging.disable();
    _leafletMapBathy.getContainer().style.cursor = 'crosshair';
  } else {
    _leafletMapBathy.dragging.enable();
    _leafletMapBathy.getContainer().style.cursor = 'grab';
  }
}

// Sélection directe sur la carte (glisser = rectangle, clic simple = bascule une case) — mêmes
// gestes que _addSelectionHandlersDash sur le tableau de bord, même état de sélection partagé
// (state.cells[i].selected), donc la sélection faite ici est exactement celle utilisée par
// startBathySurvey() et reste visible/modifiable depuis le tableau de bord aussi.
function _addSelectionHandlersBathy() {
  let _startLL = null, _startPt = null, _selRectLayer = null;

  _leafletMapBathy.on('mousedown', e => {
    if (state.view.mode !== 'select' || e.originalEvent.button !== 0) return;
    _startLL = e.latlng;
    _startPt = e.containerPoint;
    _leafletMapBathy.dragging.disable();
    e.originalEvent.preventDefault();
  });

  _leafletMapBathy.on('mousemove', e => {
    if (!_startLL) return;
    if (_selRectLayer) _leafletMapBathy.removeLayer(_selRectLayer);
    _selRectLayer = L.rectangle([_startLL, e.latlng], {
      color: '#0ea5e9', weight: 1.5, fillColor: '#0ea5e9', fillOpacity: 0.08,
      dashArray: '5,4', interactive: false,
    }).addTo(_leafletMapBathy);
  });

  _leafletMapBathy.on('mouseup', e => {
    if (!_startLL) return;
    if (_selRectLayer) { _leafletMapBathy.removeLayer(_selRectLayer); _selRectLayer = null; }
    if (state.view.mode === 'select') _leafletMapBathy.dragging.disable();
    else _leafletMapBathy.dragging.enable();

    const origin = state.pond?.origin; if (!origin) { _startLL = null; return; }
    const dx = Math.abs(e.containerPoint.x - _startPt.x);
    const dy = Math.abs(e.containerPoint.y - _startPt.y);
    const hcs = params.cellSize / 2;

    if (dx > 8 || dy > 8) {
      const swLL = { lat: Math.min(_startLL.lat, e.latlng.lat), lng: Math.min(_startLL.lng, e.latlng.lng) };
      const neLL = { lat: Math.max(_startLL.lat, e.latlng.lat), lng: Math.max(_startLL.lng, e.latlng.lng) };
      const sw = latLngToMeters(swLL.lat, swLL.lng, origin.lat, origin.lng);
      const ne = latLngToMeters(neLL.lat, neLL.lng, origin.lat, origin.lng);
      let changed = false;
      for (const cell of state.cells) {
        if (cell.reachable === false) continue;
        if (cell.cx + hcs > sw.x && cell.cx - hcs < ne.x && cell.cy + hcs > sw.y && cell.cy - hcs < ne.y) {
          cell.selected = true; changed = true;
        }
      }
      if (changed) { _updateBathyCellStyles(); renderAllPondCanvases(); if (_satModeDash && typeof L !== 'undefined') _rebuildCellLayersDash(); debouncedSaveSelection(); }
    } else {
      const local = latLngToMeters(e.latlng.lat, e.latlng.lng, origin.lat, origin.lng);
      const cell = state.cells.find(c => Math.abs(c.cx - local.x) <= hcs && Math.abs(c.cy - local.y) <= hcs);
      if (cell && cell.reachable !== false) { cell.selected = !cell.selected; _updateBathyCellStyles(); renderAllPondCanvases(); if (_satModeDash && typeof L !== 'undefined') _rebuildCellLayersDash(); debouncedSaveSelection(); }
    }
    _startLL = null; _startPt = null;
  });

  _leafletMapBathy.getContainer().addEventListener('mouseleave', () => {
    if (_selRectLayer) { _leafletMapBathy.removeLayer(_selRectLayer); _selRectLayer = null; }
    if (_startLL) { if (state.view.mode === 'select') _leafletMapBathy.dragging.disable(); else _leafletMapBathy.dragging.enable(); _startLL = null; }
  });

  // Mode Vue : un clic sur une case affiche sa fiche d'info au lieu de (dé)sélectionner —
  // le glisser natif Leaflet (pan) reste actif, ce handler ne réagit qu'au clic simple.
  _leafletMapBathy.on('click', e => {
    if (state.view.mode !== 'view') return;
    const origin = state.pond?.origin; if (!origin) return;
    const local = latLngToMeters(e.latlng.lat, e.latlng.lng, origin.lat, origin.lng);
    const hcs = params.cellSize / 2;
    const idx = state.cells.findIndex(c => Math.abs(c.cx - local.x) <= hcs && Math.abs(c.cy - local.y) <= hcs);
    if (idx !== -1) showBathyCellInfo(idx); else closeBathyCellInfo();
  });
}

function _rebuildBathyBaseLayer() {
  if (_bathyBaseLayer) { try { _leafletMapBathy.removeLayer(_bathyBaseLayer); } catch {} _bathyBaseLayer = null; }
  if (!state.pond || !isValidOrigin(state.pond.origin)) return;
  const polyLL = state.pond.polygon.map(p => { const ll = metersToLatLng(p.x, p.y); return [ll.lat, ll.lng]; });
  _bathyBaseLayer = L.polygon(polyLL, { color: '#e6edf3', weight: 1.5, fillOpacity: 0, dashArray: '4,4' }).addTo(_leafletMapBathy);
  _leafletMapBathy.fitBounds(_bathyBaseLayer.getBounds(), { padding: [24, 24] });
}

// Rebuild complet (chargement d'étang) : géométrie des cases seulement, la couleur est mise à
// jour séparément et bien plus souvent par _updateBathyCellStyles() (changement de métrique/
// relevé/palette — pas besoin de recréer les rectangles à chaque fois, juste leur style).
function _rebuildBathyCellLayers() {
  for (const l of _bathyCellRects) { if (l) try { _leafletMapBathy.removeLayer(l); } catch {} }
  _bathyCellRects.length = 0;
  if (!state.pond) return;
  if (!_bathyCellRenderer) _bathyCellRenderer = L.canvas({ padding: 0.5 });
  const cs = params.cellSize;
  for (const cell of state.cells) {
    const sw = metersToLatLng(cell.cx - cs / 2, cell.cy - cs / 2);
    const ne = metersToLatLng(cell.cx + cs / 2, cell.cy + cs / 2);
    if (!sw || !ne) { _bathyCellRects.push(null); continue; }
    const rect = L.rectangle([[sw.lat, sw.lng], [ne.lat, ne.lng]], {
      renderer: _bathyCellRenderer, stroke: false, fillOpacity: 0,
    }).addTo(_leafletMapBathy);
    _bathyCellRects.push(rect);
  }
}

// La couleur de remplissage vient du relevé (données) ; le contour indique la sélection
// courante (cases à relever au prochain lancement) — les deux sont indépendants, une case déjà
// relevée reste sélectionnable pour un nouveau passage (contrôle, après travaux...).
function _updateBathyCellStyles() {
  if (!_leafletMapBathy || !_bathyCellRects.length) return;
  const values = computeBathyDisplayValues();
  const min = state.bathy._lastMin, max = state.bathy._lastMax;
  const range = (max - min) || (Math.abs(max) || 1) * 0.05 || 1;
  const metric = state.bathy.metric;
  for (let i = 0; i < _bathyCellRects.length; i++) {
    const rect = _bathyCellRects[i];
    if (!rect) continue;
    const selected = !!state.cells[i]?.selected;
    const style = selected
      ? { stroke: true, color: '#0ea5e9', weight: 1.5, opacity: 0.85 }
      : { stroke: false };
    const v = values ? values[i] : null;
    if (v == null || min == null) style.fillOpacity = 0;
    else {
      const frac = Math.max(0, Math.min(1, (v - min) / range));
      style.fillOpacity = 0.72; style.fillColor = bathyColorForFrac(metric, frac);
    }
    rect.setStyle(style);
  }
}

function _updateBathyScanMarker() {
  if (!_leafletMapBathy) return;
  const cell = state.cells[state.bathy.markerIdx];
  if (!cell) return;
  const ll = metersToLatLng(cell.cx, cell.cy);
  if (!ll) return;
  if (!_bathyMarkerLayer) {
    _bathyMarkerLayer = L.circleMarker([ll.lat, ll.lng], {
      radius: 7, color: '#fff', weight: 1.5, fillColor: '#f59e0b', fillOpacity: 1,
    }).addTo(_leafletMapBathy);
  } else {
    _bathyMarkerLayer.setLatLng([ll.lat, ll.lng]);
  }
}
function _removeBathyScanMarker() {
  if (_bathyMarkerLayer && _leafletMapBathy) { try { _leafletMapBathy.removeLayer(_bathyMarkerLayer); } catch {} }
  _bathyMarkerLayer = null;
}

// ── Stats + historique + peuplement des menus déroulants ───────────────────────────────────
function updateBathySurveyStats() {
  const pond = state.pond;
  const survey = pond?.bathySurveys?.find(s => s.id === state.bathy.selectedSurveyId)
              || pond?.bathySurveys?.[pond?.bathySurveys?.length - 1];
  if (!survey) {
    ['bathySurveyCells', 'bathySurveyWaterVol', 'bathySurveyMudVol', 'bathySurveyAvgWater',
     'bathySurveyAvgMud', 'bathySurveyAvgTotal', 'bathySurveyEnergy', 'bathySurveyDate']
      .forEach(id => setText(id, '—'));
    return;
  }
  const cellArea = params.cellSize * params.cellSize;
  const defined  = survey.readings.filter(Boolean);
  const waterVol = defined.reduce((s, r) => s + r.water * cellArea, 0);
  const mudVol   = defined.reduce((s, r) => s + r.mud   * cellArea, 0);
  const avgWater = defined.length ? defined.reduce((s, r) => s + r.water, 0) / defined.length : 0;
  const avgMud   = defined.length ? defined.reduce((s, r) => s + r.mud,   0) / defined.length : 0;
  const wh       = computeBathySurveyEnergyWh(defined.length);
  setText('bathySurveyCells',    defined.length.toLocaleString('fr-FR'));
  setText('bathySurveyWaterVol', formatVolM3(waterVol));
  setText('bathySurveyMudVol',   formatVolM3(mudVol));
  setText('bathySurveyAvgWater', defined.length ? avgWater.toFixed(2) + ' m' : '—');
  setText('bathySurveyAvgMud',   defined.length ? avgMud.toFixed(2)   + ' m' : '—');
  setText('bathySurveyAvgTotal', defined.length ? (avgWater + avgMud).toFixed(2) + ' m' : '—');
  setText('bathySurveyEnergy',   `${formatEnergyWh(wh)} (≈ ${formatEnergyCost(wh, params.elecTariff)})`);
  setText('bathySurveyDate',     new Date(survey.date).toLocaleString('fr-FR'));
}

// Récapitulatif affiché à la fin d'un chantier (voir finishSimulation) — les baselines
// jobVolumeAtStart/jobEnergyAtStart/jobBeforeReadings sont capturées au lancement du chantier
// (voir startSimulation) pour isoler CE chantier des totaux cumulés de l'étang.
function computeJobRecap() {
  const path = state.plannedPath || [];
  const uniqueIdxs = [...new Set(path)];
  const cellArea = params.cellSize * params.cellSize;

  const beforeByIdx = {};
  path.forEach((idx, i) => {
    if (!(idx in beforeByIdx)) beforeByIdx[idx] = state.sim.jobBeforeReadings?.[i];
  });
  // Relevés complets avant/après (pas seulement les moyennes ci-dessous) — pour la vue 3D du
  // récap (voir renderJobRecap3D). Tableaux de la taille de l'étang entier (null hors des cases
  // de ce chantier), même format que les relevés bathySurveys, pour réutiliser tel quel le même
  // moteur de rendu 3D (renderBathy3DMesh) que l'onglet Bathymétrie.
  const beforeReadings = new Array(state.cells.length).fill(null);
  const afterReadings  = new Array(state.cells.length).fill(null);
  let mudBeforeSum = 0, mudAfterSum = 0, n = 0;
  uniqueIdxs.forEach(idx => {
    const before = beforeByIdx[idx];
    const after  = getCellBathyBaseline(idx);
    if (before && after) {
      mudBeforeSum += before.mud; mudAfterSum += after.mud; n++;
      beforeReadings[idx] = before;
      afterReadings[idx]  = after;
    }
  });

  let mudRemainingM3 = 0;
  state.cells.forEach((c, idx) => { mudRemainingM3 += getCellBathyBaseline(idx).mud * cellArea; });

  const energyWhJob = Math.max(0, state.robot.energyWh - (state.sim.jobEnergyAtStart || 0));

  return {
    cellCount:       uniqueIdxs.length,
    surfaceM2:       uniqueIdxs.length * cellArea,
    durationSec:     Math.max(0, state.robot.elapsedSec - (state.sim.sessionElapsedAtStart || 0)),
    volumePumpedM3:  Math.max(0, (state.robot.volumePumped - (state.sim.jobVolumeAtStart || 0)) / 1000),
    mudRemainingM3,
    mudBeforeAvg:    n ? mudBeforeSum / n : null,
    mudAfterAvg:     n ? mudAfterSum / n : null,
    energyWhJob,
    costJob:         (energyWhJob / 1000) * (params.elecTariff || 0),
    beforeReadings,
    afterReadings,
  };
}

// Repli pour un chantier terminé AVANT l'existence de pond.lastJobRecap (rien n'a été figé à
// l'époque) : reconstruit un récap approximatif à partir des totaux cumulés de l'étang
// (pond.work), plutôt que de ne rien pouvoir afficher pour ces chantiers plus anciens. À la
// différence de computeJobRecap(), impossible d'isoler UN chantier précis ici — ces totaux
// couvrent tout le travail effectué depuis le dernier RAZ, potentiellement plusieurs chantiers.
function computeFallbackJobRecap() {
  const cellArea = params.cellSize * params.cellSize;
  const completedIdxs = state.cells.map((c, i) => c.completed ? i : -1).filter(i => i !== -1);
  const before = latestBathySurvey(state.pond, 'before');
  const beforeReadings = new Array(state.cells.length).fill(null);
  const afterReadings  = new Array(state.cells.length).fill(null);
  let mudBeforeSum = 0, mudAfterSum = 0, n = 0;
  completedIdxs.forEach(idx => {
    const b = before?.readings?.[idx];
    const a = getCellBathyBaseline(idx);
    if (b && a) {
      mudBeforeSum += b.mud; mudAfterSum += a.mud; n++;
      beforeReadings[idx] = b;
      afterReadings[idx]  = a;
    }
  });

  let mudRemainingM3 = 0;
  state.cells.forEach((c, idx) => { mudRemainingM3 += getCellBathyBaseline(idx).mud * cellArea; });

  const energyWhJob = state.robot.energyWh;

  return {
    cellCount:       completedIdxs.length,
    surfaceM2:       completedIdxs.length * cellArea,
    durationSec:     state.robot.elapsedSec,
    volumePumpedM3:  state.robot.volumePumped / 1000,
    mudRemainingM3,
    mudBeforeAvg:    n ? mudBeforeSum / n : null,
    mudAfterAvg:     n ? mudAfterSum / n : null,
    energyWhJob,
    costJob:         (energyWhJob / 1000) * (params.elecTariff || 0),
    beforeReadings,
    afterReadings,
    approximate:     true,
  };
}

// `recap` : passer un objet déjà calculé (ex. state.pond.lastJobRecap, pour rouvrir le récap
// d'un chantier déjà terminé) ; à défaut, recalculé à la volée depuis l'état courant (cas du
// chantier qui vient tout juste de se terminer, voir finishSimulation).
function showJobRecap(recap) {
  const r = recap || computeJobRecap();
  setText('recapSurface',          `${r.cellCount} case${r.cellCount > 1 ? 's' : ''} · ${r.surfaceM2.toFixed(1)} m²`);
  setText('recapDuration',         formatTime(r.durationSec));
  setText('recapVolumePumped',     formatVolM3(r.volumePumpedM3));
  setText('recapVolumeRemaining',  formatVolM3(r.mudRemainingM3));
  setText('recapMudBefore',        r.mudBeforeAvg != null ? r.mudBeforeAvg.toFixed(2) + ' m' : '—');
  setText('recapMudAfter',         r.mudAfterAvg  != null ? r.mudAfterAvg.toFixed(2)  + ' m' : '—');
  setText('recapEnergy',           formatEnergyWh(r.energyWhJob));
  setText('recapCost',             formatEnergyCost(r.energyWhJob, params.elecTariff || 0));
  setText('recapDate', r.date ? `Terminé le ${new Date(r.date).toLocaleString('fr-FR')}`
    : (r.approximate ? 'Estimation à partir des totaux cumulés (chantier antérieur à cette fonctionnalité)' : ''));
  const overlay = document.getElementById('jobRecapOverlay');
  if (overlay) overlay.style.display = 'flex';
  renderJobRecap3D(r.beforeReadings, r.afterReadings);
}

// Réutilise le moteur de rendu 3D de l'onglet Bathymétrie (renderBathy3DMesh) pour dessiner deux
// mini-vues côte à côte (avant/après) à partir des relevés propres à CE chantier (voir
// computeJobRecap/computeFallbackJobRecap) — beforeReadings/afterReadings peuvent être soit des
// tableaux déjà décodés (récap qui vient d'être calculé) soit la forme compacte {n,b64} issue de
// Firestore (récap rouvert depuis pond.lastJobRecap) : decodeBathyReadings gère les deux.
function renderJobRecap3D(beforeReadingsRaw, afterReadingsRaw) {
  const wrap = document.getElementById('recap3DWrap');
  const canvasBefore = document.getElementById('recap3DBefore');
  const canvasAfter  = document.getElementById('recap3DAfter');
  if (!wrap || !canvasBefore || !canvasAfter || !state.pond) { if (wrap) wrap.style.display = 'none'; return; }

  const beforeReadings = decodeBathyReadings(beforeReadingsRaw);
  const afterReadings  = decodeBathyReadings(afterReadingsRaw);
  const valuesBefore = state.cells.map((c, i) => beforeReadings[i] ? beforeReadings[i].mud : null);
  const valuesAfter  = state.cells.map((c, i) => afterReadings[i]  ? afterReadings[i].mud  : null);

  const allVals = [];
  valuesBefore.forEach(v => { if (v != null) allVals.push(v); });
  valuesAfter.forEach(v  => { if (v != null) allVals.push(v); });
  if (!allVals.length) { wrap.style.display = 'none'; return; }
  wrap.style.display = '';

  const min = Math.min(...allVals);
  const max = Math.max(...allVals);
  const range = (max - min) || (Math.abs(max) || 1) * 0.05 || 1;

  // Échelle de couleur/hauteur partagée entre les deux vues (même min/range) pour rester
  // directement comparables au coup d'œil — et 'mud'/pas de fond satellite : la vue 3D normale
  // (state.bathy.*) affiche le relevé COURANT choisi par l'utilisateur dans l'onglet
  // Bathymétrie, sans rapport avec les tableaux avant/après de CE chantier qu'on veut ici —
  // sauvegardés et restaurés pour ne pas perturber cet état par ailleurs.
  const saved = { metric: state.bathy.metric, show3DMap: state.bathy.show3DMap };
  state.bathy.metric = 'mud';
  state.bathy.show3DMap = false;
  try {
    [[canvasBefore, valuesBefore], [canvasAfter, valuesAfter]].forEach(([canvas, values]) => {
      canvas.width  = canvas.clientWidth  || 180;
      canvas.height = canvas.clientHeight || 150;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // Style "Colonnes" (renderBathy3D), pas "Surface lisse" (renderBathy3DMesh) : ce dernier
      // triangule des quads de 4 cases voisines et laisse un trou dès qu'un coin manque — un
      // chantier qui ne couvre qu'une bande étroite (1 case de large, courante sur un étang
      // allongé/en L) n'a alors JAMAIS ses 4 coins réunis, donc AUCUN triangle : le canevas restait
      // silencieusement vide (signalé par l'utilisateur). Les colonnes dessinent chaque case
      // traitée indépendamment de ses voisines, donc restent visibles quelle que soit la forme
      // du chantier.
      renderBathy3D(ctx, canvas.width, canvas.height, values, min, range);
    });
  } finally {
    state.bathy.metric = saved.metric;
    state.bathy.show3DMap = saved.show3DMap;
  }
}

// Repli sur computeFallbackJobRecap() (voir plus haut) quand l'étang n'a pas de lastJobRecap
// figé — cas d'un chantier terminé avant l'existence de cette fonctionnalité, pour lequel rien
// n'a jamais été enregistré à l'époque.
function showLastJobRecap() {
  if (state.pond?.lastJobRecap) { showJobRecap(state.pond.lastJobRecap); return; }
  if (!state.cells.some(c => c.completed)) {
    showToast('Aucun récap de chantier disponible pour cet étang.', 'error');
    return;
  }
  showJobRecap(computeFallbackJobRecap());
}

function closeJobRecap() {
  const overlay = document.getElementById('jobRecapOverlay');
  if (overlay) overlay.style.display = 'none';
}

function updateBathyCompareStats() {
  const pond = state.pond;
  const before = pond?.bathySurveys?.find(s => s.id === state.bathy.compareBeforeId);
  const after  = pond?.bathySurveys?.find(s => s.id === state.bathy.compareAfterId);
  if (!before || !after) {
    ['bathyCompareBefore', 'bathyCompareAfter', 'bathyCompareRemoved', 'bathyCompareTheoretical', 'bathyCompareCells']
      .forEach(id => setText(id, '—'));
    return;
  }
  const cellArea = params.cellSize * params.cellSize;
  let volBefore = 0, volAfter = 0, removed = 0, n = 0;
  before.readings.forEach((rb, i) => {
    const ra = after.readings[i];
    if (rb) volBefore += rb.mud * cellArea;
    if (ra) volAfter  += ra.mud * cellArea;
    if (rb && ra) { removed += Math.max(0, rb.mud - ra.mud) * cellArea; n++; }
  });
  setText('bathyCompareBefore',      formatVolM3(volBefore));
  setText('bathyCompareAfter',       formatVolM3(volAfter));
  setText('bathyCompareRemoved',     formatVolM3(removed));
  setText('bathyCompareTheoretical', formatVolM3(mudVolumeForCells(n)));
  setText('bathyCompareCells',       n.toLocaleString('fr-FR'));
}

function populateBathySurveySelects() {
  const pond = state.pond, b = state.bathy;
  const surveys = pond?.bathySurveys || [];
  const opts = surveys.map(s => `<option value="${s.id}">${s.label}</option>`).join('');

  const surveySel = document.getElementById('bathySurveySelect');
  if (surveySel) {
    surveySel.innerHTML = opts || '<option value="">—</option>';
    if (!b.selectedSurveyId && surveys.length) b.selectedSurveyId = surveys[surveys.length - 1].id;
    surveySel.value = b.selectedSurveyId || '';
  }
  const beforeSel = document.getElementById('bathyBeforeSelect');
  const afterSel  = document.getElementById('bathyAfterSelect');
  if (beforeSel) {
    beforeSel.innerHTML = opts || '<option value="">—</option>';
    if (!b.compareBeforeId) { const s = latestBathySurvey(pond, 'before'); if (s) b.compareBeforeId = s.id; }
    beforeSel.value = b.compareBeforeId || '';
  }
  if (afterSel) {
    afterSel.innerHTML = opts || '<option value="">—</option>';
    if (!b.compareAfterId) { const s = latestBathySurvey(pond, 'after'); if (s) b.compareAfterId = s.id; }
    afterSel.value = b.compareAfterId || '';
  }
}

function renderBathyHistory() {
  const container = document.getElementById('bathyHistoryList');
  if (!container) return;
  const surveys = state.pond?.bathySurveys || [];
  if (!surveys.length) { container.innerHTML = '<div class="sel-empty">Aucun relevé enregistré</div>'; return; }
  container.innerHTML = surveys.slice().reverse().map(s => {
    const n = s.readings.filter(Boolean).length;
    return `
    <div class="sel-item">
      <span class="sel-item-name" title="${s.label}">${s.label}</span>
      <span class="sel-item-count">${n} cases</span>
      <button class="sel-item-btn" onclick="setBathySurvey('${s.id}'); const sel=document.getElementById('bathySurveySelect'); if(sel) sel.value='${s.id}';" title="Afficher">👁</button>
      <button class="sel-item-btn del" onclick="deleteBathySurvey('${s.id}')" title="Supprimer">✕</button>
    </div>`;
  }).join('');
}

function renderBathyTab() {
  populateBathySurveySelects();
  // La carte Leaflet bathymétrie ne se reconstruit pas toute seule quand on change d'étang —
  // seul renderBathyCanvas() est appelé automatiquement (métrique/relevé/palette). Si la carte
  // existe déjà (onglet déjà ouvert une fois), on doit explicitement la rebrancher sur le
  // nouvel étang ici.
  if (_leafletMapBathy) { _rebuildBathyBaseLayer(); _rebuildBathyCellLayers(); }
  renderBathyCanvas();
  updateBathyLegend();
  updateBathySurveyStats();
  updateBathyCompareStats();
  renderBathyHistory();
}

// ============================================================
// SELECTION HISTORY
// ============================================================
function saveCurrentSelection() {
  if (!state.pond || !state.cells.length) { showToast('Aucun étang chargé', 'error'); return; }
  const name = document.getElementById('selNameInput').value.trim()
    || `Sélection ${(state.pond.selections?.length || 0) + 1}`;
  const count = state.cells.filter(c => c.selected).length;
  if (count === 0) { showToast('Aucune case sélectionnée', 'error'); return; }

  if (!state.pond.selections) state.pond.selections = [];
  state.pond.selections.push({
    id: Date.now().toString(),
    name,
    timestamp: Date.now(),
    cellStates: state.cells.map(c => c.selected),
    count,
  });
  document.getElementById('selNameInput').value = '';
  saveWork();
  renderSelectionHistory();
  showToast(`Sélection "${name}" sauvegardée (${count} cases)`, 'success');
}

function loadSavedSelection(selId) {
  if (!state.pond?.selections) return;
  const sel = state.pond.selections.find(s => s.id === selId);
  if (!sel) return;
  sel.cellStates.forEach((selected, i) => { if (state.cells[i]) state.cells[i].selected = selected; });
  renderAllPondCanvases();
  showToast(`Sélection "${sel.name}" chargée`);
}

function deleteSavedSelection(selId) {
  if (!state.pond?.selections) return;
  state.pond.selections = state.pond.selections.filter(s => s.id !== selId);
  saveWork();
  renderSelectionHistory();
}

function renderSelectionHistory() {
  const container = document.getElementById('selectionHistoryList');
  if (!container) return;
  const sels = state.pond?.selections || [];
  if (!sels.length) {
    container.innerHTML = '<div class="sel-empty">Aucune sélection sauvegardée</div>';
    return;
  }
  container.innerHTML = sels.map(s => `
    <div class="sel-item">
      <span class="sel-item-name" title="${s.name}">${s.name}</span>
      <span class="sel-item-count">${s.count} cases</span>
      <button class="sel-item-btn" onclick="loadSavedSelection('${s.id}')" title="Charger">↩</button>
      <button class="sel-item-btn del" onclick="deleteSavedSelection('${s.id}')" title="Supprimer">✕</button>
    </div>`).join('');
}

// ============================================================
// CELL SELECTION
// ============================================================
function selectAllCells() {
  if (!state.cells.length) return;
  state.cells.forEach(c => { c.selected = c.reachable !== false; });
  renderAllPondCanvases();
  if (_satModeDash && typeof L !== 'undefined') _rebuildCellLayersDash();
  renderBathyCanvas();
  debouncedSaveSelection();
  const count = state.cells.filter(c => c.selected).length;
  showToast(`${count} cases sélectionnées`);
}

function deselectAllCells() {
  state.cells.forEach(c => { c.selected = false; });
  renderAllPondCanvases();
  if (_satModeDash && typeof L !== 'undefined') _rebuildCellLayersDash();
  renderBathyCanvas();
  debouncedSaveSelection();
}

function selectRemainingCells() {
  if (!state.cells.length) return;
  let count = 0;
  state.cells.forEach(c => {
    c.selected = !c.completed && c.reachable !== false;
    if (c.selected) count++;
  });
  renderAllPondCanvases();
  if (_satModeDash && typeof L !== 'undefined') _rebuildCellLayersDash();
  renderBathyCanvas();
  debouncedSaveSelection();
  showToast(`${count} cases restantes sélectionnées`);
}

function getCellAt(wx, wy) {
  const cs = params.cellSize;
  return state.cells.find(c =>
    Math.abs(c.cx - wx) <= cs/2 && Math.abs(c.cy - wy) <= cs/2
  ) || null;
}

// Le clic/toucher est-il assez proche de la poignée de l'ancre du tuyau pour la saisir ?
function hitTestHoseAnchor(screenX, screenY, radiusPx) {
  if (!state.pond?.hoseAnchor) return false;
  const a = worldToScreen(state.pond.hoseAnchor.x, state.pond.hoseAnchor.y);
  return Math.hypot(screenX - a.x, screenY - a.y) <= radiusPx;
}

// Déplace l'ancre du tuyau vers (wx,wy), toujours reprojetée sur la berge (contour de l'étang)
function dragHoseAnchorTo(wx, wy) {
  if (!state.pond) return;
  state.pond.hoseAnchor = nearestPointOnPolygon(state.pond.polygon, wx, wy);
  renderAllPondCanvases();
}

// ============================================================
// PERSISTENCE
// ============================================================
function savePonds() {
  if (USE_CLOUD) {
    for (const pond of state.ponds) {
      window.db.collection('aquabot_ponds').doc(pond.id)
        .set(pondToFirestore(pond))
        .catch(err => {
          console.warn('Cloud save error:', err.message);
          // "Document ... exceeds the maximum allowed size" (limite Firestore de 1 Mo/document) :
          // survient quand trop de relevés bathymétriques (avec leurs lectures par case)
          // s'accumulent sur un même étang — message générique peu actionnable sinon, alors qu'un
          // geste simple (supprimer d'anciens relevés, bouton ✕ dans l'historique) résout le
          // problème immédiatement, sans attendre un correctif.
          const tooLarge = /exceeds the maximum allowed size/i.test(err.message);
          const msg = tooLarge
            ? `« ${pond.name} » n'a pas pu être enregistré : trop de relevés bathymétriques accumulés pour cet étang. Supprimez d'anciens relevés (✕ dans l'historique, onglet Bathymétrie) pour libérer de la place.`
            : `Échec de l'enregistrement de « ${pond.name} » — ${err.message}`;
          showToast(msg, 'error');
        });
    }
  } else {
    localStorage.setItem('aquabot_ponds', JSON.stringify(state.ponds));
  }
}

let _cloudFirstSnapshot = true;
let _simUnsubscribe       = null;
let _selDebounce          = null;
let _localSelChanging     = false;
let _telemetryUnsubscribe = null;

function loadPonds() {
  if (USE_CLOUD) {
    updateCloudStatus('connecting');
    window.db.collection('aquabot_ponds')
      .orderBy('lastUsed', 'desc')
      .onSnapshot(snapshot => {
        updateCloudStatus('online');
        // Ne redécode QUE les ponds dont le document a réellement changé (docChanges), au lieu de
        // repasser TOUTE la collection par pondFromFirestore à chaque snapshot — décoder
        // l'historique bathymétrique d'un étang (potentiellement plusieurs relevés de plusieurs
        // milliers de cases chacun) coûte plusieurs dizaines de ms, et le refaire pour CHAQUE
        // étang à CHAQUE snapshot (y compris pour un changement sur un seul autre étang, ou nos
        // propres écritures pendant un chantier en cours) causait un ralentissement sensible du
        // navigateur, en particulier avec plusieurs étangs ou beaucoup de relevés accumulés.
        const byId = new Map(state.ponds.map(p => [p.id, p]));
        snapshot.docChanges().forEach(change => {
          if (change.type === 'removed') { byId.delete(change.doc.id); return; }
          // L'étang activement piloté localement n'a pas besoin d'être redécodé pour ses propres
          // écritures (de toute façon ignorées ci-dessous tant que state.sim.running) — regénérer
          // toute sa grille de cases à chaque sauvegarde périodique serait un travail perdu.
          if (state.sim.running && state.pond && change.doc.id === state.pond.id) return;
          byId.set(change.doc.id, pondFromFirestore(change.doc.data()));
        });
        state.ponds = snapshot.docs.map(d => byId.get(d.id)).filter(Boolean);

        // Sync active pond when another user makes changes
        if (state.pond && !state.sim.running) {
          const remote = state.ponds.find(p => p.id === state.pond.id);
          if (remote) {
            remote.cells.forEach((c, i) => { if (state.cells[i]) state.cells[i].completed = c.completed; });
            state.robot.completedCells = remote.work.completedCells?.length || 0;
            state.robot.volumePumped   = remote.work.volumePumped || 0;
            state.robot.energyWh       = remote.work.energyWh     || 0;
            state.robot.elapsedSec     = remote.work.elapsedSec   || 0;
            state.pond.lastResetAt     = remote.lastResetAt || 0;
            state.pond.work            = remote.work;
            state.pond.selections      = remote.selections;
            // Sync live selection from other device (skip if we have pending local changes)
            if (!_localSelChanging && remote.currentSelectedIndices !== undefined) {
              const selSet = decodeSelection(remote.currentSelectedIndices, state.cells.length) || new Set();
              state.cells.forEach((c, i) => { c.selected = selSet.has(i); });
            }
            renderSelectionHistory();
            renderAllPondCanvases();
          }
        }

        // Auto-load most recent pond on first connection
        if (_cloudFirstSnapshot) {
          _cloudFirstSnapshot = false;
          if (state.ponds.length > 0 && !state.pond) loadPond(state.ponds[0]);
        }

        updatePondsList();
        updateUI();
      }, err => {
        updateCloudStatus('error');
        showToast('Erreur Firebase : ' + err.message, 'error');
      });
  } else {
    updateCloudStatus('offline');
    try {
      const d = localStorage.getItem('aquabot_ponds');
      if (d) state.ponds = JSON.parse(d);
    } catch { state.ponds = []; }
  }
}

function saveParameters() {
  const domMap = {
    pSeuilR:'seuilR', pSeuilD:'seuilD', pNbDepas:'nbDepas', pNbTours:'nbTours', pNbToursMax:'nbToursMax',
    pPwmDemR:'pwmDemR', pPwmDemD:'pwmDemD', pPwmMaxR:'pwmMaxR', pPwmMaxD:'pwmMaxD',
    pPasNormR:'pasNormR', pPasNormD:'pasNormD', pPasRapR:'pasRapR', pPasRapD:'pasRapD',
    pPwmManLR:'pwmManLR', pPwmManLD:'pwmManLD', pPwmManRR:'pwmManRR', pPwmManRD:'pwmManRD',
    pMiniCycles:'miniCycles', pToursRedesc:'toursRedesc', pFreqTrait:'freqTrait',
    pWaterDepth:'waterDepth', pMudDepth:'mudDepth', pPumpTime:'pumpTime',
    pPumpDescentSpeed:'pumpDescentSpeed', pPumpAscentSpeed:'pumpAscentSpeed',
    pPumpFlow:'pumpFlow', pRobotSpeed:'robotSpeed', pCurageResidualMud:'curageResidualMud',
    pAntennaHeight:'antennaHeight', pHoseOutletAngle:'hoseOutletAngle', pHoseTwistMax:'hoseTwistMax',
  };
  for (const [domId, key] of Object.entries(domMap)) {
    const el = document.getElementById(domId);
    if (el) params[key] = parseFloat(el.value) || 0;
  }
  params.wifiType     = document.getElementById('pWifiType').value;
  params.wifiSSID     = document.getElementById('pWifiSSID').value;
  params.wifiPassword = document.getElementById('pWifiPassword').value;
  params.wifiIP       = document.getElementById('pWifiIP').value;
  // Work mode from radio buttons
  const wmEl = document.querySelector('input[name="workMode"]:checked');
  if (wmEl) params.workMode = wmEl.value;
  const cmEl = document.querySelector('input[name="curageMode"]:checked');
  if (cmEl) params.curageMode = cmEl.value;
  persistParams();
  showToast('Paramètres enregistrés', 'success');
}

// Affichage immédiat (avant même de cliquer "Enregistrer") de la profondeur résiduelle de vase,
// pertinente seulement en mode "curage à profondeur cible".
function updateCurageModeUI() {
  const cmEl = document.querySelector('input[name="curageMode"]:checked');
  const row = document.getElementById('curageResidualRow');
  if (row) row.style.display = (cmEl && cmEl.value === 'partiel') ? 'flex' : 'none';
}

function loadDefaultParameters() {
  params.waterDepth = 2.0; params.mudDepth = 0.3; params.pumpTime = 30;
  params.pumpDescentSpeed = 0.05; params.pumpAscentSpeed = 0.08;
  params.pumpFlow = 500; params.robotSpeed = 0.20; params.antennaHeight = 0.9;
  params.hoseOutletAngle = 180; params.hoseTwistMax = 120;
  syncParamsToDOM();
  showToast('Valeurs par défaut restaurées');
}

function syncParamsToDOM() {
  const m = {
    pSeuilR:'seuilR', pSeuilD:'seuilD', pNbDepas:'nbDepas', pNbTours:'nbTours', pNbToursMax:'nbToursMax',
    pPwmDemR:'pwmDemR', pPwmDemD:'pwmDemD', pPwmMaxR:'pwmMaxR', pPwmMaxD:'pwmMaxD',
    pPasNormR:'pasNormR', pPasNormD:'pasNormD', pPasRapR:'pasRapR', pPasRapD:'pasRapD',
    pPwmManLR:'pwmManLR', pPwmManLD:'pwmManLD', pPwmManRR:'pwmManRR', pPwmManRD:'pwmManRD',
    pMiniCycles:'miniCycles', pToursRedesc:'toursRedesc', pFreqTrait:'freqTrait',
    pWaterDepth:'waterDepth', pMudDepth:'mudDepth', pPumpTime:'pumpTime',
    pPumpDescentSpeed:'pumpDescentSpeed', pPumpAscentSpeed:'pumpAscentSpeed',
    pPumpFlow:'pumpFlow', pRobotSpeed:'robotSpeed', pCurageResidualMud:'curageResidualMud',
    pAntennaHeight:'antennaHeight', pHoseOutletAngle:'hoseOutletAngle', pHoseTwistMax:'hoseTwistMax',
  };
  // Ne jamais écraser un champ que l'utilisateur est en train de modifier sur CET appareil —
  // important maintenant que cette fonction peut aussi être déclenchée par un changement
  // distant (voir subscribeParams), pas seulement par une action locale explicite.
  for (const [id, key] of Object.entries(m)) {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = params[key];
  }
  const wifiFields = { pWifiType: 'wifiType', pWifiSSID: 'wifiSSID', pWifiPassword: 'wifiPassword', pWifiIP: 'wifiIP' };
  for (const [id, key] of Object.entries(wifiFields)) {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = params[key];
  }
  const wmEl = document.querySelector(`input[name="workMode"][value="${params.workMode}"]`);
  if (wmEl) wmEl.checked = true;
  const cmEl = document.querySelector(`input[name="curageMode"][value="${params.curageMode}"]`);
  if (cmEl) cmEl.checked = true;
  const curageResidualRow = document.getElementById('curageResidualRow');
  if (curageResidualRow) curageResidualRow.style.display = params.curageMode === 'partiel' ? 'flex' : 'none';
  document.querySelectorAll('.route-type-btn').forEach(btn => btn.classList.toggle('active', btn.dataset.routeType === params.routeType));
}

// Diffusion en direct des réglages (Paramètres, tarif, solaire...) à tous les appareils
// connectés — appelée une fois au démarrage. Contrairement à la simulation, pas besoin de
// notion de « pilote » ici : n'importe quel appareil peut modifier les réglages, le dernier à
// écrire l'emporte, exactement comme on s'attendrait à ce que ça marche pour un simple réglage.
let _paramsUnsubscribe = null;
function subscribeParams() {
  if (!USE_CLOUD || _paramsUnsubscribe) return;
  _paramsUnsubscribe = window.db.collection('aquabot_meta').doc('params').onSnapshot(doc => {
    if (!doc.exists) return;
    const remote = doc.data();
    if (!remote) return;
    Object.assign(params, remote);
    localStorage.setItem('aquabot_params', JSON.stringify(params));
    syncParamsToDOM();
    updateEnergyTab();
    updateHoseLengthDisplay();
    renderAllPondCanvases();
    updateMotorLabelsUI();
    if (typeof renderRobotScene === 'function' && document.getElementById('robotCanvas')?.offsetParent) renderRobotScene();
  }, e => reportFirestoreError(e, 'subscribeParams'));
}

// ============================================================
// COORDINATE TRANSFORMS
// ============================================================
// y est inversé pour que nord (y+) soit en haut de l'écran, comme sur le satellite
function worldToScreen(wx, wy) {
  const H = state.view.canvasH;
  return {
    x: (wx - state.view.offsetX) * state.view.scale,
    y: H - (wy - state.view.offsetY) * state.view.scale,
  };
}
function screenToWorld(sx, sy) {
  const H = state.view.canvasH;
  return {
    x: sx / state.view.scale + state.view.offsetX,
    y: (H - sy) / state.view.scale + state.view.offsetY,
  };
}

function fitPond() {
  if (!state.pond) return;
  const canvas = document.getElementById('dashPondCanvas');
  if (!canvas || !canvas.width) return;
  const W = canvas.width, H = canvas.height;
  const { minX, maxX, minY, maxY } = getPondBbox(state.pond);
  const pad = 40;
  // La coupe verticale flotte en haut à droite du canvas : on réserve sa largeur pour garder
  // l'étang centré côté gauche, jamais masqué dessous.
  let usableW = W;
  const widget = document.getElementById('sectionWidget');
  if (widget) usableW = Math.max(120, W - widget.offsetWidth - 20);
  state.view.scale   = Math.min((usableW-pad*2)/(maxX-minX), (H-pad*2)/(maxY-minY));
  state.view.offsetX = minX - pad/state.view.scale;
  state.view.offsetY = minY - pad/state.view.scale;
  renderAllPondCanvases();
  updateScaleInfo();
}

function updateScaleInfo() {
  setText('scaleInfo', `1m = ${state.view.scale.toFixed(1)}px`);
}

function zoomIn()  { zoomAt(1.3); }
function zoomOut() { zoomAt(1/1.3); }
function zoomAt(factor) {
  const canvas = document.getElementById('dashPondCanvas');
  if (!canvas) return;
  const cx = canvas.width/2, cy = canvas.height/2;
  const wc = screenToWorld(cx, cy);
  state.view.scale = Math.max(0.5, Math.min(500, state.view.scale * factor));
  state.view.offsetX = wc.x - cx/state.view.scale;
  state.view.offsetY = wc.y - cy/state.view.scale;
  renderAllPondCanvases();
  updateScaleInfo();
}

// ============================================================
// CANVAS RENDERER
// ============================================================
// Redessiner un canvas caché (onglet non actif, ou masqué par le mode satellite via
// visibility:hidden — voir toggleSatelliteViewDash) est un travail pur perdu : pour un grand
// étang (des milliers de cases), ça revient à boucler sur toutes les cases 20×/s (voir
// simulationTick) pour un résultat que personne ne voit jamais. En mode satellite (le mode par
// défaut), c'était systématiquement le cas pour dashPondCanvas — la cause probable du
// ralentissement général du navigateur pendant la simulation sur un gros étang.
function _isCanvasActuallyVisible(c) {
  return c.offsetParent !== null && c.style.visibility !== 'hidden';
}

function renderAllPondCanvases() {
  for (const id of CANVAS_IDS) {
    const c = document.getElementById(id);
    if (c && _isCanvasActuallyVisible(c)) {
      if (state.dash3D.active) renderDash3D(); else renderPondCanvas(c);
    }
  }
}

function renderPondCanvas(canvas) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  if (!W || !H) return;
  state.view.canvasH = H;
  ctx.clearRect(0, 0, W, H);
  if (!state.pond) return;

  // Background grid (10m)
  ctx.strokeStyle = 'rgba(255,255,255,0.03)'; ctx.lineWidth = 0.5;
  const wStart = screenToWorld(0,0), wEnd = screenToWorld(W,H);
  const gs = 10;
  const xMin = Math.min(wStart.x, wEnd.x), xMax = Math.max(wStart.x, wEnd.x);
  const yMin = Math.min(wStart.y, wEnd.y), yMax = Math.max(wStart.y, wEnd.y);
  for (let gx = Math.floor(xMin/gs)*gs; gx < xMax; gx += gs) {
    const s = worldToScreen(gx,0); ctx.beginPath(); ctx.moveTo(s.x,0); ctx.lineTo(s.x,H); ctx.stroke();
  }
  for (let gy = Math.floor(yMin/gs)*gs; gy < yMax; gy += gs) {
    const s = worldToScreen(0,gy); ctx.beginPath(); ctx.moveTo(0,s.y); ctx.lineTo(W,s.y); ctx.stroke();
  }

  const poly = state.pond.polygon;
  const cs   = params.cellSize;
  const cpx  = state.view.scale * cs;

  // Pond fill
  ctx.beginPath();
  for (let i = 0; i < poly.length; i++) {
    const s = worldToScreen(poly[i].x, poly[i].y);
    i === 0 ? ctx.moveTo(s.x,s.y) : ctx.lineTo(s.x,s.y);
  }
  ctx.closePath();
  ctx.fillStyle   = 'rgba(14,165,233,0.07)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(14,165,233,0.55)';
  ctx.lineWidth   = 2; ctx.stroke();

  // Grid cells
  if (cpx > 1.2) {
    for (const cell of state.cells) {
      const sx = worldToScreen(cell.cx - cs/2, cell.cy + cs/2);
      if (cell.completed)         ctx.fillStyle = 'rgba(16,185,129,0.72)';
      else if (cell.selected)     ctx.fillStyle = cpx > 4 ? 'rgba(14,165,233,0.28)' : 'rgba(14,165,233,0.18)';
      // Case physiquement inatteignable (bord de robot butant sur la berge avant que la pompe,
      // centrée, ne l'atteigne) — teinte rouge discrète pour la distinguer d'une case simplement
      // non sélectionnée.
      else if (cell.reachable === false) ctx.fillStyle = 'rgba(239,68,68,0.12)';
      else                         ctx.fillStyle = 'rgba(255,255,255,0.04)';
      ctx.fillRect(sx.x, sx.y, cpx, cpx);
      if (cpx > 5) {
        ctx.strokeStyle = cell.completed
          ? 'rgba(16,185,129,0.5)'
          : cell.selected ? 'rgba(14,165,233,0.3)'
          : cell.reachable === false ? 'rgba(239,68,68,0.3)'
          : 'rgba(255,255,255,0.06)';
        ctx.lineWidth = 0.5;
        ctx.strokeRect(sx.x, sx.y, cpx, cpx);
      }
    }
  }

  // Planned path
  if (state.plannedPath.length > 1 && cpx > 2) {
    ctx.strokeStyle  = 'rgba(251,191,36,0.55)';
    ctx.lineWidth    = Math.max(1, cpx*0.2);
    ctx.setLineDash([cpx*0.4, cpx*0.4]);
    ctx.beginPath();
    for (let i = 0; i < state.plannedPath.length; i++) {
      const cell = state.cells[state.plannedPath[i]];
      if (!cell) continue;
      const s = worldToScreen(cell.cx, cell.cy);
      i === 0 ? ctx.moveTo(s.x,s.y) : ctx.lineTo(s.x,s.y);
    }
    ctx.stroke(); ctx.setLineDash([]);
  }

  // Tuyau d'évacuation flottant — de l'ancre (berge) au robot, en petites courbes
  if (state.pond.hoseAnchor) {
    const hosePts = computeHoseCurvePoints(state.pond.hoseAnchor, hoseOutletPoint(state.robot), 24, _hoseRequiredLenCache);
    ctx.beginPath();
    hosePts.forEach((p, i) => {
      const s = worldToScreen(p.x, p.y);
      i === 0 ? ctx.moveTo(s.x, s.y) : ctx.lineTo(s.x, s.y);
    });
    // Orange vif — comme les vrais tuyaux d'évacuation flottants (visibilité sur l'eau),
    // et surtout largement visible sur le fond sombre du schéma.
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.lineWidth   = Math.max(3, 0.16 * state.view.scale);
    ctx.lineCap     = 'round'; ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.strokeStyle = '#f97316';
    ctx.lineWidth   = Math.max(2, 0.12 * state.view.scale);
    ctx.stroke();
    // Petit reflet clair pour l'effet "boyau flottant"
    ctx.strokeStyle = 'rgba(255,237,213,0.6)';
    ctx.lineWidth   = Math.max(1, 0.05 * state.view.scale);
    ctx.stroke();

    // Ancre — poignée à saisir pour la repositionner sur la berge réelle
    const aS = worldToScreen(state.pond.hoseAnchor.x, state.pond.hoseAnchor.y);
    ctx.beginPath(); ctx.arc(aS.x, aS.y, 7, 0, Math.PI*2);
    ctx.fillStyle = '#f97316'; ctx.fill();
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();

    // Zone de dépôt des sédiments + segment de tuyau posé au sol (droit, pas ondulé —
    // contrairement au segment flottant robot→ancre ci-dessus) qui l'y relie.
    if (state.pond.depositZone) {
      const dz = state.pond.depositZone;
      ctx.beginPath();
      dz.polygon.forEach((p, i) => {
        const s = worldToScreen(p.x, p.y);
        i === 0 ? ctx.moveTo(s.x, s.y) : ctx.lineTo(s.x, s.y);
      });
      ctx.closePath();
      ctx.fillStyle = 'rgba(146,64,14,0.35)';
      ctx.fill();
      ctx.strokeStyle = '#92400e';
      ctx.lineWidth = Math.max(1.5, 0.08 * state.view.scale);
      ctx.stroke();

      const cS = worldToScreen(dz.centroid.x, dz.centroid.y);
      ctx.beginPath(); ctx.moveTo(aS.x, aS.y); ctx.lineTo(cS.x, cS.y);
      ctx.strokeStyle = '#f97316';
      ctx.lineWidth = Math.max(2, 0.1 * state.view.scale);
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }

  // Robot — silhouette réelle (4 flotteurs Rotax formant 2 pontons gauche/droite séparés par le
  // couloir central, mêmes proportions que le modèle détaillé de l'onglet Robot), tournée selon
  // le cap — pas un simple carré fixe à l'écran.
  const rr = worldToScreen(state.robot.x, state.robot.y);
  const s = state.view.scale;
  const hRad = (state.robot.heading || 0) * Math.PI / 180;
  // Repère robot (x=droite, y=avant) -> décalage écran, tourné par le cap ; mêmes conventions que
  // worldToScreen (nord = +y monde = haut écran) pour rester cohérent avec la flèche de cap.
  function toScreen(lx, ly) {
    const wx = lx * Math.cos(hRad) + ly * Math.sin(hRad);
    const wy = -lx * Math.sin(hRad) + ly * Math.cos(hRad);
    return { x: rr.x + wx * s, y: rr.y - wy * s };
  }
  const hr = ROBOT_REAL_HALF_X * s; // pour le label/dimensionnement du texte, voir plus bas

  ctx.save();
  ctx.shadowColor = 'rgba(245,158,11,0.9)'; ctx.shadowBlur = Math.max(6, hr * 0.35);
  ctx.fillStyle   = 'rgba(245,158,11,0.32)';
  ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 2;
  for (const [fx, fy] of [
    [ROBOT_REAL_FLOAT_CENTER_X, ROBOT_REAL_FLOAT_CENTER_Y], [-ROBOT_REAL_FLOAT_CENTER_X, ROBOT_REAL_FLOAT_CENTER_Y],
    [ROBOT_REAL_FLOAT_CENTER_X, -ROBOT_REAL_FLOAT_CENTER_Y], [-ROBOT_REAL_FLOAT_CENTER_X, -ROBOT_REAL_FLOAT_CENTER_Y],
  ]) {
    const poly = [
      [fx - ROBOT_REAL_FLOAT_HALF_X, fy - ROBOT_REAL_FLOAT_HALF_Y], [fx + ROBOT_REAL_FLOAT_HALF_X, fy - ROBOT_REAL_FLOAT_HALF_Y],
      [fx + ROBOT_REAL_FLOAT_HALF_X, fy + ROBOT_REAL_FLOAT_HALF_Y], [fx - ROBOT_REAL_FLOAT_HALF_X, fy + ROBOT_REAL_FLOAT_HALF_Y],
    ].map(([lx, ly]) => toScreen(lx, ly));
    ctx.beginPath();
    poly.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath(); ctx.fill(); ctx.stroke();
  }
  ctx.restore();
  ctx.fillStyle = '#f59e0b'; ctx.beginPath(); ctx.arc(rr.x, rr.y, Math.max(3, hr * 0.09), 0, Math.PI * 2); ctx.fill();
  // Pump indicator
  const pr = Math.max(3, (params.cellSize/2)*state.view.scale);
  const pumping = state.robot.pumpState === 'pumping';
  ctx.fillStyle   = pumping ? 'rgba(16,185,129,0.9)' : 'rgba(16,185,129,0.38)';
  ctx.strokeStyle = '#10b981'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(rr.x,rr.y,pr,0,Math.PI*2); ctx.fill(); ctx.stroke();
  // Moteurs — aux positions réglées dans l'onglet Robot (voir getMotorLayout).
  ctx.fillStyle = '#0b0f19'; ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 1;
  const thrusterR = Math.max(1.5, hr * 0.06);
  const motorPositions = getMotorLayout().map(m => [m.x, m.y]);
  for (const [lx, ly] of motorPositions) {
    const p = toScreen(lx, ly);
    ctx.beginPath(); ctx.arc(p.x, p.y, thrusterR, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
  // Moteurs (poussée courante gauche/droite), aux mêmes points que ci-dessus.
  const motors = state.robot.motors || [0,0];
  motorPositions.forEach(([lx, ly], i) => {
    const m = motors[i] || 0;
    const r = Math.max(2, Math.min(6, Math.abs(m) / 100 * 6 + 2));
    const p = toScreen(lx, ly);
    ctx.fillStyle   = m >= 0 ? 'rgba(14,165,233,0.9)' : 'rgba(245,158,11,0.9)';
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI*2); ctx.fill(); ctx.stroke();
  });
  // Cap — flèche depuis le centre, dans le prolongement de l'avant du robot
  const tip = toScreen(0, ROBOT_REAL_HALF_Y * 1.3);
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(rr.x, rr.y); ctx.lineTo(tip.x, tip.y); ctx.stroke();
  ctx.beginPath(); ctx.arc(tip.x, tip.y, 3, 0, Math.PI*2); ctx.fillStyle = '#fff'; ctx.fill();
  // Label
  if (state.view.scale > 6) {
    ctx.font = `bold ${Math.max(9,hr*0.22)}px sans-serif`;
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center';
    const labelPos = toScreen(0, ROBOT_REAL_HALF_Y + 0.25);
    ctx.fillText('ROBOT', labelPos.x, labelPos.y);
  }

  // Boussole nord
  const bx = W - 20, by = 32;
  ctx.fillStyle = 'rgba(255,255,255,0.7)';
  ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'center';
  ctx.fillText('N', bx, by - 14);
  ctx.beginPath(); ctx.moveTo(bx - 4, by - 9); ctx.lineTo(bx, by - 16); ctx.lineTo(bx + 4, by - 9); ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(bx, by - 8); ctx.lineTo(bx, by + 6); ctx.stroke();
}

// ============================================================
// SECTION CANVAS
// ============================================================
function renderSectionCanvas() {
  const canvas = document.getElementById('sectionCanvas');
  if (!canvas) return;
  const W = canvas.width, H = canvas.height;
  if (!W || !H) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);

  // Profondeurs réelles (relevé, niveau d'eau du moment) plutôt que les valeurs génériques des
  // paramètres — voir sectionDisplayDepths.
  const baseline = sectionDisplayDepths();
  const wd = baseline.water, md = baseline.mud;
  const tot = wd + md + 0.3, pd = state.robot.pumpDepth;
  const rW  = 40, padL = rW+8, padT = 16, padB = 16;
  const dW  = W - padL - 12, dH = H - padT - padB;
  const sc  = dH / tot;

  ctx.fillStyle = '#0d1424'; ctx.fillRect(0, 0, W, H);

  // Ruler
  ctx.fillStyle = '#1a2235'; ctx.fillRect(0, padT, rW, dH);
  ctx.strokeStyle = 'rgba(255,255,255,0.1)'; ctx.lineWidth = 1;
  ctx.strokeRect(0, padT, rW, dH);
  ctx.font = '9px sans-serif'; ctx.fillStyle = '#94a3b8'; ctx.textAlign = 'right';
  const tStep = tot <= 3 ? 0.5 : 1;
  for (let d = 0; d <= tot; d += tStep) {
    const y = padT + d*sc;
    ctx.strokeStyle = 'rgba(255,255,255,0.18)'; ctx.beginPath(); ctx.moveTo(rW-5,y); ctx.lineTo(rW,y); ctx.stroke();
    ctx.fillStyle = '#94a3b8'; ctx.fillText(d.toFixed(1)+'m', rW-6, y+3);
  }

  const dx = padL, dy = padT;
  // Water
  const wH = wd*sc;
  const wg = ctx.createLinearGradient(0, dy, 0, dy+wH);
  wg.addColorStop(0,'rgba(14,165,233,0.55)'); wg.addColorStop(1,'rgba(14,165,233,0.14)');
  ctx.fillStyle = wg; ctx.fillRect(dx, dy, dW, wH);
  ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(dx,dy); ctx.lineTo(dx+dW,dy); ctx.stroke();
  ctx.font = 'bold 9px sans-serif'; ctx.fillStyle = '#38bdf8'; ctx.textAlign = 'left';
  ctx.fillText('Surface', dx+4, dy+12);

  // Mud
  const mudY = dy+wd*sc, mudH = md*sc;
  const mg = ctx.createLinearGradient(0, mudY, 0, mudY+mudH);
  mg.addColorStop(0,'rgba(120,83,48,0.75)'); mg.addColorStop(1,'rgba(80,50,25,0.92)');
  ctx.fillStyle = mg; ctx.fillRect(dx, mudY, dW, mudH);
  ctx.strokeStyle = '#92400e'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(dx,mudY); ctx.lineTo(dx+dW,mudY); ctx.stroke();
  ctx.fillStyle = '#d97706'; ctx.fillText('Vase', dx+4, mudY+12);

  // Bottom
  const botY = mudY+mudH;
  ctx.fillStyle = 'rgba(60,35,15,0.92)'; ctx.fillRect(dx, botY, dW, dH-(botY-dy));
  ctx.strokeStyle = '#78350f'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(dx,botY); ctx.lineTo(dx+dW,botY); ctx.stroke();

  // ---- PUMP ASSEMBLY ----
  // Always draw the pipe even when depth=0 so user understands the system
  {
    const pd     = state.robot.pumpDepth;
    const pX     = dx + dW / 2;
    const pumpH  = 26; // pump body height px
    const pumpW  = 16;
    const pumpY  = dy + pd * sc; // bottom of pump (intake end)
    const pBodyT = pumpY - pumpH; // top of pump body
    const glow   = state.robot.pumpState === 'pumping';
    const moving = state.robot.pumpState === 'descending' ||
                   state.robot.pumpState === 'partial_ascending' ||
                   state.robot.pumpState === 'ascending';

    // Hose / flexible pipe from surface down to top of pump body
    if (pd > 0.01) {
      ctx.strokeStyle = '#7dd3fc';
      ctx.lineWidth   = 3;
      ctx.lineCap     = 'round';
      ctx.beginPath();
      ctx.moveTo(pX, dy);
      ctx.lineTo(pX, pBodyT);
      ctx.stroke();

      // Cable/guide alongside hose
      ctx.strokeStyle = 'rgba(100,120,150,0.5)';
      ctx.lineWidth   = 1;
      ctx.setLineDash([4, 6]);
      ctx.beginPath();
      ctx.moveTo(pX + 6, dy);
      ctx.lineTo(pX + 6, pBodyT);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Pump body (only visible when descended enough)
    if (pd > 0.05) {
      if (glow) { ctx.shadowColor = '#10b981'; ctx.shadowBlur = 14; }

      // Motor section (upper 40% of body, blue)
      const motorH = Math.round(pumpH * 0.42);
      ctx.fillStyle   = '#1e3a5f';
      ctx.strokeStyle = glow ? '#38bdf8' : '#2563eb';
      ctx.lineWidth   = 1.5;
      ctx.beginPath();
      ctx.roundRect(pX - pumpW/2, pBodyT, pumpW, motorH, [3, 3, 0, 0]);
      ctx.fill(); ctx.stroke();
      // Motor label
      ctx.font = `bold 7px sans-serif`;
      ctx.fillStyle = '#93c5fd'; ctx.textAlign = 'center';
      ctx.fillText('M', pX, pBodyT + motorH * 0.65);

      // Pump casing (lower 60%, green)
      const casingY = pBodyT + motorH;
      const casingH = pumpH - motorH;
      ctx.fillStyle   = glow ? '#065f46' : '#064e3b';
      ctx.strokeStyle = glow ? '#34d399' : '#10b981';
      ctx.lineWidth   = 1.5;
      ctx.beginPath();
      ctx.roundRect(pX - pumpW/2, casingY, pumpW, casingH, [0, 0, 2, 2]);
      ctx.fill(); ctx.stroke();

      // Discharge port (side connection to hose)
      ctx.fillStyle   = '#7dd3fc';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth   = 1;
      ctx.fillRect(pX - pumpW/2 - 5, pBodyT + 3, 5, 5);
      ctx.strokeRect(pX - pumpW/2 - 5, pBodyT + 3, 5, 5);

      // Intake strainer (bottom, horizontal slots)
      ctx.strokeStyle = glow ? '#86efac' : '#34d399';
      ctx.lineWidth   = 1;
      for (let i = 0; i < 5; i++) {
        const sy = casingY + casingH * 0.35 + i * 3.5;
        if (sy < pumpY) {
          ctx.beginPath();
          ctx.moveTo(pX - pumpW/2 + 2, sy);
          ctx.lineTo(pX + pumpW/2 - 2, sy);
          ctx.stroke();
        }
      }

      // Suction cup / intake bottom edge
      ctx.fillStyle   = glow ? '#34d399' : '#10b981';
      ctx.strokeStyle = glow ? '#86efac' : '#34d399';
      ctx.lineWidth   = 2;
      ctx.beginPath();
      ctx.moveTo(pX - pumpW/2 - 3, pumpY);
      ctx.lineTo(pX + pumpW/2 + 3, pumpY);
      ctx.stroke();

      ctx.shadowBlur = 0;

      // Flow arrows when pumping (upward along hose)
      if (glow && pd > 0.3) {
        ctx.strokeStyle = 'rgba(52,211,153,0.65)';
        ctx.lineWidth   = 1.5;
        ctx.lineCap     = 'round';
        const arrowStep = Math.max(18, (pumpY - dy) / 5);
        for (let ay = pumpY - pumpH - 10; ay > dy + 12; ay -= arrowStep) {
          ctx.beginPath();
          ctx.moveTo(pX - 4, ay + 7);
          ctx.lineTo(pX,     ay);
          ctx.lineTo(pX + 4, ay + 7);
          ctx.stroke();
        }
      }

      // Depth label (right side)
      ctx.font      = 'bold 10px sans-serif';
      ctx.fillStyle = glow ? '#34d399' : '#10b981';
      ctx.textAlign = 'left';
      ctx.fillText(`↓ ${pd.toFixed(2)} m`, pX + pumpW/2 + 8, pumpY - pumpH/2 + 3);

      // Mini-cycle indicator — only during active pump phases (not during ascent)
      const nc = effectiveMiniCycles();
      const activePumpState = ['descending', 'pumping', 'partial_ascending'].includes(state.robot.pumpState);
      if (nc > 1 && activePumpState) {
        ctx.font      = '9px sans-serif';
        ctx.fillStyle = '#fbbf24';
        ctx.textAlign = 'center';
        ctx.fillText(`cycle ${state.robot.miniCyclesDone + 1}/${nc}`, pX, pBodyT - 5);
      }
    }

    // Depth ruler line (horizontal dashed)
    if (pd > 0.01) {
      ctx.strokeStyle = 'rgba(16,185,129,0.2)';
      ctx.lineWidth   = 1; ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(dx, dy + pd * sc);
      ctx.lineTo(pX - pumpW/2 - 3, dy + pd * sc);
      ctx.stroke(); ctx.setLineDash([]);
    }
  }
}

// ============================================================
// PROPULSION — affichage moteurs + cap
// ============================================================
function updateMotorDisplay() {
  const motors = state.robot.motors || [0,0];
  for (let i = 0; i < 2; i++) {
    const m = motors[i] || 0;
    const pct = Math.round(Math.abs(m));
    for (const suffix of ['', 'map']) {
      const bar = document.getElementById(`motorBar${i}${suffix}`);
      if (bar) {
        bar.style.width = (pct / 2) + '%';
        bar.style.left  = m >= 0 ? '50%' : (50 - pct / 2) + '%';
        bar.classList.toggle('reverse', m < 0);
      }
      setText(`motorVal${i}${suffix}`, `${Math.round(m)}%`);
    }
    setText(`motorVal${i}mini`, `${Math.round(m)}%`);
    const fillMini = document.getElementById(`motorFill${i}mini`);
    if (fillMini) {
      fillMini.style.width = pct + '%';
      fillMini.classList.toggle('reverse', m < 0);
    }
  }
  const heading = Math.round(((state.robot.heading || 0) % 360 + 360) % 360);
  setText('rtHeading', heading);
  setText('headingVal', heading + '°');
  setText('headingValMap', heading + '°');
  setText('headingValMini', heading + '°');
  for (const id of ['headingNeedle', 'headingNeedleMap', 'headingNeedleMini']) {
    const el = document.getElementById(id);
    if (el) el.style.transform = `translate(-50%, -100%) rotate(${heading}deg)`;
  }
}

// Position GPS + case en cours de traitement, affichées dans la coupe verticale
function updateGpsDisplay() {
  const robot  = state.robot;
  const origin = state.pond?.origin || { lat: 0, lng: 0 };
  const lat = origin.lat + robot.y / 110540;
  const lng = origin.lng + robot.x / (Math.cos(origin.lat * Math.PI / 180) * 111320);
  setText('miniGpsLat', lat.toFixed(6) + '°');
  setText('miniGpsLng', lng.toFixed(6) + '°');
  const total = state.plannedPath.length;
  setText('miniGpsCell', total ? `${robot.currentCellIdx + 1}/${total}` : '—');
}

// ============================================================
// SIMULATION
// ============================================================
async function startSimulation() {
  if (!state.pond) { showToast('Sélectionnez un étang d\'abord', 'error'); return; }
  // Ne recalcule le chemin QUE pour un vrai nouveau départ (état "stopped" — que ce soit après un
  // Arrêt explicite ou une fin de chantier naturelle), jamais pour une reprise après pause (état
  // "paused", voir pauseSimulation qui rappelle startSimulation pour "Reprendre"). Se baser sur
  // "plannedPath vide" plutôt que sur cet état laissait passer un cas : finishSimulation() (fin
  // naturelle d'un chantier) ne vide jamais plannedPath contrairement à un Arrêt explicite — donc
  // après un chantier terminé, sélectionner une NOUVELLE zone puis "Démarrer" réutilisait l'ANCIEN
  // chemin (toujours non vide) au lieu de recalculer depuis la nouvelle sélection.
  const isResume = state.robot.state === 'paused';
  if (!isResume) state.robot._hoseNav = null; // tuyau supposé posé sans torsion au départ
  if (state.robotMode === 'real') {
    // Un seul robot physique : s'il travaille encore (ou est en pause) sur un AUTRE étang que
    // celui-ci, "start" sera de toute façon refusé par le firmware (robotState pas IDLE/DONE)
    // et silencieusement ignoré — on le dit clairement ici plutôt que de laisser l'utilisateur
    // croire que la commande est partie pour rien (voir le panneau ROBOT sur la carte).
    const busyElsewhere = _robotPresenceData?.pondId && _robotPresenceData.pondId !== state.pond.id
      && ['moving', 'pumping', 'paused'].includes(_robotPresenceData.robotState)
      && _robotLastSeenAt && (Date.now() - _robotLastSeenAt) < ROBOT_STALE_MS;
    if (busyElsewhere) {
      const otherPond = state.ponds.find(p => p.id === _robotPresenceData.pondId);
      showToast(`Le robot travaille encore sur « ${otherPond?.name || 'un autre étang'} » — arrête-le d'abord`, 'error');
      return;
    }
    if (!isResume) {
      const path = planPath(state.cells);
      if (!path.length) { showToast('Sélectionnez des cases non terminées', 'error'); return; }
      // Même compacté (voir sendRobotCommand), un tracé de plusieurs milliers de cases finit par
      // dépasser ce que l'ESP32 arrive à télécharger/analyser de manière fiable — déjà rencontré
      // concrètement avec l'étang complet "Camping molinel" (2758 cases) envoyé d'un bloc, qui
      // produisait un document d'une soixantaine de Ko et échouait silencieusement (JSON tronqué).
      // Mieux vaut refuser clairement que risquer la même panne.
      if (path.length > ROBOT_MAX_PATH_CELLS) {
        showToast(`Sélection trop grande pour le robot réel (${path.length} cases, max ${ROBOT_MAX_PATH_CELLS}) — sélectionne une zone plus petite, ou lance le travail en plusieurs fois`, 'error');
        return;
      }
      state.plannedPath = path;
      renderAllPondCanvases();
    }
    // Le firmware refuse "start" tant que le robot n'est pas IDLE/DONE — envoyé alors que l'état
    // réel était encore "paused" (reprise), la commande était silencieusement ignorée et le
    // robot restait en pause, sans que l'app ne le signale (voir le mode popover/badge d'en-tête).
    sendRobotCommand(isResume ? 'resume' : 'start');
    return;
  }
  if (!isResume) {
    const path = planPath(state.cells);
    if (!path.length) { showToast('Sélectionnez des cases non terminées', 'error'); return; }
    state.plannedPath = path;
  }

  // Un seul appareil calcule la simulation à la fois — comme pour le robot réel, il ne peut y
  // avoir qu'un seul « cerveau » actif. Si un autre appareil pilote déjà là, maintenant, on ne
  // démarre pas une seconde boucle locale en parallèle : c'était la cause des désynchronisations
  // entre appareils (chacun calculait sa propre progression). Cet appareil reste simple vue,
  // déjà correctement synchronisée par subscribeSimState().
  if (USE_CLOUD) {
    const owns = await claimSimOwnership(state.pond.id, true);
    if (!owns) {
      showToast('Simulation déjà en cours sur un autre appareil — cette vue va se synchroniser automatiquement.', 'error');
      return;
    }
  }

  if (state.robot.state === 'stopped') {
    state.robot.currentCellIdx = 0;
    state.sim.sessionElapsedAtStart = state.robot.elapsedSec;
    state.sim.paceDoneCount  = 0;
    state.sim.paceSecPerCell = null;
    // Repères de départ pour le récap de fin de chantier (voir finishSimulation) — capturés ici,
    // au tout premier départ du chantier (jamais à une reprise après pause), pour que le récap ne
    // montre que ce QUI VIENT D'ÊTRE FAIT sur ce chantier précis, pas le cumul de tout l'étang.
    state.sim.jobVolumeAtStart = state.robot.volumePumped;
    state.sim.jobEnergyAtStart = state.robot.energyWh;
    state.sim.jobBeforeReadings = state.plannedPath.map(idx => getCellBathyBaseline(idx));
    autoSaveSelectionOnStart();
    const first = state.cells[state.plannedPath[0]];
    if (first) { state.robot.x = first.cx; state.robot.y = first.cy; }
    startLiveBathySurveyIfEnabled();
  }
  state.robot.state = 'moving';
  state.sim.running = true;
  state.sim.lastSimSave = Date.now();
  setLED('green', 'En travail');
  updateButtonStates();
  updateStatus('En cours...', 'Déplacement');
  setPauseButton(false);
  if (!state.sim.intervalId) {
    state.sim.lastTick = performance.now();
    state.sim.intervalId = setInterval(simulationTick, SIM_TICK_MS);
  }
  saveSimState();
}

// Exécution locale de la pause — réservée à l'appareil qui pilote réellement (voir
// pauseSimulation ci-dessous pour le cas où on ne l'est pas).
function _pauseLocally() {
  state.sim.running = false;
  state.robot.state = 'paused';
  setLED('yellow', 'En pause');
  updateButtonStates();
  updateStatus('En pause', 'Appuyez sur ▶ pour reprendre');
  setPauseButton(true);
  saveWork();
  saveSimState();
}

async function pauseSimulation() {
  if (state.robotMode === 'real') {
    const cmd = state.robot.state === 'paused' ? 'resume' : 'pause';
    sendRobotCommand(cmd);
    return;
  }
  if (state.robot.state === 'paused') {
    startSimulation(); return;
  }
  if (!state.sim.running) {
    if (USE_CLOUD && state.pond) {
      // Vérifie s'il y a réellement un pilote actif là, maintenant (même mécanisme que pour
      // démarrer). S'il y en a un, on se contente d'envoyer la demande de pause — c'est lui
      // qui l'appliquera (voir subscribeSimState) et rediffusera l'état exact.
      const owns = await claimSimOwnership(state.pond.id);
      if (!owns) {
        window.db.collection('aquabot_sim').doc(state.pond.id)
          .update({ simRunning: false, lastUpdate: Date.now() })
          .catch(e => reportFirestoreError(e, 'pause (commande distante)'));
        return;
      }
      // Personne ne pilote plus réellement (le vrai pilote a disparu sans s'arrêter proprement
      // — onglet fermé, crash, perte de connexion) alors que l'affichage montrait encore
      // « en marche » partout : on vient de revendiquer le pilotage ci-dessus, on applique donc
      // nous-mêmes la pause complète plutôt que d'envoyer un signal dans le vide que personne
      // n'aurait traité — c'est ce qui laissait le robot bloqué à l'écran sans qu'aucun bouton
      // ne fonctionne pour s'en sortir.
    }
  }
  _pauseLocally();
}

// Exécution locale de l'arrêt — réservée à l'appareil qui pilote réellement (voir
// stopSimulation ci-dessous pour le cas où on ne l'est pas).
function _stopLocally() {
  state.sim.running = false;
  state.robot.state = 'stopped';
  clearInterval(state.sim.intervalId);
  state.sim.intervalId = null;
  state.robot.pumpDepth  = 0;
  state.robot.pumpState  = 'idle';
  state.robot.currentCellIdx = 0;
  state.robot.motors = [0, 0];
  state.plannedPath = [];
  setLED('blue', 'Simulation');
  updateButtonStates();
  updateStatus('Arrêté', 'Prêt à démarrer');
  setPauseButton(false);
  saveWork();
  saveSimState();
  renderAllPondCanvases();
  renderSectionCanvas();
}

async function stopSimulation() {
  if (state.robotMode === 'real') {
    sendRobotCommand('stop');
    // Mise à jour optimiste : le firmware met jusqu'à ~1-2s à traiter "stop" puis à le refléter
    // dans sa télémétrie (poll 500ms + écriture Firestore + aller-retour onSnapshot). Sans ça,
    // enchaîner tout de suite "change d'étang puis Démarrer" pouvait faire croire au garde-fou
    // de startSimulation() que le robot était encore occupé sur l'ancien étang, et bloquer un
    // démarrage pourtant légitime sur le nouveau.
    if (_robotPresenceData) _robotPresenceData.robotState = 'stopped';
    return;
  }
  if (!state.sim.running) {
    // Même principe que pauseSimulation() : si un pilote est réellement actif, simple demande
    // distante ; sinon (orpheline) on revendique et on applique l'arrêt nous-mêmes.
    if (USE_CLOUD && state.pond) {
      const owns = await claimSimOwnership(state.pond.id);
      if (!owns) {
        window.db.collection('aquabot_sim').doc(state.pond.id)
          .update({ simRunning: false, robotState: 'stopped', lastUpdate: Date.now() })
          .catch(e => reportFirestoreError(e, 'stop (commande distante)'));
        return;
      }
    }
  }
  _stopLocally();
}

function simulationTick() {
  if (!state.sim.running) return;
  const now   = performance.now();
  const rawDt = (now - state.sim.lastTick) / 1000;
  state.sim.lastTick = now;
  const dt = rawDt * state.sim.speed;
  state.robot.elapsedSec += rawDt * state.sim.speed;
  // Filet de sécurité : elapsedSec sert de base à Math.sin/cos dans la formule de dérive de
  // position pendant le pompage (voir plus bas) — s'il devient NaN (ex. un document de simulation
  // reçu sans ce champ, additionné sans garde), Math.sin(NaN) empoisonne alors robot.x/y de façon
  // permanente : le robot n'atteint plus jamais aucune case (distance toujours NaN) et reste
  // bloqué indéfiniment, sans la moindre erreur console. On le remet à 0 dès qu'il n'est plus fini,
  // plutôt que de laisser NaN se perpétuer silencieusement.
  if (!Number.isFinite(state.robot.elapsedSec)) state.robot.elapsedSec = 0;

  const robot = state.robot;
  const path  = state.plannedPath;
  const nbCycles     = effectiveMiniCycles();

  if (robot.currentCellIdx >= path.length) { finishSimulation(); return; }

  const targetCell = state.cells[path[robot.currentCellIdx]];
  if (!targetCell) { robot.currentCellIdx++; return; }

  // Filet de sécurité : une position robot déjà corrompue (NaN — via une session/lecture Firestore
  // antérieure à ce correctif, ou toute autre cause future) rend la distance à la case cible NaN
  // partout ensuite (Math.sqrt(NaN), dx/NaN...), donc `d < 0.05` n'est jamais vrai : le robot
  // n'atteint plus jamais aucune case et reste bloqué indéfiniment, sim.running toujours actif,
  // sans la moindre erreur console. On recale sur la case cible actuelle dès que ça arrive, plutôt
  // que de laisser le blocage se perpétuer tant que l'utilisateur ne relance pas une case propre.
  if (!Number.isFinite(robot.x) || !Number.isFinite(robot.y)) {
    robot.x = targetCell.cx;
    robot.y = targetCell.cy;
  }

  // Filet de sécurité : le cache de cible par case (robot._cellFullDepth etc.) n'est normalement
  // posé qu'à la transition idle→descending. Si la session locale reprend en plein cycle sans
  // être passée par cette transition ICI (rechargement de page, reprise après mise en arrière-
  // plan, appareil qui redevient pilote après un relais...), ce cache reste undefined —
  // Math.min/max(undefined, ...) vaut NaN, qui empoisonne alors pumpDepth pour le reste de la
  // session (NaN reste NaN dans tous les calculs suivants). On le (re)calcule donc ici dès qu'il
  // manque, plutôt que de dépendre uniquement de cette seule transition.
  if (robot.pumpState !== 'idle' && robot._cellFullDepth === undefined) {
    robot._cellBaseline     = getCellBathyBaseline(path[robot.currentCellIdx]);
    robot._cellResult       = computeCleaningResult(robot._cellBaseline);
    robot._cellFullDepth    = robot._cellResult.water;
    robot._cellPartialDepth = robot._cellBaseline.water;
  }
  // Filet de sécurité complémentaire : si pumpDepth est déjà NaN (poisoning déjà survenu avant ce
  // correctif, ou toute autre cause), le remettre à une valeur cohérente avec la phase en cours
  // plutôt que de laisser NaN se perpétuer indéfiniment.
  if (!Number.isFinite(robot.pumpDepth)) {
    robot.pumpDepth = robot.pumpState === 'pumping' ? (robot._cellFullDepth ?? 0) : 0;
  }

  // Pendant le travail sur une case, le robot est posé/ancré au fond par la sonde — comme sur le
  // vrai robot (STATE_PUMPING coupe les moteurs, voir controlThrusters() dans le firmware), donc
  // pas de propulsion ici, juste l'immobilité réelle (plus de dérive/correction simulée : avec
  // seulement 2 moteurs différentiels, il n'y a de toute façon aucune poussée latérale possible
  // pour corriger une dérive sans pivoter, voir "Propulsion différentielle").
  if (robot.pumpState !== 'idle') {
    robot.x = targetCell.cx;
    robot.y = targetCell.cy;
    robot.motors = [0, 0];
  }

  switch (robot.pumpState) {

    case 'idle': {
      robot.state = 'moving';
      const dx = targetCell.cx - robot.x, dy = targetCell.cy - robot.y;
      const d  = Math.sqrt(dx * dx + dy * dy);
      if (d < 0.05) {
        robot.x = targetCell.cx;
        robot.y = targetCell.cy;
        robot.pumpState      = 'descending';
        robot.pumpDepth      = 0;
        robot.miniCyclesDone = 0;
        robot.pumpTimer      = 0;
        robot.motors          = [0, 0];
        // Cible de curage propre à cette case — figée pour toute la durée du travail dessus,
        // dérivée du dernier relevé bathymétrique s'il y en a un (voir getCellBathyBaseline),
        // sinon repli sur la profondeur globale uniforme des paramètres.
        robot._cellBaseline    = getCellBathyBaseline(path[robot.currentCellIdx]);
        robot._cellResult      = computeCleaningResult(robot._cellBaseline);
        robot._cellFullDepth   = robot._cellResult.water; // point le plus bas atteint par la pompe
        robot._cellPartialDepth = robot._cellBaseline.water; // remontée entre mini-cycles
      } else {
        // Pilotage différentiel (2 moteurs gauche/droite) — même logique que controlThrusters()
        // dans le firmware réel : le robot pivote vers le cap de la cible tout en avançant
        // d'autant moins vite qu'il est mal orienté (facteur cos, jamais négatif — pas de marche
        // arrière "gratuite" pour se recaler), et ne tourne jamais instantanément sur lui-même
        // comme le ferait un propulseur holonome. Remplace l'ancien déplacement en ligne droite
        // directe vers la cible (valable seulement avec le montage à 4 propulseurs abandonné).
        const anchor = state.pond?.hoseAnchor;
        if (anchor) {
          if (!robot._hoseNav) robot._hoseNav = newHoseNav();
          hoseTrackTwist(robot._hoseNav, robot.x, robot.y, robot.heading || 0, anchor, params.hoseOutletAngle);
        }
        // Disposition avant/arrière + latéral : le robot va droit vers la case sans pivoter (il
        // ne peut pas tourner sur lui-même), le moteur arrière donne la part avant/arrière et le
        // latéral la part gauche/droite (voir allocateThrust). Le cap ne change pas.
        if (propulsionMode() === 'translation') {
          const h = (robot.heading || 0) * Math.PI / 180;
          const right = (dx * Math.cos(h) - dy * Math.sin(h)) / d;   // composantes de la direction
          const fwd   = (dx * Math.sin(h) + dy * Math.cos(h)) / d;   // de la case, repère robot
          const effort = Math.min(1, d / 0.5);
          const u = allocateThrust([right, fwd, 0], effort);
          const f = thrustWrench(u);
          // Les pontons freinent beaucoup plus de côté, et l'hélice pousse moins en marche arrière
          const vRight = f[0] * 0.6, vFwd = f[1] * (f[1] < 0 ? 0.7 : 1);
          const norm = Math.hypot(vRight, vFwd) || 1;
          const step = Math.min(params.robotSpeed * dt * Math.min(1, norm), d);
          const wx = (vRight * Math.cos(h) + vFwd * Math.sin(h)) / norm;
          const wy = (-vRight * Math.sin(h) + vFwd * Math.cos(h)) / norm;
          robot.x += wx * step;
          robot.y += wy * step;
          robot.motors = u.map(v => Math.round(v * 100));
          break;
        }
        // Avec une ancre de tuyau : orientation choisie pour ne jamais vriller le tuyau (voir
        // hoseSteer) — le robot peut reculer, ou tourner « dans l'autre sens ».
        let relDeg, reverse = false;
        if (anchor) {
          const steer = hoseSteer(robot._hoseNav, robot.x, robot.y, robot.heading || 0,
                                  { x: targetCell.cx, y: targetCell.cy }, robot.currentCellIdx, hoseTwistMaxParam(), anchor);
          relDeg = steer.errDeg; reverse = steer.reverse;
        } else {
          relDeg = wrap180(Math.atan2(dx, dy) * 180 / Math.PI - (robot.heading || 0));
        }
        const relRad = relDeg * Math.PI / 180;

        const turnRateDegPerSec = 70; // vitesse de pivot plausible, pas de valeur mesurée réelle
        // Plafonné à 45° par image : en simulation accélérée (×200), un pas de temps énorme faisait
        // pivoter de plus d'un demi-tour d'un coup, et le suivi de rotation du tuyau (qui ne voit
        // que les écarts d'une image à l'autre) se trompait de sens.
        const maxTurn = Math.min(45, turnRateDegPerSec * dt);
        const turnStep = Math.max(-maxTurn, Math.min(maxTurn, relDeg));
        robot.heading = ((robot.heading || 0) + turnStep + 360) % 360;

        // Pivoter d'abord, avancer ensuite (comme controlThrusters() dans le firmware) : poussée
        // seulement à moins de 60° du bon cap, d'autant plus forte que le robot est aligné (cos²).
        const forwardFrac = Math.abs(relDeg) < 60 ? Math.cos(relRad) ** 2 : 0;
        const step = params.robotSpeed * dt * forwardFrac * (reverse ? 0.6 : 1); // hélices moins efficaces en arrière
        const moveStep = Math.min(step, d);
        const headingRad = (robot.heading + (reverse ? 180 : 0)) * Math.PI / 180;
        robot.x += Math.sin(headingRad) * moveStep;
        robot.y += Math.cos(headingRad) * moveStep;

        // Commandes moteurs déduites de la disposition réelle (voir allocateThrust) : avancer de
        // forwardFrac et pivoter de turnFrac.
        const dir = reverse ? -1 : 1;
        const turnFrac = Math.max(-1, Math.min(1, relDeg / 45));
        robot.motors = allocateThrust([0, dir * forwardFrac, turnFrac], Math.max(forwardFrac, Math.abs(turnFrac)))
          .map(v => Math.round(v * 100));
      }
      break;
    }

    case 'descending': {
      const fullDepth = robot._cellFullDepth;
      robot.pumpDepth = Math.min(fullDepth, robot.pumpDepth + params.pumpDescentSpeed * dt);
      if (robot.pumpDepth >= fullDepth - 0.005) {
        robot.pumpDepth = fullDepth;
        robot.pumpState = 'pumping';
        robot.pumpTimer = 0;
      }
      break;
    }

    case 'pumping': {
      robot.pumpTimer    += dt;
      robot.volumePumped += (params.pumpFlow / 60) * rawDt * state.sim.speed;
      if (robot.pumpTimer >= params.pumpTime) {
        robot.miniCyclesDone++;
        if (robot.miniCyclesDone < nbCycles) {
          // More mini-cycles to do → partial ascent back above mud
          robot.pumpState = 'partial_ascending';
        } else {
          // All mini-cycles done → full ascent
          robot.pumpState = 'ascending';
        }
      }
      break;
    }

    case 'partial_ascending': {
      const partialDepth = robot._cellPartialDepth;
      robot.pumpDepth = Math.max(partialDepth, robot.pumpDepth - params.pumpAscentSpeed * dt);
      if (robot.pumpDepth <= partialDepth + 0.005) {
        robot.pumpDepth = partialDepth;
        robot.pumpState = 'descending';
        robot.pumpTimer = 0;
      }
      break;
    }

    case 'ascending': {
      robot.state = 'moving';
      robot.pumpDepth = Math.max(0, robot.pumpDepth - params.pumpAscentSpeed * dt);
      if (robot.pumpDepth <= 0.005) {
        robot.pumpDepth      = 0;
        robot.pumpState      = 'idle';
        robot.miniCyclesDone = 0;
        if (!targetCell.completed) {
          targetCell.completed = true;
          robot.completedCells++;
          // Filet de sécurité : startLiveBathySurveyIfEnabled() n'est normalement appelée qu'à la
          // transition stopped→moving (démarrage frais, voir startSimulation). Une session qui
          // atteint l'état "moving" par un autre chemin (ex. auto-guérison d'une position corrompue,
          // voir simulationTick plus haut, sans jamais repasser par 'stopped') n'a alors jamais
          // initialisé _liveSurveyId : la case se nettoie bien, mais la bathymétrie en direct ne se
          // met silencieusement jamais à jour, sans le moindre signe visible. On l'initialise donc
          // ici aussi si besoin, plutôt que de dépendre uniquement de cette seule transition.
          if (state.bathy.liveDuringWork && !state.bathy._liveSurveyId) startLiveBathySurveyIfEnabled();
          if (state.bathy._liveSurveyId) {
            _recordLiveBathyReading(path[robot.currentCellIdx], robot._cellResult);
          }
        }
        robot.currentCellIdx++;
        if (robot.completedCells % 10 === 0) {
          saveWork();
          if (state.bathy._liveSurveyId) persistPondSurveys();
        }
      }
      break;
    }
  }

  // Énergie consommée pendant ce tick — même base de temps que volumePumped/elapsedSec
  // (secondes simulées, donc accélérée par state.sim.speed comme le reste de la simulation).
  robot.energyWh += computeInstantPowerBreakdown(robot).totalW * dt / 3600;

  // Sauvegarde périodique Firestore pour le miroir quasi temps réel sur les autres appareils.
  // Sur le plan payant (Blaze), le quota gratuit journalier n'est plus qu'un seuil de
  // facturation (et non plus un mur bloquant) : on privilégie donc la fluidité entre appareils
  // plutôt que de rester sous le quota gratuit à tout prix. Pour référence, à ce rythme
  // (200ms), un fonctionnement réel de ~20h/jour représente environ 360 000 écritures/jour,
  // soit ~15-18 €/mois au tarif Firestore standard si le robot tourne tous les jours — voir
  // SIM_SAVE_INTERVAL_MS ci-dessus pour ajuster ce compromis fluidité/coût.
  const nowMs = Date.now();
  if (USE_CLOUD && !_simSaveInFlight && nowMs - state.sim.lastSimSave > SIM_SAVE_INTERVAL_MS) {
    state.sim.lastSimSave = nowMs;
    saveSimState();
  }

  updateUI();
  renderAllPondCanvases();
  renderSectionCanvas();
  if (_satModeDash) updateRobotMarkerDash();
}

function finishSimulation() {
  // Diagnostic explicite : "le robot s'arrête après quelques cases sans erreur" est sinon
  // impossible à distinguer entre "le parcours planifié était réellement court" (repli légitime)
  // et une fin prématurée causée ailleurs — ce journal donne directement la taille du parcours et
  // le nombre de cases traitées à l'instant de l'arrêt.
  console.info(`[AquaBot] Chantier terminé — parcours de ${state.plannedPath.length} case(s), ${state.robot.currentCellIdx} traitée(s).`);
  state.sim.running = false;
  clearInterval(state.sim.intervalId);
  state.sim.intervalId = null;
  state.robot.state     = 'stopped';
  state.robot.pumpDepth = 0;
  state.robot.pumpState = 'idle';
  state.robot.motors    = [0, 0];
  setLED('blue', 'Terminé');
  updateButtonStates();
  updateStatus('Travail terminé !', 'Toutes les cases traitées');
  // Le suivi bathymétrique en direct (voir startLiveBathySurveyIfEnabled/_recordLiveBathyReading)
  // reste la MÊME bathymétrie unique d'un chantier à l'autre — rien à figer/reconvertir ici, elle
  // continue simplement d'être la dernière bathymétrie de l'étang, prête à être mise à jour au
  // prochain chantier. Une bathymétrie "après travaux" figée reste possible à tout moment, mais
  // en tant qu'action manuelle distincte (relevé complet ou génération rapide), pas automatique.
  // Le récap est figé ici (plutôt que recalculé à chaque ouverture) et attaché à l'étang, pour
  // rester consultable plus tard — ex. si le chantier s'est terminé pendant que l'app n'était
  // pas au premier plan (voir bouton "Voir le dernier récap", popover Progression) — alors que
  // les baselines dont il dépend (state.sim.jobVolumeAtStart etc.) sont, elles, réinitialisées
  // au prochain démarrage de chantier.
  const jobRecap = computeJobRecap();
  if (state.pond) {
    // beforeReadings/afterReadings encodés en base64 (voir encodeBathyReadings, déjà utilisé pour
    // les relevés bathySurveys complets) avant persistance — sinon deux tableaux JSON bruts d'une
    // taille de l'étang entier alourdiraient inutilement le document Firestore de l'étang.
    state.pond.lastJobRecap = {
      ...jobRecap,
      beforeReadings: encodeBathyReadings(jobRecap.beforeReadings),
      afterReadings:  encodeBathyReadings(jobRecap.afterReadings),
      date: Date.now(),
    };
  }
  saveWork();
  updatePondsList();
  showToast('Curage terminé ! Résultats enregistrés.', 'success');
  showJobRecap(jobRecap);
  saveSimState();
  // simulationTick() appelle normalement updateUI() en fin de tick, mais la toute dernière tick
  // d'un chantier retourne tôt vers finishSimulation() (voir plus haut) sans jamais l'atteindre —
  // sans cet appel explicite, le bouton "Voir le dernier récap" (entre autres) resterait affiché
  // avec son état d'avant la fin du chantier jusqu'au prochain rafraîchissement fortuit.
  updateUI();
  renderAllPondCanvases();
  renderSectionCanvas();
}

// ============================================================
// LED
// ============================================================
function setLED(color, label) {
  ['ledIndicator','heroLed'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = el.className.replace(/led-(?:blue|green|red|yellow)/g, '');
    el.classList.add(`led-${color}`);
  });
  setText('ledLabel', label);
}

// ============================================================
// AUTO-SAVE SELECTION ON START
// ============================================================
function autoSaveSelectionOnStart() {
  if (!state.pond || !state.cells.length) return;
  const count = state.cells.filter(c => c.selected).length;
  if (count === 0) return;
  const inputName = document.getElementById('selNameInput').value.trim();
  const now = new Date();
  const name = inputName ||
    `${now.toLocaleDateString('fr-FR')} ${now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  const currentStates = state.cells.map(c => c.selected);
  const alreadySaved = state.pond.selections?.some(s =>
    s.cellStates?.length === currentStates.length &&
    s.cellStates.every((v, i) => v === currentStates[i])
  );
  if (alreadySaved) return;
  if (!state.pond.selections) state.pond.selections = [];
  state.pond.selections.push({
    id: Date.now().toString(), name,
    timestamp: Date.now(),
    cellStates: currentStates, count,
  });
  document.getElementById('selNameInput').value = '';
  saveWork();
  renderSelectionHistory();
}

// ============================================================
// UI UPDATER
// ============================================================
function updateUI() {
  // Auto-corrige l'affichage "aucun étang" (nom d'en-tête, état vide du canvas) à chaque
  // rafraîchissement — évite qu'il reste bloqué si state.pond a été peuplé par un chemin
  // qui ne passe pas par loadPond() (reprise cloud, sync multi-appareil, etc.).
  setText('currentPondName', state.pond ? state.pond.name : 'Aucun étang sélectionné');
  const dashEmpty = document.getElementById('dashCanvasEmptyState');
  if (dashEmpty) dashEmpty.style.display = state.pond ? 'none' : 'flex';
  updateEnergyTab();
  const recapBtn = document.getElementById('btnLastJobRecap');
  if (recapBtn) {
    // Un chantier terminé avant l'existence de pond.lastJobRecap n'a rien de figé — le bouton
    // reste quand même utile pour lui via computeFallbackJobRecap() (voir showLastJobRecap), tant
    // qu'il y a au moins une case déjà traitée et qu'aucun chantier n'est en cours (sinon ce
    // serait redondant avec les totaux déjà affichés juste au-dessus, en direct).
    const hasRecap = !!state.pond?.lastJobRecap || (!state.sim.running && state.cells.some(c => c.completed));
    recapBtn.style.display = hasRecap ? '' : 'none';
  }

  const robot = state.robot, path = state.plannedPath;
  const total = path.length;
  // Path-relative progress: count only cells in the current path that are completed
  const done  = path.filter(idx => state.cells[idx]?.completed).length;
  const pct   = total > 0 ? Math.min(100, (done / total) * 100) : 0;

  setText('rtPosX',      robot.x.toFixed(2));
  setText('rtPosY',      robot.y.toFixed(2));
  setText('rtPumpDepth', robot.pumpDepth.toFixed(2));
  const psl = {
    idle: '—', descending: 'Descente ↓',
    pumping: 'Pompage ⚙', partial_ascending: 'Remontée partielle ↑',
    ascending: 'Remontée ↑',
  };
  setText('rtPumpState', psl[robot.pumpState] || '—');

  const el = document.getElementById('dashProgressBar');
  if (el) el.style.width = pct + '%';
  setText('dashProgressPct', pct.toFixed(2) + '%');
  const heroEl = document.getElementById('heroProgressBar');
  if (heroEl) heroEl.style.width = pct + '%';
  setText('heroProgressPct', pct.toFixed(2) + '%');
  setText('dashCellsDone',  done);
  setText('dashCellsTotal', total || '—');

  // Rythme de travail (secondes/case) — recalculé seulement quand une case vient de se
  // terminer, pas à chaque tick. Sinon le numérateur (temps écoulé) grandit en continu
  // pendant qu'on attend la case en cours alors que le dénominateur (cases faites) ne
  // bouge pas : la moyenne dérive sans arrêt, et "Restant"/"Fin estimée" se remettent à
  // reculer puis sautent en avant à chaque case terminée — un temps de fin qui n'arrête
  // pas de bouger. En ne recalculant qu'aux paliers (case terminée), le rythme reste
  // stable entre deux cases et l'estimation ne fait que décompter normalement.
  const sessionElapsed = robot.elapsedSec - (state.sim.sessionElapsedAtStart || 0);
  if (done !== state.sim.paceDoneCount) {
    state.sim.paceDoneCount  = done;
    state.sim.paceSecPerCell = done > 0 ? sessionElapsed / done : null;
  }
  const pace = state.sim.paceSecPerCell;
  const remainingSec = (pace != null && total > done) ? pace * (total - done) : null;
  setText('dashTimeElapsed',   formatTime(robot.elapsedSec));

  // "Restant"/"Fin estimée" doivent répondre à la vitesse de simulation courante, pas juste
  // décompter des secondes "robot" à l'identique quelle que soit la vitesse affichée : remainingSec
  // est en secondes simulées (le rythme réel du travail, indépendant de la vitesse d'affichage —
  // voir le calcul de "pace" ci-dessus). En x200, ce même travail restant défile 200 fois plus
  // vite à l'écran ; sans diviser par la vitesse courante, "Restant" affichait toujours plusieurs
  // jours même en accéléré, alors que l'utilisateur regarde le chantier se terminer en quelques
  // minutes réelles. En mode Robot réel, state.sim.speed reste à 1 — aucun changement là-bas.
  const realRemainingSec = remainingSec != null ? remainingSec / (state.sim.speed || 1) : null;
  setText('dashTimeRemaining', realRemainingSec != null ? formatTime(realRemainingSec) : '—');

  // Fin estimée — date/heure absolue, pas juste une durée (visible dès que "Restant" l'est)
  setText('dashETA', realRemainingSec != null
    ? new Date(Date.now() + realRemainingSec * 1000).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '—');

  // Selection/path volumes — pompé et total affichés dans la même unité pour rester cohérents
  const selCount = total || state.cells.filter(c => c.selected).length;
  const totalVol = totalVolumeForCells(selCount);
  const mudVol   = mudVolumeForCells(selCount);
  setText('dashVolumePair', formatVolumePair(robot.volumePumped, totalVol));
  setText('dashMudVolume',  mudVol >= 1 ? mudVol.toFixed(2)+' m³' : (mudVol*1000).toFixed(0)+' L');

  // Débit moyen — dérivé du même rythme stable (volume théorique/case ÷ secondes/case),
  // pas d'un ratio volume pompé/temps écoulé brut qui oscille selon la phase en cours
  // (ça pompe activement ou ça descend/remonte/se déplace).
  const ratePerHour = (pace != null && pace > 0) ? (volumePerCell() / pace) * 3600 : 0;
  setText('dashRatePerHour', ratePerHour > 0 ? formatVolume(ratePerHour) + '/h' : '—');
  setText('dashRatePerDay',  ratePerHour > 0 ? formatVolume(ratePerHour * 24) + '/j' : '—');

  // Work mode label
  const wm = WORK_MODES[params.workMode];
  if (wm) setText('dashWorkModeLabel', wm.label);

  // Depths — voir sectionDisplayDepths (case en cours, sinon moyenne de l'étang, corrigées du
  // niveau d'eau en direct quand le robot réel le mesure).
  const sectionDepths = sectionDisplayDepths();
  setText('depthWater', sectionDepths.water.toFixed(2));
  setText('depthMud',   sectionDepths.mud.toFixed(2));
  setText('depthSource', sectionDepthSourceLabel(sectionDepths));
  // En mode Robot réel, pumpDepth vient de la télémétrie ESP32 (subscribeRobotTelemetry) — un
  // champ manquant ou une lecture capteur défaillante peut y transiter en NaN plutôt qu'un
  // simple 0, ce qui affichait littéralement "NaN m" à l'écran.
  setText('depthPump',  Number.isFinite(robot.pumpDepth) ? robot.pumpDepth.toFixed(2) : '—');

  // Bandeau "pompage en cours" — décompte du temps restant sur la mini-cycle en cours, pour
  // se repérer dans le cycle sans avoir à deviner d'après la profondeur de pompe seule.
  const pumpingBanner = document.getElementById('pumpingBanner');
  if (pumpingBanner) {
    if (robot.pumpState === 'pumping') {
      const remaining = Math.max(0, params.pumpTime - (robot.pumpTimer || 0));
      pumpingBanner.style.display = 'flex';
      setText('pumpingBannerTime', Math.ceil(remaining) + 's');
    } else {
      pumpingBanner.style.display = 'none';
    }
  }

  // Bottom bar — cumulative pond totals (cases inatteignables exclues : sinon 100% ne serait
  // jamais atteignable, ces cases ne pouvant jamais être marquées `completed`)
  const reachableCells = state.cells.filter(c => c.reachable !== false);
  const pondDone  = reachableCells.filter(c => c.completed).length;
  const pondTotal = reachableCells.length;
  const pondPct   = pondTotal > 0 ? (pondDone / pondTotal) * 100 : 0;
  const allMudVol = mudVolumeForCells(pondTotal);
  const pondTargetVol = totalVolumeForCells(pondTotal);
  setText('pondTotalDone',      pondDone);
  setText('pondTotalCells',     pondTotal || '—');
  setText('pondTotalPct',       pondPct.toFixed(2) + '%');
  setText('pondTotalVolumePair', formatVolumePair(robot.volumePumped, pondTargetVol));
  setText('pondTotalMud',       allMudVol >= 1 ? allMudVol.toFixed(2)+' m³' : (allMudVol*1000).toFixed(0)+' L');
  setText('pondTotalTime',      formatTime(robot.elapsedSec));
  setText('dashPondBottomName', state.pond?.name || '—');
  const pondBarEl = document.getElementById('pondTotalBar');
  if (pondBarEl) pondBarEl.style.width = pondPct + '%';

  updateMotorDisplay();
  updateGpsDisplay();

  // Derive and set status text — works on both active device and observers
  const nc = effectiveMiniCycles();
  const statusMap = {
    idle:              ['Déplacement',        `Case ${robot.currentCellIdx + 1}/${total || '?'}`],
    descending:        ['Descente pompe',     `Cible: ${(robot._cellFullDepth ?? (params.waterDepth + params.mudDepth)).toFixed(2)}m — cycle ${robot.miniCyclesDone + 1}/${nc}`],
    pumping:           ['Pompage actif',      `Cycle ${robot.miniCyclesDone + 1}/${nc} — case ${robot.currentCellIdx + 1}/${total || '?'}`],
    partial_ascending: ['Remontée partielle', `Prochain cycle ${robot.miniCyclesDone + 1}/${nc}`],
    ascending:         ['Remontée pompe',     ''],
  };
  if (robot.state === 'stopped') {
    updateStatus('Arrêté', 'Prêt à démarrer');
  } else if (robot.state === 'paused') {
    updateStatus('En pause', 'Appuyez sur ▶ pour reprendre');
  } else {
    const [main, sub] = statusMap[robot.pumpState] || ['En cours', ''];
    updateStatus(main, sub);
  }
}

function updateStatus(main, sub) {
  setText('statusText', main);
  setText('heroStatus', main);
  setText('heroSubStatus', sub);
}

function updateButtonStates() {
  // running = boucle locale active OU le robot est actif sur un autre appareil dont on a
  // reçu un battement de cœur récent. Sans la condition de fraîcheur, un pilote disparu sans
  // s'arrêter proprement (onglet fermé, crash) laissait "Démarrer" durablement désactivé —
  // seul moyen de s'en sortir : deviner qu'il fallait cliquer sur "Pause" pour forcer une
  // reprise. Passé ce délai sans nouvelle écriture, on considère l'affichage "moving/pumping"
  // comme périmé et on redonne la main à l'utilisateur.
  const heartbeatFresh = (Date.now() - _lastKnownSimHeartbeat) < DRIVER_HEARTBEAT_TIMEOUT_MS;
  const running = state.sim.running || (['moving', 'pumping'].includes(state.robot.state) && heartbeatFresh);
  const hasPond = !!state.pond;
  const stopped = state.robot.state === 'stopped';
  document.getElementById('btnStart').disabled  = running || !hasPond;
  document.getElementById('btnPause').disabled  = stopped || !hasPond;
  document.getElementById('btnStop').disabled   = stopped || !hasPond;
}

// ============================================================
// HANDLERS
// ============================================================
// startSimulation()/pauseSimulation()/stopSimulation() sont async (elles attendent
// claimSimOwnership) : sans .catch() ici, une exception dedans (ex. accès réseau Firestore en
// échec) devient une "unhandled promise rejection" invisible — le bouton semble ne rien faire,
// sans aucun message. On la remonte donc explicitement à l'écran.
function handleStart()  { startSimulation().catch(e => { console.error('handleStart:', e); showToast('Erreur au démarrage : ' + e.message, 'error'); }); }
function handlePause()  { pauseSimulation().catch(e => { console.error('handlePause:', e); showToast('Erreur : ' + e.message, 'error'); }); }
function handleStop()   { stopSimulation().catch(e => { console.error('handleStop:', e); showToast('Erreur : ' + e.message, 'error'); }); }
// Le slider de vitesse déclenche "oninput" en continu pendant le glisser (potentiellement des
// dizaines d'événements par seconde) — sans throttle, chaque événement partait aussitôt vers
// Firestore (saveSimState() = document complet, ou _sendRemoteSpeedChange() = update + relances),
// ce qui pouvait mettre en file bien plus d'écritures que le SDK n'en accepte en attente et
// déclencher "Write stream exhausted maximum allowed queued writes".
//
// Front montant + descendant (pas un simple debounce à retardement) : le TOUT PREMIER changement
// d'une rafale part immédiatement — indispensable pour _sendRemoteSpeedChange, dont la protection
// anti-écho (_pendingSpeedRequest, voir plus bas) doit gagner la course contre la prochaine
// réécriture périodique du pilote (~200ms, voir SIM_SAVE_INTERVAL_MS) ; un simple debounce
// retardait ce premier envoi et faisait perdre cette course. Les changements suivants pendant la
// fenêtre de throttle sont juste mémorisés (state.sim.speed et l'affichage restent instantanés),
// et un seul envoi final part à la fin de la fenêtre s'il y a eu du mouvement depuis — donc au
// plus 2 écritures réseau par fenêtre de SPEED_SAVE_THROTTLE_MS, quelle que soit la vitesse du
// glisser.
const SPEED_SAVE_THROTTLE_MS = 200;
let _speedSaveThrottleTimer = null;
let _speedSaveThrottlePending = false;
function handleSpeedChange(v) {
  state.sim.speed = parseFloat(v);
  setText('speedValue', v + '×');

  const flush = () => {
    if (state.sim.running) {
      // Cet appareil pilote réellement : sa sauvegarde complète et périodique reflète l'état
      // exact, vitesse incluse — pas besoin d'un envoi séparé.
      saveSimState();
    } else if (USE_CLOUD && state.pond) {
      // Simple vue : n'envoyer QUE le changement de vitesse, jamais un document complet depuis
      // des valeurs suivies (qui écraserait l'état précis de l'appareil qui pilote réellement,
      // et pourrait même usurper sa revendication de pilotage via le champ driverId).
      _sendRemoteSpeedChange(state.sim.speed);
    }
  };

  if (_speedSaveThrottleTimer) { _speedSaveThrottlePending = true; return; }
  flush();
  _speedSaveThrottleTimer = setTimeout(() => {
    _speedSaveThrottleTimer = null;
    if (_speedSaveThrottlePending) { _speedSaveThrottlePending = false; flush(); }
  }, SPEED_SAVE_THROTTLE_MS);
}

// Le pilote réécrit tout le document toutes les ~200ms (voir simulationTick) avec sa propre
// valeur de vitesse en mémoire. Il existe donc une fenêtre de course où sa prochaine écriture
// périodique — partie AVANT d'avoir reçu ce changement distant — écrase cette valeur avec son
// ancienne vitesse locale, avant même que le pilote n'ait eu le temps de traiter le snapshot
// entrant : c'était la cause du "je change la vitesse mais elle revient à l'ancienne valeur".
// On réémet donc la demande à quelques reprises sur une courte fenêtre pour garantir qu'elle
// finit par « tenir » une fois que le pilote l'a effectivement intégrée à son propre état.
// _pendingSpeedRequest (utilisé aussi par subscribeSimState) permet d'ignorer les échos
// périmés du pilote tant que notre demande n'est pas confirmée, plutôt que d'afficher
// brièvement l'ancienne valeur en attendant — et sert de condition d'arrêt fiable pour les
// réémissions (state.sim.speed lui-même est justement instable pendant la course).
let _pendingSpeedRequest = null;
let _speedRetryTimers = [];
function _sendRemoteSpeedChange(speed) {
  _speedRetryTimers.forEach(clearTimeout);
  _speedRetryTimers = [];
  _pendingSpeedRequest = speed;
  const send = () => {
    if (!state.pond) return;
    window.db.collection('aquabot_sim').doc(state.pond.id)
      .update({ speed, lastUpdate: Date.now() })
      .catch(e => reportFirestoreError(e, 'speed (commande distante)'));
  };
  send();
  [250, 600, 1200].forEach(delay => {
    _speedRetryTimers.push(setTimeout(() => {
      // Ne réaffirme que si le pilote n'a pas déjà confirmé cette valeur, et que l'utilisateur
      // n'a pas entre-temps redemandé une autre vitesse.
      if (_pendingSpeedRequest === speed) send();
    }, delay));
  });
}

function triggerKMLImport() { document.getElementById('kmlInput').click(); }

function handleKMLFile(input) {
  const file = input.files[0]; if (!file) return;
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const kmlData = parseKML(e.target.result);
      const pond = createPondFromKML(kmlData);
      const idx = state.ponds.findIndex(p => p.name === pond.name);
      if (idx !== -1) state.ponds[idx] = pond; else state.ponds.push(pond);
      savePonds();
      loadPond(pond);
      updatePondsList();
      setActiveTab('dashboard');
    } catch (err) { showToast('Erreur KML : ' + err.message, 'error'); }
    input.value = '';
  };
  reader.readAsText(file);
}

function planRoute() {
  if (!state.pond) return;
  const base = planPath(state.cells);
  if (!base.length) { showToast('Sélectionnez des cases non terminées', 'error'); return; }

  // Double-pass modes repeat the full path a second time
  const totalPasses = passes();
  let path = [...base];
  for (let p = 1; p < totalPasses; p++) path = [...path, ...base];

  state.plannedPath = path;
  const wm = WORK_MODES[params.workMode];
  setText('dashCellsTotal', path.length);
  renderAllPondCanvases();
  if (_satModeDash) _rebuildPathLayerDash();
  // Uniquement si cet appareil pilote réellement — sinon startSimulation() se chargera de
  // revendiquer le pilotage et de diffuser le parcours planifié au moment du démarrage. Un
  // envoi ici depuis une simple vue écraserait tout le document (state.robot suivi, pas la
  // vérité) et pourrait usurper la revendication de pilotage d'un autre appareil.
  if (state.sim.running) saveSimState();
  showToast(
    `Parcours planifié : ${base.length} cases × ${totalPasses} passe(s) × ${effectiveMiniCycles()} cycle(s) — Mode : ${wm?.label}`,
    'success'
  );
}

function setMode(mode) {
  state.view.mode = mode;
  ['btnModeSelect','btnModeSelectMap','btnBathyModeSelect'].forEach(id => { const el = document.getElementById(id); if(el) el.classList.toggle('active', mode==='select'); });
  ['btnModeView','btnModeViewMap','btnBathyModeView'].forEach(id => { const el = document.getElementById(id); if(el) el.classList.toggle('active', mode==='view'); });
  const cur = mode === 'select' ? 'crosshair' : 'grab';
  ['dashPondCanvas','pondCanvas'].forEach(id => { const el = document.getElementById(id); if(el) el.style.cursor = cur; });
  if (_satModeDash) _applyModeToLeafletDash();
  _applyModeToLeafletBathy();
}

// ============================================================
// CANVAS EVENTS (shared for both canvases)
// ============================================================
function initCanvasEvents() {
  const canvases = [
    { id: 'dashPondCanvas', wrapId: 'dashCanvasWrap' },
  ];

  for (const { id, wrapId } of canvases) {
    const canvas = document.getElementById(id);
    const wrap   = document.getElementById(wrapId);
    if (!canvas || !wrap) continue;

    // Resize observer — refit on first valid size, re-render on subsequent resizes.
    // Débouncé : sur mobile, la barre d'adresse de Safari qui se cache/montre pendant
    // le scroll déclenche une rafale de micro-resize — sans ce délai, chaque frame
    // relance un reflow du canvas et le scroll se fait "combattre" en boucle.
    //
    // Le conteneur Leaflet partage ce même wrap : sans invalidateSize() ici, Leaflet garde
    // une taille de conteneur périmée dès que le wrap change de taille (barre d'adresse,
    // rotation, tiroir qui s'ouvre...), et ses calculs de position (marqueurs, zoom) dérivent
    // petit à petit — d'où le robot qui semblait se décaler de l'étang sur le tableau de bord
    // (dont la mise en page bouge beaucoup plus que celle de l'onglet Carte, plein écran).
    let resizeDebounce = null;
    new ResizeObserver(() => {
      clearTimeout(resizeDebounce);
      resizeDebounce = setTimeout(() => {
        const prevW = canvas.width;
        canvas.width  = wrap.clientWidth;
        canvas.height = wrap.clientHeight;
        if (prevW === 0 && state.pond) fitPond();
        else renderPondCanvas(canvas);
        if (_leafletMapDash) _leafletMapDash.invalidateSize();
      }, 120);
    }).observe(wrap);

    // Initial size
    canvas.width  = wrap.clientWidth;
    canvas.height = wrap.clientHeight;

    // Wheel zoom
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      zoomAt(e.deltaY < 0 ? 1.15 : 1/1.15);
    }, { passive: false });

    // Mouse events
    let isPanning = false, lastPanX = 0, lastPanY = 0;

    canvas.addEventListener('mousedown', e => {
      if (!state.pond) return;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;
      const world = screenToWorld(mx, my);

      // Ancre du tuyau : on la saisit en priorité si le clic est dessus
      if (hitTestHoseAnchor(mx, my, 12)) {
        state.hose.dragging = true;
        canvas.style.cursor = 'grabbing';
        return;
      }

      if (state.view.mode === 'view' || e.button === 1) {
        isPanning = true; lastPanX = e.clientX; lastPanY = e.clientY;
        canvas.style.cursor = 'grabbing'; return;
      }

      // Cell selection
      const cell = getCellAt(world.x, world.y);
      if (cell && cell.reachable !== false) {
        state.drag.mode = cell.selected ? 'remove' : 'add';
        cell.selected = !cell.selected;
        renderAllPondCanvases();
      }
      state.drag.active = true;
    });

    canvas.addEventListener('mousemove', e => {
      if (!state.pond) return;
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left, my = e.clientY - rect.top;

      if (state.hose.dragging) {
        const world = screenToWorld(mx, my);
        dragHoseAnchorTo(world.x, world.y);
        return;
      }
      if (isPanning) {
        state.view.offsetX -= (e.clientX - lastPanX) / state.view.scale;
        state.view.offsetY += (e.clientY - lastPanY) / state.view.scale;
        lastPanX = e.clientX; lastPanY = e.clientY;
        renderAllPondCanvases(); return;
      }
      // Hover feedback near the anchor even when not dragging
      if (!isPanning && !state.drag.active) {
        canvas.style.cursor = hitTestHoseAnchor(mx, my, 12) ? 'grab' : (state.view.mode === 'view' ? 'grab' : 'crosshair');
      }
      // Drag select
      if (e.buttons === 1 && state.drag.active && state.view.mode === 'select') {
        const world = screenToWorld(mx, my);
        const cell  = getCellAt(world.x, world.y);
        if (cell && cell.reachable !== false) {
          const newState = state.drag.mode === 'add';
          if (cell.selected !== newState) { cell.selected = newState; renderAllPondCanvases(); }
        }
      }
    });

    canvas.addEventListener('mouseup', () => {
      if (state.hose.dragging) {
        state.hose.dragging = false;
        saveWork();
        updateHoseLengthDisplay();
        canvas.style.cursor = state.view.mode === 'view' ? 'grab' : 'crosshair';
        return;
      }
      if (state.drag.active && state.view.mode === 'select') debouncedSaveSelection();
      isPanning = false; state.drag.active = false;
      canvas.style.cursor = state.view.mode === 'view' ? 'grab' : 'crosshair';
    });

    // Touch events
    let lastTouchDist = 0, touchDragActive = false;
    let lastTouchX = 0, lastTouchY = 0;

    let touchHoseDragActive = false;

    canvas.addEventListener('touchstart', e => {
      if (!state.pond) return;
      if (e.touches.length === 2) {
        lastTouchDist = getTouchDist(e.touches);
        touchDragActive = false;
      } else if (e.touches.length === 1) {
        lastTouchX = e.touches[0].clientX;
        lastTouchY = e.touches[0].clientY;
        const rect = canvas.getBoundingClientRect();
        const mx = lastTouchX - rect.left, my = lastTouchY - rect.top;
        if (hitTestHoseAnchor(mx, my, 20)) {
          touchHoseDragActive = true;
          state.hose.dragging = true;
          return;
        }
        if (state.view.mode === 'select') {
          const world = screenToWorld(mx, my);
          const cell  = getCellAt(world.x, world.y);
          if (cell && cell.reachable !== false) {
            state.drag.mode = cell.selected ? 'remove' : 'add';
            cell.selected = !cell.selected;
            renderAllPondCanvases();
          }
          touchDragActive = true;
        }
      }
    }, { passive: true });

    canvas.addEventListener('touchmove', e => {
      if (!state.pond) return;
      if (touchHoseDragActive && e.touches.length === 1) {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const world = screenToWorld(e.touches[0].clientX - rect.left, e.touches[0].clientY - rect.top);
        dragHoseAnchorTo(world.x, world.y);
        return;
      }
      if (e.touches.length === 2) {
        e.preventDefault();
        const d = getTouchDist(e.touches);
        if (lastTouchDist > 0) zoomAt(d / lastTouchDist);
        lastTouchDist = d;
      } else if (e.touches.length === 1) {
        e.preventDefault();
        const tx = e.touches[0].clientX, ty = e.touches[0].clientY;
        if (state.view.mode === 'view') {
          // Single-finger pan
          state.view.offsetX -= (tx - lastTouchX) / state.view.scale;
          state.view.offsetY += (ty - lastTouchY) / state.view.scale;
          renderAllPondCanvases();
        } else if (touchDragActive) {
          const rect = canvas.getBoundingClientRect();
          const world = screenToWorld(tx - rect.left, ty - rect.top);
          const cell  = getCellAt(world.x, world.y);
          if (cell && cell.reachable !== false) {
            const ns = state.drag.mode === 'add';
            if (cell.selected !== ns) { cell.selected = ns; renderAllPondCanvases(); }
          }
        }
        lastTouchX = tx;
        lastTouchY = ty;
      }
    }, { passive: false });

    canvas.addEventListener('touchend', () => {
      if (touchHoseDragActive) {
        touchHoseDragActive = false;
        state.hose.dragging = false;
        saveWork();
        updateHoseLengthDisplay();
        return;
      }
      if (touchDragActive && state.view.mode === 'select') debouncedSaveSelection();
      touchDragActive = false; lastTouchDist = 0;
    });
  }
}

function getTouchDist(t) {
  return Math.sqrt((t[0].clientX-t[1].clientX)**2 + (t[0].clientY-t[1].clientY)**2);
}

// ============================================================
// PONDS LIST
// ============================================================
function updatePondsList() {
  const container = document.getElementById('pondsList');
  if (!container) return;
  // Reconstruit le HTML complet ET redessine une vignette par étang (boucle sur toutes les
  // cases de CHAQUE étang) — coûteux avec plusieurs étangs et/ou de gros étangs, pour un onglet
  // qui n'est même pas forcément visible. Appelée à chaque snapshot Firestore (ex. pendant un
  // chantier en cours), ce travail perdu et répété causait un ralentissement sensible du
  // navigateur. setActiveTab() rappelle cette fonction en arrivant sur l'onglet Étangs.
  if (state.activeTab !== 'ponds') return;

  if (!state.ponds.length) {
    container.innerHTML = `<div class="pond-empty">
      <svg viewBox="0 0 64 64" fill="none"><circle cx="32" cy="32" r="28" stroke="#475569" stroke-width="2"/><path d="M20 40 Q28 30 32 36 Q36 42 44 28" stroke="#475569" stroke-width="2" fill="none" stroke-linecap="round"/></svg>
      <p>Aucun étang enregistré</p>
      <button class="btn btn-primary" onclick="triggerKMLImport()">Importer un étang KML</button></div>`;
    return;
  }

  container.innerHTML = state.ponds.map(p => {
    const total    = p.cells?.length || 0;
    const done     = p.work?.completedCells?.length || 0;
    const pct      = total > 0 ? Math.round((done/total)*100) : 0;
    const area     = p.area ? (p.area >= 10000 ? (p.area/10000).toFixed(2)+' ha' : p.area.toFixed(0)+' m²') : '—';
    const lastUsed = p.lastUsed ? new Date(p.lastUsed).toLocaleDateString('fr-FR', {day:'2-digit',month:'short',year:'numeric'}) : '—';
    const active   = state.pond?.id === p.id;
    const hasGPS   = isValidOrigin(p.origin);
    const statusClass = done === 0 ? 'pond-status-new' : done >= total ? 'pond-status-done' : 'pond-status-progress';
    const statusLabel = done === 0 ? 'Non commencé' : done >= total ? 'Terminé' : 'En cours';

    // Volumes estimés (méthode/débit courants, mêmes formules que le tableau de bord) et
    // longueur de tuyau nécessaire depuis le point de sortie actuel — pour choisir/
    // comparer un étang sans avoir à le charger d'abord.
    const waterVol   = totalVolumeForCells(total);
    const mudVolM3   = mudVolumeForCells(total);
    const hoseLen    = p.hoseAnchor ? computeRequiredHoseLength(p) : 0;
    const hasDeposit = !!p.depositZone;
    const depositArea = hasDeposit ? polygonArea(p.depositZone.polygon) : 0;

    return `
      <div class="pond-card ${active?'active-pond':''}" onclick="loadPondById('${p.id}')">
        <canvas id="thumb-${p.id}" class="pond-thumb" width="72" height="54"></canvas>
        <div class="pond-info">
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px;flex-wrap:wrap">
            <div class="pond-name" style="margin:0">${p.name}</div>
            <span class="pond-status-badge ${statusClass}">${statusLabel}</span>
            <span class="pond-gps-badge ${hasGPS?'has-gps':''}">
              ${hasGPS ? '📍 GPS' : '📍 Sans GPS'}
            </span>
            <span class="pond-gps-badge ${hasDeposit?'has-gps':''}">
              ${hasDeposit ? `🎯 Zone de dépôt (${Math.round(depositArea)} m²)` : '🎯 Pas de zone de dépôt'}
            </span>
          </div>
          <div class="pond-meta">
            <span class="pond-meta-item">Surface : <strong>${area}</strong></span>
            <span class="pond-meta-item"><strong>${total}</strong> cases</span>
            <span class="pond-meta-item">Eau à pomper : <strong>${formatVolume(waterVol)}</strong></span>
            <span class="pond-meta-item">Vase : <strong>${mudVolM3 >= 1 ? mudVolM3.toFixed(2)+' m³' : Math.round(mudVolM3*1000)+' L'}</strong></span>
            ${hoseLen > 0 ? `<span class="pond-meta-item">Tuyau nécessaire : <strong>${Math.ceil(hoseLen)} m</strong></span>` : ''}
            <span class="pond-meta-item">Modifié : <strong>${lastUsed}</strong></span>
          </div>
          <div class="pond-progress">
            <div class="progress-bar" style="flex:1"><div class="progress-fill" style="width:${pct}%"></div></div>
            <span class="pond-progress-pct">${pct}% — ${done}/${total}</span>
          </div>
        </div>
        <div class="pond-actions">
          <button class="btn btn-primary btn-sm"    onclick="event.stopPropagation();loadPondById('${p.id}')">Charger</button>
          <button class="btn btn-secondary btn-sm"  onclick="event.stopPropagation();startDepositZoneForPond('${p.id}')">🎯 Zone de dépôt</button>
          <button class="btn btn-secondary btn-sm"  onclick="event.stopPropagation();resetWork('${p.id}')">↺ RAZ</button>
          <button class="btn btn-danger btn-sm"     onclick="event.stopPropagation();deletePond('${p.id}')">✕</button>
        </div>
      </div>`;
  }).join('');

  requestAnimationFrame(() => { state.ponds.forEach(drawPondThumb); });
}

// ============================================================
// VUE D'ENSEMBLE DES CHANTIERS — carte dézoomée montrant tous les étangs géolocalisés à la
// fois, colorés par statut, cliquables pour ouvrir le détail. Carte Leaflet indépendante de
// _leafletMapDash (qui gère un seul étang ouvert, avec son polygone/sa grille de cases) — plus
// simple et plus sûr que de réutiliser cette carte déjà complexe pour un usage très différent.
// ============================================================
const OVERVIEW_STATUS_COLORS = { new: '#94a3b8', progress: '#d97706', done: '#16a34a' };

function _pondOverviewStatus(p) {
  const total = p.cells?.length || 0;
  const done = p.work?.completedCells?.length || 0;
  return done === 0 ? 'new' : done >= total ? 'done' : 'progress';
}

let _overviewMap = null;
let _overviewMarkersLayer = null;

function toggleOverviewMap(force) {
  const overlay = document.getElementById('overviewMapOverlay');
  if (!overlay) return;
  const open = force !== undefined ? force : overlay.style.display === 'none';
  overlay.style.display = open ? 'flex' : 'none';
  if (!open) return;
  // La carte Leaflet ne peut pas calculer sa taille tant que son conteneur est display:none —
  // on attend la frame suivante (overlay déjà visible) avant de l'initialiser/redimensionner.
  requestAnimationFrame(() => {
    _initOverviewMapIfNeeded();
    _renderOverviewMapMarkers();
    _overviewMap.invalidateSize();
    _fitOverviewMapBounds();
  });
}

function _initOverviewMapIfNeeded() {
  if (_overviewMap) return;
  _overviewMap = L.map('overviewMapContainer', { zoomControl: true });
  const style = MAP_STYLES[_currentMapStyle];
  L.tileLayer(style.url, { attribution: style.attribution, maxZoom: 19, maxNativeZoom: style.maxNativeZoom }).addTo(_overviewMap);
  if (style.labels) {
    L.tileLayer(style.labels, { attribution: '', maxZoom: 19, maxNativeZoom: style.maxNativeZoom, opacity: 0.65 }).addTo(_overviewMap);
  }
  _overviewMarkersLayer = L.layerGroup().addTo(_overviewMap);
  _overviewMap.setView([46.6, 2.5], 5); // France entière par défaut, tant qu'on n'a pas d'étang géolocalisé
}

function _renderOverviewMapMarkers() {
  if (!_overviewMarkersLayer) return;
  _overviewMarkersLayer.clearLayers();
  const geoPonds = state.ponds.filter(p => isValidOrigin(p.origin));
  document.getElementById('overviewMapEmptyNote').style.display = geoPonds.length ? 'none' : 'block';
  geoPonds.forEach(p => {
    const total = p.cells?.length || 0;
    const done = p.work?.completedCells?.length || 0;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const color = OVERVIEW_STATUS_COLORS[_pondOverviewStatus(p)];
    const marker = L.circleMarker([p.origin.lat, p.origin.lng], {
      radius: 10, color: '#0b1220', weight: 2, fillColor: color, fillOpacity: 0.9,
    }).addTo(_overviewMarkersLayer);
    marker.bindTooltip(`<b>${p.name}</b><br>${total ? pct + '% terminé' : 'Pas encore de cases définies'}`, { direction: 'top', offset: [0, -8] });
    marker.on('click', () => { toggleOverviewMap(false); loadPondById(p.id); });
  });
}

function _fitOverviewMapBounds() {
  const geoPonds = state.ponds.filter(p => isValidOrigin(p.origin));
  if (!geoPonds.length) { _overviewMap.setView([46.6, 2.5], 5); return; }
  if (geoPonds.length === 1) { _overviewMap.setView([geoPonds[0].origin.lat, geoPonds[0].origin.lng], 14); return; }
  _overviewMap.fitBounds(L.latLngBounds(geoPonds.map(p => [p.origin.lat, p.origin.lng])), { padding: [40, 40] });
}

function drawPondThumb(pond) {
  const canvas = document.getElementById(`thumb-${pond.id}`);
  if (!canvas || !pond.polygon) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#0d1424'; ctx.fillRect(0, 0, W, H);
  const { minX, maxX, minY, maxY } = getPondBbox(pond);
  const sc = Math.min((W-10)/(maxX-minX), (H-10)/(maxY-minY));
  const ox = minX - (W/sc - (maxX-minX))/2;
  const oy = minY - (H/sc - (maxY-minY))/2;
  ctx.beginPath();
  for (let i = 0; i < pond.polygon.length; i++) {
    const sx = (pond.polygon[i].x-ox)*sc, sy = (pond.polygon[i].y-oy)*sc;
    i===0 ? ctx.moveTo(sx,sy) : ctx.lineTo(sx,sy);
  }
  ctx.closePath();
  // Draw completed cells
  const cs = params.cellSize * sc;
  if (pond.cells && cs > 1) {
    const completedSet = new Set(pond.work?.completedCells||[]);
    for (let i = 0; i < pond.cells.length; i++) {
      const c = pond.cells[i];
      const sx = (c.cx - cs/(2*sc) - ox)*sc, sy = (c.cy - cs/(2*sc) - oy)*sc;
      ctx.fillStyle = completedSet.has(i) ? 'rgba(16,185,129,0.7)' : 'rgba(14,165,233,0.18)';
      ctx.fillRect(sx, sy, cs, cs);
    }
  }
  ctx.fillStyle = 'rgba(14,165,233,0.12)'; ctx.fill();
  ctx.strokeStyle = '#0ea5e9'; ctx.lineWidth = 1.5; ctx.stroke();
}

function loadPondById(id) {
  const pond = state.ponds.find(p => p.id === id);
  if (pond) { loadPond(pond); setActiveTab('dashboard'); }
}

function deletePond(id) {
  if (!confirm('Supprimer cet étang et tout son historique ?')) return;
  if (USE_CLOUD) {
    window.db.collection('aquabot_ponds').doc(id).delete()
      .catch(err => reportFirestoreError(err, 'Cloud delete error'));
  }
  state.ponds = state.ponds.filter(p => p.id !== id);
  if (state.pond?.id === id) {
    state.pond = null; state.cells = []; state.plannedPath = [];
    document.getElementById('dashCanvasEmptyState').style.display = 'flex';
    setText('currentPondName', 'Aucun étang sélectionné');
    setText('dashPondBadge', 'Aucun étang');
    renderAllPondCanvases();
    renderSelectionHistory();
    updateHoseLengthDisplay();
  }
  if (!USE_CLOUD) savePonds();
  updatePondsList();
  showToast('Étang supprimé');
}

// ============================================================
// POPOVERS DE LA BARRE D'ACTIONS
// État/contrôles, options de carte, mode/vitesse, et les 3 sections Sélection/
// Propulsion/Progression — tous le même mécanisme (repliés par défaut, un seul
// ouvert à la fois), pas de grand tiroir à part pour les sections.
// ============================================================
const DASH_POPOVERS = [
  ['controlPopover',     'btnControlToggle'],
  ['mapOptionsPopover',  'btnMapOptionsToggle'],
  ['selectionPopover',   'btnSectionSelection'],
  ['propulsionPopover',  'btnSectionPropulsion'],
  ['progressionPopover', 'btnSectionProgression'],
];

function toggleDashPopover(popId, force) {
  const pop = document.getElementById(popId);
  if (!pop) return;
  const open = force !== undefined ? force : !pop.classList.contains('open');
  pop.classList.toggle('open', open);
  if (open) {
    for (const [otherId] of DASH_POPOVERS) {
      if (otherId !== popId) document.getElementById(otherId)?.classList.remove('open');
    }
  }
}

function toggleControlPopover(force)     { toggleDashPopover('controlPopover', force); }
function toggleMapOptionsPopover(force)  { toggleDashPopover('mapOptionsPopover', force); }
function toggleSelectionPopover(force)   { toggleDashPopover('selectionPopover', force); }
function togglePropulsionPopover(force)  { toggleDashPopover('propulsionPopover', force); }
function toggleProgressionPopover(force) { toggleDashPopover('progressionPopover', force); }

document.addEventListener('click', e => {
  for (const [popId, btnId] of DASH_POPOVERS) {
    const pop = document.getElementById(popId);
    if (!pop || !pop.classList.contains('open')) continue;
    if (e.target.closest(`#${popId}`) || e.target.closest(`#${btnId}`)) continue;
    pop.classList.remove('open');
  }
});

// ============================================================
// ROBOT 3D — modèle interactif des composants (onglet Robot)
// Même principe que la vue 3D bathymétrie (canevas 2D isométrique, pas de WebGL) mais pour un
// vrai volume 3D fait de pavés droits, pas un maillage de terrain — chaque pièce du robot est
// un ou plusieurs "boxes" cliquables (voir buildRobotBoxes), avec sa propre fiche technique
// (ROBOT_PARTS) : description, caractéristiques, prix indicatif et lien d'achat. Le boîtier
// électronique est un composant composite : "l'ouvrir" (toggleRobotBoxOpen) remplace sa coque
// par ses sous-composants (ESP32, pilotes moteurs, etc.), chacun cliquable individuellement.
// ============================================================

// Fiche technique de chaque pièce — prix et liens vérifiés via recherche web (juillet 2026),
// donnés à titre indicatif (peuvent varier). Les pièces sans lien ("fabrication sur mesure")
// n'ont pas de produit du commerce équivalent identifié avec confiance.
const ROBOT_PARTS = {
  hull: {
    name: 'Flotteurs Rotax (×4)', category: 'Structure',
    desc: "4 flotteurs Rotax rectangulaires formant 2 pontons gauche/droite. Sur un même côté, les flotteurs avant et arrière sont espacés d'environ 38cm (250cm de long au total − 2×106cm) ; les deux pontons gauche/droite sont eux séparés par un couloir central de 92cm, où se trouve l'armature de levage de la pompe. Répartit la flottaison et facilite le transport/l'entretien (un flotteur endommagé se remplace seul).",
    specs: [['Marque', 'Rotax'], ['Dimensions', '106 × 54 × 30 cm (L × l × H)'], ['Quantité', '4'], ['Espace avant/arrière (même côté)', '≈ 38 cm'], ['Couloir central (gauche/droite)', '≈ 92 cm']],
    buyLabel: 'Fabrication sur mesure',
  },
  frame: {
    name: 'Armature complète (tube 3×3cm)', category: 'Structure',
    desc: "Châssis en tube d'acier carré 3×3cm : 4 longerons sur toute la longueur du robot (un le long du bord intérieur et un le long du bord extérieur de chaque ponton, à 45cm puis 101cm de l'axe central), reliés par 4 traverses (aux deux extrémités et 2 au centre, qui encadrent la tour de levage) — rigidifie l'ensemble du robot, pas seulement la zone de la pompe. Une tour verticale à 4 montants, légèrement décalée vers l'arrière entre les 2 traverses centrales, porte le motoréducteur et guide la crémaillère verticale de la pompe (voir « Pompe de relevage ») du fond de l'eau jusqu'à la surface, sans qu'elle ne heurte les flotteurs ni ne se coince, contrairement à un simple câble qui se balancerait librement.",
    specs: [['Matériau', "Tube acier carré 3 × 3 cm"], ['Longerons', '4 (à 45cm et 101cm de l\'axe, de chaque côté)'], ['Traverses', '4 (aux 2 extrémités + 2 encadrant la tour de levage)'], ['Portée', 'Toute la longueur du robot (250cm)'], ['Rôle', 'Rigidité du châssis + guidage vertical de la pompe']],
    buyLabel: 'Fabrication sur mesure',
  },
  mast: {
    name: 'Mât GPS', category: 'Structure',
    desc: "Tube support pour l'antenne GPS, fixé sur l'un des flotteurs (le centre de la plateforme étant occupé par l'armature de la pompe) — la hisse au-dessus de l'eau et des projections.",
    specs: [['Hauteur', '≈ 0,7 m au-dessus du pont'], ['Matériau', 'Aluminium ou inox']],
    buyLabel: 'Fabrication sur mesure',
  },
  gpsheaders: {
    name: 'Headers Arduino (non soudés)', category: 'Navigation',
    desc: "La carte simpleRTK2B (ci-dessous) est livrée sans broches soudées — nécessaire pour accéder physiquement aux broches SDA/SCL/GND/5V_IN. À souder soi-même (ou prendre la variante \"HS\" déjà soudée si disponible sur la page, en remplacement de cet accessoire).",
    specs: [['Contenu', 'Jeu de headers 2,54mm à souder sur la carte GPS']],
    priceLabel: '5 €', priceValue: 5, buyUrl: 'https://www.ardusimple.com/product/simplertk2b-basic-starter-kit-ip65/', buyLabel: 'Arduino Headers Kit (accessoire, même page que le kit GPS) — ArduSimple',
  },
  gps: {
    name: 'Kit GPS RTK (ArduSimple simpleRTK2B + antenne ANN-MB-00)', category: 'Navigation',
    desc: "Kit complet : carte réceptrice ZED-F9P + antenne GNSS double bande (ANN-MB-00, IP67, câble 5m) assortie par le fabricant — fini le casse-tête de compatibilité antenne/adaptateur. Connecteur SMA directement sur la carte (pas de U.FL, pas d'adaptateur nécessaire). Branchement confirmé sur photo constructeur : SDA→GPIO21, SCL→GPIO22, GND et 5V_IN (4,5-5,5V, sur le rail du convertisseur 12V→5V, pas celui de l'ESP32) — SDA/SCL déjà pull-up 3,3V en interne, niveau logique compatible ESP32 direct, voir arduino/aquabot_esp32/config.h.",
    specs: [['Puce', 'u-blox ZED-F9P'], ['Antenne', 'ANN-MB-00 double bande (L1/L2/E5b), IP67, câble 5m, SMA — incluse'], ['Précision', '<1cm avec NTRIP (corrections Centipède)'], ['Interface', 'I2C (SDA/SCL, pull-up 3,3V intégré)'], ['Alimentation', '5V_IN, 4,5-5,5V'], ['Réf.', 'AS-STARTKIT-BASIC-L1L2-NH']],
    priceLabel: '211 €', priceValue: 211, buyUrl: 'https://www.ardusimple.com/product/simplertk2b-basic-starter-kit-ip65/', buyLabel: 'simpleRTK2B Basic Starter Kit — ArduSimple',
  },
  controlbox: {
    name: 'Caisse électrique (batteries + électronique)', category: 'Électronique',
    desc: "Grosse caisse en fer montée sur un support surélevé, à l'extrémité arrière de l'armature centrale, posée EN TRAVERS du robot sur les 2 longerons intérieurs du couloir central, regroupant les batteries et toute l'électronique de pilotage — cliquez sur « Ouvrir la caisse » ci-dessous pour voir chaque composant à l'intérieur.",
    specs: [['Dimensions', '85 × 35 × 35 cm'], ['Position', 'Support surélevé, en travers, extrémité arrière de l\'armature'], ['Protection', 'IP65 / IP67'], ['Contenu', "Batterie, ESP32, 6× pilotes moteurs, relais pompe, capteurs de courant, boussole, routeur 4G, convertisseur 12V→5V, connecteurs étanches"]],
    priceLabel: '≈ 486 € (coffret seul, indicatif)', priceValue: 486, buyUrl: 'https://www.achat-electrique.com/fr/3201-coffret-electrique-en-polyester-etanche-ip66-800x600x300-porte-vitree-avec-auvent-ide.html', buyLabel: 'Coffret polyester étanche IP66, 80×60×30cm — achat-electrique.com',
    composite: true, subParts: ['battery', 'esp32', 'drivers', 'relay', 'currentsensors', 'compass', 'connectivity', 'buckconverter', 'connectors', 'qwiiccables'],
  },
  esp32: {
    name: 'Microcontrôleur ESP32-WROOM-32', category: 'Électronique', parent: 'controlbox',
    desc: "Le cerveau du robot : pilote les 2 propulseurs (différentiel gauche/droite), la pompe et la sonde bathymétrique, lit le GPS et la boussole, et communique avec cette application via WiFi/Firebase.",
    specs: [['CPU', 'Dual-core 240 MHz'], ['WiFi', '802.11 b/g/n'], ['E/S utilisées', 'PWM ×6 (propulseurs), I2C (GPS/boussole), ADC (courant)']],
    priceLabel: '≈ 11 €', priceValue: 11, buyUrl: 'https://www.amazon.fr/Espressif-d%C3%A9veloppement-ESP32-DEVKITC-l%C3%A9valuation-ESP32-WROOM-32D/dp/B07G1867ZX', buyLabel: 'ESP32-DevKitC — Amazon.fr',
  },
  drivers: {
    name: 'Pilotes moteurs BTS7960 (×3)', category: 'Électronique', parent: 'controlbox',
    desc: "Un pont en H par moteur à commander indépendamment en sens et en puissance. Besoin total de 4 canaux (2 propulsion + levage pompe + levage sonde, voir arduino/aquabot_esp32/config.h) : 1 est déjà couvert par le BTS7960 existant sur le levage de la pompe. Une carte rouge (4 sorties, probablement « JZ2404D1 ») câblée à l'origine sur 2 moteurs de portail pourrait couvrir la propulsion, mais ses specs réelles (ampérage) n'ont pas pu être vérifiées (référence introuvable en recherche) — par prudence (coût négligeable face au risque de surchauffe/casse sous la charge réelle des moteurs de bateau), on prend 3 BTS7960 neufs (43A, déjà éprouvés sur cette carte) pour la propulsion + la sonde bathy, et on garde la carte rouge de côté en solution de secours.",
    specs: [['Courant max', '43 A'], ['Commande', 'PWM (RPWM / LPWM)'], ['Déjà en stock', '1 (levage pompe)'], ['À acheter', '3 (propulsion gauche + droite, levage sonde bathy)']],
    priceLabel: '≈ 9 € / pièce → 27 € pour 3', priceValue: 27, buyUrl: 'https://www.amazon.fr/BTS7960B-puissance-conducteur-voiture-intelligente/dp/B00GKF8966', buyLabel: 'BTS7960 43A — Amazon.fr',
  },
  relay: {
    name: 'Relais SSR pompe (230V)', category: 'Électronique', parent: 'controlbox',
    desc: "Commute l'alimentation 230V de la pompe depuis une simple sortie logique de l'ESP32, sans contact mécanique — silencieux et longue durée de vie face aux nombreux cycles marche/arrêt d'un chantier.",
    specs: [['Entrée', '3-32V DC'], ['Sortie', '24-480V AC, 25A']],
    priceLabel: '≈ 10 €', priceValue: 10, buyUrl: 'https://www.amazon.fr/Relais-semi-conducteurs-SSR-25-semi-conducteurs-90-250V-24-480V/dp/B08Z86RQY2', buyLabel: 'Relais SSR-25 — Amazon.fr',
  },
  currentsensors: {
    name: 'Capteurs de courant ACS712 (×2)', category: 'Électronique', parent: 'controlbox',
    desc: "Mesurent le courant du moteur de levage de la pompe et de celui de la sonde bathymétrique pour détecter le fond (pic de courant à l'arrêt mécanique de la descente), sans capteur de position dédié. ⚠ Le modèle 30A (lien ci-dessous) couvre large mais perd en précision si le moteur de levage réel ne tire que 2-5A (cas courant d'un motoréducteur type portail) : à vérifier une fois le moteur choisi — un modèle 20A (ex. Gotronic réf. VMA323) donnerait une lecture plus fine du pic de courant.",
    specs: [['Principe', 'Effet Hall'], ['Sortie', '66 mV/A (modèle 30A) — plus précis en 20A si le courant réel est faible']],
    priceLabel: '≈ 7 € / pièce', priceValue: 14, buyUrl: 'https://www.amazon.fr/Module-capteur-courant-ACS712-30/dp/B0922FCH6L', buyLabel: 'ACS712 30A — Amazon.fr',
  },
  compass: {
    name: 'Boussole électronique (MMC5603)', category: 'Électronique', parent: 'controlbox',
    desc: "Donne le cap du robot à l'arrêt ou à faible vitesse, quand le cap GPS (course over ground) n'est pas fiable. ⚠ Un magnétomètre est sensible au métal : à monter le plus loin possible de l'armature en acier et des moteurs/batterie (idéalement en haut du mât GPS, pas dans la caisse électrique en acier) — sinon le cap lu peut être faux sans que rien ne le signale. Choisi à la place d'un clone GY-273/GY-271 (QMC5883L, marché confus entre puces HMC5883L arrêtée et QMC5883L) pour un module de marque identifiée chez un revendeur français. Firmware déjà à jour (bibliothèque Adafruit_MMC56x3, adresse I2C 0x30) — rien à modifier, commande passée.",
    specs: [['Interface', 'I2C (Qwiic/STEMMA QT — même connecteur que le GPS)'], ['Montage', 'À distance du métal/des moteurs (ex. haut du mât GPS), pas dans la caisse acier']],
    priceLabel: '≈ 8 €', priceValue: 8, buyUrl: 'https://www.gotronic.fr/art-magnetometre-3-axes-mmc5603-ada5579-35829.htm', buyLabel: 'Magnétomètre MMC5603 — Gotronic',
  },
  qwiiccables: {
    name: 'Câble Qwiic/STEMMA QT', category: 'Électronique', parent: 'controlbox',
    desc: "Le GPS (kit ArduSimple) se branche maintenant en fils classiques sur l'ESP32, pas en Qwiic — seule la boussole garde un connecteur Qwiic/STEMMA QT. Un seul câble « Qwiic vers fils volants » suffit donc pour la relier au même bus I2C partagé (GPIO21/22) que le GPS. Le 2ème câble envisagé plus tôt (chaînage Qwiic-Qwiic GPS→boussole) n'a plus d'utilité depuis le changement de carte GPS.",
    specs: [['Câble (ESP32↔boussole)', 'Qwiic/STEMMA QT → fils volants femelles (QW-4CF) — 2,10 € — réf. Gotronic 49154']],
    priceLabel: '≈ 2,10 €', priceValue: 2, buyUrl: 'https://www.gotronic.fr/art-cordon-qwiic-stemma-qt-qw-4cf-31377.htm', buyLabel: 'Câble Qwiic → fils volants — Gotronic',
  },
  connectivity: {
    name: 'Routeur 4G (NTRIP + liaison app)', category: 'Électronique', parent: 'controlbox',
    desc: "Fournit le WiFi auquel l'ESP32 se connecte (voir config.h, « WiFi hotspot 4G ») pour recevoir les corrections RTK (NTRIP/Centipède) et dialoguer avec cette application via Firebase — sans lui, pas de connexion internet au bord de l'étang. Composant manquant dans les versions précédentes de cette liste (on supposait un téléphone en point d'accès, pas toujours pratique en continu).",
    specs: [['Alternative gratuite', 'Point d\'accès WiFi d\'un smartphone (fonctionne, mais monopolise le téléphone + sa batterie)'], ['Carte SIM', 'Data uniquement, forfait séparé non inclus dans ce prix'], ['⚠ Ancien choix (M7350)', 'En rupture de stock chez LDLC et modèle 2015 — remplacé par le M7005, plus récent (WiFi 6) et moins cher']],
    priceLabel: '≈ 40 €', priceValue: 40, buyUrl: 'https://www.amazon.fr/dp/B0GP336GYL', buyLabel: 'TP-Link M7005 4G (WiFi 6) — Amazon',
  },
  buckconverter: {
    name: 'Convertisseur 12V → 5V/3.3V', category: 'Électronique', parent: 'controlbox',
    desc: "Alimente l'ESP32 et les petits périphériques I2C (GPS, boussole, écran OLED) depuis la batterie 12V du robot — ces composants ne supportent pas 12V directement. Visible sur les photos de la carte actuelle (module rouge à bobine torique + 2 potentiomètres de réglage tension/courant) mais jamais compté dans les versions précédentes de cette liste.",
    specs: [['Entrée', '12V (batterie robot)'], ['Sortie', '5V/3.3V réglable'], ['Type', 'LM2596 à découpage, avec afficheur']],
    priceLabel: '≈ 8 €', priceValue: 8, buyUrl: 'https://www.audiophonics.fr/fr/regulateurs-de-tension/regulateur-de-tension-type-lm2596-dc-dc-avec-afficheur-et-sortie-usb-p-9474.html', buyLabel: 'Régulateur LM2596 avec afficheur — Audiophonics',
  },
  connectors: {
    name: 'Connecteurs étanches DB9 (×3) + câbles', category: 'Électronique', parent: 'controlbox',
    desc: "Passages étanches entre la caisse électrique et les câbles extérieurs (moteurs, capteurs) — vus sur la carte actuelle (3 connecteurs en façade, dont un étiqueté « POMPE »), jamais comptés dans les versions précédentes de cette liste. Permettent de débrancher la caisse du reste du robot sans dessouder.",
    specs: [['Type', 'Sub-D 9 broches (DB9), étanche IP67/68'], ['Quantité', '3 paires (mâle + femelle, panneau + câble)']],
    priceLabel: '≈ 15-25 €/paire → 45-75 € pour 3 (à confirmer)', priceValue: 60, buyLabel: 'Pas de lien précis vérifié — chercher « connecteur Sub-D étanche 9 voies » (gammes Amphenol SDB ou RS PRO GTC) sur fr.rs-online.com',
  },
  battery: {
    name: 'Batterie 12V (décharge lente)', category: 'Alimentation', parent: 'controlbox',
    desc: "Alimente l'électronique et les 2 propulseurs. La pompe (230V, 1800W) est alimentée séparément — voir l'onglet Énergie pour le dimensionnement complet, elle domine largement le bilan électrique du robot.",
    specs: [['Tension', '12V'], ['Capacité', '100 Ah'], ['Type', 'Gel / décharge lente']],
    priceLabel: '≈ 259 €', priceValue: 259, buyUrl: 'https://www.amazon.fr/Batterie-100ah-12v-d%C3%A9charge-Lente-ULTIMATRON/dp/B08QV9FRSB', buyLabel: 'Batterie Gel 100Ah — Amazon.fr',
  },
  batterycharger: {
    name: 'Chargeur batterie 12V', category: 'Alimentation',
    desc: "Recharge la batterie 12V entre deux chantiers (à la maison ou dans un véhicule, pas embarqué sur le robot) — composant absent de toutes les versions précédentes de cette liste (seule la batterie elle-même était prévue, pas de quoi la recharger).",
    specs: [['Compatible', 'Plomb-Acide / Gel / LiFePO4'], ['Courant de charge', '3,8 A — recharge une 100Ah en ≈ 24-26h ; pour un tour plus rapide entre deux chantiers le même jour, préférer un modèle 10A+']],
    priceLabel: '≈ 43 €', priceValue: 43, buyUrl: 'https://www.gotronic.fr/art-chargeur-de-batterie-ac38-26913.htm', buyLabel: 'Chargeur de batterie AC38 — Gotronic',
  },
  thrusters: {
    name: 'Moteurs électriques (×2)', category: 'Propulsion',
    desc: "2 moteurs électriques de barque Orangemarine 35 lbs 12V (déjà achetés), fixés par leur pince sur une planche verticale, barre bloquée bien droite. L'ESP32 les commande directement via les ponts en H (le sélecteur 5 vitesses de la poignée est contourné). Leur position et leur sens de poussée se règlent ci-dessous : le robot en déduit lui-même comment se déplacer (pivoter puis avancer, ou aller directement dans les 4 directions).",
    specs: [['Modèle', 'Orangemarine 35 lbs, 12V, 5 vitesses AV / 2 AR (sélecteur contourné)'], ['Courant estimé', '≈ 35 A à fond par moteur (déduit de l\'autonomie annoncée, à mesurer)'], ['Commande', 'Pont en H BTS7960 (×2) — puissance limitée par défaut à 60 %'], ['Protection', 'Fusible ≈ 40 A par moteur, câble 6 mm²']],
    priceLabel: 'Déjà achetés', priceValue: 0, buyLabel: 'Moteurs déjà en stock',
  },
  liftmotor: {
    name: 'Motoréducteur de levage (×2)', category: 'Curage',
    desc: "Le moteur lui-même (pas son pilote BTS7960, déjà compté séparément) qui entraîne le pignon de chaque crémaillère — un pour la pompe, un pour la sonde bathymétrique. Composant resté entièrement absent des versions précédentes de cette liste : seule l'électronique qui le PILOTE (BTS7960, capteur de courant) était comptée, jamais le moteur physique. Modèle JGY-370 (12V, 10 tr/min, vis sans fin autobloquante) trouvé sur ManoMano — ⚠ lien non vérifiable automatiquement (le site bloque les requêtes automatisées), à contrôler toi-même avant d'acheter.",
    specs: [['Type', 'Motoréducteur JGY-370, 12V, 10 tr/min, vis sans fin autobloquante'], ['Couple', 'À confirmer selon le poids pompe + crémaillère (non calculé ici)'], ['Quantité', '2 (un par mécanisme : pompe, sonde)']],
    priceLabel: '≈ 10-15 €/pièce → 20-30 € pour 2 (à confirmer)', priceValue: 25, buyUrl: 'https://www.manomano.fr/p/jgy-370-worm-gear-reducer-motor-m8-screw-low-speed-motor-self-locking-motor-motor-shaft-length-33mm-can-be-sold-with-1010210153211-dc12v-10rpm-235052501', buyLabel: 'Motoréducteur JGY-370 12V 10RPM — ManoMano (⚠ à vérifier toi-même)',
  },
  pump: {
    name: 'Pompe de relevage', category: 'Curage',
    desc: "Pompe submersible cylindrique en inox, avec poignée de transport et cage de protection en acier autour de la crépine (comme sur la pompe réelle), fixée tout en bas d'une crémaillère verticale dentée entraînée par le motoréducteur de levage (voir « Motoréducteur de levage »), monté en haut de la tour de levage (voir « Armature complète ») — fait descendre la pompe dans la vase (jusqu'à 61cm sous l'eau) puis la remonter jusqu'au-dessus du pont (91cm), guidée sans à-coups. Position de repos (hors cycle de pompage) au niveau du pont. Détection du fond par pic de courant (voir config.h). ⚠ 500 L/min (30 m³/h) est très élevé pour 1800W — les pompes grand public de cette puissance plafonnent plutôt vers 12-15 m³/h (≈ 200-250 L/min) ; valeur corrigée ci-dessous, et une pompe PRO capable de solides à 1800W coûte probablement plus que les 180€ indicatifs (comparables grand public trouvés entre 70€/1100W et 130€/1300W).",
    specs: [['Puissance pompe', '1800 W'], ['Alimentation pompe', '230V AC — PAS la batterie 12V du robot, voir « Alimentation pompe (230V) »'], ['Débit (corrigé)', '≈ 200-250 L/min réaliste pour 1800W (500 L/min initial trop optimiste)'], ['Course', '91cm au-dessus du pont → 61cm sous l\'eau'], ['Position de repos', 'Niveau du pont'], ['Protection', 'Cage acier autour de la crépine']],
    priceLabel: '≈ 180-350 € selon capacité réelle à gérer les solides (indicatif)', priceValue: 250, buyUrl: 'https://www.vevor.fr/pompes-a-eau-c_11090', buyLabel: 'Pompes eaux chargées — VEVOR (catalogue, pas un modèle précis)',
  },
  pumppower: {
    name: 'Alimentation pompe (230V)', category: 'Alimentation',
    desc: "La pompe (1800W/230V) n'est PAS alimentée par la batterie 12V du robot — composant entièrement absent des versions précédentes de cette liste. Deux options selon le site : si une prise secteur est disponible à proximité de la berge (ex. bloc sanitaire d'un camping), une rallonge étanche suffit et c'est la solution la moins chère ; sinon il faut un groupe électrogène (ou un onduleur + batterie dédiée, plus lourd et plus cher) capable d'encaisser le pic de démarrage du moteur de pompe, pas seulement son régime nominal.",
    specs: [['Option 1 (secteur à proximité)', 'Rallonge étanche IP44 extérieure, 25m, câble H07RN-F'], ['Option 2 (pas de secteur)', 'Groupe électrogène ≥ 2,5-3 kW (pic démarrage pompe), indicatif 300-600 €, à dimensionner selon le modèle de pompe retenu']],
    priceLabel: '≈ 109 € (rallonge, si secteur dispo) — sinon 300-600 € (groupe électrogène)', priceValue: 109, buyUrl: 'https://www.auchan.fr/brennenstuhl-rallonge-electrique-brennenstuhl-garant-ip44-25m-exterieure/pr-9cc17679-af03-44dc-8108-7fb630c53ccb', buyLabel: 'Rallonge étanche IP44 25m Brennenstuhl — Auchan.fr',
  },
  mixer: {
    name: 'Malaxeur électrique (230V)', category: 'Curage',
    desc: "Placé en entrée de pompe pour remettre la vase en suspension avant aspiration — composant entièrement absent des versions précédentes de cette liste. Alimenté par une sortie 230V déjà prévue sur la caisse électrique (relais dédié, distinct de celui de la pompe) — ne tourne que pendant le pompage proprement dit (robot au fond), à l'arrêt dès que le robot remonte, même entre deux mini-cycles, pour qu'il ne chauffe pas à vide (voir arduino/aquabot_esp32.ino, mixerOn()/mixerOff()).",
    specs: [['Alimentation', '230V, relais dédié (distinct de la pompe)'], ['Commande', 'Automatique — actif uniquement pendant le pompage']],
    priceLabel: '≈ 90 €', priceValue: 90, buyUrl: 'https://www.auchan.fr/powerplus-melangeur-malaxeur-1200w-peinture-enduit/pr-8cbcd234-b11d-4bc2-a259-9d3a4f48d050', buyLabel: 'POWERPLUS Mélangeur malaxeur 1200W — Auchan.fr',
  },
  hose: {
    name: 'Tuyau de refoulement (plat toile)', category: 'Curage',
    desc: "Tuyau plat en toile (type tuyau incendie, comme sur la pompe réelle), enroulable pour le stockage — achemine la vase pompée jusqu'à la zone de dépôt définie sur la berge (voir onglet Étangs), posé au sol, sans flotter.",
    specs: [['Type', 'Tuyau plat toile (layflat)'], ['Diamètre', '≈ Ø32-40 mm']],
    priceLabel: '≈ 98 € (5m avec raccords, indicatif)', priceValue: 98, buyUrl: 'https://www.pompes-h2o.com/fr/flexibles-incendie-plat/3878-kit-tuyau-incendie-guillemin-dn40.html', buyLabel: 'Tuyau plat incendie DN40 + raccords — pompes-h2o.com',
  },
  bathyprobe: {
    name: 'Sonde bathymétrique', category: 'Curage',
    desc: "Plaque en bout de tige, sur sa propre crémaillère verticale, entraînée par le 2ème motoréducteur de levage (voir « Motoréducteur de levage »), monté juste à côté de celui de la pompe en haut de la tour de levage : sa crémaillère descend juste à côté de celle de la pompe, sans la gêner, pour sonder au plus près de là où la pompe passe. Relève la profondeur d'eau et de vase case par case, indépendamment du cycle de pompage. La plaque elle-même reste sur mesure ; le motoréducteur qui l'actionne est compté séparément (voir « Motoréducteur de levage »), partagé en budget avec celui de la pompe.",
    specs: [['Détection', 'Pic de courant (interface eau/vase, puis fond dur)'], ['Plaque', '10×10 cm — fabrication sur mesure']],
    buyLabel: 'Fabrication sur mesure',
  },
};

const ROBOT_CORNER_SIGNS = [
  [-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1],
  [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1],
];
const ROBOT_BOX_FACES = [
  { normal: [1, 0, 0],  corners: [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]] },
  { normal: [-1, 0, 0], corners: [[-1, 1, -1], [-1, -1, -1], [-1, -1, 1], [-1, 1, 1]] },
  { normal: [0, 1, 0],  corners: [[1, 1, -1], [-1, 1, -1], [-1, 1, 1], [1, 1, 1]] },
  { normal: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
  { normal: [0, 0, 1],  corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { normal: [0, 0, -1], corners: [[-1, 1, -1], [1, 1, -1], [1, -1, -1], [-1, -1, -1]] },
];

// Repère robot : x = droite, y = avant, z = haut, origine au niveau du pont/ligne de flottaison
// — même formule de projection (rotation d'azimut puis inclinaison) que bathyMeshProjectXY,
// mais pour un point 3D quelconque (pas un relief à une seule valeur par colonne/ligne).
function robotProject(x, y, z, thetaRad, tiltRad) {
  const rx = x * Math.cos(thetaRad) - y * Math.sin(thetaRad);
  const ry = x * Math.sin(thetaRad) + y * Math.cos(thetaRad);
  return {
    x: rx,
    y: ry * Math.sin(tiltRad) - z * Math.cos(tiltRad),
    depth: ry * Math.cos(tiltRad) + z * Math.sin(tiltRad),
  };
}

// Géométrie de chaque pièce (mètres, approximative — modèle schématique cliquable, pas un CAO
// fidèle au trait près) d'après la photo fournie par le client (plateforme à flotteurs
// modulaires, mât central GPS/électronique, propulseur(s) immergé(s)) et le câblage réel
// (arduino/aquabot_esp32/config.h : 2 propulseurs différentiel gauche/droite, pompe 1800W/220V,
// sonde bathymétrique).
function buildRobotBoxes(boxOpen) {
  const boxes = [];
  const push = (cx, cy, cz, hx, hy, hz, color, partId) => boxes.push({ cx, cy, cz, hx, hy, hz, color, partId });

  // 4 flotteurs Rotax rectangulaires (106 × 54 × 30 cm), formant 2 pontons GAUCHE/DROITE — leur
  // longueur (106cm) suit la LONGUEUR du robot, leur largeur (54cm) sa LARGEUR. Deux espaces
  // mesurés par le client (250cm de long, 106cm par flotteur) :
  //  - entre les 2 flotteurs d'un MÊME côté (avant/arrière) : 250 - 106×2 = 38cm
  //  - entre les 2 pontons GAUCHE/DROITE (couloir central, où passe l'armature) : 92cm
  const fHalfX = 0.27, fHalfY = 0.53, fHalfZ = 0.15; // 106×54×30 cm
  const sameSideGap = 0.38, corridorW = 0.92;
  const fCenterX = fHalfX + corridorW / 2;
  const fCenterY = fHalfY + sameSideGap / 2;
  const floatPos = [[fCenterX, fCenterY], [-fCenterX, fCenterY], [fCenterX, -fCenterY], [-fCenterX, -fCenterY]];
  for (const [fx, fy] of floatPos) push(fx, fy, -0.05, fHalfX, fHalfY, fHalfZ, '#1e293b', 'hull');

  // Armature COMPLÈTE en tube d'acier carré 3×3cm — mesures précises fournies par le client :
  // 4 longerons sur toute la longueur du robot, à 45cm et 101cm de l'axe central de chaque côté
  // (le long des bords intérieur/extérieur des 2 pontons), reliés par 4 traverses (aux deux
  // bouts du robot + 2 au centre qui encadrent la tour de levage) — ossature qui rigidifie
  // l'ensemble, dans laquelle vient s'insérer la tour de levage de la pompe (voir plus bas).
  const tubeT = 0.015; // 3×3 cm
  const robotHalfY = fCenterY + fHalfY; // bout avant/arrière des flotteurs (≈1.25m = 125cm)
  for (const rx of [0.45, 1.01, -0.45, -1.01]) {
    push(rx, 0, 0, tubeT, robotHalfY, tubeT, '#64748b', 'frame');
  }
  for (const ty of [-1.26, -0.44, -0.09, 1.25]) {
    push(0, ty, 0, 1.01, tubeT, tubeT, '#64748b', 'frame');
  }

  // Tour de levage de la pompe : mât à 4 montants (relief complet, pas une simple échelle plate)
  // logé entre les 2 traverses centrales (-44cm/-9cm), donc légèrement décalée vers l'arrière —
  // du fond de l'eau (61cm sous le pont) jusqu'au-dessus du pont (91cm) — porte en haut le
  // motoréducteur + pignon qui entraîne la crémaillère verticale au bout de laquelle la pompe est
  // fixée, la guidant sans qu'elle ne heurte les flotteurs ni ne se coince, contrairement à un
  // simple câble qui se balancerait.
  const towerHalf = 0.11; // ≈22cm de côté
  const towerCy = -0.265; // centre entre les traverses -44cm et -9cm
  const armZTop = 0.91, armZBot = -0.61;
  const armCz = (armZTop + armZBot) / 2, armHz = (armZTop - armZBot) / 2;
  for (const [px2, py2] of [[towerHalf, towerCy - towerHalf], [-towerHalf, towerCy - towerHalf], [towerHalf, towerCy + towerHalf], [-towerHalf, towerCy + towerHalf]]) {
    push(px2, py2, armCz, tubeT, tubeT, armHz, '#64748b', 'frame');
  }
  for (const z of [0.68, 0.34, 0, -0.34]) { // traverses de la tour, sur les 4 faces (relief complet)
    push(0, towerCy - towerHalf, z, towerHalf, tubeT, tubeT, '#64748b', 'frame');
    push(0, towerCy + towerHalf, z, towerHalf, tubeT, tubeT, '#64748b', 'frame');
    push(towerHalf, towerCy, z, tubeT, towerHalf, tubeT, '#64748b', 'frame');
    push(-towerHalf, towerCy, z, tubeT, towerHalf, tubeT, '#64748b', 'frame');
  }

  // Mécanisme de levage de la pompe : motoréducteur type moteur de portail (photo réelle) — gros
  // boîtier gris, petit compartiment supérieur (couvercle vissé) et plaque de fixation à la base
  // — monté en haut de la tour, avec son pignon denté visible sur le flanc.
  const motorCx = 0.02, motorBaseZ = armZTop + 0.03;
  push(motorCx, towerCy, motorBaseZ + 0.045, 0.048, 0.045, 0.045, '#6b7280', 'pump'); // boîtier principal
  push(motorCx - 0.018, towerCy - 0.018, motorBaseZ + 0.10, 0.02, 0.018, 0.018, '#6b7280', 'pump'); // compartiment supérieur
  push(motorCx - 0.018, towerCy - 0.018, motorBaseZ + 0.122, 0.004, 0.004, 0.006, '#374151', 'pump'); // vis du couvercle
  push(motorCx, towerCy, motorBaseZ - 0.006, 0.07, 0.06, 0.006, '#4b5563', 'pump'); // plaque de fixation

  // Crémaillère verticale (pleine course, 91cm → -61cm), fixée à la pompe tout en bas — SES DENTS
  // (petits plots sur le flanc, sur toute la hauteur) passent par le pignon du motoréducteur, qui
  // l'entraîne pour faire monter/descendre la pompe.
  const rackX = 0.016;
  push(0, towerCy, armCz, rackX, rackX, armHz, '#94a3b8', 'pump'); // corps de la crémaillère
  const rackToothCount = 16;
  for (let i = 0; i < rackToothCount; i++) {
    const tz = armZBot + (i + 0.5) * (armZTop - armZBot) / rackToothCount;
    push(rackX + 0.006, towerCy, tz, 0.006, 0.012, 0.012, '#cbd5e1', 'pump'); // dent
  }

  // Pignon denté du motoréducteur, sur le flanc, engrenant la crémaillère juste en dessous du
  // boîtier — le corps du pignon est dans le plan X/Z (comme la crémaillère, verticale), pour
  // qu'ils s'engrènent visuellement l'un dans l'autre.
  const gearCx = 0.05, gearCz = armZTop - 0.01, gearR = 0.03, gearThick = 0.011;
  push(gearCx, towerCy, gearCz, gearR * 0.4, gearThick, gearR * 0.4, '#8aa63c', 'pump'); // moyeu central
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    push(gearCx + Math.cos(a) * gearR, towerCy, gearCz + Math.sin(a) * gearR, 0.009, gearThick, 0.009, '#a3c94f', 'pump'); // dent du pignon
  }
  push(gearCx, towerCy - gearThick - 0.006, gearCz, 0.005, 0.006, 0.005, '#374151', 'pump'); // axe du pignon
  // Pompe submersible cylindrique en inox (photo réelle), en position de repos (niveau du pont,
  // z=0) — plus trapue qu'une simple boîte pour se rapprocher d'un corps de pompe.
  push(0, towerCy, 0, 0.07, 0.07, 0.14, '#c4c9d1', 'pump'); // corps de pompe (inox)
  // Cage de protection en acier autour de la crépine (photo réelle), sous le corps de pompe.
  for (const [cx, cy] of [[0.07, towerCy + 0.07], [-0.07, towerCy + 0.07], [0.07, towerCy - 0.07], [-0.07, towerCy - 0.07]]) {
    push(cx, cy, -0.18, 0.01, 0.01, 0.09, '#8a8f98', 'pump');
  }
  push(0.1, towerCy + 0.02, 0.12, 0.05, 0.012, 0.012, '#8a7a52', 'hose'); // amorce de tuyau plat toile (refoulement)

  // Mât GPS — sur l'un des flotteurs (le centre étant occupé par l'armature)
  const [mx, my] = floatPos[0];
  push(mx, my, 0.35, 0.018, 0.018, 0.35, '#94a3b8', 'mast');
  push(mx, my, 0.74, 0.05, 0.05, 0.02, '#e2e8f0', 'gps');
  push(mx, my, 0.80, 0.006, 0.006, 0.04, '#cbd5e1', 'gps');

  // Grosse caisse en fer (85×35×35 cm), montée sur un support surélevé à l'extrémité arrière de
  // l'armature (photo réelle), au-dessus du couloir central — sa plus grande dimension (85cm)
  // posée en TRAVERS du robot (dans le sens de la largeur), calée sur les 2 longerons intérieurs
  // du couloir (90cm d'écart). Coque fermée, OU PCB + batterie + sous-composants une fois
  // "ouverte".
  const bhx = 0.425, bhy = 0.175, bhz = 0.175; // 85 × 35 × 35 cm
  const bracketH = 0.10; // hauteur du support surélevé, entre l'armature et le fond de la caisse
  const bx0 = 0, by0 = -1.26 + bhy; // centrée dans le couloir, bord arrière affleurant la traverse arrière
  const bz = bracketH + bhz;
  for (const [lx, ly] of [[bhx * 0.7, by0 - bhy * 0.8], [-bhx * 0.7, by0 - bhy * 0.8], [bhx * 0.7, by0 + bhy * 0.8], [-bhx * 0.7, by0 + bhy * 0.8]]) {
    push(lx, ly, bracketH / 2, 0.01, 0.01, bracketH / 2, '#475569', 'controlbox'); // pieds du support
  }
  if (!boxOpen) {
    push(bx0, by0, bz, bhx, bhy, bhz, '#3f4a5a', 'controlbox');
  } else {
    push(bx0, by0, bz - bhz * 0.8, bhx, bhy, bhz * 0.1, '#166534', 'controlbox'); // PCB
    push(bx0 - bhx * 0.55, by0 - bhy * 0.5, bz - bhz * 0.45, 0.05, 0.035, 0.028, '#1e293b', 'battery');
    push(bx0 + bhx * 0.15, by0 - bhy * 0.55, bz - bhz * 0.5, 0.022, 0.022, 0.012, '#0f172a', 'esp32');
    push(bx0 + bhx * 0.55, by0 - bhy * 0.15, bz - bhz * 0.5, 0.025, 0.016, 0.01,  '#1d4ed8', 'drivers');
    push(bx0 + bhx * 0.55, by0 + bhy * 0.3,  bz - bhz * 0.5, 0.02,  0.014, 0.01,  '#b91c1c', 'relay');
    push(bx0 + bhx * 0.15, by0 + bhy * 0.55, bz - bhz * 0.5, 0.014, 0.011, 0.008, '#a16207', 'currentsensors');
    push(bx0 - bhx * 0.2, by0 + bhy * 0.55,  bz - bhz * 0.5, 0.011, 0.011, 0.006, '#7c3aed', 'compass');
  }

  // 2 propulseurs façon "torpille" (photo réelle : corps profilé noir, arbre de fixation
  // vertical, safran sous le nez, hélice 3 pales) — montés à l'arrière (poupe), un par ponton,
  // pilotage différentiel gauche/droite (v1 du robot, plus de montage en X à 4 propulseurs, voir
  // controlThrusters() dans le firmware et "Propulsion différentielle").
  // Position et sens de poussée de chaque moteur : ceux réglés par l'utilisateur (voir
  // getMotorLayout / renderMotorLayoutPanel) — le corps du moteur s'étend à l'opposé de sa
  // poussée (hélice derrière). Dessin limité aux 4 directions principales (boxes alignées).
  const thrusterMounts = getMotorLayout().map((m, idx) => {
    const a = ((Math.round(m.angle / 90) * 90) % 360 + 360) % 360;
    return { x: m.x, y: m.y, axis: (a === 0 || a === 180) ? 'y' : 'x', sign: (a === 0 || a === 90) ? -1 : 1, idx };
  });
  for (const { x: mx, y: my, axis, sign, idx } of thrusterMounts) {
    // Moteur sélectionné dans le panneau de réglage : surligné en ambre
    const hl = state.robotView.selectedMotor === idx && state.robotView.selectedPart === 'thrusters';
    const bodyColor = hl ? '#d97706' : '#0b0f19';
    const place = (u, v, z, hu, hv, hz, color) => {
      if (axis === 'y') push(mx + v, my + sign * u, z, hv, hu, hz, color, 'thrusters');
      else push(mx + sign * u, my + v, z, hu, hv, hz, color, 'thrusters');
    };
    // Moteur électrique de barque (Orangemarine 35 lbs) : tête de commande + barre au-dessus du
    // pont, tube vertical, moteur immergé (≈ 28 cm × Ø10 cm) et hélice Ø ≈ 23 cm derrière lui.
    const shaftTopZ = 0.32, shaftBotZ = -0.45;
    push(mx, my, (shaftTopZ + shaftBotZ) / 2, 0.014, 0.014, (shaftTopZ - shaftBotZ) / 2, '#111827', 'thrusters'); // tube
    push(mx, my, shaftTopZ + 0.05, 0.07, 0.07, 0.05, bodyColor, 'thrusters');                                    // tête de commande
    place(0.16, 0, shaftTopZ + 0.05, 0.12, 0.012, 0.012, '#374151');                                               // barre (bloquée droite)
    place(0.10, 0, shaftTopZ - 0.12, 0.10, 0.02, 0.01, '#4b5563');                                                  // pince de fixation
    const bz = shaftBotZ;
    place(0.02, 0, bz, 0.03, 0.04, 0.04, bodyColor);   // nez
    place(0.12, 0, bz, 0.08, 0.05, 0.05, bodyColor);   // corps du moteur
    place(0.22, 0, bz, 0.02, 0.04, 0.04, bodyColor);   // culot
    place(0.10, 0, bz - 0.08, 0.04, 0.006, 0.03, bodyColor); // aileron sous le moteur
    const propU = 0.27;
    place(propU, 0, bz, 0.015, 0.02, 0.02, '#111827'); // moyeu de l'hélice
    for (const [dv, dz] of [[0, 0.07], [0.06, -0.035], [-0.06, -0.035]]) {
      place(propU + 0.008, dv, bz + dz, 0.008, 0.035, 0.035, '#111827'); // pale
    }
  }

  // Sonde bathymétrique — même mécanisme que la pompe (motoréducteur + pignon + crémaillère
  // verticale), avec un second motoréducteur monté juste à côté de celui de la pompe, en haut de
  // la même tour : sa crémaillère descend juste à côté de celle de la pompe (décalée de
  // probeDX), sans la gêner, pour sonder au plus près de là où la pompe passe. Porte la sonde
  // (tube + plaque) tout en bas, à la place du corps de pompe.
  const probeDX = -0.14; // décalage vs la crémaillère de la pompe (x=0), à l'écart du pignon (x≈0.05) et des montants de la tour (x=±0.11)
  push(probeDX - 0.02, towerCy, motorBaseZ + 0.045, 0.048, 0.045, 0.045, '#6b7280', 'bathyprobe'); // boîtier principal
  push(probeDX - 0.02 + 0.018, towerCy - 0.018, motorBaseZ + 0.10, 0.02, 0.018, 0.018, '#6b7280', 'bathyprobe'); // compartiment supérieur
  push(probeDX - 0.02 + 0.018, towerCy - 0.018, motorBaseZ + 0.122, 0.004, 0.004, 0.006, '#374151', 'bathyprobe'); // vis du couvercle
  push(probeDX - 0.02, towerCy, motorBaseZ - 0.006, 0.07, 0.06, 0.006, '#4b5563', 'bathyprobe'); // plaque de fixation

  push(probeDX, towerCy, armCz, rackX, rackX, armHz, '#94a3b8', 'bathyprobe'); // corps de la crémaillère
  for (let i = 0; i < rackToothCount; i++) {
    const tz = armZBot + (i + 0.5) * (armZTop - armZBot) / rackToothCount;
    push(probeDX - 0.006, towerCy, tz, 0.006, 0.012, 0.012, '#cbd5e1', 'bathyprobe'); // dent (côté opposé à la pompe)
  }
  const probeGearCx = probeDX - 0.05, probeGearCz = armZTop - 0.01;
  push(probeGearCx, towerCy, probeGearCz, gearR * 0.4, gearThick, gearR * 0.4, '#8aa63c', 'bathyprobe'); // moyeu central
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    push(probeGearCx + Math.cos(a) * gearR, towerCy, probeGearCz + Math.sin(a) * gearR, 0.009, gearThick, 0.009, '#a3c94f', 'bathyprobe'); // dent du pignon
  }
  push(probeGearCx, towerCy - gearThick - 0.006, probeGearCz, 0.005, 0.006, 0.005, '#374151', 'bathyprobe'); // axe du pignon

  // Sonde (tube + plaque), fixée tout en bas de cette crémaillère comme la pompe l'est à la
  // sienne — position de repos au niveau du pont.
  push(probeDX, towerCy, -0.08, 0.014, 0.014, 0.08, '#78716c', 'bathyprobe'); // tube
  push(probeDX, towerCy, -0.17, 0.05, 0.05, 0.007, '#a8a29e', 'bathyprobe'); // plaque

  // Mode édition (voir "ROBOT ÉDITION" plus bas) : décalage/échelle de groupe appliqués aux
  // pièces existantes (rigide — déplace/redimensionne toutes les boxes d'une même pièce ensemble,
  // autour du centre de leur boîte englobante), puis pièces personnalisées ajoutées par
  // l'utilisateur.
  const edits = state.robotEdits || { overrides: {}, custom: [] };
  for (const [partId, ov] of Object.entries(edits.overrides)) {
    if (partId === 'thrusters') continue; // placés par la disposition des moteurs, pas par un décalage global
    // Une pièce composite (ex. la caisse électrique) déplacée/redimensionnée doit emporter avec
    // elle ses sous-composants — sans quoi ils gardent leurs coordonnées d'origine, tagués avec
    // leur PROPRE partId (ex. 'battery'), pas 'controlbox' : ils "restaient sur place" alors que
    // la caisse (elle bien taguée 'controlbox') se déplaçait, les deux se retrouvant disjoints.
    const childIds = ROBOT_PARTS[partId]?.subParts || [];
    const group = boxes.filter(b => b.partId === partId || childIds.includes(b.partId));
    if (!group.length) continue;
    const gcx = (Math.min(...group.map(b => b.cx - b.hx)) + Math.max(...group.map(b => b.cx + b.hx))) / 2;
    const gcy = (Math.min(...group.map(b => b.cy - b.hy)) + Math.max(...group.map(b => b.cy + b.hy))) / 2;
    const gcz = (Math.min(...group.map(b => b.cz - b.hz)) + Math.max(...group.map(b => b.cz + b.hz))) / 2;
    const sx = ov.sx ?? 1, sy = ov.sy ?? 1, sz = ov.sz ?? 1;
    const dx = ov.dx || 0, dy = ov.dy || 0, dz = ov.dz || 0;
    for (const b of group) {
      b.cx = gcx + (b.cx - gcx) * sx + dx;
      b.cy = gcy + (b.cy - gcy) * sy + dy;
      b.cz = gcz + (b.cz - gcz) * sz + dz;
      b.hx *= sx; b.hy *= sy; b.hz *= sz;
    }
  }
  for (const c of edits.custom) push(c.cx, c.cy, c.cz, c.hx, c.hy, c.hz, c.color || '#d97706', c.id);

  return boxes;
}

function robotComputeLayout(boxes, thetaRad, tiltRad, canvasW, canvasH) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const b of boxes) {
    for (const [sx, sy, sz] of ROBOT_CORNER_SIGNS) {
      const p = robotProject(b.cx + sx * b.hx, b.cy + sy * b.hy, b.cz + sz * b.hz, thetaRad, tiltRad);
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
  }
  const spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
  const fitScale = Math.min(canvasW / spanX, canvasH / spanY) * 0.8;
  return {
    fitScale, thetaRad, tiltRad,
    offX: canvasW / 2 - ((minX + maxX) / 2) * fitScale,
    offY: canvasH / 2 - ((minY + maxY) / 2) * fitScale,
  };
}

function renderRobotScene() {
  const canvas = document.getElementById('robotCanvas');
  const wrap = document.getElementById('robotCanvasWrap');
  if (!canvas || !wrap || !wrap.clientWidth) return;
  canvas.width = wrap.clientWidth;
  canvas.height = wrap.clientHeight || 360;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const v = state.robotView;
  const thetaRad = v.rotation * Math.PI / 180, tiltRad = v.tilt * Math.PI / 180;
  const boxes = buildRobotBoxes(v.boxOpen);
  const L = robotComputeLayout(boxes, thetaRad, tiltRad, canvas.width, canvas.height);
  v._layout = L;

  const faces = [];
  for (const b of boxes) {
    for (const f of ROBOT_BOX_FACES) {
      const corners = f.corners.map(([sx, sy, sz]) => robotProject(
        b.cx + sx * b.hx, b.cy + sy * b.hy, b.cz + sz * b.hz, thetaRad, tiltRad
      ));
      // Normale tournée par l'azimut (repère caméra, comme le maillage bathymétrie) — même
      // lumière fixe partagée (BATHY_MESH_LIGHT) pour un rendu cohérent avec le reste de l'app.
      const nx0 = f.normal[0], ny0 = f.normal[1], nz0 = f.normal[2];
      const nx = nx0 * Math.cos(thetaRad) - ny0 * Math.sin(thetaRad);
      const ny = nx0 * Math.sin(thetaRad) + ny0 * Math.cos(thetaRad);
      const dot = nx * BATHY_MESH_LIGHT.x + ny * BATHY_MESH_LIGHT.y + nz0 * BATHY_MESH_LIGHT.z;
      const depth = (corners[0].depth + corners[1].depth + corners[2].depth + corners[3].depth) / 4;
      faces.push({
        corners, color: b.color, partId: b.partId,
        shade: Math.max(0.4, Math.min(1.08, 0.6 + dot * 0.55)),
        depth, selected: b.partId === v.selectedPart,
      });
    }
  }
  faces.sort((a, b) => a.depth - b.depth); // loin → près (peintre)

  // Polygones écran (coordonnées déjà mises à l'échelle/zoom/pan) mis en cache pour le hit-test
  // au clic (voir robotHitTest) — un vrai test point-dans-polygone par FACE, pas juste une boîte
  // englobante par pièce : deux pièces voisines peuvent avoir des boîtes englobantes qui se
  // recouvrent largement à l'écran sans que leurs faces réellement dessinées ne se recouvrent.
  const screenFaces = [];
  for (const face of faces) {
    const poly = face.corners.map(p => ({
      x: p.x * L.fitScale * v.zoom + L.offX + v.pan.x,
      y: p.y * L.fitScale * v.zoom + L.offY + v.pan.y,
    }));
    screenFaces.push({ partId: face.partId, poly });
    ctx.beginPath();
    poly.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
    ctx.closePath();
    const rgb = hexToRgb(face.color);
    ctx.fillStyle = rgbCss(rgbShade(rgb, face.shade));
    ctx.fill();
    ctx.strokeStyle = face.selected ? '#facc15' : 'rgba(255,255,255,0.12)';
    ctx.lineWidth = face.selected ? 2 : 1;
    ctx.stroke();
  }
  v._screenFaces = screenFaces; // près → loin non garanti : voir robotHitTest (parcours inversé)
}

function _pointInPolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y, xj = poly[j].x, yj = poly[j].y;
    const intersect = ((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// Hit-test au clic : vrai test point-dans-polygone sur les faces RÉELLEMENT dessinées (mêmes
// polygones écran que le rendu, voir renderRobotScene), parcourues de la plus PROCHE de la
// caméra vers la plus loin (ordre inverse du peintre) — la première face qui contient le point
// gagne. Remplace un premier essai par boîte englobante par pièce, qui se trompait dès que deux
// pièces voisines avaient des boîtes englobantes qui se recouvraient sans que leurs faces
// dessinées ne se recouvrent réellement (ex. la pompe, sous le pont, "gagnait" à tort face aux
// flotteurs simplement parce que leurs boîtes englobantes se chevauchaient à l'écran).
function robotHitTest(px, py) {
  const faces = state.robotView._screenFaces;
  if (!faces) return null;
  for (let i = faces.length - 1; i >= 0; i--) {
    if (_pointInPolygon(px, py, faces[i].poly)) return faces[i].partId;
  }
  return null;
}

function _animateRobotView(targetZoom, targetPan) {
  const v = state.robotView;
  if (v._anim) cancelAnimationFrame(v._anim);
  const startZoom = v.zoom, startPan = { x: v.pan.x, y: v.pan.y };
  const t0 = performance.now(), dur = 380;
  function step(now) {
    const t = Math.min(1, (now - t0) / dur);
    const e = 1 - Math.pow(1 - t, 3); // easeOutCubic
    v.zoom = startZoom + (targetZoom - startZoom) * e;
    v.pan.x = startPan.x + (targetPan.x - startPan.x) * e;
    v.pan.y = startPan.y + (targetPan.y - startPan.y) * e;
    renderRobotScene();
    v._anim = t < 1 ? requestAnimationFrame(step) : null;
  }
  v._anim = requestAnimationFrame(step);
}

// Recentre/zoome la caméra sur UNE pièce (voir selectRobotPart) — c'est ce qui donne
// l'impression que "le détail s'affiche en zoom" demandée, en plus du panneau d'infos.
function robotFocusOnPart(partId) {
  const canvas = document.getElementById('robotCanvas');
  const L = state.robotView._layout;
  if (!canvas || !L) return;
  const boxes = buildRobotBoxes(state.robotView.boxOpen).filter(b => b.partId === partId);
  if (!boxes.length) return;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const b of boxes) {
    for (const [sx, sy, sz] of ROBOT_CORNER_SIGNS) {
      const p = robotProject(b.cx + sx * b.hx, b.cy + sy * b.hy, b.cz + sz * b.hz, L.thetaRad, L.tiltRad);
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
  }
  const spanX = Math.max(0.001, (maxX - minX)) * L.fitScale;
  const spanY = Math.max(0.001, (maxY - minY)) * L.fitScale;
  const targetZoom = Math.max(0.9, Math.min(5, Math.min((canvas.width * 0.55) / spanX, (canvas.height * 0.55) / spanY)));
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  _animateRobotView(targetZoom, {
    x: canvas.width / 2 - L.offX - cx * L.fitScale * targetZoom,
    y: canvas.height / 2 - L.offY - cy * L.fitScale * targetZoom,
  });
}

function resetRobotView() {
  _animateRobotView(1, { x: 0, y: 0 });
}

// Zoome en gardant fixe à l'écran le point (px,py) — évite qu'un pincement/molette proche d'un
// bord fasse "sauter" le contenu ailleurs, ce qui laissait facilement l'utilisateur mobile
// zoomé sur une zone qu'il ne visait pas, sans repère pour revenir dessus (voir aussi le pan
// combiné au pincement dans _initRobotPanZoomEvents, et le double-tap pour réinitialiser).
function robotZoomAt(px, py, factor) {
  const v = state.robotView, L = v._layout;
  const newZoom = Math.max(0.5, Math.min(6, v.zoom * factor));
  if (L) {
    const r = newZoom / v.zoom;
    v.pan.x += (px - L.offX - v.pan.x) * (1 - r);
    v.pan.y += (py - L.offY - v.pan.y) * (1 - r);
  }
  v.zoom = newZoom;
}

const ROBOT_TOP_LEVEL_PARTS = ['hull', 'frame', 'mast', 'gps', 'gpsheaders', 'controlbox', 'batterycharger', 'thrusters', 'liftmotor', 'pump', 'pumppower', 'mixer', 'hose', 'bathyprobe'];

// ============================================================
// ROBOT PROCUREMENT — suivi d'achat des composants (onglet Robot)
// Statut par pièce (à commander / commandé / en stock) + récap budget total / reste à acheter,
// à partir de priceValue (montant numérique, ×quantité déjà inclus) défini sur les pièces ayant
// un prix réel dans ROBOT_PARTS ci-dessus. Synchronisé entre appareils comme les Paramètres
// (même doc unique Firestore "dernier écrivain gagne") — contrairement à state.robotEdits (calage
// du modèle 3D, propre à l'appareil), le suivi d'achat est une donnée de projet qu'on veut
// retrouver partout (ex. cocher "commandé" depuis le téléphone en boutique).
// ============================================================
const ROBOT_PROCUREMENT_IDS = [...ROBOT_TOP_LEVEL_PARTS, ...ROBOT_PARTS.controlbox.subParts];
const ROBOT_STATUS_META = {
  todo:    { label: 'À commander', dot: '#94a3b8' },
  ordered: { label: 'Commandé',    dot: '#d97706' },
  owned:   { label: 'En stock',    dot: '#16a34a' },
};
// { [robotId]: { [partId]: 'todo' | 'ordered' | 'owned' } } — absent = 'todo'. Chaque robot a son
// propre suivi d'achat (deux robots "identiques" peuvent en être à des stades différents). Avant
// le multi-robot, c'était directement { [partId]: status } pour le seul robot existant — voir
// _migrateRobotProcurementIfNeeded, qui imbrique une fois cet ancien format sous le 1er robot.
let robotProcurement = {};

function _migrateRobotProcurementIfNeeded() {
  const keys = Object.keys(robotProcurement);
  const looksFlat = keys.some(k => typeof robotProcurement[k] === 'string');
  if (!looksFlat) return;
  // Même résolution de repli que _robotsTabRobotId() : ne pas attendre que state.robots soit
  // chargé (la liste des robots peut mettre plus de temps à arriver, voire ne jamais arriver si
  // sa collection Firestore est mal configurée — la migration ne doit pas en dépendre).
  const targetId = state.robots[0]?.id || ROBOT_ID;
  const flat = {};
  for (const k of keys) { flat[k] = robotProcurement[k]; delete robotProcurement[k]; }
  robotProcurement[targetId] = flat;
  persistRobotProcurement();
}

function robotProcurementStatus(partId) {
  const bucket = robotProcurement[_robotsTabRobotId()];
  return (bucket && bucket[partId]) || 'todo';
}

function setRobotPartStatus(partId, status) {
  const robotId = _robotsTabRobotId();
  if (!robotProcurement[robotId]) robotProcurement[robotId] = {};
  robotProcurement[robotId][partId] = status;
  persistRobotProcurement();
  renderRobotPartList();
  renderRobotProcurementRecap();
  renderRobotsSwitchList();
}

function persistRobotProcurement() {
  localStorage.setItem('aquabot_robotProcurement', JSON.stringify(robotProcurement));
  if (USE_CLOUD) {
    window.db.collection('aquabot_meta').doc('robotProcurement').set(robotProcurement)
      .catch(e => reportFirestoreError(e, 'persistRobotProcurement'));
  }
}

let _robotProcurementUnsubscribe = null;
function subscribeRobotProcurement() {
  if (!USE_CLOUD || _robotProcurementUnsubscribe) return;
  _robotProcurementUnsubscribe = window.db.collection('aquabot_meta').doc('robotProcurement').onSnapshot(doc => {
    if (!doc.exists) return;
    const remote = doc.data();
    if (!remote) return;
    Object.assign(robotProcurement, remote);
    _migrateRobotProcurementIfNeeded();
    localStorage.setItem('aquabot_robotProcurement', JSON.stringify(robotProcurement));
    renderRobotPartList();
    renderRobotProcurementRecap();
    renderRobotsSwitchList();
  }, e => reportFirestoreError(e, 'subscribeRobotProcurement'));
}

function _robotFormatEuro(n) {
  return Math.round(n).toLocaleString('fr-FR') + ' €';
}

// Petit point coloré (aperçu du statut, non-interactif) — dans la liste des composants et la
// liste des sous-composants, où la place manque pour un vrai sélecteur.
function robotStatusDot(partId) {
  if (!ROBOT_PROCUREMENT_IDS.includes(partId)) return '';
  const meta = ROBOT_STATUS_META[robotProcurementStatus(partId)];
  return `<span class="robot-status-dot" style="background:${meta.dot}" title="${meta.label}"></span>`;
}

// Vrai sélecteur (change le statut) — dans le panneau de détail, où il y a la place.
function robotStatusSelect(partId) {
  if (!ROBOT_PROCUREMENT_IDS.includes(partId)) return '';
  const cur = robotProcurementStatus(partId);
  const opts = Object.entries(ROBOT_STATUS_META).map(([k, m]) => `<option value="${k}"${k === cur ? ' selected' : ''}>${m.label}</option>`).join('');
  return `<label class="robot-status-select-wrap">Statut d'achat
    <select class="robot-status-select" onchange="setRobotPartStatus('${partId}', this.value)">${opts}</select>
  </label>`;
}

// Récap budget projet — carte toujours visible en haut de la colonne de l'onglet Robot (voir
// index.html #robotRecapTotal etc.), mise à jour à chaque changement de statut ou d'écho
// Firestore, et une première fois par initRobotSceneIfNeeded().
function renderRobotProcurementRecap() {
  const elTotal = document.getElementById('robotRecapTotal');
  if (!elTotal) return;
  let total = 0, ownedValue = 0, remaining = 0, ownedCount = 0;
  for (const id of ROBOT_PROCUREMENT_IDS) {
    const val = ROBOT_PARTS[id]?.priceValue;
    const owned = robotProcurementStatus(id) === 'owned';
    if (owned) ownedCount++;
    if (!val) continue;
    total += val;
    if (owned) ownedValue += val; else remaining += val;
  }
  elTotal.textContent = _robotFormatEuro(total);
  document.getElementById('robotRecapOwned').textContent = _robotFormatEuro(ownedValue);
  document.getElementById('robotRecapRemaining').textContent = _robotFormatEuro(remaining);
  const pct = Math.round(100 * ownedCount / ROBOT_PROCUREMENT_IDS.length);
  document.getElementById('robotRecapProgressFill').style.width = pct + '%';
  document.getElementById('robotRecapProgressLabel').textContent = `${ownedCount} / ${ROBOT_PROCUREMENT_IDS.length} composants en stock`;
}

// ============================================================
// ROBOT ÉDITION — mode "édition" du modèle 3D : repositionner/redimensionner les pièces
// existantes (décalage + échelle de groupe appliqués dans buildRobotBoxes, voir plus haut), et
// ajouter/éditer/supprimer des pièces personnalisées. Réglages propres à cet appareil
// (localStorage), pas synchronisés entre appareils comme le reste de l'état de l'étang — c'est
// un outil de calage du modèle, pas une donnée métier.
// ============================================================
const ROBOT_EDITS_KEY = 'aquabot_robotEdits';

function loadRobotEdits() {
  try {
    const raw = localStorage.getItem(ROBOT_EDITS_KEY);
    if (!raw) return { overrides: {}, custom: [] };
    const parsed = JSON.parse(raw);
    return { overrides: parsed.overrides || {}, custom: Array.isArray(parsed.custom) ? parsed.custom : [] };
  } catch { return { overrides: {}, custom: [] }; }
}
function saveRobotEdits() {
  try { localStorage.setItem(ROBOT_EDITS_KEY, JSON.stringify(state.robotEdits)); } catch {}
}

// Inscrit (ou ré-inscrit) les pièces personnalisées dans ROBOT_PARTS pour que tout le code
// existant (fiche détail, hit-test, liste des composants) les traite comme n'importe quelle
// pièce du modèle, sans duplication de logique.
function robotSyncCustomParts() {
  for (const key of Object.keys(ROBOT_PARTS)) {
    if (ROBOT_PARTS[key]?._custom) delete ROBOT_PARTS[key];
  }
  for (const c of state.robotEdits.custom) {
    ROBOT_PARTS[c.id] = {
      name: c.name || 'Composant personnalisé', category: 'Personnalisé',
      desc: "Composant ajouté manuellement en mode édition.",
      specs: [['Dimensions', `${Math.round(c.hx * 200)} × ${Math.round(c.hy * 200)} × ${Math.round(c.hz * 200)} cm`]],
      buyLabel: 'Ajouté manuellement', _custom: true,
    };
  }
}

function toggleRobotEditMode() {
  state.robotView.editMode = !state.robotView.editMode;
  const btn = document.getElementById('robotEditModeBtn');
  if (btn) {
    btn.textContent = state.robotView.editMode ? '✅ Terminer l\'édition' : '✏️ Mode édition';
    btn.classList.toggle('active', state.robotView.editMode);
  }
  renderRobotPartList();
  if (state.robotView.selectedPart) renderRobotDetailPanel(state.robotView.selectedPart);
}

function robotAddCustomPart() {
  const id = 'custom_' + Date.now().toString(36);
  state.robotEdits.custom.push({ id, name: 'Nouveau composant', cx: 0, cy: 0, cz: 0.2, hx: 0.1, hy: 0.1, hz: 0.1, color: '#d97706' });
  robotSyncCustomParts();
  saveRobotEdits();
  selectRobotPart(id);
}

function robotEditOverride(partId, field, value) {
  const v = parseFloat(value);
  if (!Number.isFinite(v)) return;
  const ov = state.robotEdits.overrides[partId] || (state.robotEdits.overrides[partId] = {});
  ov[field] = v;
  saveRobotEdits();
  renderRobotScene();
}
function robotResetOverride(partId) {
  delete state.robotEdits.overrides[partId];
  saveRobotEdits();
  renderRobotScene();
  renderRobotDetailPanel(partId);
}
function robotEditCustomField(partId, field, value) {
  const c = state.robotEdits.custom.find(x => x.id === partId);
  if (!c) return;
  c[field] = (field === 'name' || field === 'color') ? value : parseFloat(value);
  if (field === 'name') {
    robotSyncCustomParts();
    renderRobotPartList();
    const nameEl = document.querySelector('#robotDetailBody .robot-detail-name');
    if (nameEl) nameEl.textContent = value;
  }
  saveRobotEdits();
  renderRobotScene();
}
function robotDeleteCustomPart(partId) {
  state.robotEdits.custom = state.robotEdits.custom.filter(c => c.id !== partId);
  delete ROBOT_PARTS[partId];
  saveRobotEdits();
  closeRobotDetail();
  renderRobotPartList();
  renderRobotScene();
}

function renderRobotEditControls(partId, part) {
  if (part._custom) {
    const c = state.robotEdits.custom.find(x => x.id === partId);
    if (!c) return '';
    const cm = v => Math.round(v * 100);
    return `
      <div class="robot-edit-panel">
        <div class="robot-edit-head">✏️ Édition — composant personnalisé</div>
        <label class="robot-edit-field">Nom
          <input type="text" value="${c.name.replace(/"/g, '&quot;')}" oninput="robotEditCustomField('${partId}','name',this.value)">
        </label>
        <div class="robot-edit-grid">
          <label>Position X (cm)<input type="number" value="${cm(c.cx)}" oninput="robotEditCustomField('${partId}','cx',this.value/100)"></label>
          <label>Position Y (cm)<input type="number" value="${cm(c.cy)}" oninput="robotEditCustomField('${partId}','cy',this.value/100)"></label>
          <label>Position Z (cm)<input type="number" value="${cm(c.cz)}" oninput="robotEditCustomField('${partId}','cz',this.value/100)"></label>
          <label>Largeur X (cm)<input type="number" min="1" value="${cm(c.hx * 2)}" oninput="robotEditCustomField('${partId}','hx',this.value/200)"></label>
          <label>Longueur Y (cm)<input type="number" min="1" value="${cm(c.hy * 2)}" oninput="robotEditCustomField('${partId}','hy',this.value/200)"></label>
          <label>Hauteur Z (cm)<input type="number" min="1" value="${cm(c.hz * 2)}" oninput="robotEditCustomField('${partId}','hz',this.value/200)"></label>
        </div>
        <label class="robot-edit-field">Couleur
          <input type="color" value="${c.color}" oninput="robotEditCustomField('${partId}','color',this.value)">
        </label>
        <button class="btn btn-danger btn-sm robot-edit-delete" onclick="robotDeleteCustomPart('${partId}')">🗑 Supprimer ce composant</button>
      </div>`;
  }
  const ov = state.robotEdits.overrides[partId] || {};
  const dx = Math.round((ov.dx || 0) * 100), dy = Math.round((ov.dy || 0) * 100), dz = Math.round((ov.dz || 0) * 100);
  const sx = Math.round((ov.sx ?? 1) * 100), sy = Math.round((ov.sy ?? 1) * 100), sz = Math.round((ov.sz ?? 1) * 100);
  return `
    <div class="robot-edit-panel">
      <div class="robot-edit-head">✏️ Édition — repositionner / redimensionner</div>
      <p class="robot-edit-hint">Déplace et redimensionne l'ensemble de cette pièce (toutes ses boxes ensemble, autour de son centre).</p>
      <div class="robot-edit-grid">
        <label>Décalage X (cm)<input type="number" value="${dx}" oninput="robotEditOverride('${partId}','dx',this.value/100)"></label>
        <label>Décalage Y (cm)<input type="number" value="${dy}" oninput="robotEditOverride('${partId}','dy',this.value/100)"></label>
        <label>Décalage Z (cm)<input type="number" value="${dz}" oninput="robotEditOverride('${partId}','dz',this.value/100)"></label>
        <label>Échelle X (%)<input type="number" min="10" value="${sx}" oninput="robotEditOverride('${partId}','sx',this.value/100)"></label>
        <label>Échelle Y (%)<input type="number" min="10" value="${sy}" oninput="robotEditOverride('${partId}','sy',this.value/100)"></label>
        <label>Échelle Z (%)<input type="number" min="10" value="${sz}" oninput="robotEditOverride('${partId}','sz',this.value/100)"></label>
      </div>
      <button class="btn btn-secondary btn-sm" onclick="robotResetOverride('${partId}')">↺ Réinitialiser cette pièce</button>
    </div>`;
}

// Liste texte des composants (à côté du modèle 3D) — accès alternatif au clic sur le modèle,
// utile en particulier sur petit écran où une pièce peut être minuscule à l'écran. Inclut les
// pièces personnalisées ajoutées en mode édition, et le bouton d'ajout quand ce mode est actif.
// Un composant composite (la caisse électrique) déroule ses sous-composants directement ici,
// sous son propre bouton, tant que lui ou l'un de ses enfants est sélectionné — pour pouvoir
// cliquer les sous-composants les uns après les autres depuis cette liste, sans repasser chaque
// fois par la fiche de la caisse (voir son bouton "← Retour") entre deux sous-composants.
function renderRobotPartList() {
  const list = document.getElementById('robotPartList');
  if (!list) return;
  const sel = state.robotView.selectedPart;
  const selTop = sel && ROBOT_PARTS[sel]?.parent ? ROBOT_PARTS[sel].parent : sel;
  const ids = [...ROBOT_TOP_LEVEL_PARTS, ...(state.robotEdits?.custom.map(c => c.id) || [])];
  list.innerHTML = ids.map(id => {
    const p = ROBOT_PARTS[id];
    if (!p) return '';
    const expanded = !!(p.composite && selTop === id);
    let html = `<button class="robot-part-list-item${sel === id ? ' active' : ''}" onclick="selectRobotPart('${id}')">
      <span class="robot-part-list-name">${robotStatusDot(id)}${p.name}${p.composite ? `<span class="robot-part-list-caret">${expanded ? '▾' : '▸'}</span>` : ''}</span>
      <span class="robot-part-list-price">${p.priceLabel || '—'}</span>
    </button>`;
    if (expanded) {
      html += `<div class="robot-part-sublist">` + p.subParts.map(subId => {
        const sp = ROBOT_PARTS[subId];
        if (!sp) return '';
        return `<button class="robot-part-list-item robot-part-list-subitem${sel === subId ? ' active' : ''}" onclick="selectRobotPart('${subId}')">
          <span class="robot-part-list-name">${robotStatusDot(subId)}${sp.name}</span>
          <span class="robot-part-list-price">${sp.priceLabel || '—'}</span>
        </button>`;
      }).join('') + `</div>`;
    }
    return html;
  }).join('') + (state.robotView.editMode ? `<button class="robot-part-list-add" onclick="robotAddCustomPart()">+ Ajouter un composant</button>` : '');
}

// En dessous de ce seuil (même breakpoint que .robot-grid en CSS, colonne unique = mise en page
// "téléphone"), on n'anime plus la caméra vers la pièce sélectionnée : sur petit écran, ce zoom
// automatique surprenait plus qu'il n'aidait (on perd ses repères, sans les gestes de recentrage
// au clavier/souris pour s'y retrouver) — la pièce reste identifiable via son contour jaune dans
// la vue courante, et le panneau de détail s'ouvre de toute façon.
function _robotIsCompactViewport() {
  return window.innerWidth <= 660;
}

function selectRobotPart(partId) {
  state.robotView.selectedPart = partId;
  renderRobotScene();
  renderRobotDetailPanel(partId);
  renderRobotPartList();
  if (!_robotIsCompactViewport()) robotFocusOnPart(partId);
}

function closeRobotDetail() {
  state.robotView.selectedPart = null;
  const panel = document.getElementById('robotDetailPanel');
  if (panel) panel.style.display = 'none';
  renderRobotScene();
  renderRobotPartList();
}

function toggleRobotBoxOpen() {
  state.robotView.boxOpen = !state.robotView.boxOpen;
  const cur = state.robotView.selectedPart, part = ROBOT_PARTS[cur];
  // Si on referme le boîtier alors qu'un sous-composant (désormais invisible) était affiché,
  // on remonte sur le boîtier lui-même plutôt que de laisser un panneau orphelin.
  if (!state.robotView.boxOpen && part?.parent) selectRobotPart(part.parent);
  else { renderRobotScene(); if (cur) renderRobotDetailPanel(cur); }
}

// ── Réglage de la disposition des moteurs (fiche « Moteurs électriques ») ─────
// Position (cm) et sens de poussée de chaque moteur, tels que montés en réel. Enregistré dans les
// paramètres (synchronisés entre appareils) et envoyé au robot avec chaque commande.
const MOTOR_DIRS = [[0, 'vers l\'avant'], [90, 'vers la droite'], [180, 'vers l\'arrière'], [270, 'vers la gauche']];
const MOTOR_OUTPUTS = ['sortie moteur 1 (GPIO 25/26/27)', 'sortie moteur 2 (GPIO 32/33/15)'];
function _setMotorLayout(layout) {
  params.motorLayout = layout.map(m => ({ x: Math.round(m.x * 100) / 100, y: Math.round(m.y * 100) / 100, angle: m.angle }));
  persistParams();
  updateMotorLabelsUI();
  renderRobotScene();
  renderRobotDetailPanel('thrusters');
  renderAllPondCanvases();
}
function applyMotorPreset(key) {
  const p = MOTOR_PRESETS[key];
  if (!p) return;
  _setMotorLayout(p.motors.map(m => ({ ...m })));
  showToast(`Disposition « ${p.label} » appliquée`, 'success');
}
function editMotor(idx, field, value) {
  const layout = getMotorLayout().map(m => ({ ...m }));
  const v = parseFloat(value);
  if (!Number.isFinite(v)) return;
  if (field === 'x') layout[idx].x = Math.max(-1.5, Math.min(1.5, v / 100));
  else if (field === 'y') layout[idx].y = Math.max(-1.6, Math.min(1.6, v / 100));
  else if (field === 'angle') layout[idx].angle = ((v % 360) + 360) % 360;
  state.robotView.selectedMotor = idx;
  _setMotorLayout(layout);
}
function nudgeMotor(idx, dx, dy) {
  const m = getMotorLayout()[idx];
  state.robotView.selectedMotor = idx;
  editMotor(idx, dx ? 'x' : 'y', Math.round(((dx ? m.x : m.y) * 100) + (dx || dy) * 5));
}
function selectMotor(idx) {
  state.robotView.selectedMotor = idx;
  renderRobotScene();
  renderRobotDetailPanel('thrusters');
}
function setMotorMaxPct(value) {
  const v = parseFloat(value);
  if (!Number.isFinite(v)) return;
  params.motorMaxPct = Math.max(10, Math.min(100, Math.round(v)));
  persistParams();
}
function renderMotorLayoutPanel() {
  const layout = getMotorLayout();
  const caps = motorCapabilities(layout);
  const mode = propulsionMode(layout);
  const yn = ok => ok ? '<b class="ml-yes">oui</b>' : '<b class="ml-no">non</b>';
  const sel = state.robotView.selectedMotor ?? -1;
  const presetBtns = Object.entries(MOTOR_PRESETS).map(([k, p]) =>
    `<button class="btn btn-secondary btn-sm" onclick="applyMotorPreset('${k}')">${p.label}</button>`).join('');
  const motorsHTML = layout.map((m, i) => `
    <div class="ml-motor${sel === i ? ' active' : ''}" onclick="if(event.target===this||event.target.classList.contains('ml-motor-head'))selectMotor(${i})">
      <div class="ml-motor-head">Moteur ${i + 1} · ${motorLabel(m)} <span class="ml-out">${MOTOR_OUTPUTS[i]}</span></div>
      <div class="ml-grid">
        <label>Gauche (−) / droite (+), cm<input type="number" step="5" value="${Math.round(m.x * 100)}" onfocus="selectMotor(${i})" onchange="editMotor(${i},'x',this.value)"></label>
        <label>Arrière (−) / avant (+), cm<input type="number" step="5" value="${Math.round(m.y * 100)}" onfocus="selectMotor(${i})" onchange="editMotor(${i},'y',this.value)"></label>
        <label>Pousse le robot…<select onfocus="selectMotor(${i})" onchange="editMotor(${i},'angle',this.value)">
          ${MOTOR_DIRS.map(([a, l]) => `<option value="${a}"${Math.round(m.angle) === a ? ' selected' : ''}>${l}</option>`).join('')}
        </select></label>
      </div>
      <div class="ml-nudge" aria-label="Déplacer le moteur de 5 cm">
        <button onclick="nudgeMotor(${i},-1,0)" title="5 cm vers la gauche">←</button>
        <button onclick="nudgeMotor(${i},0,1)" title="5 cm vers l'avant">↑</button>
        <button onclick="nudgeMotor(${i},0,-1)" title="5 cm vers l'arrière">↓</button>
        <button onclick="nudgeMotor(${i},1,0)" title="5 cm vers la droite">→</button>
      </div>
    </div>`).join('');
  return `
    <div class="robot-edit-panel ml-panel">
      <div class="robot-edit-head">⚙ Disposition des moteurs</div>
      <p class="robot-edit-hint">Place chaque moteur comme sur le vrai robot (repère : centre du robot, vu de dessus, avant vers le haut). « Pousse le robot » = sens dans lequel il fait avancer le robot quand il tourne en marche avant. Le robot s'en sert pour savoir comment se déplacer.</p>
      <div class="ml-presets">${presetBtns}</div>
      ${motorsHTML}
      <div class="ml-caps">
        <div>Avancer / reculer : ${yn(caps.forward > 0.7)} · Aller sur le côté : ${yn(caps.lateral > 0.7)} · Pivoter sur place : ${yn(caps.yaw > 0.7)}</div>
        <div class="ml-mode">${mode === 'translation'
          ? 'Le robot ira directement vers chaque case, sans pivoter. Il ne peut pas tourner sur lui-même : la rotation du tuyau est surveillée et le robot s\'arrête si elle dépasse la limite.'
          : 'Le robot pivotera vers chaque case puis avancera (ou reculera pour ménager le tuyau).'}</div>
      </div>
      <label class="robot-edit-field">Puissance max des moteurs (%)
        <input type="number" min="10" max="100" step="5" value="${Math.round(params.motorMaxPct || 60)}" onchange="setMotorMaxPct(this.value)">
      </label>
      <p class="robot-edit-hint">60 % par défaut : les ponts en H actuels sont justes pour ces moteurs (≈ 35 A à fond).</p>
    </div>`;
}

function renderRobotDetailPanel(partId) {
  const panel = document.getElementById('robotDetailPanel');
  const body = document.getElementById('robotDetailBody');
  const part = ROBOT_PARTS[partId];
  if (!panel || !body || !part) { if (panel) panel.style.display = 'none'; return; }

  let html = `<div class="robot-detail-cat">${part.category}</div>`;
  if (part.parent) {
    const parentPart = ROBOT_PARTS[part.parent];
    html += `<button class="robot-breadcrumb" onclick="selectRobotPart('${part.parent}')">← ${parentPart ? parentPart.name : 'Retour'}</button>`;
  }
  html += `<div class="robot-detail-name">${robotStatusDot(partId)}${part.name}</div>`;
  html += `<p class="robot-detail-desc">${part.desc}</p>`;
  if (part.specs?.length) {
    html += `<div class="robot-spec-list">` + part.specs.map(([k, val]) => `<div class="robot-spec-row"><span>${k}</span><b>${val}</b></div>`).join('') + `</div>`;
  }
  html += `<div class="robot-price-row"><span>Prix indicatif</span><b>${part.priceLabel || '—'}</b></div>`;
  if (part.buyUrl) {
    html += `<a class="btn btn-accent btn-sm robot-buy-btn" href="${part.buyUrl}" target="_blank" rel="noopener noreferrer">🛒 ${part.buyLabel}</a>`;
  } else if (part.buyLabel) {
    html += `<div class="robot-buy-note">${part.buyLabel}</div>`;
  }
  html += robotStatusSelect(partId);
  if (part.composite) {
    html += `<div class="robot-subpart-head">Composants à l'intérieur</div>`;
    html += `<div class="robot-subpart-list">` + part.subParts.map(id => {
      const sp = ROBOT_PARTS[id];
      return sp ? `<button class="robot-subpart-item" onclick="selectRobotPart('${id}')"><span>${robotStatusDot(id)}${sp.name}</span><span>›</span></button>` : '';
    }).join('') + `</div>`;
    html += `<button class="btn btn-secondary btn-sm robot-toggle-box-btn" onclick="toggleRobotBoxOpen()">${state.robotView.boxOpen ? '🔒 Fermer la caisse' : '🔓 Ouvrir la caisse'}</button>`;
  }
  if (partId === 'thrusters') html += renderMotorLayoutPanel();
  else if (state.robotView.editMode && !part.parent) html += renderRobotEditControls(partId, part);
  body.innerHTML = html;
  panel.style.display = 'block';
}

function _robotClientToCanvas(clientX, clientY, canvas) {
  const rect = canvas.getBoundingClientRect();
  return { x: (clientX - rect.left) * (canvas.width / rect.width), y: (clientY - rect.top) * (canvas.height / rect.height) };
}
function _handleRobotClick(clientX, clientY, canvas) {
  const p = _robotClientToCanvas(clientX, clientY, canvas);
  const partId = robotHitTest(p.x, p.y);
  if (partId) selectRobotPart(partId);
}

let _robotDrag = null, _robotTouch = null, _robotLastTap = null;

function _initRobotPanZoomEvents() {
  const canvas = document.getElementById('robotCanvas');
  if (!canvas || state.robotView._dragInit) return;
  state.robotView._dragInit = true;

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const p = _robotClientToCanvas(e.clientX, e.clientY, canvas);
    robotZoomAt(p.x, p.y, e.deltaY < 0 ? 1.12 : 1 / 1.12);
    renderRobotScene();
  }, { passive: false });

  canvas.addEventListener('dblclick', () => resetRobotView());

  canvas.addEventListener('mousedown', e => {
    _robotDrag = { startX: e.clientX, startY: e.clientY, rotation: state.robotView.rotation, tilt: state.robotView.tilt };
    canvas.style.cursor = 'grabbing';
  });
  window.addEventListener('mousemove', e => {
    if (!_robotDrag) return;
    const v = state.robotView;
    v.rotation = (_robotDrag.rotation + (e.clientX - _robotDrag.startX) * 0.4 + 360) % 360;
    v.tilt = Math.max(5, Math.min(80, _robotDrag.tilt - (e.clientY - _robotDrag.startY) * 0.3));
    renderRobotScene();
  });
  window.addEventListener('mouseup', e => {
    if (!_robotDrag) return;
    const moved = Math.hypot(e.clientX - _robotDrag.startX, e.clientY - _robotDrag.startY);
    _robotDrag = null;
    canvas.style.cursor = 'grab';
    if (moved < 6) _handleRobotClick(e.clientX, e.clientY, canvas);
  });

  canvas.addEventListener('touchstart', e => {
    if (e.touches.length === 1) {
      const t = e.touches[0];
      _robotTouch = { mode: 'rotate', x: t.clientX, y: t.clientY, rotation: state.robotView.rotation, tilt: state.robotView.tilt };
    } else if (e.touches.length === 2) {
      const [t1, t2] = e.touches;
      const mid = _robotClientToCanvas((t1.clientX + t2.clientX) / 2, (t1.clientY + t2.clientY) / 2, canvas);
      _robotTouch = { mode: 'pinchpan', dist: Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY), mid };
    }
  }, { passive: true });
  canvas.addEventListener('touchmove', e => {
    if (!_robotTouch) return;
    const v = state.robotView;
    if (_robotTouch.mode === 'rotate' && e.touches.length === 1) {
      const t = e.touches[0];
      v.rotation = (_robotTouch.rotation + (t.clientX - _robotTouch.x) * 0.4 + 360) % 360;
      v.tilt = Math.max(5, Math.min(80, _robotTouch.tilt - (t.clientY - _robotTouch.y) * 0.3));
      renderRobotScene();
    } else if (_robotTouch.mode === 'pinchpan' && e.touches.length === 2) {
      const [t1, t2] = e.touches;
      const mid = _robotClientToCanvas((t1.clientX + t2.clientX) / 2, (t1.clientY + t2.clientY) / 2, canvas);
      const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      // Déplace d'abord du delta du milieu des 2 doigts (pan), PUIS zoome ancré sur ce même
      // point (voir robotZoomAt) — combine pan+zoom au pincement, sans quoi zoomer près d'un
      // bord "éjectait" le modèle hors champ, sans moyen d'y revenir autrement qu'en dézoomant
      // complètement (voir "⊙ Recentrer" / double-tap ci-dessous, pour un retour rapide).
      v.pan.x += mid.x - _robotTouch.mid.x;
      v.pan.y += mid.y - _robotTouch.mid.y;
      robotZoomAt(mid.x, mid.y, dist / _robotTouch.dist);
      _robotTouch.mid = mid;
      _robotTouch.dist = dist;
      renderRobotScene();
    }
    e.preventDefault();
  }, { passive: false });
  canvas.addEventListener('touchend', e => {
    if (_robotTouch && _robotTouch.mode === 'rotate' && e.changedTouches.length) {
      const t = e.changedTouches[0];
      const moved = Math.hypot(t.clientX - _robotTouch.x, t.clientY - _robotTouch.y);
      if (moved < 8) {
        const now = Date.now();
        const isDoubleTap = _robotLastTap && (now - _robotLastTap.t) < 350 && Math.hypot(t.clientX - _robotLastTap.x, t.clientY - _robotLastTap.y) < 30;
        if (isDoubleTap) { resetRobotView(); _robotLastTap = null; }
        else { _handleRobotClick(t.clientX, t.clientY, canvas); _robotLastTap = { t: now, x: t.clientX, y: t.clientY }; }
      }
    }
    _robotTouch = null;
  });

  canvas.style.cursor = 'grab';
}

function initRobotSceneIfNeeded() {
  if (!state.robotEdits) {
    state.robotEdits = loadRobotEdits();
    robotSyncCustomParts();
  }
  _initRobotPanZoomEvents();
  renderRobotsSwitchList();
  _syncRobotTabRobotNameLabels();
  renderRobotPartList();
  renderRobotProcurementRecap();
  requestAnimationFrame(() => renderRobotScene());
}

// ============================================================
// TAB NAVIGATION
// ============================================================
function setActiveTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.nav-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `panel-${tab}`));
  if (tab === 'dashboard') {
    // Le tableau de bord est l'onglet par défaut : sa carte Leaflet n'était resynchronisée
    // qu'une fois au tout premier chargement de la page. En revenant d'un autre onglet, sa
    // taille de conteneur avait pu changer entre-temps sans jamais être revérifiée.
    requestAnimationFrame(() => {
      if (_satModeDash) {
        if (!_leafletMapDash) initLeafletMapDash();
        else {
          _leafletMapDash.invalidateSize();
          updateLeafletOverlayDash();
        }
      } else {
        const c = document.getElementById('dashPondCanvas'), w = document.getElementById('dashCanvasWrap');
        if (c && w) { c.width = w.clientWidth; c.height = w.clientHeight; }
        renderPondCanvas(c);
      }
    });
  } else if (tab === 'energy') {
    refreshSolarIrradianceForPond();
    updateEnergyTab();
  } else if (tab === 'bathymetry') {
    // Un étang fraîchement chargé a TOUTES ses cases sélectionnées par défaut (comportement
    // voulu pour le curage — voir generateGrid). Cette sélection est partagée avec le tableau
    // de bord, donc arriver ici avec tout sélectionné noie la carte sous les contours bleus et
    // masque les relevés tant qu'on n'a pas cliqué "Aucune". On ne l'efface QUE si elle
    // correspond encore exactement à ce défaut intouché (jamais une sélection partielle
    // volontaire faite pour un relevé) — l'effet est le même qu'un clic manuel sur "Aucune".
    if (state.cells.length && state.cells.every(c => c.selected || c.reachable === false)) {
      state.cells.forEach(c => { c.selected = false; });
      renderAllPondCanvases();
      if (_satModeDash && typeof L !== 'undefined') _rebuildCellLayersDash();
      debouncedSaveSelection();
    }
    renderBathyTab();
  } else if (tab === 'ponds') {
    updatePondsList();
  } else if (tab === 'robot') {
    requestAnimationFrame(() => initRobotSceneIfNeeded());
  }
}

function resizeSectionCanvas() {
  const wrap = document.querySelector('.dash-section-wrap');
  const canvas = document.getElementById('sectionCanvas');
  if (!wrap || !canvas) return;
  canvas.width  = Math.min(wrap.clientWidth - 4, 500);
  canvas.height = 170;
}

// Mini-widget coupe verticale flottant — visible par défaut, repliable au clic sur l'en-tête
function toggleSectionWidget(force) {
  const widget = document.getElementById('sectionWidget');
  if (!widget) return;
  const collapsed = force !== undefined ? force : !widget.classList.contains('collapsed');
  widget.classList.toggle('collapsed', collapsed);
  const toggleBtn = document.getElementById('sectionWidgetToggle');
  if (toggleBtn) toggleBtn.textContent = collapsed ? '+' : '−';
  if (!collapsed) { resizeSectionCanvas(); renderSectionCanvas(); }
}

function toggleRobotStatusWidget(force) {
  const widget = document.getElementById('robotStatusWidget');
  if (!widget) return;
  const collapsed = force !== undefined ? force : !widget.classList.contains('collapsed');
  widget.classList.toggle('collapsed', collapsed);
  const toggleBtn = document.getElementById('robotStatusWidgetToggle');
  if (toggleBtn) toggleBtn.textContent = collapsed ? '+' : '−';
}

// ============================================================
// DEMO POND
// ============================================================
function loadDemoPond() {
  const polygon = [
    {x:0,y:0},{x:30,y:0},{x:33,y:10},{x:31,y:20},{x:2,y:21},{x:0,y:10},{x:0,y:0}
  ];
  let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
  for (const p of polygon) {
    minX=Math.min(minX,p.x);maxX=Math.max(maxX,p.x);
    minY=Math.min(minY,p.y);maxY=Math.max(maxY,p.y);
  }
  const pond = {
    id:'demo', name:'Étang démo (30×21m)',
    // Un point quelconque en France (pas {lat:0,lng:0} — "null island", en pleine mer,
    // hors de la couverture d'IGN Géoportail : les tuiles y renvoient 404 même une fois
    // le rendu Leaflet correct, ce qui ressemble à tort à un bug). Position générique,
    // sans rapport avec un étang réel.
    origin:{lat:46.8, lng:2.5}, polygon,
    area: polygonArea(polygon),
    cells: generateGrid(polygon),
    work:{completedCells:[],volumePumped:0,elapsedSec:0,energyWh:0},
    selections:[],
    lastUsed:Date.now(),
    bbox:{minX,maxX,minY,maxY},
    hoseAnchor: nearestPointOnPolygon(polygon, minX, (minY + maxY) / 2),
  };
  const idx = state.ponds.findIndex(p => p.id==='demo');
  if (idx !== -1) state.ponds[idx] = pond; else state.ponds.push(pond);
  savePonds();
  loadPond(pond);
}

// ============================================================
// TOAST
// ============================================================
let toastTimeout = null;
function showToast(msg, type='') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = `toast${type?' toast-'+type:''}`;
  el.style.display = 'block';
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => el.style.display='none', 3200);
}

// ============================================================
// COORDINATE CONVERSION — local ↔ GPS
// ============================================================
// {lat:0, lng:0} est une origine valide (voir metersToLatLng) — centralisé ici pour ne
// pas répéter le même test de fausse "origine absente" à chaque site d'appel.
function isValidOrigin(o) {
  return !!o && typeof o.lat === 'number' && typeof o.lng === 'number' && !Number.isNaN(o.lat) && !Number.isNaN(o.lng);
}

// Comme `value ?? fallback`, mais rejette aussi NaN (pas seulement null/undefined) — utilisé pour
// la position robot reçue de Firestore (télémétrie GPS réelle, snapshot de simulation, reprise
// après déconnexion) : une lecture GPS invalide (pas de fix RTK, etc.) ou une valeur déjà corrompue
// dans le document ne doit jamais remplacer la dernière position connue par du NaN, qui se
// propagerait ensuite indéfiniment (poison silencieux : `NaN ?? x` vaut NaN, pas x).
function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function metersToLatLng(x, y) {
  if (!isValidOrigin(state.pond?.origin)) return null;
  // x/y invalides (position robot pas encore connue — nouvel étang, premier fix GPS pas encore
  // reçu, etc.) doivent aussi être rejetés ici, pas seulement l'origine : sinon un lat/lng NaN
  // ressort quand même de cette fonction (objet non-null, donc pas filtré par les `if (!ll)
  // return`/`.filter(Boolean)` de ses appelants) et fait planter Leaflet plus loin
  // (setLatLngs → "Invalid LatLng object: (NaN, NaN)").
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const { lat: lat0, lng: lng0 } = state.pond.origin;
  return {
    lat: lat0 + y / 110540,
    lng: lng0 + x / (Math.cos(lat0 * Math.PI / 180) * 111320),
  };
}

// ============================================================
// LEAFLET SATELLITE MAP
// ============================================================

// Fonds de carte disponibles
const MAP_STYLES = {
  esri: {
    label: 'Esri',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    labels: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
    attribution: '© Esri World Imagery',
    maxNativeZoom: 19,
  },
  ign_ortho: {
    label: 'IGN Photo',
    url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image%2Fjpeg',
    labels: null,
    attribution: '© IGN Géoportail',
    // La résolution réelle de la BD ORTHO ne couvre pas le zoom 21 partout
    // (zones rurales) — au-delà, le WMTS renvoie des tuiles vides. On
    // plafonne à 19 (couverture fiable) et on laisse Leaflet suréchantillonner.
    maxNativeZoom: 19,
  },
  ign_plan: {
    label: 'IGN Plan',
    url: 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image%2Fpng',
    labels: null,
    attribution: '© IGN Géoportail',
    maxNativeZoom: 19,
  },
};

let _currentMapStyle   = 'ign_ortho'; // IGN Ortho — meilleure résolution qu'Esri sur le territoire français
let _baseTileLayerDash = null;   // tableau de bord
let _labelsLayerDash   = null;

function setMapStyle(styleKey) {
  _currentMapStyle = styleKey;
  const style = MAP_STYLES[styleKey];
  if (!style) return;

  // Mettre à jour tous les boutons .map-style-btn
  document.querySelectorAll('.map-style-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.style === styleKey)
  );

  // Fonction utilitaire pour changer le fond sur une map Leaflet
  function applyStyle(lmap, tileRef, labelsRef) {
    if (!lmap) return { tile: tileRef, labels: labelsRef };
    if (tileRef)   { lmap.removeLayer(tileRef);   tileRef   = null; }
    if (labelsRef) { lmap.removeLayer(labelsRef); labelsRef = null; }
    tileRef = L.tileLayer(style.url, {
      attribution: style.attribution, maxZoom: 23, maxNativeZoom: style.maxNativeZoom,
    }).addTo(lmap);
    tileRef.bringToBack();
    if (style.labels) {
      labelsRef = L.tileLayer(style.labels, {
        attribution: '', maxZoom: 23, maxNativeZoom: style.maxNativeZoom, opacity: 0.65,
      }).addTo(lmap);
    }
    return { tile: tileRef, labels: labelsRef };
  }

  if (_leafletMapDash) {
    const r = applyStyle(_leafletMapDash, _baseTileLayerDash, _labelsLayerDash);
    _baseTileLayerDash = r.tile; _labelsLayerDash = r.labels;
  }
}

let _leafletMapDash      = null;
let _isZoomingMapDash    = false; // voir _isZoomingMap ci-dessus
let _baseLayersDash      = [];   // polygone de l'étang + ancre du tuyau
let _dynamicLayersDash   = [];   // robot + tuyau (mis à jour à chaque tick)
let _pathLayerDash       = [];   // parcours planifié
let _cellLayersDash      = [];   // cases (mise à jour rapide)
let _cellRectsDash       = [];   // références aux L.rectangle pour setStyle() rapide
let _cellRendererDash    = null; // canvas renderer partagé
let _robotSquareDash     = null;
let _robotPumpDash       = null;
let _robotArrowDash      = null;
let _gpsLabelMarkerDash  = null;
let _hoseAnchorMarkerDash = null;
let _hosePolylineDash    = null;
let _hoseOutlineDash     = null; // liseré sombre sous le tuyau, pour le contraste
let _depositZoneDash     = null; // zone de dépôt des sédiments
let _depositSegmentDash  = null; // segment de tuyau posé au sol, ancre → zone de dépôt
let _satModeDash         = true; // vue satellite par défaut

// Met à jour la courbe du tuyau sans tout reconstruire (appelé pendant le glisser de l'ancre)
function _refreshHosePolylineDash() {
  if (!_hosePolylineDash || !state.pond?.hoseAnchor) return;
  const pts = _hoseLatLngs(state.pond.hoseAnchor, hoseOutletPoint(state.robot));
  _hosePolylineDash.setLatLngs(pts);
  if (_hoseOutlineDash) _hoseOutlineDash.setLatLngs(pts);
  if (_depositSegmentDash && state.pond.depositZone) {
    const anchorLL = metersToLatLng(state.pond.hoseAnchor.x, state.pond.hoseAnchor.y);
    if (anchorLL) _depositSegmentDash.setLatLngs([[anchorLL.lat, anchorLL.lng], _depositSegmentDash.getLatLngs()[1]]);
  }
}

// Points lat/lng de la courbe du tuyau, pour un L.polyline
function _hoseLatLngs(anchor, robot) {
  return computeHoseCurvePoints(anchor, robot, 24, _hoseRequiredLenCache)
    .map(p => { const ll = metersToLatLng(p.x, p.y); return ll ? [ll.lat, ll.lng] : null; })
    .filter(Boolean);
}

// Zone de dépôt des sédiments en coordonnées géographiques — polygone + centroïde, pour
// le rendu Leaflet et le segment de tuyau (posé au sol, donc droit) qui la relie à l'ancre.
function _depositZoneLatLngs(depositZone) {
  const polyLL = depositZone.polygon
    .map(p => { const ll = metersToLatLng(p.x, p.y); return ll ? [ll.lat, ll.lng] : null; })
    .filter(Boolean);
  const centroidLL = metersToLatLng(depositZone.centroid.x, depositZone.centroid.y);
  return { polyLL, centroidLL };
}

// Coins des 4 flotteurs Rotax (2 pontons gauche/droite séparés par le couloir central, mêmes
// proportions réelles que le modèle détaillé de l'onglet Robot), tournés selon le cap — pas un
// simple carré. En coordonnées géographiques, pour que Leaflet le mette à l'échelle en continu
// pendant le zoom (contrairement à une icône de marqueur en pixels, qui reste figée pendant
// l'animation et ne se corrige qu'au relâchement, donnant l'impression que le robot ne suit pas
// l'échelle). Renvoie plusieurs anneaux (un par flotteur) pour un seul L.polygon multi-parties,
// aussi simple à mettre à jour (un seul setLatLngs) qu'un carré unique.
function _robotSquareLatLngs(cx, cy, headingDeg) {
  const hRad = (headingDeg || 0) * Math.PI / 180;
  function toWorld(lx, ly) {
    return {
      x: cx + lx * Math.cos(hRad) + ly * Math.sin(hRad),
      y: cy - lx * Math.sin(hRad) + ly * Math.cos(hRad),
    };
  }
  const rings = [];
  for (const [fx, fy] of [
    [ROBOT_REAL_FLOAT_CENTER_X, ROBOT_REAL_FLOAT_CENTER_Y], [-ROBOT_REAL_FLOAT_CENTER_X, ROBOT_REAL_FLOAT_CENTER_Y],
    [ROBOT_REAL_FLOAT_CENTER_X, -ROBOT_REAL_FLOAT_CENTER_Y], [-ROBOT_REAL_FLOAT_CENTER_X, -ROBOT_REAL_FLOAT_CENTER_Y],
  ]) {
    const ring = [
      [fx - ROBOT_REAL_FLOAT_HALF_X, fy - ROBOT_REAL_FLOAT_HALF_Y], [fx + ROBOT_REAL_FLOAT_HALF_X, fy - ROBOT_REAL_FLOAT_HALF_Y],
      [fx + ROBOT_REAL_FLOAT_HALF_X, fy + ROBOT_REAL_FLOAT_HALF_Y], [fx - ROBOT_REAL_FLOAT_HALF_X, fy + ROBOT_REAL_FLOAT_HALF_Y],
    ].map(([lx, ly]) => { const w = toWorld(lx, ly); const ll = metersToLatLng(w.x, w.y); return ll ? [ll.lat, ll.lng] : null; });
    if (ring.every(Boolean)) rings.push(ring);
  }
  return rings;
}

// Segment du centre vers la pointe de la flèche de cap, un peu au-delà de l'avant du robot
function _robotArrowLatLngs(cx, cy, headingDeg) {
  const rad = (headingDeg || 0) * Math.PI / 180;
  const len = ROBOT_REAL_HALF_Y * 1.3;
  const tipX = cx + Math.sin(rad) * len, tipY = cy + Math.cos(rad) * len;
  const a = metersToLatLng(cx, cy), b = metersToLatLng(tipX, tipY);
  return (a && b) ? [[a.lat, a.lng], [b.lat, b.lng]] : null;
}

// ── Dashboard satellite view ─────────────────────────────────────────────────

// Fonction utilitaire : couleur/opacité d'une case
function _cellStyle(cell) {
  if (cell.completed) return { color: '#10b981', fillColor: '#10b981', fillOpacity: 0.65, opacity: 0.4 };
  if (cell.selected)  return { color: '#0ea5e9', fillColor: '#0ea5e9', fillOpacity: 0.25, opacity: 0.15 };
  // Case physiquement inatteignable (trop proche de la berge pour la pompe centrée du robot) —
  // hachures rouges discrètes pour la distinguer d'une simple case non sélectionnée.
  if (cell.reachable === false) return { color: '#ef4444', fillColor: '#ef4444', fillOpacity: 0.12, opacity: 0.35, dashArray: '3,3' };
  return { color: '#ffffff', fillColor: '#ffffff', fillOpacity: 0.05, opacity: 0.03 };
}

// Mise à jour légère : change seulement les styles (appelé à chaque tick)
function _updateCellStylesDash() {
  for (let i = 0; i < _cellRectsDash.length; i++) {
    if (state.cells[i]) _cellRectsDash[i].setStyle(_cellStyle(state.cells[i]));
  }
}

// Rebuild complet (chargement d'étang ou changement de sélection)
function _rebuildCellLayersDash() {
  for (const l of _cellLayersDash) { try { _leafletMapDash.removeLayer(l); } catch {} }
  _cellLayersDash.length = 0;
  _cellRectsDash.length  = 0;
  if (!state.pond) return;
  if (!_cellRendererDash) _cellRendererDash = L.canvas({ padding: 0.5 });
  const cs = params.cellSize;
  for (const cell of state.cells) {
    const sw = metersToLatLng(cell.cx - cs/2, cell.cy - cs/2);
    const ne = metersToLatLng(cell.cx + cs/2, cell.cy + cs/2);
    if (!sw || !ne) continue;
    const rect = L.rectangle([[sw.lat, sw.lng],[ne.lat, ne.lng]], {
      renderer: _cellRendererDash, weight: 0.5, ..._cellStyle(cell),
    }).addTo(_leafletMapDash);
    _cellLayersDash.push(rect);
    _cellRectsDash.push(rect);
  }
}

// Redessine la base (polygone) — appelé lors du chargement de l'étang
function _rebuildBaseLayersDash() {
  for (const l of _baseLayersDash) { try { _leafletMapDash.removeLayer(l); } catch {} }
  _baseLayersDash.length = 0;
  if (!state.pond) return;
  const origin = state.pond.origin;
  if (!isValidOrigin(origin)) return;

  const polyLL = state.pond.polygon.map(p => { const ll = metersToLatLng(p.x, p.y); return [ll.lat, ll.lng]; });
  const poly = L.polygon(polyLL, { color: '#0ea5e9', weight: 2, fillColor: '#0ea5e9', fillOpacity: 0.07 }).addTo(_leafletMapDash);
  _baseLayersDash.push(poly);

  // Ancre du tuyau d'évacuation — poignée déplaçable à la main, reprojetée sur la berge
  _hoseAnchorMarkerDash = null;
  if (state.pond.hoseAnchor) {
    const aLL = metersToLatLng(state.pond.hoseAnchor.x, state.pond.hoseAnchor.y);
    if (aLL) {
      const anchorIcon = L.divIcon({ html: '<div class="hose-anchor-leaf"></div>', className: '', iconSize: [18,18], iconAnchor: [9,9] });
      _hoseAnchorMarkerDash = L.marker([aLL.lat, aLL.lng], { icon: anchorIcon, draggable: true, zIndexOffset: 950 }).addTo(_leafletMapDash);
      _hoseAnchorMarkerDash.on('drag', e => {
        const local = latLngToMeters(e.target.getLatLng().lat, e.target.getLatLng().lng, origin.lat, origin.lng);
        const snapped = nearestPointOnPolygon(state.pond.polygon, local.x, local.y);
        state.pond.hoseAnchor = snapped;
        const sLL = metersToLatLng(snapped.x, snapped.y);
        if (sLL) e.target.setLatLng([sLL.lat, sLL.lng]);
        _refreshHosePolylineDash();
      });
      _hoseAnchorMarkerDash.on('dragend', () => { saveWork(); updateHoseLengthDisplay(); });
      _baseLayersDash.push(_hoseAnchorMarkerDash);
    }
  }

  // Zone de dépôt des sédiments + segment de tuyau posé au sol (droit, pas ondulé) qui
  // relie l'ancre à son centroïde.
  _depositZoneDash = null; _depositSegmentDash = null;
  if (state.pond.depositZone) {
    const { polyLL: dzLL, centroidLL } = _depositZoneLatLngs(state.pond.depositZone);
    if (dzLL.length > 2) {
      _depositZoneDash = L.polygon(dzLL, { color: '#92400e', weight: 2, fillColor: '#92400e', fillOpacity: 0.3 }).addTo(_leafletMapDash);
      _baseLayersDash.push(_depositZoneDash);
    }
    const anchorLL = metersToLatLng(state.pond.hoseAnchor.x, state.pond.hoseAnchor.y);
    if (anchorLL && centroidLL) {
      _depositSegmentDash = L.polyline([[anchorLL.lat, anchorLL.lng], [centroidLL.lat, centroidLL.lng]], {
        color: '#f97316', weight: 4, opacity: 0.9,
      }).addTo(_leafletMapDash);
      _baseLayersDash.push(_depositSegmentDash);
    }
  }

  // La coupe verticale flotte en haut à droite du canvas : on réserve sa largeur côté droit
  // pour garder l'étang centré côté gauche, jamais masqué dessous.
  const widget   = document.getElementById('sectionWidget');
  const rightPad = 40 + (widget ? widget.offsetWidth + 20 : 0);
  _leafletMapDash.fitBounds(poly.getBounds(), { paddingTopLeft: [40, 40], paddingBottomRight: [rightPad, 40] });
}

// (Re)crée le robot + le tuyau — appelé au chargement de l'étang, changement de style,
// PAS à chaque tick (voir _updateDynamicLayersDashPosition ci-dessous pour ça).
function _rebuildDynamicLayersDash() {
  for (const l of _dynamicLayersDash) { try { _leafletMapDash.removeLayer(l); } catch {} }
  _dynamicLayersDash.length = 0;
  _robotSquareDash = null; _robotPumpDash = null; _robotArrowDash = null; _gpsLabelMarkerDash = null;
  if (!state.pond) return;
  const origin = state.pond.origin;
  if (!isValidOrigin(origin)) return;

  const robotLL = metersToLatLng(state.robot.x, state.robot.y);
  if (!robotLL) return;

  // Robot — polygone/cercle/ligne géographiques, mis à l'échelle réelle en continu par Leaflet
  // pendant le zoom (une icône en pixels resterait figée pendant l'animation).
  const sq = _robotSquareLatLngs(state.robot.x, state.robot.y, state.robot.heading);
  if (sq.length > 2) {
    _robotSquareDash = L.polygon(sq, { color: '#fff', weight: 3, fillColor: '#f59e0b', fillOpacity: 0.55 }).addTo(_leafletMapDash);
    _dynamicLayersDash.push(_robotSquareDash);
  }
  _robotPumpDash = L.circle([robotLL.lat, robotLL.lng], {
    radius: ROBOT_SIZE * 0.18, color: '#fff', weight: 1.5,
    fillColor: state.robot.pumpState === 'pumping' ? '#10b981' : 'rgba(16,185,129,0.5)', fillOpacity: 0.9,
  }).addTo(_leafletMapDash);
  _dynamicLayersDash.push(_robotPumpDash);
  const arrow = _robotArrowLatLngs(state.robot.x, state.robot.y, state.robot.heading);
  if (arrow) {
    _robotArrowDash = L.polyline(arrow, { color: '#fff', weight: 3 }).addTo(_leafletMapDash);
    _dynamicLayersDash.push(_robotArrowDash);
  }

  // Position GPS
  const gpsIcon = L.divIcon({
    html: `<div class="gps-pos-leaf">${robotLL.lat.toFixed(6)}, ${robotLL.lng.toFixed(6)}</div>`,
    className: '', iconSize: [160,18], iconAnchor: [80,-18],
  });
  _gpsLabelMarkerDash = L.marker([robotLL.lat, robotLL.lng], { icon: gpsIcon, zIndexOffset: 900 }).addTo(_leafletMapDash);
  _dynamicLayersDash.push(_gpsLabelMarkerDash);

  // Tuyau d'évacuation flottant — courbe de l'ancre (berge, déplaçable) au robot
  _hosePolylineDash = null; _hoseOutlineDash = null;
  if (state.pond.hoseAnchor) {
    const hosePts = _hoseLatLngs(state.pond.hoseAnchor, hoseOutletPoint(state.robot));
    if (hosePts.length > 1) {
      _hoseOutlineDash = L.polyline(hosePts, { color: '#000', weight: 7, opacity: 0.4, lineCap: 'round' }).addTo(_leafletMapDash);
      _dynamicLayersDash.push(_hoseOutlineDash);
      _hosePolylineDash = L.polyline(hosePts, { color: '#f97316', weight: 4, opacity: 0.95, lineCap: 'round' }).addTo(_leafletMapDash);
      _dynamicLayersDash.push(_hosePolylineDash);
    }
  }
  _robotSquareDash?.bringToFront(); _robotPumpDash?.bringToFront(); _robotArrowDash?.bringToFront();
}

// Mise à jour légère appelée à chaque tick : repositionne les couches existantes (setLatLngs/
// setStyle) au lieu de les détruire et recréer — bien moins coûteux, et surtout ne crée jamais
// de nouvelle couche Leaflet pendant une transition de zoom en cours.
function _updateDynamicLayersDashPosition() {
  if (!_leafletMapDash || !state.pond || !_robotSquareDash) return;
  const r = state.robot;
  const robotLL = metersToLatLng(r.x, r.y);
  if (!robotLL) return;

  const sq = _robotSquareLatLngs(r.x, r.y, r.heading);
  if (sq.length > 2) _robotSquareDash.setLatLngs(sq);
  if (_robotPumpDash) {
    _robotPumpDash.setLatLng([robotLL.lat, robotLL.lng]);
    _robotPumpDash.setStyle({ fillColor: r.pumpState === 'pumping' ? '#10b981' : 'rgba(16,185,129,0.5)' });
  }
  const arrow = _robotArrowLatLngs(r.x, r.y, r.heading);
  if (arrow && _robotArrowDash) _robotArrowDash.setLatLngs(arrow);

  if (_gpsLabelMarkerDash) {
    _gpsLabelMarkerDash.setLatLng([robotLL.lat, robotLL.lng]);
    const el = _gpsLabelMarkerDash.getElement()?.querySelector('.gps-pos-leaf');
    if (el) el.textContent = `${robotLL.lat.toFixed(6)}, ${robotLL.lng.toFixed(6)}`;
  }

  if (state.pond.hoseAnchor) {
    const pts = _hoseLatLngs(state.pond.hoseAnchor, hoseOutletPoint(state.robot));
    if (_hosePolylineDash) _hosePolylineDash.setLatLngs(pts);
    if (_hoseOutlineDash)  _hoseOutlineDash.setLatLngs(pts);
  }
}

// Redessine le parcours planifié
function _rebuildPathLayerDash() {
  for (const l of _pathLayerDash) { try { _leafletMapDash.removeLayer(l); } catch {} }
  _pathLayerDash.length = 0;
  if (!state.pond || state.plannedPath.length < 2) return;
  const origin = state.pond.origin;
  if (!isValidOrigin(origin)) return;

  const latlngs = [];
  for (const idx of state.plannedPath) {
    const cell = state.cells[idx]; if (!cell) continue;
    const ll = metersToLatLng(cell.cx, cell.cy); if (!ll) continue;
    latlngs.push([ll.lat, ll.lng]);
  }
  if (latlngs.length > 1) {
    _pathLayerDash.push(L.polyline(latlngs, { color: 'rgba(251,191,36,0.6)', weight: 1.5, dashArray: '4,4' }).addTo(_leafletMapDash));
  }
}

// Handlers de sélection : clic = case unique, drag = rectangle
function _addSelectionHandlersDash() {
  let _startLL = null, _startPt = null, _selRectLayer = null;

  _leafletMapDash.on('mousedown', e => {
    // Le tracé d'étang/zone de dépôt (Leaflet.draw) est actif sur cette même carte — sans
    // cette garde, ce gestionnaire de sélection rectangle (mousedown/mousemove/mouseup, avec
    // son propre disable()/enable() de map.dragging) entre en concurrence avec la gestion
    // interne des sommets de Leaflet.draw et fait clore le polygone prématurément après
    // seulement 2-3 clics au lieu d'attendre la validation explicite de l'utilisateur.
    if (_drawTool && _drawTool._enabled) return;
    if (state.view.mode !== 'select' || e.originalEvent.button !== 0) return;
    _startLL = e.latlng;
    _startPt = e.containerPoint;
    _leafletMapDash.dragging.disable();
    e.originalEvent.preventDefault();
  });

  _leafletMapDash.on('mousemove', e => {
    if (!_startLL) return;
    if (_selRectLayer) _leafletMapDash.removeLayer(_selRectLayer);
    _selRectLayer = L.rectangle([_startLL, e.latlng], {
      color: '#0ea5e9', weight: 1.5, fillColor: '#0ea5e9', fillOpacity: 0.08,
      dashArray: '5,4', interactive: false,
    }).addTo(_leafletMapDash);
  });

  _leafletMapDash.on('mouseup', e => {
    if (!_startLL) return;
    if (_selRectLayer) { _leafletMapDash.removeLayer(_selRectLayer); _selRectLayer = null; }
    _leafletMapDash.dragging.enable();

    const origin = state.pond?.origin; if (!origin) { _startLL = null; return; }
    const dx = Math.abs(e.containerPoint.x - _startPt.x);
    const dy = Math.abs(e.containerPoint.y - _startPt.y);
    const hcs = params.cellSize / 2;

    if (dx > 8 || dy > 8) {
      // Sélection rectangle
      const swLL = { lat: Math.min(_startLL.lat, e.latlng.lat), lng: Math.min(_startLL.lng, e.latlng.lng) };
      const neLL = { lat: Math.max(_startLL.lat, e.latlng.lat), lng: Math.max(_startLL.lng, e.latlng.lng) };
      const sw = latLngToMeters(swLL.lat, swLL.lng, origin.lat, origin.lng);
      const ne = latLngToMeters(neLL.lat, neLL.lng, origin.lat, origin.lng);
      let changed = false;
      for (const cell of state.cells) {
        if (cell.reachable === false) continue;
        if (cell.cx + hcs > sw.x && cell.cx - hcs < ne.x && cell.cy + hcs > sw.y && cell.cy - hcs < ne.y) {
          cell.selected = true; changed = true;
        }
      }
      if (changed) { _rebuildCellLayersDash(); renderAllPondCanvases(); debouncedSaveSelection(); }
    } else {
      // Clic simple — bascule une case
      const local = latLngToMeters(e.latlng.lat, e.latlng.lng, origin.lat, origin.lng);
      const cell = state.cells.find(c => Math.abs(c.cx - local.x) <= hcs && Math.abs(c.cy - local.y) <= hcs);
      if (cell && cell.reachable !== false) { cell.selected = !cell.selected; _rebuildCellLayersDash(); renderAllPondCanvases(); debouncedSaveSelection(); }
    }
    _startLL = null; _startPt = null;
  });

  // Annule si la souris quitte la carte
  _leafletMapDash.getContainer().addEventListener('mouseleave', () => {
    if (_selRectLayer) { _leafletMapDash.removeLayer(_selRectLayer); _selRectLayer = null; }
    if (_startLL) { _leafletMapDash.dragging.enable(); _startLL = null; }
  });
}

function initLeafletMapDash() {
  if (_leafletMapDash) { setTimeout(() => _leafletMapDash.invalidateSize(), 50); return; }
  const container = document.getElementById('leaflet-container-dash');
  if (!container || typeof L === 'undefined') return;

  _leafletMapDash = L.map('leaflet-container-dash', { zoomControl: false });
  // Leaflet a besoin d'une vue (centre/zoom) déjà établie avant qu'on puisse lui ajouter le
  // moindre calque vectoriel (polygone de l'étang) — sinon il plante en interne,
  // silencieusement — c'était la vraie cause de "la carte n'affiche rien".
  _leafletMapDash.setView([0, 0], 2);

  const styleDash = MAP_STYLES[_currentMapStyle];
  _baseTileLayerDash = L.tileLayer(styleDash.url, { attribution: styleDash.attribution, maxZoom: 23, maxNativeZoom: styleDash.maxNativeZoom }).addTo(_leafletMapDash);
  if (styleDash.labels) {
    _labelsLayerDash = L.tileLayer(styleDash.labels, { attribution: '', maxZoom: 23, maxNativeZoom: styleDash.maxNativeZoom, opacity: 0.65 }).addTo(_leafletMapDash);
  }
  L.control.zoom({ position: 'bottomright' }).addTo(_leafletMapDash);
  _leafletMapDash.on('zoomstart', () => { _isZoomingMapDash = true; });
  _leafletMapDash.on('zoomend', () => {
    _isZoomingMapDash = false;
    if (!_satModeDash) return;
    if (_robotSquareDash) _updateDynamicLayersDashPosition();
    else _rebuildDynamicLayersDash();
  });

  _rebuildLeafletDashLayers();
  _addSelectionHandlersDash();
}

// Un throw dans une étape (ex. polygone/case avec des coordonnées invalides) ne doit pas
// empêcher les suivantes de s'exécuter — sinon une carte satellite "n'affiche rien du tout"
// (ni tuiles, ni polygone, ni robot) et rien dans la console n'indique pourquoi. Chaque étape
// est isolée et son échec journalisé avec une étiquette claire pour un diagnostic rapide.
function _rebuildLeafletDashLayers() {
  for (const [label, fn] of [
    ['base',    _rebuildBaseLayersDash],
    ['cells',   _rebuildCellLayersDash],
    ['path',    _rebuildPathLayerDash],
    ['dynamic', _rebuildDynamicLayersDash],
  ]) {
    try { fn(); } catch (err) { console.error(`[leaflet-dash] échec de la construction "${label}":`, err); }
  }
}

function updateLeafletOverlayDash() {
  if (!_leafletMapDash) return;
  _rebuildLeafletDashLayers();
}

function updateRobotMarkerDash() {
  if (!_satModeDash || !_leafletMapDash || _isZoomingMapDash) return;
  if (_robotSquareDash) _updateDynamicLayersDashPosition();
  else _rebuildDynamicLayersDash();
  _updateCellStylesDash();
}

function toggleSatelliteViewDash(on) {
  _satModeDash = on;
  document.getElementById('btnSatViewDash')?.classList.toggle('active', on);
  document.getElementById('btnSchemaViewDash')?.classList.toggle('active', !on);

  const canvas      = document.getElementById('dashPondCanvas');
  const leafletDiv  = document.getElementById('leaflet-container-dash');
  const schemaZoom  = document.getElementById('dashSchemaZoom');

  const styleGroupDash = document.getElementById('dashMapStyleGroup');

  if (on) {
    if (canvas)          canvas.style.visibility = 'hidden';
    if (leafletDiv)      leafletDiv.style.display = 'block';
    if (schemaZoom)      schemaZoom.style.display = 'none';
    if (styleGroupDash)  styleGroupDash.style.display = '';
    if (_leafletMapDash) _applyModeToLeafletDash();
    if (!_leafletMapDash) initLeafletMapDash();
    else { updateLeafletOverlayDash(); setTimeout(() => _leafletMapDash.invalidateSize(), 100); }
  } else {
    if (leafletDiv)     leafletDiv.style.display = 'none';
    if (canvas)         canvas.style.visibility = '';
    if (schemaZoom)     schemaZoom.style.display = '';
    if (styleGroupDash) styleGroupDash.style.display = 'none';
    // Pendant que ce canvas était masqué (visibility:hidden), renderAllPondCanvases() l'a
    // délibérément ignoré (voir _isCanvasActuallyVisible) — il peut donc afficher un contenu
    // périmé au moment où il redevient visible ; on le redessine explicitement ici.
    if (canvas) renderPondCanvas(canvas);
  }
}

function _applyModeToLeafletDash() {
  if (!_leafletMapDash) return;
  if (state.view.mode === 'select') {
    _leafletMapDash.dragging.disable();
    _leafletMapDash.getContainer().style.cursor = 'crosshair';
  } else {
    _leafletMapDash.dragging.enable();
    _leafletMapDash.getContainer().style.cursor = 'grab';
  }
}

// ============================================================
// TRACÉ D'ÉTANG RÉEL — recherche d'adresse + dessin du contour / zone de dépôt
// Onglet Tableau de bord, vue Satellite uniquement (besoin de voir le terrain pour tracer).
// ============================================================

// ── Recherche d'adresse (API Adresse — data.gouv.fr, gratuite, sans clé) ──
// Port du bloc équivalent de site-vandaele/js/estimation.js (même API, même UX).
let _addrDebounce = null, _addrFocusIndex = -1, _addrResults = [];

function centerCarteMapOn(lat, lng, zoom = 18) {
  if (!_leafletMapDash) return;
  _leafletMapDash.setView([lat, lng], zoom);
  _leafletMapDash.invalidateSize();
}

function _addrRenderDropdown(features) {
  const dropdown = document.getElementById('drawAddressDropdown');
  if (!dropdown) return;
  _addrResults = features;
  _addrFocusIndex = -1;
  if (!features.length) { dropdown.classList.remove('open'); dropdown.innerHTML = ''; return; }
  dropdown.innerHTML = features.map((f, i) => {
    const p = f.properties;
    const icon = p.type === 'municipality' ? '🏘️' : p.type === 'street' ? '🛣️' : '📍';
    return `<li data-idx="${i}"><span class="ac-icon">${icon}</span><span><span class="ac-main">${p.name || p.label}</span><br><span class="ac-sub">${p.postcode || ''} ${p.city || ''}</span></span></li>`;
  }).join('');
  dropdown.classList.add('open');
  dropdown.querySelectorAll('li').forEach(li => {
    li.addEventListener('mousedown', e => { e.preventDefault(); _addrSelect(parseInt(li.dataset.idx)); });
  });
}

function _addrSelect(idx) {
  const f = _addrResults[idx];
  if (!f) return;
  const input = document.getElementById('drawAddressInput');
  const dropdown = document.getElementById('drawAddressDropdown');
  if (input) input.value = f.properties.label;
  if (dropdown) { dropdown.classList.remove('open'); dropdown.innerHTML = ''; }
  _addrResults = [];
  const [lng, lat] = f.geometry.coordinates;
  centerCarteMapOn(lat, lng, 18);
}

function _addrUpdateFocus() {
  const dropdown = document.getElementById('drawAddressDropdown');
  if (!dropdown) return;
  const items = dropdown.querySelectorAll('li');
  items.forEach((li, i) => li.classList.toggle('focused', i === _addrFocusIndex));
  if (_addrFocusIndex >= 0 && items[_addrFocusIndex]) items[_addrFocusIndex].scrollIntoView({ block: 'nearest' });
}

function initAddressSearch() {
  const input = document.getElementById('drawAddressInput');
  const dropdown = document.getElementById('drawAddressDropdown');
  if (!input || !dropdown || input.dataset.bound) return;
  input.dataset.bound = '1';

  input.addEventListener('input', () => {
    const q = input.value.trim();
    clearTimeout(_addrDebounce);
    if (q.length < 3) { dropdown.classList.remove('open'); dropdown.innerHTML = ''; return; }
    dropdown.innerHTML = '<li class="autocomplete-loading">Recherche en cours…</li>';
    dropdown.classList.add('open');
    _addrDebounce = setTimeout(async () => {
      try {
        const url = `https://api-adresse.data.gouv.fr/search/?q=${encodeURIComponent(q)}&limit=6&autocomplete=1`;
        const res = await fetch(url);
        const data = await res.json();
        _addrRenderDropdown(data.features || []);
      } catch { dropdown.classList.remove('open'); dropdown.innerHTML = ''; }
    }, 280);
  });

  input.addEventListener('keydown', e => {
    const items = dropdown.querySelectorAll('li');
    if (!dropdown.classList.contains('open') || !items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); _addrFocusIndex = Math.min(_addrFocusIndex + 1, items.length - 1); _addrUpdateFocus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); _addrFocusIndex = Math.max(_addrFocusIndex - 1, 0); _addrUpdateFocus(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (_addrFocusIndex >= 0) _addrSelect(_addrFocusIndex); else if (_addrResults.length) _addrSelect(0); }
    else if (e.key === 'Escape') { dropdown.classList.remove('open'); dropdown.innerHTML = ''; }
  });

  document.addEventListener('click', e => {
    if (!input.contains(e.target) && !dropdown.contains(e.target)) dropdown.classList.remove('open');
  });
}

// ── Dessin (Leaflet.draw) ──────────────────────────────────────────────────
let _drawMode = null;             // null | 'contour' | 'deposit'
let _drawTool = null;             // instance L.Draw.Polygon partagée, créée une fois
let _draftLayer = null;           // aperçu de la forme en cours de tracé
let _draftContourLatLngs = null;  // sommets du dernier contour tracé, en attente de validation

function setDrawStatus(msg) { const el = document.getElementById('drawStatusBar'); if (el) el.textContent = msg; }

function _ensureDrawTool() {
  if (!_leafletMapDash || typeof L === 'undefined' || !L.Draw) return null;
  if (_drawTool) return _drawTool;

  _drawTool = new L.Draw.Polygon(_leafletMapDash, {
    allowIntersection: false,
    showArea: true,
    shapeOptions: { color: '#f97316', fillColor: '#f97316', fillOpacity: 0.15, weight: 2 },
    metric: true, feet: false,
  });

  // Fermeture fiable au clic sur le 1er sommet OU via le bouton "Terminer" — même pattern
  // que site-vandaele/js/estimation.js : disable() doit s'exécuter AVANT l'event CREATED,
  // sinon les guides de tracé restent visibles une fois la forme validée.
  _drawTool._finishShape = function() {
    const pts = (this._markers || []).map(m => m.getLatLng());
    if (pts.length < 3) return;
    this.disable();
    const layer = L.polygon([pts], { color: '#f97316', fillColor: '#f97316', fillOpacity: 0.15, weight: 2 });
    _leafletMapDash.fire(L.Draw.Event.CREATED, { layer, layerType: 'polygon' });
  };

  _leafletMapDash.on('draw:drawvertex', () => {
    if (!_drawTool._enabled || !_drawTool._markers || _drawTool._markers.length < 3) return;
    const firstMarker = _drawTool._markers[0];
    firstMarker.off('click').on('click', ev => { L.DomEvent.stop(ev); finishCurrentDrawing(); });
  });

  _leafletMapDash.on(L.Draw.Event.CREATED, _handleDrawCreated);
  return _drawTool;
}

function toggleDrawPondPanel(force) {
  const panel = document.getElementById('drawPondPanel');
  if (!panel) return;
  const open = force !== undefined ? force : panel.style.display === 'none';
  if (!open) { cancelDraw(); return; }

  if (!_satModeDash) toggleSatelliteViewDash(true);
  initAddressSearch();
  _drawMode = null;
  document.getElementById('drawAddressRow').style.display = '';
  document.getElementById('drawNameRow').style.display = 'none';
  document.getElementById('btnStartContour').style.display = '';
  document.getElementById('btnFinishDraw').style.display = 'none';
  setDrawStatus('Cliquez sur « Tracer le contour », puis délimitez l\'étang sur la carte.');
  panel.style.display = 'flex';
  // Tant qu'aucun étang n'est chargé (cas normal : on est justement en train d'en dessiner
  // un), l'état vide reste affiché par-dessus la carte (z-index) et intercepte tous les
  // clics destinés à l'outil de tracé. On le masque explicitement pendant le tracé —
  // updateUI() le réaffichera normalement si jamais le tracé est annulé sans étang créé.
  const emptyState = document.getElementById('dashCanvasEmptyState');
  if (emptyState) emptyState.style.display = 'none';
}

function openDrawPondFromEmptyState() {
  toggleSatelliteViewDash(true);
  toggleDrawPondPanel(true);
}

// Point d'entrée depuis l'onglet Étangs — le tracé se fait directement sur la carte du
// tableau de bord (en vue satellite) plutôt que sur un onglet Carte séparé, pour n'avoir
// jamais qu'une seule carte Leaflet active à la fois. Enveloppé dans un try/catch : mieux
// vaut un message d'erreur visible qu'un clic silencieusement sans effet.
function goToDrawPond() {
  try {
    setActiveTab('dashboard');
    openDrawPondFromEmptyState();
  } catch (err) {
    console.error('[goToDrawPond]', err);
    showToast('Erreur lors de l\'ouverture du tracé — voir la console', 'error');
  }
}

// Point d'entrée depuis une fiche de l'onglet Étangs — charge l'étang si besoin, bascule
// sur le tableau de bord en vue satellite et lance directement le tracé de sa zone de dépôt.
function startDepositZoneForPond(id) {
  try {
    const pond = state.ponds.find(p => p.id === id);
    if (!pond) { showToast('Étang introuvable', 'error'); return; }
    if (state.pond?.id !== id) loadPond(pond);
    setActiveTab('dashboard');
    toggleSatelliteViewDash(true);
    startDepositZoneDraw();
  } catch (err) {
    console.error('[startDepositZoneForPond]', err);
    showToast('Erreur lors de l\'ouverture du tracé — voir la console', 'error');
  }
}

function startContourDraw() {
  const tool = _ensureDrawTool();
  if (!tool) { showToast('Passez en vue Satellite pour dessiner', 'error'); return; }
  _drawMode = 'contour';
  _draftContourLatLngs = null;
  if (_draftLayer) { _leafletMapDash.removeLayer(_draftLayer); _draftLayer = null; }
  document.getElementById('drawNameRow').style.display = 'none';
  document.getElementById('btnStartContour').style.display = 'none';
  document.getElementById('btnFinishDraw').style.display = '';
  setDrawStatus('📐 Cliquez pour placer les sommets du contour. Cliquez sur le 1er point ou sur « Terminer » pour fermer.');
  tool.enable();
}

// Actif dès qu'un étang est chargé (dessiné ou importé en KML) — retrace la zone de dépôt
// existante si besoin, pas de drag-and-drop d'une forme entière après coup (hors scope).
function startDepositZoneDraw() {
  if (!state.pond) { showToast('Chargez ou dessinez un étang d\'abord', 'error'); return; }
  const tool = _ensureDrawTool();
  if (!tool) { showToast('Passez en vue Satellite pour dessiner', 'error'); return; }
  if (!_satModeDash) toggleSatelliteViewDash(true);
  _drawMode = 'deposit';
  const panel = document.getElementById('drawPondPanel');
  if (panel) panel.style.display = 'flex';
  document.getElementById('drawAddressRow').style.display = 'none';
  document.getElementById('drawNameRow').style.display = 'none';
  document.getElementById('btnStartContour').style.display = 'none';
  document.getElementById('btnFinishDraw').style.display = '';
  setDrawStatus('🎯 Délimitez la zone de dépôt des sédiments (là où ira le tuyau). Cliquez sur le 1er point ou sur « Terminer » pour fermer.');
  tool.enable();
}

function finishCurrentDrawing() {
  if (_drawTool && _drawTool._enabled) {
    if ((_drawTool._markers || []).length < 3) { setDrawStatus('⚠️ Tracez au moins 3 points.'); return; }
    _drawTool._finishShape();
  }
}

function cancelDraw() {
  if (_drawTool) _drawTool.disable();
  if (_draftLayer && _leafletMapDash) { _leafletMapDash.removeLayer(_draftLayer); _draftLayer = null; }
  _drawMode = null;
  _draftContourLatLngs = null;
  const panel = document.getElementById('drawPondPanel');
  if (panel) panel.style.display = 'none';
  // Restaure l'état vide (masqué pendant le tracé, voir toggleDrawPondPanel) si le tracé est
  // annulé sans qu'un étang n'ait été créé entre-temps.
  const emptyState = document.getElementById('dashCanvasEmptyState');
  if (emptyState) emptyState.style.display = state.pond ? 'none' : 'flex';
}

function _handleDrawCreated(e) {
  if (_draftLayer && _leafletMapDash) _leafletMapDash.removeLayer(_draftLayer);
  _draftLayer = e.layer.addTo(_leafletMapDash);

  const raw = e.layer.getLatLngs();
  const lls = Array.isArray(raw[0]) ? raw[0] : raw;

  if (_drawMode === 'contour') {
    const areaM2 = Math.round(L.GeometryUtil.geodesicArea(lls));
    // Garde-fou : generateGrid() construit une grille cols×rows à partir de la surface —
    // un tracé démesuré (carte pas recentrée, clic malheureux) produirait une grille de
    // plusieurs milliards de cases et fait planter l'onglet. 20 ha est déjà très généreux
    // pour un étang réel.
    if (areaM2 > 200000) {
      _leafletMapDash.removeLayer(_draftLayer);
      _draftLayer = null;
      document.getElementById('btnStartContour').style.display = '';
      document.getElementById('btnFinishDraw').style.display = 'none';
      setDrawStatus(`⚠️ Surface bien trop grande (${areaM2.toLocaleString('fr-FR')} m²) — vérifiez que la carte est bien centrée sur l'étang, puis retracez.`);
      return;
    }
    _draftContourLatLngs = lls.map(ll => ({ lat: ll.lat, lng: ll.lng }));
    document.getElementById('drawNameRow').style.display = '';
    document.getElementById('btnFinishDraw').style.display = 'none';
    setDrawStatus(`✅ Surface tracée : ${areaM2.toLocaleString('fr-FR')} m². Donnez un nom à l'étang puis validez.`);
  } else if (_drawMode === 'deposit') {
    const origin = state.pond.origin;
    const polygon = lls.map(ll => latLngToMeters(ll.lat, ll.lng, origin.lat, origin.lng));
    const cx = polygon.reduce((s,p) => s+p.x, 0) / polygon.length;
    const cy = polygon.reduce((s,p) => s+p.y, 0) / polygon.length;
    state.pond.depositZone = { polygon, centroid: { x: cx, y: cy } };
    state.pond.hoseAnchor  = nearestPointOnPolygon(state.pond.polygon, cx, cy);
    saveWork();
    updateHoseLengthDisplay();
    updateLeafletOverlayDash();
    renderAllPondCanvases();
    updatePondsList();
    cancelDraw();
    showToast('Zone de dépôt enregistrée — tuyau mis à jour', 'success');
  }
}

function confirmNewPond() {
  if (!_draftContourLatLngs || _draftContourLatLngs.length < 3) return;
  const nameInput = document.getElementById('drawPondNameInput');
  const name = (nameInput?.value || '').trim() || `Étang ${new Date().toLocaleDateString('fr-FR')}`;
  const origin = _draftContourLatLngs[0];
  const polygon = _draftContourLatLngs.map(ll => latLngToMeters(ll.lat, ll.lng, origin.lat, origin.lng));
  const first = polygon[0], last = polygon[polygon.length - 1];
  if (dist(first.x, first.y, last.x, last.y) > 0.1) polygon.push({ ...first });

  const pond = createPondFromKML({ name, polygon, origin });
  const idx = state.ponds.findIndex(p => p.name === pond.name);
  if (idx !== -1) state.ponds[idx] = pond; else state.ponds.push(pond);
  savePonds();

  if (_draftLayer && _leafletMapDash) { _leafletMapDash.removeLayer(_draftLayer); _draftLayer = null; }
  loadPond(pond);
  updatePondsList();
  cancelDraw();
  showToast(`Étang « ${pond.name} » créé (${pond.cells.length} cases)`, 'success');
}

// ============================================================
// INIT
// ============================================================
function init() {
  toggleSatelliteViewDash(true);
  loadPonds();
  try { const sp = localStorage.getItem('aquabot_params'); if (sp) Object.assign(params, JSON.parse(sp)); } catch {}
  try { const rp = localStorage.getItem('aquabot_robotProcurement'); if (rp) Object.assign(robotProcurement, JSON.parse(rp)); } catch {}
  try { const rc = localStorage.getItem('aquabot_robots_cache'); if (rc) { const cached = JSON.parse(rc); if (Array.isArray(cached) && cached.length) state.robots = cached; } } catch {}

  syncParamsToDOM();
  subscribeParams();
  subscribeRobotProcurement();
  subscribeRobots();
  subscribeRobotPresence();

  document.querySelectorAll('.nav-tab').forEach(btn => btn.addEventListener('click', () => setActiveTab(btn.dataset.tab)));

  initCanvasEvents();
  _initBathyCanvasSelectionEvents();
  _initBathy3DPanZoomEvents();
  _initDash3DPanZoomEvents();
  initBathyPaletteButtons();

  updatePondsList();
  updateUI();
  updateButtonStates();

  // Load last pond — only in local mode (cloud mode auto-loads via onSnapshot)
  if (!USE_CLOUD && state.ponds.length > 0) {
    const last = [...state.ponds].sort((a,b) => (b.lastUsed||0)-(a.lastUsed||0))[0];
    if (last) loadPond(last);
  }

  resizeSectionCanvas();
  renderSectionCanvas();

  // Aligne boutons et libellés sur le mode par défaut (Robot réel).
  setRobotMode(state.robotMode);
  updateMotorLabelsUI();
  try { toggleCtrlRobotDetails(localStorage.getItem('aquabot_ctrl_details_open') === '1'); } catch {}

  // Save on unload
  window.addEventListener('beforeunload', saveWork);
  window.addEventListener('resize', () => {
    resizeSectionCanvas(); renderSectionCanvas();
    if (_leafletMapBathy) _leafletMapBathy.invalidateSize();
    renderBathyCanvas();
    if (state.activeTab === 'robot') renderRobotScene();
  });

  // Réaffiche périodiquement l'état des boutons (léger, aucun accès réseau) pour que
  // "Démarrer" se réactive tout seul dès que le battement de cœur d'un pilote disparu devient
  // périmé (voir updateButtonStates) — sans ça, ça ne se rafraîchissait qu'au prochain
  // événement (snapshot ou clic), ce qui pouvait laisser le bouton bloqué en apparence.
  setInterval(() => { if (!state.sim.running) updateButtonStates(); }, 1000);

  document.addEventListener('visibilitychange', handleVisibilityChange);
}

// Un onglet mis en arrière-plan (écran éteint, changement d'appli sur mobile) continue de
// détenir le pilotage tant que ses écritures Firestore régulières (saveSimState(), toutes les
// ~200ms tant que state.sim.running est vrai) réaffirment son driverId — mais un onglet
// suffisamment longtemps en arrière-plan peut voir son intervalle ralenti au lieu d'arrêté, ou
// même sa connexion Firestore se couper puis se reconnecter par intermittence. Dans ce cas il
// peut resurgir de temps à autre et réaffirmer son driverId sans jamais avoir "vu" qu'un autre
// appareil avait légitimement repris la main pendant son absence — ce qui redonnait l'illusion
// que Démarrer, ailleurs, se grisait un instant avant de se redébloquer tout seul, sans jamais
// que le robot ne travaille vraiment. On arrête donc nous-mêmes explicitement la boucle locale
// dès la mise en arrière-plan (sans annoncer d'arrêt : les autres appareils reprendront après
// l'expiration normale du battement de cœur), puis on ne la relance qu'après avoir revérifié le
// pilotage au retour au premier plan.
async function handleVisibilityChange() {
  if (document.hidden) {
    if (state.sim.running && state.sim.intervalId) {
      clearInterval(state.sim.intervalId);
      state.sim.intervalId = null;
      state.sim.backgroundPaused = true;
    }
    return;
  }
  if (!state.sim.backgroundPaused) return;
  state.sim.backgroundPaused = false;
  if (!state.sim.running || !state.pond) return;
  const owns = !USE_CLOUD || await claimSimOwnership(state.pond.id, true);
  if (!owns) {
    // Un autre appareil a légitimement repris la main pendant notre absence — on redevient
    // simple suiveur, subscribeSimState() reflète déjà son état exact.
    state.sim.running = false;
    updateButtonStates();
    return;
  }
  state.sim.lastTick = performance.now();
  state.sim.intervalId = setInterval(simulationTick, SIM_TICK_MS);
}

window.addEventListener('DOMContentLoaded', init);
