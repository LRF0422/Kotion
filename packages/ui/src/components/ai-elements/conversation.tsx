/**
 * AI Elements — Conversation
 *
 * Adapted from the shadcn/ui "AI Elements" conversation primitive for this
 * repository: the scroll model is the host's existing `useAutoScroll` hook, so
 * the chat keeps its "follow while the answer streams, stop following as soon
 * as the reader scrolls up" behaviour (including the jump-to-bottom affordance).
 *
 * API stays compatible with the upstream component:
 *   <Conversation>
 *     <ConversationContent>…</ConversationContent>
 *     <ConversationScrollButton />
 *   </Conversation>
 */

import React, {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";

import { ArrowDown } from "@kn/icon";

import { Button } from "../ui/button";
import { useAutoScroll } from "../../hooks/use-auto-scroll";
import { cn } from "../../lib/utils";

type ConversationContextValue = {
  isAtBottom: boolean;
  scrollToBottom: () => void;
  disableAutoScroll: () => void;
  scrollRef: React.RefObject<HTMLDivElement>;
};

const ConversationContext = createContext<ConversationContextValue | null>(null);

export const useConversation = () => {
  const context = useContext(ConversationContext);
  if (!context) {
    throw new Error("Conversation components must be used within Conversation");
  }
  return context;
};

export type ConversationProps = HTMLAttributes<HTMLDivElement>;

export const Conversation = ({ className, children, ...props }: ConversationProps) => {
  const { scrollRef, isAtBottom, scrollToBottom, disableAutoScroll } = useAutoScroll({
    // The hook re-runs its follow logic whenever this node changes. Passing the
    // rendered children (as ChatMessageList did) keeps that behaviour.
    content: children,
  });

  const value = useMemo<ConversationContextValue>(
    () => ({
      scrollRef,
      isAtBottom,
      scrollToBottom,
      disableAutoScroll,
    }),
    [scrollRef, isAtBottom, scrollToBottom, disableAutoScroll],
  );

  return (
    <ConversationContext.Provider value={value}>
      <div
        role="log"
        className={cn("relative flex min-h-0 w-full flex-1 flex-col overflow-hidden", className)}
        {...props}
      >
        {children}
      </div>
    </ConversationContext.Provider>
  );
};

export type ConversationContentProps = HTMLAttributes<HTMLDivElement>;

export const ConversationContent = ({ className, ...props }: ConversationContentProps) => {
  const { scrollRef, disableAutoScroll } = useConversation();

  return (
    <div
      ref={scrollRef}
      onWheel={disableAutoScroll}
      onTouchMove={disableAutoScroll}
      className={cn("min-h-0 flex-1 overflow-y-auto overflow-x-hidden", className)}
      {...props}
    />
  );
};

export interface VirtualizedConversationProps<Data = unknown> {
  /** Ordered rows to render. */
  data: readonly Data[];
  /** Stable Virtuoso key for each row. */
  computeItemKey: (index: number, item: Data) => string | number;
  /** Render one row. Only rows in the viewport (plus overscan) mount. */
  itemContent: (index: number, item: Data) => ReactNode;
  /** Shown instead of the scroller when `data` is empty. */
  emptyContent?: ReactNode;
  /** Overlay content above the scroller (for example the scroll-to-bottom button). */
  children?: ReactNode;
  className?: string;
  /**
   * Changes whenever the last row's content grows. The scroller keeps following
   * the tail while the reader is at the bottom; this catches streaming text
   * growth, which changes an item's height without changing the item count.
   */
  followKey?: unknown;
  increaseViewportBy?: number | { top: number; bottom: number };
}

/**
 * ChatGPT-style virtualised transcript.
 *
 * Renders only the visible messages and follows the tail with Virtuoso's own
 * scroll state instead of the height-polling `useAutoScroll` hook. The
 * Conversation context is provided so `ConversationScrollButton` keeps working.
 */
export function VirtualizedConversation<Data = unknown>({
  data,
  computeItemKey,
  itemContent,
  emptyContent,
  children,
  className,
  followKey,
  increaseViewportBy = { top: 400, bottom: 600 },
}: VirtualizedConversationProps<Data>) {
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const isAtBottomRef = useRef(true);

  const handleAtBottomChange = useCallback((atBottom: boolean) => {
    isAtBottomRef.current = atBottom;
    setIsAtBottom(atBottom);
  }, []);

  const scrollToBottom = useCallback(() => {
    virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end", behavior: "auto" });
    isAtBottomRef.current = true;
    setIsAtBottom(true);
  }, []);

  const disableAutoScroll = useCallback(() => {
    // Virtuoso follows only while its own at-bottom state is true; scrolling up
    // flips that state, so there is no separate flag to lower here.
  }, []);

  const handleScrollerRef = useCallback((node: HTMLElement | Window | null) => {
    scrollRef.current = typeof HTMLElement !== "undefined" && node instanceof HTMLElement
      ? (node as HTMLDivElement)
      : null;
  }, []);

  // `followOutput` fires when the row count changes. A streaming answer grows
  // an existing row instead, so nudge Virtuoso once per frame while following.
  useLayoutEffect(() => {
    if (!isAtBottomRef.current) return;
    const frame = requestAnimationFrame(() => {
      if (isAtBottomRef.current) virtuosoRef.current?.autoscrollToBottom();
    });
    return () => cancelAnimationFrame(frame);
  }, [data, followKey]);

  const contextValue = useMemo<ConversationContextValue>(
    () => ({ scrollRef, isAtBottom, scrollToBottom, disableAutoScroll }),
    [isAtBottom, scrollToBottom, disableAutoScroll],
  );

  const followOutput = useCallback(
    (atBottom: boolean) => (atBottom ? ("auto" as const) : false),
    [],
  );

  return (
    <ConversationContext.Provider value={contextValue}>
      <div
        role="log"
        className={cn(
          "relative flex min-h-0 w-full flex-1 flex-col overflow-hidden",
          className,
        )}
      >
        {data.length === 0 ? (
          <div className="flex min-h-0 flex-1 flex-col">{emptyContent}</div>
        ) : (
          <div className="min-h-0 flex-1">
            <Virtuoso
              ref={virtuosoRef}
              data={data}
              computeItemKey={computeItemKey}
              itemContent={itemContent}
              style={{ height: "100%", overflowX: "hidden" }}
              scrollerRef={handleScrollerRef}
              followOutput={followOutput}
              atBottomStateChange={handleAtBottomChange}
              atBottomThreshold={20}
              increaseViewportBy={increaseViewportBy}
              initialTopMostItemIndex={{ index: "LAST", align: "end" }}
            />
          </div>
        )}
        {children}
      </div>
    </ConversationContext.Provider>
  );
}

export type ConversationEmptyStateProps = HTMLAttributes<HTMLDivElement> & {
  title?: string;
  description?: string;
  icon?: ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title = "No messages yet",
  description = "Start a conversation to see messages here",
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className,
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{title}</h3>
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = React.ComponentProps<typeof Button> & {
  /** Localized accessible label for the jump-to-bottom affordance. */
  label?: string;
};

export const ConversationScrollButton = ({
  className,
  label,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, scrollToBottom } = useConversation();

  const handleScrollToBottom = useCallback(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  if (isAtBottom) return null;

  return (
    <Button
      className={cn(
        "absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full shadow-md",
        className,
      )}
      onClick={handleScrollToBottom}
      size="icon"
      type="button"
      variant="outline"
      aria-label={label ?? "Scroll to bottom"}
      {...props}
    >
      <ArrowDown className="size-4" />
    </Button>
  );
};

Conversation.displayName = "Conversation";
ConversationContent.displayName = "ConversationContent";
ConversationEmptyState.displayName = "ConversationEmptyState";
ConversationScrollButton.displayName = "ConversationScrollButton";
