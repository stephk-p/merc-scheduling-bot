import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  OverwriteType,
  PermissionFlagsBits,
  Routes,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  escapeMarkdown,
} from 'discord.js';
import { DateTime } from 'luxon';
import {
  ACTIVE_ROLE_REMOVE_AFTER_START_MIN,
  ACTIVE_ROSTER_ROLE,
  ACTIVE_ROSTER_ROLE_NAME,
  BOT_OWNER_ID,
  CLIENT_ROLE,
  CLIENT_ROLE_ID,
  DEFAULT_RUN_START_PING,
  PRIVATE_RUN_CHANNEL_ID,
  REQUEST_APPROVED_CHANNEL,
  REQUEST_CHANNEL,
  RESTRICTED_COMMANDS,
  RUN_CHANNEL_CATEGORY,
  RUN_START_PING,
  SERVER_RULES,
  START_PROMPT_ENABLED,
} from './config.js';
import {
  BENCH,
  DPS_JOBS,
  JOBS,
  MELEE_JOBS,
  OPTIONAL_JOB_ROLES,
  REQUIRED_JOB_GROUPS,
  ROLES,
  ROLE_JOBS,
  TANK_JOBS,
  describeJobs,
  describeSignup,
  jobsForRoles,
  missingJobs,
  orderedSelection,
  parseJobInput,
  parsePost,
  placementOf,
  renderRun,
  roleStatus,
  selectionToSignup,
} from './roster.js';
import { allRuns, deleteRun, findRunById, getRun, newRunId, setRun } from './runs.js';
import { parseTime } from './time.js';
import { autocompleteZones, getUserZone, resolveZone, setUserZone } from './timezones.js';
import {
  clearPreference,
  getPreference,
  getReminderMinutes,
  setPreference,
  setReminderMinutes,
} from './preferences.js';
import {
  getGrants,
  getGuildGrants,
  grantRole,
  grantUser,
  revokeRole,
  revokeUser,
} from './permissions.js';
import { getStartPromptSettings, setStartPromptEnabled, setStartPromptRole } from './startPrompt.js';
import { guildSignupDmEnabled, setGuildSignupDm, setUserSignupDm, userWantsSignupDm } from './signupDm.js';
import { addPrioRole, getPrioRoles, removePrioRole } from './prioRoles.js';
import { captureConsoleErrors, findError, formatError, recentErrors, recordError } from './errorLog.js';
import { getLogChannel, setLogChannel } from './logChannels.js';
import { addLogEntry, setLogMessage } from './runLogs.js';
import { getMinAmount, getRequest, parseAmount, setMinAmount, setRequest } from './requests.js';

const { DISCORD_TOKEN, GUILD_ID } = process.env;
captureConsoleErrors();
// Written by src/launcher.js when /botupdate triggers an update (see confirmBotUpdate).
const BOT_UPDATE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'botupdate.json');
if (!DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// A completed run's private channel is deleted this long after /managerun marks it completed.
const CHANNEL_DELETE_DELAY_MS = 3 * 60 * 60 * 1000;

// DM reminder choices offered in /setpreference.
const REMINDER_OPTIONS = [60, 30, 15, 10, 5];
const reminderLabel = (m) => (m === 60 ? '1 hour before' : `${m} minutes before`);

// Commands an admin can grant/revoke access to for a specific role or member via /access,
// on top of the server's normal commandRoles/preferenceRoles.
const GRANTABLE_COMMANDS = ['createrun', 'privaterun', 'adoptrun', 'managerun', 'runs', 'setpreference', 'removeadoptedrun', 'approverequests'];

const COMMAND_BLURBS = {
  createrun: 'Post a new run and create its private channel',
  privaterun: 'Like /createrun, but restricted to one channel, and never pings anyone',
  adoptrun: "Attach a Merc Run ID to a manually posted run so the bot can manage it",
  managerun: 'Mark a run completed or failed, reschedule it, edit its roster, or delete it',
  removeadoptedrun: "Stop tracking a run (keeps its channel, permissions and messages untouched)",
  runs: 'List current runs and their private channels',
  myruns: "See the runs you're signed up for, what time they start and a link to each",
  setpreference: 'Save your usual roles/jobs and choose DM reminder times',
  settimezone: 'Save or change your timezone',
  access: 'Pick which commands a role or member can use (admins only)',
  permissionlist: 'Show which roles and members can use which commands (admins only)',
  startprompt: "Configure the run-starting DM, including an optional role to ping (admins only)",
  fixrun: "Repost a missing roster copy in any run's private channel (admins only)",
  setlogchannel: 'Set or clear the channel roster activity gets logged to (admins only)',
  request: 'Submit a run request for an overseer to approve or deny',
  signupdm: "Turn the \"you're on the roster\" DM on or off for yourself",
  errorlog: 'Get the recent error log to help troubleshoot a problem (admins and the bot owner)',
  priorole: 'Choose which roles can be given a prio (guaranteed) slot on a run (admins only)',
  signupdmserver: 'Turn the roster DM on or off for the whole server (admins only)',
  approverequests: 'Approve or deny run requests (the buttons on each request)',
  approver: 'Let a role or member approve/deny run requests, or take it away (admins and overseers)',
  botupdate: 'Check GitHub for an update and restart if there is one (bot owner only)',
  requestmin: 'Set or clear the minimum amount a run request must have (admins only)',
  help: 'Show this help message',
};

// ---------------------------------------------------------------------------
// Slash command definitions
// ---------------------------------------------------------------------------
// Modals support at most 5 text inputs, so that's the most extra clearees a /createrun form can ask for.
const MAX_EXTRA_CLEAREES = 5;
// Most prio (guaranteed-slot) mercs a /createrun can add.
const MAX_PRIO = 5;

function runCommand(name, description) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .addStringOption((o) =>
      o.setName('amount').setDescription('Amount (e.g. 5m, $20)').setRequired(true).setMaxLength(50))
    .addStringOption((o) =>
      o.setName('merc_run_type').setDescription('Merc run type (e.g. "M4S clear")').setRequired(true).setMaxLength(300))
    .addStringOption((o) =>
      o.setName('clearee')
        .setDescription('Who the run is for: pick someone from the list, or type any name')
        .setRequired(true)
        .setMaxLength(100)
        .setAutocomplete(true))
    .addStringOption((o) =>
      o.setName('role')
        .setDescription("Clearee's role slot (they're filled in there automatically)")
        .setRequired(true)
        .addChoices(...ROLES.map((r) => ({ name: r, value: r }))))
    .addStringOption((o) =>
      o.setName('job')
        .setDescription("Clearee's job(s) for that role, e.g. GNB or NIN/SAM")
        .setRequired(true)
        .setMaxLength(100)
        .setAutocomplete(true))
    .addStringOption((o) =>
      o.setName('time').setDescription('When, in your timezone (e.g. "sept 28 @ 4 PM")').setRequired(true).setMaxLength(100))
    .addIntegerOption((o) =>
      o.setName('extra_clearees')
        .setDescription("Extra clearees? Fill in each one's name/role/job in a form after you submit")
        .setMinValue(1)
        .setMaxValue(MAX_EXTRA_CLEAREES))
    .addIntegerOption((o) =>
      o.setName('prio')
        .setDescription('Guaranteed slots for mercs (not clearees)? Fill in each one in a form after you submit')
        .setMinValue(1)
        .setMaxValue(MAX_PRIO))
    .addStringOption((o) =>
      o.setName('timezone')
        .setDescription('Your timezone (only needed once; it gets remembered)')
        .setAutocomplete(true))
    .addStringOption((o) =>
      o.setName('notes')
        .setDescription('Optional note shown on the post (e.g. "no echo", "prog from P4")')
        .setMaxLength(300));
}

const commands = [
  runCommand('createrun', 'Create a run post that people can sign up for'),
  // Disabled for now. Uncomment to bring back /createrun-test (its handler is still below).
  // runCommand('createrun-test', '[Test] Create a run with a Merc Run ID and its own private channel'),
  runCommand('privaterun', 'Like /createrun, but restricted to one channel, and never pings anyone'),
  new SlashCommandBuilder()
    .setName('managerun')
    .setDescription('Mark a run completed or failed, reschedule it, edit its roster, or delete it')
    .addStringOption((o) =>
      o.setName('run_id')
        .setDescription('The 6-digit Merc Run ID')
        .setRequired(true)
        .setMinLength(6)
        .setMaxLength(6)
        .setAutocomplete(true)),
  new SlashCommandBuilder()
    .setName('runs')
    .setDescription('List current runs and their private channels'),
  new SlashCommandBuilder()
    .setName('myruns')
    .setDescription("See the runs you're signed up for, what time they start and a link to each"),
  new SlashCommandBuilder()
    .setName('adoptrun')
    .setDescription('Attach a Merc Run ID to a manually posted run so the bot can manage it')
    .addStringOption((o) =>
      o.setName('message_id')
        .setDescription("The run post's message ID (use this command in the same channel as the post)")
        .setRequired(true)
        .setMaxLength(32))
    .addChannelOption((o) =>
      o.setName('private_channel')
        .setDescription('The private channel already made for this run')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true))
    .addStringOption((o) =>
      o.setName('time')
        .setDescription("Only needed if the post doesn't already have a Discord timestamp")
        .setMaxLength(100)),
  new SlashCommandBuilder()
    .setName('setpreference')
    .setDescription('Save your usual roles and jobs so Sign up is filled in for you'),  new SlashCommandBuilder()
    .setName('settimezone')
    .setDescription('Save your timezone so /createrun understands your times')
    .addStringOption((o) =>
      o.setName('timezone').setDescription('e.g. America/New_York, EST, UTC+8').setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder()
    .setName('help')
    .setDescription('How to sign up for runs and which commands you can use here'),
  new SlashCommandBuilder()
    .setName('access')
    .setDescription("Pick which commands a role or member can use (admins only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addRoleOption((o) => o.setName('role').setDescription('Role to set access for (pick this or member)'))
    .addUserOption((o) => o.setName('member').setDescription('Member to set access for (pick this or role)')),
  new SlashCommandBuilder()
    .setName('permissionlist')
    .setDescription('Show which roles and members can use which commands (admins only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
  new SlashCommandBuilder()
    .setName('startprompt')
    .setDescription("Configure the DM sent when a run's scheduled time arrives")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addSubcommand((sc) => sc.setName('enable').setDescription('Turn the run-starting DM on for this server'))
    .addSubcommand((sc) => sc.setName('disable').setDescription('Turn the run-starting DM off for this server'))
    .addSubcommand((sc) => sc
      .setName('role')
      .setDescription("Also DM everyone with a role when a run starts (omit to clear it)")
      .addRoleOption((o) => o.setName('role').setDescription('Role to DM (leave blank to clear)'))),
  new SlashCommandBuilder()
    .setName('fixrun')
    .setDescription("Scan every run in this server and repost a missing roster copy in its private channel")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('run_id')
        .setDescription('Only fix this run (leave blank to check every run)')
        .setMinLength(6)
        .setMaxLength(6)
        .setAutocomplete(true)),
  new SlashCommandBuilder()
    .setName('removeadoptedrun')
    .setDescription("Stop tracking a run (keeps its channel, permissions and messages untouched)")
    .addStringOption((o) =>
      o.setName('run_id')
        .setDescription('The 6-digit Merc Run ID')
        .setRequired(true)
        .setMinLength(6)
        .setMaxLength(6)
        .setAutocomplete(true)),
  new SlashCommandBuilder()
    .setName('setlogchannel')
    .setDescription('Set (or clear) the channel roster activity gets logged to')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption((o) =>
      o.setName('channel')
        .setDescription('Log channel (leave blank to turn logging off)')
        .addChannelTypes(ChannelType.GuildText)),
  new SlashCommandBuilder()
    .setName('request')
    .setDescription('Request a run for an overseer to approve'),
  new SlashCommandBuilder()
    .setName('requestmin')
    .setDescription('Set the minimum amount a run request must have (admins only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('amount')
        .setDescription('Minimum amount, e.g. 5m (leave blank to remove the minimum)')
        .setMaxLength(50)),
  new SlashCommandBuilder()
    .setName('errorlog')
    .setDescription('Get the recent error log to help troubleshoot a problem (admins and the bot owner)')
    .addStringOption((o) =>
      o.setName('ref').setDescription('A specific error reference code, e.g. K3F9QA').setMaxLength(12))
    .addIntegerOption((o) =>
      o.setName('count').setDescription('How many recent errors to include (default 5)').setMinValue(1).setMaxValue(25)),
  new SlashCommandBuilder()
    .setName('priorole')
    .setDescription('Choose which roles can be given a prio (guaranteed) slot on a run (admins only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('action').setDescription('What to do').setRequired(true)
        .addChoices({ name: 'Add a role', value: 'add' }, { name: 'Remove a role', value: 'remove' }, { name: 'Show the list', value: 'list' }))
    .addRoleOption((o) => o.setName('role').setDescription('The role (needed for add and remove)')),
  new SlashCommandBuilder()
    .setName('signupdm')
    .setDescription("Turn the \"you're on the roster\" DM on or off for yourself")
    .addStringOption((o) =>
      o.setName('setting').setDescription('On or off').setRequired(true)
        .addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' })),
  new SlashCommandBuilder()
    .setName('signupdmserver')
    .setDescription('Turn the "you\'re on the roster" DM on or off for this whole server (admins only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('setting').setDescription('On or off').setRequired(true)
        .addChoices({ name: 'On', value: 'on' }, { name: 'Off', value: 'off' })),
  new SlashCommandBuilder()
    .setName('approver')
    .setDescription('Let a role or member approve/deny run requests, or take it away')
    .addStringOption((o) =>
      o.setName('action').setDescription('Give or remove the ability').setRequired(true)
        .addChoices({ name: 'Allow', value: 'allow' }, { name: 'Remove', value: 'remove' }))
    .addRoleOption((o) => o.setName('role').setDescription('Role to change (pick this or member)'))
    .addUserOption((o) => o.setName('member').setDescription('Member to change (pick this or role)')),
  new SlashCommandBuilder()
    .setName('botupdate')
    .setDescription("Check GitHub for an update right now, instead of waiting for the daily check")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map((c) => c.toJSON());

// ---------------------------------------------------------------------------
// Component builders
// ---------------------------------------------------------------------------
function runButtons(disabled = false) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('run:join').setLabel('Sign up').setEmoji('✅').setStyle(ButtonStyle.Success)
      .setDisabled(disabled),
    new ButtonBuilder().setCustomId('run:leave').setLabel('Leave').setEmoji('❌').setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled),
    new ButtonBuilder().setCustomId('run:manage').setLabel('Manage Signup').setEmoji('🛠️')
      .setStyle(ButtonStyle.Secondary).setDisabled(disabled),
  );
}

const PICK_HELP =
  '**Pick one role** to lock it in, or **several roles to flex**. Pick them **in order of preference**: ' +
  'you get the first one on your list that\'s free, and move up your list when a higher choice opens up. ' +
  'To change the order, untick a role and tick it again (it goes to the end).\n' +
  'Whoever signs up first has priority. If your pick is held by someone earlier, you go on the ' +
  '**Waitlist** and are moved in automatically when it opens up.\n' +
  'Add **BENCH** to be a backup instead of taking a slot. You can add the roles you can cover.\n' +
  'For **MT/OT** you must pick your tank jobs, and for **M1/M2** your melee jobs (more than one is fine). ' +
  'Jobs for healer and ranged roles are optional.';

const STATUS_TEXT = {
  open: 'Open',
  flex: 'Held by a flex player who can move. Picking only this takes it.',
  taken: 'Taken. Picking only this puts you on the waitlist.',
};

// The picker's current selection is stored in the Confirm button's custom ID (max 100 chars):
//   run:confirm:<messageId>:<roles>:<jobs>  or  edit:confirm:<messageId>:<userId>:<roles>:<jobs>
// roles = one digit per pick, in pick order (index into ROLES + BENCH); jobs = base-36 bitmask of JOBS.
const PICK_VALUES = [...ROLES, BENCH];
const encodeValues = (values) => values.map((v) => PICK_VALUES.indexOf(v)).filter((i) => i >= 0).join('');
const decodeValues = (code = '') => (/^\d*$/.test(code)
  ? [...code].map((c) => PICK_VALUES[Number(c)]).filter(Boolean)
  : code.split('.').filter(Boolean)); // older "MT.OT" format
const encodeJobs = (jobs) =>
  jobs.reduce((n, j) => (JOBS.includes(j) ? n | (1 << JOBS.indexOf(j)) : n), 0).toString(36);
const decodeJobs = (code = '') => {
  const n = parseInt(code || '0', 36);
  return Number.isNaN(n) ? [] : JOBS.filter((_, i) => n & (1 << i));
};

function jobMenu(customId, placeholder, options, jobs, minValues) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(customId)
      .setPlaceholder(placeholder.slice(0, 150))
      .setMinValues(minValues)
      .setMaxValues(options.length)
      .addOptions(options.map(({ job, forRoles }) => ({
        label: job,
        value: job,
        description: `Can play ${job} as ${forRoles}`,
        default: jobs.includes(job),
      }))),
  );
}

/**
 * Sign-up picker: role menu, then job menus for the picked roles, then Confirm.
 * At most 5 rows: roles, tank jobs, melee jobs, optional jobs, Confirm.
 * @param {'run'|'edit'} ns 'edit' when a run manager is picking for someone else
 * @param {string} target run post ID, or "<messageId>:<userId>" for 'edit'
 * @param {Record<string,string>} status from roleStatus()
 * @param {string[]} selected currently selected values, in pick order
 * @param {string[]} jobs currently selected jobs
 * @param {boolean} canConfirm whether the selection is valid
 */
function rolePicker(ns, target, status, selected = [], jobs = [], canConfirm = false) {
  const picked = selected.filter((v) => v !== BENCH);
  const options = [
    ...ROLES.map((r) => {
      const rank = picked.indexOf(r);
      return {
        label: rank === -1 ? r : `${r} (choice #${rank + 1})`,
        value: r,
        description: STATUS_TEXT[status[r]],
        default: rank !== -1,
      };
    }),
    {
      label: 'BENCH',
      value: BENCH,
      description: 'Backup only. Add any roles you can cover.',
      default: selected.includes(BENCH),
    },
  ];

  const select = new StringSelectMenuBuilder()
    .setCustomId(`${ns}:select:${target}`)
    .setPlaceholder('Choose one or more roles')
    .setMinValues(1)
    .setMaxValues(options.length)
    .addOptions(options);

  const rows = [new ActionRowBuilder().addComponents(select)];

  // Required: tank jobs for MT/OT, melee jobs for M1/M2. A run manager editing someone else's pick
  // ('edit') can give M1/M2 any DPS job (melee, ranged or caster).
  const anyDps = ns === 'edit';
  for (const g of REQUIRED_JOB_GROUPS) {
    const forRoles = picked.filter((r) => g.roles.includes(r)).join('/');
    if (!forRoles) continue;
    const dps = anyDps && g.key === 'melee';
    rows.push(jobMenu(
      `${ns}:jobs-${g.key}:${target}`,
      `Required: which ${dps ? 'DPS' : g.label} jobs can you play? (${forRoles})`,
      (dps ? DPS_JOBS : g.jobs).map((job) => ({ job, forRoles })),
      jobs,
      1,
    ));
  }

  // Optional: jobs for healer and ranged roles.
  const optRoles = picked.filter((r) => OPTIONAL_JOB_ROLES.includes(r));
  if (optRoles.length) {
    rows.push(jobMenu(
      `${ns}:jobs-opt:${target}`,
      `Optional: which jobs can you play? (${optRoles.join('/')})`,
      optRoles.flatMap((r) => ROLE_JOBS[r].map((job) => ({ job, forRoles: r }))),
      jobs,
      0,
    ));
  }

  const signup = selectionToSignup('', selected, jobs);
  const confirm = new ButtonBuilder()
    .setCustomId(`${ns}:confirm:${target}:${encodeValues(selected)}:${encodeJobs(signup.jobs)}`)
    .setLabel(canConfirm ? `Confirm: ${describeSignup(signup)}`.slice(0, 80) : 'Confirm')
    .setStyle(ButtonStyle.Primary)
    .setDisabled(!canConfirm);

  const confirmRow = new ActionRowBuilder().addComponents(confirm);
  if (ns === 'edit') {
    confirmRow.addComponents(new ButtonBuilder().setCustomId(`edit:panel:${target.split(':')[0]}`)
      .setLabel('Back').setStyle(ButtonStyle.Secondary));
  }
  if (ns === 'pref') {
    confirmRow.addComponents(new ButtonBuilder().setCustomId('pref:clear')
      .setLabel('Clear preference').setStyle(ButtonStyle.Danger));
  }
  rows.push(confirmRow);
  return rows;
}

function manageButtons(messageId, run) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`manage:complete:${messageId}`).setLabel('Completed').setEmoji('✅')
        .setStyle(ButtonStyle.Success).setDisabled(run.status === 'completed'),
      new ButtonBuilder().setCustomId(`manage:fail:${messageId}`).setLabel('Failed').setEmoji('❌')
        .setStyle(ButtonStyle.Danger).setDisabled(run.status === 'failed'),
      new ButtonBuilder().setCustomId(`manage:reschedule:${messageId}`).setLabel('Reschedule').setEmoji('🕒')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`manage:edit:${messageId}`).setLabel('Edit roster (old)').setEmoji('📝')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`manage:delete:${messageId}`).setLabel('Delete run').setEmoji('🗑️')
        .setStyle(ButtonStyle.Secondary),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`manage:editform:${messageId}`).setLabel('Edit roster (form)').setEmoji('📋')
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`manage:details:${messageId}`).setLabel('Edit details').setEmoji('✏️')
        .setStyle(ButtonStyle.Secondary),
    ),
  ];
}

// Same handlers as /managerun's buttons (manage:complete/fail/reschedule), just a smaller set
// posted automatically when a run's scheduled time arrives.
function startPromptButtons(messageId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`manage:complete:${messageId}`).setLabel('Completed').setEmoji('✅')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`manage:fail:${messageId}`).setLabel('Failed').setEmoji('❌')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(`manage:reschedule:${messageId}`).setLabel('Reschedule').setEmoji('🕒')
        .setStyle(ButtonStyle.Primary),
    ),
  ];
}

/** Multi-select for DM reminder timing. Saves immediately, no separate confirm step. */
function reminderMenu(selected = []) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('remind:select')
      .setPlaceholder('DM reminders before runs you\'re signed up for')
      .setMinValues(0)
      .setMaxValues(REMINDER_OPTIONS.length)
      .addOptions(REMINDER_OPTIONS.map((m) => ({
        label: reminderLabel(m),
        value: String(m),
        default: selected.includes(m),
      }))),
  );
}

function rescheduleModal(messageId, run) {
  return new ModalBuilder()
    .setCustomId(`manage:reschedule-submit:${messageId}`)
    .setTitle(`Reschedule run ${run.runId}`)
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('time')
          .setLabel('New time (in your timezone)')
          .setPlaceholder('e.g. sept 30 @ 8 PM')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(100),
      ),
    );
}

/** Edit amount/merc run type/time without touching the roster. Time is optional (blank keeps it). */
function detailsModal(messageId, run) {
  const { amount, text } = runAmountAndText(run);
  return new ModalBuilder()
    .setCustomId(`manage:details-submit:${messageId}`)
    .setTitle(`Edit run ${run.runId}`)
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('amount')
          .setLabel('Amount')
          .setStyle(TextInputStyle.Short)
          .setValue(amount)
          .setRequired(true)
          .setMaxLength(50),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('merc_run_type')
          .setLabel('Merc run type')
          .setStyle(TextInputStyle.Paragraph)
          .setValue(text)
          .setRequired(true)
          .setMaxLength(300),
      ),
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('time')
          .setLabel('New time (blank = keep current)')
          .setPlaceholder('e.g. sept 30 @ 8 PM')
          .setStyle(TextInputStyle.Short)
          .setRequired(false)
          .setMaxLength(100),
      ),
    );
}

// Serialize edits per run post so two people can't grab the same slot at once.
const locks = new Map();
function withLock(key, fn) {
  const prev = locks.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(key, next);
  next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
  return next;
}

const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

// ---------------------------------------------------------------------------
// Run display helpers
// ---------------------------------------------------------------------------
const STATUS_LABEL = { completed: 'Completed ✅', failed: 'Failed ❌' };
const isClosed = (run) => run.status === 'completed' || run.status === 'failed';

// /createrun-test posts show the Merc Run ID. Older test runs don't have `showId` saved.
const showsRunId = (run) => run.showId ?? Boolean(run.runId);

function statusText(run) {
  if (run.status === 'completed') return 'Completed';
  if (run.status === 'failed') return 'Failed';
  if (run.status === 'deleted') return 'Deleted';
  return run.rescheduled ? 'Open (rescheduled)' : 'Open';
}

