const express = require('express');
const axios = require('axios');
const cors = require('cors');
const path = require('path');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const PORT = 3000;

const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: '*',
        methods: ['GET', 'POST']
    }
});

app.use(cors());
app.use(express.json());
// Statik dosyalar (index.html, tabu.html vb.)
app.use(express.static(path.join(__dirname)));

// Eski Rıfkı Pro chat endpoint'i aynen dursun
app.post('/api/chat', async (req, res) => {
    try {
        const { prompt, context } = req.body;
        
        const response = await axios.post('http://127.0.0.1:11434/api/generate', {
            model: "llama3", // Bilgisayarındaki model adı (llama3, phi3 vb.)
            prompt: prompt,
            context: context,
            stream: false
        });

        res.json(response.data);
    } catch (error) {
        console.error("Hata oluştu:", error.message);
        res.status(500).json({ error: "Ollama'ya ulaşılamadı. Uygulama açık mı patron? sjsjsj" });
    }
});

// ---------------- TABU OYUNU GERÇEK ZAMANLI SUNUCU ----------------

// Basit ID üreticiler
function generateId(length = 8) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let out = '';
    for (let i = 0; i < length; i++) {
        out += chars[Math.floor(Math.random() * chars.length)];
    }
    return out;
}

function generateRoomCode() {
    return generateId(6);
}

// Bellekte kullanıcılar ve odalar
const usersById = new Map(); // userId -> { userId, name, friends: string[], currentRoom: string | null }
const socketsByUserId = new Map(); // userId -> socket
const rooms = new Map(); // roomCode -> { ... }

function safeRoomPayload(room) {
    return {
        code: room.code,
        ownerId: room.ownerId,
        players: room.players.map(id => {
            const u = usersById.get(id);
            return {
                id,
                name: u ? u.name : 'Bilinmiyor'
            };
        }),
        teamNames: room.teamNames,
        teams: room.teams,
        timeLimit: room.timeLimit,
        scores: room.scores,
        state: room.state,
        currentRound: room.currentRound
    };
}

function emitRoomUpdate(room) {
    io.to(room.code).emit('room_update', safeRoomPayload(room));
}

function removeFromRoom(userId, room) {
    room.players = room.players.filter(id => id !== userId);
    room.teams.A = room.teams.A.filter(id => id !== userId);
    room.teams.B = room.teams.B.filter(id => id !== userId);
}

