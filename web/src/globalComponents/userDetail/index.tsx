// 用户详情面板：聊天头像点击进入的统一详情页内容。
// 数据来源：本人 Redux user；真人通过 /user/searchUser 刷新公开资料与好友关系；Agent 使用聊天上下文种子。
// 好友关系分支：本人 / 好友 / 申请中(发出) / 待验证(收到) / 已拒绝 / 陌生人 / 群内 Agent。
import { useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  addFriend,
  replyFriendReq,
  searchUser,
  updateRemark,
  type SearchedUserInfo,
} from '@/globalApi/friendApi';
import { addFriendReq, setFriendReqStatus } from '@/store/friendStore';
import { addGlobalFriend, addGlobalFriendInfo } from '@/store/chatStore';
import { useCall } from '@/hooks/useCall';
import { useOpenSingleChat } from '@/hooks/useOpenSingleChat';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import ChatAvatar, { type ChatAvatarUser } from '@/globalComponents/chatAvatar';
import { buildServerUrl } from '@/utils/runtime';
import { defaultAvatar } from '@/assets/images';
import { resolveUserRelation, isFriendRelation, type UserRelation } from '@/utils/userRelation';
import type { RootState } from '@/store/rootStore';
import type { CallType } from '@/globalType/call';
import styles from './style.module.scss';

export interface UserDetailSeed {
  userId: number;
  username?: string;
  nickname?: string | null;
  avatar?: string | null;
  gender?: string | null;
  bio?: string | null;
  type?: 'user' | 'bot';
  agentId?: number | null;
  fromConversationId?: string;
  fromGroupName?: string;
  groupNickname?: string | null;
  fromPath?: string;
}

interface ProfileData {
  id: number;
  username: string;
  nickname: string | null;
  avatar: string | null;
  gender: string | null;
  bio: string | null;
  type: 'user' | 'bot';
  agentId: number | null;
}

interface Props {
  userId: number;
  seed?: UserDetailSeed | null;
  variant?: 'page' | 'panel';
}

type BusyAction = 'add' | 'accept' | 'reject' | null;

function InfoRow({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className={styles.row} data-testid={testId}>
      <span className={styles.rowLabel}>{label}</span>
      <span className={styles.rowValue}>{value}</span>
    </div>
  );
}