/** Start time as shown on run posts: full date with the weekday, then a live "in 3 days" countdown. */
const startStamp = (ts) => `<t:${ts}:F> (<t:${ts}:R>)`;
// Matches an existing time in a header, including the countdown that follows it.
const START_STAMP_RE = /<t:-?\d+(?::[tTdDfFR])?>(?: \(<t:-?\d+:R>\))?/;

/** Header shown at the top of the post: the ping, then (for test runs) the Merc Run ID, then the run. */
function displayHeader(run) {
  const label = STATUS_LABEL[run.status] ?? (run.rescheduled ? 'Rescheduled' : '');
  let text;
  if (showsRunId(run)) text = `**Merc Run ID: ${run.runId}**${label ? ` (${label})` : ''}\n${run.header}`;
  else text = label ? `**${label}**\n${run.header}` : run.header;
  if (run.note) text += `\n**Note:** ${run.note}`;
  return run.ping ? `${run.ping}\n${text}` : text;
}

/** What a new run post pings: the server's ping role if it has one (see config.js), otherwise @here. */
function pingFor(guildId) {
  const roleId = SERVER_RULES[guildId]?.pingRoles ?? [];

  return roleId.length > 0
    ? {
        text: roleId.map(id => `<@&${id}>`).join(' '),
        allowedMentions: { roles: roleId },
        roleId,
      }
    : {
        text: '@here',
        allowedMentions: { parse: ['everyone'] },
        roleId: [],
      };
}

// The clearee is shown by name in the run post instead of being @mentioned, unless they're a
// member who can see the channel (then they're @mentioned like a normal sign-up). `cleareeKey` is
// the ID used for their roster slot: their user ID, or a placeholder if they aren't a server member.
function labelsFor(run) {
  const labels = { ...run.manualLabels };
  const key = run.cleareeKey ?? run.cleareeId;
  if (key && run.cleareeName && !run.cleareePinged) labels[key] = run.cleareeName;
  for (const extra of run.extraClearees ?? []) {
    if (extra.key && extra.name && !extra.pinged) labels[extra.key] = extra.name;
  }
  return labels;
}

const render = (run, signups = run.signups) =>
  renderRun(displayHeader(run), signups, run.placed, labelsFor(run));

const isUserId = (id) => /^\d{15,21}$/.test(id ?? '');

/** Whether userId currently holds a slot in this run (not bench/waitlisted). */
function isActiveRosterMember(run, userId) {
  const { result } = render(run);
  return ROLES.some((r) => result.slots[r]?.userId === userId);
}

const EMBED_DESCRIPTION_BUDGET = 3800; // Discord allows 4096; leave room for the header and marker
const LOG_ENTRY_MAX = 300;
const logQueues = new Map();

/** The run's single log message: a short header, the first entry, then as many recent entries as fit. */
function runLogEmbed(run, entries) {
  const header = [
    `**Status:** ${statusText(run)}`,
    run.startsAt ? `**Starts:** <t:${run.startsAt}:f>` : null,
    run.creatorId ? `**Created by:** <@${run.creatorId}>` : null,
  ].filter(Boolean).join(' · ');

  const lines = entries.map((e) => `<t:${e.ts}:d> <t:${e.ts}:t> ${e.text.slice(0, LOG_ENTRY_MAX)}`);
  const first = lines[0];
  let budget = EMBED_DESCRIPTION_BUDGET - header.length - (first?.length ?? 0) - 60;
  const recent = [];
  for (let i = lines.length - 1; i >= 1; i--) {
    if (lines[i].length + 1 > budget) break;
    budget -= lines[i].length + 1;
    recent.unshift(lines[i]);
  }
  const hidden = Math.max(0, lines.length - 1 - recent.length);

  const description = [header, '', first, hidden ? `*… ${hidden} earlier entries*` : null, ...recent]
    .filter((l) => l !== null && l !== undefined).join('\n');
  const color = run.status === 'completed' ? 0x57f287 : run.status === 'failed' ? 0xed4245 : 0x5865f2;
  return { title: `Run ${run.runId} · ${run.title ?? 'Run'}`.slice(0, 256), description, color };
}

/**
 * Adds an entry to the run's log message in this server's log channel (set via /setlogchannel),
 * creating that message the first time and editing the same one after that. Never throws, and does
 * nothing if no log channel is configured. Edits for a run are queued so they never overlap.
 */
function logRun(run, text) {
  if (!run?.runId || !run.guildId) return Promise.resolve();
  const channelId = getLogChannel(run.guildId);
  if (!channelId) return Promise.resolve();

  const previous = logQueues.get(run.runId) ?? Promise.resolve();
  const next = previous.then(async () => {
    const log = addLogEntry(run.runId, run.guildId, text);
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel) return;
    const payload = { embeds: [runLogEmbed(run, log.entries)], allowedMentions: { parse: [] } };

    // Edit the existing message, unless the log channel changed or the message was deleted.
    if (log.messageId && log.channelId === channelId) {
      const edited = await channel.messages.edit(log.messageId, payload).then(() => true, () => false);
      if (edited) return;
    }
    const sent = await channel.send(payload);
    setLogMessage(run.runId, channelId, sent.id);
  }).catch((err) => console.error(`Couldn't update the log for run ${run.runId}:`, err.message))
    .finally(() => {
      if (logQueues.get(run.runId) === next) logQueues.delete(run.runId);
    });
  logQueues.set(run.runId, next);
  return next;
}

/**
 * Whether a run's active roster should hold the active roster role right now: from when the "run
 * starting soon" ping goes out until ACTIVE_ROLE_REMOVE_AFTER_START_MIN minutes after it starts.
 */
function isInRoleWindow(run, now = Date.now()) {
  if (run.status !== 'open' || !run.startsAt) return false;
  const ping = RUN_START_PING[run.guildId] ?? DEFAULT_RUN_START_PING;
  const startMs = run.startsAt * 1000;
  return now >= startMs - ping.minutesBefore * 60 * 1000 &&
    now <= startMs + ACTIVE_ROLE_REMOVE_AFTER_START_MIN * 60 * 1000;
}

/**
 * Whether userId currently holds a slot in ANY of this guild's runs that are inside their role
 * window. Checking across every run (not just the one that just changed) matters because the role
 * is shared server-wide: being waitlisted in one run must never strip a role earned by being active
 * in a different one.
 */
function isActiveInGuild(guildId, userId) {
  for (const [, other] of allRuns()) {
    if (other.guildId === guildId && isInRoleWindow(other) && isActiveRosterMember(other, userId)) return true;
  }
  return false;
}

/**
 * Keep ACTIVE_ROSTER_ROLE in sync for `userIds` (normally a run's current sign-ups, plus anyone who
 * just left/was removed from it) by checking every run in the guild, not just one. The role is only
 * ever held during a run's role window, so signing up for a run days ahead doesn't give it out early.
 */
async function syncActiveRosterRole(guildId, guild, userIds) {
  const roleId = ACTIVE_ROSTER_ROLE[guildId];
  if (!roleId || !guild) return;
  // Only members who already pass this server's signupRoles rule (e.g. UMAD's "mercs" role) can ever
  // hold the active roster role — a clearee added via /createrun, or anyone picked up from a manually
  // posted run via /adoptrun, never gets it just for holding a slot.
  const requiredRoles = SERVER_RULES[guildId]?.signupRoles;
  const isMerc = (member) => !requiredRoles?.length || requiredRoles.some((id) => member.roles.cache.has(id));

  for (const userId of new Set([...userIds].filter(isUserId))) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) continue;
    const shouldHave = isActiveInGuild(guildId, userId) && isMerc(member);
    const has = member.roles.cache.has(roleId);
    if (shouldHave && !has) {
      await member.roles.add(roleId).catch((err) =>
        console.error(`Couldn't add the active roster role to ${userId}:`, err.message));
    } else if (!shouldHave && has) {
      await member.roles.remove(roleId).catch((err) =>
        console.error(`Couldn't remove the active roster role from ${userId}:`, err.message));
    }
  }
}

/** Everyone who should be able to see a run's private channel (real Discord users only). */
function channelMembers(run) {
  return [...new Set([
    run.creatorId, run.cleareeId, ...(run.extraClearees ?? []).map((e) => e.id), ...run.signups.map((s) => s.userId),
  ].filter(isUserId))];
}

// ---------------------------------------------------------------------------
// Clearee lookup
// ---------------------------------------------------------------------------
const memberNames = (m) =>
  [m.displayName, m.nickname, m.user.globalName, m.user.username].filter(Boolean).map((n) => n.toLowerCase());

/**
 * Match the clearee text to a server member: a picked suggestion or mention (<@id>), a user ID,
 * or a name that exactly matches someone's server nickname, display name or username.
 * Returns the member, or null if nobody matches (the run then just uses the text).
 */
async function findClearee(guild, input) {
  const text = input.trim();
  const id = text.match(/^<@!?(\d{15,21})>$/)?.[1] ?? text.match(/^(\d{15,21})$/)?.[1];
  if (id) return guild.members.fetch(id).catch(() => null);

  // The suggestion list shows "Display Name (username)", so typed-in copies of that label match by
  // username first, then by display name.
  const label = text.match(/^(.*?)\s*\(([^()]+)\)$/);
  if (label) {
    const byUsername = await findClearee(guild, label[2]);
    if (byUsername) return byUsername;
    if (label[1]) return findClearee(guild, label[1]);
  }

  const name = text.replace(/^@/, '').toLowerCase();
  if (!name) return null;
  const found = await guild.members.search({ query: name, limit: 25 }).catch(() => null);
  const people = [...(found?.values() ?? [])].filter((m) => !m.user.bot);
  const exact = people.filter((m) => memberNames(m).includes(name));
  if (exact.length) return exact.length === 1 ? exact[0] : null; // several people with that name: don't guess

  // No exact match (e.g. typed "steph" for "Steph K"): accept a single clear partial match, never a guess between several.
  const partial = people.filter((m) => memberNames(m).some((n) => n.startsWith(name)));
  return partial.length === 1 ? partial[0] : null;
}

async function autocompleteClearee(interaction, query) {
  const q = query.trim().replace(/^@/, '');
  if (!q || !interaction.guild) return [];
  const found = await interaction.guild.members.search({ query: q, limit: 25 }).catch(() => null);
  return [...(found?.values() ?? [])]
    .filter((m) => !m.user.bot)
    .map((m) => {
      const extra = m.user.username !== m.displayName ? ` (${m.user.username})` : '';
      return { name: `${m.displayName}${extra}`.slice(0, 100), value: `<@${m.id}>` };
    });
}

// Suggests jobs for the role in `roleOption`. Several can be chained with "/", e.g. "GNB/" suggests "GNB/DRK".
function autocompleteJobs(interaction, query, roleOption) {
  const pool = ROLE_JOBS[interaction.options.getString(roleOption)] ?? JOBS;
  const parts = query.toUpperCase().split(/[\s,/]+/);
  const partial = parts.pop();
  const picked = pool.filter((j) => parts.includes(j));
  const values = [
    ...(picked.length && !partial ? [picked.join('/')] : []),
    ...pool.filter((j) => !picked.includes(j) && j.startsWith(partial)).map((j) => [...picked, j].join('/')),
  ];
  return values.slice(0, 25).map((v) => ({ name: v, value: v }));
}

// Stop typed text from pinging @everyone / @here (the run post allows those for its own ping).
const noMassPing = (s) => s.replace(/@(everyone|here)/gi, '@\u200b$1');

/** Short run name used outside the post itself, e.g. "5m M4S clear for StephK". */
const runName = (run) => (run.title && run.cleareeName ? `${run.title} for ${run.cleareeName}` : run.title ?? run.header);

// Runs made before `amount`/`text` were saved separately fall back to splitting the combined title.
function runAmountAndText(run) {
  if (run.amount && run.text) return { amount: run.amount, text: run.text };
  const [amount, ...rest] = (run.title ?? '').split(' ');
  return { amount: amount ?? '', text: rest.join(' ') };
}

// ---------------------------------------------------------------------------
// Per-server role rules (see config.js)
// ---------------------------------------------------------------------------
function memberRoleIds(member) {
  const roles = member?.roles;
  if (!roles) return [];
  return Array.isArray(roles) ? roles : [...roles.cache.keys()];
}

/** Whether the member passes this server's rule ('commandRoles' or 'signupRoles'). */
function hasRuleRole(interaction, rule) {
  const required = SERVER_RULES[interaction.guildId]?.[rule];
  if (!required?.length) return true;
  const mine = memberRoleIds(interaction.member);
  return required.some((id) => mine.includes(id));
}

const needRoleText = (interaction, rule, action) =>
  `Only members with the ${SERVER_RULES[interaction.guildId][rule].map((id) => `<@&${id}>`).join(' or ')} ` +
  `role can ${action}.`;

/**
 * Whether the member can use a restricted command: a server admin, someone passing the server's
 * `commandRoles` rule (if set), or someone granted this specific command via /access.
 * Restricted commands (`rule === 'commandRoles'`) default to admin-only when a server hasn't set
 * `commandRoles` at all; other rules (preferenceRoles, signupRoles) stay open by default.
 */
function hasCommandAccess(interaction, command, rule = 'commandRoles') {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;

  const required = SERVER_RULES[interaction.guildId]?.[rule];
  if (required?.length) {
    if (memberRoleIds(interaction.member).some((id) => required.includes(id))) return true;
  } else if (rule !== 'commandRoles') {
    return true;
  }

  const { roles, users } = getGrants(interaction.guildId, command);
  if (users.includes(interaction.user.id)) return true;
  return memberRoleIds(interaction.member).some((id) => roles.includes(id));
}

/** Denial message for a restricted command, whether or not the server has set `commandRoles`. */
function commandAccessDeniedText(interaction, action) {
  const required = SERVER_RULES[interaction.guildId]?.commandRoles;
  const who = required?.length
    ? `members with the ${required.map((id) => `<@&${id}>`).join(' or ')} role, server administrators,`
    : 'server administrators';
  return `Only ${who} or members granted access via \`/access\` can ${action}.`;
}

function canManage(interaction, run) {
  if (!hasCommandAccess(interaction, 'managerun')) return false;
  return interaction.user.id === run.creatorId ||
    Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels));
}

/** Explains both halves of canManage(): who can use /managerun here, AND who counts as this run's manager. */
function notManagerText(interaction) {
  const required = SERVER_RULES[interaction.guildId]?.commandRoles;
  const who = required?.length
    ? `members with the ${required.map((id) => `<@&${id}>`).join(' or ')} role, server administrators,`
    : 'server administrators';
  return `Only ${who} or members granted access via \`/access\` can use \`/managerun\` here — ` +
    "and even then, only the run's creator or someone with Manage Channels can manage this specific run.";
}

// ---------------------------------------------------------------------------
// Channel names
// ---------------------------------------------------------------------------
const slug = (s) => s.toLowerCase()
  .replace(/[^\p{L}\p{N}_-]+/gu, '-')
  .replace(/-{2,}/g, '-')
  .replace(/^-+|-+$/g, '');

/** /createrun channel name: amount, text, clearee, weekday and date, e.g. "5m-m4s-clear-stephk-monday-sep-28". */
function dayChannelName(title, cleareeName, date) {
  const zoned = date.setLocale('en-US');
  const day = slug(`${zoned.toFormat('cccc')} ${zoned.toFormat('LLL d')}`);
  const suffix = [slug(cleareeName), day].filter(Boolean).join('-');
  const base = slug(title).slice(0, 98 - suffix.length).replace(/-+$/, '');
  return base ? `${base}-${suffix}` : suffix;
}

// ---------------------------------------------------------------------------
// Private run channels
// ---------------------------------------------------------------------------
const MEMBER_ALLOW = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.ReadMessageHistory,
];

async function createPrivateChannel(interaction, run, name) {
  const { guild } = interaction;
  const inCategory = interaction.channel?.parent?.type === ChannelType.GuildCategory;
  const parent = RUN_CHANNEL_CATEGORY[run.guildId] ?? (inCategory ? interaction.channel.parentId : null);
  return guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent,
    topic: `Merc Run ID ${run.runId}: ${run.title}`.slice(0, 1024),
    reason: `Merc run ${run.runId} created by ${interaction.user.tag}`,
    permissionOverwrites: [
      { id: guild.roles.everyone.id, type: OverwriteType.Role, deny: [PermissionFlagsBits.ViewChannel] },
      {
        id: interaction.client.user.id,
        type: OverwriteType.Member,
        allow: [...MEMBER_ALLOW, PermissionFlagsBits.ManageChannels],
      },
      ...channelMembers(run).map((id) => ({ id, type: OverwriteType.Member, allow: MEMBER_ALLOW })),
    ],
  });
}

async function fetchPrivateChannel(run) {
  if (!run.privateChannelId) return null;
  return client.channels.fetch(run.privateChannelId).catch(() => null);
}

/**
 * Give a user access to the run's private channel (if it has one). No message is posted. Skipped
 * when the "private channel" is actually the run's own channel (buttonless /adoptrun) — there's no
 * separate private channel to grant access to, and it's not meant to be access-controlled anyway.
 */
async function addToPrivateChannel(run, userId) {
  if (run.privateChannelId === run.channelId && !run.privateOnly) return;
  try {
    const channel = await fetchPrivateChannel(run);
    if (!channel || channel.permissionOverwrites.cache.has(userId)) return;
    await channel.permissionOverwrites.edit(
      userId,
      { ViewChannel: true, SendMessages: true, ReadMessageHistory: true },
      { type: OverwriteType.Member, reason: `Signed up for merc run ${run.runId}` },
    );
  } catch (err) {
    console.error(`Couldn't add ${userId} to the channel for run ${run.runId}:`, err.message);
  }
}

/** Remove a user from the run's private channel. The creator and clearee always keep access. No message is posted. */
async function removeFromPrivateChannel(run, userId) {
  if (run.privateChannelId === run.channelId && !run.privateOnly) return;
  if ([run.creatorId, run.cleareeId, ...(run.extraClearees ?? []).map((e) => e.id)].includes(userId)) return;
  try {
    const channel = await fetchPrivateChannel(run);
    if (!channel) return;
    await channel.permissionOverwrites.delete(userId, `Left merc run ${run.runId}`);
  } catch (err) {
    console.error(`Couldn't remove ${userId} from the channel for run ${run.runId}:`, err.message);
  }
}

/**
 * Re-grants view access to anyone who should see this run's private channel but can't (e.g. their
 * overwrite was removed by hand, or never fully applied). Run periodically, not just on sign-up,
 * since that's the only way to catch access lost outside the bot's own actions.
 */
async function syncChannelAccess(run) {
  const failed = [];
  if (run.privateChannelId === run.channelId && !run.privateOnly) return failed;
  const channel = await fetchPrivateChannel(run);
  if (!channel) return failed;
  for (const userId of channelMembers(run)) {
    const overwrite = channel.permissionOverwrites.cache.get(userId);
    if (overwrite?.allow.has(PermissionFlagsBits.ViewChannel)) continue;
    await channel.permissionOverwrites.edit(
      userId,
      { ViewChannel: true, SendMessages: true, ReadMessageHistory: true },
      { type: OverwriteType.Member, reason: `Re-granting access to merc run ${run.runId}` },
    ).catch((err) => {
      failed.push(userId);
      console.error(`Couldn't re-grant ${userId} access to the channel for run ${run.runId}:`, err.message);
    });
  }
  return failed;
}

// ---------------------------------------------------------------------------
// Roster copy in the private channel (the only message the bot posts there)
// ---------------------------------------------------------------------------

/** The run post's text without the @here / role ping line (no point pinging in the private channel). */
function rosterCopyContent(run, postContent) {
  const pingLine = run.ping ? `${run.ping}\n` : '';
  return pingLine && postContent.startsWith(pingLine) ? postContent.slice(pingLine.length) : postContent;
}

/**
 * Finds a roster copy the bot already posted but never saved the ID for — runs adopted before
 * roster copies existed, or where posting succeeded but pinning it didn't (missing Manage Messages).
 * Checks pinned messages first (the common case), then falls back to scanning recent history so an
 * unpinned copy is still found instead of getting duplicated. Either way, only a button-less bot
 * message counts — the main run post (with Sign up/Leave/Manage Signup) is never posted here, and
 * the "starting soon" ping is excluded by its wording, so there's no risk of mixing them up.
 */
async function findUntrackedRosterCopy(channel) {
  const isCandidate = (m) => m.author.id === client.user.id && m.components.length === 0 &&
    !m.content.includes('Run is starting');

  const pins = await channel.messages.fetchPins().catch(() => null);
  const pinnedMatch = pins?.items.map((p) => p.message).find(isCandidate);
  if (pinnedMatch) return pinnedMatch;

  const recent = await channel.messages.fetch({ limit: 50 }).catch(() => null);
  const matches = recent?.filter(isCandidate);
  if (!matches?.size) return null;
  // The roster copy is always the first message the bot posts in the channel, so the oldest match wins.
  return matches.reduce((oldest, m) => (m.createdTimestamp < oldest.createdTimestamp ? m : oldest));
}

/**
 * Update (or create) the roster copy in the private channel to match the run post. Independent of
 * whether the run post itself still exists or could be reposted, so it's kept current either way.
 * Never throws.
 */
async function syncRosterCopy(postId, run, postContent) {
  // Skipped when the "private channel" is the run's own channel (some manually-set-up runs adopted
  // via /adoptrun use the same channel for both) — the run post there already shows the roster.
  if (!run.privateChannelId || run.privateChannelId === run.channelId) return;
  try {
    const channel = await fetchPrivateChannel(run);
    if (!channel) return;
    const content = rosterCopyContent(run, postContent);

    let copy = run.rosterCopyId && (await channel.messages.fetch(run.rosterCopyId).catch(() => null));
    if (!copy) copy = await findUntrackedRosterCopy(channel);

    if (copy) {
      await copy.edit({ content, allowedMentions: { parse: [] } });
    } else {
      copy = await channel.send({ content, allowedMentions: { parse: [] } }).catch((err) => {
        console.error(`Couldn't post the roster copy for run ${run.runId}:`, err.message);
        return null;
      });
      if (copy) await copy.pin('Run roster').catch(() => {}); // needs Manage Messages; fine if it can't
    }

    if (copy && copy.id !== run.rosterCopyId) {
      run.rosterCopyId = copy.id;
      setRun(postId, run);
    }
  } catch (err) {
    console.error(`Couldn't update the roster copy for run ${run.runId}:`, err.message);
  }
}

/**
 * Checks the saved roster copy message still exists and recovers it if not — catches runs adopted
 * before roster copies existed (no ID ever saved) as well as a copy deleted by hand. Skips the full
 * recovery scan whenever the saved message still fetches fine, so this stays cheap to run on a timer.
 * Skipped entirely when the private channel is the same as the run's own channel, since the run
 * post there (with Sign up/Leave/Manage Signup) already serves as the roster — a copy would just
 * be a duplicate.
 */
async function ensureRosterCopy(messageId, run) {
  if (!run.privateChannelId || run.privateChannelId === run.channelId) return;
  const channel = await fetchPrivateChannel(run);
  if (!channel) return;
  if (run.rosterCopyId && (await channel.messages.fetch(run.rosterCopyId).catch(() => null))) return;
  await syncRosterCopy(messageId, run, render(run).content);
}

// Rename a /createrun channel to the new day after a reschedule. Not awaited, because Discord
// only allows 2 renames per channel every 10 minutes and would otherwise hold up the reply.
function renameDayChannel(run, date) {
  fetchPrivateChannel(run)
    .then((channel) => channel?.setName(
      dayChannelName(run.title, run.cleareeName, date),
      `Merc run ${run.runId} rescheduled`,
    ))
    .catch((err) => console.error(`Couldn't rename the channel for run ${run.runId}:`, err.message));
}

const normalizeName = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Swaps a roster entry's placeholder key (a plain-text name) for a real member's user ID. */
function rekeyRosterEntry(run, oldKey, member) {
  for (const s of run.signups) if (s.userId === oldKey) s.userId = member.id;
  if (run.placed?.[oldKey]) {
    run.placed[member.id] = run.placed[oldKey];
    delete run.placed[oldKey];
  }
  if (run.manualLabels) delete run.manualLabels[oldKey];
  if ((run.cleareeKey ?? run.cleareeId) === oldKey) {
    run.cleareeKey = member.id;
    run.cleareeId = member.id;
  }
  for (const extra of run.extraClearees ?? []) {
    if (extra.key === oldKey) {
      extra.key = member.id;
      extra.id = member.id;
    }
  }
}

/**
 * Before the "starting soon" ping: roster slots held by a plain-text name (a clearee who didn't match
 * a server member) are linked to a real member when someone in the run's private channel holds the
 * Client role and clearly matches — by name, or as the only unmatched slot with the only such client.
 * The roster is then edited to use that person's user ID, so they can be pinged. Never guesses between
 * several possible people. Returns true if the roster changed.
 */
