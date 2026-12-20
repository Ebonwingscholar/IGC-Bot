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
    assert.equal(data.players['1'].draws, 1);
    assert.equal(data.players['2'].points, 1);
    await manager.result(match.matchId, 'organiser', 80, 60, true);
    data = manager.read();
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