io.on('connection', (socket) => {
    console.log('Bir kullanıcı bağlandı', socket.id);

    // Kullanıcı kayıt
    socket.on('register', ({ name }) => {
        const trimmed = (name || '').toString().trim();
        const finalName = trimmed || 'Misafir';
        const userId = generateId(8);

        usersById.set(userId, {
            userId,
            name: finalName,
            friends: [],
            currentRoom: null
        });
        socketsByUserId.set(userId, socket);
        socket.data.userId = userId;

        socket.emit('registered', { userId, name: finalName });
    });

    // Oda oluşturma
    socket.on('create_room', ({ userId }) => {
        const user = usersById.get(userId);
        if (!user) return;

        let code;
        do {
            code = generateRoomCode();
        } while (rooms.has(code));

        const room = {
            code,
            ownerId: userId,
            players: [userId],
            teamNames: { A: 'Takım A', B: 'Takım B' },
            teams: { A: [], B: [] },
            timeLimit: 60,
            scores: { A: 0, B: 0 },
            state: 'lobby', // lobby | playing | finished
            currentRound: 1
        };

        rooms.set(code, room);
        user.currentRoom = code;
        socket.join(code);

        socket.emit('room_joined', safeRoomPayload(room));
        emitRoomUpdate(room);
    });

    // Odaya katılma
    socket.on('join_room', ({ userId, roomCode }) => {
        const user = usersById.get(userId);
        const room = rooms.get((roomCode || '').toString().toUpperCase());
        if (!user || !room) {
            socket.emit('room_error', { message: 'Oda bulunamadı.' });
            return;
        }
        if (room.players.length >= 4) {
            socket.emit('room_error', { message: 'Oda dolu (maksimum 4 oyuncu).' });
            return;
        }

        if (!room.players.includes(userId)) {
            room.players.push(userId);
        }
        user.currentRoom = room.code;
        socket.join(room.code);

        socket.emit('room_joined', safeRoomPayload(room));
        emitRoomUpdate(room);
    });

    // Takıma katılma
    socket.on('join_team', ({ userId, roomCode, team }) => {
        const room = rooms.get(roomCode);
        const user = usersById.get(userId);
        if (!room || !user) return;
        if (team !== 'A' && team !== 'B') return;

        // Her oyuncu sadece bir takımda olsun
        room.teams.A = room.teams.A.filter(id => id !== userId);
        room.teams.B = room.teams.B.filter(id => id !== userId);
        room.teams[team].push(userId);

        emitRoomUpdate(room);
    });

    // Takım isimleri ve süreyi sadece oda sahibi güncelleyebilsin
    socket.on('update_room_settings', ({ userId, roomCode, teamNames, timeLimit }) => {
        const room = rooms.get(roomCode);
        if (!room) return;
        if (room.ownerId !== userId) return;

        if (teamNames && typeof teamNames.A === 'string' && typeof teamNames.B === 'string') {
            room.teamNames = {
                A: teamNames.A.trim() || 'Takım A',
                B: teamNames.B.trim() || 'Takım B'
            };
        }

        if (typeof timeLimit === 'number') {
            const t = Math.max(30, Math.min(180, Math.round(timeLimit)));
            room.timeLimit = t;
        }

        emitRoomUpdate(room);
    });

    // Oyunu başlatma (oda sahibi)
    socket.on('start_game', ({ userId, roomCode }) => {
        const room = rooms.get(roomCode);
        if (!room) return;
        if (room.ownerId !== userId) return;

        room.state = 'playing';
        room.currentRound = 1;
        room.scores = { A: 0, B: 0 };

        emitRoomUpdate(room);
        io.to(room.code).emit('game_started', {
            timeLimit: room.timeLimit,
            currentRound: room.currentRound
        });
    });

    // Skor güncelleme (doğru / tabu)
    socket.on('update_score', ({ userId, roomCode, team, delta }) => {
        const room = rooms.get(roomCode);
        if (!room) return;
        if (team !== 'A' && team !== 'B') return;
        if (typeof delta !== 'number') return;

        // Oda içerisindeki herhangi bir oyuncu skor güncellemesi gönderebilir
        if (!room.players.includes(userId)) return;

        room.scores[team] += delta;
        emitRoomUpdate(room);
    });

    // Tur geçişi (oda sahibi tetikler)
    socket.on('next_round', ({ userId, roomCode }) => {
        const room = rooms.get(roomCode);
        if (!room) return;
        if (room.ownerId !== userId) return;

        if (room.currentRound < 3) {
            room.currentRound += 1;
            emitRoomUpdate(room);
            io.to(room.code).emit('round_changed', {
                currentRound: room.currentRound,
                timeLimit: room.timeLimit
            });
        } else {
            // 3. turdan sonra oyunu bitir
            room.state = 'finished';
            emitRoomUpdate(room);

            let winner = null;
            if (room.scores.A > room.scores.B) winner = 'A';
            else if (room.scores.B > room.scores.A) winner = 'B';

            io.to(room.code).emit('game_over', {
                scores: room.scores,
                winnerTeam: winner,
                teamNames: room.teamNames
            });
        }
    });

    // Basit arkadaş ekleme
    socket.on('add_friend', ({ userId, friendId }) => {
        const me = usersById.get(userId);
        const friend = usersById.get(friendId);
        if (!me || !friend) {
            socket.emit('friends_error', { message: 'Kullanıcı bulunamadı.' });
            return;
        }

        if (!me.friends.includes(friendId)) me.friends.push(friendId);
        if (!friend.friends.includes(userId)) friend.friends.push(userId);

        const meSocket = socketsByUserId.get(userId);
        const friendSocket = socketsByUserId.get(friendId);

        const mapFriendsPayload = (user) =>
            user.friends.map(id => {
                const u = usersById.get(id);
                return { id, name: u ? u.name : 'Bilinmiyor' };
            });

        if (meSocket) {
            meSocket.emit('friends_update', { friends: mapFriendsPayload(me) });
        }
        if (friendSocket) {
            friendSocket.emit('friends_update', { friends: mapFriendsPayload(friend) });
        }
    });

    // Odaya arkadaş daveti
    socket.on('invite_friend_to_room', ({ fromUserId, toUserId, roomCode }) => {
        const room = rooms.get(roomCode);
        const toSocket = socketsByUserId.get(toUserId);
        const fromUser = usersById.get(fromUserId);
        if (!room || !toSocket || !fromUser) return;

        toSocket.emit('room_invitation', {
            fromUserId,
            fromName: fromUser.name,
            roomCode: room.code
        });
    });

    // Daveti kabul edip odaya girme (kısayol)
    socket.on('accept_invitation', ({ userId, roomCode }) => {
        const room = rooms.get(roomCode);
        const user = usersById.get(userId);
        if (!room || !user) return;
        if (room.players.length >= 4) {
            socket.emit('room_error', { message: 'Oda dolu (maksimum 4 oyuncu).' });
            return;
        }
        if (!room.players.includes(userId)) {
            room.players.push(userId);
        }
        user.currentRoom = room.code;
        socket.join(room.code);

        socket.emit('room_joined', safeRoomPayload(room));
        emitRoomUpdate(room);
    });

    // Bağlantı kopunca temizlik
    socket.on('disconnect', () => {
        const userId = socket.data.userId;
        if (!userId) return;

        const user = usersById.get(userId);
        if (user && user.currentRoom) {
            const room = rooms.get(user.currentRoom);
            if (room) {
                removeFromRoom(userId, room);
                if (room.players.length === 0) {
                    rooms.delete(room.code);
                } else {
                    emitRoomUpdate(room);
                }
            }
        }

        usersById.delete(userId);
        socketsByUserId.delete(userId);

        console.log('Kullanıcı ayrıldı', socket.id);
    });
});

server.listen(PORT, () => {
    console.log(`🚀 Sunucu hazır! http://localhost:${PORT} adresinden ulaşabilirsin.`);
    console.log('🃏 Tabu çok oyunculu sunucu aktif.');
});