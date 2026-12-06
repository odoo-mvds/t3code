import { useEffect, useState } from "react";
import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { makeThreadRequestsResolvedAnnouncer } from "@t3tools/client-runtime/state/thread-requests";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import {
  type ComposerImageAttachment,
  DraftId,
  composerTargetKey,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { questionAttachmentDraftId } from "../../questionAttachments";
import { readComposerImageBytes } from "./composerAttachmentFiles";
import { MAX_COMPRESSIBLE_SOURCE_BYTES } from "../../lib/imageCompression";
import {
  adoptPreparedSubmissionRevision,
  getPreparingComposerImages,
  holdComposerSend,
  joinPreparedImagesToDraft,
  useSubmitAfterPreparingImages,
} from "./preparingComposerImages";
import {
  type LocalFilePathFallbackEntry,
  type LocalFilePathFallbackResult,
  useComposerAttachmentIntake,
} from "./useComposerAttachmentIntake";

const compression = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("../../lib/imageCompression", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/imageCompression")>()),
  prepareImageForAttachment: compression.prepare,
}));
vi.mock("../../hooks/showThreadUndoNotice", () => ({ showThreadUndoNotice: vi.fn() }));

type IntakeInput = Parameters<typeof useComposerAttachmentIntake>[0];
type Intake = ReturnType<typeof useComposerAttachmentIntake>;

function Harness({ input, ready }: { input: IntakeInput; ready: (value: Intake) => void }) {
  const intake = useComposerAttachmentIntake(input);
  useEffect(() => ready(intake));
  return null;
}

function SendProbe(props: {
  target: string;
  ready: (holdSend: ReturnType<typeof useSubmitAfterPreparingImages>) => void;
}) {
  const holdSend = useSubmitAfterPreparingImages(props.target, false, "", []);
  useEffect(() => props.ready(holdSend));
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

// A clipboard image arrives as a new File named image.png on every paste.
const pastedImage = (fill = 0) =>
  new File([new Uint8Array(100).fill(fill)], "image.png", { type: "image/png" });
// Compression shrinks an image, so the draft's copy no longer matches the pasted bytes; images
// with different pixels compress to different sizes.
const compress = async (source: File) => {
  const [firstByte = 0] = new Uint8Array(await source.arrayBuffer());
  return {
    ok: true as const,
    file: new File([new Uint8Array(60 + firstByte)], "image.png", { type: "image/png" }),
    recompressed: true as const,
  };
};
const visiblePreparing = (targetKey: string) =>
  getPreparingComposerImages(targetKey).filter((image) => !image.hidden);

it.each(["available", "full", "duplicate"] as const)(
  "finishes a cancelled question's screenshot and handles a waiting send (%s)",
  async (capacity) => {
    const store = useComposerDraftStore.getState();
    const environmentId = EnvironmentId.make(`intake-recovery-${capacity}`);
    const threadId = ThreadId.make("thread");
    const requestId = RuntimeRequestId.make("question");
    const target = scopeThreadRef(environmentId, threadId);
    const question = questionAttachmentDraftId(environmentId, threadId, requestId, "image");
    using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
    if (capacity !== "available") {
      store.addFiles(
        target,
        Array.from(
          { length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - (capacity === "duplicate" ? 1 : 0) },
          (_, index) => {
            const name = `notes-${index}.txt`;
            return {
              type: "file" as const,
              id: name,
              name,
              mimeType: "text/plain",
              sizeBytes: 1,
              file: new File(["a"], name, { type: "text/plain" }),
            };
          },
        ),
      );
    }
    if (capacity === "duplicate") {
      const { file } = await compress(pastedImage());
      await readComposerImageBytes(file);
      store.addImages(target, [
        {
          type: "image",
          id: "existing-image",
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          file,
          previewUrl: URL.createObjectURL(file),
        },
      ]);
    }
    const resumeCompression = deferred<void>();
    compression.prepare.mockReset().mockImplementation(async (file: File) => {
      await resumeCompression.promise;
      return compress(file);
    });
    const setThreadError = vi.fn();
    let intake!: Intake;
    let holdSend!: ReturnType<typeof useSubmitAfterPreparingImages>;
    const send = vi.fn();
    await using _screen = await render(
      <>
        <Harness
          input={{
            activeThreadId: threadId,
            activePendingProgress: null,
            activePendingIsResponding: false,
            pendingUserInputs: [],
            supportsQuestionAttachments: true,
            isLiteralPendingAnswer: true,
            projectSelectionRequired: false,
            questionAttachmentTarget: question,
            attachmentTargetKey: question,
            fileStagingLimit: null,
            promptRef: { current: "" },
            composerImagesRef: { current: [] },
            composerFilesRef: { current: [] },
            composerEditorRef: { current: null },
            isRevertingCheckpointRef: { current: false },
            setThreadError,
            countReservedAttachments: () => 0,
            addComposerImage: (image) => store.addImages(question, [image]),
            addComposerImagesToDraft: (images) => store.addImages(question, images),
            addComposerFilesToDraft: () => ({ addedIds: [], committedIds: [] }),
            removeComposerImageFromDraft: () => {},
            insertAttachmentReferences: () => false,
          }}
          ready={(value) => {
            intake = value;
          }}
        />
        {capacity !== "available" && (
          <SendProbe
            target={composerTargetKey(target)}
            ready={(value) => {
              holdSend = value;
            }}
          />
        )}
      </>,
    );
    const attaching = intake.addComposerAttachments([pastedImage()]);
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([{ id: requestId, status: "cancelled" }]);
    if (capacity !== "available") {
      expect(holdSend(send)).toBe(true);
    }
    await act(async () => {
      resumeCompression.resolve();
      await attaching;
    });

    if (capacity === "full") {
      expect(send).not.toHaveBeenCalled();
      expect(store.getComposerDraft(target)?.images).toEqual([]);
      expect(setThreadError).toHaveBeenLastCalledWith(
        threadId,
        expect.stringContaining("image.png could not be restored"),
      );
    } else if (capacity === "duplicate") {
      expect(send).toHaveBeenCalledOnce();
      expect(store.getComposerDraft(target)?.images.map(({ id }) => id)).toEqual([
        "existing-image",
      ]);
      expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);
    } else {
      expect(store.getComposerDraft(target)?.persistedAttachments).toEqual([
        expect.objectContaining({
          name: "image.png",
          dataUrl: expect.stringContaining("data:image/png;base64,"),
        }),
      ]);
      expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);
    }
  },
);

