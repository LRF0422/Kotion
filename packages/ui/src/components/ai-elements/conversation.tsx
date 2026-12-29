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
  useEffect,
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

/** Distance from the tail (px) still treated as "at the bottom". */
const AT_BOTTOM_THRESHOLD = 20;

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
 * Renders only the visible messages and follows the tail while the reader is
 * at the bottom (streaming grows the last row without appending a row). Follow
 * intent is tracked from the reader's scroll direction instead of Virtuoso's
 * at-bottom state, which flips to false when a row grows. The Conversation
 * context is provided so `ConversationScrollButton` keeps working.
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
  // Follow intent belongs to the reader, not to Virtuoso's at-bottom flag.
  // Growing an existing row flips that flag to false with `SIZE_INCREASED`
  // even though the reader never left the tail; gating the follow nudges on it
  // made auto-follow stop on the first streamed token. Only an actual upward
  // scroll (scrollTop decreases) clears the intent; reaching the bottom again
  // (or pressing the jump button) restores it.
  const followRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const followFrameRef = useRef<number | null>(null);
  const scrollerCleanupRef = useRef<(() => void) | null>(null);
  const scrollerVisibleRef = useRef(true);

  const scheduleFollow = useCallback(() => {
    if (followFrameRef.current !== null) return;
    followFrameRef.current = requestAnimationFrame(() => {
      followFrameRef.current = null;
      if (!followRef.current) return;
      const element = scrollRef.current;
      if (!element) return;
      const bottom = element.scrollHeight - element.clientHeight;
      if (bottom - element.scrollTop <= 0.5) return;
      element.scrollTop = bottom;
    });
  }, []);

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    if (!element) return;
    // A `display: none` tab has no scroll box; its scroll position resets to
    // zero. Ignore those events so coming back to a followed tab is not
    // mistaken for the reader scrolling up.
    if (element.clientHeight === 0) {
      lastScrollTopRef.current = element.scrollTop;
      return;
    }
    const atBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight <= AT_BOTTOM_THRESHOLD;
    const previousTop = lastScrollTopRef.current;
    lastScrollTopRef.current = element.scrollTop;

    if (atBottom) {
      followRef.current = true;
      setIsAtBottom(true);
      return;
    }
    // Height growth leaves scrollTop untouched (and fires no scroll event), so
    // only a decreasing scrollTop means the reader moved away from the tail.
    if (element.scrollTop < previousTop - 1) followRef.current = false;
    if (!followRef.current) setIsAtBottom(false);
  }, []);

  const scrollToBottom = useCallback(() => {
    followRef.current = true;
    setIsAtBottom(true);
    const element = scrollRef.current;
    if (element) {
      element.scrollTop = element.scrollHeight - element.clientHeight;
      lastScrollTopRef.current = element.scrollTop;
    }
    virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end", behavior: "auto" });
    scheduleFollow();
  }, [scheduleFollow]);

  const disableAutoScroll = useCallback(() => {
    // The scroller is owned by Virtuoso (it is not rendered through
    // ConversationContent), so its own wheel/touch handlers are not attached;
    // the scroll listener above already clears follow intent on an upward scroll.
  }, []);

  const handleScrollerRef = useCallback(
    (node: HTMLElement | Window | null) => {
      const element =
        typeof HTMLElement !== "undefined" && node instanceof HTMLElement ? node : null;
      if (element === scrollRef.current) return;
      scrollerCleanupRef.current?.();
      scrollerCleanupRef.current = null;
      scrollRef.current = element as HTMLDivElement;
      if (!element) return;

      // A fresh scroller (mount, or the list remounting after being emptied)
      // starts at the tail.
      followRef.current = true;
      lastScrollTopRef.current = element.scrollTop;
      scrollerVisibleRef.current = element.clientHeight > 0;
      setIsAtBottom(true);

      element.addEventListener("scroll", handleScroll, { passive: true });
      let resizeObserver: ResizeObserver | null = null;
      if (typeof ResizeObserver !== "undefined") {
        // Hidden tabs (`display: none`) and panel resizes change the viewport
        // without touching the content; returning to a tab should still land
        // on the tail when the reader was following it.
        resizeObserver = new ResizeObserver(() => {
          const visible = element.clientHeight > 0;
          const wasVisible = scrollerVisibleRef.current;
          scrollerVisibleRef.current = visible;
          if (!visible) return;
          if (!wasVisible) lastScrollTopRef.current = element.scrollTop;
          scheduleFollow();
        });
        resizeObserver.observe(element);
      }
      scrollerCleanupRef.current = () => {
        element.removeEventListener("scroll", handleScroll);
        resizeObserver?.disconnect();
      };
    },
    [handleScroll, scheduleFollow],
  );

  useEffect(
    () => () => {
      if (followFrameRef.current !== null) cancelAnimationFrame(followFrameRef.current);
    },
    [],
  );

  // New rows and streaming growth both arrive through this effect in the chat
  // panels; `totalListHeightChanged` below also catches async growth (images,
  // code blocks) and measurement-driven height changes.
  useLayoutEffect(() => {
    scheduleFollow();
  }, [data, followKey, scheduleFollow]);

  const handleTotalListHeightChanged = useCallback(() => {
    scheduleFollow();
  }, [scheduleFollow]);

  const contextValue = useMemo<ConversationContextValue>(
    () => ({ scrollRef, isAtBottom, scrollToBottom, disableAutoScroll }),
    [isAtBottom, scrollToBottom, disableAutoScroll],
  );

  const followOutput = useCallback(() => (followRef.current ? ("auto" as const) : false), []);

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
              atBottomThreshold={AT_BOTTOM_THRESHOLD}
              totalListHeightChanged={handleTotalListHeightChanged}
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
