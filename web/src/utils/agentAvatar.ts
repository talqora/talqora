// Agent 头像解析：默认头像托管在 COS 静态目录（本地打包图作为加载失败兜底）。
// 头像配置入口走设置中心同款的上传/裁剪流程，旧数据中的 emoji 或其他非 URL 文本统一回退默认头像。
import { agentDefaultAvatar } from '@/assets/images';
import { buildServerUrl } from './runtime';

export const DEFAULT_AGENT_AVATAR_URL =
  'https://talqora-biz-1374053421.cos.ap-nanjing.myqcloud.com/static/agent/default-avatar.jpg';

export const AGENT_AVATAR_FALLBACK = agentDefaultAvatar;

const URL_PATTERN = /^(https?:\/\/|\/|data:)/i;

export function resolveAgentAvatar(avatar?: string | null): string {
  const text = (avatar ?? '').trim();
  if (!text || !URL_PATTERN.test(text)) return DEFAULT_AGENT_AVATAR_URL;
  if (/^data:/i.test(text) || /^https?:\/\//i.test(text)) return text;
  return buildServerUrl(text);
}
