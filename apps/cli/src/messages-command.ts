/**
 * `sigaa messages [--unread] [--json]` and `sigaa messages show <id> [--json]`:
 * the Caixa Postal, read live. TS-only (the Python reference has no mailbox).
 * Nothing is sent, replied to or removed. Listing marks nothing; showing an
 * unread message marks it read, as SIGAA's portal does.
 */
import type { Message, MessageSummary } from "../../../packages/core/src/domain/models.js";
import { requireMailbox } from "../../../packages/sigaa-client/src/institutions/mailbox.js";
import type { Settings } from "../../../packages/credentials/src/settings.js";
import {
  type Credentials,
  credentials,
  EXIT_FAILURE,
  flag,
  guarded,
  JSON_FLAG,
  line,
  type LiveCommand,
  type LiveContext,
  type LiveHandler,
  type LiveIo,
  printJson,
  withClient,
} from "./live-commands.js";

const FAILURE_PREFIX = "message lookup failed";
const UNREAD_MARK = "*";
const READ_MARK = " ";
const SUBJECT_INDENT = "    ";

function printInbox(context: LiveIo, messages: MessageSummary[], unreadOnly: boolean): void {
  if (!messages.length) {
    line(context, unreadOnly ? "no unread messages" : "no messages");
    return;
  }
  for (const message of messages) {
    const mark = message.unread ? UNREAD_MARK : READ_MARK;
    line(context, `${mark} ${message.id}  ${message.date}  ${message.sender} / ${message.sender_unit}`);
    line(context, `${SUBJECT_INDENT}${message.subject}`);
  }
}

function printMessage(context: LiveIo, message: Message): void {
  line(context, message.subject);
  line(context, `De: ${message.sender} (${message.sender_unit})`);
  line(context, `Data: ${message.date}`);
  line(context);
  line(context, message.body.replace(/\n+$/, ""));
}

/** The institution check comes first, so an unsupported one never asks for credentials. */
function readMailbox(context: LiveContext, print: (found: Credentials) => Promise<number>): Promise<number> {
  requireMailbox((context.settings as Settings).institution);
  const found = credentials(context);
  if (found === null) return Promise.resolve(EXIT_FAILURE);
  return guarded(context, FAILURE_PREFIX, () => print(found));
}

const listMessages: LiveHandler = context => readMailbox(context, async found => {
  const unreadOnly = Boolean(context.values.unread);
  const inbox = await withClient(found, client => client.listMessages());
  const messages = unreadOnly ? inbox.filter(message => message.unread) : inbox;
  if (context.values.json) printJson(context, messages);
  else printInbox(context, messages, unreadOnly);
  return 0;
});

const showMessage: LiveHandler = context => readMailbox(context, async found => {
  const message = await withClient(found, client => client.getMessage(context.values.message_id as string));
  if (context.values.json) printJson(context, message);
  else printMessage(context, message);
  return 0;
});

export const MESSAGES_COMMAND: LiveCommand = {
  spec: {
    name: "messages",
    help: "Caixa Postal messages: list the inbox, or show one message (networked)",
    options: [flag("--unread", "list only unread messages"), JSON_FLAG],
    subcommands: [{
      name: "show",
      help: "show one message by its id; an unread message marks it read in SIGAA",
      options: [JSON_FLAG],
      positionals: [{ name: "message_id", help: "the id `sigaa messages` lists" }],
    }],
  },
  capability: null,
  run: listMessages,
  subcommandHandlers: { show: showMessage },
  runsWithoutSubcommand: true,
};
