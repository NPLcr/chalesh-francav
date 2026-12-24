
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*" }
});

app.get("/", (req, res) => {
  res.send("Chalesh Francav Server is Online!");
});

const rooms = {};

const questions = [
  { q: "پایتخت ایران کجاست؟", a: ["تهران", "شیراز", "تبریز"], correct: 0 },
  { q: "۵ × ۶ چند می‌شود؟", a: ["۳۰", "۲۵", "۳۵"], correct: 0 },
  { q: "رنگ پرچم آرژانتین چیست؟", a: ["آبی و سفید", "قرمز و زرد", "سبز و سفید"], correct: 0 },
  { q: "بزرگ‌ترین سیاره منظومه شمسی؟", a: ["مریخ", "مشتری", "زمین"], correct: 1 },
  { q: "پایتخت فرانسه؟", a: ["رم", "پاریس", "برلین"], correct: 1 },
  { q: "۱۰ + ۱۵ چند می‌شود؟", a: ["۲۰", "۲۵", "۳۰"], correct: 1 },
  { q: "کدام حیوان پستاندار است؟", a: ["کوسه", "دلفین", "ماهی قرمز"], correct: 1 },
  { q: "چند روز در هفته وجود دارد؟", a: ["۵", "۶", "۷"], correct: 2 },
  { q: "کدام سیاره به خورشید نزدیک‌تر است؟", a: ["عطارد", "زمین", "زحل"], correct: 0 },
  { q: "۲ × ۱۲ چند می‌شود؟", a: ["۲۲", "۲۴", "۲۶"], correct: 1 }
];

function publicRoom(room) {
  return room.players.map(p => ({
    name: p.name,
    score: p.score
  }));
}

function nextQuestion(code) {
  const room = rooms[code];
  if (!room || room.finished) return;

  if (room.index >= 10) {
    room.finished = true;
    io.to(code).emit("gameFinished", {
      players: publicRoom(room)
    });
    return;
  }

  room.answered = [];
  const question = questions[room.index];

  io.to(code).emit("newQuestion", {
    number: room.index + 1,
    question: question.q,
    answers: question.a,
    seconds: 10
  });

  room.timer = setTimeout(() => {
    room.index++;
    nextQuestion(code);
  }, 10000);
}

io.on("connection", socket => {

  socket.on("createRoom", (playerName, callback) => {
    if (typeof playerName !== "string" ||
        !playerName.trim() || playerName.length > 18) {
      return callback({ success: false, message: "نام نامعتبر است." });
    }

    const code = Math.random().toString(36)
      .slice(2, 8).toUpperCase();

    rooms[code] = {
      players: [{
        id: socket.id,
        name: playerName.trim(),
        score: 0
      }],
      index: 0,
      answered: [],
      started: false,
      finished: false
    };

    socket.join(code);
    callback({ success: true, roomCode: code });
  });

  socket.on("joinRoom", ({ roomCode, playerName }, callback) => {
    const room = rooms[roomCode];

    if (!room || room.started || room.players.length >= 2) {
      return callback({ success: false, message: "اتاق در دسترس نیست." });
    }

    if (typeof playerName !== "string" ||
        !playerName.trim() || playerName.length > 18) {
      return callback({ success: false, message: "نام نامعتبر است." });
    }

    room.players.push({
      id: socket.id,
      name: playerName.trim(),
      score: 0
    });

    socket.join(roomCode);

    io.to(roomCode).emit("playersUpdated", publicRoom(room));

    room.started = true;
    nextQuestion(roomCode);

    callback({ success: true });
  });

  socket.on("submitAnswer", ({ roomCode, answerIndex }) => {
    const room = rooms[roomCode];

    if (!room || !room.started || room.finished) return;
    if (!Number.isInteger(answerIndex) ||
        answerIndex < 0 || answerIndex > 2) return;

    const player = room.players.find(p => p.id === socket.id);
    if (!player || room.answered.includes(socket.id)) return;

    room.answered.push(socket.id);

    if (answerIndex === questions[room.index].correct) {
      player.score += 5;
    }

    io.to(roomCode).emit("scoreUpdated", publicRoom(room));

    if (room.answered.length === 2) {
      clearTimeout(room.timer);
      room.index++;
      setTimeout(() => nextQuestion(roomCode), 1000);
    }
  });

  socket.on("disconnect", () => {
    for (const code of Object.keys(rooms)) {
      const room = rooms[code];

      if (room.players.some(p => p.id === socket.id)) {
        clearTimeout(room.timer);
        io.to(code).emit("playerDisconnected");
        delete rooms[code];
      }
    }
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log("Chalesh Francav server running on port " + PORT);
});
