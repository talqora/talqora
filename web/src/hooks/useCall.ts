// ===== AVC 链路索引(按业务流程执行顺序,读代码时按编号从小到大读) =====
// AVC-01 useCall.ts:模块级单例状态 保存全局唯一的 WebRTCManager 与跨实例通话游标
// AVC-02 useCall.ts:initiateCall(状态与重置) 写呼叫状态、准备 ICE 配置并重建 PeerConnection
// AVC-03 useCall.ts:initiateCall(采集媒体) 申请麦克风/摄像头并保存本地流
// AVC-04 useCall.ts:initiateCall(offer 与 call:start) 创建 offer 并经 WS 发出通话邀请
// AVC-05 useCall.ts:useCall(WebRTC 回调-流与候选) 远端流到达收敛连接、本地 ICE 候选经 WS 上行
// AVC-06 useCall.ts:useCall(WebRTC 回调-状态与错误) 连接状态变化、relay 升级与重连宽限兜底
// AVC-07 useCall.ts:startDurationTimer 启动每秒通话计时
// AVC-08 useCall.ts:stopDurationTimer 停止通话计时
// AVC-09 useCall.ts:handleCallStart 收到来电邀请后振铃
// AVC-10 useCall.ts:acceptCall(恢复来电分支) 刷新恢复的来电改发新 offer 重协商
// AVC-11 useCall.ts:acceptCall(正常接听) 采集媒体、处理 offer 生成 answer 并回发 call:accept
// AVC-12 useCall.ts:handleCallAccept 主叫收到 answer 后设置远端描述
// AVC-13 useCall.ts:handleCallIce 接收 ICE 候选(远程描述未就绪时暂存)
// AVC-14 useCall.ts:rejectCall 拒接并发 call:reject
// AVC-15 useCall.ts:handleCallReject 收到对方拒接后收尾
// AVC-16 useCall.ts:terminateCall 挂断并发 call:end
// AVC-17 useCall.ts:handleCallEnd 收到对方挂断后收尾
// AVC-18 useCall.ts:handleCallBusy 收到忙线后结束呼叫
// AVC-19 useCall.ts:handleCallHandled 本人其他设备已处理来电时静默收起
// AVC-20 useCall.ts:handlePeerReconnecting 对端掉线进入重连中
// AVC-21 useCall.ts:toggleMute 切换本地静音
// AVC-22 useCall.ts:cleanup 清理通话资源与状态
// AVC-23 useCall.ts:rejoinCall 本端刷新/重载后重入会并重发 offer
// AVC-24 useCall.ts:escalateToRelay 直连失败后主叫升级 relay-only 重连
// AVC-25 useCall.ts:handleCallRejoin 收到对端 rejoin 后重建连接并回 answer
// AVC-26 useCall.ts:挂载恢复 effect 从 sessionStorage 恢复刷新前的通话上下文
// AVC-27 useCall.ts:持久化 effect 保存/清除活跃通话的精简上下文
// AVC-28 useCall.ts:未接来电与 resync 订阅 提示未接来电并响应回前台 rejoin 事件
// AVC-29 useCall.ts:call 事件监听注册与清理 绑定并注销 call:* 的 WS 监听
// AVC-30 useCall.ts:辅助 effect 定时打印 WebRTC 诊断状态
// AVC-31 conferenceMedia.ts:画质档位常量 按桌面/移动/Safari 决定采集分辨率与 simulcast 层
// AVC-32 useConference.ts:引擎单例回调 把 LiveKit 引擎事件转成 Redux 状态与断连兜底
// AVC-33 useConference.ts:startConference 发起会议并进入 joining
// AVC-34 useConference.ts:joinRoom/joinConference 发送 conf:join 加入会议
// AVC-35 useConference.ts:subscribe(conf:started/conf:exists) 发起回执或已有会议转为加入
// AVC-36 useConference.ts:subscribe(conf:joined) 加入回执进入 enterRoom
// AVC-37 useConference.ts:enterRoom 记录房间快照并连接媒体
// AVC-38 conferenceMedia.ts:connect 创建 Room 连接 SFU 并发布本地音视频
// AVC-39 conferenceMedia.ts:refreshLocalStream 聚合本地轨道生成 MediaStream
// AVC-40 useConference.ts:subscribe(其余 conf:* 事件) 处理成员/状态/结束/房间摘要/错误事件
// AVC-41 conferenceMedia.ts:setAudioEnabled/setVideoEnabled 开关本地麦克风与摄像头
// AVC-42 useConference.ts:toggleMute/toggleCamera 本地开关并广播媒体状态
// AVC-43 conferenceMedia.ts:setRemoteVideoQuality/setRemoteVideoSubscribed 按需选择订阅层与退订
// AVC-44 useConference.ts:setRemoteVideoQuality/setRemoteVideoSubscribed 转发远端画质与订阅控制
// AVC-45 conferenceMedia.ts:handleTrackSubscribed 远端轨道订阅后聚合 MediaStream
// AVC-46 conferenceMedia.ts:handleTrackUnsubscribed 远端轨道取消订阅后更新流
// AVC-47 conferenceMedia.ts:handleParticipantDisconnected 成员断开时清理其流与偏好
// AVC-48 conferenceMedia.ts:handleActiveSpeakers 活跃说话人列表转发给 UI
// AVC-49 conferenceMedia.ts:handleRoomDisconnected 区分主动断开与掉线
// AVC-50 conferenceMedia.ts:disconnect 主动断开 LiveKit 连接并清理状态
// AVC-51 useConference.ts:finish 结束媒体连接与计时并在 3.2s 后重置状态
// AVC-52 useConference.ts:leaveConference 离开会议(主持人发 conf:end,其他人发 conf:leave)
// AVC-53 useConference.ts:cancelJoining 取消发起或加入并补发清理信令
// AVC-54 useConference.ts:closeConference 关闭会议界面并断开媒体连接
// AVC-55 useConference.ts:挂载订阅 effect 绑定全局 conf:* WS 监听
// AVC-56 callApi.ts:getActiveCall 回前台探测活跃通话
// AVC-57 callApi.ts:getMissedCalls 拉取未接来电列表
import { createElement, useCallback, useEffect, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { RootState } from '../store/rootStore';
import { WebRTCManager } from '../utils/webrtc';
import { ensureIceServers } from '../utils/iceServers';
import { wsClient } from '../ws/wsClient';
import { searchUser } from '../globalApi/friendApi';
import type { MissedCall } from '../globalApi/callApi';
// 通话状态
import {
  startCall,
  receiveCall,
  connectCall,
  reconnectingCall,
  restoreCall,
  updatePendingOffer,
  endCall,
  resetCall,
  setLocalStream,
  setRemoteStream,
  toggleMute as toggleMuteAction,
  updateDuration,
  setError,
} from '../store/callStore';
// 通话类型
import type { CallUser, CallType, CallAcceptEvent, CallRejectEvent, CallEndEvent, CallIceEvent, CallStartEvent, CallRejoinEvent, CallBusyEvent, CallHandledEvent, CallPeerReconnectingEvent, SessionDescription } from '../globalType/call';
import { saveActiveCall, loadActiveCall, clearActiveCall, type PersistedCall } from '../utils/callPersist';
import { App as AntdApp, Button } from 'antd';

// wire 的 SessionDescription(type 为 string)适配为浏览器 RTCSessionDescriptionInit。
// type 在信令 wire 上即 'offer' | 'answer',故此处单个受控 cast 是安全的。
const toRtcSdp = (sd: SessionDescription): RTCSessionDescriptionInit => ({
  type: sd.type as RTCSdpType,
  sdp: sd.sdp,
});

// 【AVC-01】保存全局唯一的 WebRTCManager 与跨 hook 实例的通话游标。
//
// 【执行流程】页面存在多个 useCall() 调用点(friendModal/callModal/chatView),每处都是独立 hook 实例,
// 因此把 WebRTC 管理器、去重集合(processedEvents/acceptSentIds/missedNotified)、当前 callId、
// 重连宽限与计时器、relay 升级标志放到模块级变量(与 wsClient 同模式),全页只允许一份。
// 否则多实例各自建 PeerConnection、互抢信令:实测刷新后三实例各发一次 rejoin,answer 被其它实例的
// 防重逻辑丢弃导致重连失败,监控日志出现两种 PC 状态交替即为多实例铁证。
const webRTC = new WebRTCManager();
const processedEvents = new Set<string>();
const acceptSentIds = new Set<string>();
const missedNotified = new Set<string>(); // 未接来电提示去重(按 callId)
let currentCallId: string | null = null;
let reconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
let durationTimer: ReturnType<typeof setInterval> | null = null;
let rejoinAttempted = false;
let relayEscalated = false;
let escalateFn: (() => void) | null = null;


// 客户端重连宽限窗:ICE 中断后等待恢复的兜底时长,略大于服务端 grace(12s),让服务端先决断。
const RECONNECT_GRACE_MS = 15000;

// 通话会话核心(语音/视频共用):信令、WebRTC 协商、ICE、生命周期、计时全在这里,
// 与通话类型无关。类型差异只体现在「采集媒体是否取摄像头」与「邀请文案」两处,由 callState.callType 驱动;
// 渲染差异交给上层 VoiceCallPanel / VideoCallPanel,二者互不依赖。
export const useCall = () => {
  const { message, notification } = AntdApp.useApp();
  const dispatch = useDispatch();
  const callState = useSelector((state: RootState) => state.call);//通话状态
  const currentUser = useSelector((state: RootState) => state.user);// 当前用户
  // 最新 callState 引用(供 window 事件回调读取,避免闭包陷阱)
  const callStateRef = useRef(callState);
  useEffect(() => {
    callStateRef.current = callState;
  }, [callState]);
  
  // 【AVC-05】把 WebRTC 单例的回调绑定到 Redux:处理远端流到达与本地 ICE 候选上行。
  //
  // 【执行流程】组件挂载时给单例 webRTC 挂回调(卸载不销毁单例,因多处共享)。onRemoteStream:对端轨道经
  // RTCPeerConnection.ontrack 到达,说明媒体通道(DTLS 加密协商已完成)已通,先 dispatch(setRemoteStream) 交给
  // 画面渲染,再清重连宽限定时器、dispatch(connectCall) 收敛为已连接(startTime 仅首次设置,重连不清零时长)、
  // 启动每秒计时。onICECandidate:本端每收集到一个候选(host/srflx/relay 等可连地址)就经
  // wsClient.send('call:ice') 发给对端,callId 读模块变量避开关闭时的旧闭包;无活跃通话则忽略。
  useEffect(() => {
    const webrtc = webRTC;
    
    // 远程流回调：当收到远程音频流时触发
    webrtc.onRemoteStream = (stream) => {
      // 轨道：audio/video
      console.log('远程流轨道数量:', stream.getTracks().length);
      // 存到store，方便其他组件共享处理音频流
      dispatch(setRemoteStream(stream));
      // 媒体流到达 = 连接(或重连)实际建立(媒体经 DTLS,DTLS 完成即连接已通)。
      // 双保险:重连场景若 connectionState 回调丢失/延迟,UI 会卡在"重连中"——此处直接收敛为已连接。
      // connectCall 幂等:startTime 仅首次设置,重连不清零通话时长;首通时媒体到达亦代表连接建立。
      if (reconnectGraceTimer) { clearTimeout(reconnectGraceTimer); reconnectGraceTimer = null; }
      dispatch(connectCall());
      startDurationTimer();
    };
    
    // ICE候选回调：当收到ICE候选时触发
    // 注： onICECandidate 在webrtc.ts中设置，在这里定义业务逻辑
    webrtc.onICECandidate = (candidate) => {
      // 读取模块级最新 callId，避免闭包问题
      if (currentCallId) {
        console.log('生成ICE候选，发送给对端');
        // console.log('候选类型:', candidate.candidate?.split(' ')[7]); // host/srflx/relay等
        wsClient.send('call:ice', {
          callId: currentCallId, // 当前通话的id
          candidate, // ICE候选
        });
      } else {
        console.warn('收到ICE候选但没有活跃通话，忽略');
        console.log('当前callId:', currentCallId);
      }
    };
    
    // 【AVC-06】监听连接状态变化与错误:连通收敛、断线进入重连、超时兜底结束。
    //
    // 【执行流程】connected 时重复 AVC-05 的收敛动作(清宽限定时器、connectCall、启动计时)并提示已连接;
    // disconnected/failed 时不立即挂断,dispatch(reconnectingCall) 进入"重连中"并起 15s 宽限定时器
    // (RECONNECT_GRACE_MS 略大于服务端 12s grace,让服务端先决断),超时仍未恢复才提示并 cleanup。
    // 首次 failed 且尚未升级过 relay 时调 escalateFn(见 AVC-24)改为只走 TURN 中继(穿 VPN/对称 NAT/防火墙);
    // onError 只记错误并弹提示。卸载时只停计时器,不销毁单例。
    webrtc.onConnectionStateChange = async (state) => {
      console.log('WebRTC连接状态变化:', state);

      if (state === 'connected') {
        // 连接(或重连)建立:清重连宽限定时器;connectCall 保留 startTime,重连不清零通话时长。
        if (reconnectGraceTimer) { clearTimeout(reconnectGraceTimer); reconnectGraceTimer = null; }
        dispatch(connectCall());
        startDurationTimer();
        message.success('通话已连接');
      } else if (state === 'connecting') {
        console.log('WebRTC正在建立连接...');
      } else if (state === 'failed' || state === 'disconnected') {
        // 中断不立即结束:进入 reconnecting 等对端 rejoin / 本端恢复;宽限超时仍未恢复才兜底结束。
        console.warn('WebRTC连接中断,进入重连等待:', state);
        // 自适应升级:首次 failed(而非临时 disconnected)且尚未升级过 → 升级为 relay-only 重连,
        // 强制媒体走能穿 VPN/对称NAT/严格防火墙的 TURN over TCP/TLS。grace 定时器仍作最终兜底。
        if (state === 'failed' && !relayEscalated && !webrtc.isForceRelay) {
          console.warn('P2P/直连失败,升级为 relay-only 重连');
          escalateFn?.();
        }
        dispatch(reconnectingCall());
        if (!reconnectGraceTimer) {
          reconnectGraceTimer = setTimeout(() => {
            reconnectGraceTimer = null;
            dispatch(setError('重连超时,通话结束'));
            message.error('重连超时,通话已结束');
            cleanup();
          }, RECONNECT_GRACE_MS);
        }
      }
    };
    
    // 错误回调
    webrtc.onError = (error) => {
      dispatch(setError(error.message));
      message.error(`通话错误: ${error.message}`);
    };

    return () => {
      // 单例不随组件卸载销毁(被 friendModal/callModal/chatView 多处共享);
      // 通话资源由通话状态机的 cleanup() 管理。
      stopDurationTimer();
    };
  }, []);

  // 实时信令事件监听(gateway /ws)
  useEffect(() => {
    // 【AVC-09】收到来电邀请后写入 Redux 并振铃提示。
    //
    // 【执行流程】先幂等去重:若 callState 已活跃且 callId 相同(回前台 resync 已恢复该来电),直接跳过,
    // 防止邮箱重放 call:start 造成双提示/双弹窗。校验已登录、event.from 与 event.offer 存在后,
    // 把 wire 上的 offer(SDP 字符串)转为 RTCSessionDescriptionInit 存入 pendingOffer,
    // dispatch(receiveCall) 把 callStore 置为 ringing 并记下双方用户和 callType,
    // 最后 message.info 提示"某某向您发起语音/视频通话",等用户点接听(见 AVC-10/AVC-11)。
    const handleCallStart = async (event: CallStartEvent) => {
      console.log('收到通话邀请:', event.callId);
      // 幂等:回前台 resync 已恢复该来电(callState 活跃且同 callId)时,
      // 邮箱重放的 call:start 不再重复振铃(防双提示/双弹窗)。
      if (callState.isActive && callState.callId === event.callId) {
        console.log('该来电已恢复(重放帧),跳过重复振铃', event.callId);
        return;
      }
      try {
        if (!currentUser) {
          throw new Error('用户未登录');
        }
        if (!event.from || !event.offer) return;
        // 更新store状态，保存offer,SDP保存在点击接受通话中处理
        const callType: CallType = event.callType === 'video' ? 'video' : 'voice';
        dispatch(receiveCall({
          callId: event.callId,
          localUser: {
            id: currentUser.id,
            username: currentUser.username,
            nickname: currentUser.nickname ?? '',
            avatar: currentUser.avatar ?? '',
          },
          remoteUser: event.from,
          offer: toRtcSdp(event.offer), // 保存offer
          callType,
        }));
        // 显示通话邀请
        message.info(`${event.from.nickname} 向您发起${callType === 'video' ? '视频' : '语音'}通话`);
      } catch (error) {
        console.error(' 处理通话邀请失败:', error);
        message.error('处理通话邀请失败');
      }
    };

    // 【AVC-12】主叫收到 call:accept 后设置远端 answer 描述完成 SDP 协商。
    //
    // 【执行流程】三层防重:processedEvents 里有 accept_<callId> 直接跳过;WebRTC 信令状态已是 stable 说明
    // answer 处理过,也跳过(多实例重复订阅的嫌疑);再校验 callId 与当前通话一致。通过后标记已处理,
    // 调用 webRTC.handleAnswer(answer):setRemoteDescription(设远端 answer) → processPendingIceCandidates
    // (把先到暂存的 ICE 候选依次 addIceCandidate) → 结束协商。失败时 setError 并删除去重标记允许重试。
    const handleCallAccept = async (event: CallAcceptEvent) => {
      console.log('收到通话接受事件:', event.callId);
      // 重复处理检查
      if (processedEvents.has(`accept_${event.callId}`)) {
        console.log('重复的accept事件，跳过处理');
        return;
      }
      // 检查WebRTC状态，如果已经是stable说明已经处理过Answer
      if (webRTC?.getDetailedState()?.signalingState === 'stable') {
        console.log('WebRTC状态已是stable，跳过重复的Answer处理(多实例重复订阅嫌疑)', event.callId);
        return;
      }
      processedEvents.add(`accept_${event.callId}`); // 添加事件标记，防止重复处理
      console.log('通话被接受:', event.callId, '当前callId:', callState.callId);

      try {
        if (!webRTC) {
          console.error('WebRTC管理器不存在');
          return;
        }
        if (event.callId !== callState.callId) {
          console.warn('忽略无关的accept事件', { 
            eventCallId: event.callId, 
            currentCallId: callState.callId 
          });
          return;
        }

        // 详细状态检查和日志
        const state = webRTC.getDetailedState();
        console.log('处理Answer前的详细状态:', state);

        // 处理Answer
        // WebRTC标准允许在某些情况下状态可能不是严格的have-local-offer
        if (!event.answer) return;
        await webRTC.handleAnswer(toRtcSdp(event.answer));
        console.log('Answer处理完成，等待连接建立');
        
      } catch (error) {
        console.error('处理Answer失败:', error);
        dispatch(setError('连接建立失败: ' + (error as Error).message));
        message.error('连接建立失败');
        // 清理事件标记，允许重试
        processedEvents.delete(`accept_${event.callId}`);
      }
    };

    // 【AVC-15】收到对方拒接 call:reject 后结束本端通话。
    //
    // 【执行流程】只有 callId 与当前通话一致才处理:dispatch(endCall) 把状态置为 ended 并结算时长,
    // message.info 提示"对方拒绝了通话",随后 cleanup()(见 AVC-22)关 PC、停计时、清持久化与去重集合。
    const handleCallReject = (event: CallRejectEvent) => {
      console.log('通话被拒绝:', event.callId);
      if (event.callId === callState.callId) {
        dispatch(endCall()); // 结束通话
        message.info('对方拒绝了通话');
        cleanup(); // 清理通话资源
      }
    };

    // 【AVC-17】收到对方挂断 call:end 后收尾本端通话。
    //
    // 【执行流程】callId 匹配当前通话时:dispatch(endCall) 结算时长并置 ended,message.info 提示"通话已结束",
    // 再 cleanup() 释放 PeerConnection、媒体轨道、计时器和持久化记录。
    const handleCallEnd = (event: CallEndEvent) => {
      if (event.callId === callState.callId) {
        dispatch(endCall());
        message.info('通话已结束');
        cleanup();
      }
    };

    // 【AVC-13】接收对端发来的 ICE 候选并交给 PeerConnection。
    //
    // 【执行流程】校验 WebRTC 存在、event.callId 等于当前 callState.callId(不匹配的旧候选丢弃)、
    // candidate 非空后,调用 webRTC.addIceCandidate(candidate)。若本端还没 setRemoteDescription(候选比
    // offer/answer 先到),addIceCandidate 会把它暂存到 pendingIceCandidates,等 handleOffer/handleAnswer
    // 设置完远端描述后再依次应用;单个候选失败只告警,不中断通话(可继续尝试其它候选)。
    const handleCallIce = async (event: CallIceEvent) => {
      try {
        if (!webRTC) {
          console.warn('WebRTC管理器不存在，忽略ICE候选');
          return;
        }
        
        if (event.callId !== callState.callId) {
          console.warn('ICE候选callId不匹配，忽略', {
            eventCallId: event.callId,
            currentCallId: callState.callId
          });
          return;
        }
        
        if (!event.candidate) return;
        console.log('候选类型:', event.candidate.candidate?.split(' ')[7]);
        await webRTC.addIceCandidate(event.candidate);
        console.log('ICE候选处理成功');
        
      } catch (error) {
        console.warn('处理ICE候选失败:', error);
        // ICE候选失败不应该中断通话，继续尝试其他候选
      }
    };

    // 【AVC-25】收到对端 rejoin 后重建本地连接、处理其新 offer 并回 answer 完成重协商。
    //
    // 【执行流程】先校验 WebRTC 存在、callId 匹配且带 offer。若本端还在 ringing(主叫刷新后重发 offer,
    // 被叫仍在振铃):只 dispatch(updatePendingOffer) 替换待接听 offer,等用户接听再协商,不在此自动处理。
    // 否则 dispatch(reconnectingCall),若 event.relay 为真说明对端已切 relay-only,本端也 setForceRelay(true)
    // (双方都只走中继才建得起来);ensureIceServers 后 webRTC.reset() 新建 PC(保留本地流,不重采媒体),
    // 仅本地流缺失才 getUserMedia;最后 handleOffer(新 offer 生成 answer) 并 wsClient.send('call:accept') 回发。
    const handleCallRejoin = async (event: CallRejoinEvent) => {
      if (!webRTC || event.callId !== callState.callId || !event.offer) {
        console.log('[rejoin-peer] 收到对端 rejoin 但忽略', {
          hasRtc: !!webRTC, eventCallId: event.callId, myCallId: callState.callId, hasOffer: !!event.offer,
        });
        return;
      }
      console.log('[rejoin-peer] 收到对端 rejoin,开始重协商');
      // 主叫刷新后重发新 offer,而本端是仍在振铃的被叫:仅替换 pendingOffer,等用户接听(不在此自动协商)。
      if (callState.status === 'ringing') {
        dispatch(updatePendingOffer(toRtcSdp(event.offer)));
        return;
      }
      try {
        dispatch(reconnectingCall());
        currentCallId = event.callId;
        // 对端因直连失败升级到 relay:本端同步切 relay-only —— 双方都只走中继才建得起来。
        // relay 是客户端内部信令提示(服务端原样转发),未进 IDL,故就地窄化读取。
        if ((event as CallRejoinEvent & { relay?: boolean }).relay) {
          relayEscalated = true;
          webRTC.setForceRelay(true);
        }
        // 建连前确保有最新 ICE servers(coturn STUN + 短期凭据 TURN);reset() 会用它重建 PeerConnection。
        await ensureIceServers();
        webRTC.reset(); // reset 保留本地流(重协商复用,不再重新采集媒体)
        await new Promise((r) => setTimeout(r, 200));
        // 仅在本地流确实缺失时(如接受来电后尚未采集)才重新 getUserMedia;
        // 通话中收到对端 rejoin 时流仍在,复用即可——重新采集会弹权限/设备忙,挂起重协商(实测根因)。
        if (!webRTC.localMediaStream) {
          const localStream = await webRTC.getUserMedia(callState.callType === 'video');
          dispatch(setLocalStream(localStream));
        }
        const answer = await webRTC.handleOffer(toRtcSdp(event.offer));
        wsClient.send('call:accept', {
          callId: event.callId,
          from: callState.localUser?.id,
          to: callState.remoteUser?.id,
          answer,
        });
      } catch (error) {
        console.error('处理对端重连失败:', error);
      }
    };

    // 【AVC-18】主叫收到 call:busy(被叫已在另一通通话中)后结束呼叫。
    //
    // 【执行流程】callId 匹配时提示"对方忙线中",dispatch(endCall) 置 ended 并调 cleanup() 释放资源。
    const handleCallBusy = (event: CallBusyEvent) => {
      if (event.callId !== callState.callId) return;
      message.info('对方忙线中');
      dispatch(endCall());
      cleanup();
    };

    // 【AVC-19】本人其他设备/标签页已处理此来电时静默收起,不再振铃。
    //
    // 【执行流程】callId 匹配时直接做一次不留提示的清理:清重连宽限定时器、webRTC.cleanup() 关 PC 与轨道、
    // 停计时、清空去重集合与 currentCallId、删掉 sessionStorage 持久化(clearActiveCall),
    // 最后 dispatch(resetCall) 把 callStore 归位为初始态(不经过 ended,界面直接消失)。
    const handleCallHandled = (event: CallHandledEvent) => {
      if (event.callId !== callState.callId) return;
      if (reconnectGraceTimer) { clearTimeout(reconnectGraceTimer); reconnectGraceTimer = null; }
      webRTC?.cleanup();
      stopDurationTimer();
      processedEvents.clear();
      acceptSentIds.clear();
      currentCallId = null;
      clearActiveCall();
      dispatch(resetCall());
    };

    // 【AVC-20】收到服务端通知"对端掉线处于 grace 重连窗"时切到重连中状态。
    //
    // 【执行流程】callId 匹配且当前 status 是 connected 或 reconnecting 时,dispatch(reconnectingCall)
    // 把界面切到"重连中";邀请期(ringing/calling)不切,保留来电振铃/呼叫界面,避免把未接通的通话误显示为重连。
    const handlePeerReconnecting = (event: CallPeerReconnectingEvent) => {
      if (event.callId !== callState.callId) return;
      if (callState.status === 'connected' || callState.status === 'reconnecting') {
        dispatch(reconnectingCall());
      }
    };

    // 【AVC-29】绑定 call:* 信令事件监听器,并在 effect 清理时逐个取消订阅。
    //
    // 【执行流程】用 wsClient.on 注册 call:start/accept/reject/end/ice/rejoin/busy/handled/peer-reconnecting
    // 九个监听,每个调用返回一个取消订阅函数(offStart/offAccept...);同时清空 processedEvents。
    // effect 依赖 callId/status/callType/双方用户/currentUser/dispatch,任一变化就注销旧监听再按最新状态重新绑定,
    // 让处理函数总能读到最新闭包;组件卸载时也走同一清理,避免重复处理或内存泄漏。
    const offStart = wsClient.on('call:start', handleCallStart);
    const offAccept = wsClient.on('call:accept', handleCallAccept);
    const offReject = wsClient.on('call:reject', handleCallReject);
    const offEnd = wsClient.on('call:end', handleCallEnd);
    const offIce = wsClient.on('call:ice', handleCallIce);
    const offRejoin = wsClient.on('call:rejoin', handleCallRejoin);
    const offBusy = wsClient.on('call:busy', handleCallBusy);
    const offHandled = wsClient.on('call:handled', handleCallHandled);
    const offPeerRec = wsClient.on('call:peer-reconnecting', handlePeerReconnecting);

    // 清理监听器
    return () => {
      console.log('清理 ws 事件监听器');
      processedEvents.clear();
      offStart();
      offAccept();
      offReject();
      offEnd();
      offIce();
      offRejoin();
      offBusy();
      offHandled();
      offPeerRec();
    };
  }, [callState.callId, callState.status, callState.callType, callState.localUser, callState.remoteUser, currentUser, dispatch]);

  // 同步callId到ref，避免ICE候选回调中的闭包问题
  useEffect(() => {
    currentCallId = callState.callId; // 同步callId到ref，避免ICE候选回调中的闭包问题
    console.log('callId已同步到ref:', callState.callId);
  }, [callState.callId]);// 依赖callId是唯一依赖

  // 【AVC-07】启动每秒一次的通话计时。
  //
  // 【执行流程】若已有 durationTimer 先清掉避免叠加;再 setInterval 每 1000ms dispatch(updateDuration()),
  // callStore 用 Date.now() - startTime 算出新 duration 供界面显示。连接建立时由 AVC-05/AVC-06 调用。
  const startDurationTimer = useCallback(() => {
    if (durationTimer) {
      clearInterval(durationTimer);
    }
    durationTimer = setInterval(() => {
      dispatch(updateDuration());
    }, 1000);
  }, [dispatch]);

  // 【AVC-08】停止通话计时定时器。
  //
  // 【执行流程】如果 durationTimer 存在就 clearInterval 并置 null;在 cleanup、其他端已处理、组件卸载时调用。
  const stopDurationTimer = useCallback(() => {
    if (durationTimer) {
      clearInterval(durationTimer);
      durationTimer = null;
    }
  }, []);

  // 【AVC-22】清理通话资源并重置状态。
  //
  // 【执行流程】先清重连宽限定时器,clearActiveCall() 删除 sessionStorage 持久化(刷新后不再误恢复),
  // 停计时器;webRTC.cleanup() 停掉本地轨道并关闭 PeerConnection;dispatch 把 local/remote stream 置 null,
  // 清空 processedEvents/acceptSentIds/currentCallId。最后延迟 3000ms 才 dispatch(resetCall) 归位初始态,
  // 留出 3s 让"通话已结束/拒接"界面与时长展示一下再消失。
  const cleanup = useCallback(() => {
    console.log('清理通话资源');
    if (reconnectGraceTimer) { clearTimeout(reconnectGraceTimer); reconnectGraceTimer = null; }
    clearActiveCall(); // 清持久化,刷新后不再误恢复
    stopDurationTimer();
    if (webRTC) {
      webRTC.cleanup();
    }
    dispatch(setLocalStream(null));
    dispatch(setRemoteStream(null));
    
    // 清理所有事件处理标记
    processedEvents.clear();
    acceptSentIds.clear();
    currentCallId = null;
    
    setTimeout(() => {
      dispatch(resetCall());
    }, 3000);
  }, [dispatch, stopDurationTimer]);

  // 【AVC-02】发起呼叫:写 Redux 状态、准备 ICE 配置并重建干净的 PeerConnection。
  //
  // 【执行流程】先校验已登录且 WebRTC 管理器存在,生成 callId 格式 call_<主叫id>_<被叫id>_<时间戳>,
  // dispatch(startCall) 把 callStore 置为 calling 并记下双方用户和 callType(voice/video)。
  // 然后复位 relay 升级标志(新通话从 P2P 优先开始),await ensureIceServers() 拉取 STUN/TURN 配置
  // (自建 coturn,带短期凭据),webRTC.reset() 用新配置重建 PC 并等 200ms 让旧连接收尾;
  // 接着采集媒体(见 AVC-03)。任一步失败则 setError、弹错误提示并 cleanup。
  const initiateCall = useCallback(async (targetUser: CallUser, callType: CallType = 'voice') => {
    console.log('发起通话给:', targetUser.username, '类型:', callType);

    try {
      if (!currentUser) {
        throw new Error('用户未登录');
      }

      if (!webRTC) {
        throw new Error('WebRTC服务不可用');
      }

      const callId = `call_${currentUser.id}_${targetUser.id}_${Date.now()}`;

      // 1. 先更新状态
      dispatch(startCall({
        callId,
        localUser: {
          id: currentUser.id,
          username: currentUser.username,
          nickname: currentUser.nickname ?? '',
          avatar: currentUser.avatar ?? '',
        },
        remoteUser: targetUser,
        callType,
      }));

      // 2. 重置WebRTC状态，确保干净开始
      console.log('重置WebRTC状态，确保干净的连接开始');
      // 新通话从默认(P2P 优先)开始;清掉上一通可能残留的 relay 升级标志。
      relayEscalated = false;
      webRTC.setForceRelay(false);
      // 建连前确保有最新 ICE servers(coturn STUN + 短期凭据 TURN);reset() 会用它重建 PeerConnection。
      await ensureIceServers();
      webRTC.reset();
      await new Promise(resolve => setTimeout(resolve, 200));

      // 【AVC-03】申请麦克风/摄像头权限并保存本地媒体流。
      //
      // 【执行流程】调用 webRTC.getUserMedia(callType === 'video'):任何通话都请求音频(回声消除/降噪/
      // 自动增益,44100Hz),仅视频通话才带视频约束(ideal 1280x720、前置摄像头);权限被拒或设备被占用会抛中文错误。
      // 拿到 MediaStream 后 dispatch(setLocalStream) 存进 callStore 供本地预览,WebRTCManager 也保存它,
      // 等 createOffer/handleOffer 时把每条轨道 addTrack 到 PeerConnection(已存在则不重复添加)。
      console.log('获取本地媒体流...');
      const localStream = await webRTC.getUserMedia(callType === 'video');
      dispatch(setLocalStream(localStream));

      // 【AVC-04】创建 offer 并通过业务 WS 发出 call:start 邀请。
      //
      // 【执行流程】webRTC.createOffer() 先 ensurePeer 并把本地轨道 addTrack,再 createOffer 生成 SDP
      // (offer 是本端媒体能力与收发布局的提议),setLocalDescription 设为本地描述并自动开始收集 ICE 候选;
      // 随后校验 signalingState 必须是 have-local-offer(否则抛错),再 wsClient.send('call:start',
      // { callId, from, to, offer, callType }) 发出邀请,由服务端转给被叫并回执。
      // 之后主叫等 call:accept(见 AVC-12),ICE 候选由 AVC-05 的 onICECandidate 异步逐个发出。
      console.log('创建通话请求(Offer)...');
      const offer = await webRTC.createOffer();
      
      // 5. 验证offer创建后的状态
      const stateAfterOffer = webRTC.getDetailedState();
      console.log('Offer创建后状态:', stateAfterOffer);
      
      if (stateAfterOffer?.signalingState !== 'have-local-offer') {
        throw new Error(`Offer创建后状态异常: ${stateAfterOffer?.signalingState}`);
      }

      // 6. 发送通话邀请
      // 注意：setLocalDescription后就会自动开始ICE候选收集
      // ICE候选会通过onicecandidate监听事件异步发送给对端
      console.log('发送通话邀请，ICE候选收集已启动');
      wsClient.send('call:start', {
        callId,
        from: {
          id: currentUser.id,
          username: currentUser.username,
          nickname: currentUser.nickname ?? '',
          avatar: currentUser.avatar ?? '',
        },
        to: targetUser,
        offer, // SDP 对象
        callType,
      });

      console.log('通话发起成功，等待对方接受');

    } catch (error) {
      console.error('发起通话失败:', error);
      const errorMessage = error instanceof Error ? error.message : '发起通话失败';
      dispatch(setError(errorMessage));
      message.error(errorMessage);
      cleanup();
    }
  }, [currentUser, dispatch, cleanup, message]);

  // 【AVC-23】本端刷新/重载后重新入会:新建 PC、重取媒体、发新 offer 请对端重协商恢复连接。
  //
  // 【执行流程】重连方永远是"发 offer"的一方(无论原先主叫还是被叫),对端收到 call:rejoin 后回 answer(见 AVC-25)。
  // 若 relayOnly 先把 relayEscalated 置真并 setForceRelay(true);ensureIceServers 后 reset 新建 PC并等 200ms,
  // getUserMedia 重采媒体,createOffer(本地描述+启动收集 ICE),wsClient.send('call:rejoin',
  // { callId, from, to, offer, relay }) 发出。WS 未连接时 send 静默丢弃返回 false,则每 500ms 重试直到连上补发。
  const rejoinCall = useCallback(async (persisted: PersistedCall, relayOnly = false) => {
    if (!webRTC || !currentUser) {
      console.warn('[rejoin] 前置条件不满足', { hasRtc: !!webRTC, hasUser: !!currentUser });
      return;
    }
    try {
      console.log('[rejoin] 步骤1: 开始重入会', persisted.callId, 'ws已连接=', wsClient.isConnected());
      currentCallId = persisted.callId;
      // relayOnly:直连失败后的升级重连,本端切 relay-only 并让对端也切(穿 VPN/对称NAT/防火墙)。
      if (relayOnly) {
        relayEscalated = true;
        webRTC.setForceRelay(true);
      }
      await ensureIceServers();
      webRTC.reset();
      await new Promise((resolve) => setTimeout(resolve, 200));
      console.log('[rejoin] 步骤2: reset 完成,开始采集媒体');
      const localStream = await webRTC.getUserMedia(persisted.callType === 'video');
      dispatch(setLocalStream(localStream));
      console.log('[rejoin] 步骤3: 媒体就绪,创建 offer');
      const offer = await webRTC.createOffer();
      const sent = wsClient.send('call:rejoin', {
        callId: persisted.callId,
        from: {
          id: currentUser.id,
          username: currentUser.username,
          nickname: currentUser.nickname ?? '',
          avatar: currentUser.avatar ?? '',
        },
        to: persisted.peer,
        offer,
        relay: relayOnly,
      });
      console.log('[rejoin] 步骤4: call:rejoin 发送', sent ? '成功' : '失败(WS 未连接,帧被丢弃!)');
      if (!sent) {
        // WS 未就绪时 send 静默丢弃:等连接建立后补发(刷新后 WS 重连可能晚于 rejoin 流程)
        const retry = () => {
          if (wsClient.isConnected()) {
            const ok = wsClient.send('call:rejoin', {
              callId: persisted.callId,
              from: {
                id: currentUser.id,
                username: currentUser.username,
                nickname: currentUser.nickname ?? '',
                avatar: currentUser.avatar ?? '',
              },
              to: persisted.peer,
              offer,
              relay: relayOnly,
            });
            console.log('[rejoin] WS 就绪后补发 call:rejoin:', ok ? '成功' : '仍失败');
            return ok;
          }
          setTimeout(retry, 500);
          return false;
        };
        setTimeout(retry, 500);
      }
    } catch (error) {
      console.error('[rejoin] 重新入会失败:', error);
      dispatch(setError('重连失败'));
      cleanup();
    }
  }, [currentUser, dispatch, cleanup]);

  // 【AVC-24】直连失败后升级为 relay-only 重连,让媒体改走 TURN 中继。
  //
  // 【执行流程】若已经升级过或缺少 WebRTC/callId/对端则直接返回(每通只升一次);从 callId 第 2 段
  // 解析出主叫 id 判断本端是否主叫,先 setForceRelay(true) 让本端后续重建的 PC 只走中继。
  // 只有主叫立即调 rejoinCall(..., true) 重发带 relay 标记的新 offer(对端收到后会同步切 relay 并回 answer);
  // 被叫只本地切 relay,等主叫的 relay rejoin 到来(见 AVC-25)。
  const escalateToRelay = useCallback(() => {
    if (relayEscalated || !webRTC || !callState.callId || !callState.remoteUser) return;
    const callerId = Number(callState.callId.split('_')[1]);
    const isCaller = callState.localUser?.id === callerId;
    relayEscalated = true;
    webRTC.setForceRelay(true);
    if (isCaller) {
      void rejoinCall({
        callId: callState.callId,
        peer: callState.remoteUser,
        callType: callState.callType,
        role: 'caller',
        status: 'connected',
        startTime: callState.startTime,
        isMuted: callState.isMuted,
        savedAt: Date.now(),
      }, true);
    }
  }, [callState.callId, callState.localUser, callState.remoteUser, callState.callType, callState.startTime, callState.isMuted, rejoinCall]);

  // 把最新 escalateToRelay 挂到 ref,供 mount 期 onConnectionStateChange 调用时拿到最新 callState。
  useEffect(() => {
    escalateFn = escalateToRelay;
  }, [escalateToRelay]);

  // 【AVC-10】接受通话的恢复分支:刷新恢复的来电 pendingOffer 已失效,改由本端发新 offer 重协商。
  //
  // 【执行流程】若 callState.pendingOffer 为空(刷新后 restoreCall 会清空旧 offer),先 dispatch(reconnectingCall),
  // 再调 rejoinCall(role 传 'callee'):本端采集媒体、创建新 offer 并经 call:rejoin 发给主叫,主叫仍在呼叫中
  // 会走重建分支回 answer,双方重新收集 ICE 候选。完成后直接 return,不再走下方正常接听流程。
  // 若 pendingOffer 存在则继续执行本函数后半段的正常接听(见 AVC-11)。
  const acceptCall = useCallback(async () => {
    console.log('开始接受通话流程');
    
    try {
      if (!webRTC || !callState.callId || !callState.remoteUser) {
        throw new Error('通话状态异常');
      }

      // 恢复的来电(刷新后 pendingOffer 已失效):改由本端发新 offer 重新协商,而非复用旧 offer。
      // 对端(主叫,仍在呼叫中)收到 call:rejoin 走重建分支回 answer,双方重新收集 ICE 候选。
      if (!callState.pendingOffer) {
        dispatch(reconnectingCall());
        await rejoinCall({
          callId: callState.callId,
          peer: callState.remoteUser,
          callType: callState.callType,
          role: 'callee',
          status: 'connected',
          startTime: callState.startTime,
          isMuted: callState.isMuted,
          savedAt: Date.now(),
        });
        return;
      }

      // 【AVC-11】正常接听:采集本地媒体、处理 offer 生成 answer 并经 call:accept 回发。
      //
      // 【执行流程】先复位 relay 标志,ensureIceServers 后 webRTC.reset() 新建干净 PC 并等 200ms(保留早到候选);
      // 按 callType 调 getUserMedia 采集麦克风/摄像头,dispatch(setLocalStream)。然后 webRTC.handleOffer(pendingOffer):
      // setRemoteDescription(设远端 offer) → addTrack → createAnswer → setLocalDescription(answer,触发 ICE 收集)
      // → processPendingIceCandidates。最后用 acceptSentIds 防重复发送,wsClient.send('call:accept',
      // { callId, from, to, answer }) 把 answer 回给主叫;失败则 setError 弹错并 cleanup。
      // 1. 重置WebRTC状态，确保干净的开始
      console.log('重置WebRTC状态，确保干净的连接开始');
      // 接听方也从默认开始;若随后直连失败,由主叫驱动升级 relay。
      relayEscalated = false;
      webRTC.setForceRelay(false);
      await ensureIceServers();
      webRTC.reset();
      
      // 等待重置完成
      await new Promise(resolve => setTimeout(resolve, 200));
      console.log('WebRTC状态重置完成');

      // 2. 获取本地媒体流(视频通话同时取摄像头)
      const localStream = await webRTC.getUserMedia(callState.callType === 'video');
      dispatch(setLocalStream(localStream));
      console.log('本地媒体流获取成功');

      // 3. 状态检查
      const stateBefore = webRTC.getDetailedState();
      console.log('处理Offer前状态:', stateBefore);

      // 4. 处理offer并创建answer
      console.log('处理Offer并创建Answer...');
      const answer = await webRTC.handleOffer(callState.pendingOffer);

      // 5. 状态检查
      const stateAfter = webRTC.getDetailedState();
      console.log('创建Answer后状态:', stateAfter);

      // 6. 发送answer（防重复发送）
      const acceptKey = `accept_sent_${callState.callId}`;
      if (acceptSentIds.has(acceptKey)) {
        console.log('Answer已发送，跳过重复发送');
        return;
      }
      
      acceptSentIds.add(acceptKey);
      console.log('发送Answer给发起方');
      wsClient.send('call:accept', {
        callId: callState.callId,
        from: callState.localUser?.id,
        to: callState.remoteUser?.id,
        answer,
      });

      console.log('通话接受成功，等待连接建立');
      
    } catch (error) {
      console.error('接受通话失败:', error);
      const errorMessage = error instanceof Error ? error.message : '接受通话失败';
      dispatch(setError(errorMessage));
      message.error(errorMessage);
      cleanup();
    }
  }, [callState.callId, callState.pendingOffer, callState.localUser, callState.remoteUser, callState.callType, callState.startTime, callState.isMuted, rejoinCall, dispatch, cleanup, message]);

  // 【AVC-14】拒接来电:通知对端并清理本端。
  //
  // 【执行流程】有 callId 时 wsClient.send('call:reject', { callId }) 让服务端通知主叫并停止振铃;
  // 随后 dispatch(endCall) 置 ended,cleanup() 停资源与计时、删除持久化、3s 后重置状态。
  const rejectCall = useCallback(() => {
    console.log('拒绝通话');
    
    if (callState.callId) {
      wsClient.send('call:reject', {
        callId: callState.callId,
      });
    }
    
    dispatch(endCall());
    cleanup();
  }, [callState.callId, dispatch, cleanup]);

  // 【AVC-16】主动挂断通话:通知对端并清理本端。
  //
  // 【执行流程】有 callId 时 wsClient.send('call:end', { callId }) 通知服务端与对端(对端走 AVC-17 收尾);
  // 随后 dispatch(endCall) 结算时长置 ended,cleanup() 关 PC、停轨道与计时、清持久化与去重集合。
  const terminateCall = useCallback(() => {
    console.log('结束通话');
    
    if (callState.callId) {
      wsClient.send('call:end', {
        callId: callState.callId,
      });
    }
    
    dispatch(endCall());
    cleanup();
  }, [callState.callId, dispatch, cleanup]);

  // 【AVC-21】切换本地静音(仅翻转音频轨道 enabled,不重新协商 SDP)。
  //
  // 【执行流程】调 webRTC.toggleMute():取本地流的第一个音频轨,把 track.enabled 取反(对端会收到静音通知);
  // 再 dispatch(toggleMuteAction) 同步 callStore 的 isMuted 给界面按钮;没有 WebRTC 时返回 false 不做任何事。
  const toggleMute = useCallback(() => {
    if (webRTC) {
      const isMuted = webRTC.toggleMute();
      dispatch(toggleMuteAction());
      return isMuted;
    }
    return false;
  }, [dispatch]);

  // 【AVC-30】定时打印当前 WebRTC 诊断状态,仅用于排查连接问题。
  //
  // 【执行流程】挂载或 callState.isActive 变化时,只要有 webRTC 就 setInterval 每 2s 调 getDetailedState(),
  // 活跃通话期间打印信令/ICE/连接状态(监控日志出现两种 PC 状态交替可判断多实例串话);卸载时清定时器。
  // 本文件另有两处小块辅助 effect(同步 currentCallId、把 escalateToRelay 挂到 escalateFn)服务于同一目的。
  useEffect(() => {
    if (webRTC) {
      const interval = setInterval(() => {
        const state = webRTC?.getDetailedState();
        if (state && callState.isActive) {
          console.log('WebRTC状态监控:', state);
        }
      }, 2000);
      
      return () => clearInterval(interval);
    }
  }, [callState.isActive]);

  // 【AVC-26】刷新/重载后从 sessionStorage 恢复通话上下文(全局只执行一次)。
  //
  // 【执行流程】用模块标志 rejoinAttempted 保证只跑一次;loadActiveCall() 读 2 分钟 TTL 内的持久化记录,
  // 无记录直接返回。有记录则按原阶段映射恢复状态:ringing 恢复为 ringing(被叫复原来电界面等接听,
  // 旧 offer 已失效,接听走 AVC-10 重新协商),calling 恢复为 calling,connected 恢复为 reconnecting。
  // dispatch(restoreCall) 写入双方用户/类型/startTime/isMuted(pendingOffer 清空);
  // 非 ringing 立即调 rejoinCall 重发新 offer(见 AVC-23),ringing 则等用户点击接听。
  useEffect(() => {
    if (rejoinAttempted || !currentUser) return;
    rejoinAttempted = true;
    const persisted = loadActiveCall();
    if (!persisted) return;
    const localUser = {
      id: currentUser.id,
      username: currentUser.username,
      nickname: currentUser.nickname ?? '',
      avatar: currentUser.avatar ?? '',
    };
    const restoreStatus =
      persisted.status === 'ringing' ? 'ringing' : persisted.status === 'calling' ? 'calling' : 'reconnecting';
    dispatch(restoreCall({
      callId: persisted.callId,
      localUser,
      remoteUser: persisted.peer,
      callType: persisted.callType,
      status: restoreStatus,
      startTime: persisted.startTime,
      isMuted: persisted.isMuted,
    }));
    // ringing 不自动协商,等用户接听;calling/connected 立即重发 offer。
    if (persisted.status !== 'ringing') void rejoinCall(persisted);
  }, [currentUser, dispatch, rejoinCall]);

  // 【AVC-27】随通话状态持久化或清除活跃通话的精简上下文。
  //
  // 【执行流程】状态为 calling/ringing/connected/reconnecting 且 callId、双方用户齐全时,从 callId 第 2 段
  // 解析主叫 id 判断本端角色(caller/callee),saveActiveCall() 把对端/类型/角色/阶段/startTime/isMuted
  // 写进 sessionStorage(仅精简信息,不存媒体流和 SDP,刷新可恢复、关标签页即清)。
  // 状态变为 idle 或 ended 时 clearActiveCall() 删除记录,防刷新后误恢复已结束的通话。
  useEffect(() => {
    const s = callState.status;
    if (
      (s === 'calling' || s === 'ringing' || s === 'connected' || s === 'reconnecting') &&
      callState.callId && callState.localUser && callState.remoteUser
    ) {
      const callerId = Number(callState.callId.split('_')[1]);
      saveActiveCall({
        callId: callState.callId,
        peer: callState.remoteUser,
        callType: callState.callType,
        role: callState.localUser.id === callerId ? 'caller' : 'callee',
        status: s === 'calling' ? 'calling' : s === 'ringing' ? 'ringing' : 'connected',
        startTime: callState.startTime ?? null,
        isMuted: callState.isMuted,
      });
    } else if (s === 'idle' || s === 'ended') {
      clearActiveCall();
    }
  }, [callState.status, callState.callId, callState.isMuted, callState.startTime, callState.callType, callState.localUser, callState.remoteUser]);

  // 【AVC-28】订阅未接来电与回前台 resync 事件:弹通知带回拨,或触发 rejoin 恢复通话。
  //
  // 【执行流程】notifyMissed 按 callId 去重(missedNotified);若主叫只有 id 没有名字,用 searchUser 补查
  // 昵称/头像(失败保底显示"用户<id>"),然后 notification.info 弹 6 秒通知,按钮"回拨"调 initiateCall。
  // 监听三路来源:WS 实时帧 call:missed(服务端振铃超时/主叫挂断下发)、useAppResync 通过 REST 拉取后
  // dispatch 的 window 事件 oc:missed-calls(见 AVC-56/AVC-57)、以及 oc:call-rejoin(回前台 resync 判定
  // 本端丢失会话时派发,用 callStateRef 最新状态构造 PersistedCall 走 rejoinCall 重协商)。
  useEffect(() => {
    // 未接来电提示(按 callId 去重;仅 {id} 形态时补齐显示信息;带回拨按钮)。
    const notifyMissed = async (m: MissedCall) => {
      if (!m?.callId || missedNotified.has(m.callId)) return;
      missedNotified.add(m.callId);
      let caller = m.caller;
      if (caller && !caller.username && !caller.nickname && currentUser) {
        try {
          const info = await searchUser({ keyword: caller.id, userId: currentUser.id });
          const u = info.data?.friendInfo as
            | { id: number; username: string; avatar?: string | null; nickname?: string | null }
            | undefined;
          if (u) caller = { id: caller.id, username: u.username, nickname: u.nickname ?? '', avatar: u.avatar ?? '' };
        } catch {
          // 保底显示 id
        }
      }
      const name = caller?.nickname || caller?.username || `用户${caller?.id ?? ''}`;
      const typeText = m.callType === 'video' ? '视频' : '语音';
      const target: CallUser = {
        id: caller?.id ?? 0,
        username: caller?.username ?? '',
        nickname: caller?.nickname ?? '',
        avatar: caller?.avatar ?? '',
      };
      notification.info({
        message: '未接来电',
        description: `${name} 的${typeText}通话`,
        actions: createElement(
          Button,
          {
            size: 'small',
            type: 'primary',
            onClick: () => {
              notification.destroy();
              if (target.id > 0) void initiateCall(target, m.callType);
            },
          },
          '回拨',
        ),
        duration: 6,
      });
    };
    // 实时帧:服务端 ringing 超时/主叫挂断时下发(带 dseq,离线进邮箱重放)。
    const offMissed = wsClient.on('call:missed', (data) => {
      void notifyMissed(data as MissedCall);
    });
    // resync 拉取的未接来电批次。
    const onMissedBatch = (e: Event) => {
      const list = (e as CustomEvent).detail as MissedCall[];
      for (const m of list ?? []) void notifyMissed(m);
    };
    // 回前台恢复通话(resync 判定本端丢失会话):用最新 callState 构造 persisted 走既有 rejoin。
    const onRejoin = () => {
      const cs = callStateRef.current;
      if (!cs.callId || !cs.remoteUser || !cs.localUser) return;
      const callerId = Number(cs.callId.split('_')[1]);
      const persisted: PersistedCall = {
        callId: cs.callId,
        peer: cs.remoteUser,
        callType: cs.callType,
        role: cs.localUser.id === callerId ? 'caller' : 'callee',
        status: 'connected',
        startTime: cs.startTime,
        isMuted: cs.isMuted,
        savedAt: Date.now(),
      };
      void rejoinCall(persisted);
    };
    window.addEventListener('oc:missed-calls', onMissedBatch);
    window.addEventListener('oc:call-rejoin', onRejoin);
    return () => {
      offMissed();
      window.removeEventListener('oc:missed-calls', onMissedBatch);
      window.removeEventListener('oc:call-rejoin', onRejoin);
    };
  }, [currentUser, notification, initiateCall, rejoinCall]);

  return {
    callState,
    initiateCall,
    acceptCall,
    rejectCall,
    terminateCall,
    toggleMute,
  };
};