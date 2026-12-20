const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

function createManager(dataDir = path.join(__dirname, '../data')) {
    const file = path.join(dataDir, 'league.json');
    let queue = Promise.resolve();

    function newSeason() {
        const now = new Date();
        return {
            season: {
                id: `${now.toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`,
                name: `${now.toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })} 40k League`,
                status: 'active', currentRound: 0, boardMessageId: null
            },
            players: {}, rounds: []
        };
    }

    const initialSeason = newSeason();

    function read() {
        return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : structuredClone(initialSeason);
    }

    function write(data) {
        fs.mkdirSync(dataDir, { recursive: true });
        const tmp = `${file}.tmp`;
        const fd = fs.openSync(tmp, 'w');
        try {
            fs.writeFileSync(fd, JSON.stringify(data, null, 2) + '\n');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, file);
    }

    function transaction(fn) {
        const result = queue.then(() => {
            const data = read();
            const value = fn(data);
            write(data);
            return value;
        });
        queue = result.catch(() => {});
        return result;
    }

    function recompute(data) {
        for (const player of Object.values(data.players)) {
            Object.assign(player, { byes: 0, points: 0, wins: 0, draws: 0, losses: 0, vpFor: 0, vpAgainst: 0, opponents: [] });
        }
        for (const round of data.rounds) {
            for (const match of round.pairings) {
                const p1 = data.players[match.player1Id];
                const p2 = data.players[match.player2Id];
                if (!p1) continue;
                if (match.status === 'bye') {
                    p1.byes++;
                    p1.points += 3;
                } else if (match.status === 'completed' && p2) {
                    p1.opponents.push(p2.id);
                    p2.opponents.push(p1.id);
                    p1.vpFor += match.p1Score;
                    p1.vpAgainst += match.p2Score;
                    p2.vpFor += match.p2Score;
                    p2.vpAgainst += match.p1Score;
                    if (match.outcome === 'draw') {
                        p1.draws++; p2.draws++;
                        p1.points++; p2.points++;
                    } else {
                        const winner = match.winnerId === p1.id ? p1 : p2;
                        const loser = winner === p1 ? p2 : p1;
                        winner.wins++; winner.points += 3; loser.losses++;
                    }
                }
            }
        }
    }

    function standings(data) {
        return Object.values(data.players).map(player => {
            const opponentRates = player.opponents.map(id => data.players[id]).filter(Boolean).map(opponent => {
                const games = opponent.wins + opponent.draws + opponent.losses;
                return games ? (opponent.wins + opponent.draws * 0.5) / games : 0;
            });
            return { ...player, sos: opponentRates.length ? opponentRates.reduce((a, b) => a + b, 0) / opponentRates.length : 0 };
        }).sort((a, b) => b.points - a.points || b.sos - a.sos ||
            (b.vpFor - b.vpAgainst) - (a.vpFor - a.vpAgainst) ||
            b.vpFor - a.vpFor || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    }

    function unplayedPlayerIds(data) {
        const round = (data.rounds || []).find(item => item.roundNumber === data.season.currentRound);
        return [...new Set((round?.pairings || []).filter(match => match.status === 'pending')
            .flatMap(match => [match.player1Id, match.player2Id]).filter(Boolean))];
    }

    function signup(id, name, faction, notes) {
        return transaction(data => {
            const player = data.players[id] || { id };
            Object.assign(player, { name, faction, notes, active: true });
            data.players[id] = player;
            recompute(data);
        });
    }

    function drop(id) {
        return transaction(data => {
            if (!data.players[id] || !data.players[id].active) throw new Error('That player is not signed up.');
            data.players[id].active = false;
        });
    }

    function generateRound() {
        return transaction(data => {
            if (data.rounds.some(round => round.pairings.some(match => match.status === 'pending'))) {
                throw new Error('Complete or void all pending matches before generating the next round.');
            }
            recompute(data);
            let players = standings(data).filter(player => player.active);
            if (players.length < 2) throw new Error('At least two active players are required.');
            const pairings = [];
            if (players.length % 2) {
                const fewest = Math.min(...players.map(p => p.byes));
                let index = players.length - 1;
                while (players[index].byes !== fewest) index--;
                const [bye] = players.splice(index, 1);
                pairings.push({ matchId: randomUUID(), player1Id: bye.id, player2Id: null, status: 'bye',
                    p1Score: null, p2Score: null, outcome: 'bye', winnerId: bye.id,
                    reportedBy: null, reportedByType: null, reportedAt: null });
            }
            if (!data.season.currentRound) {
                for (let i = players.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [players[i], players[j]] = [players[j], players[i]];
                }
            }
            while (players.length) {
                const p1 = players.shift();
                let index = players.findIndex(p => !p1.opponents.includes(p.id));
                if (index < 0) index = 0;
                const [p2] = players.splice(index, 1);
                pairings.push({ matchId: randomUUID(), player1Id: p1.id, player2Id: p2.id, status: 'pending',
                    p1Score: null, p2Score: null, outcome: null, winnerId: null,
                    reportedBy: null, reportedByType: null, reportedAt: null });
            }
            const round = { roundNumber: ++data.season.currentRound, status: 'open', generatedAt: new Date().toISOString(), pairings };
            data.rounds.push(round);
            recompute(data);
            return { data, round };
        });
    }

    function undoLatestRound(expectedMatchId) {
        return transaction(data => {
            const round = data.rounds[data.rounds.length - 1];
            if (!round) throw new Error('There is no round to undo.');
            if (expectedMatchId && round.pairings[0]?.matchId !== expectedMatchId) {
                throw new Error('The latest round has changed. Run /league again.');
            }
            if (round.pairings.some(match => match.status !== 'pending' && match.status !== 'bye')) {
                throw new Error('Only a round with all matches still pending can be undone.');
            }
            data.rounds.pop();
            data.season.currentRound = data.rounds[data.rounds.length - 1]?.roundNumber || 0;
            recompute(data);
            return { data, round };
        });
    }

    function result(matchId, userId, p1Score, p2Score, override = false, voidMatch = false) {
        return transaction(data => {
            const round = data.rounds.find(r => r.pairings.some(m => m.matchId === matchId));
            const match = round && round.pairings.find(m => m.matchId === matchId);
            if (!match || match.status === 'bye') throw new Error('Match not found.');
            if (!override && (round.roundNumber !== data.season.currentRound || match.status !== 'pending' ||
                ![match.player1Id, match.player2Id].includes(userId))) {
                throw new Error('This match is no longer available to report.');
            }
            if (voidMatch && !override) throw new Error('Only organisers can void a match.');
            if (!voidMatch && (![p1Score, p2Score].every(Number.isSafeInteger) || p1Score < 0 || p2Score < 0)) {
                throw new Error('Scores must be non-negative whole numbers.');
            }
            Object.assign(match, {
                status: voidMatch ? 'void' : 'completed',
                p1Score: voidMatch ? null : p1Score, p2Score: voidMatch ? null : p2Score,
                outcome: voidMatch ? 'void' : p1Score === p2Score ? 'draw' : 'win',
                winnerId: voidMatch || p1Score === p2Score ? null : p1Score > p2Score ? match.player1Id : match.player2Id,
                reportedBy: userId, reportedByType: override ? 'override' : 'report',
                reportedAt: new Date().toISOString()
            });
            round.status = round.pairings.some(m => m.status === 'pending') ? 'open' : 'completed';
            recompute(data);
            return { data, round, match };
        });
    }

    function setBoardMessage(id) {
        return transaction(data => { data.season.boardMessageId = id; });
    }

    function archive() {
        return transaction(data => {
            fs.mkdirSync(dataDir, { recursive: true });
            const archiveFile = path.join(dataDir, `league-archive-${data.season.id}.json`);
            fs.writeFileSync(archiveFile, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
            const fresh = newSeason();
            fresh.season.boardMessageId = data.season.boardMessageId;
            Object.assign(data, fresh);
            return data;
        });
    }

    return { read, signup, drop, generateRound, undoLatestRound, result, standings, unplayedPlayerIds, recompute, setBoardMessage, archive };
}

module.exports = createManager();
module.exports.createManager = createManager;
