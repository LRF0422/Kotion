// @hidden
import { useCallback, useEffect, useRef, useState } from "react";

interface ScrollState {
    isAtBottom: boolean;
    autoScrollEnabled: boolean;
}

interface UseAutoScrollOptions {
    offset?: number;
    smooth?: boolean;
    content?: React.ReactNode;
}

export function useAutoScroll(options: UseAutoScrollOptions = {}) {
    const { offset = 20, smooth = false, content } = options;
    const scrollRef = useRef<HTMLDivElement>(null);
    const lastContentHeight = useRef(0);
    const lastScrollTop = useRef(0);
    const followRef = useRef(true);
    const frameRef = useRef<number | null>(null);

    const [scrollState, setScrollState] = useState<ScrollState>({
        isAtBottom: true,
        autoScrollEnabled: true,
    });
    // Consumers may render the scroller conditionally (for example only once a
    // log panel has lines), so track when the node actually appears instead of
    // binding listeners once on mount.
    const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);

    const checkIsAtBottom = useCallback(
        (element: HTMLElement) => {
            const { scrollTop, scrollHeight, clientHeight } = element;
            const distanceToBottom = Math.abs(
                scrollHeight - scrollTop - clientHeight
            );
            return distanceToBottom <= offset;
        },
        [offset]
    );

    const scrollToBottom = useCallback(
        (instant?: boolean) => {
            const element = scrollRef.current;
            if (!element) return;

            const targetScrollTop =
                element.scrollHeight - element.clientHeight;

            if (instant) {
                element.scrollTop = targetScrollTop;
            } else {
                element.scrollTo({
                    top: targetScrollTop,
                    behavior: smooth ? "smooth" : "auto",
                });
            }

            followRef.current = true;
            setScrollState((prev) =>
                prev.isAtBottom && prev.autoScrollEnabled
                    ? prev
                    : { isAtBottom: true, autoScrollEnabled: true }
            );
        },
        [smooth]
    );

    const handleScroll = useCallback(() => {
        const element = scrollRef.current;
        if (!element) return;

        const atBottom = checkIsAtBottom(element);
        const previousTop = lastScrollTop.current;
        lastScrollTop.current = element.scrollTop;

        if (atBottom) {
            followRef.current = true;
        } else if (element.scrollTop < previousTop - 1) {
            // Leaving the bottom by scrolling up stops following. Content
            // growth does not move scrollTop, so it must not clear the intent.
            followRef.current = false;
        }

        const enabled = atBottom || followRef.current;
        setScrollState((prev) =>
            prev.isAtBottom === atBottom && prev.autoScrollEnabled === enabled
                ? prev
                : { isAtBottom: atBottom, autoScrollEnabled: enabled }
        );
    }, [checkIsAtBottom]);

    const scheduleAutoScroll = useCallback(() => {
        if (frameRef.current !== null) return;
        frameRef.current = requestAnimationFrame(() => {
            frameRef.current = null;
            if (!followRef.current) return;
            scrollToBottom(true);
        });
    }, [scrollToBottom]);

    useEffect(
        () => () => {
            if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
        },
        []
    );

    useEffect(() => {
        setScrollElement(scrollRef.current);
    });

    useEffect(() => {
        if (!scrollElement) return;

        lastScrollTop.current = scrollElement.scrollTop;
        scrollElement.addEventListener("scroll", handleScroll, { passive: true });
        const mutationObserver = new MutationObserver(() => {
            if (followRef.current) scheduleAutoScroll();
        });
        mutationObserver.observe(scrollElement, {
            childList: true,
            subtree: true,
            characterData: true,
        });

        return () => {
            scrollElement.removeEventListener("scroll", handleScroll);
            mutationObserver.disconnect();
        };
    }, [scrollElement, handleScroll, scheduleAutoScroll]);

    // Auto-scroll when content changes
    useEffect(() => {
        const element = scrollRef.current;
        if (!element) return;

        const currentHeight = element.scrollHeight;
        const hasNewContent = currentHeight !== lastContentHeight.current;

        if (hasNewContent) {
            if (followRef.current) scheduleAutoScroll();
            lastContentHeight.current = currentHeight;
        }
    }, [content, scheduleAutoScroll]);

    const disableAutoScroll = useCallback(() => {
        const element = scrollRef.current;
        if (!element) return;
        const atBottom = checkIsAtBottom(element);

        // Only disable if not at bottom
        if (!atBottom) {
            followRef.current = false;
            setScrollState((prev) => ({
                ...prev,
                autoScrollEnabled: false,
            }));
        }
    }, [checkIsAtBottom]);

    const scrollToBottomPublic = useCallback(() => {
        scrollToBottom(false);
    }, [scrollToBottom]);

    return {
        scrollRef,
        isAtBottom: scrollState.isAtBottom,
        autoScrollEnabled: scrollState.autoScrollEnabled,
        scrollToBottom: scrollToBottomPublic,
        disableAutoScroll,
    };
}
