import { useEffect, useState } from 'react';
import {
    getGroupInfo,
    renameGroup,
    setGroupNickname,
    enableGroupAgent,
    disableGroupAgent,
    getGroupAgentStatus,
    type GroupInfo,
} from '@/globalApi/groupApi';
import AddMembersModal from '@/globalComponents/addMembersModal';
import { buildServerUrl } from '@/utils/runtime';
import { defaultAvatar } from '@/assets/images';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import styles from './style.module.scss';

interface Props {
    groupId: number;
    userId: number;
    // 改名成功后通知父组件刷新头部与列表(Redux 里的会话标题是启动时快照,不会自动变)
    onRenamed?: (name: string) => void;
}

// 群信息面板(微信:头部「⋯」→ 右侧资料栏):成员九宫格 + 群名 + 我在本群的昵称
function GroupInfoPanel({ groupId, userId, onRenamed }: Props) {
    const { t } = useLang();
    const toast = useToast();
    const [info, setInfo] = useState<GroupInfo | null>(null);
    const [keyword, setKeyword] = useState('');
    const [editing, setEditing] = useState(false);
    const [name, setName] = useState('');
    const [addOpen, setAddOpen] = useState(false);
    const [nickEditing, setNickEditing] = useState(false);
    const [nickname, setNickname] = useState('');
    // 群智能助手开关状态(仅群主可操作)
    const [agentEnabled, setAgentEnabled] = useState(false);
    const [agentToggling, setAgentToggling] = useState(false);

    const reload = () => {
        getGroupInfo(groupId)
            .then((res) => setInfo(res.data ?? null))
            .catch(() => setInfo(null));
    };

    useEffect(() => {
        getGroupInfo(groupId)
            .then((res) => {
                setInfo(res.data ?? null);
                setName(res.data?.name ?? '');
            })
            .catch(() => setInfo(null));
    }, [groupId]);

    // 面板挂载时并行拉群助手状态,初始化开关(与群信息互不阻塞)
    useEffect(() => {
        getGroupAgentStatus(groupId)
            .then((res) => setAgentEnabled(Boolean(res.data?.enabled)))
            .catch(() => setAgentEnabled(false));
    }, [groupId]);

    const isOwner = info?.ownerId === userId;

    // 切换群智能助手:失败 toast 并回滚开关态
    const toggleAgent = () => {
        if (agentToggling || !isOwner) return;
        const next = !agentEnabled;
        setAgentToggling(true);
        const apply = next
            ? enableGroupAgent({ groupId, userId })
            : disableGroupAgent({ groupId, userId });
        apply
            .then(() => {
                setAgentEnabled(next);
                // 开启后 bot 以成员身份入群,刷新成员九宫格;关闭同理
                reload();
            })
            .catch((err: Error) => {
                console.error('切换群智能助手失败:', err.message);
                toast.err(t('group.agent.desc'));
            })
            .finally(() => setAgentToggling(false));
    };
    const myNickname = info?.members.find((m) => m.userId === userId)?.nickname ?? '';
    const members = (info?.members ?? []).filter((m) =>
        m.username.toLowerCase().includes(keyword.trim().toLowerCase()),
    );

    const saveName = () => {
        if (!info || !name.trim()) return;
        renameGroup({ userId, groupId, name: name.trim() })
            .then(() => {
                setInfo({ ...info, name: name.trim() });
                onRenamed?.(name.trim());
            })
            .catch((err: Error) => console.error('改群名失败:', err.message))
            .finally(() => setEditing(false));
    };

    const saveNickname = () => {
        setGroupNickname({ userId, groupId, nickname })
            .then(() => {
                setInfo((prev) =>
                    prev
                        ? {
                            ...prev,
                            members: prev.members.map((m) =>
                                m.userId === userId ? { ...m, nickname: nickname.trim() || null } : m,
                            ),
                        }
                        : prev,
                );
            })
            .catch((err: Error) => console.error('设置本群昵称失败:', err.message))
            .finally(() => setNickEditing(false));
    };

    return (
        <aside className={styles.panel}>
            <div className={styles.search}>
                <i className="iconfont icon-search" />
                <input
                    value={keyword}
                    onChange={(e) => setKeyword(e.target.value)}
                    placeholder={t('group.searchMembers')}
                />
            </div>

            <div className={styles.grid}>
                {members.map((m) => (
                    <div className={styles.cell} key={m.userId} title={m.username}>
                        <img src={m.avatar ? buildServerUrl(m.avatar) : defaultAvatar} alt="" />
                        <span>{m.nickname || m.username}</span>
                    </div>
                ))}
                {/* 微信在群主/管理员视角下还有「添加」「移出」格子;这里保留「添加」占位 */}
                {isOwner && (
                    <div className={`${styles.cell} ${styles.add}`} onClick={() => setAddOpen(true)}>
                        <span className={styles.addBox}>+</span>
                        <span>{t('group.addMember')}</span>
                    </div>
                )}
            </div>

            <div className={styles.section}>
                <div className={styles.label}>{t('group.nameLabel')}</div>
                {editing ? (
                    <div
                        className={styles.editRow}
                        onBlur={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setEditing(false);
                        }}
                    >
                        <input
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); }}
                            maxLength={30}
                            autoFocus
                        />
                        <button onClick={saveName}>{t('common.save')}</button>
                    </div>
                ) : (
                    <div
                        className={`${styles.value} ${isOwner ? styles.editable : ''}`}
                        onClick={() => isOwner && setEditing(true)}
                    >
                        {info?.name ?? '—'}
                    </div>
                )}
            </div>

            <div className={styles.section}>
                <div className={styles.label}>{t('group.myNickname')}</div>
                {nickEditing ? (
                    <div
                        className={styles.editRow}
                        onBlur={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setNickEditing(false);
                        }}
                    >
                        <input
                            value={nickname}
                            onChange={(e) => setNickname(e.target.value)}
                            maxLength={32}
                            autoFocus
                            placeholder={t('group.myNicknameHint')}
                            onKeyDown={(e) => { if (e.key === 'Escape') setNickEditing(false); }}
                        />
                        <button onClick={saveNickname}>{t('common.save')}</button>
                    </div>
                ) : (
                    <div
                        className={`${styles.value} ${styles.editable}`}
                        onClick={() => {
                            setNickname(myNickname ?? '');
                            setNickEditing(true);
                        }}
                    >
                        {myNickname || t('group.myNicknameHint')}
                    </div>
                )}
            </div>

            {/* 群智能助手:仅群主可见/可切换,非群主不渲染 */}
            {isOwner && (
                <div className={styles.section}>
                    <div className={styles.agent_row}>
                        <div className={styles.agent_text}>
                            <div className={styles.label}>{t('group.agent.title')}</div>
                            <div className={styles.agent_desc}>{t('group.agent.desc')}</div>
                        </div>
                        <button
                            type="button"
                            className={`${styles.agent_switch} ${agentEnabled ? styles.agent_switch_on : ''}`}
                            onClick={toggleAgent}
                            disabled={agentToggling}
                            aria-label={t('group.agent.title')}
                        >
                            <span className={styles.agent_switch_dot} />
                        </button>
                    </div>
                </div>
            )}

            <AddMembersModal
                open={addOpen}
                groupId={groupId}
                userId={userId}
                excludeIds={(info?.members ?? []).map((m) => m.userId)}
                onClose={() => setAddOpen(false)}
                onAdded={reload}
            />
        </aside>
    );
}

export default GroupInfoPanel;
