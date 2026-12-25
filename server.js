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
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL.includes("localhost")
    ? false
    : { rejectUnauthorized: false }
});

const rooms = {};

const PLACEMENT_MATCHES = 10;
const START_ELO = 1000;
const ELO_K = 32;

const RANKS = [
  { key: "bronze", name: "Bronze", min: 0 },
  { key: "silver", name: "Silver", min: 800 },
  { key: "gold", name: "Gold", min: 1100 },
  { key: "all-star", name: "All-Star", min: 1300 },
  { key: "legend", name: "Legend", min: 1500 },
  { key: "world-class", name: "World Class", min: 1700 },
  { key: "hall-of-fame", name: "Hall of Fame", min: 1900 }
];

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

    ALTER TABLE players
      ADD COLUMN IF NOT EXISTS elo INTEGER NOT NULL DEFAULT 1000,
      ADD COLUMN IF NOT EXISTS rank_key VARCHAR(30) NOT NULL DEFAULT 'silver',
      ADD COLUMN IF NOT EXISTS placement_matches INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS is_placed BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS win_streak INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS best_streak INTEGER NOT NULL DEFAULT 0;

    ALTER TABLE match_players
      ADD COLUMN IF NOT EXISTS elo_change INTEGER NOT NULL DEFAULT 0;

    ALTER TABLE matches
      ADD COLUMN IF NOT EXISTS mode VARCHAR(20) NOT NULL DEFAULT 'ranked';
  `);

  console.log("WOLVES database is ready.");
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

function getRank(elo) {
  let rank = RANKS[0];

  for (const item of RANKS) {
    if (elo >= item.min) rank = item;
  }

  return rank;
}

function getPlayerPublic(player) {
  const rank = getRank(player.elo);

  return {
    name: player.name,
    score: player.score,
    elo: player.elo,
    rank: rank.name,
    rankKey: rank.key,
    isPlaced: player.isPlaced,
    placementMatches: player.placementMatches
  };
}

function publicRoom(room) {
  return room.players.map(getPlayerPublic);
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

async function savePlayer(player) {
  await db.query(`
    INSERT INTO players (player_key, display_name)
    VALUES ($1, $2)
    ON CONFLICT (player_key)
    DO UPDATE SET display_name = EXCLUDED.display_name
  `, [player.key, player.name]);
}

async function loadPlayer(playerKey, socketId, playerName) {
  await savePlayer({
    key: playerKey,
    name: playerName
  });

  const result = await db.query(`
    SELECT player_key, display_name, elo, rank_key,
           placement_matches, is_placed, win_streak, best_streak
    FROM players
    WHERE player_key = $1
  `, [playerKey]);

  const row = result.rows[0];

  return {
    id: socketId,
    key: row.player_key,
    name: row.display_name,
    score: 0,
    elo: Number(row.elo),
    rank: row.rank_key,
    placementMatches: Number(row.placement_matches),
    isPlaced: row.is_placed,
    winStreak: Number(row.win_streak),
    bestStreak: Number(row.best_streak)
  };
}

function expectedScore(a, b) {
  return 1 / (1 + Math.pow(10, (b - a) / 400));
}

function calculateElo(player, opponent, result) {
  const expected = expectedScore(player.elo, opponent.elo);
  return Math.round(ELO_K * (result - expected));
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
      "INSERT INTO matches (id, room_code, mode) VALUES ($1, $2, $3)",
      [room.matchId, code, room.mode || "ranked"]
    );

    for (const player of room.players) {
      await db.query(`
        INSERT INTO match_players (match_id, player_key)
        VALUES ($1, $2)
      `, [room.matchId, player.key]);
    }

    io.to(code).emit("matchStarted", {
      mode: room.mode || "ranked"
    });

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

  if (!room || room.finished || room.transitioning) return;

  if (room.index >= questions.length) {
    finishMatch(code).catch(console.error);
    return;
  }

  clearRoomTimers(room);

  room.answered = new Set();
  room.transitioning = false;
  room.questionStartedAt = Date.now();

  const question = questions[room.index];

  io.to(code).emit("newQuestion", {
    number: room.index + 1,
    question: question.q,
    answers: question.a,
    seconds: 10
  });

  room.timer = setTimeout(() => {
    advanceQuestion(code);
  }, 10000);
}

function advanceQuestion(code) {
  const room = rooms[code];

  if (!room || room.finished || room.transitioning) return;

  room.transitioning = true;

  if (room.timer) {
    clearTimeout(room.timer);
    room.timer = null;
  }

  room.index++;

  room.advanceTimer = setTimeout(() => {
    if (rooms[code] !== room || room.finished) return;

    room.advanceTimer = null;
    room.transitioning = false;

    nextQuestion(code);
  }, 1000);
}

async function finishMatch(code) {
  const room = rooms[code];

  if (!room || room.finished || room.finishing) return;

  room.finishing = true;
  clearRoomTimers(room);

  const players = room.players;
  const a = players[0];
  const b = players[1];

  let resultA = 0.5;
  let resultB = 0.5;

  if (a.score > b.score) {
    resultA = 1;
    resultB = 0;
  } else if (b.score > a.score) {
    resultA = 0;
    resultB = 1;
  }

  const changeA = calculateElo(a, b, resultA);
  const changeB = calculateElo(b, a, resultB);

  const newEloA = Math.max(100, a.elo + changeA);
  const newEloB = Math.max(100, b.elo + changeB);

  const client = await db.connect();

  try {
    await client.query("BEGIN");

    const updates = [
      { player: a, change: changeA, elo: newEloA, result: resultA },
      { player: b, change: changeB, elo: newEloB, result: resultB }
    ];

    for (const item of updates) {
      const p = item.player;
      const won = item.result === 1;
      const streak = won ? p.winStreak + 1 : 0;
      const best = Math.max(p.bestStreak, streak);
      const placementMatches = Math.min(
        PLACEMENT_MATCHES,
        p.placementMatches + 1
      );
      const isPlaced = placementMatches >= PLACEMENT_MATCHES;
      const rank = getRank(item.elo);

      await client.query(`
        UPDATE match_players
        SET score = $1, placement = $2, elo_change = $3
        WHERE match_id = $4 AND player_key = $5
      `, [
        p.score,
        resultA === resultB ? 1 : won ? 1 : 2,
        item.change,
        room.matchId,
        p.key
      ]);

      await client.query(`
        UPDATE players
        SET total_points = total_points + $1,
            matches_played = matches_played + 1,
            wins = wins + $2,
            elo = $3,
            rank_key = $4,
            placement_matches = $5,
            is_placed = $6,
            win_streak = $7,
            best_streak = $8
        WHERE player_key = $9
      `, [
        p.score,
        won ? 1 : 0,
        item.elo,
        rank.key,
        placementMatches,
        isPlaced,
        streak,
        best,
        p.key
      ]);

      p.elo = item.elo;
      p.rank = rank.key;
      p.placementMatches = placementMatches;
      p.isPlaced = isPlaced;
      p.winStreak = streak;
      p.bestStreak = best;
    }

    await client.query(`
      UPDATE matches
      SET status = 'finished', finished_at = NOW()
      WHERE id = $1
    `, [room.matchId]);

    await client.query("COMMIT");

    room.finished = true;
    room.finishing = false;

    const finalPlayers = players.map((p, index) => ({
      ...getPlayerPublic(p),
      score: p.score,
      eloChange: index === 0 ? changeA : changeB
    }));

    io.to(code).emit("gameFinished", {
      players: finalPlayers,
      mode: room.mode || "ranked"
    });

    io.emit("leaderboardUpdated");

  } catch (error) {
    await client.query("ROLLBACK");
    room.finishing = false;
    console.error("Finish match error:", error);
    throw error;

  } finally {
    client.release();
  }
}

app.get("/", (req, res) => {
  res.send("WOLVES Server Online!");
});

app.get("/api/leaderboard", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT display_name AS name,
             total_points AS points,
             wins,
             matches_played,
             elo,
             rank_key,
             placement_matches,
             is_placed,
             win_streak
      FROM players
      ORDER BY elo DESC, wins DESC, total_points DESC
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
             matches_played,
             elo,
             rank_key,
             placement_matches,
             is_placed,
             win_streak,
             best_streak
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

app.get("/api/history/:playerKey", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT m.id, m.room_code, m.status, m.created_at,
             mp.score, mp.placement, mp.elo_change,
             opponent.display_name AS opponent_name
      FROM match_players mp
      JOIN matches m ON m.id = mp.match_id
      JOIN match_players other
        ON other.match_id = mp.match_id
       AND other.player_key <> mp.player_key
      JOIN players opponent ON opponent.player_key = other.player_key
      WHERE mp.player_key = $1
        AND m.status = 'finished'
      ORDER BY m.finished_at DESC
      LIMIT 20
    `, [req.params.playerKey]);

    res.json(result.rows);

  } catch (error) {
    console.error("History error:", error);
    res.status(500).json({ error: "Database error" });
  }
});

