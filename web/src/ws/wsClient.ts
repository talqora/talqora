// 原生 WebSocket 客户端,对接 Go gateway(/ws)。原生 WS 只给一根双向管道,这里补齐
// 实时层必需能力:信封 {type,data,dseq?}、心跳(25s,续约网关 presence TTL,回包 heartbeat.ack
// 供活性探测)、指数退避重连、Resume 重放(重连后按 lastDseq 索要设备邮箱缺口帧)、
// dseq 幂等去重 + lastDseq 持久化(sessionStorage,刷新/bfcache 恢复后仍可续)、
// 可靠上行(message.send → message.ack 匹配 clientMsgId,超时同键重发,服务端幂等)。
//
// gateway 原生 WS 路径的唯一客户端实现(业务层已 Go 化,无 socket.io 路径)。
import { getDeviceId } from '@/utils/device';

export type WsFrame = { type: string; data?: unknown; dseq?: number; traceparent?: string };
export type WsFrameListener = (data: unknown) => void;

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

// W3C Trace Context：客户端为每条上行消息生成 traceparent，
// gateway 会把它作为 gateway.message.send 的父上下文，使客户端与后端进入同一条 trace。
function makeTraceparent(): string {
  return `00-${randomHex(16)}-${randomHex(8)}-01`;
}

export interface SendMessageInput {
  clientMsgId: string;
  conversationId: string;
  content: string;
  type?: string;
  mentions?: Array<string | number>;
  extra?: Record<string, unknown>;
  fileInfo?: Record<string, unknown>;
}

// 心跳间隔与网关心跳超时(GATEWAY_HEARTBEAT_TIMEOUT_SEC=60)错开:25s 一报,60s 内必有一次续约。
const HEARTBEAT_INTERVAL_MS = 25_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const ACK_TIMEOUT_MS = 5_000;
const ACK_MAX_RETRIES = 3;
const PING_TIMEOUT_MS = 1_500;
// lastDseq 持久化节流:收到帧后最多每 5s 写一次 sessionStorage。
const DSEQ_PERSIST_INTERVAL_MS = 5_000;
const LAST_DSEQ_KEY = 'oc.ws.lastDseq';

interface PendingAck {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  retries: number;
}

export class WsClient {
  private ws: WebSocket | null = null;
  private url = '/ws';
  private listeners = new Map<string, Set<WsFrameListener>>();
  private pending = new Map<string, PendingAck>();
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private manualClose = false;
  // 设备邮箱位点:已确认收到的最大 dseq。内存 + sessionStorage 持久化(节流)。
  private lastDseq = 0;
  private lastDseqPersistAt = 0;
  // heartbeat.ack 等待者(ping 活性探测用)。
  private ackWaiters: Array<() => void> = [];

  constructor() {
    this.loadLastDseq();
  }

  private loadLastDseq(): void {
    try {
      const raw = sessionStorage.getItem(LAST_DSEQ_KEY);
      if (raw) this.lastDseq = Math.max(0, Number(raw) || 0);
    } catch {
      // 隐私模式/配额异常忽略
    }
  }

  private persistLastDseq(): void {
    const now = Date.now();
    if (now - this.lastDseqPersistAt < DSEQ_PERSIST_INTERVAL_MS) return;
    this.lastDseqPersistAt = now;
    try {
      sessionStorage.setItem(LAST_DSEQ_KEY, String(this.lastDseq));
    } catch {
      // ignore
    }
  }

  /** 建立连接(幂等:重连会自动发生,无需重复调用)。url 缺省同源 /ws(nginx/vite proxy 代转 gateway)。 */
  connect(url = '/ws'): void {
    this.url = url;
    this.manualClose = false;
    this.open();
  }

  isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** 发一条帧。连接未就绪时静默丢弃返回 false(可靠路径请用 sendMessage)。 */
  send(type: string, data?: unknown): boolean {
    if (!this.isConnected()) return false;
    this.ws!.send(JSON.stringify({ type, data }));
    return true;
  }

