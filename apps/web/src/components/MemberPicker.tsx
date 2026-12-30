import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type TouchEvent } from 'react';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { Button, TextInput } from '@/ds';
import type { MemberPickerOption, MemberPickerState } from '@/mocks/types';
import styles from './MemberPicker.module.css';

export const PICKER_ROWS = 8;
export const PICKER_OVERSCAN = 5;
const ROW_PX = 36;
const LOAD_THRESHOLD = 5;
const MAX_QUERY = 100;
/** A tap may move this far; more is a touch scroll. */
const TAP_SLOP_PX = 8;
const LOAD_MORE_LABEL = 'Load more people';

/** A person in the list. `detail` is a muted extra (a provider's stable id); `disabledReason` makes it unselectable. */
export interface PickerOption extends MemberPickerOption {
  detail?: string;
  disabledReason?: string;
}

/** The words of the picker; the defaults are the org member picker's. */
export interface PickerCopy {
  placeholder: string;
  listLabel: string;
  loading: string;
  loadError: string;
  noMatch: (query: string) => string;
  /** No search text and nothing to list. */
  empty: string;
  total: (count: number) => string;
  picked: (option: PickerOption) => string;
}

const defaultLabel = (o: PickerOption) => (o.handle ? `${o.name} (${o.handle})` : o.name);

export interface MemberPickerProps {
  id?: string;
  query: string;
  onQueryChange: (q: string) => void;
  options: PickerOption[];
  total: number;
  hasMore: boolean;
  state: MemberPickerState;
  picked: PickerOption | null;
  onPick: (o: PickerOption) => void;
  onLoadMore: () => void;
  orgName: string;
  invalid?: boolean;
  describedBy?: string;
  /** Another kind of person than an org member: its words. */
  copy?: Partial<PickerCopy>;
  /** The field shows its value and nothing opens (saving, or nothing to choose from). */
  readOnly?: boolean;
  /** The list never opens, but typing still reports. */
  closed?: boolean;
}

/** True when more people should load: hasMore, not already loading, and the last rendered index within `threshold` rows of the end. */
export function shouldLoadMore(a: {
  lastRenderedIndex: number;
  loadedCount: number;
  hasMore: boolean;
  loading: boolean;
  threshold?: number;
}): boolean {
  const { lastRenderedIndex, loadedCount, hasMore, loading, threshold = LOAD_THRESHOLD } = a;
  if (!hasMore || loading || loadedCount <= 0) return false;
  return lastRenderedIndex >= loadedCount - 1 - threshold;
}

