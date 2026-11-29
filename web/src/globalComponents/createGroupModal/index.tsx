import { useEffect, useState } from 'react';
import { createGroup } from '@/globalApi/groupApi';
import { getFriendList, searchFriends, type FriendPage } from '@/globalApi/friendApi';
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
    friends: GroupCandidate[];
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

// 发起群聊:勾选好友 → 建群(微信「+」→ 发起群聊 的等价入口)。
// 候选默认拉全量好友;输入关键词时走服务端搜索,不受「通讯录只加载了一页」限制。
function CreateGroupModal({ open, userId, friends, onClose, onCreated }: Props) {
    const { t } = useLang();
    const [checked, setChecked] = useState<number[]>([]);
    const [name, setName] = useState('');
    const [keyword, setKeyword] = useState('');
    const [saving, setSaving] = useState(false);
    // 全量好友(打开时拉取);服务端搜索结果(关键词非空时)
    const [allFriends, setAllFriends] = useState<GroupCandidate[] | null>(null);
    const [remoteResults, setRemoteResults] = useState<GroupCandidate[] | null>(null);
    const [searching, setSearching] = useState(false);

    // 打开即拉全量好友:首次展示不依赖通讯录已加载的分页数据。
    useEffect(() => {
        if (!open || !userId) return;
        let alive = true;
        setKeyword('');
        setRemoteResults(null);
        getFriendList(userId)
            .then((res) => {
                if (!alive) return;
                setAllFriends(toCandidates(res.data));
            })
            .catch(() => {
                if (alive) setAllFriends(null); // 失败退回到传入的 friends
            });
        return () => {
            alive = false;
        };
    }, [open, userId]);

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

    const base = allFriends ?? friends;
    const list = keyword.trim() ? (remoteResults ?? []) : base;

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
                <div className={styles.list}>
                    {searching && <div className={styles.empty}>{t('common.loading')}</div>}
                    {!searching && list.length === 0 && <div className={styles.empty}>{t('group.noCandidate')}</div>}
                    {list.map((f) => (
                        <label key={f.id} className={styles.row}>
                            <input type="checkbox" checked={checked.includes(f.id)} onChange={() => toggle(f.id)} />
                            <img src={f.avatar} alt="" />
                            <span>{f.name}</span>
                        </label>
                    ))}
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
