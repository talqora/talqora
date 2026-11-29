import { useCallback, useEffect, useRef, useState } from 'react';
import { createGroup } from '@/globalApi/groupApi';
import { getFriendListPage, searchFriends, type FriendPage } from '@/globalApi/friendApi';
import { buildServerUrl } from '@/utils/runtime';
import { defaultAvatar } from '@/assets/images';
import { useLang } from '@/i18n';
import styles from './style.module.scss';

export interface GroupCandidate {
    id: number;
    name: string;
    avatar: string;
}

interface Props {
    open: boolean;
    userId: number;
    onClose: () => void;
    onCreated: (conversationId: string) => void;
}

// 把 /user/getFriendList 的 map 形态统一成候选行(备注优先,其次用户名)。
const toCandidates = (d?: FriendPage): GroupCandidate[] => {
    if (!d) return [];
    const ids = d.friendId as unknown as Record<string, string | null>;
    return Object.keys(ids)
        .map((k) => {
            const id = Number(k);
            const info = d.friendInfo[id];
            return {
                id,
                name: (ids[k] ?? '') || info?.username || String(id),
                avatar: info?.avatar ? buildServerUrl(info.avatar) : defaultAvatar,
            };
        })
        .sort((a, b) => a.id - b.id);
};

// 分页按 id 合并,防止键集分页边界重复。
const mergeCandidates = (prev: GroupCandidate[], next: GroupCandidate[]): GroupCandidate[] => {
    const map = new Map<number, GroupCandidate>();
    for (const item of prev) map.set(item.id, item);
    for (const item of next) map.set(item.id, item);
    return [...map.values()].sort((a, b) => a.id - b.id);
};

const PAGE_SIZE = 50;

