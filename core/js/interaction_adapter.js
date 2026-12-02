/**
 * Adapts a Discord.js ChatInputCommandInteraction to a message-like interface,
 * so existing command execute(message, args, extra) functions can work with
 * slash commands with minimal changes to command files.
 *
 * Key mappings:
 *   message.author          → interaction.user
 *   message.member          → interaction.member
 *   message.guild           → interaction.guild
 *   message.channel.id      → interaction.channelId
 *   message.channel.send()  → interaction.reply() / interaction.followUp()
 *   message.reply()         → interaction.reply() / interaction.followUp()
 *   message.delete()        → no-op (slash interactions cannot be deleted)
 *   message.mentions.users.first()   → first USER option user
 *   message.mentions.members.first() → first USER option member
 */
const { splitMessage } = require('./text_utils');

const MAX_CONTENT_LENGTH = 2000;

class InteractionAdapter {

    /**
     * @param {import('discord.js').ChatInputCommandInteraction} interaction
     * @param {import('discord.js').User|null} firstUser  - first USER-type option user (or null)
     * @param {import('discord.js').GuildMember|null} firstMember - first USER-type option member (or null)
     * @param {import('winston').Logger} logger
     */
    constructor(interaction, firstUser, firstMember, logger) {
        this._interaction = interaction;
        this._firstUser = firstUser || null;
        this._firstMember = firstMember || null;
        this._logger = logger;
        this._hasEditedDeferredReply = false;
        this._hasResponded = false;

        /** @type {import('discord.js').User} message.author equivalent */
        this.author = interaction.user;

        /** @type {import('discord.js').GuildMember} message.member equivalent */
        this.member = interaction.member;

        /** @type {import('discord.js').Guild} message.guild equivalent */
        this.guild = interaction.guild;

        // ── message.channel proxy ───────────────────────────────────────────
        const self = this;
        this.channel = {
            id: interaction.channelId,
            guild: interaction.guild,
            /** message.channel.send() proxy */
            send: async (payload) => self._respond(payload),
        };

        // ── message.mentions proxy ──────────────────────────────────────────
        this.mentions = {
            users: {
                first: () => this._firstUser,
            },
            members: {
                first: () => this._firstMember,
            },
        };
    }

    // ── Internal helpers ────────────────────────────────────────────────────

    /**
     * Sends a response via the interaction. Uses reply() if the interaction has
     * not yet been replied to; otherwise uses followUp() so that multiple sends
     * from a single command all reach the user.
     * @param {string|Object} payload
     */
    async _respond(payload) {
        if (typeof payload === 'string') {
            payload = { content: payload };
        }
        if (payload === null || typeof payload !== 'object') {
            payload = { content: String(payload) };
        }

        const content = typeof payload.content === 'string' ? payload.content : '';
        if (content.length > MAX_CONTENT_LENGTH) {
            // Discord rejects any content over 2000 characters outright. Split it
            // into several messages instead of losing the whole response.
            const chunks = splitMessage(content, { maxLength: MAX_CONTENT_LENGTH });
            let last = null;
            for (let i = 0; i < chunks.length; i++) {
                const chunkPayload = i === 0
                    ? Object.assign({}, payload, { content: chunks[i] })
                    : { content: chunks[i] };
                last = await this._send(chunkPayload);
            }
            return last;
        }

        return this._send(payload);
    }

    /**
     * Sends one already-size-checked payload.
     * @param {Object} payload
     */
    async _send(payload) {
        try {
            let sent;
            if (this._interaction.replied) {
                // Already sent a real reply — send additional messages as follow-ups
                sent = await this._interaction.followUp(payload);
            } else if (this._interaction.deferred) {
                // Deferred but not yet replied — editReply replaces the "thinking…" indicator
                if (!this._hasEditedDeferredReply) {
                    this._hasEditedDeferredReply = true;
                    sent = await this._interaction.editReply(payload);
                } else {
                    sent = await this._interaction.followUp(payload);
                }
            } else {
                sent = await this._interaction.reply(payload);
            }
            this._hasResponded = true;
            return sent;
        } catch (err) {
            if (this._logger) {
                this._logger.error(`[InteractionAdapter] _respond error: ${err.message}`);
            }
            // Never leave the interaction stuck on "thinking…": tell the user what
            // happened with a short message instead of retrying the failed payload.
            return this._sendErrorNotice(err);
        }
    }

    /**
     * Best-effort acknowledgement when a response could not be delivered.
     * @param {Error} err
     */
    async _sendErrorNotice(err) {
        const detail = (err && err.message ? err.message : String(err)).slice(0, 300);
        const payload = {
            content: `⚠️ Sorry, I couldn't deliver that response.\n\`${detail}\``,
        };
        try {
            let sent;
            if (this._interaction.replied) {
                sent = await this._interaction.followUp(payload);
            } else if (this._interaction.deferred) {
                this._hasEditedDeferredReply = true;
                sent = await this._interaction.editReply(payload);
            } else {
                sent = await this._interaction.reply(payload);
            }
            this._hasResponded = true;
            return sent;
        } catch (noticeErr) {
            if (this._logger) {
                this._logger.error(`[InteractionAdapter] failed to send error notice: ${noticeErr.message}`);
            }
            return null;
        }
    }

    // ── Public message-like API ─────────────────────────────────────────────

    /**
     * message.reply() equivalent.
     * @param {string|Object} payload
     */
    async reply(payload) {
        if (typeof payload === 'string') {
            payload = { content: payload };
        }
        return this._respond(payload);
    }

    /**
     * message.delete() equivalent – no-op for slash commands.
     * Slash command interactions cannot be deleted via this method.
     */
    async delete() {
        // No-op: slash command interactions are not deletable the same way.
    }

    /** True once at least one response has been delivered to Discord. */
    get hasResponded() {
        return this._hasResponded;
    }

    /**
     * Defer the reply for long-running commands. Keeps the interaction alive.
     * @param {Object} [options]
     */
    async deferReply(options = {}) {
        return this._interaction.deferReply(options);
    }
}

module.exports = InteractionAdapter;
