const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" }
});

app.use(express.static("."));

const rooms = {};

io.on("connection", (socket) => {
  console.log("Player connected:", socket.id);

  socket.on("createRoom", (playerName, callback) => {
    const roomCode = Math.random().toString(36).substring(2, 8).toUpperCase();

    rooms[roomCode] = {
      players: [{ id: socket.id, name: playerName, score: 0 }],
      started: false
    };

    socket.join(roomCode);
    callback({ success: true, roomCode });
  });

  socket.on("joinRoom", ({ roomCode, playerName }, callback) => {
    const room = rooms[roomCode];

    if (!room || room.players.length >= 2 || room.started) {
      return callback({ success: false, message: "Room unavailable" });
    }

    room.players.push({ id: socket.id, name: playerName, score: 0 });
    socket.join(roomCode);

    io.to(roomCode).emit("playersUpdated", room.players);
    callback({ success: true });
  });

  socket.on("disconnect", () => {
    for (const code in rooms) {
      rooms[code].players = rooms[code].players.filter(
        player => player.id !== socket.id
      );

      if (rooms[code].players.length === 0) {
        delete rooms[code];
      }
    }
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