/** A controlled combobox over a server-searched, paged, virtualized list. It never filters: the route owns the search. */
export function MemberPicker(p: MemberPickerProps) {
  const { options, hasMore, state, query, picked } = p;
  const copy: PickerCopy = {
    placeholder: 'Search by name or handle',
    listLabel: 'People',
    loading: 'Loading people…',
    loadError: 'Could not load people.',
    noMatch: (q) => `No member matches "${q}".`,
    empty: `Everyone in ${p.orgName} already has a role here.`,
    total: (n) => `${n} people`,
    picked: defaultLabel,
    ...p.copy,
  };
  const inert = p.readOnly === true || p.closed === true;
  const autoId = useId();
  const id = p.id ?? `${autoId}-picker`;
  const listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prevCount = useRef(options.length);
  const requestedAt = useRef(-1);
  const focusAfterLoad = useRef<number | null>(null);
  const [moreLoaded, setMoreLoaded] = useState(0);
  // A list scrolled by arrow keys, Home or End must not page by itself: "Load more people" would be gone on arrival.
  const [scrolledByKeys, setScrolledByKeys] = useState(false);
  const scrolledByUser = () => setScrolledByKeys(false);
  // Pressing an option is a pick, not a scroll: paging there would replace "Load more people" before its click.
  // Other buttons pick nothing (the middle one starts autoscroll).
  const pressedScrollBox = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button === 0 && e.target instanceof Element && e.target.closest('[role="option"]')) return;
    scrolledByUser();
  };
  const touchStartY = useRef(0);
  const startedTouch = (e: TouchEvent<HTMLDivElement>) => {
    touchStartY.current = e.touches[0]?.clientY ?? 0;
  };
  const movedTouch = (e: TouchEvent<HTMLDivElement>) => {
    const y = e.touches[0]?.clientY;
    if (y !== undefined && Math.abs(y - touchStartY.current) > TAP_SLOP_PX) scrolledByUser();
  };

  const busy = state.kind === 'loadingMore' || state.kind === 'searching' || state.kind === 'loading';
  const endRow = hasMore && options.length > 0;
  const count = options.length + (endRow ? 1 : 0);
  const loadMoreIndex = endRow && state.kind === 'idle' ? options.length : -1;

  // The active option is always rendered, so aria-activedescendant never names an element that is not in the DOM.
  const activeRef = useRef(active);
  activeRef.current = active;
  const virtualizer = useVirtualizer({
    rangeExtractor: (range) => {
      const idx = defaultRangeExtractor(range);
      const a = activeRef.current;
      return a >= 0 && a < range.count && !idx.includes(a) ? [...idx, a].sort((x, y) => x - y) : idx;
    },
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_PX,
    overscan: PICKER_OVERSCAN,
  });
  const items = virtualizer.getVirtualItems();
  // The scroll window with overscan; the pinned active option does not count as scrolled to.
  const lastRendered = virtualizer.range?.endIndex ?? -1;

  // Scroll-driven paging: ask once per loaded count, and never while loading or after a failed page.
  useEffect(() => {
    if (!open || scrolledByKeys) return;
    const loading = busy || state.kind === 'error' || state.kind === 'loadMoreError';
    if (requestedAt.current === options.length) return;
    if (shouldLoadMore({ lastRenderedIndex: lastRendered, loadedCount: options.length, hasMore, loading })) {
      requestedAt.current = options.length;
      p.onLoadMore();
    }
  }, [open, scrolledByKeys, lastRendered, options.length, hasMore, busy, state.kind, p]);

  // A new search starts a new list: forget which page was asked for and any pending focus move.
  useEffect(() => {
    requestedAt.current = -1;
    focusAfterLoad.current = null;
  }, [query]);

  // Announce a loaded page and, after "Load more people", move the active option to the first new person.
  useEffect(() => {
    const before = prevCount.current;
    prevCount.current = options.length;
    if (options.length > before && before > 0) {
      setMoreLoaded(options.length - before);
      if (focusAfterLoad.current === before) {
        focusAfterLoad.current = null;
        setActive(before);
        virtualizer.scrollToIndex(before);
      }
    } else if (options.length !== before) {
      setMoreLoaded(0);
    }
  }, [options.length, virtualizer]);

  const optionId = (i: number) => `${id}-opt-${i}`;
  const moveTo = (i: number) => {
    if (count === 0) return;
    const next = Math.max(0, Math.min(count - 1, i));
    setScrolledByKeys(true);
    virtualizer.scrollToIndex(next);
    setActive(next);
  };
  const choose = (i: number) => {
    const o = options[i];
    if (o?.disabledReason) return;
    if (o) {
      p.onPick(o);
      setOpen(false);
      setActive(-1);
    } else if (i === loadMoreIndex) {
      focusAfterLoad.current = options.length;
      // Scrolling may already have asked for this page.
      if (requestedAt.current !== options.length) {
        requestedAt.current = options.length;
        p.onLoadMore();
      }
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (inert) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (!open) setOpen(true);
        moveTo(active + 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (!open) setOpen(true);
        moveTo(active < 0 ? 0 : active - 1);
        break;
      case 'Home':
        if (open) {
          e.preventDefault();
          moveTo(0);
        }
        break;
      case 'End':
        if (open) {
          e.preventDefault();
          moveTo(options.length - 1);
        }
        break;
      case 'Enter':
        if (open && active >= 0) {
          e.preventDefault();
          choose(active);
        }
        break;
      case 'Escape':
        if (open) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
        }
        break;
    }
  };

  const showValue = picked && query === '' ? copy.picked(picked) : query;
  const first = state.kind === 'loading' && options.length === 0;
  const failed = state.kind === 'error' && options.length === 0;
  const empty = state.kind === 'idle' && options.length === 0;
  const shown = open && !inert;
  const status =
    state.kind === 'searching'
      ? 'Searching…'
      : moreLoaded > 0
        ? `${moreLoaded} more people loaded`
        : options.length > 0
          ? copy.total(p.total)
          : '';

  return (
    <div className={styles.picker}>
      <TextInput
        id={id}
        role="combobox"
        aria-expanded={shown && count > 0}
        aria-controls={shown && count > 0 ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={shown && active >= 0 && count > 0 ? optionId(active) : undefined}
        aria-invalid={p.invalid ? true : undefined}
        aria-describedby={p.describedBy}
        autoComplete="off"
        maxLength={MAX_QUERY}
        readOnly={p.readOnly}
        placeholder={copy.placeholder}
        value={showValue}
        onChange={(e) => {
          setOpen(true);
          setActive(-1);
          p.onQueryChange(e.target.value);
        }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      <div role="status" className={styles.status}>
        {shown ? status : ''}
      </div>
      {shown && (
        <div className={styles.panel}>
          {first && <div className={styles.note}>{copy.loading}</div>}
          {failed && state.kind === 'error' && (
            <div className={styles.note}>
              {copy.loadError}
              <Button size="sm" onClick={state.onRetry}>
                Try again
              </Button>
            </div>
          )}
          {empty && <div className={styles.note}>{query.trim() ? copy.noMatch(query.trim()) : copy.empty}</div>}
          {count > 0 && (
            <div
              ref={scrollRef}
              className={styles.scroll}
              style={{ height: Math.min(count, PICKER_ROWS) * ROW_PX }}
              onWheel={scrolledByUser}
              onTouchStart={startedTouch}
              onTouchMove={movedTouch}
              onPointerDown={pressedScrollBox}
            >
              <div
                id={listId}
                role="listbox"
                aria-label={copy.listLabel}
                className={styles.list}
                style={{ height: virtualizer.getTotalSize() }}
              >
                {items.map((v) => {
                  const o = options[v.index];
                  const style = { height: ROW_PX, transform: `translateY(${v.start}px)` };
                  if (o) {
                    return (
                      <div
                        key={o.userId}
                        id={optionId(v.index)}
                        role="option"
                        aria-selected={picked?.userId === o.userId}
                        aria-disabled={o.disabledReason ? true : undefined}
                        aria-setsize={p.total}
                        aria-posinset={v.index + 1}
                        className={styles.option}
                        data-active={v.index === active || undefined}
                        data-disabled={o.disabledReason ? true : undefined}
                        style={style}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => choose(v.index)}
                      >
                        <span className={styles.name} title={o.name}>
                          {o.name}
                        </span>
                        {o.handle && (
                          <span className={styles.handle} title={o.handle}>
                            {o.handle}
                          </span>
                        )}
                        {o.disabledReason && <span className={styles.reason}>{o.disabledReason}</span>}
                        {o.detail && <span className={styles.detail}>{o.detail}</span>}
                      </div>
                    );
                  }
                  if (state.kind === 'loadingMore') {
                    return (
                      <div key="end" role="presentation" className={styles.end} style={style}>
                        Loading…
                      </div>
                    );
                  }
                  if (state.kind === 'loadMoreError') {
                    return (
                      <div key="end" role="presentation" className={styles.end} style={style}>
                        Could not load more people.
                        <Button size="sm" onClick={state.onRetry}>
                          Try again
                        </Button>
                      </div>
                    );
                  }
                  return (
                    <div
                      key="end"
                      id={optionId(v.index)}
                      role="option"
                      aria-selected={false}
                      className={styles.option}
                      data-active={v.index === active || undefined}
                      style={style}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => choose(v.index)}
                    >
                      {LOAD_MORE_LABEL}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
