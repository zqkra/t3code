import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import { getUserQueuedThreadRuns } from "@t3tools/client-runtime/state/thread-workflows";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import { copySorted } from "@t3tools/shared/Array";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { useAssetUrls } from "../assets/assetUrls";
import ChatMarkdown from "../components/ChatMarkdown";
import {
  buildExpandedImagePreview,
  type ExpandedImagePreview,
} from "../components/chat/ExpandedImagePreview";
import type { OptimisticUserMessages } from "../components/chat/optimisticUserMessages";
import { AttachmentImage } from "../components/media/AttachmentImage";
import { cn } from "../lib/utils";
import { markdownProseDirection } from "../textDirection";
import {
  isImageAttachment,
  type ChatAttachment,
  type ChatImageAttachment,
  type ChatMessage,
} from "../types";
import {
  isHiddenCaptainInternalMessage,
  stripCaptainCharterPrefix,
  stripCaptainPendingUpdatesTail,
} from "./captainSendHook";

// Apply the same visibility rule before and after a queued turn reaches the timeline.
export function isHiddenCaptainUserMessage(
  message: Pick<ChatMessage, "text" | "createdBy" | "creationSource" | "context">,
): boolean {
  if (message.context?.guest) return false;
  return (
    message.createdBy === "agent" ||
    message.createdBy === "system" ||
    message.creationSource === "server" ||
    isHiddenCaptainInternalMessage(stripCaptainCharterPrefix(message.text))
  );
}

export type CaptainQueuedProjection = Parameters<typeof getUserQueuedThreadRuns>[0];

export function selectCaptainQueuedRuns(projection: CaptainQueuedProjection | null | undefined) {
  if (!projection || !Array.isArray(projection.runs) || !Array.isArray(projection.messages)) {
    return [];
  }
  return copySorted(
    getUserQueuedThreadRuns(projection),
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  ).map((run) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return {
      run,
      message,
      text: message?.context?.guest?.text ?? message?.text ?? "",
      attachments: message?.attachments ?? [],
    };
  });
}

interface Props {
  readonly environmentId: EnvironmentId;
  readonly projection: CaptainQueuedProjection | null;
  readonly committedIds: ReadonlySet<MessageId>;
  readonly optimisticMessages: OptimisticUserMessages["messages"];
  readonly handoff: OptimisticUserMessages["handoff"];
  readonly markdownCwd: string | undefined;
  readonly skills: ReadonlyArray<ProviderMentionSkill>;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}

export function CaptainQueuedMessages(props: Props) {
  const { projection, optimisticMessages, committedIds } = props;
  const queued = selectCaptainQueuedRuns(projection);
  // Queued runs already own a projection message. Only a turn item owns a timeline bubble.
  const acknowledged = new Set((projection?.messages ?? []).map((message) => message.id));
  const items = new Map<MessageId, { text: string; attachments: readonly ChatAttachment[] }>();
  for (const { message, text, attachments } of queued) {
    if (message && !committedIds.has(message.id) && !isHiddenCaptainUserMessage(message)) {
      items.set(message.id, { text, attachments });
    }
  }
  for (const message of optimisticMessages) {
    const { id, inputIntent, text, attachments } = message;
    if (
      inputIntent === "queued_turn" &&
      !acknowledged.has(id) &&
      !committedIds.has(id) &&
      !isHiddenCaptainUserMessage(message)
    ) {
      items.set(id, { text, attachments: attachments ?? [] });
    }
  }

  const resources = Array.from(items).flatMap(([id, item]) =>
    acknowledged.has(id)
      ? item.attachments.filter(isImageAttachment).map((image) => ({
          _tag: "attachment" as const,
          attachmentId: image.id,
        }))
      : [],
  );
  const urls = useAssetUrls(props.environmentId, resources);
  const byId = new Map(resources.map(({ attachmentId }, index) => [attachmentId, urls[index]]));
  if (!items.size) return null;

  return (
    <div className="t3-captains-queue chat-content-lane pb-4" aria-live="polite">
      <ol className="flex flex-col gap-1">
        {Array.from(items, ([id, item], index) => {
          const text = stripCaptainPendingUpdatesTail(stripCaptainCharterPrefix(item.text));
          const files = item.attachments.filter((attachment) => !isImageAttachment(attachment));
          const images = item.attachments
            .filter(isImageAttachment)
            .map<ChatImageAttachment>((image, i) => ({
              ...image,
              type: "image",
              previewUrl: image.previewUrl ?? props.handoff[id]?.[i] ?? byId.get(image.id) ?? "",
            }));
          const showText = text.trim() !== "" && !isAttachmentOnlyBootstrapPrompt(text);
          const hasBody = showText || files.length > 0;
          const lone = images.length === 1;
          return (
            <li key={id} className="t3-captains-queued flex justify-end">
              <div className="t3-captains-queue-bubble flex w-full min-w-0 flex-col items-end gap-1">
                {images.length > 0 && (
                  <div
                    className={cn(
                      "relative grid max-w-[80%] overflow-hidden rounded-2xl after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12",
                      index > 0 && "rounded-tr-md",
                      (hasBody || index < items.size - 1) && "rounded-br-md",
                      !lone && "w-80 gap-px bg-black/9 dark:bg-white/12",
                      images.length === 2 && "auto-rows-[12rem] grid-cols-2",
                      images.length === 3 && "auto-rows-[calc(6rem-0.5px)] grid-cols-[3fr_2fr]",
                      images.length > 3 && "auto-rows-[6rem] grid-cols-2",
                    )}
                  >
                    {images.map((image, i) => (
                      <button
                        key={image.id}
                        type="button"
                        disabled={!image.previewUrl}
                        className={cn(
                          "block overflow-hidden bg-background enabled:cursor-zoom-in",
                          images.length === 3 && i === 0 && "row-span-2",
                          images.length > 3 &&
                            images.length % 2 === 1 &&
                            i === images.length - 1 &&
                            "col-span-2",
                        )}
                        onClick={() => {
                          const preview = buildExpandedImagePreview(images, image.id);
                          if (preview) props.onImageExpand(preview);
                        }}
                      >
                        {image.previewUrl ? (
                          <AttachmentImage
                            name={image.name}
                            mimeType={image.mimeType}
                            src={image.previewUrl}
                            alt={image.name}
                            decoding="async"
                            className={cn(
                              "block transform-gpu",
                              lone
                                ? "h-auto max-h-48 w-auto min-w-6 max-w-full object-contain"
                                : "size-full object-cover",
                            )}
                          />
                        ) : (
                          <span className="flex h-48 max-w-full items-center justify-center text-xs">
                            {image.name}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
                {hasBody && (
                  <div
                    data-user-message-bubble=""
                    dir={markdownProseDirection(text)}
                    className={cn(
                      "relative min-w-0 max-w-[80%] rounded-2xl bg-message p-3 text-message-foreground",
                      (index > 0 || images.length > 0) && "rounded-tr-md",
                      index < items.size - 1 && "rounded-br-md",
                    )}
                  >
                    {files.map((file) => (
                      <div key={file.id} className="truncate text-sm">
                        {file.name}
                      </div>
                    ))}
                    {showText && (
                      <ChatMarkdown
                        text={text}
                        cwd={props.markdownCwd}
                        skills={props.skills}
                        className="text-message-foreground user-message-markdown"
                        lineBreaks
                        parseRawHtml={false}
                        extensions={{ userMessage: true, leadingWhitespace: true }}
                      />
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
