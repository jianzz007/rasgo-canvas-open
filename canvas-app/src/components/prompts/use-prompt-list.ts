import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";

import { ALL_PROMPTS_OPTION, fetchPrompts } from "@/services/api/prompts";

export const PROMPT_PAGE_SIZE = 20;

export interface UsePromptListOptions {
    keyword: string;
    tags: string[];
    category: string;
    derivedCategory?: string;
    hideSensitive?: boolean;
    enabled?: boolean;
}

export function usePromptList({
    keyword,
    tags,
    category,
    derivedCategory,
    hideSensitive = false,
    enabled = true,
}: UsePromptListOptions) {
    const [debouncedKeyword, setDebouncedKeyword] = useState(keyword);
    useEffect(() => {
        const timer = setTimeout(() => setDebouncedKeyword(keyword), 300);
        return () => clearTimeout(timer);
    }, [keyword]);
    const query = useInfiniteQuery({
        queryKey: ["prompts", debouncedKeyword, tags, category, derivedCategory, hideSensitive],
        queryFn: ({ pageParam }) =>
            fetchPrompts({
                keyword: debouncedKeyword,
                tag: tags,
                category,
                derivedCategory,
                hideSensitive,
                page: pageParam,
                pageSize: PROMPT_PAGE_SIZE,
            }),
        initialPageParam: 1,
        getNextPageParam: (lastPage, pages) => {
            const loaded = pages.reduce((total, page) => total + page.items.length, 0);
            return loaded < lastPage.total ? pages.length + 1 : undefined;
        },
        enabled,
    });
    const firstPage = query.data?.pages[0];
    return {
        query,
        items: useMemo(() => query.data?.pages.flatMap((page) => page.items) || [], [query.data?.pages]),
        tags: useMemo(() => [ALL_PROMPTS_OPTION, ...(firstPage?.tags || [])], [firstPage?.tags]),
        categories: useMemo(() => [ALL_PROMPTS_OPTION, ...(firstPage?.categories || [])], [firstPage?.categories]),
        total: firstPage?.total || 0,
    };
}