async function linkPlaceholderClearees(messageId, run) {
  if (!CLIENT_ROLE_ID || !run.privateChannelId) return false;
  if (run.privateChannelId === run.channelId && !run.privateOnly) return false;

  const { result } = render(run);
  const placeholders = ROLES.map((r) => result.slots[r]?.userId).filter((id) => id && !isUserId(id));
  if (!placeholders.length) return false;

  const channel = await fetchPrivateChannel(run);
  if (!channel?.guild) return false;
  const overwriteIds = [...channel.permissionOverwrites.cache.values()]
    .filter((o) => o.type === OverwriteType.Member).map((o) => o.id);
  if (!overwriteIds.length) return false;
  const members = await channel.guild.members.fetch({ user: overwriteIds }).catch(() => null);

  const taken = new Set(run.signups.map((s) => s.userId));
  let candidates = [...(members?.values() ?? [])].filter((m) =>
    !m.user.bot && m.roles.cache.has(CLIENT_ROLE_ID) && !taken.has(m.id));
  if (!candidates.length) return false;

  const labels = labelsFor(run);
  const linked = [];
  for (const key of placeholders) {
    const label = normalizeName(labels[key]);
    let match = null;
    if (label) {
      const names = (m) => memberNames(m).map(normalizeName).filter(Boolean);
      const exact = candidates.filter((m) => names(m).includes(label));
      const loose = candidates.filter((m) =>
        names(m).some((n) => n.length >= 3 && label.length >= 3 && (n.includes(label) || label.includes(n))));
      if (exact.length === 1) [match] = exact;
      else if (!exact.length && loose.length === 1) [match] = loose;
    }
    if (!match && placeholders.length === 1 && candidates.length === 1) [match] = candidates;
    if (!match) continue;

    linked.push({ label: labels[key] ?? key, member: match });
    rekeyRosterEntry(run, key, match);
    candidates = candidates.filter((m) => m.id !== match.id);
  }
  if (!linked.length) return false;

  setRun(messageId, run);
  const channelOfPost = await client.channels.fetch(run.channelId).catch(() => null);
  const post = channelOfPost && (await channelOfPost.messages.fetch(messageId).catch(() => null));
  if (post) await updatePost(messageId, run);
  else await syncRosterCopy(messageId, run, render(run).content);
  await logRun(run, `🔗 Linked ${linked.map((l) => `"${l.label}" to <@${l.member.id}>`).join(', ')} on the roster ` +
    '(they hold the Client role in this channel).');
  return true;
}

/** Renames the active roster role to ACTIVE_ROSTER_ROLE_NAME if it isn't called that already. */
async function renameActiveRosterRole() {
  for (const [guildId, roleId] of Object.entries(ACTIVE_ROSTER_ROLE)) {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    const role = guild && (await guild.roles.fetch(roleId).catch(() => null));
    if (!role || role.name.toLowerCase() === ACTIVE_ROSTER_ROLE_NAME.toLowerCase()) continue;
    await role.setName(ACTIVE_ROSTER_ROLE_NAME, 'Renamed to match the bot').then(
      () => console.log(`Renamed the active roster role in ${guild.name} to "${ACTIVE_ROSTER_ROLE_NAME}".`),
      (err) => console.error(`Couldn't rename the active roster role in ${guild.name} (needs Manage Roles, ` +
        `with the bot's role above it): ${err.message}`),
    );
  }
}

let lastRoleCleanup = 0;
const ROLE_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Takes the active roster role off anyone holding it who shouldn't: left over from before the role
 * was limited to the run's window, from a run that ended or was deleted, or from a restart that
 * missed the end of a window. Runs on startup and every few minutes after.
 */
async function cleanupActiveRosterRole() {
  if (Date.now() - lastRoleCleanup < ROLE_CLEANUP_INTERVAL_MS) return;
  lastRoleCleanup = Date.now();
  for (const [guildId, roleId] of Object.entries(ACTIVE_ROSTER_ROLE)) {
    const guild = await client.guilds.fetch(guildId).catch(() => null);
    if (!guild) continue;
    await guild.members.fetch().catch((err) => console.error(`Couldn't fetch members of ${guild.id}:`, err.message));
    const holders = [...(guild.roles.cache.get(roleId)?.members.keys() ?? [])];
    if (holders.length) await syncActiveRosterRole(guildId, guild, holders);
  }
}

/** Posts the "starting soon" ping in a run's private channel, once. roleId null means @here. */
async function sendRolePing(run, roleId) {
  const channel = await client.channels.fetch(run.privateChannelId);
  let mention = roleId ? `<@&${roleId}>` : '@here';
  let allowedMentions = roleId ? { roles: [roleId] } : { parse: ['everyone'] };

  // Hands the active roster role to this run's active roster first, then pings the role. Anyone on
  // the roster who still doesn't hold it (a client, who never gets the role on its own, or a role
  // that couldn't be assigned) is mentioned directly so nobody is missed.
  const activeRoleId = ACTIVE_ROSTER_ROLE[run.guildId];
  if (activeRoleId) {
    const guild = await client.guilds.fetch(run.guildId).catch(() => null);
    const { result } = render(run);
    const activeIds = ROLES.map((r) => result.slots[r]?.userId).filter(isUserId);
    if (guild && activeIds.length) {
      await syncActiveRosterRole(run.guildId, guild, activeIds);
      const direct = [];
      for (const id of activeIds) {
        const member = await guild.members.fetch(id).catch(() => null);
        if (!member?.roles.cache.has(activeRoleId)) direct.push(id);
      }
      mention = [`<@&${activeRoleId}>`, ...direct.map((id) => `<@${id}>`)].join(' ');
      allowedMentions = { roles: [activeRoleId], users: direct };
    } else {
      // Nobody real on the roster to hand the role to, so there's nobody for the role ping to reach.
      mention = '@here';
      allowedMentions = { parse: ['everyone'] };
    }
  }

  await channel.send({
    content: `${mention} Run is starting <t:${run.startsAt}:R>! PF will be up shortly.\n` +
      'Default **PF Password** should be __***8008***__.',
    allowedMentions,
  });
}

/**
 * Posts the completion message in the run's private channel, never anywhere else. It tags the
 * clearee(s) when they're matched server members; if none of them could be matched (a plain name),
 * it tags the server's Client role instead (CLIENT_ROLE in config.js), and nobody if there isn't one.
 * `deleteAt` is the unix-seconds timestamp the channel gets deleted at, shown as a live countdown.
 */
async function sendCompletionAnnouncement(run, deleteAt) {
  try {
    const channel = await fetchPrivateChannel(run);
    if (!channel) return;
    const clearees = [...new Set([run.cleareeId, ...(run.extraClearees ?? []).map((e) => e.id)].filter(isUserId))];
    const clientRoleId = CLIENT_ROLE[run.guildId];
    const tagIds = clearees.map((id) => `<@${id}>`);
    if (!clearees.length && clientRoleId) tagIds.push(`<@&${clientRoleId}>`);
    const tags = tagIds.length ? `${tagIds.join(' ')} ` : '';
    await channel.send({
      content: `${tags}Congrats! This run has been completed. This channel will be deleted ` +
        `<t:${deleteAt}:R>. Please grab any screenshots you'd like, and good luck in future endeavors!`,
      allowedMentions: { users: clearees, roles: !clearees.length && clientRoleId ? [clientRoleId] : [] },
    });
  } catch (err) {
    console.error(`Couldn't post the completion message for run ${run.runId}:`, err.message);
  }
}

const DAY_BEFORE_DM_MAX_MS = 24 * 60 * 60 * 1000;
const DAY_BEFORE_DM_MIN_MS = 60 * 60 * 1000;

/**
 * About a day before a run starts, DMs everyone holding an active roster slot (not waitlist/bench) to
 * tell them when it is. Skipped for servers or people who turned it off and for plain-text names. Each
 * person is only told once per run (reset if the run is rescheduled). Anyone placed after the 24-hour
 * mark is told on the next sweep, but nothing goes out in the last hour, where the 30-minute ping and
 * DM reminders already cover it. Never throws.
 */
async function sendDayBeforeDms(messageId, run, msUntilStart) {
  if (msUntilStart > DAY_BEFORE_DM_MAX_MS || msUntilStart < DAY_BEFORE_DM_MIN_MS) return;
  if (!guildSignupDmEnabled(run.guildId)) return;

  const { result } = render(run);
  const active = ROLES.map((r) => result.slots[r]?.userId).filter(isUserId);
  for (const userId of active) {
    if (run.signupDmSent?.includes(userId) || !userWantsSignupDm(userId)) continue;

    // Marked first so a failed DM (closed DMs) isn't retried every minute.
    run.signupDmSent = [...(run.signupDmSent ?? []), userId];
    setRun(messageId, run);
    try {
      const user = await client.users.fetch(userId);
      const link = run.privateChannelId ? `\nChannel: <#${run.privateChannelId}>` : '';
      await user.send(
        `📅 Heads up: you're on the roster for **${runName(run)}**, scheduled for ` +
        `<t:${run.startsAt}:F> (<t:${run.startsAt}:R>).${link}\n` +
        '-# Turn these off any time with `/signupdm`.',
      );
    } catch (err) {
      console.error(`Couldn't send the day-before DM to ${userId} for run ${run.runId}:`, err.message);
    }
  }
}

/** DMs one user a reminder for a run they're signed up for. */
async function sendDmReminder(run, userId, minutes) {
  const user = await client.users.fetch(userId);
  const link = run.privateChannelId ? `\nChannel: <#${run.privateChannelId}>` : '';
  await user.send(
    `⏰ Reminder: **${runName(run)}** starts <t:${run.startsAt}:R> on <t:${run.startsAt}:F> (${reminderLabel(minutes)}).${link}`,
  );
}

/**
 * DMs the run's creator, plus anyone holding the role assigned for this server (/startprompt
 * role), when the scheduled time arrives — prompting them to mark it completed/failed or
 * reschedule it. Everyone is deduped first, so holding both never means two DMs. Same
 * manage:complete/fail/reschedule buttons /managerun uses, so clicking them is gated the same way
 * (commandRoles, an admin, or an /access grant) — Reschedule just opens that same modal and
 * doesn't change anything until it's submitted.
 */
async function sendStartPrompt(run, messageId) {
  const prompt = `**${runName(run)}** was scheduled to start <t:${run.startsAt}:R>. ` +
    'Mark it completed or failed, or reschedule it:';

  const userIds = new Set();
  if (isUserId(run.creatorId)) userIds.add(run.creatorId);

  const roleId = getStartPromptSettings(run.guildId).roleId;
  if (roleId) {
    const guild = await client.guilds.fetch(run.guildId).catch(() => null);
    // Requires the privileged Server Members intent (enabled below and in the Developer Portal);
    // the role's member cache isn't populated without it.
    if (guild) await guild.members.fetch().catch((err) => console.error(`Couldn't fetch members of ${guild.id}:`, err.message));
    const role = guild?.roles.cache.get(roleId);
    for (const member of role?.members.values() ?? []) userIds.add(member.id);
  }

  for (const userId of userIds) {
    const user = await client.users.fetch(userId).catch(() => null);
    if (!user) continue;
    await user.send({ content: prompt, components: startPromptButtons(messageId) })
      .catch((err) => console.error(`Couldn't DM the start prompt to ${userId}:`, err.message));
  }
}

/** Whether a server has the run-starting DM on: the /startprompt override, else the code default. */
function isStartPromptEnabled(guildId) {
  const override = getStartPromptSettings(guildId).enabled;
  return override ?? Boolean(START_PROMPT_ENABLED[guildId]);
}

/** Whether this role (not a specific member) passes commandRoles or an /access grant for `command`. */
function hasRoleCommandAccess(guildId, roleId, command) {
  if (SERVER_RULES[guildId]?.commandRoles?.includes(roleId)) return true;
  return getGrants(guildId, command).roles.includes(roleId);
}

// Role ping and DM reminders for runs starting soon. Runs every minute alongside sweepChannels,
// re-using the same timer instead of one per run, and tracks what's already been sent on the run
// itself so a restart never sends a duplicate.
async function sweepReminders() {
  const now = Date.now();
  await cleanupActiveRosterRole()
    .catch((err) => console.error('Couldn\'t clean up the active roster role:', err.message));
  for (const [messageId, run] of allRuns()) {
    // Runs independently of status/timing, so access lost by hand is caught even on closed runs.
    if (run.privateChannelId) {
      await syncChannelAccess(run)
        .catch((err) => console.error(`Couldn't sync channel access for run ${run.runId}:`, err.message));
      await ensureRosterCopy(messageId, run)
        .catch((err) => console.error(`Couldn't ensure the roster copy for run ${run.runId}:`, err.message));
    }

    if (run.status !== 'open' || !run.startsAt) continue;
    const msUntilStart = run.startsAt * 1000 - now;

    // The role is only held during the run's window, so this adds it when the window opens and takes
    // it away once it closes. Anything left over elsewhere is handled by cleanupActiveRosterRole.
    const pingWindow = RUN_START_PING[run.guildId] ?? DEFAULT_RUN_START_PING;
    const windowStartMs = run.startsAt * 1000 - pingWindow.minutesBefore * 60 * 1000;
    const windowEndMs = run.startsAt * 1000 + (ACTIVE_ROLE_REMOVE_AFTER_START_MIN + 5) * 60 * 1000;
    if (ACTIVE_ROSTER_ROLE[run.guildId] && now >= windowStartMs && now <= windowEndMs) {
      const guild = await client.guilds.fetch(run.guildId).catch(() => null);
      if (guild) await syncActiveRosterRole(run.guildId, guild, run.signups.map((s) => s.userId));
    }

    if (msUntilStart <= 0) {
      if (isStartPromptEnabled(run.guildId) && !run.startPromptSent) {
        run.startPromptSent = true;
        setRun(messageId, run);
        await sendStartPrompt(run, messageId)
          .catch((err) => console.error(`Couldn't send the start prompt for run ${run.runId}:`, err.message));
      }
      continue;
    }

    await sendDayBeforeDms(messageId, run, msUntilStart);

    const rolePing = RUN_START_PING[run.guildId] ?? DEFAULT_RUN_START_PING;
    if (run.privateChannelId && !run.rolePingSent &&
        msUntilStart <= rolePing.minutesBefore * 60 * 1000) {
      run.rolePingSent = true;
      setRun(messageId, run);
      await withLock(messageId, async () => {
        const current = getRun(messageId) ?? run;
        await linkPlaceholderClearees(messageId, current)
          .catch((err) => console.error(`Couldn't link clearees for run ${current.runId}:`, err.message));
        await sendRolePing(current, rolePing.roleId);
      }).catch((err) => console.error(`Couldn't send the start ping for run ${run.runId}:`, err.message));
    }

    for (const signup of run.signups) {
      const minutes = getReminderMinutes(signup.userId);
      if (!minutes.length || !isActiveRosterMember(run, signup.userId)) continue;
      const sent = run.dmRemindersSent?.[signup.userId] ?? [];
      const due = minutes.filter((m) => !sent.includes(m) && msUntilStart <= m * 60 * 1000);
      if (!due.length) continue;

      run.dmRemindersSent = { ...run.dmRemindersSent, [signup.userId]: [...sent, ...due] };
      setRun(messageId, run);
      for (const m of due) {
        await sendDmReminder(run, signup.userId, m)
          .catch((err) => console.error(`Couldn't DM a reminder to ${signup.userId} for run ${run.runId}:`, err.message));
      }
    }
  }
}

// Delete private channels whose 3-hour countdown has run out. Runs every minute, so pending
// deletions still happen after a restart.
async function sweepChannels() {
  const now = Date.now();
  for (const [messageId, pending] of allRuns()) {
    if (!pending.channelDeleteAt || pending.channelDeleteAt > now) continue;
    await withLock(messageId, async () => {
      const run = getRun(messageId);
      if (!run?.channelDeleteAt || run.channelDeleteAt > Date.now()) return;
      let channel = null;
      try {
        channel = await client.channels.fetch(run.privateChannelId);
      } catch (err) {
        // 10003 = channel already gone, 50001 = bot no longer has access (e.g. removed from the server).
        if (![10003, 50001].includes(err.code)) throw err;
      }
      if (channel) await channel.delete(`Merc run ${run.runId} completed`);
      deleteRun(messageId);
      console.log(`Deleted the private channel for completed run ${run.runId} and forgot the run.`);
    }).catch((err) => console.error(`Couldn't delete the channel for run ${pending.runId}:`, err.message));
  }
}

/** Forget a run whose private channel was deleted (by the bot, by hand, or while the bot was offline). */
function forgetRunForChannel(channelId) {
  for (const [messageId, run] of allRuns()) {
    if (run.privateChannelId !== channelId) continue;
    withLock(messageId, async () => {
      deleteRun(messageId);
      console.log(`The private channel for run ${run.runId} was deleted, so the run was forgotten.`);
    }).catch((err) => console.error(`Couldn't forget run ${run.runId}:`, err.message));
  }
}

// On startup: forget completed runs without a channel, and runs whose channel is already gone.
async function pruneRuns() {
  for (const [messageId, run] of allRuns()) {
    if (!run.privateChannelId) {
      if (run.status === 'completed') deleteRun(messageId);
      continue;
    }
    try {
      await client.channels.fetch(run.privateChannelId);
    } catch (err) {
      if (err.code === 10003) forgetRunForChannel(run.privateChannelId); // Unknown Channel
    }
  }
}

// ---------------------------------------------------------------------------
// Slash command handlers
// ---------------------------------------------------------------------------
/**
 * Validate typed jobs for a role. Returns { jobs } or { error }. `anyDps` lets M1/M2 take any DPS job
 * (melee, ranged or caster); it's for staff (/createrun, /privaterun, run managers), not self-requests.
 */
function checkJobInput(role, input, option, required, anyDps = false) {
  const { jobs, invalid } = parseJobInput(role, input, { anyDps });
  const pool = (['M1', 'M2'].includes(role) && !anyDps ? MELEE_JOBS : ROLE_JOBS[role]).join('/');
  if (invalid.length) {
    return { error: `Not a ${role} job in **${option}**: **${escapeMarkdown(invalid.join(', '))}**. ` +
      `Pick from ${pool}.` };
  }
  if (required && !jobs.length) {
    return { error: `The **${option}** option is required for ${role}. Pick from ${pool}.` };
  }
  return { jobs };
}

/** The clearee as a server member if the text matches one, otherwise just the typed name. */
async function resolveClearee(guild, input, fallbackKey) {
  const member = await findClearee(guild, input);
  const name = member
    ? escapeMarkdown(member.displayName)
    : escapeMarkdown(noMassPing(input.trim().replace(/^@/, ''))) || 'clearee';
  return { member, name, key: member?.id ?? fallbackKey };
}

const cleareeLabel = (name, jobs, role) => `${name} ` + (jobs.length ? `(${jobs.join('/')}) - ${role}` : role);

/**
 * The run with its header's clearee section rebuilt from the current roster, so a clearee's role and
 * jobs in the post's first line follow edits made to their sign-up (Manage Signup or Edit roster).
 * Only runs made by /createrun and /privaterun know their clearees; anything else comes back unchanged,
 * as does a clearee who's no longer on the roster.
 */
function withCleareeHeader(run, signups) {
  if (!run.cleareeName || !run.header) return run;
  const suffix = run.header.match(/ @ <t:-?\d+.*$/s)?.[0];
  if (!suffix) return run;

  const entry = (key, id, name, pinged) => {
    const signup = signups.find((s) => s.userId === key);
    if (!signup) return null;
    const shown = pinged && id ? `<@${id}>` : name;
    const role = signup.mode === 'bench' ? 'BENCH' : signup.roles.join('/');
    return cleareeLabel(shown, signup.jobs ?? [], role);
  };
  const main = entry(run.cleareeKey ?? run.cleareeId, run.cleareeId, run.cleareeName, run.cleareePinged);
  if (!main) return run;
  const extras = (run.extraClearees ?? []).map((e) => entry(e.key, e.id, e.name, e.pinged));
  // An extra who was removed keeps their old text rather than guessing, so only rebuild when all are present.
  if (extras.some((e) => e === null)) return run;

  return { ...run, header: `${run.title} for ${[main, ...extras].join(' & ')}${suffix}` };
}

// ---------------------------------------------------------------------------
// Extra clearees (shared by /createrun and /request)
// ---------------------------------------------------------------------------
// Each extra clearee is its own small form: pick them from the server's member list (or type a name
// for someone who isn't in the server), then their role and job(s). Forms are chained with a button,
// since a modal can only be opened in response to an interaction. Progress is held here under a token
// carried in the customIds, and dropped if the person never finishes.
const pendingExtras = new Map();
const PENDING_EXTRAS_TTL_MS = 10 * 60 * 1000;
const MAX_REQUEST_EXTRAS = 3;

/**
 * @param {{ kind: 'createrun'|'request', ctx?: object, req?: object, mainRole: string,
 *   extras: { name: string, role: string, jobs: string[] }[], total: number, flexible: boolean }} state
 *   `flexible`: the person can stop early with a Done button (/request); otherwise the form repeats
 *   until `total` extras are filled in (/createrun, where the count was chosen up front).
 */
function stashExtras(state) {
  const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  pendingExtras.set(token, state);
  setTimeout(() => pendingExtras.delete(token), PENDING_EXTRAS_TTL_MS).unref?.();
  return token;
}

function extraClearModal(token, index, total, prio = false) {
  if (prio) {
    // Prio mercs must be real server members (they hold a normal merc slot), so there's no typed-name box.
    return new ModalBuilder()
      .setCustomId(`xc:submit:${token}`)
      .setTitle(`Prio merc ${index}${total ? ` of ${total}` : ''}`)
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Pick the merc from the server list')
          .setUserSelectMenuComponent(
            new UserSelectMenuBuilder()
              .setCustomId('user')
              .setPlaceholder('Search for a member')
              .setRequired(true)
              .setMinValues(1)
              .setMaxValues(1),
          ),
        new LabelBuilder()
          .setLabel('Role and job(s)')
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('rolejob')
              .setStyle(TextInputStyle.Short)
              .setPlaceholder('e.g. H1, WHM')
              .setRequired(true)
              .setMaxLength(100),
          ),
      );
  }
  return new ModalBuilder()
    .setCustomId(`xc:submit:${token}`)
    .setTitle(`Extra clearee ${index}${total ? ` of ${total}` : ''}`)
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Pick from the server list')
        .setUserSelectMenuComponent(
          new UserSelectMenuBuilder()
            .setCustomId('user')
            .setPlaceholder('Search for a member')
            .setRequired(false)
            .setMinValues(0)
            .setMaxValues(1),
        ),
      new LabelBuilder()
        .setLabel('Or type a name (not in the server)')
        .setTextInputComponent(
          new TextInputBuilder().setCustomId('name').setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(100),
        ),
      new LabelBuilder()
        .setLabel('Role and job(s)')
        .setTextInputComponent(
          new TextInputBuilder()
            .setCustomId('rolejob')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('e.g. H1, WHM')
            .setRequired(true)
            .setMaxLength(100),
        ),
    );
}

/** Parses "H1, WHM" into a role and its jobs, rejecting roles already taken. Returns { role, jobs } or { error }. */
function parseRoleJob(text, usedRoles, anyDps = false) {
  const [roleRaw, ...jobTokens] = text.trim().split(/[\s,/]+/).filter(Boolean);
  const role = roleRaw?.toUpperCase();
  if (!ROLES.includes(role)) {
    return { error: `Start with a role (${ROLES.join('/')}) then their job(s), e.g. "H1, WHM".` };
  }
  if (usedRoles.has(role)) return { error: `Two people can't both have the **${role}** slot.` };
  const check = checkJobInput(role, jobTokens.join('/'), 'job', missingJobs([role], [], { anyDps }).length > 0, anyDps);
  if (check.error) return { error: check.error };
  return { role, jobs: check.jobs };
}

/** Validates one extra-clearee form. Returns { extra } or { error }. */
function readExtraClearee(interaction, usedRoles, anyDps = false) {
  const picked = interaction.fields.getSelectedUsers('user')?.first();
  if (picked?.bot) return { error: "Bots can't be clearees." };
  // A picked member is stored as a mention, which resolves straight to that member (no name matching).
  const name = picked ? `<@${picked.id}>` : noMassPing(interaction.fields.getTextInputValue('name').trim());
  if (!name) return { error: 'Pick a member from the list, or type a name.' };

  const parsed = parseRoleJob(interaction.fields.getTextInputValue('rolejob'), usedRoles, anyDps);
  if (parsed.error) return { error: parsed.error };
  return { extra: { name, role: parsed.role, jobs: parsed.jobs } };
}

