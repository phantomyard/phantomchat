import {createRoot, createSignal} from 'solid-js';
import {render} from 'solid-js/web';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import VerticalVirtualList, {VerticalVirtualListItemProps} from '@components/verticalVirtualList';

const ITEM_HEIGHT = 72;

describe('VerticalVirtualList reorder bursts', () => {
  let now: number;
  let host: HTMLElement;
  let dispose: () => void;
  let setList: (list: string[]) => void;
  const rows = new Map<string, VerticalVirtualListItemProps<string>>();

  beforeEach(() => {
    now = 10_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    host = document.createElement('div');
    document.body.append(host);
    rows.clear();

    const ListItem = (props: VerticalVirtualListItemProps<string>) => {
      rows.set(props.item, props);
      return <li />;
    };

    dispose = createRoot((disposeRoot) => {
      const [list, _setList] = createSignal(['a', 'b', 'c']);
      setList = _setList;
      const unmount = render(() => (
        <VerticalVirtualList
          ref={() => {}}
          list={list()}
          ListItem={ListItem}
          scrollableHost={host}
          itemHeight={ITEM_HEIGHT}
          thresholdPadding={ITEM_HEIGHT * 10}
          animate={true}
        />
      ), host);
      return () => {
        unmount();
        disposeRoot();
      };
    });
  });

  afterEach(() => {
    dispose();
    host.remove();
    vi.restoreAllMocks();
  });

  it('animates a reorder that follows a quiet list', () => {
    now += 5_000;
    setList(['b', 'a', 'c']);

    expect(rows.get('a').animating).toBe(true);
  });

  it('moves rows straight to their places when reorders come in a burst', () => {
    now += 5_000;
    setList(['b', 'a', 'c']);
    now += 50;
    setList(['c', 'b', 'a']);

    for(const [item, idx] of [['c', 0], ['b', 1], ['a', 2]] as const) {
      expect(rows.get(item).animating).toBe(false);
      expect(rows.get(item).top).toBe(idx * ITEM_HEIGHT);
    }
  });

  it('animates again once the burst is over', () => {
    now += 5_000;
    setList(['b', 'a', 'c']);
    now += 50;
    setList(['c', 'b', 'a']);
    now += 1_000;
    setList(['a', 'b', 'c']);

    expect(rows.get('a').animating).toBe(true);
  });
});
