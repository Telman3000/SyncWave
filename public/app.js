const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

const lobby = document.getElementById("lobby");
const roomView = document.getElementById("room");
const nameInput = document.getElementById("nameInput");
const roomInput = document.getElementById("roomInput");
const createBtn = document.getElementById("createBtn");
const joinBtn = document.getElementById("joinBtn");
const lobbyError = document.getElementById("lobbyError");
const roomCodeEl = document.getElementById("roomCode");
const statusBadge = document.getElementById("statusBadge");
const copyBtn = document.getElementById("copyBtn");
const shareBtn = document.getElementById("shareBtn");
const leaveBtn = document.getElementById("leaveBtn");
const remoteVideo = document.getElementById("remoteVideo");
const playerEmpty = document.getElementById("playerEmpty");
const playerHud = document.getElementById("playerHud");
const sharerLabel = document.getElementById("sharerLabel");
const fullscreenBtn = document.getElementById("fullscreenBtn");
const unmuteBtn = document.getElementById("unmuteBtn");
const peerList = document.getElementById("peerList");
const chatLog = document.getElementById("chatLog");
const chatForm = document.getElementById("chatForm");
const chatInput = document.getElementById("chatInput");

const state = {
  ws: null,
  peerId: null,
  roomId: null,
  name: "",
  peers: new Map(),
  sharerId: null,
  localStream: null,
  connections: new Map(),
  pendingCandidates: new Map(),
  reconnectTimer: null,
  reconnectAttempts: 0,
  intentionalClose: false,
  wantShare: false,
};

const savedName = localStorage.getItem("watch-name");
if (savedName) nameInput.value = savedName;

const params = new URLSearchParams(location.search);
if (params.get("room")) {
  roomInput.value = params.get("room").toUpperCase();
}

createBtn.addEventListener("click", () => startSession("create"));
joinBtn.addEventListener("click", () => startSession("join"));
copyBtn.addEventListener("click", copyLink);
shareBtn.addEventListener("click", toggleShare);
leaveBtn.addEventListener("click", leaveRoom);
fullscreenBtn.addEventListener("click", () => {
  remoteVideo.parentElement.requestFullscreen?.();
});
unmuteBtn.addEventListener("click", async () => {
  remoteVideo.muted = false;
  try {
    await remoteVideo.play();
    unmuteBtn.classList.add("hidden");
  } catch {
    unmuteBtn.classList.remove("hidden");
  }
});
chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  send({ type: "chat", text });
  chatInput.value = "";
});
roomInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") startSession("join");
});
nameInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    if (roomInput.value.trim()) startSession("join");
    else startSession("create");
  }
});

function startSession(mode) {
  const name = nameInput.value.trim() || "Гость";
  const roomId = roomInput.value.trim().toUpperCase();
  if (mode === "join" && !roomId) {
    showLobbyError("Введите код комнаты.");
    return;
  }
  state.name = name;
  localStorage.setItem("watch-name", name);
  showLobbyError("");
  connect(mode, roomId);
}

function connect(mode, roomId) {
  closeSocket(false);
  setStatus("Подключение...", "");
  const protocol = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${protocol}://${location.host}/ws`);
  state.ws = ws;
  state.intentionalClose = false;

  ws.addEventListener("open", () => {
    state.reconnectAttempts = 0;
    if (mode === "create" && !state.roomId) {
      send({ type: "create", name: state.name });
    } else {
      send({ type: "join", roomId: state.roomId || roomId, name: state.name });
    }
  });

  ws.addEventListener("message", (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    handleServerMessage(message);
  });

  ws.addEventListener("close", () => {
    if (state.intentionalClose || !state.roomId) return;
    setStatus("Переподключение...", "bad");
    scheduleReconnect();
  });
}

function handleServerMessage(message) {
  switch (message.type) {
    case "hello":
      state.peerId = message.peerId;
      break;
    case "created":
    case "joined":
      enterRoom(message);
      break;
    case "peer-joined":
      state.peers.set(message.peer.id, message.peer);
      renderPeers();
      if (isSharing() && message.peer.id !== state.peerId) {
        callPeer(message.peer.id);
      }
      break;
    case "peer-left":
      state.peers.delete(message.peerId);
      closePeer(message.peerId);
      renderPeers();
      break;
    case "share-start":
      state.sharerId = message.peerId;
      if (message.peerId === state.peerId) shareBtn.dataset.pending = "0";
      updateShareUi();
      if (message.peerId !== state.peerId) {
        prepareViewer();
      }
      break;
    case "share-stop":
      if (state.sharerId === message.peerId) state.sharerId = null;
      if (message.peerId !== state.peerId) {
        stopRemotePlayback();
        closeAllPeers();
      }
      updateShareUi();
      break;
    case "signal":
      handleSignal(message.from, message.data);
      break;
    case "chat":
      appendChat(message.message);
      break;
    case "error":
      if (!state.roomId) showLobbyError(message.message);
      else appendChat({ kind: "system", text: message.message, ts: Date.now() });
      if (shareBtn.dataset.pending === "1") {
        shareBtn.dataset.pending = "0";
        stopLocalShare(false);
      }
      break;
    default:
      break;
  }
}

