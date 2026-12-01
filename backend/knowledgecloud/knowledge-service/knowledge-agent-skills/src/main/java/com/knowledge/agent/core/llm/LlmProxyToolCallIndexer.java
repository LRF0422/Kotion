package com.knowledge.agent.core.llm;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Synthesises a <b>stable</b> {@code tool_call.index} for providers that omit
 * it (contract G6 in {@code docs/design/client-hosted-agent/llm-proxy-contract.md}).
 *
 * <p>Why this exists: the client's {@code ToolCallAccumulator} groups fragments
 * by {@code index}. A missing index coerced to {@code 0} merges two concurrent
 * tool calls into one and produces broken arguments JSON; an index recomputed
 * per fragment splits one call into many. So this indexer assigns an index to
 * every call <em>once</em> and returns the same value for every later fragment
 * of that call.
 *
 * <p>Rules:
 * <ol>
 *   <li>a fragment with a known {@code id} keeps the index assigned to that id;</li>
 *   <li>a fragment with an {@code index} nobody claimed keeps that value verbatim
 *       (provider order is preserved for well-behaved providers);</li>
 *   <li>an {@code index} already owned by a <em>different</em> id means the
 *       provider is inconsistent — the new call gets a synthetic index instead of
 *       being merged into the existing one;</li>
 *   <li>a fragment with neither id nor index is treated as a continuation of the
 *       most recently allocated call. Allocating a fresh index for it would split
 *       a call's arguments across two calls, which is worse than the (rare) risk
 *       of attaching a brand-new nameless call to the previous one.</li>
 * </ol>
 *
 * <p>Not thread-safe: one instance per request, used only by the stream worker.
 */
public class LlmProxyToolCallIndexer {

    /** call id -> assigned index (insertion order = first-seen order). */
    private final Map<String, Integer> byId = new LinkedHashMap<>();

    /** assigned index -> owning key ({@code id} or {@code gen-N}). */
    private final Map<Integer, String> owners = new LinkedHashMap<>();

    private int nextSynthetic = 0;

    private int lastIndex = -1;

    private boolean warnedAboutAnonymousFragment;

    /**
     * @param id            upstream tool-call id, may be {@code null}/empty
     * @param upstreamIndex upstream index, may be {@code null}
     * @return the index to send to the client (never {@code null})
     */
    public int assign(String id, Integer upstreamIndex) {
        String key = blankToNull(id);

        if (key != null) {
            Integer known = byId.get(key);
            if (known != null) {
                return known;
            }
        }

        if (upstreamIndex != null) {
            String owner = owners.get(upstreamIndex);
            if (owner != null && (key == null || owner.equals(key))) {
                if (key != null) {
                    byId.put(key, upstreamIndex);
                }
                lastIndex = upstreamIndex;
                return upstreamIndex;
            }
            if (owner == null) {
                claim(upstreamIndex, key);
                return upstreamIndex;
            }
            // Owned by another call: fall through and allocate a synthetic index.
        }

        if (key == null && upstreamIndex == null && lastIndex >= 0) {
            // A 200-fragment stream must log once, not 200 times.
            warnedAboutAnonymousFragment = true;
            return lastIndex;
        }

        int assigned = allocate();
        claim(assigned, key);
        return assigned;
    }

    /** True when a fragment arrived with neither id nor index (provider quirk). */
    public boolean sawAnonymousFragment() {
        return warnedAboutAnonymousFragment;
    }

    /** Number of distinct tool calls indexed so far. */
    public int callCount() {
        return owners.size();
    }

    private void claim(int index, String key) {
        owners.put(index, key != null ? key : "gen-" + index);
        if (key != null) {
            byId.put(key, index);
        }
        lastIndex = index;
    }

    private int allocate() {
        while (owners.containsKey(nextSynthetic)) {
            nextSynthetic++;
        }
        return nextSynthetic++;
    }

    private static String blankToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}