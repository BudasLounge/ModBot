const { EmbedBuilder } = require('discord.js');

const MAX_FIELD_NAME = 256;
const MAX_FIELD_VALUE = 1024;
const MAX_FIELDS = 25;
const MAX_DESCRIPTION_LENGTH = 280;

const MODULE_COLORS = [0x5865f2, 0x57f287, 0xfee75c, 0xeb459e, 0xed4245, 0x00b0f4, 0xf47fff];

function singleLine(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function truncate(text, max) {
    const value = singleLine(text);
    if (value.length <= max) {
        return value;
    }
    return value.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

function colorFor(name) {
    let hash = 0;
    for (const char of String(name || '')) {
        hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    }
    return MODULE_COLORS[hash % MODULE_COLORS.length];
}

/**
 * Build the detail view for one module as an embed: one field per command,
 * with the syntax as the field title and the description underneath.
 * @param {Object} module
 * @returns {EmbedBuilder}
 */
function buildModuleEmbed(module) {
    const displayName = module.config.display_name || module.config.name;
    const commands = Array.from(module.commands.values());
    const plural = commands.length === 1 ? '' : 's';

    const embed = new EmbedBuilder()
        .setColor(colorFor(module.config.name || displayName))
        .setTitle(displayName)
        .setFooter({ text: `${commands.length} command${plural} · /help lists every module` });

    if (commands.length === 0) {
        return embed.setDescription('No commands loaded.');
    }

    embed.setDescription(`${commands.length} command${plural}`);

    for (const command of commands.slice(0, MAX_FIELDS)) {
        let syntax = singleLine(command.syntax) || command.name;
        if (syntax.length > MAX_FIELD_NAME - 2) {
            syntax = syntax.slice(0, MAX_FIELD_NAME - 3).trimEnd() + '…';
        }
        const description = truncate(command.description, MAX_DESCRIPTION_LENGTH) || 'No description.';
        embed.addFields({
            name: `\`${syntax}\``,
            value: description.slice(0, MAX_FIELD_VALUE),
            inline: false,
        });
    }

    if (commands.length > MAX_FIELDS) {
        embed.addFields({
            name: '…',
            value: `and ${commands.length - MAX_FIELDS} more command${commands.length - MAX_FIELDS === 1 ? '' : 's'}`,
            inline: false,
        });
    }

    return embed;
}

/**
 * Build the one-message overview of every module enabled on this server.
 * @param {Array<{name: string, displayName: string, commandCount: number}>} modules
 * @returns {EmbedBuilder}
 */
function buildOverviewEmbed(modules) {
    const sorted = [...modules].sort((a, b) => a.displayName.localeCompare(b.displayName));
    const total = sorted.reduce((sum, module) => sum + module.commandCount, 0);
    const description = sorted.length > 0
        ? sorted.map((module) => `**${module.displayName}** (\`${module.name}\`) · ${module.commandCount} command${module.commandCount === 1 ? '' : 's'}`).join('\n')
        : 'No modules are enabled on this server.';

    return new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('📖 ModBot Help')
        .setDescription(description)
        .setFooter({ text: `${total} commands in ${sorted.length} modules — /help module_name:<name> for one module` });
}

module.exports = { buildModuleEmbed, buildOverviewEmbed };