function enterRoom(message) {
  state.roomId = message.roomId;
  state.peerId = message.peerId;
  state.sharerId = message.sharerId;
  state.peers = new Map(message.peers.map((peer) => [peer.id, peer]));
  history.replaceState(null, "", `?room=${message.roomId}`);
  lobby.classList.add("hidden");
  roomView.classList.remove("hidden");
  roomCodeEl.textContent = message.roomId;
  chatLog.innerHTML = "";
  (message.chat || []).forEach(appendChat);
  renderPeers();
  updateShareUi();
  setStatus("В сети", "ok");
  closeAllPeers();

  if (state.wantShare && state.localStream) {
    send({ type: "share-start" });
    for (const peer of state.peers.values()) {
      if (peer.id !== state.peerId) callPeer(peer.id);
    }
  } else if (state.sharerId && state.sharerId !== state.peerId) {
    prepareViewer();
  }
}

async function toggleShare() {
  if (isSharing()) {
    stopLocalShare(true);
    return;
  }
  if (state.sharerId && state.sharerId !== state.peerId) {
    appendChat({
      kind: "system",
      text: "Сейчас экран показывает другой участник.",
      ts: Date.now(),
    });
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: 30, max: 30 },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    state.localStream = stream;
    state.wantShare = true;
    stream.getVideoTracks()[0].addEventListener("ended", () => stopLocalShare(true));
    remoteVideo.srcObject = stream;
    remoteVideo.muted = true;
    await remoteVideo.play().catch(() => {});
    shareBtn.dataset.pending = "1";
    send({ type: "share-start" });
    for (const peer of state.peers.values()) {
      if (peer.id !== state.peerId) callPeer(peer.id);
    }
    updateShareUi();
  } catch (error) {
    appendChat({
      kind: "system",
      text: error && error.name === "NotAllowedError"
        ? "Показ экрана отменён."
        : "Не удалось начать показ экрана.",
      ts: Date.now(),
    });
  }
}

function stopLocalShare(notify) {
  state.wantShare = false;
  shareBtn.dataset.pending = "0";
  if (state.localStream) {
    state.localStream.getTracks().forEach((track) => track.stop());
    state.localStream = null;
  }
  closeAllPeers();
  if (notify) send({ type: "share-stop" });
  if (state.sharerId === state.peerId) state.sharerId = null;
  stopRemotePlayback();
  updateShareUi();
}

function isSharing() {
  return Boolean(state.localStream);
}

function prepareViewer() {
  closeAllPeers();
  remoteVideo.srcObject = null;
  playerEmpty.classList.add("hidden");
}

async function callPeer(peerId) {
  if (!state.localStream || peerId === state.peerId) return;
  const pc = ensurePeer(peerId, true);
  for (const track of state.localStream.getTracks()) {
    const already = pc.getSenders().some((sender) => sender.track === track);
    if (!already) pc.addTrack(track, state.localStream);
  }
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  send({ type: "signal", to: peerId, data: { sdp: pc.localDescription } });
}

function ensurePeer(peerId, asSharer) {
  const existing = state.connections.get(peerId);
  if (existing) return existing;

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  state.connections.set(peerId, pc);
  state.pendingCandidates.set(peerId, []);

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      send({ type: "signal", to: peerId, data: { candidate: event.candidate } });
    }
  };

  pc.ontrack = (event) => {
    if (asSharer) return;
    const [stream] = event.streams;
    remoteVideo.srcObject = stream || new MediaStream([event.track]);
    remoteVideo.muted = false;
    playerEmpty.classList.add("hidden");
    remoteVideo.play().catch(() => {
      remoteVideo.muted = true;
      unmuteBtn.classList.remove("hidden");
      remoteVideo.play().catch(() => {});
    });
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") {
      recoverPeer(peerId, asSharer);
    }
    if (pc.connectionState === "disconnected") {
      setTimeout(() => {
        if (pc.connectionState === "disconnected" || pc.connectionState === "failed") {
          recoverPeer(peerId, asSharer);
        }
      }, 1500);
    }
  };

  return pc;
}

async function recoverPeer(peerId, asSharer) {
  closePeer(peerId);
  if (asSharer && state.localStream) {
    await callPeer(peerId);
    return;
  }
  if (state.sharerId === peerId) {
    send({ type: "signal", to: peerId, data: { restart: true } });
  }
}