it("prepares a repeated paste without a tile, and still keeps a different image", async () => {
  const target = DraftId.make("intake-repeat-paste");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const firstCompression = deferred<void>();
  compression.prepare
    .mockReset()
    .mockImplementationOnce(async (file: File) => {
      await firstCompression.promise;
      return compress(file);
    })
    .mockImplementation(compress);
  const composerImagesRef = { current: [] as ComposerImageAttachment[] };
  const addImages = (images: ComposerImageAttachment[]) => {
    const ids = store.addImages(target, images);
    composerImagesRef.current =
      useComposerDraftStore.getState().getComposerDraft(target)?.images ?? [];
    return ids;
  };
  const input = {
    activeThreadId: ThreadId.make("thread"),
    activePendingProgress: null,
    activePendingIsResponding: false,
    pendingUserInputs: [],
    supportsQuestionAttachments: false,
    isLiteralPendingAnswer: false,
    projectSelectionRequired: false,
    questionAttachmentTarget: null,
    attachmentTargetKey: target,
    fileStagingLimit: null,
    promptRef: { current: "" },
    composerImagesRef,
    composerFilesRef: { current: [] },
    composerEditorRef: { current: null },
    isRevertingCheckpointRef: { current: false },
    setThreadError: () => {},
    countReservedAttachments: () =>
      composerImagesRef.current.length + getPreparingComposerImages(target).length,
    addComposerImage: (image) => addImages([image]),
    addComposerImagesToDraft: addImages,
    addComposerFilesToDraft: () => ({ addedIds: [], committedIds: [] }),
    removeComposerImageFromDraft: () => {},
    insertAttachmentReferences: () => false,
  } satisfies IntakeInput;
  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        intake = value;
      }}
    />,
  );

  const first = intake.addComposerAttachments([pastedImage()]);
  const whileCompressing = intake.addComposerAttachments([pastedImage()]);
  expect(visiblePreparing(target)).toHaveLength(1);
  await act(async () => {
    firstCompression.resolve();
    await Promise.all([first, whileCompressing]);
  });

  const afterCompression = intake.addComposerAttachments([pastedImage()]);
  expect(visiblePreparing(target)).toHaveLength(0);
  await act(() => afterCompression);
  expect(composerImagesRef.current).toHaveLength(1);

  // Same name, type and size, different pixels: it compresses differently and is kept.
  const different = intake.addComposerAttachments([pastedImage(7)]);
  expect(visiblePreparing(target)).toHaveLength(0);
  await act(() => different);
  expect(composerImagesRef.current).toHaveLength(2);
});

