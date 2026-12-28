// 远程/生产压测可选 token 缓存：BENCH_TOKENS_FILE=JSON 数组 [{username,id,token}]。
// 用于多轮重复压测时跳过 bcrypt 登录（登录本身由 HTTP bench / smoke 单独验证）；
// 未设置 BENCH_TOKENS_FILE 时各脚本保持原有注册/登录行为。
import { readFileSync } from 'node:fs';

export function loadCachedBenchUsers(limit) {
  const file = process.env.BENCH_TOKENS_FILE;
  if (!file) return null;
  const all = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(all)) throw new Error('BENCH_TOKENS_FILE 必须是 JSON 数组');
  if (all.length < limit) {
    throw new Error(`BENCH_TOKENS_FILE 用户数不足: ${all.length}/${limit} (${file})`);
  }
  return all.slice(0, limit).map((u) => ({
    username: String(u.username),
    id: Number(u.id),
    token: String(u.token),
  }));
}