async function handleSignal(from, data) {
  if (!data) return;

  if (data.restart && isSharing()) {
    closePeer(from);
    await callPeer(from);
    return;
  }

  if (data.sdp) {
    const asSharer = isSharing();
    const pc = ensurePeer(from, asSharer);
    await pc.setRemoteDescription(data.sdp);
    await flushCandidates(from);
    if (data.sdp.type === "offer") {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      send({ type: "signal", to: from, data: { sdp: pc.localDescription } });
    }
    return;
  }

  if (data.candidate) {
    const pc = state.connections.get(from);
    if (!pc || !pc.remoteDescription) {
      const queue = state.pendingCandidates.get(from) || [];
      queue.push(data.candidate);
      state.pendingCandidates.set(from, queue);
      return;
    }
    try {
      await pc.addIceCandidate(data.candidate);
    } catch {
      // Candidate can arrive after the connection was rebuilt.
    }
  }
}

async function flushCandidates(peerId) {
  const pc = state.connections.get(peerId);
  const queue = state.pendingCandidates.get(peerId) || [];
  state.pendingCandidates.set(peerId, []);
  if (!pc) return;
  for (const candidate of queue) {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      // Ignore stale candidates after renegotiation.
    }
  }
}

function closePeer(peerId) {
  const pc = state.connections.get(peerId);
  if (pc) {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.close();
  }
  state.connections.delete(peerId);
  state.pendingCandidates.delete(peerId);
}

function closeAllPeers() {
  for (const peerId of [...state.connections.keys()]) closePeer(peerId);
}

function stopRemotePlayback() {
  if (!isSharing()) {
    remoteVideo.srcObject = null;
  }
  unmuteBtn.classList.add("hidden");
  playerEmpty.classList.toggle("hidden", Boolean(state.sharerId) || isSharing());
}

function updateShareUi() {
  const sharing = isSharing();
  shareBtn.textContent = sharing ? "Остановить показ" : "Показать экран";
  shareBtn.disabled = Boolean(state.sharerId && state.sharerId !== state.peerId && !sharing);
  const hasPicture = sharing || Boolean(state.sharerId);
  playerEmpty.classList.toggle("hidden", hasPicture);
  playerHud.classList.toggle("hidden", !hasPicture);
  if (sharing) {
    sharerLabel.textContent = "Вы показываете экран";
  } else if (state.sharerId) {
    const sharer = state.peers.get(state.sharerId);
    sharerLabel.textContent = sharer ? `${sharer.name} показывает экран` : "Идёт показ экрана";
  }
  renderPeers();
}

function renderPeers() {
  peerList.innerHTML = "";
  for (const peer of state.peers.values()) {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = peer.id === state.peerId ? `${peer.name} (вы)` : peer.name;
    item.append(name);
    if (state.sharerId === peer.id || (peer.id === state.peerId && isSharing())) {
      const badge = document.createElement("span");
      badge.className = "badge";
      badge.textContent = "экран";
      item.append(badge);
    }
    peerList.append(item);
  }
}

function appendChat(message) {
  if (!message) return;
  const item = document.createElement("div");
  item.className = `msg ${message.kind === "system" ? "system" : ""}`;
  if (message.kind === "system") {
    item.textContent = message.text;
  } else {
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = `${message.name} · ${formatTime(message.ts)}`;
    const text = document.createElement("div");
    text.textContent = message.text;
    item.append(meta, text);
  }
  chatLog.append(item);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function copyLink() {
  const url = `${location.origin}${location.pathname}?room=${state.roomId}`;
  navigator.clipboard.writeText(url).then(
    () => {
      copyBtn.textContent = "Ссылка скопирована";
      setTimeout(() => {
        copyBtn.textContent = "Скопировать ссылку";
      }, 1500);
    },
    () => {
      prompt("Скопируйте ссылку", url);
    }
  );
}

function leaveRoom() {
  state.intentionalClose = true;
  stopLocalShare(true);
  send({ type: "leave" });
  closeSocket(true);
  state.roomId = null;
  state.sharerId = null;
  state.peers.clear();
  history.replaceState(null, "", location.pathname);
  roomView.classList.add("hidden");
  lobby.classList.remove("hidden");
}

function scheduleReconnect() {
  clearTimeout(state.reconnectTimer);
  const delay = Math.min(4000, 600 * 2 ** state.reconnectAttempts);
  state.reconnectAttempts += 1;
  state.reconnectTimer = setTimeout(() => {
    if (!state.roomId) return;
    connect("join", state.roomId);
  }, delay);
}

function closeSocket(intentional) {
  clearTimeout(state.reconnectTimer);
  if (state.ws) {
    state.intentionalClose = intentional;
    state.ws.close();
    state.ws = null;
  }
}

function send(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function setStatus(text, kind) {
  statusBadge.textContent = text;
  statusBadge.className = `status ${kind || ""}`.trim();
}

function showLobbyError(text) {
  lobbyError.textContent = text;
  lobbyError.classList.toggle("hidden", !text);
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}