/** Validates one prio-merc form: a server member holding an allowed role, plus their role/job. */
async function readPrioMerc(interaction, usedRoles, usedIds) {
  const picked = interaction.fields.getSelectedUsers('user')?.first();
  if (!picked) return { error: 'Pick a member from the list.' };
  if (picked.bot) return { error: "Bots can't hold a slot." };
  if (usedIds.has(picked.id)) return { error: `<@${picked.id}> is already in this run.` };

  const member = await interaction.guild.members.fetch(picked.id).catch(() => null);
  if (!member) return { error: `<@${picked.id}> isn't in this server.` };
  const allowed = getPrioRoles(interaction.guildId);
  if (allowed.length && !allowed.some((id) => member.roles.cache.has(id))) {
    return { error: `<@${picked.id}> needs one of these roles for a prio slot: ${allowed.map((id) => `<@&${id}>`).join(', ')}.` };
  }

  const parsed = parseRoleJob(interaction.fields.getTextInputValue('rolejob'), usedRoles, true);
  if (parsed.error) return { error: parsed.error };
  return { prio: { id: picked.id, role: parsed.role, jobs: parsed.jobs } };
}

const extraLine = (e) => `${e.name} - ${e.role}${e.jobs.length ? ` (${e.jobs.join('/')})` : ''}`;

function extraPrompt(token, state, content) {
  const prio = state.phase === 'prio';
  const done = prio ? state.prios.length : state.extras.length;
  const total = prio ? state.prioTotal : state.total;
  const row = new ActionRowBuilder();
  if (done < total) {
    row.addComponents(new ButtonBuilder().setCustomId(`xc:next:${token}`)
      .setLabel(`Add ${prio ? 'prio merc' : 'extra clearee'} ${done + 1}`).setStyle(ButtonStyle.Primary));
  }
  if (state.flexible && !prio && state.extras.length > 0) {
    row.addComponents(new ButtonBuilder().setCustomId(`xc:done:${token}`).setLabel('Done').setStyle(ButtonStyle.Success));
  }
  return { content, components: row.components.length ? [row] : [], allowedMentions: { parse: [] } };
}

async function handleExtraSubmit(interaction, token) {
  const state = pendingExtras.get(token);
  const respond = (payload) => (interaction.isFromMessage()
    ? interaction.update(payload)
    : interaction.reply({ ...payload, flags: MessageFlags.Ephemeral }));
  if (!state) return respond({ content: 'That took too long. Start again.', components: [] });

  const retry = (error) => respond({
    // Same button reopens the same form, so a typo doesn't lose the people already entered.
    content: `⚠️ ${error}`,
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`xc:next:${token}`).setLabel('Try again').setStyle(ButtonStyle.Primary),
    )],
    allowedMentions: { parse: [] },
  });

  if (state.phase === 'prio') {
    const usedRoles = new Set([state.mainRole, ...state.extras.map((e) => e.role), ...state.prios.map((p) => p.role)]);
    const usedIds = new Set(state.prios.map((p) => p.id));
    const read = await readPrioMerc(interaction, usedRoles, usedIds);
    if (read.error) return retry(read.error);

    state.prios.push(read.prio);
    if (state.prios.length >= state.prioTotal) return finishExtras(interaction, token, state, interaction.isFromMessage());
    return respond(extraPrompt(token, state,
      `✅ Saved prio merc ${state.prios.length}: <@${read.prio.id}> - ${read.prio.role}.`));
  }

  const used = new Set([state.mainRole, ...state.extras.map((e) => e.role)]);
  // /createrun is already staff-only; a /request can also come from a regular member, who gets melee jobs only in M1/M2.
  const read = readExtraClearee(interaction, used, state.kind === 'createrun' || isRunStaff(interaction));
  if (read.error) return retry(read.error);

  state.extras.push(read.extra);
  if (state.extras.length >= state.total) {
    // All extra clearees are in; the prio mercs (if any were asked for) come next.
    if (state.prioTotal > 0) {
      state.phase = 'prio';
      return respond(extraPrompt(token, state, `✅ Saved extra clearee ${state.extras.length}: ${extraLine(read.extra)}.\n` +
        `Now add the prio mercs (${state.prioTotal}).`));
    }
    return finishExtras(interaction, token, state, interaction.isFromMessage());
  }
  return respond(extraPrompt(token, state, `✅ Saved extra clearee ${state.extras.length}: ${extraLine(read.extra)}.`));
}

async function handleExtraButton(interaction, action, token) {
  const state = pendingExtras.get(token);
  if (!state) return interaction.update({ content: 'That took too long. Start again.', components: [] });
  if (action === 'next') {
    if (state.phase === 'prio') {
      return interaction.showModal(extraClearModal(token, state.prios.length + 1, state.prioTotal, true));
    }
    return interaction.showModal(extraClearModal(token, state.extras.length + 1, state.flexible ? null : state.total));
  }
  if (action === 'done') return finishExtras(interaction, token, state, true);
  return undefined;
}

/** All extra clearees are in: hand over to the command that started this. */
async function finishExtras(interaction, token, state, fromMessage) {
  pendingExtras.delete(token);
  if (state.kind === 'request') {
    const message = await submitRequest(state.req, state.extras);
    return fromMessage
      ? interaction.update({ content: message, components: [] })
      : interaction.reply(ephemeral(message));
  }

  if (fromMessage) {
    await interaction.deferUpdate();
    await interaction.editReply({ content: 'Creating the run…', components: [] });
  } else {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  return finishCreateRun(interaction, state.ctx, state.extras, state.prios ?? []);
}

async function handleCreateRun(interaction, { test = false, noPing = false, requiredChannelId = null } = {}) {
  const amount = noMassPing(interaction.options.getString('amount', true));
  const text = noMassPing(interaction.options.getString('merc_run_type', true));
  const timeInput = interaction.options.getString('time', true);
  const cleareeInput = interaction.options.getString('clearee', true);
  const role = interaction.options.getString('role', true);
  const jobInput = interaction.options.getString('job', true);
  const noteInput = interaction.options.getString('notes')?.trim();
  const note = noteInput ? noMassPing(noteInput) : null;
  const tzInput = interaction.options.getString('timezone');
  const extraCount = interaction.options.getInteger('extra_clearees') ?? 0;
  const prioCount = interaction.options.getInteger('prio') ?? 0;

  if (!interaction.inGuild()) {
    return interaction.reply(ephemeral('This command only works in a server.'));
  }
  if (requiredChannelId && interaction.channelId !== requiredChannelId) {
    return interaction.reply(ephemeral(`This command can only be used in <#${requiredChannelId}>.`));
  }

  const main = checkJobInput(role, jobInput, 'job', true, true);
  if (main.error) return interaction.reply(ephemeral(main.error));
  const { jobs } = main;

  const me = interaction.guild.members.me ?? (await interaction.guild.members.fetchMe());
  if (!me.permissions.has([PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageRoles])) {
    return interaction.reply(ephemeral(
      'I need the **Manage Channels** and **Manage Roles** permissions to create private run channels. ' +
      'Ask a server admin to give them to my role.',
    ));
  }

  let zone = getUserZone(interaction.user.id);
  if (tzInput) {
    zone = resolveZone(tzInput);
    if (!zone) return interaction.reply(ephemeral(`Unknown timezone \`${tzInput}\`. Pick one from the list.`));
    setUserZone(interaction.user.id, zone);
  }

  const parsed = parseTime(timeInput, zone);
  if (parsed.error) return interaction.reply(ephemeral(parsed.error));

  const ctx = { amount, text, cleareeInput, role, jobs, note, parsed, test, noPing, requiredChannelId };

  // A modal must be the interaction's first response, so this can't be deferred first — the heavier
  // work (resolving clearees, creating the channel, posting) happens once the form comes back.
  if (extraCount > 0 || prioCount > 0) {
    const firstPhase = extraCount > 0 ? 'extra' : 'prio';
    const token = stashExtras({
      kind: 'createrun', ctx, mainRole: role, extras: [], prios: [],
      total: extraCount, prioTotal: prioCount, flexible: false, phase: firstPhase,
    });
    return interaction.showModal(firstPhase === 'extra'
      ? extraClearModal(token, 1, extraCount)
      : extraClearModal(token, 1, prioCount, true));
  }

  // Reply privately to the creator. The run itself is sent as a normal message so the ping
  // notifies people (mentions added by editing a message don't).
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  return finishCreateRun(interaction, ctx, []);
}

/**
 * Resolves clearees, creates the private channel and posts the run. `extras` is already-validated
 * `{ name, role, jobs }` entries beyond the main clearee (from the form, or none at all).
 */
async function finishCreateRun(interaction, ctx, extras, prios = []) {
  const { amount, text, cleareeInput, role, jobs, note, parsed, test, noPing, requiredChannelId } = ctx;
  void requiredChannelId; // already checked in handleCreateRun before this runs
  // /privaterun: no public sign-up post. The roster lives only in the run's private channel and is
  // managed through /managerun, and nobody is pinged.
  const privateOnly = noPing;

  const me = interaction.guild.members.me ?? (await interaction.guild.members.fetchMe());
  const postChannel = interaction.channel ?? (await client.channels.fetch(interaction.channelId).catch(() => null));

  // Clearees don't have to be server members. If the text matches one, they get the slot
  // and are added to the private channel; otherwise the text is just shown as their name.
  const runId = newRunId();
  const clearee = await resolveClearee(interaction.guild, cleareeInput, `clearee-${runId}`);
  if (!clearee.member) console.warn(`Run ${runId}: no member matched the clearee input ${JSON.stringify(cleareeInput)}.`);
  const resolvedExtras = [];
  for (const [i, extra] of extras.entries()) {
    const resolved = await resolveClearee(interaction.guild, extra.name, `clearee${i + 2}-${runId}`);
    resolvedExtras.push({ ...extra, ...resolved });
  }

  // Nobody can be the clearee for two different slots.
  const memberIds = [clearee, ...resolvedExtras].map((c) => c.member?.id).filter(Boolean);
  if (prios.some((p) => memberIds.includes(p.id))) {
    return interaction.editReply("A prio merc can't also be a clearee on the same run. Pick someone else.");
  }
  memberIds.push(...prios.map((p) => p.id));
  if (new Set(memberIds).size !== memberIds.length) {
    return interaction.editReply("The same person can't be the clearee for two different slots. Pick someone else.");
  }

  const cleareeMember = clearee.member;
  const cleareeName = clearee.name;
  const cleareeKey = clearee.key;

  // Each clearee is @mentioned (and pinged) if they're a member who can see this channel.
  const pingMain = Boolean(cleareeMember &&
    (privateOnly || postChannel?.permissionsFor(cleareeMember)?.has(PermissionFlagsBits.ViewChannel)));
  const cleareeShown = pingMain ? `<@${cleareeMember.id}>` : cleareeName;

  const extraInfo = resolvedExtras.map((extra) => {
    const pinged = Boolean(extra.member &&
      (privateOnly || postChannel?.permissionsFor(extra.member)?.has(PermissionFlagsBits.ViewChannel)));
    const shown = pinged ? `<@${extra.member.id}>` : extra.name;
    return { ...extra, pinged, shown };
  });

  const who = [cleareeLabel(cleareeShown, jobs, role), ...extraInfo.map((e) => cleareeLabel(e.shown, e.jobs, e.role))]
    .join(' & ');
  const header = `${amount} ${text} for ${who} @ ${startStamp(parsed.ts)}`;
  const ping = noPing ? { text: null, allowedMentions: { parse: [] }, roleId: null } : pingFor(interaction.guildId);
  const run = {
    header,
    ping: ping.text,
    title: `${amount} ${text}`,
    amount,
    text,
    note,
    startsAt: parsed.ts,
    signups: [
      { userId: cleareeKey, mode: 'firm', roles: [role], jobs },
      ...extraInfo.map((e) => ({ userId: e.key, mode: 'firm', roles: [e.role], jobs: e.jobs })),
      // Prio mercs sit right after the clearees, so they hold their slots ahead of anyone who signs up later.
      ...prios.map((p) => ({ userId: p.id, mode: 'firm', roles: [p.role], jobs: p.jobs })),
    ],
    placed: {},
    status: 'open',
    runId,
    showId: test,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    privateChannelId: null,
    channelDeleteAt: null,
    creatorId: interaction.user.id,
    cleareeId: cleareeMember?.id ?? null,
    cleareeKey,
    cleareeName,
    cleareePinged: pingMain,
    extraClearees: extraInfo.map((e) => ({ id: e.member?.id ?? null, key: e.key, name: e.name, pinged: e.pinged })),
    prioIds: prios.map((p) => p.id),
  };

  // /createrun-test: merc-run-<id>. /createrun: amount, text, clearee and day, e.g. 5m-m4s-clear-stephk-sep-28.
  const channelName = test ? `merc-run-${run.runId}` : dayChannelName(run.title, run.cleareeName, parsed.date);
  let privateChannel;
  try {
    privateChannel = await createPrivateChannel(interaction, run, channelName);
  } catch (err) {
    console.error(`Couldn't create the channel for run ${run.runId}:`, err);
    return interaction.editReply(`Couldn't create the private channel for this run: ${err.message}`);
  }
  run.privateChannelId = privateChannel.id;
  if (privateOnly) {
    run.channelId = privateChannel.id;
    run.buttonless = true;
    run.privateOnly = true;
  }

  const rendered = render(run);
  run.placed = rendered.placed;
  let post;
  try {
    const channel = privateOnly ? privateChannel : (postChannel ?? (await client.channels.fetch(interaction.channelId)));
    const pingedUsers = [
      ...(pingMain ? [cleareeMember.id] : []),
      ...extraInfo.filter((e) => e.pinged).map((e) => e.member.id),
      ...prios.map((p) => p.id),
    ];
    post = await channel.send({
      content: rendered.content,
      components: privateOnly ? [] : [runButtons()],
      allowedMentions: privateOnly ? { parse: [] } : { ...ping.allowedMentions, users: pingedUsers },
    });
  } catch (err) {
    console.error(`Couldn't post run ${run.runId}:`, err);
    await privateChannel.delete('Run post failed').catch(() => {});
    return interaction.editReply(
      `Couldn't post the run here: ${err.message}\nI need **View Channel** and **Send Messages** in this channel.`,
    );
  }
  setRun(post.id, run);
  // Confirms everyone who should see the channel actually can, and fixes it right away if not.
  const accessFailed = await syncChannelAccess(run).catch((err) => {
    console.error(`Couldn't verify channel access for run ${run.runId}:`, err.message);
    return [];
  });
  await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));

  // Copy of the run post in the private channel. It's kept in sync whenever the roster changes.
  // Not needed for /privaterun, where the post itself is already in the private channel.
  const copy = privateOnly ? null : await privateChannel.send({
    content: rosterCopyContent(run, rendered.content),
    allowedMentions: { parse: [] },
  }).catch((err) => {
    console.error(`Couldn't post the roster copy for run ${run.runId}:`, err.message);
    return null;
  });
  if (copy) {
    run.rosterCopyId = copy.id;
    setRun(post.id, run);
    await copy.pin('Run roster').catch(() => {}); // needs Manage Messages; fine if it can't
  }

  let done = privateOnly
    ? `Private run created: <#${privateChannel.id}>\nMerc Run ID: **${run.runId}** (manage it with \`/managerun\`)`
    : `Run posted: ${post.url}\nMerc Run ID: **${run.runId}** · Channel: <#${privateChannel.id}>`;
  const pingRole = ping.roleId && interaction.guild.roles.cache.get(ping.roleId);
  const canPing = post.channel.permissionsFor(me)?.has(PermissionFlagsBits.MentionEveryone) ||
    (pingRole && pingRole.mentionable);
  if (!noPing && !canPing) {
    done += `\n⚠️ I don't have **Mention @everyone, @here and All Roles** here, so ${ping.text} didn't notify anyone.`;
  }
  if (!cleareeMember) {
    done += `\nNo server member matched "${cleareeName}", so the clearee is shown by name only and wasn't added to the channel.`;
  } else if (!pingMain) {
    done += `\n${cleareeName} can't see this channel, so they're shown by name instead of pinged. They were still added to the private channel.`;
  }
  for (const e of extraInfo) {
    if (!e.member) {
      done += `\nNo server member matched "${e.name}", so that extra clearee is shown by name only and wasn't added to the channel.`;
    } else if (!e.pinged) {
      done += `\n${e.name} can't see this channel, so they're shown by name instead of pinged. They were still added to the private channel.`;
    }
  }
  if (accessFailed.length) {
    done += `\n⚠️ I couldn't give ${accessFailed.map((id) => `<@${id}>`).join(', ')} access to the private channel ` +
      "(check my Manage Roles / Manage Channels permissions and that I can see the category). I'll keep retrying every minute.";
  }
  if (prios.length) {
    done += `\nPrio slot${prios.length > 1 ? 's' : ''}: ${prios.map((p) => `<@${p.id}> (${p.role})`).join(', ')}.`;
  }
  await interaction.editReply({ content: done, allowedMentions: { parse: [] } });
  await logRun(run,
    `🆕 ${interaction.user} created this ${privateOnly ? 'private run' : 'run'} for ${cleareeName} in ` +
    `<#${privateChannel.id}>${ctx.requestedBy ? ` from <@${ctx.requestedBy}>'s request` : ''}.` +
    (prios.length ? ` Prio: ${prios.map((p) => `<@${p.id}> (${p.role})`).join(', ')}.` : ''));
}

async function handleSetTimezone(interaction) {
  const input = interaction.options.getString('timezone', true);
  const zone = resolveZone(input);
  if (!zone) return interaction.reply(ephemeral(`Unknown timezone \`${input}\`. Pick one from the list.`));
  setUserZone(interaction.user.id, zone);
  const now = DateTime.now().setZone(zone).toFormat("ccc, LLL d 'at' h:mm a");
  return interaction.reply(ephemeral(`Timezone saved as **${zone}** (your time now: ${now}).`));
}

// ---------------------------------------------------------------------------
// /help
// ---------------------------------------------------------------------------
async function handleHelp(interaction) {
  const inGuild = interaction.inGuild();
  const bullets = (commands) => commands.map((c) => `• \`/${c}\` — ${COMMAND_BLURBS[c] ?? ''}`);
  const sections = [];

  // Everyone
  sections.push([
    '**Requesting a run**',
    'Use `/request` to ask for a run: fill in the amount, run type, your role/job, the time and any notes ' +
      '(you can add up to 3 extra clearees). An overseer approves or denies it, and you get a DM either way.',
    'Set your timezone once with `/settimezone` so times show correctly for you.',
  ]);

  // Anyone who can sign up (everyone, in servers that don't restrict it)
  if (!inGuild || hasRuleRole(interaction, 'signupRoles')) {
    const signUp = [
      '**Signing up for a run**',
      'Press **Sign up** on a run post, pick one or more roles in the order you\'d take them (add jobs if asked), ' +
        'then press **Confirm**. Picking several roles makes you a flex: you get the first one that\'s free and move ' +
        'up automatically when a better one opens. Press **Leave** to drop out any time.',
      ...bullets(['myruns', 'signupdm']),
    ];
    if (!inGuild || hasCommandAccess(interaction, 'setpreference', 'preferenceRoles')) {
      signUp.push(...bullets(['setpreference']));
    }
    sections.push(signUp);
  }

  if (!inGuild) {
    sections.push(['Run `/help` in a server to see everything you can do there.']);
  } else {
    // Anyone who can create or manage runs
    const runCommands = ['createrun', 'privaterun', 'adoptrun', 'managerun', 'runs', 'removeadoptedrun']
      .filter((c) => hasCommandAccess(interaction, c));
    if (runCommands.length) {
      const manage = ['**Creating and managing runs**', ...bullets(runCommands)];
      manage.push(...bullets(['approver']));
      if (runCommands.includes('managerun')) {
        manage.push('Give `/managerun` a run\'s Merc Run ID to mark it completed or failed, reschedule it, ' +
          'edit its roster, change its details, or delete it.');
      }
      if (runCommands.includes('createrun')) {
        manage.push('**Run requests:** requests appear in the requests channel with **Approve** and **Deny** ' +
          'buttons. Approving creates the run like `/createrun`. Denying asks for a reason, which is DMed to the requester.');
      }
      sections.push(manage);
    }

    // Admins
    if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      sections.push([
        '**Server admin tools**',
        ...bullets(['access', 'permissionlist', 'startprompt', 'fixrun', 'setlogchannel', 'requestmin', 'signupdmserver', 'priorole', 'errorlog']),
      ]);
    }

    if (interaction.user.id === BOT_OWNER_ID) {
      const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
      sections.push(['**Bot owner**', ...bullets(isAdmin ? ['botupdate'] : ['botupdate', 'errorlog'])]);
    }
  }

  return interaction.reply({
    embeds: [{
      title: 'Merc Scheduling Bot help',
      description: sections.map((s) => s.join('\n')).join('\n\n').slice(0, 4000),
      color: 0x5865f2,
    }],
    flags: MessageFlags.Ephemeral,
  });
}

// ---------------------------------------------------------------------------
// /access and /permissionlist
// ---------------------------------------------------------------------------
const requireAdmin = async (interaction, command) => {
  if (!interaction.inGuild()) {
    await interaction.reply(ephemeral('This command only works in a server.'));
    return false;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply(ephemeral(`Only server administrators can use \`/${command}\`.`));
    return false;
  }
  return true;
};

/** Commands a role gets just from the server's built-in rules in config.js (not from /access). */
function builtInCommandsForRole(guildId, roleId) {
  const rules = SERVER_RULES[guildId] ?? {};
  const commands = new Set();
  if (rules.commandRoles?.includes(roleId)) {
    for (const c of RESTRICTED_COMMANDS.filter((x) => x !== 'createrun-test')) commands.add(c);
  }
  if (rules.preferenceRoles?.includes(roleId)) commands.add('setpreference');
  return commands;
}

/** The picker for one role or member: every grantable command, ticked where they already have it. */
function accessPanel(guildId, kind, id) {
  const grants = getGuildGrants(guildId);
  const has = (c) => (kind === 'role' ? grants[c]?.roles : grants[c]?.users)?.includes(id);
  const builtIn = kind === 'role' ? builtInCommandsForRole(guildId, id) : new Set();
  const options = GRANTABLE_COMMANDS.map((c) => ({
    label: `/${c}`,
    value: c,
    description: (builtIn.has(c) ? 'Already allowed by the server rules. ' : '') + (COMMAND_BLURBS[c] ?? ''),
    default: Boolean(has(c)),
  })).map((o) => ({ ...o, description: o.description.slice(0, 100) }));

  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`access:${kind}:${id}`)
      .setPlaceholder('Pick the commands they can use')
      .setMinValues(0)
      .setMaxValues(options.length)
      .addOptions(options),
  );
}

