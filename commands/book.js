const { 
    SlashCommandBuilder, 
    ActionRowBuilder, 
    StringSelectMenuBuilder, 
    StringSelectMenuOptionBuilder,
    UserSelectMenuBuilder,
    ModalBuilder, 
    TextInputBuilder, 
    TextInputStyle
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const tableManager = require('../utils/tableManager');
const eventManager = require('../utils/eventManager');
require('dotenv').config();

const activeBookFlows = new Map();

async function sendPaymentReminder(client, userIds, tableNumber, playerNames, gameName, sessionLabel) {
    const uniqueIds = [...new Set(userIds.filter(Boolean))];
    const failedUsers = [];
    const { BANK_ACCOUNT_NAME, BANK_SORT_CODE, BANK_ACCOUNT_NUMBER } = process.env;
    const hasBankDetails = BANK_ACCOUNT_NAME && BANK_SORT_CODE && BANK_ACCOUNT_NUMBER &&
        BANK_SORT_CODE !== '12-34-56' && BANK_ACCOUNT_NUMBER !== '12345678';
    const paymentDetails = hasBankDetails
        ? `💳 **Bank Transfer Details**
- **Account Name:** ${BANK_ACCOUNT_NAME}
- **Sort Code:** ${BANK_SORT_CODE}
- **Account Number:** ${BANK_ACCOUNT_NUMBER}

Reference: "Table ${tableNumber} ${sessionLabel}"`
        : 'Please contact the club organisers for payment details.';

    const reminderMessage = `
**Payment Reminder for Table ${tableNumber}**
Session Date: **${sessionLabel}**
Reservation: ${playerNames} — Game: ${gameName}

Please pay your table fee before playing.
${paymentDetails}
    `.trim();

    for (const id of uniqueIds) {
        try {
            const user = await client.users.fetch(id);
            if (!user || user.bot) throw new Error('User cannot receive a payment reminder');
            await user.send(reminderMessage);
        } catch (err) {
            console.warn(`Could not send payment reminder DM to ${id}:`, err.message);
            failedUsers.push(`<@${id}>`);
        }
    }

    return failedUsers;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('book')
        .setDescription('Book or join a wargaming table for Thursday club nights or special events'),

    async execute(interaction) {
        const typeMenu = new StringSelectMenuBuilder()
            .setCustomId('book_select_type')
            .setPlaceholder('📂 Select what you would like to book...')
            .addOptions([
                { label: 'Thursday Club Night', value: 'thursday', description: 'Book or join a table for a bi-weekly Thursday night', emoji: '🍺' },
                { label: 'Special Club Event', value: 'event', description: 'Book or join a table for an upcoming weekend event', emoji: '📅' }
            ]);

        await interaction.reply({
            content: '🎲 **Wargaming Table Booking**\nStep 1: What type of gaming night are you booking for?',
            components: [new ActionRowBuilder().addComponents(typeMenu)],
            ephemeral: true
        });
    },

    async handleSelectMenu(interaction) {
        // --- STEP 1: Choose Type (Thursday vs Event) ---
        if (interaction.customId === 'book_select_type') {
            await interaction.deferUpdate();
            const type = interaction.values[0];
            activeBookFlows.set(interaction.user.id, { type });

            if (type === 'thursday') {
                const options = [];
                const now = new Date();
                const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

                let closedDates = [];
                const closedFilePath = path.join(__dirname, '../data/closed-dates.json');
                try {
                    if (fs.existsSync(closedFilePath)) {
                        closedDates = JSON.parse(fs.readFileSync(closedFilePath, 'utf8'));
                    }
                } catch (err) {
                    console.error('Error reading closed-dates.json:', err);
                }

                const formatDate = (dObj) => {
                    const y = dObj.getFullYear();
                    const m = String(dObj.getMonth() + 1).padStart(2, '0');
                    const d = String(dObj.getDate()).padStart(2, '0');
                    return `${y}-${m}-${d}`;
                };

                // Anchor date: 5th Nov 2026 (Month is 0-indexed: 10 = Nov)
                let currentThursday = new Date(2026, 10, 5);

                while (formatDate(currentThursday) < todayStr) {
                    currentThursday.setDate(currentThursday.getDate() + 14);
                }

                while (options.length < 3) {
                    const dateStr = formatDate(currentThursday);
                    
                    if (!closedDates.includes(dateStr)) {
                        options.push(new StringSelectMenuOptionBuilder().setLabel(dateStr).setValue(dateStr));
                    }

                    currentThursday.setDate(currentThursday.getDate() + 14);
                }

                const thursdayMenu = new StringSelectMenuBuilder()
                    .setCustomId('book_thursday_date')
                    .setPlaceholder('📅 Select Thursday date...')
                    .addOptions(options);

                await interaction.editReply({
                    content: '🍺 **Thursday Night Booking (Bi-weekly)**\nSelect date:',
                    components: [new ActionRowBuilder().addComponents(thursdayMenu)]
                });
            } else if (type === 'event') {
                const events = eventManager.getUpcomingEvents();
                if (events.length === 0) {
                    return interaction.editReply({ 
                        content: '❌ There are currently no upcoming special events scheduled.', 
                        components: [] 
                    });
                }

                const eventMenu = new StringSelectMenuBuilder()
                    .setCustomId('book_event_date')
                    .setPlaceholder('📅 Select event date...')
                    .addOptions(
                        events.map(e => new StringSelectMenuOptionBuilder().setLabel(e.label).setValue(e.value))
                    );

                await interaction.editReply({
                    content: '📅 **Special Event Booking**\nSelect event date:',
                    components: [new ActionRowBuilder().addComponents(eventMenu)]
                });
            }
        }

        // --- BRANCH A: Thursday Booking Steps ---
        else if (interaction.customId === 'book_thursday_date') {
            await interaction.deferUpdate();
            const flow = activeBookFlows.get(interaction.user.id) || {};
            flow.date = interaction.values[0];
            activeBookFlows.set(interaction.user.id, flow);

            const dayRes = tableManager.getAllReservations(flow.date);

            const actionOptions = [
                { label: 'Start a New Table', value: 'create', description: 'Reserve a fresh Thursday table slot for your game', emoji: '➕' }
            ];

            for (const res of dayRes) {
                if (res && res.tableNumber) {
                    actionOptions.push({
                        label: `Join Table ${res.tableNumber}: ${res.gameName}`,
                        description: `Host: ${res.username} | Roster: ${res.playerNames}`,
                        value: `join_${res.tableNumber}`
                    });
                }
            }

            const actionMenu = new StringSelectMenuBuilder()
                .setCustomId('book_thursday_action')
                .setPlaceholder('🎲 Start a new table or join an existing one...')
                .addOptions(actionOptions.map(opt => new StringSelectMenuOptionBuilder(opt)));

            await interaction.editReply({
                content: `🍺 **Thursday Night Booking** (${flow.date})\nChoose action:`,
                components: [new ActionRowBuilder().addComponents(actionMenu)]
            });
        }
        else if (interaction.customId === 'book_thursday_action') {
            const flow = activeBookFlows.get(interaction.user.id) || {};
            const val = interaction.values[0];

            if (val === 'create') {
                await interaction.deferUpdate();
                flow.action = 'create';
                activeBookFlows.set(interaction.user.id, flow);

                const userSelect = new UserSelectMenuBuilder()
                    .setCustomId('book_thursday_players')
                    .setPlaceholder('👥 Select gaming partners / opponents (you are included)...')
                    .setMinValues(1)
                    .setMaxValues(8);

                await interaction.editReply({
                    content: `🍺 **New Thursday Table** (${flow.date})\nSelect or tag your playing partners below (you are included automatically):`,
                    components: [new ActionRowBuilder().addComponents(userSelect)]
                });
            } else if (val.startsWith('join_')) {
                const tableNum = parseInt(val.replace('join_', ''));
                await interaction.deferUpdate();
                try {
                    const nickname = interaction.guild 
                        ? (await interaction.guild.members.fetch(interaction.user.id)).displayName 
                        : interaction.user.username;
                    
                    const dayRes = tableManager.getAllReservations(flow.date);
                    const res = dayRes.find(r => r.tableNumber === tableNum);

                    if (!res) {
                        return interaction.editReply({ content: `❌ Table ${tableNum} is no longer active.`, components: [] });
                    }

                    let updatedPlayers = res.playerNames;
                    if (!res.playerNames.toLowerCase().includes(nickname.toLowerCase())) {
                        updatedPlayers = `${res.playerNames}, ${nickname}`;
                        tableManager.updateTablePlayers(tableNum, flow.date, res.session || 'Evening 18:00-22:00', updatedPlayers);
                    }

                    const failedDMs = await sendPaymentReminder(
                        interaction.client,
                        [interaction.user.id],
                        tableNum,
                        updatedPlayers,
                        res.gameName,
                        `Thursday, ${flow.date}`
                    );

                    activeBookFlows.delete(interaction.user.id);

                    const dmNote = failedDMs.length > 0
                        ? '\n⚠️ *Could not DM your payment reminder—please check your Discord privacy settings allow server DMs.*'
                        : '\n💳 *Payment reminder has been DMed to you.*';

                    await interaction.editReply({
                        content: `🎉 **Successfully joined Table ${tableNum}!**\nYou have been added to the Thursday roster for **${flow.date}** (${res.gameName}).${dmNote}`,
                        components: []
                    });
                } catch (err) {
                    await interaction.editReply({ content: `❌ ${err.message}`, components: [] });
                }
            }
        }

        // --- BRANCH B: Event Booking Steps ---
        else if (interaction.customId === 'book_event_date') {
            await interaction.deferUpdate();
            const flow = activeBookFlows.get(interaction.user.id) || {};
            flow.date = interaction.values[0];
            activeBookFlows.set(interaction.user.id, flow);

            const slotMenu = new StringSelectMenuBuilder()
                .setCustomId('book_event_slot')
                .setPlaceholder('⏱️ Select time slot...')
                .addOptions([
                    { label: 'Morning (AM)', value: 'AM', description: '10:00 - 14:00' },
                    { label: 'Afternoon (PM)', value: 'PM', description: '14:00 - 18:00' },
                    { label: 'Whole Day', value: 'Whole Day', description: '10:00 - 18:00' }
                ]);

            await interaction.editReply({
                content: `📅 **Event Booking** (${flow.date})\nSelect time slot:`,
                components: [new ActionRowBuilder().addComponents(slotMenu)]
            });
        }
        else if (interaction.customId === 'book_event_slot') {
            await interaction.deferUpdate();
            const flow = activeBookFlows.get(interaction.user.id) || {};
            flow.slot = interaction.values[0];
            activeBookFlows.set(interaction.user.id, flow);

            const joinable = eventManager.getJoinableTables(flow.date, flow.slot);
            const actionOptions = [
                { label: 'Start a New Table', value: 'create', description: 'Reserve a fresh table slot for your game', emoji: '➕' }
            ];

            if (joinable.length > 0) {
                joinable.forEach(t => {
                    actionOptions.push({
                        label: `Join Table ${t.tableNumber}: ${t.gameName}`,
                        description: `Host: ${t.organizer} (${t.currentPlayers}/${t.maxPlayers} players)`,
                        value: `join_${t.tableNumber}`
                    });
                });
            }

            const actionMenu = new StringSelectMenuBuilder()
                .setCustomId('book_event_action')
                .setPlaceholder('🎲 Start a new table or join an existing one...')
                .addOptions(actionOptions.map(opt => new StringSelectMenuOptionBuilder(opt)));

            await interaction.editReply({
                content: `📅 **Event Booking** (${flow.date} — ${flow.slot})\nChoose action:`,
                components: [new ActionRowBuilder().addComponents(actionMenu)]
            });
        }
        else if (interaction.customId === 'book_event_action') {
            const flow = activeBookFlows.get(interaction.user.id) || {};
            const val = interaction.values[0];

            if (val === 'create') {
                await interaction.deferUpdate();
                flow.action = 'create';
                activeBookFlows.set(interaction.user.id, flow);

                const userSelect = new UserSelectMenuBuilder()
                    .setCustomId('book_event_players')
                    .setPlaceholder('👥 Tag playing partners (you are included)...')
                    .setMinValues(1)
                    .setMaxValues(8);

                await interaction.editReply({
                    content: `📅 **New Event Table** (${flow.date} — ${flow.slot})\nSelect or tag your playing partners below (you are included automatically):`,
                    components: [new ActionRowBuilder().addComponents(userSelect)]
                });
            } else if (val.startsWith('join_')) {
                const tableNum = parseInt(val.replace('join_', ''));
                await interaction.deferUpdate();
                try {
                    const nickname = interaction.guild 
                        ? (await interaction.guild.members.fetch(interaction.user.id)).displayName 
                        : interaction.user.username;
                    
                    const joinable = eventManager.getJoinableTables(flow.date, flow.slot);
                    const targetTable = joinable.find(t => t.tableNumber === tableNum);

                    eventManager.joinBooking(flow.date, tableNum, flow.slot, interaction.user.id, nickname);

                    const failedDMs = await sendPaymentReminder(
                        interaction.client,
                        [interaction.user.id],
                        tableNum,
                        nickname,
                        targetTable ? targetTable.gameName : 'Special Event',
                        `${flow.date} (${flow.slot})`
                    );

                    activeBookFlows.delete(interaction.user.id);

                    const dmNote = failedDMs.length > 0
                        ? '\n⚠️ *Could not DM your payment reminder—please check your Discord privacy settings allow server DMs.*'
                        : '\n💳 *Payment reminder has been DMed to you.*';

                    await interaction.editReply({
                        content: `🎉 **Successfully joined Table ${tableNum}!**\nYou have been added to the roster for ${flow.date} (${flow.slot}).${dmNote}`,
                        components: []
                    });
                } catch (err) {
                    await interaction.editReply({ content: `❌ ${err.message}`, components: [] });
                }
            }
        }
    },

    async handleUserSelect(interaction) {
        const flow = activeBookFlows.get(interaction.user.id);
        if (!flow) {
            return interaction.reply({ content: '❌ Session expired. Please run `/book` again.', ephemeral: true });
        }

        const selectedUsers = interaction.users;
        if (selectedUsers.size + (selectedUsers.has(interaction.user.id) ? 0 : 1) > 8) {
            return interaction.reply({ content: '❌ A table can have at most 8 players including you. Please select fewer players.', ephemeral: true });
        }

        const selfMember = interaction.guild
            ? await interaction.guild.members.fetch(interaction.user.id).catch(() => null)
            : null;
        const selfName = selfMember ? selfMember.displayName : interaction.user.username;
        const roster = [{ id: interaction.user.id, name: selfName }];

        for (const [userId, user] of selectedUsers) {
            if (userId === interaction.user.id) continue;
            const member = interaction.guild ? await interaction.guild.members.fetch(userId).catch(() => null) : null;
            const displayName = member ? member.displayName : user.username;
            roster.push({ id: userId, name: displayName });
        }

        flow.roster = roster;
        activeBookFlows.set(interaction.user.id, flow);

        if (interaction.customId === 'book_thursday_players') {
            const modal = new ModalBuilder()
                .setCustomId('book_thursday_modal')
                .setTitle('Thursday Table Details');

            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('modal_game')
                        .setLabel('Game System / Title')
                        .setPlaceholder('e.g. Warhammer 40k, BattleTech, Star Wars Shatterpoint')
                        .setRequired(true)
                        .setStyle(TextInputStyle.Short)
                )
            );

            return interaction.showModal(modal);
        } else if (interaction.customId === 'book_event_players') {
            const modal = new ModalBuilder()
                .setCustomId('book_event_modal')
                .setTitle('Event Table Setup');

            modal.addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('modal_game')
                        .setLabel('Game System / Title')
                        .setPlaceholder('e.g. Marvel Crisis Protocol')
                        .setRequired(true)
                        .setStyle(TextInputStyle.Short)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('modal_max_players')
                        .setLabel('Max Players Allowed (Default 8)')
                        .setValue('8')
                        .setRequired(true)
                        .setStyle(TextInputStyle.Short)
                )
            );

            return interaction.showModal(modal);
        }
    },

    async handleModalSubmit(interaction) {
        await interaction.deferReply({ ephemeral: true });
        const flow = activeBookFlows.get(interaction.user.id);

        if (!flow) {
            return interaction.editReply({ content: '❌ Session expired. Please run `/book` again.' });
        }

        const gameName = interaction.fields.getTextInputValue('modal_game').trim();
        const roster = flow.roster || [{ id: interaction.user.id, name: interaction.user.username }];
        const primaryHost = roster[0];
        const mentions = roster.map(p => `<@${p.id}>`).join(', ');
        const playerIds = roster.map(p => p.id);
        const playerNamesString = roster.map(p => p.name).join(', ');

        try {
            if (interaction.customId === 'book_thursday_modal') {
                const res = tableManager.addReservation(
                    primaryHost.id, 
                    primaryHost.name, 
                    playerNamesString, 
                    gameName, 
                    flow.date, 
                    'Evening 18:00-22:00'
                );

                const tableNum = (typeof res === 'object' && res !== null) ? (res.tableNumber || res.table || res) : res;

                const failedDMs = await sendPaymentReminder(
                    interaction.client,
                    playerIds,
                    tableNum,
                    playerNamesString,
                    gameName,
                    `Thursday, ${flow.date}`
                );

                activeBookFlows.delete(interaction.user.id);

                const dmNote = failedDMs.length > 0
                    ? `\n⚠️ *Could not DM payment reminders to ${failedDMs.join(', ')} (server DMs may be disabled).*`
                    : '\n💳 *Payment reminders have been DMed to all participants.*';

                await interaction.editReply({
                    content: `✅ **Thursday Reservation Confirmed!**\nReserved **Table ${tableNum}** on **${flow.date}** for ${mentions} playing **${gameName}**.${dmNote}`
                });
            } else if (interaction.customId === 'book_event_modal') {
                const maxPlayers = parseInt(interaction.fields.getTextInputValue('modal_max_players').trim()) || 8;
                if (maxPlayers < roster.length) {
                    throw new Error(`Max players must be at least ${roster.length} for the selected roster.`);
                }
                const tableNum = eventManager.createBooking(
                    flow.date, 
                    flow.slot, 
                    primaryHost.id, 
                    primaryHost.name, 
                    gameName, 
                    maxPlayers, 
                    roster
                );

                const failedDMs = await sendPaymentReminder(
                    interaction.client,
                    playerIds,
                    tableNum,
                    playerNamesString,
                    gameName,
                    `${flow.date} (${flow.slot})`
                );

                activeBookFlows.delete(interaction.user.id);

                const dmNote = failedDMs.length > 0
                    ? `\n⚠️ *Could not DM payment reminders to ${failedDMs.join(', ')} (server DMs may be disabled).*`
                    : '\n💳 *Payment reminders have been DMed to all participants.*';

                await interaction.editReply({
                    content: `🎉 **Event Table Created!**\nReserved **Table ${tableNum}** (${flow.slot}) on **${flow.date}** for ${mentions} playing **${gameName}** (Max Capacity: ${maxPlayers}).${dmNote}`
                });
            }
        } catch (err) {
            await interaction.editReply({ content: `❌ ${err.message}` });
        }
    }
};
