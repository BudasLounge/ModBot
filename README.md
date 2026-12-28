# ModBot
The modular, modifiable moderator for all your discord needs!

ModBot is a [discord.js](https://discord.js.org) v14 bot. Each feature is a module with its own commands, and most commands work both as slash commands (`/rng`) and with the `,` prefix (`,rng`).

- [Modules](#modules)
- [Running the bot](#running-the-bot)
- [Configuration](#configuration)
- [Packages](#packages)
- [Deploying](#deploying)
- [Writing a command](#writing-a-command)
- [Using the saved-state system](#using-the-saved-state-system)

## Modules

| Module | What it does |
|---|---|
| `admin` | Role management and bot diagnostics |
| `core` | Help, command lists, and turning modules on or off per server |
| `dnd` | Campaigns, session reminders, puzzles, and name generation |
| `home` | Events and groceries |
| `iot` | Hue lights |
| `league` | League of Legends stats, builds, and live match scoreboards |
| `minecraft` | Minecraft and Palworld server status and control |
| `points` | Points and betting |
| `random` | AI chat, the breach game, and everything else |

Run `/commands` or `/help` in Discord for the current command list. Someone in each server has to enable a module with `/module enable <module>` before its commands work there.

## Running the bot

You need Node 24 (see `.nvmrc`); 22.12 is the oldest version the packages support.

```bash
npm ci
node modbot.js
```

Start it from the repo folder, because some files are read relative to the working directory. The bot needs the ModBot API as well as a Discord token, so it won't run fully without both.

Two bots logged in with the same token will both answer commands. Use a separate token for testing.

## Configuration

`modbot.json` holds the settings that aren't secret: the servers that get slash commands (`slash_guild_ids`), the startup message channel, the bot's activity, and the token file's path.

Secrets are never committed. Some are text files in the folder **above** the repo:

| File | Used for |
|---|---|
| `token.txt` | Discord login (required) |
| `api_token.txt` | ModBot API (required) |
| `hue_token.txt` | Hue lights |
| `palworld_password.txt` | Palworld commands |
| `rcon_password.txt` | Minecraft `rcon` command |

The rest are in `.env`, in the repo folder:

| Variable | Used for |
|---|---|
| `RIOT_API_KEY` | League stats |
| `MATCH_WEBHOOK_CHANNEL`, `MATCH_WEBHOOK_SECRET` | Receiving League match data |
| `MATCH_WEBHOOK_HOST`, `MATCH_WEBHOOK_PORT`, `MATCH_WEBHOOK_PATH` | Optional. Default to `0.0.0.0`, `38900`, and `/lol/match` |
| `LOBBY_INVITE_CHANNEL` | Optional. Channel for League lobby invites |
| `LEAGUE_MATCH_ARCHIVE_DIR` | Optional. Defaults to `modules/league/match_archive` |
| `DIFY_BASE_URL` | AI service for the breach game and `build` |
| `KEY_LOL_THEORYCRAFT_BUILDER` | `build` |
| `KEY_GAME_AGENT`, `KEY_BREACH_ANALYST`, `KEY_PERSONA_GEN`, `KEY_KNOWLEDGE_BASE`, `DATASET_ID`, `BREACH_GAME_CHANNEL` | Breach game |
| `STEAM_API_KEY` | `play` |

## Packages

`package.json` and `package-lock.json` are both tracked. To add or update a package, run `npm install <package>` and commit both files. Don't install packages by hand on the server: the next `npm ci` removes anything that isn't in the lockfile.

- **`overrides`** in `package.json` forces patched versions of `undici`, `handlebars`, and `puppeteer`, which other packages would otherwise hold back.
- **`allowScripts`** lets Puppeteer download its browser, which draws the League scoreboards. It names an exact version, so update it whenever Puppeteer's version changes.
- **`npm audit`** reports 2 moderate advisories from `node-schedule`, which has no compatible fix. Don't run `npm audit fix --force`.

## Deploying

**A push to `master` goes live straight away.** A GitHub webhook pulls the change on the server and restarts the bot.

Before each start, the service runs `tools/ensure_packages.sh`. It runs `npm ci` when `package-lock.json` or the Node version has changed since the last install, and otherwise does nothing. If the install fails, the bot doesn't start.

The Node version the live bot uses is set in its systemd service, not by `.nvmrc`. Change both together.

## Writing a command

Copy `blank_command.js` into a module's `commands` folder and fill it in. Every `.js` file there is loaded at startup, so move a command you want to switch off into a `disabled_commands` folder next to it.

| Field | Meaning |
|---|---|
| `name`, `description`, `syntax` | Shown in help. `name` is also the slash command's name |
| `num_args` | Fewest arguments allowed |
| `args_to_lower` | Lowercases the arguments, including any names or messages in them |
| `needs_api` | Passes the ModBot API client as `extra.api` |
| `has_state` | Passes saved state as `extra.state` |
| `options` | Slash command options, each with `name`, `description`, `type`, and `required` |
| `no_slash` | Set to `true` to keep the command prefix-only |

`execute(message, args, extra)` must be async. `args[0]` is the command itself and the arguments start at `args[1]`, for slash commands too. Slash command arguments arrive as text, in the order listed in `options`, and an option left blank is `null`, so check `args[1]` rather than `args.length`. Use `this.logger` instead of `console.log` so messages reach the log file.

## Using the saved-state system
Any command you create can interface with the built-in saved state system. This system allows you to create a "session" of sorts for a specific command, user, and timeframe.

In order to tell ModBot your command should use the state system, you just have to set `has_state: true` in the command object. The state is then passed to the command's execute function as `extra.state`. Below is an example of a very basic command file using saved states:

```javascript
module.exports = {
    name: 'state_example',
    description: 'An example command using the saved state system',
    syntax: 'state_example [parameter]', //Brackets mean the parameter is optional. In the case of this example, the arguments required will vary
    num_args: 0,
    args_to_lower: false, //Disabled to preserve capitalization of user input. This is not required.
    needs_api: false, //This command doesn't call the API
    has_state: true, //This is what tells the system that we want to use the state system
    options: [
      { name: 'name', description: 'Your name (optional)', type: 'STRING', required: false },
    ],
    async execute(message, args, extra) {
      var state = extra.state;
      if(!state.data.has("name")) {
        if(args[1]) {
          state.add_data("name", "STRING", args[1]);
          message.channel.send({ content: "Okay, " + state.data.get("name").data + ". I'll remember your name until this state times out!" });
        } else {
          message.channel.send({ content: "Hi there! My name is ModBot! What's yours? (run /state_example <your_name>)" });
        }
      } else {
        message.channel.send({ content: "Hello again, " + state.data.get("name").data });
      }
    }
};
```

`extra.state` is the object that will allow you to access and store your data. The section below shows the structure of the `state` object.

```javascript
{
  state_id: 1234, //This is used by the state system. You probably won't need it.
  user_id: 'XXXXXXXXXXXX', //This is the discord ID of the user this state is attached to (the ID with numbers, not their username)
  command_run: 'core:state_example', //This is the command this state is attached to. Format: 'module:command'
  expiration: '2020-06-01 12:00:00', //This is a timestamp for when this state will expire. It is updated every time the state is loaded or saved.
  add_data: function(data_name, data_type, data), //This is a shortcut to make adding new data to the state easier. More about the parameters can be found below.
  data: Discord.Collection //This is a Discord.Collection that contains all of the data for the state. See below for more.
}

//Example of a data object inside the state.data collection
{
  data_id: 1234, //Unique, automatically assigned by the State Manager
  state_id: 1234, //The ID of the state that this piece of data is connected to
  data_name: "name", //The name of this piece of data. In our example above, this would be "name"
  data_type: "STRING", //The type of data this is. Currently, the state system supports STRING, INT, DOUBLE, BOOLEAN
  data: "Andrew" //The actual data that is stored.
}
```

Each piece of data has a name (maximum 50 characters), type (STRING, INT, DOUBLE, or BOOLEAN), and the data itself. The data is always stored as a string in the database, but will be converted back to its proper type before it ever gets to the command.

**Avoid BOOLEAN for now.** A saved `false` comes back as `true`. Store `"yes"` or `"no"` as a STRING instead.

By default, a saved state will timeout after 10 minutes. However, this 10 minute timeout is reset every time the state is retrieved or saved. Currently, there is not a way to specify a timeout per-command, but I'm considering adding that option.

The `state.data` property is a [Discord.Collection](https://discord.js.org/docs/packages/collection/stable/Collection:Class), which is essentially just an extended version of JavaScript's Map object. Below are some common examples of how you might do things.

To check if a state has a piece of data:
```javascript
if(state.data.has("name")) {
  ...
}
```

To grab a piece of data:
```javascript
var grabbed_name = state.data.get("name").data;
```

To add a new piece of data:
```javascript
state.add_data("name", "STRING", "Andrew");

//or you could do this
state.data.set("name", {
  data_name: "name",
  data_type: "STRING",
  data: "Andrew"
});
```

To change a piece of data:
```javascript
var dataObj = state.data.get("name");
dataObj.data = "Some other value";
state.data.set("name", dataObj);
```

I'll probably add some shortcut functions for these at some point to make it easier, but I haven't gotten to it yet.

You don't have to worry about saving these values or anything. They are automatically pulled from the database before they're passed to your command, and any changes that happen to the data during the course of your command will automatically be saved when it finishes executing.

Finally, when you are done with your saved state and won't need it anymore, just do the following:
```javascript
state.delete = true;
```
The state will automatically be deleted when your command finishes running. If this is not used, the state will eventually be deleted after it times out anyway.