async function handleAccess(interaction) {
  if (!(await requireAdmin(interaction, 'access'))) return undefined;

  const role = interaction.options.getRole('role');
  const member = interaction.options.getUser('member');
  if (!role && !member) return interaction.reply(ephemeral('Pick a **role** or a **member** to set access for.'));
  if (role && member) return interaction.reply(ephemeral('Pick only one: a **role** or a **member**, not both.'));

  const kind = role ? 'role' : 'user';
  const id = role ? role.id : member.id;
  return interaction.reply({
    content: `Choose the commands ${role ? `<@&${id}>` : `<@${id}>`} can use. Your choice saves right away, ` +
      'and unticking a command removes their access to it.',
    components: [accessPanel(interaction.guildId, kind, id)],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function handleAccessSelect(interaction, kind, id) {
  if (!interaction.inGuild() || !interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.update({ content: 'Only server administrators can change access.', components: [] });
  }

  const chosen = new Set(interaction.values);
  const grants = getGuildGrants(interaction.guildId);
  const added = [];
  const removed = [];
  for (const command of GRANTABLE_COMMANDS) {
    const had = (kind === 'role' ? grants[command]?.roles : grants[command]?.users)?.includes(id) ?? false;
    if (chosen.has(command) && !had) {
      if (kind === 'role') grantRole(interaction.guildId, command, id);
      else grantUser(interaction.guildId, command, id);
      added.push(command);
    } else if (!chosen.has(command) && had) {
      if (kind === 'role') revokeRole(interaction.guildId, command, id);
      else revokeUser(interaction.guildId, command, id);
      removed.push(command);
    }
  }

  const who = kind === 'role' ? `<@&${id}>` : `<@${id}>`;
  const list = (arr) => arr.map((c) => `\`/${c}\``).join(', ');
  const summary = [
    added.length ? `✅ Added: ${list(added)}` : null,
    removed.length ? `➖ Removed: ${list(removed)}` : null,
    !added.length && !removed.length ? 'No changes.' : null,
  ].filter(Boolean).join('\n');
  return interaction.update({
    content: `Access for ${who} updated.\n${summary}`,
    components: [accessPanel(interaction.guildId, kind, id)],
    allowedMentions: { parse: [] },
  });
}

async function handlePermissionList(interaction) {
  if (!(await requireAdmin(interaction, 'permissionlist'))) return undefined;

  const guildId = interaction.guildId;
  const rules = SERVER_RULES[guildId] ?? {};
  const grants = getGuildGrants(guildId);
  const byRole = new Map(); // roleId -> Set of capability labels
  const byUser = new Map();
  const add = (map, id, label) => {
    if (!map.has(id)) map.set(id, new Set());
    map.get(id).add(label);
  };

  for (const roleId of rules.commandRoles ?? []) {
    for (const c of RESTRICTED_COMMANDS.filter((x) => x !== 'createrun-test')) add(byRole, roleId, `/${c}`);
  }
  for (const roleId of rules.preferenceRoles ?? []) add(byRole, roleId, '/setpreference');
  for (const roleId of rules.signupRoles ?? []) add(byRole, roleId, 'sign up for runs');
  for (const [command, g] of Object.entries(grants)) {
    for (const roleId of g.roles ?? []) add(byRole, roleId, `/${command}`);
    for (const userId of g.users ?? []) add(byUser, userId, `/${command}`);
  }

  const describe = (set) => [...set].sort().join(' ');
  const lines = [
    ...[...byRole].map(([roleId, set]) => `<@&${roleId}>: ${describe(set)}`),
    ...[...byUser].map(([userId, set]) => `<@${userId}> (member): ${describe(set)}`),
  ];

  const open = ['/help', '/myruns', '/settimezone', '/request'];
  if (!rules.preferenceRoles?.length) open.push('/setpreference');
  const everyone = `**Everyone:** ${open.join(' ')}${rules.signupRoles?.length ? '' : ', sign up for runs'}`;
  const admins = '**Admins:** every command, always.';

  const description = [
    lines.length ? lines.join('\n') : 'No roles or members have extra access yet.',
    '', everyone, admins,
    '', 'Change someone\'s access with `/access`.',
  ].join('\n').slice(0, 4000);
  return interaction.reply({
    embeds: [{ title: 'Who can use what', description, color: 0x5865f2 }],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

// ---------------------------------------------------------------------------
// /startprompt
// ---------------------------------------------------------------------------
async function handleStartPrompt(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply(ephemeral('Only server administrators can use `/startprompt`.'));
  }

  const sub = interaction.options.getSubcommand();
  if (sub === 'enable') {
    setStartPromptEnabled(interaction.guildId, true);
    return interaction.reply(ephemeral('✅ The run-starting DM is now on for this server.'));
  }
  if (sub === 'disable') {
    setStartPromptEnabled(interaction.guildId, false);
    return interaction.reply(ephemeral('The run-starting DM is now off for this server.'));
  }

  // sub === 'role'
  const role = interaction.options.getRole('role');
  if (!role) {
    setStartPromptRole(interaction.guildId, null);
    return interaction.reply(ephemeral('Cleared. Nobody extra will be DMed for the run-starting prompt anymore.'));
  }

  let note = '';
  if (!hasRoleCommandAccess(interaction.guildId, role.id, 'createrun')) {
    grantRole(interaction.guildId, 'createrun', role.id);
    note = ` I also granted <@&${role.id}> access to \`/createrun\`, since it didn't have it.`;
  }
  setStartPromptRole(interaction.guildId, role.id);
  return interaction.reply({
    content: `✅ Everyone with <@&${role.id}> will also be DMed the run-starting prompt ` +
      `(the creator only gets it once, even if they also have the role).${note}`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

// ---------------------------------------------------------------------------
// /request: run requests that an overseer/admin approves or denies
// ---------------------------------------------------------------------------
function requestModal() {
  const input = (id, label, style, placeholder, required = true, maxLength = 100) =>
    new ActionRowBuilder().addComponents(
      new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style).setPlaceholder(placeholder)
        .setRequired(required).setMaxLength(maxLength),
    );
  return new ModalBuilder()
    .setCustomId('request:submit')
    .setTitle('Request a run')
    .addComponents(
      input('amount', 'Amount', TextInputStyle.Short, 'e.g. 5m', true, 50),
      input('merc_run_type', 'Merc run type', TextInputStyle.Short, 'e.g. M4S clear', true, 300),
      input('role_job', 'Your role and job(s)', TextInputStyle.Short, 'e.g. MT, GNB or M1, NIN/SAM'),
      input('time', 'When (in your timezone)', TextInputStyle.Short, 'e.g. sept 28 @ 4 PM'),
      input('notes', 'Notes (optional)', TextInputStyle.Paragraph, 'e.g. no echo, prog from P4', false, 300),
    );
}

function requestContent(req, statusLine) {
  const jobs = req.jobs.length ? ` (${req.jobs.join('/')})` : '';
  return [
    `📝 **Run request** from <@${req.userId}>`,
    `**Run:** ${req.amount} ${req.text}`,
    `**Role:** ${req.role}${jobs}`,
    ...(req.extras?.length
      ? [`**Extra clearees:** ${req.extras.map((e) => `${e.name} - ${e.role}${e.jobs.length ? ` (${e.jobs.join('/')})` : ''}`).join(', ')}`]
      : []),
    `**When:** <t:${req.ts}:F> (<t:${req.ts}:R>)`,
    ...(req.note ? [`**Note:** ${req.note}`] : []),
    '',
    statusLine,
  ].join('\n');
}

const requestButtons = () => new ActionRowBuilder().addComponents(
  new ButtonBuilder().setCustomId('req:approve').setLabel('Approve').setEmoji('✅').setStyle(ButtonStyle.Success),
  new ButtonBuilder().setCustomId('req:deny').setLabel('Deny').setEmoji('❌').setStyle(ButtonStyle.Danger),
);

async function handleRequest(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));
  if (!REQUEST_CHANNEL[interaction.guildId] || !REQUEST_APPROVED_CHANNEL[interaction.guildId]) {
    return interaction.reply(ephemeral("Run requests aren't set up in this server yet."));
  }
  if (!getUserZone(interaction.user.id)) {
    return interaction.reply(ephemeral('Set your timezone once with `/settimezone` first, then run `/request` again.'));
  }
  return interaction.showModal(requestModal());
}

async function handleRequestSubmit(interaction) {
  const channelId = REQUEST_CHANNEL[interaction.guildId];
  if (!interaction.inGuild() || !channelId) {
    return interaction.reply(ephemeral("Run requests aren't set up in this server yet."));
  }

  const amount = noMassPing(interaction.fields.getTextInputValue('amount').trim());
  const text = noMassPing(interaction.fields.getTextInputValue('merc_run_type').trim());
  const roleJob = interaction.fields.getTextInputValue('role_job').trim().split(/[\s,/]+/).filter(Boolean);
  const timeInput = interaction.fields.getTextInputValue('time');
  const noteInput = interaction.fields.getTextInputValue('notes').trim();

  const minAmount = getMinAmount(interaction.guildId);
  if (minAmount) {
    const value = parseAmount(amount);
    if (value === null) {
      return interaction.reply(ephemeral(
        `Enter the amount as a number like \`5m\`, \`500k\` or \`2.5m\`. The minimum for a request is **${minAmount}**.`));
    }
    if (value < parseAmount(minAmount)) {
      return interaction.reply(ephemeral(`The minimum amount for a run request is **${minAmount}**.`));
    }
  }

  const role = roleJob[0]?.toUpperCase();
  if (!ROLES.includes(role)) {
    return interaction.reply(ephemeral(`Start the role/job field with your role: ${ROLES.join('/')}. e.g. \`MT, GNB\`.`));
  }
  const check = checkJobInput(role, roleJob.slice(1).join('/'), 'role/job', true, isRunStaff(interaction));
  if (check.error) return interaction.reply(ephemeral(check.error));

  const zone = getUserZone(interaction.user.id);
  const parsed = parseTime(timeInput, zone);
  if (parsed.error) return interaction.reply(ephemeral(parsed.error));

  const req = {
    guildId: interaction.guildId,
    userId: interaction.user.id,
    amount,
    text,
    role,
    jobs: check.jobs,
    note: noteInput ? noMassPing(noteInput) : null,
    extras: [],
    ts: parsed.ts,
    zone,
    status: 'pending',
  };
  const token = stashExtras({
    kind: 'request', req, mainRole: role, extras: [], total: MAX_REQUEST_EXTRAS, flexible: true,
  });
  return interaction.reply({
    content: 'Will there be extra clearees on this run? (up to 3)',
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`reqx:yes:${token}`).setLabel('Yes').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`reqx:no:${token}`).setLabel('No').setStyle(ButtonStyle.Secondary),
    )],
    flags: MessageFlags.Ephemeral,
  });
}

async function handleRequestExtrasButton(interaction, action, token) {
  const state = pendingExtras.get(token);
  if (!state) return interaction.update({ content: 'That took too long. Run `/request` again.', components: [] });
  if (action === 'yes') return interaction.showModal(extraClearModal(token, 1, null));
  return finishExtras(interaction, token, state, true);
}

/** Roles that can approve/deny run requests: the server's command roles plus /access grants for /createrun or approverequests. */
function reviewerRoleIds(guildId) {
  return [...new Set([
    ...(SERVER_RULES[guildId]?.commandRoles ?? []),
    ...getGrants(guildId, 'createrun').roles,
    ...getGrants(guildId, 'approverequests').roles,
  ])];
}

/** Posts a finished request in the requests channel. Returns the message to show the requester. */
async function submitRequest(req, extras) {
  const channel = await client.channels.fetch(REQUEST_CHANNEL[req.guildId]).catch(() => null);
  if (!channel) return "I can't reach the requests channel right now. Let an admin know.";

  const full = { ...req, extras };
  const reviewers = reviewerRoleIds(req.guildId);
  const ping = reviewers.length ? `${reviewers.map((id) => `<@&${id}>`).join(' ')} new run request:\n` : '';
  // The ping is only on the first post; once it's approved or denied the message is edited without it.
  const post = await channel.send({
    content: ping + requestContent(full, '⏳ Waiting for an overseer or admin.'),
    components: [requestButtons()],
    allowedMentions: { roles: reviewers },
  }).catch((err) => {
    console.error('Couldn\'t post a run request:', err.message);
    return null;
  });
  if (!post) return "Couldn't submit your request. Let an admin know.";

  setRequest(post.id, full);
  return '✅ Your run request has been submitted.';
}

/** Who can approve/deny run requests: the approverequests permission, or anyone who can use /createrun. */
/**
 * Staff who can put any DPS job in M1/M2: admins and anyone who can use /createrun or /privaterun.
 * (Run managers editing a roster get the same, since that screen is already limited to them.)
 */
function isRunStaff(interaction) {
  return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) ||
    hasCommandAccess(interaction, 'createrun') || hasCommandAccess(interaction, 'privaterun');
}

const canReviewRequests = (interaction) =>
  hasCommandAccess(interaction, 'approverequests') || hasCommandAccess(interaction, 'createrun');

async function handleRequestButton(interaction, action) {
  if (!canReviewRequests(interaction)) {
    return interaction.reply(ephemeral(commandAccessDeniedText(interaction, 'approve or deny run requests')));
  }
  const req = getRequest(interaction.message.id);
  if (!req) return interaction.reply(ephemeral('That request no longer exists.'));
  if (req.status !== 'pending') return interaction.reply(ephemeral(`That request was already ${req.status}.`));

  if (action === 'deny') {
    return interaction.showModal(
      new ModalBuilder()
        .setCustomId(`req:deny-submit:${interaction.message.id}`)
        .setTitle('Deny run request')
        .addComponents(
          new ActionRowBuilder().addComponents(
            new TextInputBuilder()
              .setCustomId('reason')
              .setLabel('Reason for denying')
              .setStyle(TextInputStyle.Paragraph)
              .setRequired(true)
              .setMaxLength(500),
          ),
        ),
    );
  }
  if (action === 'approve') return approveRequest(interaction);
  return undefined;
}

/** Creates the run exactly like /createrun would (post, private channel, roster copy), in the approved-runs channel. */
async function approveRequest(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const requestId = interaction.message.id;

  return withLock(`req:${requestId}`, async () => {
    const req = getRequest(requestId);
    if (!req) return interaction.editReply('That request no longer exists.');
    if (req.status !== 'pending') return interaction.editReply(`That request was already ${req.status}.`);
    if (req.ts * 1000 <= Date.now()) {
      return interaction.editReply('That start time has already passed. Deny the request and ask them to submit a new one.');
    }

    const channel = await client.channels.fetch(REQUEST_APPROVED_CHANNEL[req.guildId]).catch(() => null);
    if (!channel) return interaction.editReply("I can't reach the channel approved runs are posted in.");

    // finishCreateRun only needs these from an interaction, so the approver stands in as the creator
    // and the approved-runs channel as where the command was "used".
    let result = '';
    const asCreate = {
      guild: interaction.guild,
      guildId: interaction.guildId,
      channel,
      channelId: channel.id,
      user: interaction.user,
      client: interaction.client,
      editReply: async (reply) => { result = typeof reply === 'string' ? reply : reply.content; },
    };
    const ctx = {
      amount: req.amount,
      text: req.text,
      cleareeInput: `<@${req.userId}>`,
      role: req.role,
      jobs: req.jobs,
      note: req.note,
      parsed: { ts: req.ts, date: DateTime.fromSeconds(req.ts, { zone: req.zone }) },
      test: false,
      noPing: false,
      requiredChannelId: null,
      requestedBy: req.userId,
    };
    await finishCreateRun(asCreate, ctx, req.extras ?? []);

    const url = result.match(/^Run posted: (\S+)/)?.[1];
    if (!url) return interaction.editReply({ content: `Couldn't approve this request:\n${result}`, allowedMentions: { parse: [] } });

    req.status = 'approved';
    req.decidedAt = Date.now();
    setRequest(requestId, req);
    await interaction.message.edit({
      content: requestContent(req, `✅ Approved by <@${interaction.user.id}>: ${url}`),
      components: [],
      allowedMentions: { parse: [] },
    }).catch((err) => console.error('Couldn\'t update the approved request:', err.message));
    const user = await client.users.fetch(req.userId).catch(() => null);
    await user?.send(`Your run request for **${req.amount} ${req.text}** was approved: ${url}`).catch(() => {});
    return interaction.editReply({ content: result, allowedMentions: { parse: [] } });
  });
}

async function handleRequestDenySubmit(interaction) {
  if (!canReviewRequests(interaction)) {
    return interaction.reply(ephemeral(commandAccessDeniedText(interaction, 'approve or deny run requests')));
  }
  const requestId = interaction.customId.split(':')[2];
  const reason = noMassPing(interaction.fields.getTextInputValue('reason').trim());
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  return withLock(`req:${requestId}`, async () => {
    const req = getRequest(requestId);
    if (!req) return interaction.editReply('That request no longer exists.');
    if (req.status !== 'pending') return interaction.editReply(`That request was already ${req.status}.`);

    req.status = 'denied';
    req.decidedAt = Date.now();
    setRequest(requestId, req);
    await interaction.message?.edit({
      content: requestContent(req, `❌ Denied by <@${interaction.user.id}>\n**Reason:** ${reason}`),
      components: [],
      allowedMentions: { parse: [] },
    }).catch((err) => console.error('Couldn\'t update the denied request:', err.message));

    const user = await client.users.fetch(req.userId).catch(() => null);
    const sent = await user?.send(
      `Your run request for **${req.amount} ${req.text}** was denied.\n**Reason:** ${reason}`,
    ).then(() => true, () => false);
    return interaction.editReply(sent
      ? 'Request denied and the requester was DMed the reason.'
      : "Request denied, but I couldn't DM the requester (their DMs may be closed).");
  });
}

/** /approver: admins and anyone who can use /createrun (e.g. overseers) hand out or take away the approve/deny ability. */
/** /priorole: an admin edits which roles can be given a prio slot when creating a run. */
async function handlePrioRole(interaction) {
  if (!(await requireAdmin(interaction, 'priorole'))) return undefined;

  const guildId = interaction.guildId;
  const action = interaction.options.getString('action', true);
  const role = interaction.options.getRole('role');
  if (action !== 'list' && !role) return interaction.reply(ephemeral('Pick the **role** to add or remove.'));

  if (action === 'add') addPrioRole(guildId, role.id);
  else if (action === 'remove') removePrioRole(guildId, role.id);

  const roles = getPrioRoles(guildId);
  const current = roles.length
    ? `Prio slots can go to members with: ${roles.map((id) => `<@&${id}>`).join(', ')}.`
    : 'No roles are set, so a prio slot can go to **any member** of the server.';
  const lead = action === 'add' ? `✅ Added <@&${role.id}>.\n` : action === 'remove' ? `➖ Removed <@&${role.id}>.\n` : '';
  return interaction.reply({ content: lead + current, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

/** /signupdm: a person turns their own roster DM on or off. */
async function handleSignupDm(interaction) {
  const on = interaction.options.getString('setting', true) === 'on';
  setUserSignupDm(interaction.user.id, on);
  const serverNote = interaction.inGuild() && !guildSignupDmEnabled(interaction.guildId)
    ? '\n(An admin has turned this off for the whole server, so you won\'t get it here either way.)' : '';
  return interaction.reply(ephemeral(on
    ? `✅ You'll get a DM about a day before a run you're on the roster for.${serverNote}`
    : `➖ You won't get roster DMs anymore. Turn them back on any time with \`/signupdm setting:On\`.`));
}

/** /signupdmserver: an admin turns the roster DM on or off for everyone in the server. */
async function handleSignupDmServer(interaction) {
  if (!(await requireAdmin(interaction, 'signupdmserver'))) return undefined;
  const on = interaction.options.getString('setting', true) === 'on';
  setGuildSignupDm(interaction.guildId, on);
  return interaction.reply(ephemeral(on
    ? '✅ Roster DMs are on for this server. People can still turn them off for themselves with `/signupdm`.'
    : '➖ Roster DMs are off for this whole server.'));
}

async function handleApprover(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));
  if (!hasCommandAccess(interaction, 'createrun')) {
    return interaction.reply(ephemeral(commandAccessDeniedText(interaction, 'use `/approver`')));
  }

  const role = interaction.options.getRole('role');
  const member = interaction.options.getUser('member');
  if (!role && !member) return interaction.reply(ephemeral('Pick a **role** or a **member**.'));
  if (role && member) return interaction.reply(ephemeral('Pick only one: a **role** or a **member**, not both.'));

  const allow = interaction.options.getString('action', true) === 'allow';
  const guildId = interaction.guildId;
  if (allow) {
    if (role) grantRole(guildId, 'approverequests', role.id);
    else grantUser(guildId, 'approverequests', member.id);
  } else if (role) {
    revokeRole(guildId, 'approverequests', role.id);
  } else {
    revokeUser(guildId, 'approverequests', member.id);
  }

  const who = role ? `<@&${role.id}>` : `<@${member.id}>`;
  return interaction.reply({
    content: allow
      ? `✅ ${who} can now approve and deny run requests.`
      : `➖ ${who} can no longer approve or deny run requests through this setting. ` +
        'Anyone who can use `/createrun` still can.',
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function handleRequestMin(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply(ephemeral('Only server administrators can use `/requestmin`.'));
  }

  const amount = interaction.options.getString('amount')?.trim();
  if (!amount) {
    setMinAmount(interaction.guildId, null);
    return interaction.reply(ephemeral('Minimum removed. Run requests can be for any amount.'));
  }
  if (parseAmount(amount) === null) {
    return interaction.reply(ephemeral('Enter the minimum as a number like `5m`, `500k` or `2.5m`.'));
  }
  setMinAmount(interaction.guildId, amount);
  return interaction.reply(ephemeral(`✅ Run requests must now be for at least **${amount}**.`));
}

async function handleSetLogChannel(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply(ephemeral('Only server administrators can use `/setlogchannel`.'));
  }

  const channel = interaction.options.getChannel('channel');
  setLogChannel(interaction.guildId, channel?.id ?? null);
  return interaction.reply(ephemeral(channel
    ? `✅ Roster activity (sign-ups, leaves, picks changing) will now be logged in <#${channel.id}>.`
    : 'Logging turned off for this server.'));
}

/**
 * Asks src/launcher.js (the parent process) to check GitHub for an update right now, instead of
 * waiting for its daily check — same update-and-restart logic, just on demand. Locked to
 * BOT_OWNER_ID regardless of server or admin permissions, since it restarts the whole bot for
 * every server at once. Only works when started via `npm start` (src/launcher.js); running
 * src/index.js directly (`npm run start:bot`) has no parent process to ask.
 */
async function handleBotUpdate(interaction) {
  if (interaction.user.id !== BOT_OWNER_ID) {
    return interaction.reply(ephemeral("Only this bot's owner can use `/botupdate`."));
  }
  if (typeof process.send !== 'function') {
    return interaction.reply(ephemeral(
      "I'm not running under the auto-updater (`src/launcher.js`), so there's no update check to trigger here.",
    ));
  }

  // An older launcher (started before this version) never reports back, so waiting would leave the
  // reply "thinking" forever. It still checks and restarts on its own, so just say so.
  if (process.env.LAUNCHER_REPORTS_UPDATES !== '1') {
    process.send({ type: 'check-update', by: interaction.user.tag });
    return interaction.reply(ephemeral(
      '🔄 Checking GitHub now. If there\'s a new version I\'ll restart in a few seconds, otherwise nothing changes.\n' +
      '⚠️ The launcher is still on an older version, so it can\'t report back. Restart the launcher (stop and start ' +
      '`npm start`) once and `/botupdate` will show the full status from then on.',
    ));
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await new Promise((resolve) => {
    const onMessage = (msg) => {
      if (msg?.type !== 'update-result' || msg.id !== interaction.id) return;
      clearTimeout(timer);
      process.off('message', onMessage);
      resolve(msg);
    };
    const timer = setTimeout(() => {
      process.off('message', onMessage);
      resolve(null);
    }, 3 * 60 * 1000);
    process.on('message', onMessage);
    process.send({
      type: 'check-update',
      id: interaction.id,
      by: interaction.user.tag,
      token: interaction.token,
      appId: interaction.applicationId,
    });
  });

  if (!result) return interaction.editReply("The updater didn't answer in time. Check the bot's console.");
  if (result.status === 'none') {
    return interaction.editReply(`✅ No update available. Already on **${result.to}** (${result.branch}). Not restarting.`);
  }
  if (result.status === 'updated') {
    return interaction.editReply(
      `⬇️ Update found: ${result.behind} new commit(s), **${result.from}** → **${result.to}**.\n` +
      `${updateCommitLines(result)}\n🔄 Restarting now. I'll confirm here once I'm back up.`,
    );
  }
  return interaction.editReply(`⚠️ Update check failed, still on the current version:\n${result.error ?? 'Unknown error.'}`);
}

const updateCommitLines = (info) => (info.commits ?? []).map((s) => `• ${s}`).join('\n');

/**
 * Right after a /botupdate-triggered restart: edits the owner's original ephemeral reply to confirm
 * the bot came back up on the new version. The interaction token lasts 15 minutes, so a restart that
 * somehow took longer just can't be confirmed (the note is dropped either way).
 */
async function confirmBotUpdate() {
  let pending;
  try {
    pending = JSON.parse(fs.readFileSync(BOT_UPDATE_FILE, 'utf8'));
  } catch {
    return;
  }
  fs.rmSync(BOT_UPDATE_FILE, { force: true });
  if (!pending.token || !pending.appId) return;

  const content = `✅ Restarted and updated successfully. Now running **${pending.to}** (was **${pending.from}**).\n` +
    updateCommitLines(pending);
  await client.rest.patch(Routes.webhookMessage(pending.appId, pending.token, '@original'), { body: { content } })
    .catch((err) => console.error('Couldn\'t confirm the bot update:', err.message));
}

// Stop looking up a plain-text name against the member list after this many /fixrun runs with no match.
const MAX_MANUAL_ACCESS_ATTEMPTS = 3;

/**
 * For plain-text names picked up from /adoptrun (no @mention), checks whether a real member with a
 * matching name exists. If so, grants them individual access to the private channel and swaps their
 * placeholder sign-up over to their real user ID (so the roster shows an @mention from then on,
 * keeping their place/roles/jobs as-is) — unless they're somehow already signed up under their real
 * ID too, in which case only access is granted. Gives up on an entry (ambiguous name, or nobody
 * matching) after a few attempts instead of searching forever.
 */
async function resolveManualAccess(guild, run) {
  const manualIds = new Set(run.signups.map((s) => s.userId).filter((id) => id.startsWith('manual-')));
  if (!manualIds.size) return { granted: 0, changed: false, rosterChanged: false };

  const attempts = { ...run.manualAccessAttempts };
  let granted = 0;
  let changed = false;
  let rosterChanged = false;

  for (const key of manualIds) {
    if (attempts[key] === 'granted' || (attempts[key] ?? 0) >= MAX_MANUAL_ACCESS_ATTEMPTS) continue;
    const label = run.manualLabels?.[key];
    if (!label) continue;

    const match = await findClearee(guild, label).catch(() => null);
    changed = true;
    if (match && !match.user.bot) {
      await addToPrivateChannel(run, match.id);
      if (!run.signups.some((s) => s.userId === match.id)) {
        for (const s of run.signups) if (s.userId === key) s.userId = match.id;
        if (run.placed[key]) {
          run.placed[match.id] = run.placed[key];
          delete run.placed[key];
        }
        delete run.manualLabels[key];
        rosterChanged = true;
      }
      attempts[key] = 'granted';
      granted++;
    } else {
      attempts[key] = (attempts[key] ?? 0) + 1;
    }
  }

  if (changed) run.manualAccessAttempts = attempts;
  return { granted, changed, rosterChanged };
}

/**
 * Scans every run in this server with a private channel (or just one, if `run_id` is given) and
 * recovers a missing roster copy — never the main run post itself, and never with Sign up/Leave/
 * Manage Signup buttons, since `ensureRosterCopy`/`syncRosterCopy` only ever post into the private
 * channel without components.
 */
async function handleFixRun(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    return interaction.reply(ephemeral('Only server administrators can use `/fixrun`.'));
  }

  const runId = interaction.options.getString('run_id')?.trim();
  let targets;
  if (runId) {
    const found = findRunById(interaction.guildId, runId);
    if (!found) return interaction.reply(ephemeral(`No run found with ID **${runId}** in this server.`));
    if (!found.run.privateChannelId) {
      return interaction.reply(ephemeral(`Run **${runId}** doesn't have a private channel to check.`));
    }
    targets = [[found.messageId, found.run]];
  } else {
    targets = allRuns().filter(([, run]) => run.guildId === interaction.guildId && run.privateChannelId);
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let fixed = 0;
  let failed = 0;
  let grantedAccess = 0;
  let rosterUpdated = 0;
  for (const [messageId, run] of targets) {
    const hadCopy = Boolean(run.rosterCopyId);
    try {
      await ensureRosterCopy(messageId, run);
      if (!hadCopy && run.rosterCopyId) fixed++;
    } catch (err) {
      failed++;
      console.error(`/fixrun couldn't check run ${run.runId}:`, err.message);
    }

    try {
      const { granted, changed, rosterChanged } = await resolveManualAccess(interaction.guild, run);
      grantedAccess += granted;
      if (rosterChanged) {
        const postId = await updatePost(messageId, run);
        setRun(postId ?? messageId, run);
        await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));
        rosterUpdated++;
      } else if (changed) {
        setRun(messageId, run);
      }
    } catch (err) {
      console.error(`/fixrun couldn't resolve plain-text names for run ${run.runId}:`, err.message);
    }
  }

  const parts = [`Checked ${targets.length} run(s) with a private channel.`];
  parts.push(fixed ? `Posted a missing roster copy for ${fixed} of them.` : 'Every roster copy was already there.');
  if (grantedAccess) parts.push(`Granted channel access to ${grantedAccess} member(s) matched from plain-text names.`);
  if (rosterUpdated) parts.push(`Updated ${rosterUpdated} run roster(s) to @mention a matched member instead.`);
  if (failed) parts.push(`${failed} couldn't be checked — see the console for details.`);
  return interaction.editReply(parts.join(' '));
}

function manageSummary(run) {
  const lines = [
    `**Merc Run ID: ${run.runId}**`,
    run.header,
    `Status: **${statusText(run)}**`,
  ];
  if (run.privateChannelId) {
    lines.push(`Channel: <#${run.privateChannelId}>`);
    if (run.channelDeleteAt) {
      lines.push(`The channel will be deleted <t:${Math.floor(run.channelDeleteAt / 1000)}:R>.`);
    }
  } else {
    lines.push('Channel: deleted');
  }
  lines.push('', 'What do you want to do?');
  return lines.join('\n');
}

async function handleManageRun(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));

  const runId = interaction.options.getString('run_id', true).trim();
  const found = findRunById(interaction.guildId, runId);
  if (!found) return interaction.reply(ephemeral(`There's no run with Merc Run ID **${runId}** in this server.`));
  if (!canManage(interaction, found.run)) {
    return interaction.reply(ephemeral(notManagerText(interaction)));
  }

  return interaction.reply({
    content: manageSummary(found.run),
    components: manageButtons(found.messageId, found.run),
    flags: MessageFlags.Ephemeral,
  });
}