function oversizedFile(name: string, sizeBytes: number, type = "application/x-7z-compressed") {
  const file = new File(["x"], name, { type });
  Object.defineProperty(file, "size", { value: sizeBytes });
  return file;
}

it("falls back to local file paths when files exceed attachment limits or fail compression", async () => {
  const target = DraftId.make("intake-local-path-fallback");
  const threadId = ThreadId.make("thread");
  const limit = 1024 * 1024;
  const setThreadError = vi.fn();
  const addComposerFilesToDraft = vi.fn(() => ({ addedIds: [], committedIds: [] }));
  const pathsByFile = new Map<File, string>();
  const insertLocalFileFallbackPaths = vi.fn<
    (
      entries: ReadonlyArray<LocalFilePathFallbackEntry>,
      options: {
        readonly originTargetKey: string;
        readonly selection?: { start: number; end: number };
        readonly focus?: boolean;
        readonly joiningPreparedImages?: boolean;
        readonly isEntryLive?: (entry: LocalFilePathFallbackEntry) => boolean;
      },
    ) => Promise<LocalFilePathFallbackResult>
  >(async (entries) => ({
    status: "completed",
    insertedCount: entries.length,
    failedEntries: [],
  }));
  const input = {
    activeThreadId: threadId,
    activePendingProgress: null,
    activePendingIsResponding: false,
    pendingUserInputs: [],
    supportsQuestionAttachments: false,
    isLiteralPendingAnswer: false,
    projectSelectionRequired: false,
    questionAttachmentTarget: null,
    attachmentTargetKey: target,
    fileStagingLimit: limit,
    promptRef: { current: "" },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerEditorRef: { current: null },
    isRevertingCheckpointRef: { current: false },
    setThreadError,
    // Even at full attachment capacity, a local path fallback does not consume an upload slot.
    countReservedAttachments: () => PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
    addComposerImage: () => [],
    addComposerImagesToDraft: () => [],
    addComposerFilesToDraft,
    removeComposerImageFromDraft: () => {},
    insertAttachmentReferences: () => false,
    resolveLocalFileFallbackPath: (file) => pathsByFile.get(file) ?? null,
    insertLocalFileFallbackPaths,
  } satisfies IntakeInput;

  let intake!: Intake;
  await using _screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        intake = value;
      }}
    />,
  );

  // Oversized local archive and huge local image both route to local path insertion.
  const archive = oversizedFile("Fight Night Round 3 (USA).7z", limit + 1);
  const hugePng = oversizedFile("panorama.png", MAX_COMPRESSIBLE_SOURCE_BYTES + 1, "image/png");
  pathsByFile.set(archive, "/Users/test/Downloads/Fight Night Round 3 (USA).7z");
  pathsByFile.set(hugePng, "/Users/test/Pictures/panorama.png");

  const result = await act(() => intake.stageComposerAttachments([archive, hugePng]));
  expect(result).toEqual({ inserted: true, staged: 2 });
  expect(addComposerFilesToDraft).not.toHaveBeenCalled();
  expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);
  expect(insertLocalFileFallbackPaths).toHaveBeenLastCalledWith(
    [
      expect.objectContaining({
        path: "/Users/test/Downloads/Fight Night Round 3 (USA).7z",
        fallbackError: "'Fight Night Round 3 (USA).7z' exceeds the 1 MB attachment limit.",
      }),
      expect.objectContaining({
        path: "/Users/test/Pictures/panorama.png",
        fallbackError: "'panorama.png' is too large to attach, even after compression.",
      }),
    ],
    { originTargetKey: target },
  );

  // When fallback insertion fails (e.g. WSL path conversion fails), the original limit error surfaces.
  insertLocalFileFallbackPaths.mockResolvedValueOnce({
    status: "completed",
    insertedCount: 0,
    failedEntries: [
      {
        path: "/Users/test/Downloads/Fight Night Round 3 (USA).7z",
        fallbackError: "'Fight Night Round 3 (USA).7z' exceeds the 1 MB attachment limit.",
      },
    ],
  });
  const failed = await act(() => intake.stageComposerAttachments([archive]));
  expect(failed).toEqual({ inserted: false, staged: 0 });
  expect(setThreadError).toHaveBeenLastCalledWith(
    threadId,
    "'Fight Night Round 3 (USA).7z' exceeds the 1 MB attachment limit.",
  );

  // A synthetic oversized file (no local disk path) still fails with the attachment limit error.
  const synthetic = oversizedFile("synthetic.bin", limit + 1, "application/octet-stream");
  insertLocalFileFallbackPaths.mockClear();
  const nonLocal = await act(() => intake.stageComposerAttachments([synthetic]));
  expect(nonLocal).toEqual({ inserted: false, staged: 0 });
  expect(insertLocalFileFallbackPaths).not.toHaveBeenCalled();
  expect(setThreadError).toHaveBeenLastCalledWith(
    threadId,
    `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`,
  );
});

