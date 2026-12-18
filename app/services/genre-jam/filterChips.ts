// Chip bookkeeping for the Jam Builder's include/exclude sections, kept free of React so it can be tested.

export type FilterStatus = "none" | "include" | "exclude";

export interface FilterOption {
    id: string;
    name: string;
}

export interface FilterItem extends FilterOption {
    status: FilterStatus;
}

// A tap cycles none -> include -> exclude -> none.
export function nextStatus(s: FilterStatus): FilterStatus {
    return s === "none" ? "include" : s === "include" ? "exclude" : "none";
}

// Case-insensitive "name contains query". An empty query matches everything.
export function filterByName<T extends FilterOption>(options: T[], query: string): T[] {
    const q = query.trim().toLocaleLowerCase();
    return q === "" ? options : options.filter((o) => o.name.toLocaleLowerCase().includes(q));
}

// The chips a section shows for the current search. `items` holds what the section knows with each one's status;
// `matches` is what the search found, in display order. Anything picked (included or excluded) that the search
// didn't match comes first, so a pick never hides behind a search and can always be changed. The matches follow in
// their own order with their picked status, so tapping one changes it in place instead of moving it.
export function visibleChips(items: FilterItem[], matches: FilterOption[]): FilterItem[] {
    const byId = new Map(items.map((i) => [i.id, i]));
    const matchIds = new Set(matches.map((m) => m.id));
    return [
        ...items.filter((i) => i.status !== "none" && !matchIds.has(i.id)),
        ...matches.map((m) => ({ id: m.id, name: m.name, status: byId.get(m.id)?.status ?? "none" })),
    ];
}

// Applies a tap on `chip`. A chip the section doesn't hold yet (a search result) joins it as included. With
// `dropUnpicked`, a chip cycled back to none leaves `items`, so a section fed by search keeps only its picks
// rather than everything ever shown.
export function cycleChip(items: FilterItem[], chip: FilterOption, dropUnpicked: boolean): FilterItem[] {
    if (!items.some((i) => i.id === chip.id)) {
        return [...items, { id: chip.id, name: chip.name, status: "include" }];
    }
    const cycled = items.map((i) => (i.id === chip.id ? { ...i, status: nextStatus(i.status) } : i));
    return dropUnpicked ? cycled.filter((i) => i.status !== "none") : cycled;
}
