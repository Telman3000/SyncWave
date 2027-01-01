const crypto = require("crypto");
const http = require("http");
const path = require("path");
const express = require("express");
const { WebSocketServer } = require("ws");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const ROOM_TTL_MS = 30 * 60 * 1000;
const MAX_NAME = 24;
const MAX_CHAT = 500;
const MAX_PEERS = 8;
const CHAT_HISTORY = 80;

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

/** @type {Map<string, Room>} */
const rooms = new Map();

app.use(express.static(path.join(__dirname, "public")));

app.get("/health", (_req, res) => {
  res.json({ ok: true, rooms: rooms.size });
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

wss.on("connection", (socket) => {
  socket.isAlive = true;
  socket.peerId = crypto.randomUUID();
  socket.roomId = null;
  socket.name = "Гость";

  socket.on("pong", () => {
    socket.isAlive = true;
  });

  send(socket, { type: "hello", peerId: socket.peerId });

  socket.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!message || typeof message.type !== "string") return;
    handleMessage(socket, message);
  });

  socket.on("close", () => leaveRoom(socket));
  socket.on("error", () => leaveRoom(socket));
});

const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) {
      socket.terminate();
      continue;
    }
    socket.isAlive = false;
    socket.ping();
  }
}, 25000);

wss.on("close", () => clearInterval(heartbeat));

setInterval(() => {
  const now = Date.now();
  for (const [id, room] of rooms) {
    if (room.peers.size === 0 && now - room.emptyAt > ROOM_TTL_MS) {
      rooms.delete(id);
    }
  }
}, 60000);

server.listen(PORT, HOST, () => {
  console.log(`Совместный просмотр: http://127.0.0.1:${PORT}`);
});

function handleMessage(socket, message) {
  switch (message.type) {
    case "create":
      createRoom(socket, message);
      break;
    case "join":
      joinRoom(socket, message);
      break;
    case "chat":
      relayChat(socket, message);
      break;
    case "share-start":
      setSharer(socket, true);
      break;
    case "share-stop":
      setSharer(socket, false);
      break;
    case "signal":
      relaySignal(socket, message);
      break;
    case "leave":
      leaveRoom(socket);
      break;
    default:
      break;
  }
}

function createRoom(socket, message) {
  leaveRoom(socket);
  const name = cleanName(message.name);
  const roomId = makeRoomId();
  const room = {
    id: roomId,
    peers: new Map(),
    sharerId: null,
    chat: [],
    emptyAt: 0,
  };
  rooms.set(roomId, room);
  attachPeer(room, socket, name);
  send(socket, snapshot(room, socket.peerId, "created"));
}

function joinRoom(socket, message) {
  const roomId = String(message.roomId || "")
    .trim()
    .toUpperCase();
  const room = rooms.get(roomId);
  if (!room) {
    send(socket, { type: "error", message: "Комната не найдена. Проверьте ссылку или код." });
    return;
  }
  if (room.peers.size >= MAX_PEERS && !room.peers.has(socket.peerId)) {
    send(socket, { type: "error", message: "В комнате уже максимум участников." });
    return;
  }

  leaveRoom(socket);
  const name = cleanName(message.name);
  attachPeer(room, socket, name);
  send(socket, snapshot(room, socket.peerId, "joined"));
  broadcast(
    room,
    {
      type: "peer-joined",
      peer: publicPeer(room.peers.get(socket.peerId), room),
    },
    socket.peerId
  );
  pushSystem(room, `${name} вошёл в комнату`);
}

function relayChat(socket, message) {
  const room = rooms.get(socket.roomId);
  if (!room) return;
  const text = String(message.text || "").trim().slice(0, MAX_CHAT);
  if (!text) return;
  const entry = {
    id: crypto.randomUUID(),
    kind: "chat",
    peerId: socket.peerId,
    name: socket.name,
    text,
    ts: Date.now(),
  };
  room.chat.push(entry);
  if (room.chat.length > CHAT_HISTORY) room.chat.shift();
  broadcast(room, { type: "chat", message: entry });
}

function setSharer(socket, sharing) {
  const room = rooms.get(socket.roomId);
  if (!room || !room.peers.has(socket.peerId)) return;

  if (sharing) {
    if (room.sharerId && room.sharerId !== socket.peerId) {
      send(socket, {
        type: "error",
        message: "Сейчас экран показывает другой участник. Дождитесь, пока он остановит показ.",
      });
      return;
    }
    room.sharerId = socket.peerId;
    broadcast(room, { type: "share-start", peerId: socket.peerId, name: socket.name });
    pushSystem(room, `${socket.name} показывает экран`);
    return;
  }

  if (room.sharerId !== socket.peerId) return;
  room.sharerId = null;
  broadcast(room, { type: "share-stop", peerId: socket.peerId });
  pushSystem(room, `${socket.name} остановил показ экрана`);
}

function relaySignal(socket, message) {
  const room = rooms.get(socket.roomId);
  if (!room) return;
  const target = room.peers.get(String(message.to || ""));
  if (!target) return;
  send(target.socket, {
    type: "signal",
    from: socket.peerId,
    data: message.data,
  });
}

function leaveRoom(socket) {
  const room = rooms.get(socket.roomId);
  if (!room) {
    socket.roomId = null;
    return;
  }

  const peer = room.peers.get(socket.peerId);
  room.peers.delete(socket.peerId);
  socket.roomId = null;

  if (room.sharerId === socket.peerId) {
    room.sharerId = null;
    broadcast(room, { type: "share-stop", peerId: socket.peerId });
  }

  if (peer) {
    broadcast(room, { type: "peer-left", peerId: socket.peerId, name: peer.name });
    pushSystem(room, `${peer.name} вышел из комнаты`);
  }

  if (room.peers.size === 0) {
    room.emptyAt = Date.now();
    room.sharerId = null;
  }
}

function attachPeer(room, socket, name) {
  socket.roomId = room.id;
  socket.name = name;
  room.emptyAt = 0;
  room.peers.set(socket.peerId, {
    id: socket.peerId,
    name,
    socket,
  });
}

function snapshot(room, selfId, type) {
  return {
    type,
    roomId: room.id,
    peerId: selfId,
    sharerId: room.sharerId,
    peers: [...room.peers.values()].map((peer) => publicPeer(peer, room)),
    chat: room.chat,
  };
}

function publicPeer(peer, room) {
  return {
    id: peer.id,
    name: peer.name,
    sharing: room.sharerId === peer.id,
  };
}

function pushSystem(room, text) {
  const entry = {
    id: crypto.randomUUID(),
    kind: "system",
    text,
    ts: Date.now(),
  };
  room.chat.push(entry);
  if (room.chat.length > CHAT_HISTORY) room.chat.shift();
  broadcast(room, { type: "chat", message: entry });
}

function broadcast(room, payload, exceptId) {
  for (const peer of room.peers.values()) {
    if (peer.id === exceptId) continue;
    send(peer.socket, payload);
  }
}

function send(socket, payload) {
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(payload));
  }
}

function cleanName(value) {
  const name = String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME);
  return name || "Гость";
}

function makeRoomId() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let id = "";
    const bytes = crypto.randomBytes(6);
    for (let i = 0; i < 6; i += 1) {
      id += alphabet[bytes[i] % alphabet.length];
    }
    if (!rooms.has(id)) return id;
  }
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}
