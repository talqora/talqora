import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
    type RefObject,
} from 'react';
import styles from './style.module.scss';

// 虚拟列表:只渲染视口内(+overscan)的行,总高度用 spacer 撑开。
// 联系人数 / 消息数无上限,一次性渲染全量 DOM 会让滚动和内存都崩,必须做窗口化。
//
// 两种模式:
//  - 定高(itemHeight):零测量开销,联系人等行高一致的列表用它;
//  - 变高(estimateItemHeight):先用估算高度排版,再用 ResizeObserver 回填真实高度
//    (聊天消息:文本换行、图片、时间分隔行高度都不同)。高度按 getItemKey 缓存,
//    因此「向上加载历史」插入新行时,已测量行不会重新测量。
interface VirtualListProps<T> {
    items: T[];
    /** 定高模式:每行像素高度 */
    itemHeight?: number;
    /** 变高模式:首屏估算高度(实际高度由 ResizeObserver 回填) */
    estimateItemHeight?: number;
    overscan?: number; // 视口外额外渲染的行数,避免快速滚动露白
    className?: string;
    renderItem: (item: T, index: number) => ReactNode;
    /** 列表项稳定 key(变高模式必传,用于跨插入复用已测量高度) */
    getItemKey?: (item: T, index: number) => string | number;
    onReachEnd?: () => void; // 滚动到接近底部时触发(懒加载下一页)
    onReachStart?: () => void; // 向上滚动到接近顶部时触发(聊天加载更早消息)
    footer?: ReactNode;
    /** 外部需要控制滚动(贴底/位置锚定)时传入 */
    containerRef?: RefObject<HTMLDivElement | null>;
}

// 测量键编码:区分数字与字符串 key,避免 1 与 "1" 撞车
const encodeKey = (k: string | number) => (typeof k === 'number' ? `n:${k}` : `s:${k}`);
const decodeKey = (raw: string): string | number =>
    raw.startsWith('n:') ? Number(raw.slice(2)) : raw.slice(2);

function VirtualList<T>({
    items,
    itemHeight,
    estimateItemHeight,
    overscan = 6,
    className,
    renderItem,
    getItemKey,
    onReachEnd,
    onReachStart,
    footer,
    containerRef,
}: VirtualListProps<T>) {
    const innerRef = useRef<HTMLDivElement>(null);
    const scrollRef = containerRef ?? innerRef;

    const dynamic = itemHeight == null;
    const estimate = itemHeight ?? estimateItemHeight ?? 60;

    const [range, setRange] = useState({ start: 0, end: Math.min(items.length, 20) });
    // 变高模式的行高缓存:key -> 实测高度。未测量的行按 estimate 计算偏移。
    const heights = useRef(new Map<string | number, number>());
    // 测量回填版本号:变了就重算 offsets(只靠 range 变化不够——测量可能不改变可见区间)
    const [heightVer, bumpVersion] = useState(0);

    // 回调放 ref:避免父组件每次渲染换引用导致 recompute 反复重建
    const reachEndRef = useRef(onReachEnd);
    reachEndRef.current = onReachEnd;
    const reachStartRef = useRef(onReachStart);
    reachStartRef.current = onReachStart;

    const keyOf = useCallback(
        (item: T, index: number) => (getItemKey ? getItemKey(item, index) : index),
        [getItemKey],
    );

    // 前缀和:offsets[i] = 第 i 行的顶部偏移;total = 内容总高度
    const { offsets, total } = useMemo(() => {
        void heightVer; // 依赖它:测量回填后必须重算前缀和(高度存在 ref 里,eslint 看不到)
        if (!dynamic) {
            return { offsets: null as number[] | null, total: items.length * estimate };
        }
        const off = new Array<number>(items.length);
        let sum = 0;
        for (let i = 0; i < items.length; i++) {
            off[i] = sum;
            sum += heights.current.get(keyOf(items[i], i)) ?? estimate;
        }
        return { offsets: off, total: sum };
    }, [items, dynamic, estimate, keyOf, heightVer]);

    const prevTop = useRef(0);

    const recompute = useCallback(() => {
        const el = scrollRef.current;
        if (!el) return;
        const top = el.scrollTop;
        const viewport = el.clientHeight || 1;

        let start: number;
        let end: number;
        if (!dynamic) {
            start = Math.max(0, Math.floor(top / estimate) - overscan);
            end = Math.min(items.length, start + Math.ceil(viewport / estimate) + overscan * 2);
        } else {
            // 二分找到视口顶部所在行
            let lo = 0;
            let hi = items.length - 1;
            let first = 0;
            while (lo <= hi) {
                const mid = (lo + hi) >> 1;
                if (offsets![mid] <= top) {
                    first = mid;
                    lo = mid + 1;
                } else {
                    hi = mid - 1;
                }
            }
            start = Math.max(0, first - overscan);
            let i = first;
            while (i < items.length && offsets![i] < top + viewport) i++;
            end = Math.min(items.length, i + overscan);
        }

        setRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));

        // 距底部不足 3 行时预取下一页
        if (top + viewport >= total - estimate * 3) {
            reachEndRef.current?.();
        }
        // 向上滚动到接近顶部:加载更早(只在真正向上滚时触发,避免挂载瞬间就预取)
        if (top < estimate * 2 && top < prevTop.current) {
            reachStartRef.current?.();
        }
        prevTop.current = top;
    }, [dynamic, estimate, items.length, offsets, overscan, scrollRef, total]);

    // 变高模式:ResizeObserver 回填真实高度(observe 时会立即回调一次当前尺寸)
    const roRef = useRef<ResizeObserver | null>(null);
    useEffect(() => {
        if (!dynamic || typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver((entries) => {
            let changed = false;
            for (const entry of entries) {
                const el = entry.target as HTMLElement;
                const raw = el.dataset.vkey;
                if (!raw) continue;
                const key = decodeKey(raw);
                const h = el.offsetHeight;
                if (h > 0 && heights.current.get(key) !== h) {
                    heights.current.set(key, h);
                    changed = true;
                }
            }
            if (changed) bumpVersion((v) => v + 1);
        });
        roRef.current = ro;
        return () => {
            ro.disconnect();
            roRef.current = null;
        };
    }, [dynamic]);

    const measureRef = useCallback(
        (key: string | number) => (el: HTMLDivElement | null) => {
            if (!dynamic || !el) return;
            el.dataset.vkey = encodeKey(key);
            roRef.current?.observe(el);
        },
        [dynamic],
    );

    useEffect(() => {
        recompute();
        const el = scrollRef.current;
        if (!el || typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(() => recompute());
        ro.observe(el);
        return () => ro.disconnect();
    }, [recompute, scrollRef]);

    const rows = items.slice(range.start, range.end);

    return (
        <div ref={scrollRef} className={`${styles.scroll} ${className ?? ''}`} onScroll={recompute}>
            <div className={styles.spacer} style={{ height: total }}>
                {dynamic ? (
                    rows.map((item, i) => {
                        const index = range.start + i;
                        const key = keyOf(item, index);
                        return (
                            <div
                                key={key}
                                ref={measureRef(key)}
                                style={{ position: 'absolute', top: offsets![index], left: 0, right: 0 }}
                            >
                                {renderItem(item, index)}
                            </div>
                        );
                    })
                ) : (
                    <div style={{ transform: `translateY(${range.start * estimate}px)` }}>
                        {rows.map((item, i) => {
                            const index = range.start + i;
                            return <div key={keyOf(item, index)}>{renderItem(item, index)}</div>;
                        })}
                    </div>
                )}
            </div>
            {footer}
        </div>
    );
}

export default VirtualList;
