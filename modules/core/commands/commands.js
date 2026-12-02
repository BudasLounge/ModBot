// `/commands` is kept as an alias of `/help`; both render the same output.
const help = require('./help');

module.exports = {
    name: 'commands',
    description: 'Shows the command modules, or the commands in one module',
    syntax: 'commands [module_name]',
    num_args: 0,
    args_to_lower: false,
    needs_api: true,
    has_state: false,
    options: [
        { name: 'module_name', description: 'Module to show commands for', type: 'STRING', required: false, autocomplete: true },
    ],
    autocomplete: help.autocomplete,
    async execute(message, args, extra) {
        return help.execute.call(this, message, args, extra);
    }
};
