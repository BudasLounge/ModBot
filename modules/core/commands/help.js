const { buildModuleEmbed, buildOverviewEmbed } = require('../../../core/js/help_format.js');

function resolveModule(mod_handler, query) {
    const wanted = String(query || '').trim().toLowerCase();
    if (!wanted) {
        return null;
    }
    for (const [name, module] of mod_handler.modules) {
        const displayName = (module.config.display_name || '').toLowerCase();
        if (name.toLowerCase() === wanted || displayName === wanted) {
            return { name: name, module: module };
        }
    }
    return null;
}

async function isEnabled(api, mod_handler, name, guildId, logger) {
    try {
        const respModule = await api.get('module', { name: name });
        if (!respModule.modules || respModule.modules.length <= 0) {
            return false;
        }
        const params = { module_id: parseInt(respModule.modules[0].module_id) };
        if (guildId) {
            params.server_id = guildId;
        }
        const respEnabled = await api.get('enabled_module', params);
        return !!respEnabled.enabled_modules && respEnabled.enabled_modules.length > 0;
    } catch (err) {
        if (logger) {
            logger.error(`[help] Failed to check module ${name}: ${err.message}`);
        }
        return false;
    }
}

module.exports = {
    name: 'help',
    description: 'Shows the command modules, or the commands in one module',
    syntax: 'help [module_name]',
    num_args: 0,
    args_to_lower: false,
    needs_api: true,
    has_state: false,
    options: [
        { name: 'module_name', description: 'Module to show commands for', type: 'STRING', required: false, autocomplete: true },
    ],
    async autocomplete(interaction, extra) {
        const focused = interaction.options.getFocused(true);
        const query = String(focused.value || '').toLowerCase();
        const modules = extra && extra.module_handler ? extra.module_handler.modules : new Map();

        const choices = [];
        for (const [name, module] of modules) {
            const displayName = module.config.display_name || name;
            if (query && !`${name} ${displayName}`.toLowerCase().includes(query)) {
                continue;
            }
            choices.push({
                name: `${displayName} — ${module.commands.size} commands`.slice(0, 100),
                value: name.slice(0, 100),
            });
        }

        choices.sort((a, b) => a.name.localeCompare(b.name));
        try {
            await interaction.respond(choices.slice(0, 25));
        } catch (_) { /* interaction expired */ }
    },
    async execute(message, args, extra) {
        const api = extra.api;
        const mod_handler = extra.module_handler;
        const guildId = message.guild ? message.guild.id : null;

        // ── One module: its commands, and nothing else ──────────────────────
        if (args.length > 1 && args[1]) {
            const match = resolveModule(mod_handler, args[1]);
            if (!match) {
                await message.channel.send({
                    content: `Sorry, I couldn't find a module called \`${args[1]}\`. Run \`/help\` to see the module list.`,
                });
                return;
            }

            if (!(await isEnabled(api, mod_handler, match.name, guildId, this.logger))) {
                await message.channel.send({
                    content: `**${match.module.config.display_name || match.name}** is disabled on this server.`,
                });
                return;
            }

            await message.channel.send({ embeds: [buildModuleEmbed(match.module)] });
            return;
        }

        // ── No arguments: one compact overview of the modules ──────────────
        const enabledModules = [];
        for (const [name, module] of mod_handler.modules) {
            if (await isEnabled(api, mod_handler, name, guildId, this.logger)) {
                enabledModules.push({
                    name: name,
                    displayName: module.config.display_name || name,
                    commandCount: module.commands.size,
                });
            }
        }

        await message.channel.send({ embeds: [buildOverviewEmbed(enabledModules)] });
    }
};
