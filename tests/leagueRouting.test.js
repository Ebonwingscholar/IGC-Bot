const test = require('node:test');
const assert = require('node:assert/strict');
const { Client, Events, ChannelType } = require('discord.js');

test('league and booking interactions are isolated to configured channels', async t => {
    const login = Client.prototype.login;
    Client.prototype.login = async () => {};
    const { client } = require('../index');
    Client.prototype.login = login;
    const oldLeague = process.env.LEAGUE_CHANNEL_ID;
    const oldBooking = process.env.BOOKING_CHANNEL_ID;
    t.after(() => {
        if (oldLeague === undefined) delete process.env.LEAGUE_CHANNEL_ID; else process.env.LEAGUE_CHANNEL_ID = oldLeague;
        if (oldBooking === undefined) delete process.env.BOOKING_CHANNEL_ID; else process.env.BOOKING_CHANNEL_ID = oldBooking;
        client.destroy();
    });
    const route = client.listeners(Events.InteractionCreate)[0];
    let called = 0;
    client.commands.set('league', { execute: async () => { called++; }, handleSelectMenu: async () => { called++; },
        handleModalSubmit: async () => { called++; }, handleButton: async () => { called++; } });
    client.commands.set('book', { execute: async () => { called++; } });
    function make(commandName, channelId, customId) {
        return {
            commandName, channelId, customId, guildId: 'guild', channel: { type: ChannelType.GuildText },
            isChatInputCommand: () => !customId, isStringSelectMenu: () => Boolean(customId),
            isUserSelectMenu: () => false, isModalSubmit: () => false, isButton: () => false,
            reply: async function (reply) { this.response = reply; }
        };
    }
    delete process.env.LEAGUE_CHANNEL_ID;
    const missing = make('league', 'league-channel');
    await route(missing);
    assert.match(missing.response.content, /LEAGUE_CHANNEL_ID is not configured/);
    process.env.LEAGUE_CHANNEL_ID = 'league-channel';
    process.env.BOOKING_CHANNEL_ID = 'booking-channel';
    const blockedLeague = make('league', 'booking-channel');
    await route(blockedLeague);
    assert.equal(blockedLeague.response.ephemeral, true);
    const blockedBook = make('book', 'league-channel');
    await route(blockedBook);
    assert.equal(blockedBook.response.ephemeral, true);
    await route(make('league', 'league-channel'));
    await route(make(null, 'league-channel', 'league_main_menu'));
    const modal = make(null, 'league-channel', 'league_signup_modal');
    modal.isStringSelectMenu = () => false;
    modal.isModalSubmit = () => true;
    await route(modal);
    const button = make(null, 'league-channel', 'league_optout_confirm');
    button.isStringSelectMenu = () => false;
    button.isButton = () => true;
    await route(button);
    const blockedModal = { ...modal, channelId: 'booking-channel' };
    await route(blockedModal);
    assert.equal(blockedModal.response.ephemeral, true);
    await route(make('book', 'booking-channel'));
    assert.equal(called, 5);
});
