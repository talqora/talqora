import { useState, useEffect, useRef, useCallback } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { useNavigate, useParams } from 'react-router-dom';
import type { Conversation } from '@/globalType/chat';
import type { Message } from '@/globalType/message';
import chatViewStyle from './style.module.scss';
import { wsClient } from '@/ws/wsClient';
import { reportRealtimeRtt } from '@/rum';
import { getConversationMessages, type MessagesPage } from '@/globalApi/chatApi';
import { initGlobalMessages, prependGlobalMessages, initActiveConversation, addConversation } from '@/store/chatStore';
import VirtualList from '@/globalComponents/virtualList';
import type { RootState } from '@/store/rootStore';
import DisplayItem from '@/globalComponents/displayItem';
import SearchHeader from '@/globalComponents/searchHeader';
import { useToast } from '@/globalComponents/toast';
import { useCall } from '@/hooks/useCall';
import { useConference } from '@/hooks/useConference';
import type { CallUser, CallType } from '@/globalType/call';
import type { ConfMediaType } from '@/globalType/conference';
import { buildServerUrl } from '@/utils/runtime';
import { defaultAvatar } from '@/assets/images';
import { resolveAgentAvatar } from '@/utils/agentAvatar';
import { compressImage, pickFiles, uploadFile } from '@/utils/upload';
import ChatComposer, { type ComposerAction, type ChatComposerHandle } from '@/globalComponents/chatComposer';
import MobileComposer, { type PanelAction } from '@/globalComponents/mobileComposer';
import ActionSheet from '@/globalComponents/actionSheet';
import MessageBubble from '@/globalComponents/messageBubble';
import MentionText from '@/globalComponents/mentionText';
import {
    adjustMentionRangesOnTextChange,
    applyPickedMention,
    mentionUserIds,
    prepareMentionRangesForSend,
    type MentionRange,
} from '@/utils/mention';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useLang } from '@/i18n';
import ChatAvatar, { type ChatAvatarUser } from '@/globalComponents/chatAvatar';
import { getGroupInfo, type GroupInfo } from '@/globalApi/groupApi';
import GroupInfoPanel from '@/globalComponents/groupInfoPanel';

// 聊天附件上限：图片走前端压缩后上传，文件保持 100MB 与后端 multer 限制一致
const MAX_IMAGE_SIZE = 20 * 1024 * 1024;
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const MAX_BATCH = 9;