// Plain list of runs: full name and private channel link, no post content.
async function handleListRuns(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));

  const runs = allRuns()
    .map(([, run]) => run)
    .filter((run) => run.guildId === interaction.guildId && run.status !== 'completed')
    .sort((a, b) => (a.startsAt ?? 0) - (b.startsAt ?? 0));

  if (!runs.length) return interaction.reply(ephemeral('There are no runs right now.'));

  const lines = runs.map((run) => {
    const channel = run.privateChannelId ? `<#${run.privateChannelId}>` : '_channel deleted_';
    const when = run.startsAt ? ` — <t:${run.startsAt}:F>` : '';
    return `**${runName(run)}**${when} — ${channel}`;
  });
  return interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

// What you're signed up for: your pick, when it starts and a link to its private channel.
// Never shows the Merc Run ID — that's /managerun's business, not something you need day to day.
async function handleMyRuns(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));

  const userId = interaction.user.id;
  const runs = allRuns()
    .map(([, run]) => run)
    .filter((run) => run.guildId === interaction.guildId && run.status !== 'completed' &&
      run.signups.some((s) => s.userId === userId))
    .sort((a, b) => (a.startsAt ?? 0) - (b.startsAt ?? 0));

  if (!runs.length) return interaction.reply(ephemeral("You're not signed up for any runs right now."));

  const lines = runs.map((run) => {
    const mine = run.signups.find((s) => s.userId === userId);
    const channel = run.privateChannelId ? `<#${run.privateChannelId}>` : '_channel deleted_';
    const when = run.startsAt ? ` — <t:${run.startsAt}:F>` : '';
    return `**${runName(run)}**${when} — ${describeSignup(mine)} — ${channel}`;
  });
  return interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}

/**
 * Attaches a Merc Run ID to a run someone posted by hand (not through /createrun), so the bot
 * starts managing it like any other run: DM reminders, the "starting soon"/active-roster role,
 * deleting the private channel on completion, /managerun, all of it. Since the bot can only edit
 * messages it posted itself, it reposts a fresh copy right away and manages that one from then on
 * — the original post is left alone and stops updating. Reuses the same roster parsing already
 * used to recover runs when saved data is lost, so sign-ups, the waitlist and the bench are only
 * picked up if the post used real @mentions, same as the bot's own posts do.
 */
async function handleAdoptRun(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));

  const messageId = interaction.options.getString('message_id', true).trim();
  const privateChannel = interaction.options.getChannel('private_channel', true);
  const timeInput = interaction.options.getString('time')?.trim();

  // Deferred right away: fetching the post, reposting it, granting channel access and syncing the
  // roster copy are all awaited network calls that can easily add up past Discord's 3-second ack window.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const channel = interaction.channel ?? (await client.channels.fetch(interaction.channelId).catch(() => null));
  const post = channel && (await channel.messages.fetch(messageId).catch(() => null));
  if (!post) {
    return interaction.editReply(
      `Couldn't find a message with that ID in this channel. Use \`/adoptrun\` in the same channel as the post.`,
    );
  }

  const parsed = parsePost(post.content);
  const tsMatch = parsed.header.match(/<t:(-?\d+)/);
  let startsAt = tsMatch ? Number(tsMatch[1]) : null;
  if (!startsAt) {
    if (!timeInput) {
      return interaction.editReply("That post doesn't have a Discord timestamp, so fill in the `time` option too.");
    }
    const time = parseTime(timeInput, getUserZone(interaction.user.id));
    if (time.error) return interaction.editReply(time.error);
    startsAt = time.ts;
  }

  const runId = newRunId();
  // No separate public channel for this run — posting Sign up/Leave/Manage Signup buttons there would
  // just duplicate the roster the private channel already shows, so this run is managed entirely
  // through /managerun's Edit roster instead.
  const sameChannel = privateChannel.id === post.channelId;
  const run = {
    header: parsed.header,
    ping: null,
    title: parsed.header,
    startsAt,
    signups: parsed.signups,
    placed: parsed.placed,
    manualLabels: parsed.manualLabels,
    buttonless: sameChannel,
    status: 'open',
    runId,
    showId: false,
    guildId: interaction.guildId,
    channelId: post.channelId,
    privateChannelId: privateChannel.id,
    channelDeleteAt: null,
    creatorId: interaction.user.id,
    cleareeId: null,
    cleareeKey: null,
    cleareeName: null,
    extraClearees: [],
  };

  // The bot can only ever edit messages it posted itself, so it reposts a copy to manage from
  // here on — the original stays as-is and stops updating.
  const rendered = render(run);
  run.placed = rendered.placed;
  let newPost;
  try {
    newPost = await channel.send({
      content: rendered.content,
      components: sameChannel ? [] : [runButtons()],
      allowedMentions: { parse: [] },
    });
  } catch (err) {
    console.error(`Couldn't repost run ${runId} during adoption:`, err);
    return interaction.editReply(`Couldn't post a copy here: ${err.message}`);
  }

  setRun(newPost.id, run);
  await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));
  await logRun(run, `📎 ${interaction.user} adopted an existing run in <#${privateChannel.id}>.`);
  // Buttonless runs have no separate private channel to grant access to (addToPrivateChannel already
  // no-ops for them too, but skipping the loop avoids a pointless fetch per sign-up here).
  if (!sameChannel) {
    for (const userId of channelMembers(run)) await addToPrivateChannel(run, userId);
  }

  // Picks up a roster copy the bot already posted in the private channel (e.g. this run was adopted
  // before roster copies existed), or posts a fresh pinned one — same as /createrun. Skipped when the
  // private channel is the same channel the post itself was just reposted in (buttonless, above) —
  // that repost already is the roster there, so a second copy would just be a duplicate.
  if (!sameChannel) await syncRosterCopy(newPost.id, run, rendered.content);

  const manualCount = Object.keys(parsed.manualLabels).length;
  const signupCount = run.signups.length;
  return interaction.editReply({
    content: `✅ Reposted this run as Merc Run ID **${runId}**: ${newPost.url}\n` +
      `Linked to <#${privateChannel.id}>. ` +
      `${signupCount ? `Picked up ${signupCount} sign-up(s) from the original post. ` :
        'Found no sign-ups in the original post. '}` +
      `${manualCount ? `${manualCount} of them had no @mention, so they're shown by name for now — replace them ` +
        "with a real member any time using `/managerun`'s Edit roster. " : ''}` +
      `${sameChannel ? 'Since the private channel is the same as the post\'s channel, this repost has no Sign up/' +
        "Leave buttons — manage sign-ups entirely with `/managerun`'s Edit roster. " : ''}` +
      `The original post won't update anymore since I can only edit messages I posted myself — feel free to delete it. ` +
      `Use \`/managerun run_id:${runId}\` to manage the new one from here on.`,
    allowedMentions: { parse: [] },
  });
}

/**
 * The reverse of /adoptrun: forgets a run's Merc Run ID and saved roster so the bot stops managing
 * it, without touching the run post, the private channel, its messages, or anyone's access to it.
 */
async function handleRemoveAdoptedRun(interaction) {
  if (!interaction.inGuild()) return interaction.reply(ephemeral('This command only works in a server.'));

  const runId = interaction.options.getString('run_id', true).trim();
  const found = findRunById(interaction.guildId, runId);
  if (!found) return interaction.reply(ephemeral(`No run found with ID **${runId}** in this server.`));
  if (!canManage(interaction, found.run)) return interaction.reply(ephemeral(notManagerText(interaction)));

  return interaction.reply({
    content: `Stop tracking run **${runId}**? This removes its Merc Run ID and saved roster from the bot only — ` +
      "no more /managerun, reminders, or pings for it. The run post, private channel, its messages and everyone's " +
      "access are all left exactly as they are, and can't be recovered by the bot afterward.",
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`rmadopt:yes:${found.messageId}`).setLabel('Yes, stop tracking it')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`rmadopt:cancel:${found.messageId}`).setLabel('Cancel')
          .setStyle(ButtonStyle.Secondary),
      ),
    ],
    flags: MessageFlags.Ephemeral,
  });
}

async function handleRemoveAdoptedRunButton(interaction, action, messageId) {
  if (action === 'cancel') return interaction.update({ content: 'Cancelled.', components: [] });

  const run = getRun(messageId);
  if (!run) return interaction.update({ content: "That run isn't tracked anymore.", components: [] });
  if (!canManage(interaction, run)) return interaction.update({ content: notManagerText(interaction), components: [] });

  deleteRun(messageId);
  // Only strips the active-roster role if no other run grants it; nothing else about the channel changes.
  await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));
  return interaction.update({
    content: `✅ Run **${run.runId}** is no longer tracked. Its post, private channel, messages and everyone's ` +
      'access were left untouched.',
    components: [],
  });
}

// ---------------------------------------------------------------------------
// /managerun actions
// ---------------------------------------------------------------------------

function pingAllowedMentions(ping) {
  if (!ping) return { parse: [] };
  const roleId = ping.match(/<@&(\d+)>/)?.[1];
  return roleId ? { roles: [roleId] } : { parse: ['everyone'] };
}

/**
 * Reposts a rescheduled run in the original channel to re-ping everyone and keep the sign-up roster
 * visible even when newer run posts have buried the old one. The roster itself is unchanged; only the
 * message is re-sent in the same channel and the saved run is moved to the new post ID.
 */
async function repostRescheduledRun(messageId, run) {
  if (!run.channelId || run.buttonless) return messageId;
  const channel = await client.channels.fetch(run.channelId).catch(() => null);
  if (!channel) return null;

  const rendered = render(run);
  run.placed = rendered.placed;
  const content = rendered.content;
  const components = [runButtons(isClosed(run))];
  const oldPost = await channel.messages.fetch(messageId).catch(() => null);
  const fresh = await channel.send({
    content,
    components,
    allowedMentions: pingAllowedMentions(run.ping),
  }).catch((err) => {
    console.error(`Couldn't repost the rescheduled run ${run.runId}:`, err.message);
    return null;
  });

  if (!fresh) return null;
  if (oldPost && oldPost.id !== fresh.id) {
    await oldPost.delete().catch(() => {});
  }

  deleteRun(messageId);
  setRun(fresh.id, run);
  await syncRosterCopy(fresh.id, run, content);
  return fresh.id;
}

/**
 * Re-renders the run post. If it's gone (deleted by hand, or from an old /adoptrun before the bot
 * could only edit its own messages), reposts a fresh copy in the same channel and moves the run
 * under that new message ID so it keeps working. Returns the ID to keep using from here on, or
 * null if even reposting failed (e.g. the channel itself is gone).
 */
async function updatePost(messageId, run) {
  const channel = await client.channels.fetch(run.channelId).catch(() => null);

  const rendered = render(run);
  run.placed = rendered.placed;
  const content = rendered.content;
  // A run adopted into its own "private channel" (no separate public post) never gets Sign up/Leave/
  // Manage Signup buttons there — it's managed entirely through /managerun's Edit roster instead.
  const components = run.buttonless ? [] : [runButtons(isClosed(run))];

  const post = channel && (await channel.messages.fetch(messageId).catch(() => null));
  if (post) {
    await post.edit({ content, components, allowedMentions: { parse: [] } });
    await syncRosterCopy(messageId, run, content);
    return messageId;
  }

  const fresh = channel && (await channel.send({ content, components, allowedMentions: { parse: [] } }).catch((err) => {
    console.error(`Couldn't repost the missing post for run ${run.runId}:`, err.message);
    return null;
  }));
  if (!fresh) {
    // The private channel's roster copy is tracked independently of the main post, so it can still
    // be kept current even when the main post is gone and couldn't be reposted (or its channel is gone too).
    await syncRosterCopy(messageId, run, content);
    return null;
  }

  deleteRun(messageId);
  setRun(fresh.id, run);
  await syncRosterCopy(fresh.id, run, content);
  return fresh.id;
}

/** Deletes the run post itself (used once a run is completed and its roster copy is the record kept). */
async function deleteRunPost(run, postId) {
  try {
    const channel = await client.channels.fetch(run.channelId).catch(() => null);
    const post = channel && (await channel.messages.fetch(postId).catch(() => null));
    if (!post) return false;
    await post.delete();
    return true;
  } catch (err) {
    console.error(`Couldn't delete the run post for run ${run.runId}:`, err.message);
    return false;
  }
}

async function closeRun(interaction, messageId, status) {
  await interaction.deferUpdate();
  return withLock(messageId, async () => {
    const run = getRun(messageId);
    if (!run) return interaction.editReply({ content: 'That run no longer exists.', components: [] });

    run.status = status;
    run.channelDeleteAt = status === 'completed' && run.privateChannelId
      ? Date.now() + CHANNEL_DELETE_DELAY_MS
      : null;
    const postId = await updatePost(messageId, run);
    // A completed run with no channel left to clean up is forgotten right away.
    if (status === 'completed' && !run.privateChannelId) deleteRun(postId ?? messageId);
    else setRun(postId ?? messageId, run);
    // run.status is no longer 'open', so this only strips the role if no other run grants it.
    await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));

    // The private channel only has the roster copy, which updatePost() already refreshed.
    const deleteAt = run.channelDeleteAt ? Math.floor(run.channelDeleteAt / 1000) : null;
    if (deleteAt) await sendCompletionAnnouncement(run, deleteAt);

    // The original Sign up/Leave/Manage Signup post isn't needed anymore once completed — the
    // private channel's roster copy (just refreshed above) is the lasting record from here on.
    // Skipped for buttonless runs, where that post *is* the private channel's only roster message.
    let postDeleted = false;
    if (status === 'completed' && postId && run.privateChannelId && run.privateChannelId !== run.channelId) {
      postDeleted = await deleteRunPost(run, postId);
    }

    let reply;
    if (status === 'completed') {
      reply = `Run **${run.runId}** marked as completed and removed from /managerun.` +
        (deleteAt ? ` Its private channel will be deleted <t:${deleteAt}:R>.` : '') +
        (postDeleted ? ' The original post has been deleted.' : '');
    } else {
      reply = `Run **${run.runId}** marked as failed. Sign-ups are closed until it's rescheduled.`;
    }
    if (!postId) reply += "\n(The run post was deleted and a fresh copy couldn't be posted — only the saved record was updated.)";
    await logRun(run, status === 'completed'
      ? `✅ ${interaction.user} marked it completed.`
      : `⚠️ ${interaction.user} marked it failed.`);
    return interaction.editReply({ content: reply, components: [] });
  });
}

async function deleteWholeRun(interaction, messageId) {
  await interaction.deferUpdate();
  return withLock(messageId, async () => {
    const run = getRun(messageId);
    if (!run) return interaction.editReply({ content: 'That run no longer exists.', components: [] });

    const channel = await client.channels.fetch(run.channelId).catch(() => null);
    const post = channel && (await channel.messages.fetch(messageId).catch(() => null));
    if (post) await post.delete().catch(() => {});
    const privateChannel = await fetchPrivateChannel(run);
    if (privateChannel) await privateChannel.delete(`Merc run ${run.runId} deleted by ${interaction.user.tag}`).catch(() => {});
    deleteRun(messageId);
    // Deleted first, so this only strips the role if no other run grants it.
    await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));

    // If /managerun was used inside the private channel, that channel is gone now, so this can fail.
    await logRun({ ...run, status: 'deleted' }, `🗑️ ${interaction.user} deleted the run.`);
    return interaction.editReply({ content: `Run **${run.runId}** deleted.`, components: [] }).catch(() => {});
  });
}

async function handleManageButton(interaction, action, messageId) {
  const run = getRun(messageId);
  if (!run) return interaction.update({ content: 'That run no longer exists.', components: [] });
  if (!canManage(interaction, run)) {
    return interaction.reply(ephemeral(notManagerText(interaction)));
  }

  switch (action) {
    case 'complete':
      return closeRun(interaction, messageId, 'completed');
    case 'fail':
      return closeRun(interaction, messageId, 'failed');
    case 'reschedule':
      return interaction.showModal(rescheduleModal(messageId, run));
    case 'details':
      return interaction.showModal(detailsModal(messageId, run));
    case 'editform':
      return interaction.showModal(rosterFormModal(messageId, run));
    case 'edit':
      return interaction.update(await editPanel(interaction, messageId, run));
    case 'delete':
      return interaction.update({
        content: `Delete run **${run.runId}**? This removes the run post and its private channel, and can't be undone.`,
        components: [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`manage:delete-yes:${messageId}`).setLabel('Yes, delete it')
              .setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`manage:cancel:${messageId}`).setLabel('Cancel')
              .setStyle(ButtonStyle.Secondary),
          ),
        ],
      });
    case 'delete-yes':
      return deleteWholeRun(interaction, messageId);
    case 'cancel':
      return interaction.update({ content: manageSummary(run), components: manageButtons(messageId, run) });
    default:
      return undefined;
  }
}

async function handleRescheduleSubmit(interaction, messageId) {
  const existing = getRun(messageId);
  if (!existing) return interaction.reply(ephemeral('That run no longer exists.'));
  if (!canManage(interaction, existing)) {
    return interaction.reply(ephemeral(notManagerText(interaction)));
  }

  const input = interaction.fields.getTextInputValue('time');
  const parsed = parseTime(input, getUserZone(interaction.user.id));
  if (parsed.error) return interaction.reply(ephemeral(parsed.error));

  if (interaction.isFromMessage()) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  return withLock(messageId, async () => {
    const run = getRun(messageId);
    if (!run) return interaction.editReply({ content: 'That run no longer exists.', components: [] });

    const stamp = startStamp(parsed.ts);
    run.header = START_STAMP_RE.test(run.header)
      ? run.header.replace(START_STAMP_RE, stamp)
      : `${run.header} ${stamp}`;
    run.startsAt = parsed.ts;
    run.status = 'open';
    run.rescheduled = true;
    run.channelDeleteAt = null;
    run.rolePingSent = false;
    run.signupDmSent = [];
    run.dmRemindersSent = {};
    run.startPromptSent = false;
    const postId = await updatePost(messageId, run);
    const repostId = await repostRescheduledRun(postId ?? messageId, run);
    setRun(repostId ?? postId ?? messageId, run);
    await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));

    if (!showsRunId(run) && run.privateChannelId) renameDayChannel(run, parsed.date);

    let reply = `Run **${run.runId}** rescheduled to <t:${parsed.ts}:F>. Sign-ups are open again.`;
    if (!run.privateChannelId) reply += '\n(Its private channel was already deleted.)';
    if (!repostId && !postId) reply += "\n(The run post was deleted and a fresh copy couldn't be posted — only the saved record was updated.)";
    await logRun(run, `🕒 ${interaction.user} rescheduled it to <t:${parsed.ts}:f>.`);
    return interaction.editReply({ content: reply, components: [] });
  });
}

/** Edit amount/merc run type/time without touching the roster, status or private channel members. */
async function handleDetailsSubmit(interaction, messageId) {
  const existing = getRun(messageId);
  if (!existing) return interaction.reply(ephemeral('That run no longer exists.'));
  if (!canManage(interaction, existing)) {
    return interaction.reply(ephemeral(notManagerText(interaction)));
  }

  const amount = noMassPing(interaction.fields.getTextInputValue('amount').trim());
  const text = noMassPing(interaction.fields.getTextInputValue('merc_run_type').trim());
  if (!amount || !text) return interaction.reply(ephemeral('Amount and merc run type can\'t be empty.'));

  const timeInput = interaction.fields.getTextInputValue('time').trim();
  let parsed = null;
  if (timeInput) {
    parsed = parseTime(timeInput, getUserZone(interaction.user.id));
    if (parsed.error) return interaction.reply(ephemeral(parsed.error));
  }

  if (interaction.isFromMessage()) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  return withLock(messageId, async () => {
    const run = getRun(messageId);
    if (!run) return interaction.editReply({ content: 'That run no longer exists.', components: [] });

    // The header is "<title> for <who> @ <t:...>"; keep everything after the old title as-is.
    const oldTitle = run.title ?? '';
    const newTitle = `${amount} ${text}`;
    const titleChanged = newTitle !== oldTitle;
    let newHeader = `${newTitle}${run.header.slice(oldTitle.length)}`;

    if (parsed) {
      const stamp = startStamp(parsed.ts);
      newHeader = START_STAMP_RE.test(newHeader)
        ? newHeader.replace(START_STAMP_RE, stamp)
        : `${newHeader} ${stamp}`;
      run.startsAt = parsed.ts;
      run.rolePingSent = false;
      run.signupDmSent = [];
      run.dmRemindersSent = {};
      run.startPromptSent = false;
    }

    run.amount = amount;
    run.text = text;
    run.title = newTitle;
    run.header = newHeader;

    const postId = await updatePost(messageId, run);
    setRun(postId ?? messageId, run);
    if (parsed) await syncActiveRosterRole(run.guildId, interaction.guild, run.signups.map((s) => s.userId));

    if ((titleChanged || parsed) && !showsRunId(run) && run.privateChannelId) {
      const date = parsed?.date ?? DateTime.fromSeconds(run.startsAt, { zone: getUserZone(interaction.user.id) ?? 'UTC' });
      renameDayChannel(run, date);
    }

    let reply = `Run **${run.runId}** updated.`;
    await logRun(run, `✏️ ${interaction.user} edited the details${parsed ? ` (new time <t:${parsed.ts}:f>)` : ''}.`);
    if (parsed) reply += ` New time: <t:${parsed.ts}:F>.`;
    if (!postId) reply += "\n(The run post was deleted and a fresh copy couldn't be posted — only the saved record was updated.)";
    return interaction.editReply({ content: reply, components: [] });
  });
}