io.on("connection", socket => {
  console.log("Player connected:", socket.id);

  socket.on("createRoom", async (payload = {}, callback) => {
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
      const key = getPlayerKey(playerId, socket.id);
      const player = await loadPlayer(key, socket.id, playerName.trim());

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
        questionStartedAt: null,
        mode: "ranked"
      };

      socket.join(code);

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

  socket.on("joinRoom", async (data = {}, callback) => {
    const code = String(data.roomCode || "")
      .trim()
      .toUpperCase();

    const room = rooms[code];

    if (!room || room.started || room.players.length >= 2) {
      return callback?.({
        success: false,
        message: "اتاق در دسترس نیست."
      });
    }

    if (!validName(data.playerName)) {
      return callback?.({
        success: false,
        message: "نام نامعتبر است."
      });
    }

    try {
      const key = getPlayerKey(data.playerId, socket.id);

      if (room.players.some(p => p.key === key)) {
        return callback?.({
          success: false,
          message: "نمی‌توانی با همان حساب وارد اتاق خودت شوی."
        });
      }

      const player = await loadPlayer(
        key,
        socket.id,
        data.playerName.trim()
      );

      room.players.push(player);
      socket.join(code);

      io.to(code).emit("playersUpdated", publicRoom(room));

      callback?.({
        success: true,
        roomCode: code
      });

      await startMatch(code);

    } catch (error) {
      console.error("Join room error:", error);

      callback?.({
        success: false,
        message: "خطا در ورود به اتاق."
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
    ) return;

    if (
      !Number.isInteger(answerIndex) ||
      answerIndex < 0 ||
      answerIndex > 2
    ) return;

    if (
      room.index >= questions.length ||
      Date.now() - room.questionStartedAt >= 10000
    ) return;

    const player = room.players.find(p => p.id === socket.id);

    if (!player || room.answered.has(socket.id)) return;

    room.answered.add(socket.id);

    if (answerIndex === questions[room.index].correct) {
      player.score += 5;
    }

    io.to(code).emit("scoreUpdated", publicRoom(room));

    if (room.answered.size === room.players.length) {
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
    console.log("WOLVES server running on port " + PORT);
  });
}

startServer().catch(error => {
  console.error("Server startup failed:", error);
  process.exit(1);
});