function ChatView() {

    const { t } = useLang();
    const toast = useToast();
    const dispatch = useDispatch();
    const navigate = useNavigate();
    const isMobile = useIsMobile(); // 移动端聊天页用微信式头部栏 + 输入栏
    const { conversationId: routeConversationId } = useParams(); // 选中会话来自 URL(深链/返回可用)
    const activeConversation = useSelector((state: RootState) => state.chat.activeConversation); // 当前会话id(由 URL 同步)
    const messages = useSelector((state: RootState) => state.chat.globalMessages); //消息列表 注：数据结构为 { [conversationId: string]: Message[] , ... }
    const userId= useSelector((state: RootState) => state.user.id) as number; // 从redux中获取用户id
    const userAvatar = useSelector((state: RootState) => state.user.avatar); // 自己头像(渲染自己消息气泡用)
    const meUsername = useSelector((state: RootState) => state.user.username);
    const meNickname = useSelector((state: RootState) => state.user.nickname);
    // 注： RootState 类型是通过 ReturnType<typeof rootStore.getState> 推导出来的。
    // 但 redux-persist 的 persistReducer 会在 state 外层加上一些持久化相关的属性（如 _persist），
    // 导致类型变成 PersistPartial<RootState>，类型推断不再直接有 chat 属性(实际上能获取正确值，但类型推断报错)
    // 以下使用any类型，避免类型推断报错，但并非最佳实践
    const globalConversations = useSelector((state: RootState) => state.chat.globalConversations); // 从redux中获取全局会话列表
    const globalUserConversations = useSelector((state: RootState) => state.chat.globalUserConversations); // 用户会话状态(含 lastActivity)
    const globalFriendInfoList = useSelector((state: RootState) => state.chat.globalFriendInfoList); // 从redux中获取全局好友信息列表
    const globalFriendList = useSelector((state: RootState) => state.chat.globalFriendList); // 好友备注表(friendId -> remark)
    const lastMessages = useSelector((state: RootState) => state.chat.lastMessages); // 从redux中获取最后一条消息
    // 群聊多人会议:listen=false —— 全局 WS 监听由常驻的 ConferenceModal 负责,这里只做发起/加入。
    // 必须在会话排序前调用:排序要用 activeByConversation 做"会议中置顶"。
    const {
        state: confState,
        startConference,
        joinConference,
        queryActive,
    } = useConference({ listen: false });
    // 展示名:有备注优先备注,否则用户名
    const friendDisplayName = (friendId: number) => globalFriendList[friendId] || globalFriendInfoList[friendId]?.username;
    const [callSheetOpen, setCallSheetOpen] = useState(false); // 视频/语音通话选择弹层(移动端)
    const [confSheetOpen, setConfSheetOpen] = useState(false); // 群聊多人会议类型选择弹层
    const chatBodyRef = useRef<HTMLDivElement>(null); // 消息列表的ref，用来实现滚动
    // const inputRef = useRef<HTMLTextAreaElement>(null); // 输入框的ref，用来实现滚动，注：antd组件已实现
    // 从localStorage（应用启动时已从后端中获取最新的会话列表和全局消息存到本地）中获取
    // useEffect(() => {
    //     //注：有上下级关系的数据，只监听上级，不能直接传入数组（可以传入引用、字段
    //     //如果 arr 是一个“每次渲染都新建的数组”，每次渲染都会生成新数组，会报错
    //     //引用：如果 arr 是 useState/useMemo/useCallback 得到的，引用只有在内容真正变化时才变：
    //     //总结：传入arr时需要保证是引用稳定的，否则会报错
    //     dispatch(setActiveConversation(null));
    // }, []); 

    // 获取会话消息（懒加载）
    // useCallback 固定引用：作为 prop 传给 memo 化的 DisplayItem，引用稳定 memo 才不会失效。
    const handleClickConversation = useCallback((conversationId: string) => {
        navigate(`/chat/${conversationId}`); // 仅改 URL,实际选中/拉取由下方 effect 统一处理
    }, [navigate]);
    // 历史分页:服务端默认一页 50 条(报告问题03),滚动到顶部自动加载更早。
    const [history, setHistory] = useState<{ hasMore: boolean; beforeSeq: number }>({ hasMore: false, beforeSeq: 0 });
    const [loadingEarlier, setLoadingEarlier] = useState(false);

    // URL 是会话选中的单一入口:路由参数变 → 同步 Redux 当前会话 + 拉取消息。
    // 浏览器/移动端返回改变 URL,经此 effect 回灌 Redux,列表↔详情随之切换。
    useEffect(() => {
        dispatch(initActiveConversation(routeConversationId ?? null));
        if (!routeConversationId) {
            setHistory({ hasMore: false, beforeSeq: 0 });
            return;
        }
        let alive = true;
        getConversationMessages(routeConversationId).then((res: MessagesPage) => {
            if (!alive) return;
            dispatch(initGlobalMessages(res.data ?? []));
            setHistory({ hasMore: Boolean(res.hasMore), beforeSeq: res.beforeSeq ?? 0 });
        });
        return () => {
            alive = false;
        };
    }, [routeConversationId, dispatch]);

    // 向上翻历史:取 beforeSeq 之前的一页,反转成升序后插到头部,并按「距底部距离」锚定视口。
    const loadEarlier = useCallback(async () => {
        if (!routeConversationId || !history.hasMore || loadingEarlier) return;
        setLoadingEarlier(true);
        const box = chatBodyRef.current;
        const fromBottom = box ? box.scrollHeight - box.scrollTop : 0;
        try {
            const res = await getConversationMessages(routeConversationId, {
                beforeSeq: history.beforeSeq || undefined,
            });
            const asc = [...(res.data ?? [])].reverse(); // 该分支返回 seq DESC,反转成升序
            if (asc.length === 0) {
                setHistory({ hasMore: false, beforeSeq: 0 });
                return;
            }
            dispatch(prependGlobalMessages(asc));
            const oldest = asc[0].seq ?? 0;
            setHistory({ hasMore: Boolean(res.hasMore) && oldest > 0, beforeSeq: oldest });
            // 虚拟列表总高变化后,按「距底部距离」还原视口,避免内容跳动
            requestAnimationFrame(() => {
                const el = chatBodyRef.current;
                if (el && fromBottom > 0) el.scrollTop = el.scrollHeight - fromBottom;
            });
        } finally {
            setLoadingEarlier(false);
        }
    }, [routeConversationId, history.hasMore, history.beforeSeq, loadingEarlier, dispatch]);
    // 解析会话id，获取好友id
    const parseConversationId = (conversationId: string) => {
        const tp = conversationId.split('_');
        return parseInt(tp[1]===userId?.toString() ? tp[2] : tp[1]);
    };
    // 群聊:convId 形如 group_<id>;单聊沿用 single_<a>_<b>
    const isGroupConv = (id: string) => id.startsWith('group_');
    const groupIdOf = (id: string) => Number(id.split('_')[1]);
    const [groupInfo, setGroupInfo] = useState<GroupInfo | null>(null);
    // @ 补全:候选面板显隐 + 输入框内容快照 + 结构化 mention 范围(与正文区间绑定,不靠正则匹配)
    const [mentionOpen, setMentionOpen] = useState(false);
    const [draftText, setDraftText] = useState('');
    const draftTextRef = useRef('');
    const mentionRangesRef = useRef<MentionRange[]>([]);
    const mentionAnchorRef = useRef<HTMLDivElement>(null);
    const composerInputRef = useRef<ChatComposerHandle>(null);
    // 群消息发送者昵称:优先群成员信息(非好友也能显示),再回退好友资料。
    const groupMemberName = (senderId: number): string => {
        const member = groupInfo?.members.find((m) => m.userId === senderId);
        return member?.nickname || member?.username || globalFriendInfoList[senderId]?.username || '';
    };
    // 右侧群资料面板(微信:头部「⋯」展开)
    const [infoOpen, setInfoOpen] = useState(false);

    useEffect(() => {
        if (!activeConversation || !isGroupConv(activeConversation)) {
            setGroupInfo(null);
            return;
        }
        getGroupInfo(groupIdOf(activeConversation))
            .then((res) => setGroupInfo(res.data ?? null))
            .catch(() => setGroupInfo(null));
    }, [activeConversation]);

    // 群成员变化(邀请/移出 Agent、拉人进群):刷新本页群信息,
    // @ 补全候选与消息徽标才能即时反映群内 Agent(全局 hook 只刷会话列表,不刷本页)。
    useEffect(() => {
        const off = wsClient.on('groupMembersChanged', (payload?: { groupId?: number }) => {
            if (!activeConversation || !isGroupConv(activeConversation)) return;
            if (payload?.groupId !== undefined && payload.groupId !== groupIdOf(activeConversation)) {
                return;
            }
            getGroupInfo(groupIdOf(activeConversation))
                .then((res) => setGroupInfo(res.data ?? null))
                .catch(() => setGroupInfo(null));
        });
        return () => off();
    }, [activeConversation]);

    // 是否在该消息前显示时间分隔(首条 or 与上一条间隔 > 5 分钟)
    const msgTime = (m: Message) => new Date(m.timestamp || m.createdAt || '').getTime();
    const shouldShowTime = (msgs: Message[], i: number) => {
        if (i <= 0) return true;
        return msgTime(msgs[i]) - msgTime(msgs[i - 1]) > 5 * 60 * 1000;
    };
    const formatMsgTime = (m: Message) => {
        const d = new Date(m.timestamp || m.createdAt || '');
        if (isNaN(d.getTime())) return '';
        const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        const now = new Date();
        return d.toDateString() === now.toDateString() ? hhmm : `${d.getMonth() + 1}/${d.getDate()} ${hhmm}`;
    };

    // 贴底策略:新消息 / 切换会话时滚到底;向上加载历史时不打扰当前视口位置
    const lastStickRef = useRef<{ conv: string | null; lastId?: string | number }>({ conv: null });
    useEffect(() => {
        const el = chatBodyRef.current;
        if (!el) return;
        const lastId = messages.length > 0 ? messages[messages.length - 1].id : undefined;
        const prev = lastStickRef.current;
        const shouldStick = prev.conv !== (activeConversation ?? null) || prev.lastId !== lastId;
        lastStickRef.current = { conv: activeConversation ?? null, lastId };
        if (!shouldStick) return;
        // 虚拟列表首帧按估算高度排版,测量回填后再贴一次底
        el.scrollTop = el.scrollHeight;
        requestAnimationFrame(() => {
            const box = chatBodyRef.current;
            if (box) box.scrollTop = box.scrollHeight;
        });
    }, [messages, activeConversation]);

    // 发送消息（文本由输入组件传入，草稿态不再驻留本组件）
    const sendMessage = (text: string) => {
        if (!text.trim() || !activeConversation) return;
        // 可靠上行:clientMsgId 幂等键,等服务端 message.ack 确认;超时自动同键重发。
        // 消息展示仍由 receiveMessage 下行回显驱动(这里不本地插入)。
        const clientMsgId = crypto.randomUUID();
        const sentAt = Date.now();
        // 群聊才带 @ 提及；mentionRanges 由选择候选时的结构化区间按最终正文裁剪而来，
        // 手动输入的 @ 文本不会进入范围；mentions(number[]) 仍供后端提醒/Agent 事件派发。
        const isGroup = isGroupConv(activeConversation);
        const ranges = isGroup
            ? prepareMentionRangesForSend(draftTextRef.current, text, mentionRangesRef.current)
            : [];
        const activeMentionIds = mentionUserIds(ranges);
        const extra = ranges.length > 0 ? { mentionRanges: ranges } : undefined;
        // 输入框已同步清空：立即清掉草稿/范围，避免与下一条消息串状态
        draftTextRef.current = '';
        setDraftText('');
        mentionRangesRef.current = [];
        setMentionOpen(false);
        wsClient
            .sendMessage({
                clientMsgId,
                conversationId: activeConversation,
                content: text,
                type: 'text',
                mentions: isGroup ? activeMentionIds : [],
                extra,
            })
            .then(() => {
                // RTT 打点:发出到收到 message.ack 的往返(可靠上行确认口径)。
                reportRealtimeRtt('ws', Date.now() - sentAt, 'message.send');
            })
            .catch((err: Error) => {
                console.error('消息发送未确认:', err.message);
            });
    };
    // 会话列表搜索:本地按「显示名」过滤(群聊标题 / 单聊好友备注或用户名),
    // 大小写不敏感;清空即恢复全量(微信会话搜索同款交互)。
    const [searchValue, setSearchValue] = useState('');
    const handleSearchChange = (value: string) => {
        setSearchValue(value);
    }
    const keyword = searchValue.trim().toLowerCase();
    // 会议记录消息(type=conference):客户端按 extra 本地化,避免后端写死中文。
    const conferenceRecordText = (msg: Message): string => {
        if (msg.type !== 'conference') return msg.content || '';
        const extra = (msg.extra ?? {}) as {
            conferenceEvent?: string;
            mediaType?: string;
            reason?: string;
        };
        const media = extra.mediaType === 'voice'
            ? t('conference.recordVoice')
            : t('conference.recordVideo');
        if (extra.conferenceEvent === 'started') {
            return t('conference.recordStarted', { media });
        }
        if (extra.conferenceEvent === 'ended') {
            return extra.reason === 'empty'
                ? t('conference.recordEndedAuto', { media })
                : t('conference.recordEnded', { media });
        }
        return msg.content || '';
    };
    // 会话活跃时间:新消息 > 用户会话 lastActivity(状态变化) > 会话 updatedAt/createdAt。
    // 微信的会话列表按最近活跃倒序;Redux 里是 map,必须显式排序,不能依赖插入顺序。
    const lastActivityById = new Map(globalUserConversations.map((uc) => [uc.conversationId, uc.lastActivity]));
    const conversationActivity = (id: string): number => {
        const last = lastMessages[id];
        if (last) {
            const t = Date.parse(last.timestamp || last.createdAt || '');
            if (!Number.isNaN(t)) return t;
        }
        const raw = lastActivityById.get(id) || globalConversations[id]?.updatedAt || globalConversations[id]?.createdAt;
        const t = Date.parse(raw || '');
        return Number.isNaN(t) ? 0 : t;
    };
    // 进行中的会议置顶:会议是实时状态,不应被新消息挤下去;结束后恢复按活跃时间排序。
    const hasActiveMeeting = (id: string): boolean => !!confState.activeByConversation[id];
    const visibleConversations = Object.values(globalConversations)
        .filter((item: Conversation) => {
            if (!keyword) return true;
            const name = isGroupConv(item.id)
                ? (item.title || '')
                : (friendDisplayName(parseConversationId(item.id)) || '');
            return name.toLowerCase().includes(keyword);
        })
        .sort((a: Conversation, b: Conversation) => {
            const aMeeting = hasActiveMeeting(a.id) ? 1 : 0;
            const bMeeting = hasActiveMeeting(b.id) ? 1 : 0;
            if (aMeeting !== bMeeting) return bMeeting - aMeeting;
            return conversationActivity(b.id) - conversationActivity(a.id);
        });
    // 按钮点击事件
    const handleClickHeaderIcon = (method: string) => {
        switch(method) {
            case 'handleClickEmoji':
                handleClickEmoji();
                break;
            case 'handleClickImage':
                void handleClickImage();
                break;
            case 'handleClickFile':
                void handleClickFile();
                break;
            case 'handleClickScreenshot':
                handleClickScreenshot();
                break;
            case 'handleClickChatRecord':
                handleClickChatRecord();
                break;
            case 'handleClickVoice':
                handleClickVoice();
                break;
            case 'handleClickVideo':
                handleClickVideo();
                break;
        }
    }
    // 表情
    const handleClickEmoji = () => {
        console.log('handleClickEmoji');
    }
    // 图片/文件：点击直接拉起系统选择器，选完立即上传并发送，不再弹中转面板
    const [uploadingCount, setUploadingCount] = useState(0);

    // 上传 -> 发送 WS 文件消息（图片以 type=file + image/* 的 fileInfo 表达，与接收端渲染一致）
    const sendFiles = useCallback(async (picked: File[]) => {
        if (!activeConversation || picked.length === 0) return;
        const list = picked.slice(0, MAX_BATCH);
        setUploadingCount((n) => n + list.length);

        for (const raw of list) {
            try {
                const isImage = raw.type.startsWith('image/');
                const file = isImage ? await compressImage(raw) : raw;
                const uploaded = await uploadFile(file, {
                    maxSize: isImage ? MAX_IMAGE_SIZE : MAX_FILE_SIZE,
                    chunkSize: 5 * 1024 * 1024,
                });

                const clientMsgId = crypto.randomUUID();
                const sentAt = Date.now();
                await wsClient.sendMessage({
                    clientMsgId,
                    conversationId: activeConversation,
                    content: isImage ? t('chat.sentImage') : t('chat.sentFile'),
                    type: 'file',
                    mentions: [],
                    fileInfo: {
                        fileName: uploaded.name,
                        fileSize: uploaded.size,
                        fileUrl: uploaded.url,
                        fileType: uploaded.type || 'application/octet-stream',
                        fileMd5: uploaded.md5,
                    },
                });
                reportRealtimeRtt('ws', Date.now() - sentAt, 'message.send');
            } catch (error) {
                const msg = error instanceof Error ? error.message : t('chat.errors.uploadFailed');
                toast.err(`${raw.name}: ${msg}`);
            } finally {
                setUploadingCount((n) => Math.max(0, n - 1));
            }
        }
    }, [activeConversation, toast, t]);

    // 图片：accept=image/*，可多选；系统相册/文件选择器直出
    const handleClickImage = () =>
        pickFiles({ accept: 'image/*', multiple: true }).then((files) => sendFiles(files));

    // 文件：任意类型，可多选
    const handleClickFile = () =>
        pickFiles({ multiple: true }).then((files) => sendFiles(files));
    // 截图
    const handleClickScreenshot = () => {
        console.log('handleClickScreenshot');
    }
    // 聊天记录
    const handleClickChatRecord = () => {
        console.log('handleClickChatRecord');
    }
    // 发起通话(语音/视频共用:取当前会话对方,再按类型发起)
    const startCallWithFriend = (callType: CallType) => {
        if (!activeConversation) {
            console.warn(t('chat.errors.noActiveConversation'));
            return;
        }
        // 群聊:1v1 通话入口改为多人会议(不支持对单个群成员发起私密通话)。
        if (isGroupConv(activeConversation)) {
            openGroupConference();
            return;
        }
        const friendId = parseConversationId(activeConversation);
        const friendInfo = globalFriendInfoList[friendId];
        if (!friendInfo) {
            console.warn(t('chat.errors.noFriendInfo'));
            return;
        }
        const targetUser: CallUser = {
            id: friendId,
            username: friendInfo.username,
            nickname: friendDisplayName(friendId) || friendInfo.username,
            avatar: friendInfo.avatar
                ? buildServerUrl(friendInfo.avatar)
                : defaultAvatar,
        };
        initiateCall(targetUser, callType);
    };
    const handleClickVoice = () => startCallWithFriend('voice');
    const handleClickVideo = () => startCallWithFriend('video');

    // 渲染消息内容的函数
    const renderMessageContent = (msg: Message, isSelf: boolean) => {
        // 会议记录:按普通发送者消息展示(群聊里显示发起人昵称 + 一条会议文本)
        if (msg.type === 'conference') {
            return (
                <MessageBubble
                    role={isSelf ? 'self' : 'other'}
                    content={conferenceRecordText(msg)}
                />
            );
        }
        // 文件消息
        if (msg.type === 'file' && msg.fileInfo) {
            const { fileName = '', fileSize = 0, fileUrl = '', fileType = '' } = msg.fileInfo;
            
            // 格式化文件大小
            const formatFileSize = (bytes: number) => {
                if (bytes === 0) return '0 Bytes';
                const k = 1024;
                const sizes = ['Bytes', 'KB', 'MB', 'GB'];
                const i = Math.floor(Math.log(bytes) / Math.log(k));
                return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
            };

            // 图片消息:微信式只展示图片本体(文件名/大小不进气泡),点击看原图
            if (fileType.startsWith('image/') && fileUrl) {
                return (
                    <div className={chatViewStyle.image_message}>
                        <img
                            src={buildServerUrl(fileUrl)}
                            alt={fileName}
                            loading="lazy"
                            onClick={() => window.open(buildServerUrl(fileUrl), '_blank', 'noopener,noreferrer')}
                        />
                    </div>
                );
            }
            if (fileType.startsWith('image/')) {
                return (
                    <MessageBubble
                        role={isSelf ? 'self' : 'other'}
                        content={`[${t('chat.iconLabels.image')}] ${fileName}`}
                    />
                );
            }
            return (
                <div className={chatViewStyle.file_message}>
                    <div className={chatViewStyle.file_icon}>
                        <i className="iconfont icon-folder" style={{ fontSize: '24px' }}></i>
                    </div>
                    <div className={chatViewStyle.file_info}>
                        <div>{fileName}</div>
                        <div>{formatFileSize(fileSize)}</div>
                    </div>
                    <button
                        onClick={() => {
                            const link = document.createElement('a');
                            link.href = buildServerUrl(fileUrl);
                            link.download = fileName;
                            document.body.appendChild(link);
                            link.click();
                            document.body.removeChild(link);
                        }}
                        className={chatViewStyle.download_btn}
                    >
                        {t('chat.download')}
                    </button>
                </div>
            );
        }
        
        // 文本消息:统一走共享 MessageBubble(微信式气泡本体);@ 提及按结构化范围高亮
        return (
            <MessageBubble
                role={isSelf ? 'self' : 'other'}
                content={<MentionText content={msg.content} extra={msg.extra} />}
            />
        );
    };

    const { initiateCall } = useCall();

    // 进入群聊时查询是否有进行中的会议(群头部入口 + 人数角标)。
    useEffect(() => {
        if (activeConversation && isGroupConv(activeConversation)) {
            queryActive(activeConversation);
        }
    }, [activeConversation, queryActive]);

    const activeConf = activeConversation ? confState.activeByConversation[activeConversation] : undefined;
    const inConference = confState.status === 'active' || confState.status === 'joining';
    // 会议胶囊里的主持人头像(群成员信息可能尚未加载,回退默认头像)
    const confHostMember = activeConf && groupInfo
        ? groupInfo.members.find((m) => m.userId === activeConf.hostId)
        : undefined;


    // 群头部"会议"入口:已在会议中不重复入会;有进行中会议直接加入,否则先选会议类型。
    const openGroupConference = () => {
        if (!activeConversation || !isGroupConv(activeConversation)) return;
        if (inConference) return;
        if (activeConf) {
            joinConference(activeConf.roomId, activeConf.mediaType, groupInfo?.name);
            return;
        }
        setConfSheetOpen(true);
    };
    const startGroupConference = (mediaType: ConfMediaType) => {
        if (!activeConversation || !isGroupConv(activeConversation)) return;
        const name = globalConversations[activeConversation]?.title
            || groupInfo?.name
            || t('group.defaultName');
        startConference(activeConversation, mediaType, name);
        setConfSheetOpen(false);
    };
    // 群聊头部两个按钮(语音/视频):有进行中会议直接加入,否则按对应类型发起会议。
    // 交互与单聊保持一致——点哪个图标就是哪种通话,不再弹二次选择。
    const startOrJoinGroupConference = (mediaType: ConfMediaType) => {
        if (!activeConversation || !isGroupConv(activeConversation)) return;
        if (inConference) return;
        if (activeConf) {
            joinConference(activeConf.roomId, activeConf.mediaType, groupInfo?.name);
            return;
        }
        startGroupConference(mediaType);
    };

    // 点击消息头像 → 进入对应用户详情页（私聊/群聊/本人统一入口）
    const openUserDetail = (
        user: ChatAvatarUser,
        extra?: { groupNickname?: string | null },
    ) => {
        const inGroup = Boolean(activeConversation && isGroupConv(activeConversation));
        const friendInfo = !inGroup ? globalFriendInfoList[user.userId] : undefined;
        navigate(`/profile/${user.userId}`, {
            state: {
                userId: user.userId,
                username: user.username ?? friendInfo?.username,
                nickname: user.nickname ?? null,
                avatar: user.avatar ?? friendInfo?.avatar ?? null,
                gender: friendInfo?.gender ?? null,
                type: user.type ?? 'user',
                agentId: user.agentId ?? null,
                fromConversationId: activeConversation ?? undefined,
                fromGroupName: inGroup ? groupInfo?.name : undefined,
                groupNickname: extra?.groupNickname ?? null,
            },
        });
    };

    // ── 群聊 @ 补全(桌面端) ─────────────────────────────────────────
    // Agent bot 识别:以 biz /group/info 成员项的 type === 'bot' 为准(支持群内多个 Agent)
    const isBot = (member: { type?: 'user' | 'bot' }) => member.type === 'bot';
    // 候选数据源:群成员(含全部 Agent bot),不含自己
    const mentionCandidates = (groupInfo?.members ?? []).filter((m) => m.userId !== userId);
    // 从输入内容提取最后一个 @ 之后的片段;无 @、片段含空格(已选定成员)则关闭面板
    const mentionQueryOf = (text: string): string | null => {
        const idx = text.lastIndexOf('@');
        if (idx < 0) return null;
        const frag = text.slice(idx + 1);
        // 片段含空白说明 @ 已完成后接内容,不再补全
        if (/\s/.test(frag)) return null;
        return frag;
    };
    // 输入变化:更新草稿快照 + 同步调整已选 mention 范围 + 决定候选面板显隐
    const handleInputChange = (text: string) => {
        const prev = draftTextRef.current;
        const nextRanges = adjustMentionRangesOnTextChange(prev, text, mentionRangesRef.current);
        mentionRangesRef.current = nextRanges;
        draftTextRef.current = text;
        setDraftText(text);
        if (!activeConversation || !isGroupConv(activeConversation)) {
            setMentionOpen(false);
            return;
        }
        const query = mentionQueryOf(text);
        setMentionOpen(query !== null);
    };
    // 候选过滤:按关键词匹配昵称/username(空关键词返回全部)
    const filteredCandidates = (() => {
        const q = mentionQueryOf(draftText);
        if (q === null) return [];
        const kw = q.trim().toLowerCase();
        if (!kw) return mentionCandidates;
        return mentionCandidates.filter((m) =>
            (m.nickname ?? '').toLowerCase().includes(kw) ||
            m.username.toLowerCase().includes(kw),
        );
    })();
    // 点击候选:替换 @片段 为 @昵称 ,登记结构化 mention 范围并回填输入框
    const pickMention = (m: { userId: number; nickname?: string | null; username: string }) => {
        const text = draftTextRef.current;
        const idx = text.lastIndexOf('@');
        if (idx < 0) return;
        const displayName = (m.nickname || m.username || '').trim();
        const next = applyPickedMention(text, idx, m.userId, displayName, mentionRangesRef.current);
        if (!next) return;
        mentionRangesRef.current = next.ranges;
        draftTextRef.current = next.text;
        setDraftText(next.text);
        setMentionOpen(false);
        // 把替换后的文本写回输入框(notify=false:父组件已同步更新 draftText/ranges)
        composerInputRef.current?.setText(next.text, { notify: false });
    };

    // 输入框顶部图标(表情 / 图片 / 文件 / 截图)
    // 图片与文件都是「点击即弹系统选择器」，不再有中转上传弹窗
    const leftActions: ComposerAction[] = [
        { label: t('chat.iconLabels.emoji'),      icon: 'icon-meh',            method: 'handleClickEmoji' },
        { label: t('chat.iconLabels.image'),      icon: 'icon-image',          method: 'handleClickImage' },
        { label: t('chat.iconLabels.file'),       icon: 'icon-folder',         method: 'handleClickFile' },
        { label: t('chat.iconLabels.screenshot'), icon: 'icon-scissor',        method: 'handleClickScreenshot' },
    ];
    // 移动端 ＋ 面板(微信式 2×4 宫格);只有相册/视频通话接真实功能,其余占位
    const mobilePanelActions: PanelAction[] = [
        { label: t('chat.panel.album'),     icon: 'icon-image',            method: 'album' },
        { label: t('chat.panel.camera'),    icon: 'icon-camera',           method: 'camera' },
        { label: t('chat.panel.videoCall'), icon: 'icon-videocameraadd',   method: 'videoCall' },
        { label: t('chat.panel.location'),  icon: 'icon-location',         method: 'location' },
        { label: t('chat.panel.redPacket'), icon: 'icon-moneycollect-fill', method: 'redPacket' },
        { label: t('chat.panel.gift'),      icon: 'icon-gift-fill',        method: 'gift' },
        { label: t('chat.panel.transfer'),  icon: 'icon-swap',             method: 'transfer' },
        { label: t('chat.panel.voiceInput'), icon: 'icon-audio',           method: 'voiceInput' },
    ];
    const handleMobilePanel = (method: string) => {
        switch (method) {
            case 'album': void handleClickImage(); break;
            // 视频通话:群聊弹「视频会议 / 语音会议」,单聊弹「视频通话 / 语音通话」
            case 'videoCall':
                if (activeConversation && isGroupConv(activeConversation)) setConfSheetOpen(true);
                else setCallSheetOpen(true);
                break;
            default: console.log('[chat panel]', method); // 占位:拍摄/位置/红包/礼物/转账/语音输入/表情
        }
    };

    return (
        <div className={`${chatViewStyle.chat_view_container} ${activeConversation ? chatViewStyle.has_active : ''}`}>
            {/* 左侧：对话列表 */}
            <div className={chatViewStyle.chat_view_left}>
                <SearchHeader onSearchChange={handleSearchChange} placeholder={t('chat.searchPlaceholder')} />
                <div className={chatViewStyle.chat_view_left_body}>
                        {keyword && visibleConversations.length === 0 && (
                            <div className={chatViewStyle.search_empty}>{t('chat.noSearchResult')}</div>
                        )}
                        {visibleConversations.map((item: Conversation) => {
                            const group = isGroupConv(item.id);
                            const fid = parseConversationId(item.id);
                            const last = lastMessages[item.id];
                            const lastSender = last
                                ? (group && item.id === activeConversation
                                    ? groupMemberName(last.senderId)
                                    : (globalFriendInfoList[last.senderId]?.username ?? ''))
                                : '';
                            const friendAvatar = globalFriendInfoList[fid]?.avatar
                                ? buildServerUrl(globalFriendInfoList[fid].avatar ?? '')
                                : defaultAvatar;
                            // 群内会议是实时状态:列表预览改为"视频/语音会议 · N 人在会议中",并加"会议中"标签。
                            const meeting = group ? confState.activeByConversation[item.id] : undefined;
                            const lastText = last
                                ? (last.type === 'conference' ? conferenceRecordText(last) : (last.content ?? ''))
                                : '';
                            const lastContent = group && lastSender
                                ? `${lastSender}: ${lastText}`
                                : lastText;
                            const content = meeting
                                ? `${meeting.mediaType === 'video' ? t('conference.videoMeeting') : t('conference.voiceMeeting')} · ${meeting.participantCount} ${t('conference.peopleIn')}`
                                : lastContent;
                            return (
                                <DisplayItem
                                    key={item.id}
                                    id={item.id}
                                    avatar={group ? defaultAvatar : friendAvatar}
                                    title={group ? (item.title || t('group.defaultName')) : friendDisplayName(fid)}
                                    content={content}
                                    time={last ? formatMsgTime(last) : undefined}
                                    badge={meeting ? t('conference.meetingBadge') : undefined}
                                    isActive={activeConversation === item.id}
                                    handleClick={handleClickConversation}
                                />
                            );
                        })}
                </div>
            </div>
            {/* 右侧：聊天窗口 */}
            <div className={chatViewStyle.chat_view_right}>
                {activeConversation ? (
                    <>
                        {/* 会话标题:移动端为 返回 / 居中标题 / ⋯ 三段栏(桌面端隐藏返回) */}
                        <div className={chatViewStyle.chat_header}>
                            <i className={chatViewStyle.back_btn} onClick={() => navigate('/chat')} />
                            <span className={chatViewStyle.chat_title}>
                                {isGroupConv(activeConversation)
                                    ? (() => {
                                        const base = globalConversations[activeConversation]?.title
                                            || groupInfo?.name
                                            || t('group.defaultName');
                                        // 群名里已带 (N) 时不再重复拼人数(历史群名兼容)
                                        return /\(\d+\)$/.test(base) || !groupInfo ? base : `${base}(${groupInfo.memberCount})`;
                                    })()
                                    : (friendDisplayName(parseConversationId(activeConversation)) || '')}
                            </span>
                            {/* 右侧动作:微信桌面端的 语音通话 / 视频通话 / 更多 三件套(移动端只留 ⋯) */}
                            <div className={chatViewStyle.header_actions}>
                                {/* 语音 / 视频两个按钮与单聊一致:群聊点它们走多人会议(有进行中会议则直接加入) */}
                                <i
                                    className={`iconfont icon-phone ${chatViewStyle.header_icon}`}
                                    data-testid="conf-entry-voice"
                                    title={t('chat.iconLabels.voice')}
                                    onClick={
                                        isGroupConv(activeConversation)
                                            ? () => startOrJoinGroupConference('voice')
                                            : handleClickVoice
                                    }
                                />
                                <span className={chatViewStyle.conf_entry}>
                                    <i
                                        className={`iconfont icon-videocameraadd ${chatViewStyle.header_icon}`}
                                        data-testid="conf-entry"
                                        title={t('chat.iconLabels.video')}
                                        onClick={
                                            isGroupConv(activeConversation)
                                                ? () => startOrJoinGroupConference('video')
                                                : handleClickVideo
                                        }
                                    />
                                    {isGroupConv(activeConversation) && activeConf && (
                                        <span className={chatViewStyle.conf_badge}>{activeConf.participantCount}</span>
                                    )}
                                </span>
                                {/* ⋯ 展开右侧群资料面板(群聊);单聊暂不接功能 */}
                                <i
                                    className={`iconfont icon-ellipsis ${chatViewStyle.more_btn}`}
                                    onClick={() => setInfoOpen((v) => !v)}
                                    data-testid="chat-more-btn"
                                />
                            </div>
                        </div>
                        {/* 消息列表:虚拟化渲染 + 滚动到顶自动加载更早历史 */}
                        <VirtualList
                            className={chatViewStyle.chat_body}
                            containerRef={chatBodyRef}
                            items={messages}
                            estimateItemHeight={64}
                            overscan={8}
                            getItemKey={(msg) => msg.id ?? `seq-${msg.seq}`}
                            onReachStart={loadEarlier}
                            renderItem={(msg: Message, index: number) => {
                                const isSelf = msg.senderId === userId;
                                const inGroup = isGroupConv(activeConversation!);
                                const friendId = parseConversationId(activeConversation!);
                                // 群聊取发送者群成员信息；单聊取会话对方；本人取当前登录资料
                                const senderMember = inGroup
                                    ? groupInfo?.members.find((m) => m.userId === msg.senderId)
                                    : undefined;
                                const senderFriend = !inGroup ? globalFriendInfoList[friendId] : undefined;
                                const senderIsBot = Boolean(senderMember && isBot(senderMember));
                                const avatarUser: ChatAvatarUser = isSelf
                                    ? {
                                        userId,
                                        username: meUsername,
                                        nickname: meNickname,
                                        avatar: userAvatar,
                                        type: 'user',
                                    }
                                    : senderIsBot
                                        ? {
                                            userId: msg.senderId,
                                            username: senderMember?.username,
                                            nickname: senderMember?.nickname,
                                            avatar: senderMember?.avatar,
                                            type: 'bot',
                                            agentId: senderMember?.agentId ?? null,
                                        }
                                        : {
                                            userId: msg.senderId,
                                            username: senderMember?.username ?? senderFriend?.username,
                                            nickname: senderMember?.nickname ?? null,
                                            avatar: senderMember?.avatar ?? senderFriend?.avatar ?? null,
                                            type: 'user',
                                        };
                                return (
                                    <div
                                        className={chatViewStyle.msg_item}
                                        data-testid="chat-message"
                                        data-self={isSelf ? 'true' : 'false'}
                                        data-msg-id={msg.id ?? msg.seq ?? ''}
                                    >
                                        {shouldShowTime(messages, index) && (
                                            <div className={chatViewStyle.time_sep}>{formatMsgTime(msg)}</div>
                                        )}
                                        <div className={isSelf ? chatViewStyle.self_msg : chatViewStyle.other_msg}>
                                            <ChatAvatar
                                                user={avatarUser}
                                                isSelf={isSelf}
                                                onClick={(u) =>
                                                    openUserDetail(u, {
                                                        groupNickname: senderMember?.nickname ?? null,
                                                    })
                                                }
                                            />
                                            <div className={chatViewStyle.msg_main}>
                                                {isGroupConv(activeConversation!) && !isSelf && (() => {
                                                    const sender = groupInfo?.members.find((m) => m.userId === msg.senderId);
                                                    if (sender && isBot(sender)) {
                                                        return (
                                                            <div className={chatViewStyle.msg_sender}>
                                                                <span
                                                                    className={chatViewStyle.bot_badge}
                                                                    data-testid="bot-badge"
                                                                >
                                                                    {sender.nickname || sender.username}
                                                                </span>
                                                            </div>
                                                        );
                                                    }
                                                    return (
                                                        <div className={chatViewStyle.msg_sender}>
                                                            {groupMemberName(msg.senderId)}
                                                        </div>
                                                    );
                                                })()}
                                                {renderMessageContent(msg, isSelf)}
                                            </div>
                                        </div>
                                    </div>
                                )
                            }}
                        />
                        {/* 会议进行中胶囊:固定在输入框正上方、左对齐;未入会成员点击即入会 */}
                        {activeConversation && isGroupConv(activeConversation) && activeConf && !inConference && (
                            <div className={chatViewStyle.conf_capsule_bar}>
                                <button
                                    type="button"
                                    className={chatViewStyle.conf_capsule}
                                    data-testid="conf-capsule"
                                    onClick={() => joinConference(activeConf.roomId, activeConf.mediaType, groupInfo?.name)}
                                >
                                    <span className={chatViewStyle.conf_capsule_dot} />
                                    <img
                                        className={chatViewStyle.conf_capsule_avatar}
                                        src={confHostMember?.avatar ? buildServerUrl(confHostMember.avatar) : defaultAvatar}
                                        alt=""
                                    />
                                    <span className={chatViewStyle.conf_capsule_text}>
                                        {activeConf.mediaType === 'video'
                                            ? t('conference.videoMeeting')
                                            : t('conference.voiceMeeting')}
                                        <em>{activeConf.participantCount} {t('conference.peopleIn')}</em>
                                    </span>
                                    <span className={chatViewStyle.conf_capsule_join}>{t('conference.join')}</span>
                                </button>
                            </div>
                        )}
                        {/* 上传进度:选完即传,期间在输入区上方给一条轻提示 */}
                        {uploadingCount > 0 && (
                            <div className={chatViewStyle.upload_tip}>
                                <i className="iconfont icon-sync" />
                                <span>{t('chat.uploading', { count: uploadingCount })}</span>
                            </div>
                        )}
                        {/* 输入框:移动端用微信式输入栏 + ＋面板,桌面端用工具条 Composer */}
                        {isMobile ? (
                            // TODO: 移动端 @ 补全暂未实现(桌面端 ChatComposer 已支持),后续接入
                            <MobileComposer
                                onSend={sendMessage}
                                placeholder=""
                                showMore
                                panelActions={mobilePanelActions}
                                onActionClick={handleMobilePanel}
                            />
                        ) : (
                            <div ref={mentionAnchorRef} className={chatViewStyle.composer_wrap}>
                                <ChatComposer
                                    ref={composerInputRef}
                                    onSend={sendMessage}
                                    placeholder=""
                                    leftActions={leftActions}
                                    onActionClick={handleClickHeaderIcon}
                                    inputRows={3}
                                    onInputChange={handleInputChange}
                                />
                                {/* @ 补全候选面板(桌面端群聊):仅输入 @ 片段时弹出 */}
                                {mentionOpen && filteredCandidates.length > 0 && (
                                    <div className={chatViewStyle.mention_pop}>
                                        {filteredCandidates.map((m) => (
                                            <div
                                                key={m.userId}
                                                className={chatViewStyle.mention_item}
                                                onClick={() => pickMention(m)}
                                                data-testid="mention-item"
                                            >
                                                <img
                                                    className={chatViewStyle.mention_avatar}
                                                    src={isBot(m)
                                                        ? resolveAgentAvatar(m.avatar)
                                                        : (m.avatar ? buildServerUrl(m.avatar) : defaultAvatar)}
                                                    alt=""
                                                />
                                                <span className={chatViewStyle.mention_name}>
                                                    {m.nickname || m.username}
                                                </span>
                                                {isBot(m) && (
                                                    <span className={chatViewStyle.mention_bot_badge}>
                                                        {t('group.agent.badge')}
                                                    </span>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </>
                ) : (
                    // 空态:微信是一枚居中淡色 Logo 水印 + 下方浅灰提示,不是一句干巴文案
                    <div className={chatViewStyle.no_chat}>
                        <i className="iconfont icon-message-fill" />
                        <span>{t('chat.noConversation')}</span>
                    </div>
                )}
            </div>
            {/* 群资料面板:仅群聊且有会话时展示 */}
            {activeConversation && isGroupConv(activeConversation) && infoOpen && (
                <GroupInfoPanel
                    groupId={groupIdOf(activeConversation)}
                    userId={userId}
                    onRenamed={(n) => {
                        // 改名是"一名多处":同步 Redux 里的会话标题,列表/头部一起变
                        const conv = globalConversations[activeConversation!];
                        if (conv) dispatch(addConversation({ ...conv, title: n }));
                        setGroupInfo((prev) => (prev ? { ...prev, name: n } : prev));
                    }}
                />
            )}
            {/* 视频/语音通话选择弹层(移动端点击 ＋面板「视频通话」弹出) */}
            <ActionSheet
                open={callSheetOpen}
                onClose={() => setCallSheetOpen(false)}
                items={[
                    { label: t('chat.panel.videoCall'), icon: 'icon-video', onClick: () => startCallWithFriend('video') },
                    { label: t('chat.panel.voiceCall'), icon: 'icon-phone', onClick: () => startCallWithFriend('voice') },
                ]}
            />
            {/* 群聊多人会议类型选择 */}
            <ActionSheet
                open={confSheetOpen}
                onClose={() => setConfSheetOpen(false)}
                items={[
                    { label: t('conference.videoMeeting'), icon: 'icon-video', onClick: () => startGroupConference('video') },
                    { label: t('conference.voiceMeeting'), icon: 'icon-phone', onClick: () => startGroupConference('voice') },
                ]}
            />
        </div>
    );
}

export default ChatView;