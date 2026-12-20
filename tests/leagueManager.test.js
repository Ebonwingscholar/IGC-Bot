const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createManager } = require('../utils/leagueManager');

function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'league-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return createManager(dir);
}

test('byes do not add VP and re-signing preserves history', async t => {
    const manager = setup(t);
    for (const id of ['1', '2', '3']) await manager.signup(id, id, 'Faction', '');
    const { round } = await manager.generateRound();
    const bye = round.pairings.find(match => match.status === 'bye');
    let data = manager.read();
    assert.equal(data.players[bye.player1Id].points, 3);
    assert.equal(data.players[bye.player1Id].vpFor, 0);
    assert.equal(data.players[bye.player1Id].vpAgainst, 0);
    await manager.drop(bye.player1Id);
    await manager.signup(bye.player1Id, 'Updated', 'New faction', 'notes');
    data = manager.read();
    assert.equal(data.players[bye.player1Id].byes, 1);
    assert.equal(data.players[bye.player1Id].active, true);
});

test('draws, overrides, and concurrent reports recompute deterministically', async t => {
    const manager = setup(t);
    await manager.signup('1', 'One', 'Faction', '');
    await manager.signup('2', 'Two', 'Faction', '');
    const { round } = await manager.generateRound();
    const match = round.pairings[0];
    const attempts = await Promise.allSettled([
        manager.result(match.matchId, match.player1Id, 50, 50),
        manager.result(match.matchId, match.player2Id, 70, 20)
    ]);
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
    let data = manager.read();
    assert.ok([match.player1Id, match.player2Id].includes(data.rounds[0].pairings[0].reportedBy));
    assert.equal(data.rounds[0].pairings[0].reportedByType, 'report');
    assert.equal(data.players['1'].draws, 1);
    assert.equal(data.players['2'].points, 1);
    await manager.result(match.matchId, 'organiser', 80, 60, true);
    data = manager.read();
    assert.equal(data.rounds[0].pairings[0].reportedBy, 'organiser');
    assert.equal(data.rounds[0].pairings[0].reportedByType, 'override');
    assert.equal(data.players[match.player1Id].points, 3);
    assert.equal(data.players[match.player2Id].losses, 1);
    assert.equal(data.players[match.player1Id].vpFor, 80);
    assert.equal(manager.standings(data).find(p => p.id === match.player2Id).sos, 1);
    await manager.result(match.matchId, 'organiser', null, null, true, true);
    data = manager.read();
    assert.equal(data.players['1'].points, 0);
    assert.equal(data.players['2'].vpFor, 0);
});

test('Swiss pairing avoids rematches and rotates byes', async t => {
    const manager = setup(t);
    for (const id of ['1', '2', '3', '4', '5']) await manager.signup(id, id, 'Faction', '');
    const first = (await manager.generateRound()).round;
    for (const match of first.pairings.filter(m => m.status === 'pending')) {
        await manager.result(match.matchId, match.player1Id, 10, 5);
    }
    const second = (await manager.generateRound()).round;
    assert.notEqual(first.pairings.find(m => m.status === 'bye').player1Id,
        second.pairings.find(m => m.status === 'bye').player1Id);
    const oldPairs = first.pairings.filter(m => m.player2Id).map(m => [m.player1Id, m.player2Id].sort().join('-'));
    for (const match of second.pairings.filter(m => m.player2Id)) {
        assert.ok(!oldPairs.includes([match.player1Id, match.player2Id].sort().join('-')));
    }
});

test('undoing a pending round restores the previous round and standings', async t => {
    const manager = setup(t);
    for (const id of ['1', '2', '3', '4']) await manager.signup(id, id, 'Faction', '');
    const first = (await manager.generateRound()).round;
    for (const match of first.pairings) await manager.result(match.matchId, match.player1Id, 20, 10);
    const before = manager.read();
    const standings = manager.standings(before);
    const second = (await manager.generateRound()).round;
    await manager.undoLatestRound(second.pairings[0].matchId);
    const after = manager.read();
    assert.deepEqual(after, before);
    assert.deepEqual(manager.standings(after), standings);
    assert.equal(after.season.currentRound, 1);
    assert.equal((await manager.generateRound()).round.roundNumber, 2);
});

test('undoing a round removes its bye points and bye history', async t => {
    const manager = setup(t);
    for (const id of ['1', '2', '3']) await manager.signup(id, id, 'Faction', '');
    const before = manager.read();
    const round = (await manager.generateRound()).round;
    const bye = round.pairings.find(match => match.status === 'bye');
    assert.equal(manager.read().players[bye.player1Id].points, 3);
    await manager.undoLatestRound(round.pairings[0].matchId);
    assert.deepEqual(manager.read(), before);
    assert.equal(manager.read().players[bye.player1Id].byes, 0);
    assert.equal(manager.read().season.currentRound, 0);
});

test('undo rejects reported or voided matches and stale confirmations', async t => {
    const manager = setup(t);
    for (const id of ['1', '2', '3', '4']) await manager.signup(id, id, 'Faction', '');
    await assert.rejects(manager.undoLatestRound(), /no round/i);
    const round = (await manager.generateRound()).round;
    await assert.rejects(manager.undoLatestRound('stale'), /latest round has changed/i);
    const match = round.pairings[0];
    await manager.result(match.matchId, match.player1Id, 20, 10);
    let before = manager.read();
    await assert.rejects(manager.undoLatestRound(match.matchId), /all matches still pending/i);
    assert.deepEqual(manager.read(), before);
    await manager.result(match.matchId, 'organiser', null, null, true, true);
    before = manager.read();
    await assert.rejects(manager.undoLatestRound(match.matchId), /all matches still pending/i);
    assert.deepEqual(manager.read(), before);
});

test('archive saves the old season and keeps the tracked board for refresh', async t => {
    const manager = setup(t);
    await manager.signup('1', 'One', 'Faction', '');
    await manager.setBoardMessage('board');
    const old = manager.read();
    const fresh = await manager.archive();
    assert.notEqual(fresh.season.id, old.season.id);
    assert.equal(fresh.season.boardMessageId, 'board');
    assert.deepEqual(fresh.players, {});
    assert.equal(manager.read().rounds.length, 0);
});

test('unplayed player lookup includes only pending matches in the current round', t => {
    const manager = setup(t);
    const data = {
        season: { currentRound: 2 },
        rounds: [
            { roundNumber: 1, pairings: [{ player1Id: 'old-1', player2Id: 'old-2', status: 'pending' }] },
            { roundNumber: 2, pairings: [
                { player1Id: 'done-1', player2Id: 'done-2', status: 'completed' },
                { player1Id: 'pending-1', player2Id: 'pending-2', status: 'pending' },
                { player1Id: 'pending-3', player2Id: 'pending-4', status: 'pending' }
            ] }
        ]
    };
    assert.deepEqual(manager.unplayedPlayerIds(data), ['pending-1', 'pending-2', 'pending-3', 'pending-4']);
});
