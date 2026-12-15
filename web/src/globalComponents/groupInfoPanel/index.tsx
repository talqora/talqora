import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
    getGroupInfo,
    renameGroup,
    setGroupNickname,
    listGroupAgents,
    inviteGroupAgent,
    removeGroupAgent,
    type GroupInfo,
    type GroupAgent,
    type GroupMember,
} from '@/globalApi/groupApi';
import { listAgents } from '@/views/agentView/api';
import { ensureAgentToken } from '@/views/agentView/agentAuth';
import type { Agent } from '@/views/agentView/type';
import AddMembersModal from '@/globalComponents/addMembersModal';
import ConfirmDialog from '@/globalComponents/confirmDialog';
import { buildServerUrl } from '@/utils/runtime';
import { resolveAgentAvatar } from '@/utils/agentAvatar';
import { defaultAvatar } from '@/assets/images';
import { wsClient } from '@/ws/wsClient';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import styles from './style.module.scss';

interface Props {
    groupId: number;
    userId: number;
    // 改名成功后通知父组件刷新头部与列表(Redux 里的会话标题是启动时快照,不会自动变)
    onRenamed?: (name: string) => void;
}

// 群信息面板(微信:头部「⋯」→ 右侧资料栏):成员九宫格 + 群名 + 我在本群的昵称 + 群内 Agent 管理
function GroupInfoPanel({ groupId, userId, onRenamed }: Props) {
    const { t } = useLang();
    const toast = useToast();
    const navigate = useNavigate();
    const [info, setInfo] = useState<GroupInfo | null>(null);
    const [keyword, setKeyword] = useState('');
    const [editing, setEditing] = useState(false);
    const [name, setName] = useState('');
    const [addOpen, setAddOpen] = useState(false);
    const [nickEditing, setNickEditing] = useState(false);
    const [nickname, setNickname] = useState('');
    // 群内 Agent 列表 + 我的 Agent(用于邀请弹窗与所有者判断)
    const [groupAgents, setGroupAgents] = useState<GroupAgent[]>([]);
    const [myAgents, setMyAgents] = useState<Agent[]>([]);
    const [inviteOpen, setInviteOpen] = useState(false);
    // 忙碌态带操作前缀(invite:<agentId> / remove:<agentId>),避免邀请与移出同 id 冲突
    const [agentBusy, setAgentBusy] = useState<string | null>(null);
    // 移出 Agent 统一确认弹窗目标(不再使用浏览器原生 confirm)
    const [pendingRemove, setPendingRemove] = useState<GroupAgent | null>(null);

    const reloadInfo = useCallback(() => {
        getGroupInfo(groupId)
            .then((res) => setInfo(res.data ?? null))
            .catch(() => setInfo(null));
    }, [groupId]);

    const reloadAgents = useCallback(() => {
        listGroupAgents(groupId)
            .then((res) => setGroupAgents(res.data ?? []))
            .catch(() => setGroupAgents([]));
    }, [groupId]);

    const reloadMyAgents = useCallback(() => {
        ensureAgentToken()
            .then(() => listAgents())
            .then((list) => setMyAgents(list))
            .catch(() => setMyAgents([]));
    }, []);

    useEffect(() => {
        getGroupInfo(groupId)
            .then((res) => {
                setInfo(res.data ?? null);
                setName(res.data?.name ?? '');
            })
            .catch(() => setInfo(null));
        reloadAgents();
        reloadMyAgents();
    }, [groupId, reloadAgents, reloadMyAgents]);

    // 群成员/Agent 变动(邀请、移出)时自动刷新面板
    useEffect(() => {
        const off = wsClient.on('groupMembersChanged', (payload?: { groupId?: number }) => {
            if (payload?.groupId !== undefined && payload.groupId !== groupId) return;
            reloadInfo();
            reloadAgents();
        });
        return () => off();
    }, [groupId, reloadInfo, reloadAgents]);

    const isOwner = info?.ownerId === userId;
    const myAgentIds = new Set(myAgents.map((a) => a.id));
    const groupAgentIds = new Set(groupAgents.map((a) => a.agentId));

    const openInvite = () => {
        setInviteOpen(true);
        reloadMyAgents();
    };

    const inviteAgent = (agent: Agent) => {
        if (agentBusy !== null) return;
        setAgentBusy(`invite:${agent.id}`);
        inviteGroupAgent({ groupId, agentId: agent.id })
            .then(() => {
                toast.ok(t('group.agent.inviteOk', { name: agent.name }));
                setInviteOpen(false);
                reloadInfo();
                reloadAgents();
            })
            .catch((err: Error) => {
                console.error('邀请 Agent 失败:', err.message);
                toast.err(t('group.agent.inviteFail'));
            })
            .finally(() => setAgentBusy(null));
    };

    const confirmRemoveAgent = async () => {
        const target = pendingRemove;
        if (!target || agentBusy !== null) return;
        setAgentBusy(`remove:${target.agentId}`);
        try {
            await removeGroupAgent({ groupId, agentId: target.agentId });
            toast.ok(t('group.agent.removeOk'));
            setPendingRemove(null);
            reloadInfo();
            reloadAgents();
        } catch (err) {
            console.error('移出 Agent 失败:', (err as Error).message);
            toast.err(t('group.agent.removeFail'));
        } finally {
            setAgentBusy(null);
        }
    };

    const canRemoveAgent = (agent: GroupAgent) => {
        if (isOwner) return true;
        if (agent.ownerUserId != null && Number(agent.ownerUserId) === userId) return true;
        return myAgentIds.has(agent.agentId);
    };

    const openMemberDetail = (m: GroupMember) => {
        const conversationId = `group_${groupId}`;
        navigate(`/profile/${m.userId}`, {
            state: {
                userId: m.userId,
                username: m.username,
                nickname: m.nickname ?? null,
                avatar: m.avatar ?? null,
                type: m.type ?? 'user',
                agentId: m.agentId ?? null,
                fromConversationId: conversationId,
                fromGroupName: info?.name,
                groupNickname: m.nickname ?? null,
            },
        });
    };

    const renderMemberAvatar = (avatar?: string | null, isBotMember = false) => {
        if (isBotMember) {
            return <img src={resolveAgentAvatar(avatar)} alt="" />;
        }
        const text = (avatar ?? '').trim();
        if (text && /^(https?:\/\/|\/|data:)/i.test(text)) {
            const src = /^https?:\/\//i.test(text) ? text : buildServerUrl(text);
            return <img src={src} alt="" />;
        }
        if (text) return <span className={styles.emojiAvatar}>{text}</span>;
        return <img src={defaultAvatar} alt="" />;
    };

    const myNickname = info?.members.find((m) => m.userId === userId)?.nickname ?? '';
    const kw = keyword.trim().toLowerCase();
    const members = (info?.members ?? []).filter((m) =>
        !kw ||
        (m.nickname ?? '').toLowerCase().includes(kw) ||
        m.username.toLowerCase().includes(kw),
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
                    <div
                        className={`${styles.cell} ${styles.memberClickable}`}
                        key={m.userId}
                        title={m.nickname || m.username}
                        data-testid="group-member-cell"
                        data-type={m.type ?? 'user'}
                        onClick={() => openMemberDetail(m)}
                    >
                        {renderMemberAvatar(m.avatar, m.type === 'bot')}
                        <span>{m.nickname || m.username}</span>
                        {m.type === 'bot' && <em className={styles.botTag}>{t('group.agent.badge')}</em>}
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

            {/* 群内 Agent:任意群成员可邀请自己的 Agent;群主/Agent 所有者可移出 */}
            <div className={styles.section}>
                <div className={styles.agentHead}>
                    <div className={styles.label}>{t('group.agent.title')}</div>
                    <button
                        type="button"
                        className={styles.inviteBtn}
                        onClick={openInvite}
                        data-testid="group-agent-invite-btn"
                    >
                        {t('group.agent.invite')}
                    </button>
                </div>
                {groupAgents.length === 0 ? (
                    <div className={styles.agentEmpty}>{t('group.agent.empty')}</div>
                ) : (
                    <div className={styles.agentList}>
                        {groupAgents.map((a) => (
                            <div
                                className={styles.agentItem}
                                key={a.agentId}
                                data-testid="group-agent-row"
                                data-agent-id={a.agentId}
                            >
                                <img
                                    className={styles.agentAvatar}
                                    src={resolveAgentAvatar(a.avatar)}
                                    alt=""
                                />
                                <div className={styles.agentInfo}>
                                    <div className={styles.agentName}>{a.name}</div>
                                    {a.ownerName ? (
                                        <div className={styles.agentOwner}>{a.ownerName}</div>
                                    ) : null}
                                </div>
                                {canRemoveAgent(a) && (
                                    <button
                                        type="button"
                                        className={styles.agentRemove}
                                        onClick={() => setPendingRemove(a)}
                                        disabled={agentBusy === `remove:${a.agentId}`}
                                        data-testid="group-agent-remove-btn"
                                    >
                                        {t('group.agent.remove')}
                                    </button>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </div>

            <AddMembersModal
                open={addOpen}
                groupId={groupId}
                userId={userId}
                excludeIds={(info?.members ?? []).map((m) => m.userId)}
                onClose={() => setAddOpen(false)}
                onAdded={reloadInfo}
            />

            {/* 邀请 Agent 弹窗:列出「我的 Agent」 */}
            {inviteOpen && (
                <div className={styles.modalMask} onClick={() => setInviteOpen(false)}>
                    <div className={styles.modal} onClick={(e) => e.stopPropagation()} data-testid="agent-invite-modal">
                        <div className={styles.modalTitle}>{t('group.agent.inviteTitle')}</div>
                        <div className={styles.modalHint}>{t('group.agent.inviteHint')}</div>
                        {myAgents.length === 0 ? (
                            <div className={styles.agentEmpty}>{t('group.agent.noAgents')}</div>
                        ) : (
                            <div className={styles.agentList}>
                                {myAgents.map((a) => {
                                    const inGroup = groupAgentIds.has(a.id);
                                    return (
                                        <div
                                            className={styles.agentItem}
                                            key={a.id}
                                            data-testid="agent-invite-row"
                                            data-agent-id={a.id}
                                        >
                                            <img
                                                className={styles.agentAvatar}
                                                src={resolveAgentAvatar(a.avatar)}
                                                alt=""
                                            />
                                            <div className={styles.agentInfo}>
                                                <div className={styles.agentName}>{a.name}</div>
                                                {a.description ? (
                                                    <div className={styles.agentOwner}>{a.description}</div>
                                                ) : null}
                                            </div>
                                            <button
                                                type="button"
                                                className={styles.inviteBtn}
                                                onClick={() => inviteAgent(a)}
                                                disabled={inGroup || agentBusy === `invite:${a.id}`}
                                                data-testid="agent-invite-confirm-btn"
                                            >
                                                {inGroup ? t('group.agent.inGroup') : t('group.agent.invite')}
                                            </button>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                        <div className={styles.modalFoot}>
                            <button
                                type="button"
                                className={styles.agentRemove}
                                onClick={() => setInviteOpen(false)}
                            >
                                {t('common.close')}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            <ConfirmDialog
                open={pendingRemove !== null}
                title={t('group.agent.removeTitle')}
                description={
                    pendingRemove
                        ? t('group.agent.removeConfirm', { name: pendingRemove.name })
                        : ''
                }
                confirmText={t('group.agent.remove')}
                danger
                busy={pendingRemove !== null && agentBusy === `remove:${pendingRemove.agentId}`}
                onCancel={() => {
                    if (agentBusy === null) setPendingRemove(null);
                }}
                onConfirm={() => void confirmRemoveAgent()}
                testId="remove-agent-confirm"
            />
        </aside>
    );
}

export default GroupInfoPanel;
