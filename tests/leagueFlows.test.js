const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const league = require('../utils/leagueManager');
const command = require('../commands/league');

function interaction(id, extras = {}) {
    return {
        user: { id, username: `User ${id}` },
        member: { displayName: `Player ${id}`, permissions: { has: () => false } },
        message: { interactionMetadata: { user: { id } } },
        channel: { send: async () => ({}) },
        reply: async function (value) { this.response = value; },
        deferUpdate: async () => {},
        deferReply: async () => {},
        editReply: async function (value) { this.response = value; },
        showModal: async function (value) { this.modal = value.toJSON(); },
        ...extras
    };
}

function setup(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'league-flow-'));
    const manager = league.createManager(dir);
    const originals = {};
    for (const key of Object.keys(manager)) {
        originals[key] = league[key];
        league[key] = manager[key];
    }
    const board = process.env.LEAGUE_BOARD_MESSAGE_ID;
    delete process.env.LEAGUE_BOARD_MESSAGE_ID;
    t.after(() => {
        Object.assign(league, originals);
        if (board === undefined) delete process.env.LEAGUE_BOARD_MESSAGE_ID;
        else process.env.LEAGUE_BOARD_MESSAGE_ID = board;
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return manager;
}

async function select(id, customId, value, extras = {}) {
    const i = interaction(id, { customId, values: [value], ...extras });
    await command.handleSelectMenu(i);
    return i;
}

async function submit(id, customId, values, extras = {}) {
    const i = interaction(id, { customId, fields: { getTextInputValue: field => values[field] }, ...extras });
    await command.handleModalSubmit(i);
    return i;
}

test('signup, opt-out, pairings, reporting and organiser overrides', async t => {
    const manager = setup(t);
    const admin = { member: { displayName: 'Admin', permissions: { has: () => true } } };
    for (const id of ['1', '2']) {
        await command.execute(interaction(id));
        assert.equal((await select(id, 'league_main_menu', 'signup')).modal.custom_id, 'league_signup_modal');
        if (id === '1') {
            const invalid = await submit(id, 'league_signup_modal', { faction: ' ', notes: '' });
            assert.match(invalid.response.content, /Faction is required/);
            assert.deepEqual(manager.read().players, {});
        }
        const signed = await submit(id, 'league_signup_modal', { faction: ' Faction ', notes: ' notes ' });
        assert.match(signed.response.content, /signed up/);
        assert.equal(manager.read().players[id].faction, 'Faction');
    }
    await command.execute(interaction('admin', admin));
    await select('admin', 'league_main_menu', 'admin', admin);
    const generated = await select('admin', 'league_admin_menu', 'generate', admin);
    assert.match(generated.response.content, /Round 1 generated/);
    const match = manager.read().rounds[0].pairings[0];
    const view = await select('1', 'league_main_menu', 'pairings');
    assert.match(view.response.embeds[0].toJSON().description, /Pending/);
    assert.deepEqual(view.response.allowedMentions, { parse: [] });

    const optout = await select('1', 'league_main_menu', 'optout');
    assert.match(optout.response.content, /reported or voided before the next round/);
    const confirm = interaction('1', { customId: 'league_optout_confirm' });
    await command.handleButton(confirm);
    assert.equal(manager.read().players['1'].active, false);
    await assert.rejects(manager.generateRound(), /pending matches/);

    await command.execute(interaction('2'));
    assert.equal((await select('2', 'league_main_menu', 'report')).modal.custom_id, 'league_report_modal');
    const invalid = await submit('2', 'league_report_modal', { your_vp: '-1', opponent_vp: '40' });
    assert.match(invalid.response.content, /non-negative whole-number scores/);
    assert.equal(manager.read().rounds[0].pairings[0].status, 'pending');
    const reported = await submit('2', 'league_report_modal', { your_vp: '70', opponent_vp: '40' });
    assert.match(reported.response.content, /saved/);
    const saved = manager.read().rounds[0].pairings[0];
    assert.equal(saved.winnerId, '2');
    assert.equal(saved[match.player2Id === '2' ? 'p2Score' : 'p1Score'], 70);
    await assert.rejects(manager.result(match.matchId, '1', 1, 0), /no longer available/);

    await command.execute(interaction('outsider'));
    const denied = await select('outsider', 'league_main_menu', 'admin');
    assert.match(denied.response.content, /cannot/);
    await select('admin', 'league_main_menu', 'admin', admin);
    await select('admin', 'league_admin_menu', 'override', admin);
    assert.equal((await select('admin', 'league_override_select', match.matchId, admin)).modal.custom_id, 'league_override_modal');
    const edited = await submit('admin', 'league_override_modal', { your_vp: '80', opponent_vp: '80' }, admin);
    assert.match(edited.response.content, /saved/);
    assert.equal(manager.read().rounds[0].pairings[0].outcome, 'draw');
    await select('admin', 'league_main_menu', 'admin', admin);
    await select('admin', 'league_admin_menu', 'override', admin);
    await select('admin', 'league_override_select', match.matchId, admin);
    const voided = await submit('admin', 'league_override_modal', { your_vp: '', opponent_vp: '' }, admin);
    assert.match(voided.response.content, /voided/);
    assert.equal(manager.read().rounds[0].pairings[0].status, 'void');
    assert.equal(manager.read().players['2'].points, 0);
});

test('a board lookup failure does not hide a successful signup', async t => {
    const manager = setup(t);
    await command.execute(interaction('refresh'));
    await select('refresh', 'league_main_menu', 'signup');
    league.read = () => { throw new Error('board lookup failed'); };
    const signed = await submit('refresh', 'league_signup_modal', { faction: 'Faction', notes: '' });
    assert.match(signed.response.content, /signed up.*Could not refresh the board/);
    assert.equal(manager.read().players.refresh.active, true);
});

test('organiser confirms undo, refreshes the board, and can regenerate', async t => {
    const manager = setup(t);
    for (const id of ['1', '2', '3']) await manager.signup(id, id, 'Faction', '');
    await manager.setBoardMessage('board');
    await manager.generateRound();
    let boardEdit;
    const admin = {
        member: { permissions: { has: () => true } },
        channel: { messages: { fetch: async () => ({ id: 'board', edit: async value => { boardEdit = value; } }) } }
    };
    await command.execute(interaction('admin-undo', admin));
    await select('admin-undo', 'league_main_menu', 'admin', admin);
    const prompt = await select('admin-undo', 'league_admin_menu', 'undo', admin);
    assert.match(prompt.response.content, /Undo round 1/);
    assert.equal(prompt.response.components[0].toJSON().components[0].custom_id, 'league_undo_confirm');
    const denied = interaction('admin-undo', { ...admin, member: { permissions: { has: () => false } }, customId: 'league_undo_confirm' });
    await command.handleButton(denied);
    assert.match(denied.response.content, /unavailable/);
    assert.equal(manager.read().season.currentRound, 1);
    const confirm = interaction('admin-undo', { ...admin, customId: 'league_undo_confirm' });
    await command.handleButton(confirm);
    assert.match(confirm.response.content, /Round 1 rolled back.*re-run Generate & Post Round Pairings/);
    assert.equal(manager.read().season.currentRound, 0);
    assert.equal(boardEdit.embeds.length, 1);
    assert.match(boardEdit.embeds[0].toJSON().title, /Standings/);
    assert.equal((await manager.generateRound()).round.roundNumber, 1);
});

test('override menu pages older matches and rejects stale selections', async t => {
    const manager = setup(t);
    const admin = { member: { permissions: { has: () => true } } };
    const data = { season: { name: 'League' }, players: {}, rounds: [{
        roundNumber: 1, pairings: Array.from({ length: 30 }, (_, i) =>
            ({ matchId: `match-${i}`, player1Id: '1', player2Id: '2', status: 'completed' }))
    }] };
    league.read = () => data;
    await command.execute(interaction('admin-page', admin));
    await select('admin-page', 'league_main_menu', 'admin', admin);
    const first = await select('admin-page', 'league_admin_menu', 'override', admin);
    assert.match(first.response.content, /page 1 of 2/);
    assert.equal(first.response.components[0].toJSON().components[0].options.length, 24);
    const next = await select('admin-page', 'league_override_select', 'page:1', admin);
    assert.match(next.response.content, /page 2 of 2/);
    const stale = await select('admin-page', 'league_override_select', 'match-0', admin);
    assert.match(stale.response.content, /no longer available/);
    const previous = await select('admin-page', 'league_override_select', 'page:0', admin);
    assert.match(previous.response.content, /page 1 of 2/);
    await select('admin-page', 'league_override_select', 'page:1', admin);
    const oldest = await select('admin-page', 'league_override_select', 'match-29', admin);
    assert.equal(oldest.modal.custom_id, 'league_override_modal');
    assert.deepEqual(manager.read().players, {});
});