  /**
   * 活性探测:发 heartbeat 并等 heartbeat.ack(网关对心跳回包)。
   * 用于回前台时判断「这条连接是否还活着」(半开连接 readyState 仍为 OPEN,必须应用层探测)。
   */
  ping(timeoutMs = PING_TIMEOUT_MS): Promise<boolean> {
    if (!this.isConnected()) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const i = this.ackWaiters.indexOf(waiter);
        if (i >= 0) this.ackWaiters.splice(i, 1);
        resolve(false);
      }, timeoutMs);
      const waiter = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      };
      this.ackWaiters.push(waiter);
      this.sendHeartbeat();
    });
  }

  /** 立即重连(回前台探测失败/兜底定时器用):绕过退避,直接重建连接。 */
  reconnectNow(): void {
    this.manualClose = false;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.open();
  }

  /** 订阅某 type 的下行帧,回调收到信封 data(类型 T 由回调参数推断)。返回取消订阅函数。 */
  on<T>(type: string, fn: (data: T) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    // 收窄封装:对外保留回调的类型签名,内部统一按 unknown 分发。
    const wrapped: WsFrameListener = (data) => fn(data as T);
    set.add(wrapped);
    return () => this.off(type, wrapped);
  }

  off(type: string, fn: WsFrameListener): void {
    this.listeners.get(type)?.delete(fn);
  }

  /**
   * 可靠上行:发 message.send,等 message.ack(按 clientMsgId 匹配)。
   * 超时按同 clientMsgId 重发(服务端幂等去重),达到上限仍未确认则 reject。
   */
  sendMessage(input: SendMessageInput): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.isConnected()) {
        reject(new Error('连接未就绪,消息未发送'));
        return;
      }
      const entry: PendingAck = {
        resolve,
        reject,
        timer: setTimeout(() => undefined, 0),
        retries: 0,
      };
      const traceparent = makeTraceparent();
      const sendNow = (): void => {
        if (!this.isConnected()) {
          this.pending.delete(input.clientMsgId);
          reject(new Error('连接已断开,消息未确认'));
          return;
        }
        // 竞态防护:ack 若恰在上一轮 timer 触发前后到达,pending 已被收敛,
        // 此处必须停止发送,否则会重复投递且留下悬空 timer。
        if (this.pending.get(input.clientMsgId) !== entry) return;
        this.ws!.send(JSON.stringify({ type: 'message.send', data: input, traceparent }));
        entry.timer = setTimeout(() => {
          if (this.pending.get(input.clientMsgId) !== entry) return; // ack 已到,不再重发
          entry.retries += 1;
          if (entry.retries >= ACK_MAX_RETRIES) {
            this.pending.delete(input.clientMsgId);
            reject(new Error('消息发送确认超时'));
            return;
          }
          sendNow();
        }, ACK_TIMEOUT_MS);
      };
      this.pending.set(input.clientMsgId, entry);
      sendNow();
    });
  }

  /** 主动断开:停止心跳与重连,拒绝在途可靠上行。 */
  disconnect(): void {
    this.manualClose = true;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectAllPending(new Error('已主动断开'));
    this.ws?.close();
    this.ws = null;
  }

  private open(): void {
    // 单连接保证:打开新连接前先关闭旧连接(旧连接的 onclose 置空,防止其触发重连——
    // 同 deviceId 的多连接会被服务端"同设备踢旧"互相踢下线,形成每秒自激振荡,26-9-21 实测)。
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      this.ws.onclose = null;
      this.ws.close();
    }
    const sep = this.url.includes('?') ? '&' : '?';
    // deviceId 走 query 与 gateway 握手对齐(ws/server.go 的 deviceId query);每标签页稳定值,
    // 服务端据此做同设备重连踢旧与通话属主路由。
    this.ws = new WebSocket(`${this.url}${sep}deviceId=${encodeURIComponent(getDeviceId())}`);

    this.ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      // Resume:按持久化位点索要设备邮箱缺口帧(后台/断连期间错过的瞬态事件:来电等)。
      // 无条件发送:lastDseq=0 的新设备也可能有邮箱帧(服务端 dseq 从 1 起),服务端按 after=0 全量重放。
      this.ws!.send(JSON.stringify({ type: 'resume', data: { deviceId: getDeviceId(), lastDseq: this.lastDseq } }));
    };

    this.ws.onmessage = (ev) => this.handleMessage(String(ev.data));

    this.ws.onerror = () => {
      // 错误后浏览器会接着触发 close,统一在 onclose 处理重连。
    };

    this.ws.onclose = () => {
      this.stopHeartbeat();
      this.rejectAllPending(new Error('连接已断开'));
      if (!this.manualClose) this.scheduleReconnect();
    };
  }

  private handleMessage(raw: string): void {
    let frame: WsFrame;
    try {
      frame = JSON.parse(raw) as WsFrame;
    } catch {
      return; // 非法帧静默丢弃
    }

    // dseq 幂等:瞬态帧带设备单调序号,重复投递(重放/pub-sub 兜底重投)按位点丢弃。
    if (typeof frame.dseq === 'number' && frame.dseq > 0) {
      if (frame.dseq <= this.lastDseq) return;
      this.lastDseq = frame.dseq;
      this.persistLastDseq();
    }

    // 心跳回包:resolve 活性探测等待者,不分发业务监听。
    if (frame.type === 'heartbeat.ack') {
      const waiters = this.ackWaiters.splice(0);
      waiters.forEach((w) => w());
      return;
    }

    // resume 完成:重放帧已按 dseq 升序派发完毕(不需要业务动作,位点已随帧推进)。
    if (frame.type === 'resume.done') {
      return;
    }

    // 可靠上行的确认帧(message.ack / message.error):按 clientMsgId 收敛 pending,不分发业务监听。
    if (frame.type === 'message.ack' || frame.type === 'message.error') {
      const data = (frame.data ?? {}) as { clientMsgId?: string; message?: string };
      const entry = data.clientMsgId ? this.pending.get(data.clientMsgId) : undefined;
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(data.clientMsgId!);
        if (frame.type === 'message.ack') entry.resolve();
        else entry.reject(new Error(data.message ?? '消息发送失败'));
      }
      return;
    }

    const set = this.listeners.get(frame.type);
    set?.forEach((fn) => {
      try {
        fn(frame.data);
      } catch (err) {
        console.error('ws 下行帧处理异常:', frame.type, err);
      }
    });
  }

  private sendHeartbeat(): void {
    this.send('heartbeat', { lastDseq: this.lastDseq });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempt, RECONNECT_MAX_MS);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // 已有活跃连接时不再新建(防同 deviceId 多连接自激振荡:被服务端踢掉的旧连接
      // 触发重连,与踢它的新连接互为因果,26-9-21 实测每秒重连风暴)。
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      this.open();
    }, delay);
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}

// 全应用单例(与旧 SocketService 单例模式一致)。
export const wsClient = new WsClient();
export default wsClient;