function autocompleteRuns(interaction, query) {
  const q = query.trim().toLowerCase();
  const zone = getUserZone(interaction.user.id) ?? 'UTC';
  // /fixrun is admin-only (checked by Discord via setDefaultMemberPermissions) and can target a
  // completed run whose private channel hasn't been deleted yet, so it skips the /managerun-only filters.
  // /removeadoptedrun shares that same "completed run, channel still around" case, but still requires
  // being able to manage the run.
  const isFixRun = interaction.commandName === 'fixrun';
  const skipStatusFilter = isFixRun || interaction.commandName === 'removeadoptedrun';
  return allRuns()
    .map(([, run]) => run)
    .filter((run) => run.runId && run.guildId === interaction.guildId &&
      (isFixRun || canManage(interaction, run)) &&
      (skipStatusFilter || run.status !== 'completed'))
    .filter((run) => !q || run.runId.startsWith(q) || (run.title ?? '').toLowerCase().includes(q))
    .sort((a, b) => (b.startsAt ?? 0) - (a.startsAt ?? 0))
    .slice(0, 25)
    .map((run) => {
      const when = run.startsAt
        ? DateTime.fromSeconds(run.startsAt).setZone(zone).toFormat('LLL d, h:mm a ZZZZ')
        : '';
      const name = [run.runId, run.title ?? 'Run', when, statusText(run)].filter(Boolean).join(' · ');
      return { name: name.slice(0, 100), value: run.runId };
    });
}

// ---------------------------------------------------------------------------
// Sign-up handlers
// ---------------------------------------------------------------------------
async function fetchPost(interaction, messageId) {
  const channel = interaction.channel ?? (await interaction.client.channels.fetch(interaction.channelId));
  return channel.messages.fetch(messageId).catch(() => null);
}

/** Saved state for a run post, or state rebuilt from the post text if none was saved. */
function runFromPost(post) {
  const saved = getRun(post.id);
  if (saved) return saved;
  const parsed = parsePost(post.content);
  const ts = parsed.header.match(/<t:(-?\d+)/);
  return { ...parsed, startsAt: ts ? Number(ts[1]) : null, channelId: post.channelId, guildId: post.guildId };
}

/** Everyone except this user, plus what the roles look like to them. */
function viewFor(run, userId) {
  const others = run.signups.filter((s) => s.userId !== userId);
  return { others, status: roleStatus(others, run.placed) };
}

const selectionValues = (s) => (s.mode === 'bench' ? [...s.roles, BENCH] : [...s.roles]);

/** The selection (roles in pick order, and jobs) stored in the picker's Confirm button. */
function previousPicks(message) {
  for (const row of message?.components ?? []) {
    for (const c of row.components ?? []) {
      if (/^(run|edit|pref):confirm:/.test(c.customId ?? '')) {
        const [values, jobs] = c.customId.split(':').slice(-2);
        return { values: decodeValues(values), jobs: decodeJobs(jobs) };
      }
    }
  }
  return { values: [], jobs: [] };
}

/**
 * Whether a selection can be confirmed, and what's still missing if not. `anyDps` (run managers
 * editing a roster) lets M1/M2 take any DPS job instead of requiring a melee one.
 */
function checkSelection(signup, anyDps = false) {
  if (signup.mode !== 'bench' && !signup.roles.length) {
    return { ok: false, problems: ['Pick at least one role, or BENCH.'] };
  }
  const problems = missingJobs(signup.roles, signup.jobs, { anyDps }).map((g) =>
    `⚠️ Pick at least one **${anyDps && g.key === 'melee' ? 'DPS' : g.label} job** (${g.jobs.join('/')}) for ${g.picked.join('/')} in the menu below.`);
  return { ok: !problems.length, problems };
}

const closedMessage = (run) =>
  `This run is marked **${statusText(run).toLowerCase()}**, so sign-ups are closed.`;

/** What happened (or, with preview, what would happen) to a sign-up. `who` names someone else. */
function outcomeText(signup, rendered, preview = false, who = null) {
  const p = placementOf(signup, rendered);
  const you = who
    ? (preview ? `${who} will be` : `✅ ${who} is`)
    : (preview ? "You'll be" : "✅ You're");
  const [they, their] = who ? ['they', 'their'] : ['you', 'your'];
  if (p.bench) {
    return signup.roles.length
      ? `${you} on the bench as a backup for **${signup.roles.join('/')}**.`
      : `${you} on the bench.`;
  }
  if (p.waitlist) {
    const held = signup.roles.length === 1
      ? `**${signup.roles[0]}** is held by someone who signed up earlier`
      : `**${signup.roles.join('/')}** are all held by people who signed up earlier`;
    return `${you} on the **Waitlist**: ${held}. ${they === 'you' ? 'You' : 'They'}'ll be moved in ` +
      'automatically if a slot opens up.';
  }
  if (p.movable) {
    return `${you} in **${p.role}** for now. If someone picks ${p.role} as their only role, ` +
      `${they}'ll move to another of ${their} roles.`;
  }
  return `${you} in **${p.role}**.`;
}

/**
 * The "Manage Signup" button: a dedicated entry point for people already on the roster to adjust
 * their own pick, bypassing signupRoles (membership itself is the authorization) — meant for cases
 * like a clearee who isn't in signupRoles but is still part of the run. Does nothing at all for
 * anyone not already signed up, rather than showing an error.
 */
async function handleManageSignup(interaction) {
  const run = runFromPost(interaction.message);
  const mine = run.signups.find((s) => s.userId === interaction.user.id);
  if (!mine) return interaction.deferUpdate();

  if (isClosed(run)) return interaction.reply(ephemeral(closedMessage(run)));

  const { status } = viewFor(run, interaction.user.id);
  const current = `You're signed up as **${describeSignup(mine)}**` +
    (mine.jobs?.length ? ` (${describeJobs(mine)})` : '') +
    '. Picking again replaces that (and puts you at the back of the line).\n\n';

  return interaction.reply({
    content: current + PICK_HELP,
    components: rolePicker('run', interaction.message.id, status, selectionValues(mine), mine.jobs ?? [],
      checkSelection(mine).ok),
    flags: MessageFlags.Ephemeral,
  });
}

async function handleJoin(interaction) {
  const post = interaction.message;
  const run = runFromPost(post);
  const mine = run.signups.find((s) => s.userId === interaction.user.id);
  // signupRoles only restricts new sign-ups; anyone already on the roster can always manage their own pick.
  if (!mine && !hasRuleRole(interaction, 'signupRoles')) {
    return interaction.reply(ephemeral(needRoleText(interaction, 'signupRoles', 'sign up for runs')));
  }
  if (isClosed(run)) return interaction.reply(ephemeral(closedMessage(run)));

  const { others, status } = viewFor(run, interaction.user.id);

  // Not signed up yet: fill the picker in from their saved preference so one click on Confirm signs them up.
  const pref = !mine && getPreference(interaction.user.id);
  if (pref) {
    const signup = selectionToSignup(interaction.user.id, pref.values, pref.jobs);
    const check = checkSelection(signup);
    const lines = [
      `Filled in from your saved preference: **${describeSignup(signup)}**` +
        (signup.jobs.length ? ` (${describeJobs(signup)})` : '') + '.',
      outcomeText(signup, render(run, [...others, signup]), true),
      check.ok ? 'Press **Confirm** to sign up, or change your pick below first.' : check.problems.join('\n'),
    ];
    return interaction.reply({
      content: lines.join('\n'),
      components: rolePicker('run', post.id, status, pref.values, signup.jobs, check.ok),
      flags: MessageFlags.Ephemeral,
    });
  }

  const current = mine
    ? `You're signed up as **${describeSignup(mine)}**` +
      (mine.jobs?.length ? ` (${describeJobs(mine)})` : '') +
      '. Picking again replaces that (and puts you at the back of the line).\n\n'
    : '';

  return interaction.reply({
    content: current + PICK_HELP,
    components: rolePicker('run', post.id, status, mine ? selectionValues(mine) : [], mine?.jobs ?? []),
    flags: MessageFlags.Ephemeral,
  });
}

/**
 * The picker's full selection after one menu changed. Discord only sends the values of the menu
 * that changed, so the rest comes from the Confirm button. It also doesn't say which order roles
 * were ticked in, so the order from the last update is kept and newly ticked roles go on the end.
 */
function nextPicks(interaction, kind, anyDps = false) {
  const prev = previousPicks(interaction.message);
  if (kind === 'select') return { values: orderedSelection(prev.values, interaction.values), jobs: prev.jobs };
  const menuJobs = kind === 'jobs-tank' ? TANK_JOBS
    : kind === 'jobs-melee' ? (anyDps ? DPS_JOBS : MELEE_JOBS)
      : jobsForRoles(prev.values.filter((r) => OPTIONAL_JOB_ROLES.includes(r)));
  return { values: prev.values, jobs: [...prev.jobs.filter((j) => !menuJobs.includes(j)), ...interaction.values] };
}

/** `targetId` is set when a run manager is editing someone else's pick from /managerun. */
async function handleSelect(interaction, messageId, kind, targetId = null) {
  if (targetId) {
    const saved = getRun(messageId);
    if (!saved) return interaction.update({ content: 'That run no longer exists.', components: [] });
    if (!canManage(interaction, saved)) return interaction.update({ content: notManagerText(interaction), components: [] });
  }
  const { values, jobs } = nextPicks(interaction, kind, Boolean(targetId));

  let run = targetId ? getRun(messageId) : null;
  if (!run) {
    const post = await fetchPost(interaction, messageId);
    if (!post) {
      deleteRun(messageId);
      return interaction.update({ content: 'That run post no longer exists.', components: [] });
    }
    run = runFromPost(post);
    if (isClosed(run)) return interaction.update({ content: closedMessage(run), components: [] });
  }

  const userId = targetId ?? interaction.user.id;
  // signupRoles only restricts new sign-ups; anyone already on the roster can always manage their own pick.
  if (!targetId && !run.signups.some((s) => s.userId === userId) && !hasRuleRole(interaction, 'signupRoles')) {
    return interaction.update({ content: needRoleText(interaction, 'signupRoles', 'sign up for runs'), components: [] });
  }
  const who = targetId ? (labelsFor(run)[targetId] ?? `<@${targetId}>`) : null;
  const { others, status } = viewFor(run, userId);
  const signup = selectionToSignup(userId, values, jobs);
  const preview = render(run, [...others, signup]);
  const check = checkSelection(signup, Boolean(targetId));

  const lines = [outcomeText(signup, preview, true, who)];
  if (signup.jobs.length) lines.push(`Jobs: **${describeJobs(signup)}**`);
  if (check.ok) {
    lines.push(who
      ? `Press **Confirm** to save ${who} as **${describeSignup(signup)}**.`
      : `Press **Confirm** to sign up as **${describeSignup(signup)}**.`);
  } else {
    lines.push(...check.problems);
  }

  return interaction.update({
    content: lines.join('\n'),
    components: targetId
      ? rolePicker('edit', `${messageId}:${targetId}`, status, values, signup.jobs, check.ok)
      : rolePicker('run', messageId, status, values, signup.jobs, check.ok),
    allowedMentions: { parse: [] },
  });
}

/** Runs one non-essential step after a sign-up change; a failure is logged and never stops the steps after it. */
const bestEffort = (label, fn) => Promise.resolve().then(fn)
  .catch((err) => console.error(`Sign-up follow-up failed (${label}):`, err.message));

async function handleConfirm(interaction, messageId, encodedValues, encodedJobs) {
  const values = decodeValues(encodedValues);
  const jobs = decodeJobs(encodedJobs);

  // Acknowledged right away: Discord only allows 3 seconds to respond, and when several people confirm
  // at once this request can wait behind the others in the lock below. Answering only at the end meant
  // the later ones timed out after their sign-up was already saved, which skipped the rest of the steps.
  await interaction.deferUpdate();

  return withLock(messageId, async () => {
    const post = await fetchPost(interaction, messageId);
    if (!post) {
      deleteRun(messageId);
      return interaction.editReply({ content: 'That run post no longer exists.', components: [] });
    }

    const run = runFromPost(post);
    if (isClosed(run)) return interaction.editReply({ content: closedMessage(run), components: [] });

    const userId = interaction.user.id;
    const isNew = !run.signups.some((s) => s.userId === userId);
    // signupRoles only restricts new sign-ups; anyone already on the roster can always manage their own pick.
    if (isNew && !hasRuleRole(interaction, 'signupRoles')) {
      return interaction.editReply({ content: needRoleText(interaction, 'signupRoles', 'sign up for runs'), components: [] });
    }
    const others = run.signups.filter((s) => s.userId !== userId);
    const signup = selectionToSignup(userId, values, jobs);
    const check = checkSelection(signup);
    if (!check.ok) {
      return interaction.editReply({ content: check.problems.join('\n'), components: [] });
    }

    // A new or changed pick goes to the back of the line. Anyone who signed up earlier keeps
    // priority, so if the pick is held by an earlier sign-up this user is waitlisted.
    const signups = [...others, signup];
    // If this person is a clearee, the post's first line follows their new role and jobs.
    const base = withCleareeHeader(run, signups);
    const rendered = render(base, signups);
    if (rendered.content.length > 2000) {
      return interaction.editReply({ content: 'This run post is full and can\'t fit more sign-ups.', components: [] });
    }

    // The saved roster is updated first so the sign-up is never lost, even if editing the post fails.
    const updated = { ...base, signups, placed: rendered.placed };
    setRun(messageId, updated);
    await post.edit({ content: rendered.content, allowedMentions: { parse: [] } });
    await interaction.editReply({
      content: outcomeText(signup, rendered) + (signup.jobs.length ? `\nJobs: **${describeJobs(signup)}**` : ''),
      components: [],
    }).catch((err) => console.error('Couldn\'t confirm the sign-up to the user:', err.message));

    if (isInRoleWindow(updated)) {
      await bestEffort('role', () => syncActiveRosterRole(updated.guildId, interaction.guild, signups.map((s) => s.userId)));
    }
    await bestEffort('roster copy', () => syncRosterCopy(messageId, updated, rendered.content));
    if (isNew) await bestEffort('channel access', () => addToPrivateChannel(updated, userId));
    await bestEffort('log', () => logRun(updated, isNew
      ? `✅ <@${userId}> signed up as **${describeSignup(signup)}**.`
      : `✏️ <@${userId}> changed their pick to **${describeSignup(signup)}**.`));
    return undefined;
  });
}

async function handleLeave(interaction) {
  // Acknowledged first for the same reason as handleConfirm; the post itself is then edited below.
  await interaction.deferUpdate();

  return withLock(interaction.message.id, async () => {
    const post = await interaction.message.fetch();
    const run = runFromPost(post);
    if (isClosed(run)) return interaction.followUp(ephemeral(closedMessage(run)));

    const mine = run.signups.find((s) => s.userId === interaction.user.id);
    if (!mine) return interaction.followUp(ephemeral("You aren't signed up for this run."));

    const signups = run.signups.filter((s) => s !== mine);
    const rendered = render(run, signups);
    const updated = { ...run, signups, placed: rendered.placed };
    setRun(post.id, updated);
    await interaction.editReply({ content: rendered.content, allowedMentions: { parse: [] } });
    await interaction.followUp(ephemeral(`Removed you from the run (you were **${describeSignup(mine)}**).`))
      .catch((err) => console.error('Couldn\'t confirm the leave to the user:', err.message));

    if (isInRoleWindow(updated)) {
      await bestEffort('role', () => syncActiveRosterRole(
        updated.guildId, interaction.guild, [...signups.map((s) => s.userId), interaction.user.id]));
    }
    await bestEffort('roster copy', () => syncRosterCopy(post.id, updated, rendered.content));
    await bestEffort('channel access', () => removeFromPrivateChannel(updated, interaction.user.id));
    await bestEffort('log', () => logRun(updated, `❌ <@${interaction.user.id}> left (was **${describeSignup(mine)}**).`));
    return undefined;
  });
}

// ---------------------------------------------------------------------------
// /managerun: Edit roster
// ---------------------------------------------------------------------------
/**
 * Dropdown options for roster entries added by typed name (no Discord account behind them), which the
 * member picker can never find. Picking one lets a manager change that entry's role and jobs.
 */
function typedNameEntries(run) {
  const labels = labelsFor(run);
  return run.signups.filter((s) => !isUserId(s.userId)).slice(0, 25).map((s) => ({
    label: (String(labels[s.userId] ?? s.userId).replace(/\\/g, '').slice(0, 100)) || 'Unnamed',
    value: s.userId,
    description: (describeSignup(s) + (s.jobs?.length ? ` (${describeJobs(s)})` : '')).slice(0, 100),
  }));
}

async function editPanel(interaction, messageId, run, note = '') {
  const labels = labelsFor(run);
  const ids = run.signups.map((s) => s.userId).filter((id) => !labels[id] && isUserId(id));
  const members = ids.length ? await interaction.guild.members.fetch({ user: ids }).catch(() => null) : null;
  const nameOf = (id) => labels[id] ?? members?.get(id)?.displayName ?? id;

  const rows = [
    new ActionRowBuilder().addComponents(
      new UserSelectMenuBuilder().setCustomId(`edit:add:${messageId}`)
        .setPlaceholder("Add someone, or change someone's pick"),
    ),
  ];
  const typed = typedNameEntries(run);
  if (typed.length) {
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(`edit:pick:${messageId}`)
        .setPlaceholder('Change a pick for someone added by typed name')
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(typed),
    ));
  }
  if (run.signups.length) {
    const options = run.signups.slice(0, 25).map((s) => ({
      label: nameOf(s.userId).slice(0, 100),
      value: s.userId,
      description: (describeSignup(s) + (s.jobs?.length ? ` (${describeJobs(s)})` : '')).slice(0, 100),
    }));
    rows.push(new ActionRowBuilder().addComponents(
      new StringSelectMenuBuilder().setCustomId(`edit:remove:${messageId}`)
        .setPlaceholder('Remove people from the roster')
        .setMinValues(1)
        .setMaxValues(options.length)
        .addOptions(options),
    ));
  }
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`edit:addname:${messageId}`).setLabel('Add by name').setEmoji('⌨️')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`manage:cancel:${messageId}`).setLabel('Back').setStyle(ButtonStyle.Secondary),
  ));

  const intro = `**Editing the roster for run ${run.runId}.** Add someone (or change their pick) with the ` +
    'first menu' + (typed.length ? ', change someone added by typed name with the second' : '') +
    ', or remove people with the last one. Slots, flex moves and the waitlist update like normal sign-ups.';
  const content = [note, intro, '', rosterCopyContent(run, render(run).content)].filter((l, i) => i || l).join('\n');
  return { content: content.slice(0, 2000), components: rows, allowedMentions: { parse: [] } };
}

function addByNameModal(messageId) {
  return new ModalBuilder()
    .setCustomId(`edit:addname-submit:${messageId}`)
    .setTitle('Add to roster by name')
    .addComponents(
      new ActionRowBuilder().addComponents(
        new TextInputBuilder()
          .setCustomId('name')
          .setLabel('Name (matches a server member if one exists)')
          .setPlaceholder('A Discord mention/username, or just type any name')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(100),
      ),
    );
}

async function handleEditAdd(interaction, messageId) {
  const run = getRun(messageId);
  if (!run) return interaction.update({ content: 'That run no longer exists.', components: [] });
  if (!canManage(interaction, run)) return interaction.update({ content: notManagerText(interaction), components: [] });

  const userId = interaction.values[0];
  if (interaction.users.get(userId)?.bot) {
    return interaction.update(await editPanel(interaction, messageId, run, "⚠️ Bots can't be added to the roster."));
  }
  return showEditPicker(interaction, messageId, run, userId);
}

/** Someone added by typed name was picked from the panel's dropdown: open the same role/job picker for them. */
async function handleEditPickTyped(interaction, messageId) {
  const run = getRun(messageId);
  if (!run) return interaction.update({ content: 'That run no longer exists.', components: [] });
  if (!canManage(interaction, run)) return interaction.update({ content: notManagerText(interaction), components: [] });

  const userId = interaction.values[0];
  if (!run.signups.some((s) => s.userId === userId)) {
    return interaction.update(await editPanel(interaction, messageId, run, '⚠️ That person is no longer on the roster.'));
  }
  return showEditPicker(interaction, messageId, run, userId);
}

/** The role/job picker for one person (a member or a typed-name entry) from either way of choosing them. */
function showEditPicker(interaction, messageId, run, userId) {
  const mine = run.signups.find((s) => s.userId === userId);
  const { status } = viewFor(run, userId);
  const label = labelsFor(run)[userId] ?? `<@${userId}>`;
  const intro = mine
    ? `${label} is signed up as **${describeSignup(mine)}**` +
      (mine.jobs?.length ? ` (${describeJobs(mine)})` : '') +
      '. Saving a new pick replaces that and puts them at the back of the line.'
    : `Pick the role(s) and jobs for ${label}.`;
  return interaction.update({
    content: intro,
    components: rolePicker('edit', `${messageId}:${userId}`, status,
      mine ? selectionValues(mine) : [], mine?.jobs ?? [], mine ? checkSelection(mine, true).ok : false),
    allowedMentions: { parse: [] },
  });
}

/** Same as handleEditAdd, but for a typed name instead of a picked Discord user. */
async function handleAddByNameSubmit(interaction, messageId) {
  const run = getRun(messageId);
  if (!run) return interaction.reply(ephemeral('That run no longer exists.'));
  if (!canManage(interaction, run)) return interaction.reply(ephemeral(notManagerText(interaction)));

  const input = interaction.fields.getTextInputValue('name').trim();
  if (!input) return interaction.reply(ephemeral('Type a name first.'));

  const member = await findClearee(interaction.guild, input);
  if (member?.user.bot) return interaction.reply(ephemeral("Bots can't be added to the roster."));

  // A real member uses their user ID like normal; otherwise a placeholder key with a saved label.
  const userId = member?.id ?? `manual-${Math.random().toString(36).slice(2, 8)}`;
  if (!member && !run.signups.some((s) => s.userId === userId)) {
    run.manualLabels = { ...run.manualLabels, [userId]: escapeMarkdown(noMassPing(input)) };
    setRun(messageId, run);
  }

  const mine = run.signups.find((s) => s.userId === userId);
  const { status } = viewFor(run, userId);
  const label = member ? `<@${userId}>` : run.manualLabels[userId];

  if (interaction.isFromMessage()) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const intro = mine
    ? `${label} is signed up as **${describeSignup(mine)}**` +
      (mine.jobs?.length ? ` (${describeJobs(mine)})` : '') +
      '. Saving a new pick replaces that and puts them at the back of the line.'
    : `Pick the role(s) and jobs for ${label}.`;

  return interaction.editReply({
    content: intro,
    components: rolePicker('edit', `${messageId}:${userId}`, status,
      mine ? selectionValues(mine) : [], mine?.jobs ?? [], mine ? checkSelection(mine, true).ok : false),
    allowedMentions: { parse: [] },
  });
}

async function handleEditConfirm(interaction, messageId, userId, encodedValues, encodedJobs) {
  return commitRosterEdit(interaction, messageId, userId,
    () => selectionToSignup(userId, decodeValues(encodedValues), decodeJobs(encodedJobs)));
}

/**
 * Saves one person's pick from /managerun's Edit roster (either version). `makeSignup(run)` builds the
 * sign-up from the saved run; a new or changed pick goes to the back of the line like any other.
 * `backOnError` adds a Back button to a validation message, for the form version where the form closes.
 */
