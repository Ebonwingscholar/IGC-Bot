const test = require('node:test');
const assert = require('node:assert/strict');
const league = require('../utils/leagueManager');
const command = require('../commands/league');

function interaction(id, extras = {}) {
    return {
        user: { id, username: `User ${id}` },
        member: { displayName: `Player ${id}`, permissions: { has: () => false }, roles: { cache: new Map() } },
        message: { interactionMetadata: { user: { id } } },
        values: [], channel: { send: async () => ({}) },
        reply: async function (value) { this.response = value; },
        deferUpdate: async function () { this.deferred = true; },
        deferReply: async function () { this.deferred = true; },
        editReply: async function (value) { this.response = value; },
        showModal: async function (value) { this.modal = value.toJSON(); },
        ...extras
    };
}

test('menu ownership is enforced and signup opens a modal', async () => {
    const start = interaction('owner');
    await command.execute(start);
    assert.equal(start.response.ephemeral, true);
    assert.equal(start.response.components[0].toJSON().components[0].custom_id, 'league_main_menu');
    const other = interaction('other', {
        customId: 'league_main_menu', values: ['signup'],
        message: { interactionMetadata: { user: { id: 'owner' } } }
    });
    await command.handleSelectMenu(other);
    assert.match(other.response.content, /not yours|expired/);
    const owner = interaction('owner', { customId: 'league_main_menu', values: ['signup'] });
    await command.handleSelectMenu(owner);
    assert.equal(owner.modal.custom_id, 'league_signup_modal');
});

test('player two scores are mapped to the correct pairing', async t => {
    const originalRead = league.read;
    const originalResult = league.result;
    t.after(() => { league.read = originalRead; league.result = originalResult; });
    const match = { matchId: 'm', player1Id: '1', player2Id: '2', status: 'pending' };
    const round = { roundNumber: 1, pairings: [match] };
    const data = {
        season: { name: 'League', currentRound: 1, boardMessageId: null },
        players: { '1': { id: '1', name: 'One', faction: 'A' }, '2': { id: '2', name: 'Two', faction: 'B' } },
        rounds: [round]
    };
    league.read = () => data;
    let args;
    league.result = async (...values) => {
        args = values;
        return { data, round, match: { ...match, status: 'completed', p1Score: 41, p2Score: 70, winnerId: '2' } };
    };
    await command.execute(interaction('2'));
    const select = interaction('2', { customId: 'league_main_menu', values: ['report'] });
    await command.handleSelectMenu(select);
    assert.equal(select.modal.custom_id, 'league_report_modal');
    const submit = interaction('2', {
        customId: 'league_report_modal',
        fields: { getTextInputValue: field => field === 'your_vp' ? '70' : '41' }
    });
    await command.handleModalSubmit(submit);
    assert.deepEqual(args.slice(0, 4), ['m', '2', 41, 70]);
    assert.match(submit.response.content, /saved/);
});

test('non-organisers cannot invoke organiser controls', async () => {
    await command.execute(interaction('player'));
    const select = interaction('player', { customId: 'league_main_menu', values: ['admin'] });
    await command.handleSelectMenu(select);
    assert.match(select.response.content, /cannot/);
});

test('organisers can drop players beyond the first menu page', async t => {
    const originalRead = league.read;
    const originalDrop = league.drop;
    t.after(() => { league.read = originalRead; league.drop = originalDrop; });
    const players = {};
    for (let i = 1; i <= 30; i++) players[String(i)] = { id: String(i), name: `Player ${i}`, active: true };
    league.read = () => ({ players, season: { boardMessageId: null } });
    let dropped;
    league.drop = async id => { dropped = id; };
    const admin = { displayName: 'Admin', permissions: { has: () => true } };
    await command.execute(interaction('admin', { member: admin }));
    await command.handleSelectMenu(interaction('admin', { member: admin, customId: 'league_main_menu', values: ['admin'] }));
    const drop = interaction('admin', { member: admin, customId: 'league_admin_menu', values: ['drop'] });
    await command.handleSelectMenu(drop);
    assert.ok(drop.response.components[0].toJSON().components[0].options.length <= 25);
    const next = interaction('admin', { member: admin, customId: 'league_drop_select', values: ['page:1'] });
    await command.handleSelectMenu(next);
    assert.match(next.response.content, /page 2 of 2/);
    await command.handleSelectMenu(interaction('admin', { member: admin, customId: 'league_drop_select', values: ['30'] }));
    assert.equal(dropped, '30');
});
