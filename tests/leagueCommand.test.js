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
    assert.equal(start.response.components[1].toJSON().components[0].custom_id, 'league_my_current_match');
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

test('board channel resolution prefers its dedicated channel and falls back to the league channel', () => {
    assert.equal(command.resolveBoardChannelId({
        LEAGUE_BOARD_CHANNEL_ID: ' board-channel ', LEAGUE_CHANNEL_ID: 'league-channel'
    }), 'board-channel');
    assert.equal(command.resolveBoardChannelId({ LEAGUE_BOARD_CHANNEL_ID: '', LEAGUE_CHANNEL_ID: 'league-channel' }),
        'league-channel');
    assert.equal(command.resolveBoardChannelId({ LEAGUE_CHANNEL_ID: 'league-channel' }), 'league-channel');
});

test('My Current Match shows the opponent faction and opens that match report', async t => {
    const originalRead = league.read;
    t.after(() => { league.read = originalRead; });
    const match = { matchId: 'current-match', player1Id: '1', player2Id: '2', status: 'pending' };
    league.read = () => ({
        season: { name: 'League', currentRound: 1 },
        players: { '1': { id: '1', faction: 'Adeptus' }, '2': { id: '2', faction: 'Orks' } },
        rounds: [{ roundNumber: 1, pairings: [match] }]
    });
    await command.execute(interaction('1'));
    const current = interaction('1', { customId: 'league_my_current_match' });
    await command.handleButton(current);
    assert.match(current.response.content, /<@1> vs <@2>/);
    assert.match(current.response.content, /Opponent faction: Orks/);
    assert.equal(current.response.components[0].toJSON().components[0].custom_id, 'league_current_match_report');
    const report = interaction('1', { customId: 'league_current_match_report' });
    await command.handleButton(report);
    assert.equal(report.modal.custom_id, 'league_report_modal');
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
    let posted;
    league.result = async (...values) => {
        args = values;
        return { data, round, match: { ...match, status: 'completed', p1Score: 41, p2Score: 70, winnerId: '2',
            reportedBy: '2', reportedByType: 'report' } };
    };
    await command.execute(interaction('2'));
    const select = interaction('2', { customId: 'league_main_menu', values: ['report'] });
    await command.handleSelectMenu(select);
    assert.equal(select.modal.custom_id, 'league_report_modal');
    const submit = interaction('2', {
        customId: 'league_report_modal',
        channel: { send: async value => { posted = value; } },
        fields: { getTextInputValue: field => field === 'your_vp' ? '70' : '41' }
    });
    await command.handleModalSubmit(submit);
    league.result = originalResult;
    assert.deepEqual(args.slice(0, 4), ['m', '2', 41, 70]);
    assert.match(submit.response.content, /saved/);
    assert.match(posted.embeds[0].toJSON().description, /Reported by <@2>/);
});

test('non-organisers cannot invoke organiser controls', async () => {
    await command.execute(interaction('player'));
    const select = interaction('player', { customId: 'league_main_menu', values: ['admin'] });
    await command.handleSelectMenu(select);
    assert.match(select.response.content, /cannot/);
});

test('standings display mobile-friendly entries in ranking order', async t => {
    const originalRead = league.read;
    t.after(() => { league.read = originalRead; });
    const players = {
        '1': { id: '1', name: 'Alpha *Ace*', points: 3, wins: 1, draws: 0, losses: 0, byes: 1, vpFor: 80, vpAgainst: 40, opponents: ['2'] },
        '2': { id: '2', name: 'Beta', points: 0, wins: 0, draws: 0, losses: 1, byes: 2, vpFor: 40, vpAgainst: 80, opponents: ['1'] }
    };
    league.read = () => ({ season: { name: 'League' }, players });
    await command.execute(interaction('viewer'));
    const select = interaction('viewer', { customId: 'league_main_menu', values: ['standings'] });
    await command.handleSelectMenu(select);
    const embed = select.response.embeds[0].toJSON();
    assert.equal(embed.title, 'League — Standings');
    assert.equal(embed.description,
        '**1. Alpha \\*Ace\\* — 3 pts — 1-0-0 (1 bye)**\nDiff: +40 | VP: 80 | SoS: 0.00\n\n' +
        '**2. Beta — 0 pts — 0-0-1 (2 byes)**\nDiff: -40 | VP: 40 | SoS: 1.00');
    assert.equal(embed.footer.text, 'Pts: 3 Win / 1 Draw / 0 Loss • Tiebreakers: Pts > SoS > VP Diff > VP');
    assert.deepEqual(select.response.allowedMentions, { parse: [] });
});

test('standings handle empty and oversized leagues', async t => {
    const originalRead = league.read;
    t.after(() => { league.read = originalRead; });
    const data = { season: { name: 'League' }, players: {} };
    league.read = () => data;
    await command.execute(interaction('viewer'));
    const select = interaction('viewer', { customId: 'league_main_menu', values: ['standings'] });
    await command.handleSelectMenu(select);
    assert.equal(select.response.embeds[0].toJSON().description, 'No players have signed up yet.');

    for (let i = 0; i < 200; i++) {
        data.players[i] = { id: String(i), name: `Player ${i}`, points: 0, wins: 0, draws: 0, losses: 0,
            vpFor: 0, vpAgainst: 0, opponents: [] };
    }
    await command.handleSelectMenu(select);
    const description = select.response.embeds[0].toJSON().description;
    assert.ok(description.length <= 4096);
    assert.match(description, /\n\n… additional players omitted$/);
    assert.match(description, /SoS: 0\.00\n\n… additional players omitted$/);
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