async function commitRosterEdit(interaction, messageId, userId, makeSignup, { backOnError = false } = {}) {
  // Called from the picker's Confirm button (edits that message) and from the form (a modal, which only
  // edits the panel it was opened from). isFromMessage() exists on modal submissions but not on buttons.
  if (interaction.isButton() || interaction.isFromMessage()) await interaction.deferUpdate();
  else await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  return withLock(messageId, async () => {
    const run = getRun(messageId);
    if (!run) return interaction.editReply({ content: 'That run no longer exists.', components: [] });
    if (!canManage(interaction, run)) return interaction.editReply({ content: notManagerText(interaction), components: [] });

    const signup = makeSignup(run);
    const check = checkSelection(signup, true);
    if (!check.ok) {
      return interaction.editReply({
        content: check.problems.join('\n'),
        components: backOnError ? [new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`edit:panel:${messageId}`).setLabel('Back').setStyle(ButtonStyle.Secondary),
        )] : [],
      });
    }

    // Same as a normal sign-up: a new or changed pick goes to the back of the line.
    const isNew = !run.signups.some((s) => s.userId === userId);
    const signups = [...run.signups.filter((s) => s.userId !== userId), signup];
    const rendered = render(run, signups);
    if (rendered.content.length > 2000) {
      return interaction.editReply(await editPanel(interaction, messageId, run,
        "⚠️ This run post is full and can't fit more sign-ups."));
    }

    run.signups = signups;
    run.header = withCleareeHeader(run, signups).header;
    const postId = await updatePost(messageId, run);
    const finalId = postId ?? messageId;
    setRun(finalId, run);
    await syncActiveRosterRole(run.guildId, interaction.guild, signups.map((s) => s.userId));
    if (isNew && isUserId(userId)) await addToPrivateChannel(run, userId);
    const who = labelsFor(run)[userId] ?? `<@${userId}>`;
    await logRun(run, `${isNew ? '✅' : '✏️'} ${interaction.user} ${isNew ? 'added' : 'updated'} ` +
      `${who} as **${describeSignup(signup)}** via Edit roster.`);
    return interaction.editReply(await editPanel(interaction, finalId, run,
      outcomeText(signup, rendered, false, who)));
  });
}

/**
 * "Edit roster (form)": one form instead of the step-by-step picker. Pick the member (or someone who
 * was added by typed name), their role(s), and their jobs. Roles in a form come back in menu order
 * rather than click order, so a new flex keeps the standard order (MT, OT, H1 ...), while an existing
 * sign-up keeps the preference order it had. The jobs menu lists every job and the usual rules are
 * checked on submit: a tank job for MT/OT and a DPS job for M1/M2.
 */
function rosterFormModal(messageId, run) {
  const menu = (id, options, { min = 0, required = false, placeholder = '' } = {}) =>
    new StringSelectMenuBuilder().setCustomId(id).setPlaceholder(placeholder).setRequired(required)
      .setMinValues(min).setMaxValues(options.length).addOptions(options);

  // Typed-name people can't be found with the member picker, so they get their own dropdown.
  const typed = typedNameEntries(run);
  const fields = [
    new LabelBuilder().setLabel(typed.length ? 'Who: pick a member' : 'Who (pick a member)').setUserSelectMenuComponent(
      new UserSelectMenuBuilder().setCustomId('user').setPlaceholder('Search for a member')
        .setRequired(!typed.length).setMinValues(typed.length ? 0 : 1).setMaxValues(1),
    ),
  ];
  if (typed.length) {
    fields.push(new LabelBuilder().setLabel('Or someone added by typed name').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId('person').setPlaceholder('Pick a typed-name entry').setRequired(false)
        .setMinValues(0).setMaxValues(1).addOptions(typed),
    ));
  }
  fields.push(
    new LabelBuilder().setLabel('Role(s): pick one, or several to flex').setStringSelectMenuComponent(
      menu('roles', [...ROLES, BENCH].map((r) => ({ label: r, value: r })),
        { min: 1, required: true, placeholder: 'Choose role(s)' }),
    ),
    new LabelBuilder().setLabel('Jobs (tank for MT/OT, DPS for M1/M2)').setStringSelectMenuComponent(
      menu('jobs', JOBS.map((j) => ({ label: j, value: j })), { placeholder: 'Choose jobs' }),
    ),
  );

  return new ModalBuilder().setCustomId(`eform:submit:${messageId}`).setTitle('Edit roster').addLabelComponents(...fields);
}

async function handleRosterFormSubmit(interaction, messageId) {
  const run = getRun(messageId);
  if (!run) return interaction.reply(ephemeral('That run no longer exists.'));
  if (!canManage(interaction, run)) return interaction.reply(ephemeral(notManagerText(interaction)));

  const values = (id) => {
    try {
      return interaction.fields.getStringSelectValues(id);
    } catch {
      return [];
    }
  };
  const picked = interaction.fields.getSelectedUsers('user')?.first();
  const typedKey = values('person')[0];
  if (picked && typedKey) return interaction.reply(ephemeral('Pick either a member or a typed-name entry, not both.'));
  if (!picked && !typedKey) return interaction.reply(ephemeral('Pick a member or a typed-name entry first.'));
  if (picked?.bot) return interaction.reply(ephemeral("Bots can't be added to the roster."));
  if (typedKey && !run.signups.some((s) => s.userId === typedKey)) {
    return interaction.reply(ephemeral('That entry is no longer on the roster.'));
  }

  const userId = picked?.id ?? typedKey;
  const roles = values('roles');
  const jobs = values('jobs');

  return commitRosterEdit(interaction, messageId, userId, (current) => {
    const mine = current.signups.find((s) => s.userId === userId);
    return selectionToSignup(userId, orderedSelection(mine ? selectionValues(mine) : [], roles), jobs);
  }, { backOnError: true });
}

async function handleEditRemove(interaction, messageId) {
  await interaction.deferUpdate();
  return withLock(messageId, async () => {
    const run = getRun(messageId);
    if (!run) return interaction.editReply({ content: 'That run no longer exists.', components: [] });
    if (!canManage(interaction, run)) return interaction.editReply({ content: notManagerText(interaction), components: [] });

    const removed = run.signups.filter((s) => interaction.values.includes(s.userId));
    if (!removed.length) {
      return interaction.editReply(await editPanel(interaction, messageId, run, 'Nobody was removed.'));
    }
    run.signups = run.signups.filter((s) => !removed.includes(s));
    const postId = await updatePost(messageId, run);
    const finalId = postId ?? messageId;
    setRun(finalId, run);
    await syncActiveRosterRole(run.guildId, interaction.guild,
      [...run.signups.map((s) => s.userId), ...removed.map((s) => s.userId)]);
    for (const s of removed) {
      if (isUserId(s.userId)) await removeFromPrivateChannel(run, s.userId);
    }

    const labels = labelsFor(run);
    const names = removed.map((s) => labels[s.userId] ?? `<@${s.userId}>`).join(', ');
    await logRun(run, `❌ ${interaction.user} removed ${names} via Edit roster.`);
    return interaction.editReply(await editPanel(interaction, finalId, run, `✅ Removed ${names}.`));
  });
}

// ---------------------------------------------------------------------------
// /setpreference
// ---------------------------------------------------------------------------
const PREF_HELP =
  'Pick the roles you usually sign up for, **in order of preference**, and your jobs. ' +
  'Next time you press **Sign up** on a run, the menu is filled in with this so you only have to press Confirm ' +
  '(you can still change it before confirming).';

function prefView(userId, values, jobs) {
  const signup = selectionToSignup(userId, values, jobs);
  const check = checkSelection(signup);
  const lines = [PREF_HELP, ''];
  if (values.length) {
    lines.push(`Preference: **${describeSignup(signup)}**` + (signup.jobs.length ? ` (${describeJobs(signup)})` : ''));
  }
  if (check.ok) lines.push('Press **Confirm** to save it.');
  else if (values.length) lines.push(...check.problems);
  return { content: lines.join('\n'), components: rolePicker('pref', 'me', {}, values, signup.jobs, check.ok) };
}

async function handleSetPreference(interaction) {
  if (!hasCommandAccess(interaction, 'setpreference', 'preferenceRoles')) {
    return interaction.reply(ephemeral(needRoleText(interaction, 'preferenceRoles', 'use `/setpreference`')));
  }
  const saved = getPreference(interaction.user.id);
  await interaction.reply({
    ...prefView(interaction.user.id, saved?.values ?? [], saved?.jobs ?? []),
    flags: MessageFlags.Ephemeral,
  });
  await interaction.followUp({
    content: "Want a DM before runs you're signed up for start? Pick one or more times (or clear to turn it off).",
    components: [reminderMenu(getReminderMinutes(interaction.user.id))],
    flags: MessageFlags.Ephemeral,
  });
}

async function handleReminderSelect(interaction) {
  const minutes = interaction.values.map(Number).sort((a, b) => b - a);
  setReminderMinutes(interaction.user.id, minutes);
  return interaction.update({
    content: minutes.length
      ? `✅ You'll get a DM ${minutes.map(reminderLabel).join(' and ')} before runs you're signed up for.`
      : 'DM reminders are off.',
    components: [reminderMenu(minutes)],
  });
}

async function handlePrefSelect(interaction, kind) {
  const { values, jobs } = nextPicks(interaction, kind);
  return interaction.update(prefView(interaction.user.id, values, jobs));
}

async function handlePrefButton(interaction, action, encodedValues, encodedJobs) {
  if (action === 'clear') {
    clearPreference(interaction.user.id);
    return interaction.update({ content: 'Your preference was cleared.', components: [] });
  }
  const signup = selectionToSignup(interaction.user.id, decodeValues(encodedValues), decodeJobs(encodedJobs));
  if (!checkSelection(signup).ok) return interaction.update(prefView(interaction.user.id, [], []));
  setPreference(interaction.user.id, selectionValues(signup), signup.jobs);
  return interaction.update({
    content: `✅ Preference saved: **${describeSignup(signup)}**` +
      (signup.jobs.length ? ` (${describeJobs(signup)})` : '') +
      '. Press **Sign up** on any run and it will be filled in for you.',
    components: [],
  });
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------
// Requires the privileged "Server Members Intent" to also be turned on for this bot in the
// Discord Developer Portal (Bot tab), or /startprompt's role option won't be able to find members.
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });

// GUILD_ID controls where slash commands are registered:
//   (empty)          -> globally: every server the bot is in (can take up to an hour to show)
//   all              -> instantly in every server the bot is in, including servers it joins later
//   id1,id2,id3      -> instantly in just those servers
const guildSetting = (GUILD_ID ?? '').trim();
const registerMode = !guildSetting ? 'global' : guildSetting.toLowerCase() === 'all' ? 'all' : 'list';
const guildIds = registerMode === 'list'
  ? guildSetting.split(/[\s,]+/).filter(Boolean)
  : [];

function wantsGuild(guildId) {
  return registerMode === 'all' || (registerMode === 'list' && guildIds.includes(guildId));
}

async function registerInGuild(guild) {
  try {
    await guild.commands.set(commands);
    console.log(`Registered ${commands.length} commands in "${guild.name}" (${guild.id}).`);
  } catch (err) {
    console.error(`Couldn't register commands in "${guild.name}" (${guild.id}): ${err.message}`);
  }
}

async function registerCommands(c) {
  if (registerMode === 'global') {
    await c.application.commands.set(commands);
    console.log(`Registered ${commands.length} global commands (may take up to an hour to show).`);
    // Remove leftover per-server copies from earlier testing so commands don't show up twice.
    for (const guild of c.guilds.cache.values()) {
      const existing = await guild.commands.fetch().catch(() => null);
      if (existing?.size) await guild.commands.set([]).catch(() => {});
    }
    return;
  }

  // Per-server mode: clear global copies so commands don't show up twice.
  await c.application.commands.set([]);

  if (registerMode === 'all') {
    for (const guild of c.guilds.cache.values()) await registerInGuild(guild);
    return;
  }

  for (const id of guildIds) {
    const guild = c.guilds.cache.get(id);
    if (guild) await registerInGuild(guild);
    else console.warn(`GUILD_ID ${id}: the bot isn't in that server yet. Invite it and it'll register automatically.`);
  }
}

/**
 * One-time upgrade of runs posted before the start time showed the weekday and a countdown. Finds
 * active runs whose header still has the old plain time and rewrites it. Safe to run on every
 * startup: a run already in the new format is skipped, so once everything is upgraded it's a no-op.
 * Never reposts a missing post (that would be a surprise at startup), it just leaves that run alone.
 */
async function upgradeStartStamps() {
  for (const [messageId, run] of allRuns()) {
    if (run.status === 'completed' || !run.header) continue;
    const old = run.header.match(/<t:(-?\d+):f>(?! \(<t:-?\d+:R>\))/);
    if (!old) continue;

    await withLock(messageId, async () => {
      const current = getRun(messageId);
      if (!current || !/<t:-?\d+:f>(?! \(<t:-?\d+:R>\))/.test(current.header)) return;

      const channel = await client.channels.fetch(current.channelId).catch(() => null);
      const post = channel && (await channel.messages.fetch(messageId).catch(() => null));
      if (!post) return;

      current.header = current.header.replace(START_STAMP_RE, startStamp(Number(old[1])));
      await updatePost(messageId, current);
      setRun(messageId, current);
      console.log(`Upgraded the time display on run ${current.runId}.`);
    }).catch((err) => console.error(`Couldn't upgrade the time display on run ${run.runId}:`, err.message));
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}. In ${c.guilds.cache.size} server(s).`);
  await registerCommands(c);
  await confirmBotUpdate();
  await renameActiveRosterRole();
  await sweepChannels();
  await pruneRuns();
  await upgradeStartStamps();
  await sweepReminders();
  setInterval(sweepChannels, 60 * 1000);
  setInterval(() => sweepReminders().catch((err) => console.error('sweepReminders failed:', err.message)), 60 * 1000);
});

client.on(Events.ChannelDelete, (channel) => forgetRunForChannel(channel.id));

// Register right away when the bot is added to a new server (per-server modes only).
client.on(Events.GuildCreate, async (guild) => {
  console.log(`Joined "${guild.name}" (${guild.id}).`);
  if (wantsGuild(guild.id)) await registerInGuild(guild);
});

/**
 * /errorlog: the owner sees every recent error, and a server admin sees that server's. Sent as a text
 * file so full stack traces stay readable and easy to paste. `ref` pulls up one specific error.
 */
async function handleErrorLog(interaction) {
  const isOwner = interaction.user.id === BOT_OWNER_ID;
  const isAdmin = interaction.inGuild() && interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
  if (!isOwner && !isAdmin) {
    return interaction.reply(ephemeral('Only server administrators and the bot owner can use `/errorlog`.'));
  }

  const ref = interaction.options.getString('ref')?.trim();
  const count = interaction.options.getInteger('count') ?? 5;
  const scope = isOwner ? {} : { guildId: interaction.guildId };

  let entries;
  if (ref) {
    const found = findError(ref);
    // An admin can only open errors from their own server.
    entries = found && (isOwner || found.guildId === interaction.guildId) ? [found] : [];
    if (!entries.length) return interaction.reply(ephemeral(`No error found with reference **${escapeMarkdown(ref)}**.`));
  } else {
    entries = recentErrors({ ...scope, limit: count });
    if (!entries.length) {
      return interaction.reply(ephemeral(isOwner ? 'No errors have been recorded.' : 'No errors have been recorded for this server.'));
    }
  }

  const text = entries.map(formatError).join('\n\n' + '='.repeat(60) + '\n\n');
  const summary = entries.map((e) => `\`${e.ref}\` <t:${Math.floor(e.at / 1000)}:R> — ${e.name}: ${e.message}`.slice(0, 180)).join('\n');
  return interaction.reply({
    content: `Latest ${entries.length} error${entries.length > 1 ? 's' : ''}${isOwner ? '' : ' for this server'}:\n${summary}`.slice(0, 1900),
    files: [new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: 'errorlog.txt' })],
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

/** One line saying what was being handled, for the console log: the command or button/form, who, and where. */
function describeInteraction(interaction) {
  const what = interaction.isChatInputCommand?.() ? `/${interaction.commandName}`
    : interaction.customId ? `${interaction.isModalSubmit?.() ? 'form' : 'component'} "${interaction.customId}"`
      : interaction.type;
  return `${what} from ${interaction.user?.tag ?? 'unknown user'} (${interaction.user?.id}) ` +
    `in guild ${interaction.guildId ?? 'DM'}, channel ${interaction.channelId ?? 'n/a'}`;
}

/** A plain-language message for the person who hit the error, based on what Discord (or the code) reported. */
function friendlyError(err) {
  switch (err?.code) {
    case 50013:
      return "I'm missing a permission I need for that. Ask an admin to check my role's permissions " +
        '(Manage Channels, Manage Roles, Manage Messages and Send Messages).';
    case 50001:
      return "I can't see that channel or message. Make sure I have **View Channel** and **Read Message History** there.";
    case 10003:
    case 10008:
      return 'The channel or message I needed no longer exists (it may have been deleted).';
    case 10062:
    case 40060:
      return 'That took too long or was already handled. Please try again.';
    case 50007:
      return "I couldn't send a DM (their DMs may be closed).";
    case 50035:
      return 'Discord rejected something I tried to send. The details were logged for the admins.';
    default:
  }
  if (err?.status === 429 || err?.name === 'RateLimitError') {
    return "Discord is slowing me down right now. Please wait a few seconds and try again.";
  }
  return 'Something unexpected went wrong on my end. Your change may not have been saved, so check the run and try again.';
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isAutocomplete()) {
      const focused = interaction.options.getFocused(true);
      if (focused.name === 'run_id') return await interaction.respond(autocompleteRuns(interaction, focused.value));
      if (focused.name === 'clearee') {
        return await interaction.respond(await autocompleteClearee(interaction, focused.value));
      }
      if (focused.name === 'job') return await interaction.respond(autocompleteJobs(interaction, focused.value, 'role'));
      return await interaction.respond(autocompleteZones(focused.value));
    }

    if (interaction.isChatInputCommand()) {
      if (RESTRICTED_COMMANDS.includes(interaction.commandName) &&
          !hasCommandAccess(interaction, interaction.commandName)) {
        return await interaction.reply(
          ephemeral(commandAccessDeniedText(interaction, `use \`/${interaction.commandName}\``)),
        );
      }
      switch (interaction.commandName) {
        case 'createrun': return await handleCreateRun(interaction);
        case 'createrun-test': return await handleCreateRun(interaction, { test: true });
        case 'privaterun':
          return await handleCreateRun(interaction, { noPing: true, requiredChannelId: PRIVATE_RUN_CHANNEL_ID });
        case 'adoptrun': return await handleAdoptRun(interaction);
        case 'managerun': return await handleManageRun(interaction);
        case 'removeadoptedrun': return await handleRemoveAdoptedRun(interaction);
        case 'runs': return await handleListRuns(interaction);
        case 'myruns': return await handleMyRuns(interaction);
        case 'settimezone': return await handleSetTimezone(interaction);
        case 'setpreference': return await handleSetPreference(interaction);
        case 'help': return await handleHelp(interaction);
        case 'access': return await handleAccess(interaction);
        case 'permissionlist': return await handlePermissionList(interaction);
        case 'startprompt': return await handleStartPrompt(interaction);
        case 'fixrun': return await handleFixRun(interaction);
        case 'setlogchannel': return await handleSetLogChannel(interaction);
        case 'request': return await handleRequest(interaction);
        case 'requestmin': return await handleRequestMin(interaction);
        case 'signupdm': return await handleSignupDm(interaction);
        case 'errorlog': return await handleErrorLog(interaction);
        case 'priorole': return await handlePrioRole(interaction);
        case 'signupdmserver': return await handleSignupDmServer(interaction);
        case 'approver': return await handleApprover(interaction);
        case 'botupdate': return await handleBotUpdate(interaction);
        default: return;
      }
    }

    if (interaction.isButton()) {
      if (interaction.customId.startsWith('edit:')) {
        const [, action, messageId, userId, picks, jobs] = interaction.customId.split(':');
        if (action === 'confirm') return await handleEditConfirm(interaction, messageId, userId, picks, jobs);
        if (action === 'panel') {
          const run = getRun(messageId);
          if (!run) return await interaction.update({ content: 'That run no longer exists.', components: [] });
          if (!canManage(interaction, run)) return await interaction.update({ content: notManagerText(interaction), components: [] });
          return await interaction.update(await editPanel(interaction, messageId, run));
        }
        if (action === 'addname') {
          const run = getRun(messageId);
          if (!run) return await interaction.update({ content: 'That run no longer exists.', components: [] });
          if (!canManage(interaction, run)) return await interaction.update({ content: notManagerText(interaction), components: [] });
          return await interaction.showModal(addByNameModal(messageId));
        }
        return;
      }
      const [ns, action, messageId, picks, jobs] = interaction.customId.split(':');
      if (ns === 'pref') return await handlePrefButton(interaction, action, picks, jobs);
      if (ns === 'manage') return await handleManageButton(interaction, action, messageId);
      if (ns === 'rmadopt') return await handleRemoveAdoptedRunButton(interaction, action, messageId);
      if (ns === 'req') return await handleRequestButton(interaction, action);
      if (ns === 'reqx') return await handleRequestExtrasButton(interaction, action, messageId);
      if (ns === 'xc') return await handleExtraButton(interaction, action, messageId);
      if (ns !== 'run') return;
      if (action === 'join') return await handleJoin(interaction);
      if (action === 'leave') return await handleLeave(interaction);
      if (action === 'manage') return await handleManageSignup(interaction);
      if (action === 'confirm') return await handleConfirm(interaction, messageId, picks, jobs);
      return;
    }

    if (interaction.isUserSelectMenu()) {
      const [ns, action, messageId] = interaction.customId.split(':');
      if (ns === 'edit' && action === 'add') return await handleEditAdd(interaction, messageId);
      return;
    }

    if (interaction.isStringSelectMenu()) {
      const [ns, action, messageId, userId] = interaction.customId.split(':');
      if (ns === 'edit' && action === 'remove') return await handleEditRemove(interaction, messageId);
      if (ns === 'edit' && action === 'pick') return await handleEditPickTyped(interaction, messageId);
      if (ns === 'edit' && ['select', 'jobs-tank', 'jobs-melee', 'jobs-opt'].includes(action)) {
        return await handleSelect(interaction, messageId, action, userId);
      }
      if (ns === 'pref' && ['select', 'jobs-tank', 'jobs-melee', 'jobs-opt'].includes(action)) {
        return await handlePrefSelect(interaction, action);
      }
      if (ns === 'run' && ['select', 'jobs-tank', 'jobs-melee', 'jobs-opt'].includes(action)) {
        return await handleSelect(interaction, messageId, action);
      }
      if (ns === 'remind' && action === 'select') return await handleReminderSelect(interaction);
      if (ns === 'access') return await handleAccessSelect(interaction, action, messageId);
      return;
    }

    if (interaction.isModalSubmit()) {
      const [ns, action, messageId] = interaction.customId.split(':');
      if (ns === 'manage' && action === 'reschedule-submit') return await handleRescheduleSubmit(interaction, messageId);
      if (ns === 'manage' && action === 'details-submit') return await handleDetailsSubmit(interaction, messageId);
      if (ns === 'edit' && action === 'addname-submit') return await handleAddByNameSubmit(interaction, messageId);
      if (ns === 'eform' && action === 'submit') return await handleRosterFormSubmit(interaction, messageId);
      if (ns === 'xc' && action === 'submit') return await handleExtraSubmit(interaction, messageId);
      if (ns === 'request' && action === 'submit') return await handleRequestSubmit(interaction);
      if (ns === 'req' && action === 'deny-submit') return await handleRequestDenySubmit(interaction);
    }
  } catch (err) {
    const ref = recordError({
      where: describeInteraction(interaction),
      guildId: interaction.guildId ?? null,
      userId: interaction.user?.id ?? null,
      error: err,
    });
    console.error(`[${ref}] Error handling ${describeInteraction(interaction)}:`, err);
    if (interaction.isRepliable()) {
      const msg = ephemeral(`${friendlyError(err)}\n-# Reference: \`${ref}\` (admins can look it up with \`/errorlog\`)`);
      if (interaction.replied || interaction.deferred) await interaction.followUp(msg).catch(() => {});
      else await interaction.reply(msg).catch(() => {});
    }
  }
});

// Anything that escapes a handler (a timer, a background task) is logged instead of silently lost.
process.on('unhandledRejection', (reason) => {
  const ref = recordError({ where: 'background task (unhandled rejection)', error: reason });
  console.error(`[${ref}] Unhandled promise rejection:`, reason);
});
client.on(Events.Error, (err) => {
  const ref = recordError({ where: 'Discord client error', error: err });
  console.error(`[${ref}] Discord client error:`, err);
});

client.login(DISCORD_TOKEN);
