// Friendly names for IDs reused across this file.
export const UMAD_GUILD_ID = '1529143174872825916'; // "Ultimate Mercenary Acquisition Division"
export const MERCS_ROLE_ID = '1529562550348288040'; // UMAD: "mercs"
export const PROSPECT_ROLE_ID = '1532522207648153680'; // UMAD: "prospect"
export const OVERSEER_ROLE_ID = '1551648248593256498'; // UMAD: "overseer"
export const CLIENT_ROLE_ID = '1529564460660818112'; // UMAD: "client" — never gets the active roster role on its own

// Per-server "Client" role (alias for the role above in UMAD). Tagged in the completion message when
// the clearee couldn't be matched to a server member.
export const CLIENT_ROLE = {
  [UMAD_GUILD_ID]: CLIENT_ROLE_ID,
};

// The only Discord user who can use /botupdate, regardless of server or admin permissions.
export const BOT_OWNER_ID = '103037694984073216';

// Per-server rules. Servers that aren't listed here get the defaults noted below.
//
//   commandRoles - only members with at least one of these roles can use
//                  /createrun, /createrun-test, /privaterun, /adoptrun, /managerun and /runs.
//                  Not set: only server admins (plus anyone granted access via /access).
//   signupRoles  - only members with at least one of these roles can sign up for runs
//                  (anyone can still press Leave). Not set: open to everyone.
//   preferenceRoles - only members with at least one of these roles can use /setpreference.
//                     Not set: open to everyone.
//   pingRole     - role pinged at the top of new run posts (servers without one get @here)
export const SERVER_RULES = {
  [UMAD_GUILD_ID]: {
    commandRoles: [OVERSEER_ROLE_ID],
    signupRoles: [MERCS_ROLE_ID, PROSPECT_ROLE_ID],
    preferenceRoles: [MERCS_ROLE_ID, PROSPECT_ROLE_ID],
    pingRoles: [MERCS_ROLE_ID, PROSPECT_ROLE_ID],
  },
};

// Per-server "run starting soon" ping, posted in the run's private channel.
//   roleId        - role pinged (servers without one get @here)
//   minutesBefore - how long before the run's start time the ping goes out
export const RUN_START_PING = {
  [UMAD_GUILD_ID]: { roleId: '1555042669154275348', minutesBefore: 30 },
};

/** Used for servers not listed in RUN_START_PING above. */
export const DEFAULT_RUN_START_PING = { roleId: null, minutesBefore: 30 };

// Per-server role given to the people holding a slot (not bench/waitlisted) in a run, only around
// the time it starts: it's assigned when the "run starting soon" ping goes out (see RUN_START_PING)
// and removed ACTIVE_ROLE_REMOVE_AFTER_START_MIN minutes after the run's start time. The ping is
// sent to this role, so anyone can also ping it later to say PF is up.
export const ACTIVE_ROSTER_ROLE = {
  [UMAD_GUILD_ID]: '1555042669154275348',
};

/** The bot renames the ACTIVE_ROSTER_ROLE role to this (same role, same ID) when it starts up. */
export const ACTIVE_ROSTER_ROLE_NAME = 'active roster';

/** How long after a run's start time its active roster keeps the role before it's taken away. */
export const ACTIVE_ROLE_REMOVE_AFTER_START_MIN = 20;

// Servers where the run creator gets a private DM (with Completed/Failed/Reschedule buttons) when
// a run's scheduled time arrives. Off by default; add `'<guildId>': true` to turn it on somewhere.
// Can also be flipped per server at runtime with /startprompt (which takes priority over this).
export const START_PROMPT_ENABLED = {
  [UMAD_GUILD_ID]: true,
};

// Per-server category new run channels are created under. Servers not listed here fall back to
// whatever category the /createrun (or /privaterun) command was used in, if any.
export const RUN_CHANNEL_CATEGORY = {
  [UMAD_GUILD_ID]: '1555008492258066563',
};

// /privaterun can only be used in this channel, and its run post never pings anyone.
export const PRIVATE_RUN_CHANNEL_ID = '1555479625851732028';

// /request: where submitted run requests are posted for overseers/admins to approve or deny.
// A server must have an entry here to accept requests.
export const REQUEST_CHANNEL = {
  [UMAD_GUILD_ID]: '1557632582181589012',
};

// Where an approved request's run post goes (its private channel is created like /createrun's).
export const REQUEST_APPROVED_CHANNEL = {
  [UMAD_GUILD_ID]: '1554406747504910356',
};

/** Roles that can be given a prio slot (a guaranteed slot without being a clearee). Editable with /priorole. */
export const PRIO_ROLES = {
  [UMAD_GUILD_ID]: [MERCS_ROLE_ID],
};

/** Commands that are limited by `commandRoles`. */
export const RESTRICTED_COMMANDS = [
  'createrun', 'createrun-test', 'privaterun', 'adoptrun', 'managerun', 'runs', 'removeadoptedrun',
];