function QuestionSendProbe(props: {
  target: string;
  ready: (controls: {
    holdSend: ReturnType<typeof useSubmitAfterPreparingImages>;
    setAnswer: (next: string) => void;
  }) => void;
}) {
  const [answer, setAnswer] = useState("");
  const holdSend = useSubmitAfterPreparingImages(props.target, false, JSON.stringify([answer]), []);
  useEffect(() => props.ready({ holdSend, setAnswer }));
  return null;
}

it("preserves held draft and question sends on too-large image path fallback, and cancels when stale", async () => {
  const target = DraftId.make("intake-compressed-image-path-fallback");
  const threadId = ThreadId.make("thread");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  let resumeCompression = deferred<void>();
  compression.prepare.mockReset().mockImplementation(async () => {
    await resumeCompression.promise;
    return { ok: false as const, reason: "too-large" as const };
  });
  const setThreadError = vi.fn();
  let setAnswer!: (next: string) => void;
  let holdQuestionSend!: ReturnType<typeof useSubmitAfterPreparingImages>;
  let fallbackOutcome: "insert" | "stale" = "insert";
  const insertLocalFileFallbackPaths = vi.fn(
    async (
      entries: ReadonlyArray<LocalFilePathFallbackEntry>,
      options: {
        readonly originTargetKey: string;
        readonly readSelection?: () =>
          | {
              readonly value: string;
              readonly range: { readonly start: number; readonly end: number };
            }
          | undefined;
        readonly joiningPreparedImages?: boolean;
      },
    ): Promise<LocalFilePathFallbackResult> => {
      if (fallbackOutcome === "stale") return { status: "stale" };
      const nextText = entries.map((entry) => entry.path).join(" ");
      const write = () => {
        store.setPrompt(target, nextText);
        setAnswer(nextText);
      };
      if (options.joiningPreparedImages) {
        joinPreparedImagesToDraft(write);
        adoptPreparedSubmissionRevision(options.originTargetKey, JSON.stringify([nextText]));
      } else {
        write();
      }
      return { status: "completed", insertedCount: entries.length, failedEntries: [] };
    },
  );
  const captureAttachmentInsertion = vi.fn();
  const archive = oversizedFile("bundle.7z", 1024 * 1024 + 1);
  const gif = new File([new Uint8Array(256)], "huge.gif", { type: "image/gif" });
  const smallGif = new File([new Uint8Array(64)], "small.gif", { type: "image/gif" });
  const promptRef = { current: "Check hello" };
  let intake!: Intake;
  await using _screen = await render(
    <>
      <Harness
        input={{
          activeThreadId: threadId,
          activePendingProgress: null,
          activePendingIsResponding: false,
          pendingUserInputs: [],
          supportsQuestionAttachments: false,
          isLiteralPendingAnswer: false,
          projectSelectionRequired: false,
          questionAttachmentTarget: null,
          attachmentTargetKey: target,
          fileStagingLimit: 1024 * 1024,
          promptRef,
          composerImagesRef: { current: [] },
          composerFilesRef: { current: [] },
          composerEditorRef: {
            current: {
              captureAttachmentInsertion,
            } as unknown as IntakeInput["composerEditorRef"]["current"],
          },
          isRevertingCheckpointRef: { current: false },
          setThreadError,
          countReservedAttachments: () => 0,
          addComposerImage: () => [],
          addComposerImagesToDraft: () => [],
          addComposerFilesToDraft: () => ({ addedIds: [], committedIds: [] }),
          removeComposerImageFromDraft: () => {},
          insertAttachmentReferences: () => false,
          resolveLocalFileFallbackPath: (file) =>
            file === gif ? "/tmp/huge.gif" : file === archive ? "/tmp/bundle.7z" : null,
          insertLocalFileFallbackPaths,
        }}
        ready={(value) => {
          intake = value;
        }}
      />
      <QuestionSendProbe
        target={target}
        ready={(controls) => {
          holdQuestionSend = controls.holdSend;
          setAnswer = controls.setAnswer;
        }}
      />
    </>,
  );

  // Successful fallback preserves selection through compression and updates both draft prompt and
  // question revision without cancelling held sends.
  const attaching = intake.stageComposerAttachments([gif], { selection: { start: 6, end: 11 } });
  const draftHold = holdComposerSend(target);
  const questionSend = vi.fn();
  expect(draftHold).not.toBeNull();
  expect(holdQuestionSend(questionSend)).toBe(true);
  await act(async () => {
    resumeCompression.resolve();
    const result = await attaching;
    expect(result).toEqual({ inserted: true, staged: 1 });
  });
  expect(await draftHold).toEqual({ status: "ready" });
  expect(store.getComposerDraft(target)?.prompt).toBe("/tmp/huge.gif");
  expect(questionSend).toHaveBeenCalledOnce();
  expect(insertLocalFileFallbackPaths.mock.calls[0]?.[1].readSelection?.()).toEqual({
    value: "Check hello",
    range: { start: 6, end: 11 },
  });
  expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);

  // A synchronous oversized-file fallback skips captureAttachmentInsertion so a fast image in the
  // same batch does not dispatch onto the pre-fallback editor document.
  captureAttachmentInsertion.mockClear();
  compression.prepare.mockReset().mockResolvedValue({ ok: true, file: smallGif });
  const mixedResult = await act(() => intake.stageComposerAttachments([archive, smallGif]));
  expect(mixedResult.inserted).toBe(true);
  expect(captureAttachmentInsertion).not.toHaveBeenCalled();

  // When the fallback target went stale (e.g. switched drafts), the held send cancels instead of firing empty.
  fallbackOutcome = "stale";
  resumeCompression = deferred<void>();
  compression.prepare.mockReset().mockImplementation(async () => {
    await resumeCompression.promise;
    return { ok: false as const, reason: "too-large" as const };
  });
  store.setPrompt(target, "");
  const staleAttaching = intake.stageComposerAttachments([gif]);
  const staleHold = holdComposerSend(target);
  expect(staleHold).not.toBeNull();
  await act(async () => {
    resumeCompression.resolve();
    const result = await staleAttaching;
    expect(result).toEqual({ inserted: false, staged: 0 });
  });
  expect(await staleHold).toEqual({ status: "cancelled" });
  expect(setThreadError).toHaveBeenLastCalledWith(threadId, null);
});