function UserDetailPanel({ userId, seed, variant = 'page' }: Props) {
  const { t } = useLang();
  const toast = useToast();
  const dispatch = useDispatch();
  const me = useSelector((state: RootState) => state.user);
  const globalFriendList = useSelector((state: RootState) => state.chat.globalFriendList);
  const globalFriendInfoList = useSelector((state: RootState) => state.chat.globalFriendInfoList);
  const friendReqList = useSelector((state: RootState) => state.friendReq);
  const { initiateCall } = useCall();
  const openSingleChat = useOpenSingleChat();

  const isSelf = userId === me.id;
  const seedIsBot = seed?.type === 'bot' || seed?.agentId != null;
  const isBot = !isSelf && seedIsBot;

  const makeInitialProfile = (): ProfileData => {
    if (isSelf) {
      return {
        id: me.id,
        username: me.username || '',
        nickname: me.nickname || null,
        avatar: me.avatar || null,
        gender: me.gender || null,
        bio: me.bio || null,
        type: 'user',
        agentId: null,
      };
    }
    const friendInfo = globalFriendInfoList[userId];
    return {
      id: userId,
      username: seed?.username || friendInfo?.username || '',
      nickname: seed?.nickname ?? null,
      avatar: seed?.avatar ?? friendInfo?.avatar ?? null,
      gender: seed?.gender ?? friendInfo?.gender ?? null,
      bio: seed?.bio ?? null,
      type: isBot ? 'bot' : 'user',
      agentId: seed?.agentId ?? null,
    };
  };

  const [profile, setProfile] = useState<ProfileData>(makeInitialProfile);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [fetchedIsFriend, setFetchedIsFriend] = useState(false);
  const [busy, setBusy] = useState<BusyAction>(null);
  const [editingRemark, setEditingRemark] = useState(false);
  const [remarkDraft, setRemarkDraft] = useState('');
  const skipRemarkSaveRef = useRef(false);

  // 拉取真人最新公开资料（好友关系以 Redis/DB 最新状态为准；Agent 不参与用户搜索）。
  useEffect(() => {
    let alive = true;
    setFetchedIsFriend(false);
    setLoadError(false);
    setEditingRemark(false);
    if (isSelf || isBot) {
      setProfile(makeInitialProfile());
      setLoading(false);
      return () => {
        alive = false;
      };
    }
    const initial = makeInitialProfile();
    setProfile(initial);
    setLoading(!initial.username);
    searchUser({ keyword: userId, userId: me.id })
      .then((res) => {
        if (!alive) return;
        const info: SearchedUserInfo | undefined = res.data?.friendInfo;
        if (!info) {
          if (!initial.username) setLoadError(true);
          return;
        }
        setProfile({
          id: userId,
          username: info.username || initial.username,
          nickname: info.nickname ?? initial.nickname,
          avatar: info.avatar ?? initial.avatar,
          gender: info.gender ?? initial.gender,
          bio: info.bio ?? initial.bio,
          type: 'user',
          agentId: null,
        });
        setFetchedIsFriend(Boolean(res.data?.isFriend));
      })
      .catch(() => {
        if (alive && !initial.username) setLoadError(true);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // 组件按 userId key 挂载；这里只跟随目标与本人账号变化，避免父级重新渲染重复请求。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, isSelf, isBot, me.id]);

  const hasAcceptedFriend =
    !isSelf &&
    !isBot &&
    (Object.prototype.hasOwnProperty.call(globalFriendList, userId) || fetchedIsFriend);
  const requestStatus = friendReqList[userId]?.status ?? null;
  const relation: UserRelation = resolveUserRelation({
    isSelf,
    isBot,
    hasAcceptedFriend,
    requestStatus,
  });
  const friend = isFriendRelation(relation);

  const globalRemark = friend ? (globalFriendList[userId] ?? null) : null;
  const [remark, setRemark] = useState<string | null>(globalRemark);
  useEffect(() => {
    setRemark(globalRemark);
  }, [userId, globalRemark]);

  const displayName = friend && remark
    ? remark
    : (profile.nickname?.trim() || profile.username || t('userDetail.fallbackName', { id: userId }));
  const isAgentAvatar = isBot;
  const avatarUser: ChatAvatarUser = {
    userId,
    username: profile.username,
    nickname: profile.nickname,
    avatar: profile.avatar,
    type: isAgentAvatar ? 'bot' : 'user',
    agentId: profile.agentId,
  };
  const avatarSrc = isAgentAvatar
    ? undefined
    : (profile.avatar ? buildServerUrl(profile.avatar) : defaultAvatar);
  const genderText = (() => {
    const g = (profile.gender ?? '').trim().toLowerCase();
    if (g === 'male' || g === '男') return t('userDetail.gender.male');
    if (g === 'female' || g === '女') return t('userDetail.gender.female');
    return profile.gender?.trim() || '';
  })();

  const beginEditRemark = () => {
    if (!friend) return;
    setRemarkDraft(remark ?? '');
    setEditingRemark(true);
  };

  const saveRemark = async () => {
    if (!friend) return;
    setEditingRemark(false);
    if (skipRemarkSaveRef.current) {
      skipRemarkSaveRef.current = false;
      return;
    }
    const next = remarkDraft.trim() ? remarkDraft.trim() : null;
    if (next === remark) return;
    const prev = remark;
    setRemark(next);
    try {
      const res = await updateRemark({ userId: me.id, friendId: userId, remark: next });
      if (res?.success === false) {
        throw new Error(res.message || t('userDetail.remarkSaveFail'));
      }
      dispatch(addGlobalFriend({ friendId: userId, remark: next }));
      toast.ok(t('userDetail.remarkSaved'));
    } catch {
      setRemark(prev);
      toast.err(t('userDetail.remarkSaveFail'));
    }
  };

  const handleAddFriend = async () => {
    if (busy) return;
    setBusy('add');
    try {
      const res = await addFriend({ userId: me.id, friendId: userId });
      if (res?.success === false) {
        toast.err(res.message || t('userDetail.addFail'));
        return;
      }
      const now = new Date().toISOString();
      dispatch(
        addFriendReq({
          id: 0,
          userId: me.id,
          friendId: userId,
          status: 'sent',
          remark: null,
          createdAt: now,
          updatedAt: now,
          username: profile.username || undefined,
          avatar: profile.avatar,
        }),
      );
      toast.ok(t('userDetail.addOk'));
    } catch {
      toast.err(t('userDetail.addFail'));
    } finally {
      setBusy(null);
    }
  };

  const handleReplyFriendReq = async (status: 'accepted' | 'blocked') => {
    if (busy) return;
    setBusy(status === 'accepted' ? 'accept' : 'reject');
    try {
      const res = await replyFriendReq({ userId: me.id, friendId: userId, status });
      if (res?.success === false) {
        throw new Error(res.message || t('userDetail.replyFail'));
      }
      if (friendReqList[userId]) {
        dispatch(setFriendReqStatus({ friendId: userId, status }));
      }
      if (status === 'accepted') {
        dispatch(addGlobalFriend({ friendId: userId, remark: null }));
        dispatch(
          addGlobalFriendInfo({
            friendId: userId,
            friendInfo: {
              username: profile.username || String(userId),
              avatar: profile.avatar,
              gender: profile.gender,
            },
          }),
        );
        toast.ok(t('userDetail.acceptOk'));
      } else {
        toast.ok(t('userDetail.rejectOk'));
      }
    } catch {
      toast.err(t('userDetail.replyFail'));
    } finally {
      setBusy(null);
    }
  };

  const handleSendMessage = () => {
    void openSingleChat({
      id: userId,
      username: profile.username,
      nickname: profile.nickname,
      avatar: profile.avatar,
      remark,
    });
  };

  const startCall = (callType: CallType) => {
    if (!friend) return;
    const target = {
      id: userId,
      username: profile.username || String(userId),
      nickname: displayName,
      avatar: avatarSrc || defaultAvatar,
    };
    void initiateCall(target, callType);
  };

  const showAvatar = avatarUser;
  const rootClass = `${styles.root} ${variant === 'panel' ? styles.panel : styles.page}`;

  if (loading && !profile.username && !isSelf && !isBot) {
    return (
      <div className={rootClass} data-testid="user-detail-panel">
        <div className={styles.card}>
          <div className={styles.stateBox}>{t('userDetail.loading')}</div>
        </div>
      </div>
    );
  }

  if (loadError && !profile.username && !isSelf && !isBot) {
    return (
      <div className={rootClass} data-testid="user-detail-panel">
        <div className={styles.card}>
          <div className={styles.stateBox}>{t('userDetail.loadFail')}</div>
        </div>
      </div>
    );
  }

  const extraRows: Array<{ label: string; value: string; testId?: string }> = [];
  const cleanNickname = profile.nickname?.trim() ?? '';
  if (cleanNickname && cleanNickname !== profile.username) {
    extraRows.push({ label: t('userDetail.row.nickname'), value: cleanNickname, testId: 'user-detail-nickname' });
  }
  if (genderText) {
    extraRows.push({ label: t('userDetail.row.gender'), value: genderText, testId: 'user-detail-gender' });
  }
  if (profile.bio?.trim()) {
    extraRows.push({ label: t('userDetail.row.bio'), value: profile.bio.trim(), testId: 'user-detail-bio' });
  }
  if (isSelf && me.email?.trim()) {
    extraRows.push({ label: t('userDetail.row.email'), value: me.email.trim(), testId: 'user-detail-email' });
  }
  if (isBot) {
    extraRows.push({ label: t('userDetail.row.identity'), value: t('userDetail.agentIdentity'), testId: 'user-detail-identity' });
    if (profile.agentId != null) {
      extraRows.push({ label: t('userDetail.row.agentId'), value: String(profile.agentId), testId: 'user-detail-agent-id' });
    }
  }
  if (!isSelf && seed?.fromGroupName) {
    extraRows.push({
      label: t('userDetail.row.fromGroup'),
      value: t('userDetail.fromGroupValue', { name: seed.fromGroupName }),
      testId: 'user-detail-from-group',
    });
  }
  if (!isSelf && !isBot && seed?.groupNickname?.trim()) {
    const gn = seed.groupNickname.trim();
    if (gn !== profile.username && gn !== profile.nickname) {
      extraRows.push({ label: t('userDetail.row.groupNickname'), value: gn, testId: 'user-detail-group-nickname' });
    }
  }

  return (
    <div className={rootClass} data-testid="user-detail-panel">
      <div className={styles.card}>
        <section className={styles.hero}>
          <div className={styles.avatarWrap}>
            <ChatAvatar user={showAvatar} size="lg" />
          </div>
          <div className={styles.heroInfo}>
            <div className={styles.nameRow}>
              <span className={styles.name} data-testid="user-detail-name">{displayName}</span>
              <span
                className={`${styles.badge} ${styles[`badge_${relation}`] ?? ''}`}
                data-testid="user-detail-relation"
              >
                {t(`userDetail.badge.${relation}`)}
              </span>
            </div>
            {profile.username && profile.username !== displayName && (
              <div className={styles.subline}>@{profile.username}</div>
            )}
          </div>
        </section>

        {relation !== 'self' && (
          <div className={`${styles.hint} ${styles[`hint_${relation}`] ?? ''}`} data-testid="user-detail-hint">
            <i className={`iconfont ${isBot ? 'icon-robot' : 'icon-user'} ${styles.hintIcon}`} />
            <span>{t(`userDetail.hint.${relation}`)}</span>
          </div>
        )}

        <section className={styles.rows}>
          {friend && (
            <div className={styles.row}>
              <span className={styles.rowLabel}>{t('userDetail.row.remark')}</span>
              {editingRemark ? (
                <input
                  className={styles.remarkInput}
                  value={remarkDraft}
                  autoFocus
                  maxLength={20}
                  placeholder={t('userDetail.remarkInputPlaceholder')}
                  onChange={(e) => setRemarkDraft(e.target.value)}
                  onBlur={() => void saveRemark()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      (e.target as HTMLInputElement).blur();
                    } else if (e.key === 'Escape') {
                      skipRemarkSaveRef.current = true;
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  data-testid="user-detail-remark-input"
                />
              ) : (
                <span
                  className={`${styles.rowValue} ${styles.editable}`}
                  onClick={beginEditRemark}
                  data-testid="user-detail-remark"
                >
                  {remark || <span className={styles.placeholder}>{t('userDetail.remarkPlaceholder')}</span>}
                </span>
              )}
            </div>
          )}
          <InfoRow label={t('userDetail.row.wxid')} value={String(userId)} testId="user-detail-wxid" />
          {extraRows.map((row) => (
            <InfoRow key={row.label} label={row.label} value={row.value} testId={row.testId} />
          ))}
        </section>

        {relation === 'friend' && (
          <section className={`${styles.actions} ${styles.friendActions}`} data-testid="user-detail-actions">
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.primary}`}
              onClick={handleSendMessage}
              data-testid="user-detail-send-msg"
            >
              <i className="iconfont icon-message" />
              <span>{t('userDetail.action.sendMsg')}</span>
            </button>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.ghost}`}
              onClick={() => startCall('voice')}
              data-testid="user-detail-voice-call"
            >
              <i className="iconfont icon-phone" />
              <span>{t('userDetail.action.voiceCall')}</span>
            </button>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.ghost}`}
              onClick={() => startCall('video')}
              data-testid="user-detail-video-call"
            >
              <i className="iconfont icon-video" />
              <span>{t('userDetail.action.videoCall')}</span>
            </button>
          </section>
        )}

        {relation === 'stranger' && (
          <section className={styles.actions}>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.primary} ${styles.wide}`}
              onClick={() => void handleAddFriend()}
              disabled={busy !== null}
              data-testid="user-detail-add-friend"
            >
              <i className="iconfont icon-adduser" />
              <span>{busy === 'add' ? t('userDetail.action.adding') : t('userDetail.action.addFriend')}</span>
            </button>
          </section>
        )}

        {relation === 'pending_in' && (
          <section className={styles.actions}>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.primary} ${styles.wide}`}
              onClick={() => void handleReplyFriendReq('accepted')}
              disabled={busy !== null}
              data-testid="user-detail-accept-friend"
            >
              <i className="iconfont icon-adduser" />
              <span>{t('userDetail.action.accept')}</span>
            </button>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.danger}`}
              onClick={() => void handleReplyFriendReq('blocked')}
              disabled={busy !== null}
              data-testid="user-detail-reject-friend"
            >
              <span>{t('userDetail.action.reject')}</span>
            </button>
          </section>
        )}

        {relation === 'pending_out' && (
          <section className={styles.actions}>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.disabledAction} ${styles.wide}`}
              disabled
              data-testid="user-detail-pending-out"
            >
              <span>{t('userDetail.action.pendingOut')}</span>
            </button>
          </section>
        )}

        {relation === 'blocked' && (
          <section className={styles.actions}>
            <button
              type="button"
              className={`${styles.actionBtn} ${styles.disabledAction} ${styles.wide}`}
              disabled
              data-testid="user-detail-blocked"
            >
              <span>{t('userDetail.action.blocked')}</span>
            </button>
          </section>
        )}
      </div>
    </div>
  );
}

export default UserDetailPanel;
