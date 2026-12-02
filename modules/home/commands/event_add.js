const { EmbedBuilder } = require('discord.js');

module.exports = {
    name: 'event',
    description: 'Create an event message and add it to the DB',
    syntax: 'event [date] [time] [what is the event]',
    num_args: 0,//minimum amount of arguments to accept
    args_to_lower: false,//if the arguments should be lower case
    needs_api: true,//if this command needs access to the api
    has_state: false,//if this command uses the state engine
    options: [
        { name: 'date',        description: 'Event date (e.g. 2026-06-15)',  type: 'STRING', required: false },
        { name: 'time',        description: 'Event time (e.g. 18:00)',       type: 'STRING', required: false },
        { name: 'description', description: 'What is the event?',           type: 'STRING', required: false },
    ],
    async execute(message, args, extra) {
        const usage = '⚠️ Usage: `/event date:YYYY-MM-DD time:HH:MM description:<what is happening>`';

        const date = (args[1] || '').trim();
        const time = (args[2] || '').trim();
        const description = args.slice(3).filter(Boolean).join(' ').trim();

        if (!date || !time || !description) {
            await message.reply({ content: usage });
            return;
        }

        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
            await message.reply({ content: `⚠️ I couldn't read that date/time.\n${usage}` });
            return;
        }

        // Interpret the supplied date/time in the bot's local timezone.
        const when = new Date(`${date}T${time}:00`);
        if (isNaN(when.getTime())) {
            await message.reply({ content: `⚠️ \`${date} ${time}\` is not a valid date/time.\n${usage}` });
            return;
        }

        const unix = Math.floor(when.getTime() / 1000);
        const embed = new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle('📅 Event')
            .setDescription(description.length > 4000 ? description.slice(0, 3997) + '...' : description)
            .addFields(
                { name: 'When', value: `<t:${unix}:F> (<t:${unix}:R>)`, inline: false },
                { name: 'Created by', value: `<@${message.author.id}>`, inline: false },
            )
            .setFooter({ text: 'Event announcements are not stored in the database yet.' });

        await message.channel.send({ embeds: [embed] });
    }
}
