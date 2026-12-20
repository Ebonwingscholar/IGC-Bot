const {
    SlashCommandBuilder, ActionRowBuilder, StringSelectMenuBuilder, ModalBuilder,
    TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionFlagsBits, escapeMarkdown
} = require('discord.js');
const league = require('../utils/leagueManager');

const flows = new Map();
const TTL = 30 * 60 * 1000;
const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [id, flow] of flows) if (now - flow.updatedAt > TTL) flows.delete(id);
}, TTL);
cleanup.unref();
let boardQueue = Promise.resolve();

function organiser(interaction) {
    const member = interaction.member;
    const role = process.env.LEAGUE_ORGANISER_ROLE_ID;
    const permissions = interaction.memberPermissions || member?.permissions;
    return Boolean(member && ((typeof permissions?.has === 'function' && (permissions.has(PermissionFlagsBits.ManageGuild) ||
        permissions.has(PermissionFlagsBits.Administrator))) ||
        (role && (member.roles?.cache?.has(role) || (Array.isArray(member.roles) && member.roles.includes(role))))));
}

function resolveBoardChannelId(env = process.env) {
    return env.LEAGUE_BOARD_CHANNEL_ID?.trim() || env.LEAGUE_CHANNEL_ID?.trim() || null;
}

async function boardChannel(interaction) {
    const channelId = resolveBoardChannelId();
    if (!channelId) return interaction.channel || null;
    if (interaction.channelId === channelId || interaction.channel?.id === channelId) return interaction.channel;
    const channels = interaction.guild?.channels || interaction.client?.channels;
    return channels?.cache?.get(channelId) || (channels?.fetch && await channels.fetch(channelId)) || null;
}

function flowFor(interaction) {
    const flow = flows.get(interaction.user.id);
    if (!flow || Date.now() - flow.updatedAt > TTL) {
        flows.delete(interaction.user.id);
        return null;
    }
    flow.updatedAt = Date.now();
    return flow;
}

function ownsMessage(interaction) {
    const owner = interaction.message?.interactionMetadata?.user?.id || interaction.message?.interaction?.user?.id;
    return owner === interaction.user.id;
}

function menu(id, placeholder, options) {
    return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder()
        .setCustomId(id).setPlaceholder(placeholder).addOptions(options.slice(0, 25)));
}