// 发起群聊:勾选好友 → 建群(微信「+」→ 发起群聊 的等价入口)。
// 好友按 friend_id 键集分页(首屏 50),滚动到底部/点「加载更多」再取下一页;
// 关键词搜索走服务端,不会把全量好友拉到内存。
function CreateGroupModal({ open, userId, onClose, onCreated }: Props) {
    const { t } = useLang();
    const [checked, setChecked] = useState<number[]>([]);
    const [name, setName] = useState('');
    const [keyword, setKeyword] = useState('');
    const [saving, setSaving] = useState(false);
    // 当前已加载的好友页;服务端搜索结果(关键词非空时)
    const [rows, setRows] = useState<GroupCandidate[]>([]);
    const [remoteResults, setRemoteResults] = useState<GroupCandidate[] | null>(null);
    const [searching, setSearching] = useState(false);
    const [loading, setLoading] = useState(false);
    const [hasMore, setHasMore] = useState(false);

    const cursorRef = useRef(0);
    const hasMoreRef = useRef(true);
    const loadingRef = useRef(false);
    const seqRef = useRef(0);

    const loadPage = useCallback((reset = false) => {
        if (!open || !userId) return;
        if (!reset && (loadingRef.current || !hasMoreRef.current)) return;

        loadingRef.current = true;
        setLoading(true);
        const seq = ++seqRef.current;
        const after = reset ? 0 : cursorRef.current;

        if (reset) {
            setRows([]);
            cursorRef.current = 0;
            hasMoreRef.current = true;
            setHasMore(true);
        }

        getFriendListPage(userId, after, PAGE_SIZE)
            .then((res) => {
                if (seq !== seqRef.current) return;
                const page = toCandidates(res.data);
                setRows((prev) => (reset ? page : mergeCandidates(prev, page)));
                const next = res.data?.nextAfter;
                const lastId = page[page.length - 1]?.id;
                cursorRef.current = typeof next === 'number' ? next : (lastId ?? cursorRef.current);
                const more = Boolean(res.data?.hasMore);
                hasMoreRef.current = more;
                setHasMore(more);
            })
            .catch((err: Error) => {
                if (seq === seqRef.current) {
                    console.error('发起群聊:好友分页加载失败:', err.message);
                    hasMoreRef.current = false;
                    setHasMore(false);
                }
            })
            .finally(() => {
                if (seq === seqRef.current) {
                    loadingRef.current = false;
                    setLoading(false);
                }
            });
    }, [open, userId]);

    // 打开时只拉第一页;关闭后让 in-flight 请求失效。
    useEffect(() => {
        if (!open || !userId) return;
        setKeyword('');
        setRemoteResults(null);
        setSearching(false);
        cursorRef.current = 0;
        hasMoreRef.current = true;
        loadingRef.current = false;
        loadPage(true);
    }, [open, userId, loadPage]);

    // 关键词搜索:服务端匹配用户名/昵称/备注/id,250ms 防抖。
    useEffect(() => {
        if (!open) return;
        const kw = keyword.trim();
        if (!kw) {
            setRemoteResults(null);
            setSearching(false);
            return;
        }
        let alive = true;
        setSearching(true);
        const timer = setTimeout(() => {
            searchFriends(userId, kw, 100)
                .then((res) => {
                    if (alive) setRemoteResults(toCandidates(res.data));
                })
                .catch(() => {
                    if (alive) setRemoteResults([]);
                })
                .finally(() => {
                    if (alive) setSearching(false);
                });
        }, 250);
        return () => {
            alive = false;
            clearTimeout(timer);
        };
    }, [keyword, open, userId]);

    if (!open) return null;

    const trimmed = keyword.trim();
    const list = trimmed ? (remoteResults ?? []) : rows;

    const toggle = (id: number) => {
        setChecked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    };

    const submit = () => {
        if (checked.length === 0 || saving) return;
        setSaving(true);
        createGroup(userId, checked, name)
            .then((res) => {
                if (res.data?.conversationId) onCreated(res.data.conversationId);
                setChecked([]);
                setName('');
                onClose();
            })
            .catch((err: Error) => console.error('建群失败:', err.message))
            .finally(() => setSaving(false));
    };

    const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
        if (trimmed) return;
        const el = e.currentTarget;
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
            loadPage(false);
        }
    };

    return (
        <div className={styles.mask} onClick={onClose}>
            <div className={styles.panel} onClick={(e) => e.stopPropagation()}>
                <div className={styles.header}>
                    <span className={styles.title}>{t('group.createTitle')}</span>
                    <i className={`iconfont icon-close ${styles.close}`} onClick={onClose} />
                </div>
                <div className={styles.search}>
                    <i className="iconfont icon-search" />
                    <input value={keyword} onChange={(e) => setKeyword(e.target.value)} placeholder={t('group.searchPlaceholder')} />
                </div>
                <div className={styles.list} onScroll={handleScroll}>
                    {((trimmed && searching) || (!trimmed && loading && rows.length === 0)) && (
                        <div className={styles.empty}>{t('common.loading')}</div>
                    )}
                    {!searching && !loading && list.length === 0 && (
                        <div className={styles.empty}>{t('group.noCandidate')}</div>
                    )}
                    {list.map((f) => (
                        <label key={f.id} className={styles.row}>
                            <input type="checkbox" checked={checked.includes(f.id)} onChange={() => toggle(f.id)} />
                            <img src={f.avatar} alt="" />
                            <span>{f.name}</span>
                        </label>
                    ))}
                    {!trimmed && hasMore && (
                        <button
                            type="button"
                            className={styles.loadMore}
                            disabled={loading}
                            onClick={() => loadPage(false)}
                        >
                            {loading ? t('common.loading') : t('group.loadMore')}
                        </button>
                    )}
                </div>
                <div className={styles.footer}>
                    <input
                        className={styles.nameInput}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        placeholder={t('group.namePlaceholder')}
                        maxLength={30}
                    />
                    <span className={styles.count}>{checked.length}</span>
                    <button className={styles.submit} disabled={checked.length === 0 || saving} onClick={submit}>
                        {t('group.create')}
                    </button>
                </div>
            </div>
        </div>
    );
}

export default CreateGroupModal;
