
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const { Pool } = require("pg");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.json());

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is missing!");
}

const db = new Pool({
  connectionString: process.env.DATABASE_URL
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

async function initializeDatabase() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS players (
      player_key TEXT PRIMARY KEY,
      display_name VARCHAR(18) NOT NULL,
      total_points INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      matches_played INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS matches (
      id UUID PRIMARY KEY,
      room_code VARCHAR(6) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'playing',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      finished_at TIMESTAMPTZ
    );

    CREATE TABLE IF NOT EXISTS match_players (
      match_id UUID NOT NULL REFERENCES matches(id),
      player_key TEXT NOT NULL REFERENCES players(player_key),
      score INTEGER NOT NULL DEFAULT 0,
      placement INTEGER,
      PRIMARY KEY (match_id, player_key)
    );
  `);

  console.log("Database tables are ready.");
}

function validName(value) {
  return typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= 18;
}

function getPlayerKey(value, socketId) {
  if (
    typeof value === "string" &&
    /^[a-zA-Z0-9_-]{8,80}$/.test(value)
  ) {
    return value;
  }

  return "guest_" + socketId;
}

async function savePlayer(player) {
  await db.query(`
    INSERT INTO players (player_key, display_name)
    VALUES ($1, $2)
    ON CONFLICT (player_key)
    DO UPDATE SET display_name = EXCLUDED.display_name
  `, [player.key, player.name]);
}

function publicRoom(room) {
  return room.players.map(player => ({
    name: player.name,
    score: player.score
  }));
}

function clearRoomTimers(room) {
  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }

  if (room.advanceTimer) {
    clearTimeout(room.advanceTimer);
    room.advanceTimer = null;
  }
}

async function startMatch(code) {
  const room = rooms[code];

  if (!room || room.started || room.players.length !== 2) {
    return;
  }

  room.started = true;
  room.matchId = crypto.randomUUID();

  try {
    await db.query(
      "INSERT INTO matches (id, room_code) VALUES ($1, $2)",
      [room.matchId, code]
    );

    for (const player of room.players) {
      await db.query(`
        INSERT INTO match_players (match_id, player_key)
        VALUES ($1, $2)
      `, [room.matchId, player.key]);
    }

    console.log("Match started:", code);
    nextQuestion(code);

  } catch (error) {
    console.error("Start match error:", error);

    room.started = false;
    room.matchId = null;

    io.to(code).emit("gameError", {
      message: "شروع مسابقه با خطا مواجه شد."
    });
  }
}

function nextQuestion(code) {
  const room = rooms[code];

  if (!room || room.finished || room.transitioning) {
    return;
  }

  if (room.index >= questions.length) {
    finishMatch(code).catch(error => {
      console.error("Finish match error:", error);
    });
    return;
  }

  clearRoomTimers(room);

  room.answered = new Set();
  room.transitioning = false;
  room.questionStartedAt = Date.now();

  const question = questions[room.index];

  console.log("Question started:", room.index + 1, code);

  io.to(code).emit("newQuestion", {
    number: room.index + 1,
    question: question.q,
    answers: question.a,
    seconds: 10
  });

  room.timer = setTimeout(() => {
    console.log("Question time ended:", room.index + 1, code);
    advanceQuestion(code);
  }, 10000);
}

function advanceQuestion(code) {
  const room = rooms[code];

  if (!room || room.finished || room.transitioning) {
    return;
  }

  room.transitioning = true;

  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }

  if (room.advanceTimer) {
    clearTimeout(room.advanceTimer);
  }

  room.index++;

  console.log("Moving to next question:", room.index + 1, code);

  room.advanceTimer = setTimeout(() => {
    if (rooms[code] !== room || room.finished) {
      return;
    }

    room.advanceTimer = null;
    room.transitioning = false;

    nextQuestion(code);
  }, 1000);
}

async function finishMatch(code) {
  const room = rooms[code];

  if (!room || room.finished || room.finishing) {
    return;
  }

  room.finishing = true;
  clearRoomTimers(room);

  const players = publicRoom(room);

  const sorted = [...room.players].sort(
    (a, b) => b.score - a.score
  );

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    for (const player of room.players) {
      const placement =
        room.players[0].score === room.players[1].score
          ? 1
          : sorted.indexOf(player) + 1;

      await client.query(`
        UPDATE match_players
        SET score = $1, placement = $2
        WHERE match_id = $3 AND player_key = $4
      `, [player.score, placement, room.matchId, player.key]);

      await client.query(`
        UPDATE players
        SET total_points = total_points + $1,
            matches_played = matches_played + 1,
            wins = wins + $2
        WHERE player_key = $3
      `, [
        player.score,
        placement === 1 && sorted[0].score !== sorted[1].score ? 1 : 0,
        player.key
      ]);
    }

    await client.query(`
      UPDATE matches
      SET status = 'finished', finished_at = NOW()
      WHERE id = $1
    `, [room.matchId]);

    await client.query("COMMIT");

    room.finished = true;
    room.finishing = false;

    console.log("Match finished:", code);

    io.to(code).emit("gameFinished", { players });
    io.emit("leaderboardUpdated");

  } catch (error) {
    await client.query("ROLLBACK");
    room.finishing = false;
    throw error;

  } finally {
    client.release();
  }
}

app.get("/", (req, res) => {
  res.send("Chalesh Francav Server is Online!");
});

app.get("/api/leaderboard", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT display_name AS name,
             total_points AS points,
             wins,
             matches_played
      FROM players
      ORDER BY total_points DESC, wins DESC
      LIMIT 50
    `);

    res.json(result.rows);

  } catch (error) {
    console.error("Leaderboard error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

app.get("/api/profile/:playerKey", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT display_name AS name,
             total_points AS points,
             wins,
             matches_played
      FROM players
      WHERE player_key = $1
    `, [req.params.playerKey]);

    if (!result.rows.length) {
      return res.status(404).json({
        error: "Player not found"
      });
    }

    res.json(result.rows[0]);

  } catch (error) {
    console.error("Profile error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

io.on("connection", socket => {
  console.log("Player connected:", socket.id);

  socket.on("createRoom", async (payload, callback) => {
    const playerName =
      typeof payload === "string" ? payload : payload?.name;

    const playerId =
      typeof payload === "object" ? payload?.playerId : null;

    if (!validName(playerName)) {
      return callback?.({
        success: false,
        message: "نام نامعتبر است."
      });
    }

    try {
      const player = {
        id: socket.id,
        key: getPlayerKey(playerId, socket.id),
        name: playerName.trim(),
        score: 0
      };

      await savePlayer(player);

      let code;

      do {
        code = crypto.randomBytes(4)
          .toString("hex")
          .slice(0, 6)
          .toUpperCase();
      } while (rooms[code]);

      rooms[code] = {
        players: [player],
        index: 0,
        answered: new Set(),
        started: false,
        finished: false,
        finishing: false,
        transitioning: false,
        timer: null,
        advanceTimer: null,
        matchId: null,
        questionStartedAt: null
      };

      socket.join(code);

      console.log("Room created:", code);

      callback?.({
        success: true,
        roomCode: code
      });

    } catch (error) {
      console.error("Create room error:", error);

      callback?.({
        success: false,
        message: "خطا در ذخیره اطلاعات بازیکن."
      });
    }
  });

  socket.on("joinRoom", async (data, callback) => {
    const code = String(data?.roomCode || "")
      .trim()
      .toUpperCase();

    const room = rooms[code];

    if (!room || room.started || room.players.length >= 2) {
      return callback?.({
        success: false,
        message: "اتاق در دسترس نیست."
      });
    }

    if (!validName(data?.playerName)) {
      return callback?.({
        success: false,
        message: "نام نامعتبر است."
      });
    }

    try {
      const player = {
        id: socket.id,
        key: getPlayerKey(data?.playerId, socket.id),
        name: data.playerName.trim(),
        score: 0
      };

      await savePlayer(player);

      room.players.push(player);
      socket.join(code);

      io.to(code).emit("playersUpdated", publicRoom(room));

      console.log("Player joined room:", code);

      callback?.({
        success: true,
        roomCode: code
      });

      await startMatch(code);

    } catch (error) {
      console.error("Join room error:", error);

      callback?.({
        success: false,
        message: "خطا در شروع مسابقه."
      });
    }
  });

  socket.on("submitAnswer", ({ roomCode, answerIndex } = {}) => {
    const code = String(roomCode || "").trim().toUpperCase();
    const room = rooms[code];

    if (
      !room ||
      !room.started ||
      room.finished ||
      room.finishing ||
      room.transitioning
    ) {
      return;
    }

    if (
      !Number.isInteger(answerIndex) ||
      answerIndex < 0 ||
      answerIndex > 2
    ) {
      return;
    }

    if (room.index >= questions.length) {
      return;
    }

    if (Date.now() - room.questionStartedAt >= 10000) {
      return;
    }

    const player = room.players.find(
      p => p.id === socket.id
    );

    if (!player || room.answered.has(socket.id)) {
      return;
    }

    room.answered.add(socket.id);

    if (answerIndex === questions[room.index].correct) {
      player.score += 5;
    }

    console.log(
      "Answer received:",
      player.name,
      "Question:",
      room.index + 1,
      "Answers:",
      room.answered.size
    );

    io.to(code).emit("scoreUpdated", publicRoom(room));

    if (room.answered.size === room.players.length) {
      console.log("Both players answered:", code);
      advanceQuestion(code);
    }
  });

  socket.on("disconnect", () => {
    console.log("Player disconnected:", socket.id);

    for (const code of Object.keys(rooms)) {
      const room = rooms[code];

      if (room.players.some(p => p.id === socket.id)) {
        clearRoomTimers(room);

        if (room.matchId && !room.finished) {
          db.query(`
            UPDATE matches
            SET status = 'abandoned', finished_at = NOW()
            WHERE id = $1
          `, [room.matchId]).catch(console.error);
        }

        io.to(code).emit("playerDisconnected");

        delete rooms[code];
      }
    }
  });
});

async function startServer() {
  await initializeDatabase();

  const PORT = process.env.PORT || 3000;

  server.listen(PORT, () => {
    console.log(
      "Chalesh Francav server running on port " + PORT
    );
  });
}

startServer().catch(error => {
  console.error("Server startup failed:", error);
  process.exit(1);
});