function text(value, max = 80) {
    return String(value || '').replace(/[\r\n`]/g, ' ').slice(0, max);
}

function matchLabel(data, match) {
    const p1 = data.players[match.player1Id];
    const p2 = data.players[match.player2Id];
    return `${text(p1?.name || match.player1Id, 40)} vs ${text(p2?.name || match.player2Id, 40)}`.slice(0, 100);
}

function pairingsEmbed(data, round, limit = 4096) {
    let number = 0;
    const lines = round.pairings.map(match => {
        const p1 = `<@${match.player1Id}> (${text(data.players[match.player1Id]?.faction, 60)})`;
        if (match.status === 'bye') return `Bye: ${p1} — 3 pts (no VP added)`;
        const p2 = `<@${match.player2Id}> (${text(data.players[match.player2Id]?.faction, 60)})`;
        const score = match.status === 'pending' ? 'Pending' : match.status === 'void' ? 'Void' :
            `${match.p1Score}-${match.p2Score} (${match.winnerId ? `<@${match.winnerId}>` : 'Draw'})`;
        return `Match ${++number}: ${p1} vs ${p2} — ${score}`;
    });
    const description = lines.join('\n');
    return new EmbedBuilder().setTitle(`${data.season.name} — Round ${round.roundNumber} Pairings`.slice(0, 256))
        .setDescription(description.length > limit ? `${description.slice(0, limit - 30)}\n… additional matches omitted` : description)
        .setFooter({ text: 'Run /league → Report Match Result once finished.' });
}

function standingsEmbed(data) {
    const rows = league.standings(data).map((p, index) => {
        const diff = p.vpFor - p.vpAgainst;
        const byes = p.byes ? ` (${p.byes} bye${p.byes === 1 ? '' : 's'})` : '';
        return `**${index + 1}. ${escapeMarkdown(text(p.name, 16))} — ${p.points} pts — ${p.wins}-${p.draws}-${p.losses}${byes}**\n` +
            `Diff: ${diff >= 0 ? `+${diff}` : diff} | VP: ${p.vpFor} | SoS: ${p.sos.toFixed(2)}`;
    });
    let body = '';
    for (const row of rows) {
        const entry = `${body ? '\n\n' : ''}${row}`;
        if (body.length + entry.length > 4000) { body += '\n\n… additional players omitted'; break; }
        body += entry;
    }
    return new EmbedBuilder().setTitle(`${data.season.name} — Standings`.slice(0, 256))
        .setDescription(body || 'No players have signed up yet.')
        .setFooter({ text: 'Pts: 3 Win / 1 Draw / 0 Loss • Tiebreakers: Pts > SoS > VP Diff > VP' });
}

async function refreshBoard(channel) {
    const operation = boardQueue.then(async () => {
        const data = league.read();
        const embeds = [standingsEmbed(data)];
        const current = data.rounds.find(round => round.roundNumber === data.season.currentRound);
        if (current) embeds.unshift(pairingsEmbed(data, current, 1600));
        const id = data.season.boardMessageId || process.env.LEAGUE_BOARD_MESSAGE_ID;
        let message;
        if (id) {
            try {
                message = await channel.messages.fetch(id);
            } catch (error) {
                if (error.code !== 10008) throw error;
            }
        }
        if (message) await message.edit({ embeds, allowedMentions: { parse: [] } });
        else message = await channel.send({ embeds, allowedMentions: { parse: [] } });
        if (data.season.boardMessageId !== message.id) await league.setBoardMessage(message.id);
        return message;
    });
    boardQueue = operation.catch(() => {});
    return operation;
}

async function refreshIfConfigured(interaction) {
    try {
        const data = league.read();
        if (data.season.boardMessageId || process.env.LEAGUE_BOARD_MESSAGE_ID) {
            const channel = await boardChannel(interaction);
            if (!channel) throw new Error('League board channel is unavailable.');
            await refreshBoard(channel);
        }
        return true;
    } catch (error) {
        console.error('Could not refresh league board:', error);
        return false;
    }
}

function scoreModal(id, admin = false) {
    const labels = admin ? ['Player 1 VP (blank to void)', 'Player 2 VP (blank to void)'] : ['Your VP', 'Opponent VP'];
    return new ModalBuilder().setCustomId(id).setTitle(admin ? 'Override / Void Result' : 'Report Match Result')
        .addComponents(...['your_vp', 'opponent_vp'].map((field, index) =>
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId(field)
                .setLabel(labels[index]).setStyle(TextInputStyle.Short).setRequired(!admin).setMaxLength(9))));
}

function signupModal() {
    return new ModalBuilder().setCustomId('league_signup_modal').setTitle('Sign Up for This Month')
        .addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('faction')
                .setLabel('Faction').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('notes')
                .setLabel('Availability / points (optional)').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500))
        );
}

function openMatches(data, userId) {
    const round = data.rounds.find(r => r.roundNumber === data.season.currentRound);
    return (round?.pairings || []).filter(m => m.status === 'pending' && [m.player1Id, m.player2Id].includes(userId));
}

function dropPage(data, flow, page) {
    const players = Object.values(data.players).filter(p => p.active);
    const pages = Math.ceil(players.length / 23);
    page = Math.max(0, Math.min(page, pages - 1));
    const shown = players.slice(page * 23, page * 23 + 23);
    flow.step = 'drop';
    flow.options = shown.map(p => p.id);
    const options = shown.map(p => ({ label: text(p.name, 100) || p.id, value: p.id }));
    if (page > 0) options.push({ label: 'Previous page', value: `page:${page - 1}` });
    if (page + 1 < pages) options.push({ label: 'Next page', value: `page:${page + 1}` });
    return { content: `Choose a player to drop (page ${page + 1} of ${pages}):`,
        components: [menu('league_drop_select', 'Choose a player', options)] };
}

function overridePage(data, flow, page) {
    const matches = data.rounds.slice().reverse().flatMap(r => r.pairings
        .filter(m => m.status !== 'bye').map(m => ({ ...m, roundNumber: r.roundNumber })));
    if (!matches.length) {
        flow.options = [];
        return { content: 'There are no matches to override.', components: [] };
    }
    const pages = Math.ceil(matches.length / 23);
    page = Math.max(0, Math.min(page, pages - 1));
    const shown = matches.slice(page * 23, page * 23 + 23);
    flow.step = 'select_override';
    flow.options = shown.map(m => m.matchId);
    const options = shown.map(m => ({ label: `R${m.roundNumber} ${matchLabel(data, m)}`.slice(0, 100), value: m.matchId }));
    if (page > 0) options.push({ label: 'Previous page', value: `page:${page - 1}` });
    if (page + 1 < pages) options.push({ label: 'Next page', value: `page:${page + 1}` });
    return { content: `Choose a match (page ${page + 1} of ${pages}). Leave both scores blank to void it.`,
        components: [menu('league_override_select', 'Choose a match', options)] };
}

async function sendResult(interaction, data, round, match) {
    try {
        const embed = new EmbedBuilder()
            .setTitle(`${data.season.name} — Round ${round.roundNumber} Result`.slice(0, 256))
            .setDescription(`<@${match.player1Id}> vs <@${match.player2Id}> — ` +
                (match.status === 'void' ? 'Void' : `${match.p1Score}-${match.p2Score} (${match.winnerId ? `<@${match.winnerId}> wins` : 'Draw'})`) +
                `\n${match.reportedByType === 'override' ? 'Overridden' : 'Reported'} by <@${match.reportedBy}>`);
        await interaction.channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
        return true;
    } catch (error) {
        console.error('Could not post league result:', error);
        return false;
    }
}

module.exports = {
    resolveBoardChannelId,
    data: new SlashCommandBuilder().setName('league').setDescription('Join and manage the monthly 40k league'),

    async execute(interaction) {
        flows.set(interaction.user.id, { updatedAt: Date.now() });
        const options = [
            { label: 'Sign Up for This Month', value: 'signup' },
            { label: 'Opt Out / Withdraw', value: 'optout' },
            { label: 'View Pairings', value: 'pairings' },
            { label: 'Report Match Result', value: 'report' },
            { label: 'View Leaderboard', value: 'standings' }
        ];
        if (organiser(interaction)) options.push({ label: 'Organiser Controls', value: 'admin' });
        await interaction.reply({ content: 'Choose a league action:',
            components: [
                menu('league_main_menu', 'Choose an action', options),
                new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('league_my_current_match')
                        .setLabel('My Current Match').setStyle(ButtonStyle.Primary))
            ], ephemeral: true });
    },

    async handleSelectMenu(interaction) {
        const flow = flowFor(interaction);
        if (!flow || !ownsMessage(interaction)) return interaction.reply({ content: 'This league session is not yours or has expired. Run /league again.', ephemeral: true });
        const choice = interaction.values[0];
        if (interaction.customId === 'league_main_menu') {
            if (choice === 'signup') {
                flow.step = 'signup';
                return interaction.showModal(signupModal());
            }
            if (choice === 'report') {
                const data = league.read();
                const matches = openMatches(data, interaction.user.id);
                if (matches.length === 1) {
                    flow.step = 'report'; flow.matchId = matches[0].matchId;
                    return interaction.showModal(scoreModal('league_report_modal'));
                }
                await interaction.deferUpdate();
                if (!matches.length) return interaction.editReply({ content: 'No unplayed match is available, or it has already been reported.', components: [] });
                flow.step = 'select_report';
                return interaction.editReply({ content: 'Select your match:', components: [menu('league_report_select', 'Choose a match',
                    matches.map(m => ({ label: matchLabel(data, m), value: m.matchId })))] });
            }
            await interaction.deferUpdate();
            if (choice === 'optout') {
                flow.step = 'optout';
                const buttons = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('league_optout_confirm').setLabel('Confirm withdrawal').setStyle(ButtonStyle.Danger),
                    new ButtonBuilder().setCustomId('league_optout_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary));
                return interaction.editReply({ content: 'Withdraw from future pairings? Existing matches remain. Any pending match must be reported or voided before the next round.', components: [buttons] });
            }
            if (choice === 'pairings') {
                const data = league.read();
                const round = data.rounds.find(r => r.roundNumber === data.season.currentRound);
                return interaction.editReply(round ? { content: '', embeds: [pairingsEmbed(data, round)], components: [], allowedMentions: { parse: [] } } :
                    { content: 'No round has been generated yet.', components: [] });
            }
            if (choice === 'standings') return interaction.editReply({ content: '', embeds: [standingsEmbed(league.read())], components: [], allowedMentions: { parse: [] } });
            if (choice === 'admin' && organiser(interaction)) {
                flow.step = 'admin';
                return interaction.editReply({ content: 'Choose an organiser action:', components: [menu('league_admin_menu', 'Organiser controls', [
                    { label: 'Generate & Post Round Pairings', value: 'generate' },
                    { label: 'Undo Latest Round', value: 'undo' },
                    { label: 'Refresh Pinned Board', value: 'board' },
                    { label: 'Override / Edit Result', value: 'override' },
                    { label: 'Ping Unplayed Matches', value: 'ping' },
                    { label: 'Drop Player', value: 'drop' },
                    { label: 'Archive & Start New Season', value: 'archive' }
                ])] });
            }
            return interaction.editReply({ content: 'You cannot use that action.', components: [] });
        }
        if (interaction.customId === 'league_report_select' && flow.step === 'select_report') {
            const match = openMatches(league.read(), interaction.user.id).find(m => m.matchId === choice);
            if (!match) return interaction.reply({ content: 'That match is no longer available.', ephemeral: true });
            flow.step = 'report'; flow.matchId = match.matchId;
            return interaction.showModal(scoreModal('league_report_modal'));
        }
        if (interaction.customId === 'league_override_select' && flow.step === 'select_override' && organiser(interaction) && !/^page:\d+$/.test(choice)) {
            if (!flow.options?.includes(choice)) return interaction.reply({ content: 'That match is no longer available.', ephemeral: true });
            flow.step = 'override'; flow.matchId = choice;
            return interaction.showModal(scoreModal('league_override_modal', true));
        }
        await interaction.deferUpdate();
        try {
            if (interaction.customId === 'league_override_select' && flow.step === 'select_override' && organiser(interaction) && /^page:\d+$/.test(choice)) {
                return interaction.editReply(overridePage(league.read(), flow, Number(choice.slice(5))));
            }
            if (interaction.customId === 'league_admin_menu' && flow.step === 'admin' && organiser(interaction)) {
                if (choice === 'generate') {
                    const { round } = await league.generateRound();
                    const channel = await boardChannel(interaction);
                    if (!channel) throw new Error('League board channel is unavailable.');
                    await refreshBoard(channel);
                    return interaction.editReply({ content: `Round ${round.roundNumber} generated and posted to the league board.`, components: [] });
                }
                if (choice === 'board') {
                    const channel = await boardChannel(interaction);
                    if (!channel) throw new Error('League board channel is unavailable.');
                    await refreshBoard(channel);
                    return interaction.editReply({ content: 'League board refreshed.', components: [] });
                }
                if (choice === 'undo') {
                    const data = league.read();
                    const round = data.rounds[data.rounds.length - 1];
                    if (!round) return interaction.editReply({ content: 'There is no round to undo.', components: [] });
                    flow.step = 'undo';
                    flow.roundMatchId = round.pairings[0].matchId;
                    const buttons = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId('league_undo_confirm').setLabel('Undo latest round').setStyle(ButtonStyle.Danger),
                        new ButtonBuilder().setCustomId('league_undo_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary));
                    return interaction.editReply({ content: `Undo round ${round.roundNumber}? All matches must still be pending.`, components: [buttons] });
                }
                if (choice === 'archive') {
                    flow.step = 'archive';
                    const buttons = new ActionRowBuilder().addComponents(
                        new ButtonBuilder().setCustomId('league_archive_confirm').setLabel('Archive and start new season').setStyle(ButtonStyle.Danger),
                        new ButtonBuilder().setCustomId('league_archive_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary));
                    return interaction.editReply({ content: 'Archive the current season and start a new one?', components: [buttons] });
                }
                const data = league.read();
                if (choice === 'ping') {
                    const playerIds = league.unplayedPlayerIds(data);
                    if (!playerIds.length) return interaction.editReply({ content: 'There are no unplayed matches in the current round.', components: [] });
                    await interaction.channel.send({
                        content: `Friendly reminder: please report your pending match${playerIds.length === 1 ? '' : 'es'}: ${playerIds.map(id => `<@${id}>`).join(' ')}`,
                        allowedMentions: { parse: [], users: playerIds }
                    });
                    return interaction.editReply({ content: 'Pinged the players with unplayed matches.', components: [] });
                }
                if (choice === 'override') {
                    return interaction.editReply(overridePage(data, flow, 0));
                }
                if (choice === 'drop') {
                    if (!Object.values(data.players).some(p => p.active)) return interaction.editReply({ content: 'There are no active players.', components: [] });
                    return interaction.editReply(dropPage(data, flow, 0));
                }
            }
            if (interaction.customId === 'league_drop_select' && flow.step === 'drop' && organiser(interaction) && /^page:\d+$/.test(choice)) {
                const data = league.read();
                if (!Object.values(data.players).some(p => p.active)) return interaction.editReply({ content: 'There are no active players.', components: [] });
                return interaction.editReply(dropPage(data, flow, Number(choice.slice(5))));
            }
            if (interaction.customId === 'league_drop_select' && flow.step === 'drop' && organiser(interaction) && flow.options?.includes(choice)) {
                await league.drop(choice);
                const refreshed = await refreshIfConfigured(interaction);
                return interaction.editReply({ content: `Player withdrawn.${refreshed ? '' : ' Could not refresh the board.'}`, components: [] });
            }
            return interaction.editReply({ content: 'This action is unavailable. Run /league again.', components: [] });
        } catch (error) {
            console.error('League action failed:', error);
            return interaction.editReply({ content: error.message || 'League action failed.', components: [] });
        }
    },

    async handleButton(interaction) {
        const flow = flowFor(interaction);
        if (!flow || !ownsMessage(interaction)) return interaction.reply({ content: 'This league session is not yours or has expired. Run /league again.', ephemeral: true });
        if (interaction.customId === 'league_my_current_match') {
            await interaction.deferUpdate();
            const data = league.read();
            const match = openMatches(data, interaction.user.id)[0];
            if (!match) return interaction.editReply({ content: 'You have no unreported match in the current round.', components: [] });
            const opponentId = match.player1Id === interaction.user.id ? match.player2Id : match.player1Id;
            flow.step = 'current_match';
            flow.matchId = match.matchId;
            return interaction.editReply({
                content: `Your current match: <@${interaction.user.id}> vs <@${opponentId}>\nOpponent faction: ${text(data.players[opponentId]?.faction || 'Unknown', 100)}`,
                components: [new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId('league_current_match_report')
                        .setLabel('Report this match').setStyle(ButtonStyle.Success))],
                allowedMentions: { parse: [] }
            });
        }
        if (interaction.customId === 'league_current_match_report' && flow.step === 'current_match') {
            const match = openMatches(league.read(), interaction.user.id).find(item => item.matchId === flow.matchId);
            if (!match) return interaction.reply({ content: 'That match is no longer available to report.', ephemeral: true });
            flow.step = 'report';
            return interaction.showModal(scoreModal('league_report_modal'));
        }
        await interaction.deferUpdate();
        try {
            if (flow.step === 'optout' && interaction.customId === 'league_optout_confirm') {
                await league.drop(interaction.user.id);
                flow.step = 'done';
                const refreshed = await refreshIfConfigured(interaction);
                return interaction.editReply({ content: `You have withdrawn from future pairings.${refreshed ? '' : ' Could not refresh the board.'}`, components: [] });
            }
            if (flow.step === 'archive' && interaction.customId === 'league_archive_confirm' && organiser(interaction)) {
                await league.archive();
                flow.step = 'done';
                const refreshed = await refreshIfConfigured(interaction);
                return interaction.editReply({ content: `Season archived and a new season started.${refreshed ? '' : ' Could not refresh the board.'}`, components: [] });
            }
            if (flow.step === 'undo' && interaction.customId === 'league_undo_confirm' && organiser(interaction)) {
                const { round } = await league.undoLatestRound(flow.roundMatchId);
                flow.step = 'done';
                const refreshed = await refreshIfConfigured(interaction);
                return interaction.editReply({ content: `Round ${round.roundNumber} rolled back. You can safely re-run Generate & Post Round Pairings once all signups are in.${refreshed ? '' : ' Could not refresh the board.'}`, components: [] });
            }
            if ((flow.step === 'optout' && interaction.customId === 'league_optout_cancel') ||
                (flow.step === 'archive' && interaction.customId === 'league_archive_cancel' && organiser(interaction)) ||
                (flow.step === 'undo' && interaction.customId === 'league_undo_cancel' && organiser(interaction))) {
                flow.step = 'done';
                return interaction.editReply({ content: 'Cancelled.', components: [] });
            }
            return interaction.editReply({ content: 'This action is unavailable. Run /league again.', components: [] });
        } catch (error) {
            console.error('League action failed:', error);
            return interaction.editReply({ content: error.message || 'League action failed.', components: [] });
        }
    },

    async handleModalSubmit(interaction) {
        const flow = flowFor(interaction);
        if (!flow) return interaction.reply({ content: 'This league session has expired. Run /league again.', ephemeral: true });
        await interaction.deferReply({ ephemeral: true });
        try {
            if (interaction.customId === 'league_signup_modal' && flow.step === 'signup') {
                const faction = interaction.fields.getTextInputValue('faction').trim();
                const notes = interaction.fields.getTextInputValue('notes').trim();
                if (!faction) throw new Error('Faction is required.');
                await league.signup(interaction.user.id, interaction.member?.displayName || interaction.user.username, faction, notes);
                flow.step = 'done';
                const refreshed = await refreshIfConfigured(interaction);
                return interaction.editReply({ content: `You are signed up for this season.${refreshed ? '' : ' Could not refresh the board.'}` });
            }
            const admin = interaction.customId === 'league_override_modal' && flow.step === 'override' && organiser(interaction);
            if (admin || (interaction.customId === 'league_report_modal' && flow.step === 'report')) {
                const first = interaction.fields.getTextInputValue('your_vp').trim();
                const second = interaction.fields.getTextInputValue('opponent_vp').trim();
                const voidMatch = admin && !first && !second;
                if (!voidMatch && (!/^\d+$/.test(first) || !/^\d+$/.test(second))) throw new Error('Enter two non-negative whole-number scores, or leave both blank to void.');
                let p1Score = Number(first), p2Score = Number(second);
                if (!admin) {
                    const match = openMatches(league.read(), interaction.user.id).find(m => m.matchId === flow.matchId);
                    if (!match) throw new Error('This match is no longer available to report.');
                    if (match.player2Id === interaction.user.id) [p1Score, p2Score] = [p2Score, p1Score];
                }
                const { data, round, match } = await league.result(flow.matchId, interaction.user.id, p1Score, p2Score, admin, voidMatch);
                flow.step = 'done';
                const posted = await sendResult(interaction, data, round, match);
                const refreshed = await refreshIfConfigured(interaction);
                return interaction.editReply({ content: `Result ${voidMatch ? 'voided' : 'saved'}.${posted ? '' : ' Could not post the confirmation.'}${refreshed ? '' : ' Could not refresh the board.'}` });
            }
            return interaction.editReply({ content: 'This action is unavailable. Run /league again.' });
        } catch (error) {
            console.error('League submission failed:', error);
            return interaction.editReply({ content: error.message || 'League submission failed.' });
        }
    }
};
