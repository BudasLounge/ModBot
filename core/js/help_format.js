const { EmbedBuilder } = require('discord.js');

const MAX_DESCRIPTION_LENGTH = 70;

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

/**
 * Build the detail view for one module: a header plus one bullet per command.
 * Uses no fixed-width padding, so nothing wraps into unreadable columns.
 * @param {Object} module
 * @returns {string}
 */
function formatModule(module) {
    const displayName = module.config.display_name || module.config.name;
    const commands = Array.from(module.commands.values());
    const header = `**${displayName}** — ${commands.length} command${commands.length === 1 ? '' : 's'}`;

    if (commands.length === 0) {
        return `${header}\nNo commands loaded.`;
    }

    const lines = commands.map((command) => {
        const syntax = singleLine(command.syntax) || command.name;
        const description = truncate(command.description, MAX_DESCRIPTION_LENGTH);
        return `• \`${syntax}\`${description ? ' — ' + description : ''}`;
    });

    return [header, '', ...lines].join('\n');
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
        .setColor(0x5865F2)
        .setTitle('📖 ModBot Help')
        .setDescription(description)
        .setFooter({ text: `${total} commands in ${sorted.length} modules — use /help module_name:<name> for details` });
}

module.exports = { formatModule, buildOverviewEmbed };
