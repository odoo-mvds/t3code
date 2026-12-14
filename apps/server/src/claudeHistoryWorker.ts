// oxlint-disable effecttsgo/node-builtin-import -- A plain script: it also runs outside the server's Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import {
  type ForkSessionOptions,
  forkSession,
  getSessionMessages,
} from "@anthropic-ai/claude-agent-sdk";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Bundled import.meta.main is always true; imports must have no side effects.
const decodeHistoryOptions = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      dir: Schema.optionalKey(Schema.String),
      includeSystemMessages: Schema.optionalKey(Schema.Boolean),
      upToMessageId: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
    }),
  ),
);

const decodeTranscriptEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      uuid: Schema.optionalKey(Schema.String),
      forkedFrom: Schema.optionalKey(
        Schema.Struct({ sessionId: Schema.String, messageUuid: Schema.String }),
      ),
    }),
  ),
);

const CLAUDE_SESSION_ID = /^[0-9a-f-]{36}$/i;

function claudeTranscriptFile(sessionId: string): string | undefined {
  // The id can come from a transcript line, and it becomes a file name.
  if (!CLAUDE_SESSION_ID.test(sessionId)) return undefined;
  const projectsDir = NodePath.join(
    process.env.CLAUDE_CONFIG_DIR ?? NodePath.join(NodeOS.homedir(), ".claude"),
    "projects",
  );
  try {
    return NodeFS.readdirSync(projectsDir)
      .map((project) => NodePath.join(projectsDir, project, `${sessionId}.jsonl`))
      .find((file) => NodeFS.existsSync(file));
  } catch {
    return undefined;
  }
}

/** The uuid a message has in this session. `forkSession` gives every copied message a new uuid
 * and keeps the old one in `forkedFrom`, so an id recorded before a fork is traced through the
 * sessions this one was forked from. */
export async function claudeMessageIdInSession(
  sessionId: string,
  messageId: string,
): Promise<string | undefined> {
  const file = claudeTranscriptFile(sessionId);
  if (file === undefined) return undefined;
  const scan = async (id: string) => {
    let forkedFromSessionId: string | undefined;
    const input = NodeFS.createReadStream(file);
    try {
      for await (const line of NodeReadline.createInterface({ input, crlfDelay: Infinity })) {
        // Transcripts reach hundreds of MB, so only lines that can answer are parsed.
        if (
          !line.includes(id) &&
          (forkedFromSessionId !== undefined || !line.includes('"forkedFrom"'))
        ) {
          continue;
        }
        const entry = Option.getOrUndefined(decodeTranscriptEntry(line));
        if (entry?.uuid === undefined) continue;
        if (entry.uuid === id || entry.forkedFrom?.messageUuid === id) return { id: entry.uuid };
        forkedFromSessionId ??= entry.forkedFrom?.sessionId;
      }
    } finally {
      input.destroy();
    }
    return { forkedFromSessionId };
  };
  const own = await scan(messageId);
  if (own.id !== undefined || own.forkedFromSessionId === undefined) return own.id;
  const inSource = await claudeMessageIdInSession(own.forkedFromSessionId, messageId);
  // An id the source holds unchanged was already looked for above: this fork ends before it.
  return inSource === undefined || inSource === messageId ? undefined : (await scan(inSource)).id;
}

/** `forkSession`, for an `upToMessageId` that may have been recorded before an earlier fork. */
export async function forkClaudeSession(sessionId: string, options: ForkSessionOptions) {
  try {
    return await forkSession(sessionId, options);
  } catch (error) {
    const { upToMessageId } = options;
    const current =
      upToMessageId === undefined
        ? undefined
        : await claudeMessageIdInSession(sessionId, upToMessageId);
    if (current === undefined || current === upToMessageId) throw error;
    return forkSession(sessionId, { ...options, upToMessageId: current });
  }
}

export async function runClaudeHistoryWorker(
  method: string | undefined,
  sessionId: string | undefined,
  rawOptions: string | undefined,
): Promise<void> {
  const options = decodeHistoryOptions(rawOptions ?? "{}");
  if (!sessionId) throw new Error("Claude history session id is required.");
  const result =
    method === "getSessionMessages"
      ? await getSessionMessages(sessionId, options)
      : method === "messageIdInSession"
        ? { messageId: await claudeMessageIdInSession(sessionId, options.upToMessageId ?? "") }
        : method === "forkSession"
          ? await forkClaudeSession(sessionId, options).then(async (forked) => {
              const headMessageId = await getSessionMessages(forked.sessionId, options)
                .then((messages) => messages.at(-1)?.uuid)
                .catch(() => undefined);
              return headMessageId === undefined ? forked : { ...forked, headMessageId };
            })
          : (() => {
              throw new Error("Unknown Claude history operation.");
            })();
  process.stdout.write(JSON.stringify(result));
}
